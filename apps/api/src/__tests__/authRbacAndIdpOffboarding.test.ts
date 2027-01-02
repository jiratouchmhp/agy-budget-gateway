import crypto from 'node:crypto';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ROLE_PERMISSIONS_MATRIX,
  SEGREGATION_OF_DUTIES_RULES,
  type AdminAuditEvent,
  type AuthSessionResponse,
  type EcP256PublicJwk,
  type HierarchyTreeResponse,
  type IdpSourceConfig,
  type IdpSyncResult,
  type OpsCapabilities,
  type RolesMatrixResponse,
  type User,
  type UserRole,
} from '@agy/shared';
import {
  SCOPED_REDIS_PREFIXES,
  runBootstrapResetJob,
} from '../bootstrapResetJob.js';
import { buildApp, type BuiltApp } from '../server.js';
import { BrokerCryptoService, computeJwkThumbprint } from '../services/brokerCrypto.js';
import { BudgetEngine } from '../services/budgetEngine.js';
import { runScheduledIdpSyncTick } from '../services/idpAutoSyncScheduler.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import type { FetchImpl } from '../services/litellmClient.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

const TEMP_ENV_KEYS = [
  'AUTH_MODE',
  'SEED_MODE',
  'IDP_PROVIDER',
  'OIDC_ENFORCE',
  'OIDC_ISSUER_URL',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_GCP_DOMAIN',
  'GCP_DIRECTORY_CUSTOMER_ID',
  'TRUST_IAP_HEADERS',
  'SESSION_SECRET',
  'BOOTSTRAP_ADMIN_EMAIL',
  'BOOTSTRAP_ADMIN_PASSWORD',
  'BOOTSTRAP_CONFIG_JSON',
  'BOOTSTRAP_CONFIG_PATH',
  'BOOTSTRAP_SKIP_WIZARD',
  'ALLOW_BOOTSTRAP_RECOVERY',
] as const;

const TEST_SESSION_SECRET = 'phase3-e2e-test-session-secret-at-least-32-chars';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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

function makePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = list.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
  return match ? match.split(';')[0] : '';
}

async function loginForCookie(
  built: BuiltApp,
  email: string,
  password: string,
  remoteAddress = '127.0.0.1',
): Promise<{ statusCode: number; cookie: string; body: AuthSessionResponse & { code?: string; error?: string } }> {
  const res = await built.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress,
    payload: { email, password },
  });
  const cookie = extractSessionCookie(res.headers['set-cookie']);
  return {
    statusCode: res.statusCode,
    cookie,
    body: res.json() as AuthSessionResponse & { code?: string; error?: string },
  };
}

async function buildSignedSessionCookie(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDpopDeviceForUser(
  built: BuiltApp,
  userCookie: string,
  deviceName: string,
  controlPlaneHost = 'https://portal.example.test',
): Promise<{ deviceId: string; keyPair: TestDeviceKeyPair }> {
  const keyPair = generateDeviceKeyPair();
  const pkce = makePkcePair();

  const startRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/start',
    payload: {
      deviceName,
      os: 'darwin',
      arch: 'arm64',
      clientVersion: '1.1.0',
      publicJwk: keyPair.publicJwk,
      codeChallenge: pkce.codeChallenge,
    },
  });
  expect(startRes.statusCode).toBe(200);
  const started = startRes.json() as { enrollmentId: string; userCode: string };

  const approveRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/approve',
    headers: { cookie: userCookie },
    payload: { userCode: started.userCode },
  });
  expect(approveRes.statusCode).toBe(200);

  const pollRes = await built.app.inject({
    method: 'GET',
    url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(started.enrollmentId)}`,
  });
  expect(pollRes.statusCode).toBe(200);
  const { exchangeCode } = pollRes.json() as { status: string; exchangeCode: string };
  expect(exchangeCode).toBeTruthy();

  const dpopProof = await createDpopProof({
    keyPair,
    method: 'POST',
    url: `${controlPlaneHost}/api/v1/broker/device/complete`,
  });

  const completeRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/complete',
    headers: { dpop: dpopProof },
    payload: {
      enrollmentId: started.enrollmentId,
      exchangeCode,
      codeVerifier: pkce.codeVerifier,
    },
  });
  expect(completeRes.statusCode).toBe(200);
  const completed = completeRes.json() as { deviceId: string };
  expect(completed.deviceId).toBeTruthy();

  return { deviceId: completed.deviceId, keyPair };
}

interface MockDirectoryUser {
  id: string;
  email: string;
  displayName: string;
  active: boolean;
}

function createUsersOnlyDirectorySyncMock(
  provider: 'entra_id' | 'gcp_cloud_identity',
  usersRef: { current: MockDirectoryUser[] },
): {
  dirSync: IdpDirectorySyncService;
  requestedUrls: string[];
} {
  const requestedUrls: string[] = [];

  const fetchImpl: FetchImpl = async (input, _init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    requestedUrls.push(urlStr);

    if (provider === 'entra_id') {
      if (urlStr.startsWith('https://login.microsoftonline.com/') && urlStr.endsWith('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: 'mock-entra-graph-token', expires_in: 3600 });
      }
      if (urlStr.startsWith('https://graph.microsoft.com/v1.0/users')) {
        return jsonResponse({
          value: usersRef.current.map((u) => ({
            id: u.id,
            displayName: u.displayName,
            mail: u.email,
            userPrincipalName: u.email,
            accountEnabled: u.active,
          })),
        });
      }
      throw new Error(`Unexpected Entra Graph API request in users-only mode: ${urlStr}`);
    }

    if (urlStr.startsWith('https://admin.googleapis.com/admin/directory/v1/users')) {
      return jsonResponse({
        users: usersRef.current.map((u) => ({
          id: u.id,
          primaryEmail: u.email,
          name: { fullName: u.displayName },
          suspended: !u.active,
          archived: false,
        })),
      });
    }
    throw new Error(`Unexpected Google Directory API request in users-only mode: ${urlStr}`);
  };

  const dirSync = new IdpDirectorySyncService(
    {
      nodeEnv: 'test',
      oidcClientId: provider === 'entra_id' ? 'entra-test-client-id' : 'gcp-test-client-id',
      oidcClientSecret: 'mock-idp-client-secret-value',
      gcpDirectoryCustomerId: provider === 'gcp_cloud_identity' ? 'C00testorg' : '',
    },
    {
      fetchImpl,
      metadataTokenFetcher: async () => 'mock-gcp-admin-dir-token',
      saEmailFetcher: async () => 'agy-control-plane-sa@test-project.iam.gserviceaccount.com',
    },
  );

  return { dirSync, requestedUrls };
}

describe('Auth, Non-IdP Passwords, Hybrid Transition, IdP Users-Only Offboarding & 5-Role RBAC E2E', () => {
  const savedEnv = new Map<string, string | undefined>();
  let built: BuiltApp | null = null;

  beforeEach(() => {
    for (const key of TEMP_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (built) {
      await built.app.close();
      built = null;
    }
    for (const key of TEMP_ENV_KEYS) {
      const prev = savedEnv.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    savedEnv.clear();
  });

  // ---------------------------------------------------------------------------
  // Test 1 — Clean Starter Admin Bootstrap (Zero Mock Data)
  // ---------------------------------------------------------------------------
  it('Test 1: bootstraps clean starter admin@local.dev with zero mock data, platform_managed mode, and immediate session login', async () => {
    process.env.SEED_MODE = 'bootstrap';
    process.env.AUTH_MODE = 'local_pilot';

    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      bootstrapAdminEmail: '',
      bootstrapAdminPassword: '',
      sessionSecret: TEST_SESSION_SECRET,
      nodeEnv: 'test',
    });

    // 1. Default starter admin@local.dev exists as active org_admin with hasLocalPassword=true & zero fake users
    const allUsers = await built.services.repo.listUsers();
    expect(allUsers).toHaveLength(1);
    const admin = allUsers[0];
    expect(admin.email).toBe('admin@local.dev');
    expect(admin.role).toBe('org_admin');
    expect(admin.status).toBe('active');
    expect(admin.idpProvider).toBe('standalone_local');
    expect(admin.hasLocalPassword).toBe(true);
    expect((admin as unknown as Record<string, unknown>).passwordHash).toBeUndefined();
    expect((admin as unknown as Record<string, unknown>).password_hash).toBeUndefined();

    // 2. IdP config defaults to platform_managed with standalone_local
    const idpConfig = await built.services.repo.getIdpConfig();
    expect(idpConfig.roleManagementMode).toBe('platform_managed');
    expect(idpConfig.activeProvider).toBe('standalone_local');
    expect(idpConfig.bootstrapAdminRetired).toBe(false);

    // 3. Public capabilities reflect clean local_pilot bootstrap + platform_managed
    const capRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/capabilities',
    });
    expect(capRes.statusCode).toBe(200);
    const caps = capRes.json() as OpsCapabilities;
    expect(caps.seedMode).toBe('bootstrap');
    expect(caps.authMode).toBe('local_pilot');
    expect(caps.roleManagementMode).toBe('platform_managed');
    expect(caps.oidcSsoReady).toBe(false);
    expect(caps.bootstrapAdminRetired).toBe(false);

    // 4. POST /api/v1/auth/login immediately works and issues a valid HttpOnly agy_session cookie
    const login = await loginForCookie(built, 'admin@local.dev', 'local-admin-password-change-me');
    expect(login.statusCode).toBe(200);
    expect(login.body.authenticated).toBe(true);
    expect(login.body.user.email).toBe('admin@local.dev');
    expect(login.body.user.role).toBe('org_admin');
    expect(login.body.user.hasLocalPassword).toBe(true);
    expect(JSON.stringify(login.body)).not.toContain('passwordHash');
    expect(JSON.stringify(login.body)).not.toContain('local-admin-password-change-me');
    expect(login.cookie).toMatch(/^agy_session=.+/);

    // 5. Session cookie authenticates /portal/whoami, /hierarchy, /overview, and /logs/finops with ZERO fake spend/events
    const whoamiRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: { cookie: login.cookie },
    });
    expect(whoamiRes.statusCode).toBe(200);
    expect(whoamiRes.json()).toMatchObject({
      authenticated: true,
      authSource: 'session',
      email: 'admin@local.dev',
    });

    const hierRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/hierarchy',
      headers: { cookie: login.cookie },
    });
    expect(hierRes.statusCode).toBe(200);
    const tree = hierRes.json() as HierarchyTreeResponse;
    expect(tree.organizations).toHaveLength(1);
    expect(tree.organizations[0].name).toBe('Enterprise AI Platform');
    expect(tree.organizations[0].monthlySpendUsd).toBe(0);
    expect(tree.organizations[0].businessUnits.map((b) => b.name)).toEqual([
      'Engineering',
      'AI Pilot',
    ]);
    expect(JSON.stringify(tree)).not.toContain('Acme');

    const finopsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/finops',
      headers: { cookie: login.cookie },
    });
    expect(finopsRes.statusCode).toBe(200);
    const finops = finopsRes.json() as { events: unknown[]; total: number };
    expect(finops.events).toHaveLength(0);
    expect(finops.total).toBe(0);

    const overviewRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: login.cookie },
    });
    expect(overviewRes.statusCode).toBe(200);
    const overview = overviewRes.json() as {
      kpis: { monthlySpendUsd: number; totalRequestsMonth: number };
    };
    expect(overview.kpis.monthlySpendUsd).toBe(0);
    expect(overview.kpis.totalRequestsMonth).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // Test 2 — Non-IdP Local User Lifecycle & Passwords
  // ---------------------------------------------------------------------------
  it('Test 2: manages non-IdP local users, default standalone_local provider, self password change, admin reset, and BU anti-escalation', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      bootstrapAdminEmail: '',
      bootstrapAdminPassword: '',
      sessionSecret: TEST_SESSION_SECRET,
      nodeEnv: 'test',
    });

    const adminLogin = await loginForCookie(
      built,
      'admin@local.dev',
      'local-admin-password-change-me',
      '10.0.1.1',
    );
    expect(adminLogin.statusCode).toBe(200);
    const adminUser = adminLogin.body.user;
    const adminCookie = adminLogin.cookie;

    // 1. Create 4 local users (bu_admin, team_manager, finops_viewer, developer) WITHOUT passing idpProvider
    const localSpecs: Array<{
      role: UserRole;
      email: string;
      displayName: string;
      buId: string;
      teamId: string;
      password: string;
    }> = [
      {
        role: 'bu_admin',
        email: 'buadmin@local.dev',
        displayName: 'BU Engineering Admin',
        buId: 'bu-engineering',
        teamId: 'team-platform',
        password: 'BuAdmin-Initial-Pass-123!',
      },
      {
        role: 'team_manager',
        email: 'manager@local.dev',
        displayName: 'Platform Team Manager',
        buId: 'bu-engineering',
        teamId: 'team-platform',
        password: 'TeamMgr-Initial-Pass-123!',
      },
      {
        role: 'finops_viewer',
        email: 'finops@local.dev',
        displayName: 'FinOps Analyst',
        buId: 'bu-engineering',
        teamId: 'team-product',
        password: 'FinOps-Initial-Pass-123!',
      },
      {
        role: 'developer',
        email: 'dev@local.dev',
        displayName: 'Platform Developer',
        buId: 'bu-engineering',
        teamId: 'team-platform',
        password: 'DevUser-Initial-Pass-123!',
      },
    ];

    const createdByRole = new Map<UserRole, User>();
    for (const spec of localSpecs) {
      const createRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/hierarchy/users',
        headers: { cookie: adminCookie },
        payload: {
          email: spec.email,
          displayName: spec.displayName,
          orgId: 'org-enterprise',
          buId: spec.buId,
          teamId: spec.teamId,
          role: spec.role,
          password: spec.password,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const rawText = createRes.body;
      expect(rawText).not.toContain('passwordHash');
      expect(rawText).not.toContain('password_hash');
      expect(rawText).not.toContain(spec.password);

      const { user } = createRes.json() as { user: User };
      expect(user.email).toBe(spec.email);
      expect(user.role).toBe(spec.role);
      expect(user.idpProvider).toBe('standalone_local');
      expect(user.hasLocalPassword).toBe(true);
      createdByRole.set(spec.role, user);
    }

    // Create a local developer in another BU (bu-pilot) to verify BU boundary on password resets
    const otherBuDevRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'pilotdev@local.dev',
        displayName: 'Pilot Developer',
        orgId: 'org-enterprise',
        buId: 'bu-pilot',
        teamId: 'team-early-adopters',
        role: 'developer',
        password: 'PilotDev-Initial-Pass-123!',
      },
    });
    expect(otherBuDevRes.statusCode).toBe(201);
    const otherBuDev = (otherBuDevRes.json() as { user: User }).user;

    // 2. Creating an external IdP user with a local password MUST return 400 PASSWORD_NOT_ALLOWED_FOR_IDP_USER
    for (const externalProvider of ['entra_id', 'gcp_cloud_identity', 'generic_oidc'] as const) {
      const badCreateRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/hierarchy/users',
        headers: { cookie: adminCookie },
        payload: {
          email: `ext-${externalProvider}@corp.example`,
          displayName: 'External SSO User',
          orgId: 'org-enterprise',
          buId: 'bu-engineering',
          teamId: 'team-platform',
          role: 'developer',
          idpProvider: externalProvider,
          password: 'Should-Not-Be-Allowed-123!',
        },
      });
      expect(badCreateRes.statusCode).toBe(400);
      expect(badCreateRes.json()).toMatchObject({
        code: 'PASSWORD_NOT_ALLOWED_FOR_IDP_USER',
      });
    }

    // 3. Every created local user can log in via POST /api/v1/auth/login
    const cookieByRole = new Map<UserRole, string>();
    for (let i = 0; i < localSpecs.length; i += 1) {
      const spec = localSpecs[i];
      const res = await loginForCookie(built, spec.email, spec.password, `10.0.2.${i + 1}`);
      expect(res.statusCode).toBe(200);
      expect(res.body.authenticated).toBe(true);
      expect(res.body.user.role).toBe(spec.role);
      expect(res.body.user.hasLocalPassword).toBe(true);
      expect(res.cookie).toMatch(/^agy_session=.+/);
      cookieByRole.set(spec.role, res.cookie);
    }

    // 4. Developer self-service password change via POST /api/v1/auth/change-password
    const devUser = createdByRole.get('developer')!;
    const devCookie = cookieByRole.get('developer')!;
    const devNewPassword = 'DevUser-Rotated-Self-456!';

    const wrongCurrentRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { cookie: devCookie },
      payload: {
        currentPassword: 'Wrong-Current-Password-999!',
        newPassword: devNewPassword,
      },
    });
    expect(wrongCurrentRes.statusCode).toBe(401);
    expect(wrongCurrentRes.json()).toMatchObject({ code: 'INVALID_CURRENT_PASSWORD' });

    const changeOkRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { cookie: devCookie },
      payload: {
        currentPassword: 'DevUser-Initial-Pass-123!',
        newPassword: devNewPassword,
      },
    });
    expect(changeOkRes.statusCode).toBe(200);
    expect(changeOkRes.json()).toEqual({ updated: true });

    const oldPassLogin = await loginForCookie(
      built,
      devUser.email,
      'DevUser-Initial-Pass-123!',
      '10.0.3.1',
    );
    expect(oldPassLogin.statusCode).toBe(401);

    const newPassLogin = await loginForCookie(built, devUser.email, devNewPassword, '10.0.3.2');
    expect(newPassLogin.statusCode).toBe(200);
    expect(newPassLogin.cookie).toMatch(/^agy_session=.+/);

    // 5. org_admin resets developer's password -> audited as user.password_reset with NO password secret in audit payload
    const adminResetSecret = 'AdminReset-Dev-Secret-789!';
    const resetRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${devUser.userId}/password`,
      headers: { cookie: adminCookie },
      payload: { password: adminResetSecret },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json()).toEqual({ updated: true, userId: devUser.userId });

    const postResetLogin = await loginForCookie(built, devUser.email, adminResetSecret, '10.0.3.3');
    expect(postResetLogin.statusCode).toBe(200);

    const auditRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin?action=user.password_reset',
      headers: { cookie: adminCookie },
    });
    expect(auditRes.statusCode).toBe(200);
    const auditBody = auditRes.json() as { events: AdminAuditEvent[] };
    const resetEvent = auditBody.events.find(
      (e) => e.action === 'user.password_reset' && e.targetId === devUser.userId,
    );
    expect(resetEvent).toBeDefined();
    const serializedAudit = JSON.stringify(resetEvent);
    expect(serializedAudit).not.toContain(adminResetSecret);
    expect(serializedAudit).not.toContain('scrypt$');

    // 6. bu_admin scoping & anti-escalation on users and password resets
    const buAdminCookie = cookieByRole.get('bu_admin')!;

    // 6a. bu_admin CAN reset password for a local user in own BU (bu-engineering)
    const buResetSecret = 'BuAdmin-Reset-Dev-Pass-987!';
    const buResetOwnRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${devUser.userId}/password`,
      headers: { cookie: buAdminCookie },
      payload: { password: buResetSecret },
    });
    expect(buResetOwnRes.statusCode).toBe(200);
    const buResetLogin = await loginForCookie(built, devUser.email, buResetSecret, '10.0.3.4');
    expect(buResetLogin.statusCode).toBe(200);

    // 6b. bu_admin CANNOT reset password for a local user in another BU (bu-pilot) -> 403
    const buResetOtherBuRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${otherBuDev.userId}/password`,
      headers: { cookie: buAdminCookie },
      payload: { password: 'CrossBu-Forbidden-Pass-123!' },
    });
    expect(buResetOtherBuRes.statusCode).toBe(403);

    // 6c. bu_admin CANNOT create an org_admin -> 403
    const buCreateOrgAdminRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: buAdminCookie },
      payload: {
        email: 'escalated-admin@local.dev',
        displayName: 'Unauthorized Org Admin',
        orgId: 'org-enterprise',
        buId: 'bu-engineering',
        teamId: 'team-platform',
        role: 'org_admin',
        password: 'Escalation-Blocked-123!',
      },
    });
    expect(buCreateOrgAdminRes.statusCode).toBe(403);

    // 6d. bu_admin CANNOT reset an org_admin's password (even in the same BU) -> 403
    const buResetOrgAdminRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${adminUser.userId}/password`,
      headers: { cookie: buAdminCookie },
      payload: { password: 'Takeover-Blocked-123!' },
    });
    expect(buResetOrgAdminRes.statusCode).toBe(403);
  });

  // ---------------------------------------------------------------------------
  // Test 3 — Hybrid Transition (Local -> IdP Connected -> Retired)
  // ---------------------------------------------------------------------------
  it('Test 3: transitions cleanly from local_pilot -> Hybrid (OIDC SSO ready + local login working) -> Retired (local login returns 403)', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      bootstrapAdminEmail: '',
      bootstrapAdminPassword: '',
      sessionSecret: TEST_SESSION_SECRET,
      nodeEnv: 'test',
    });

    const initialLogin = await loginForCookie(
      built,
      'admin@local.dev',
      'local-admin-password-change-me',
      '10.0.4.1',
    );
    expect(initialLogin.statusCode).toBe(200);
    const adminCookie = initialLogin.cookie;

    // 1. Initial standalone local posture
    const capsBefore = (
      await built.app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })
    ).json() as OpsCapabilities;
    expect(capsBefore.oidcSsoReady).toBe(false);
    expect(capsBefore.bootstrapAdminRetired).toBe(false);

    const matrixBefore = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/roles/matrix',
        headers: { cookie: adminCookie },
      })
    ).json() as RolesMatrixResponse;
    expect(matrixBefore.authPosture).toBe('standalone_local');

    // 2. Connect an OIDC IdP source via POST /api/v1/identity/sources with roleManagementMode='platform_managed'
    const addSourceRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/sources',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Corporate Entra ID',
        provider: 'entra_id',
        enabled: true,
        isPrimary: true,
        priority: 10,
        entraTenantId: '11111111-2222-3333-4444-555555555555',
        entraClientId: 'entra-hybrid-client-id',
        entraIssuerUrl: 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
        roleManagementMode: 'platform_managed',
        defaultTeamId: 'team-early-adopters',
        autoOffboardEnabled: true,
      },
    });
    expect(addSourceRes.statusCode).toBe(201);
    const addedSource = addSourceRes.json() as IdpSourceConfig;
    expect(addedSource.roleManagementMode).toBe('platform_managed');

    // 3. Hybrid state: oidcSsoReady=true while local password login STILL works
    const capsHybrid = (
      await built.app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })
    ).json() as OpsCapabilities;
    expect(capsHybrid.oidcSsoReady).toBe(true);
    expect(capsHybrid.bootstrapAdminRetired).toBe(false);
    expect(capsHybrid.roleManagementMode).toBe('platform_managed');
    expect(capsHybrid.enabledOidcSources?.length ?? 0).toBeGreaterThanOrEqual(1);

    const matrixHybrid = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/roles/matrix',
        headers: { cookie: adminCookie },
      })
    ).json() as RolesMatrixResponse;
    expect(matrixHybrid.authPosture).toBe('hybrid');

    const hybridLocalLogin = await loginForCookie(
      built,
      'admin@local.dev',
      'local-admin-password-change-me',
      '10.0.4.2',
    );
    expect(hybridLocalLogin.statusCode).toBe(200);
    expect(hybridLocalLogin.cookie).toMatch(/^agy_session=.+/);

    // 4a. ONB-01 lockout guard: retiring bootstrap local password BEFORE an org_admin
    // completes a verified SSO login is rejected with 409 SSO_ADMIN_UNVERIFIED
    const unverifiedRetireRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: { cookie: adminCookie },
      payload: { bootstrapAdminRetired: true },
    });
    expect(unverifiedRetireRes.statusCode).toBe(409);
    expect(unverifiedRetireRes.json().code).toBe('SSO_ADMIN_UNVERIFIED');

    // 4b. After a verified SSO org_admin login is recorded, retiring bootstrap local password
    // succeeds (200) -> unlinked local sessions are immediately revoked and local password login
    // returns 403 LOCAL_AUTH_DISABLED
    await built.services.repo.recordVerifiedAdminSsoLogin('admin@local.dev');
    const retireRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: { cookie: adminCookie },
      payload: { bootstrapAdminRetired: true },
    });
    expect(retireRes.statusCode).toBe(200);

    const capsRetired = (
      await built.app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })
    ).json() as OpsCapabilities;
    expect(capsRetired.oidcSsoReady).toBe(true);
    expect(capsRetired.bootstrapAdminRetired).toBe(true);

    // Unlinked local admin cookie is immediately revoked upon switching to idp_only (Option A)
    const revokedMatrixRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/roles/matrix',
      headers: { cookie: adminCookie },
    });
    expect(revokedMatrixRes.statusCode).toBe(401);
    expect(revokedMatrixRes.json().code).toBe('SESSION_REVOKED');

    // Fresh SSO session inspects roles/matrix -> idp_enforced
    const refreshedAdmin = (await built.services.repo.getUserByEmail('admin@local.dev'))!;
    const ssoAdminToken = await createSessionToken(
      refreshedAdmin,
      built.services.sessionSecret,
      { authMethod: 'oidc' },
    );
    const matrixRetired = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/roles/matrix',
        headers: { cookie: `agy_session=${encodeURIComponent(ssoAdminToken)}` },
      })
    ).json() as RolesMatrixResponse;
    expect(matrixRetired.authPosture).toBe('idp_enforced');

    const retiredLocalLogin = await loginForCookie(
      built,
      'admin@local.dev',
      'local-admin-password-change-me',
      '10.0.4.3',
    );
    expect(retiredLocalLogin.statusCode).toBe(403);
    expect(retiredLocalLogin.body.code).toBe('LOCAL_AUTH_DISABLED');
  });

  // ---------------------------------------------------------------------------
  // Test 4 — IdP Users-Only Sync (platform_managed), Role Preservation,
  //          Auto-Sync Tick, Full Offboarding + Re-hire (Entra ID & Google Workspace)
  // ---------------------------------------------------------------------------
  describe('Test 4: IdP Users-Only Sync (platform_managed), Role Preservation, Auto-Sync Tick, Full Offboarding, Re-hire & Circuit Breaker', () => {
    it.each([
      {
        provider: 'entra_id' as const,
        label: 'Microsoft Entra ID (/v1.0/users)',
        domain: 'contoso.example',
        expectedUrlFragment: 'https://graph.microsoft.com/v1.0/users',
      },
      {
        provider: 'gcp_cloud_identity' as const,
        label: 'Google Workspace Admin Directory (/admin/directory/v1/users)',
        domain: 'workspace.example',
        expectedUrlFragment: 'https://admin.googleapis.com/admin/directory/v1/users',
      },
    ])(
      'completes full users-only sync, platform role/team preservation, scheduled tick offboarding, key/device/Redis/session revocation, and re-hire for $label',
      async ({ provider, domain, expectedUrlFragment }) => {
        const directoryState: { current: MockDirectoryUser[] } = {
          current: [
            { id: `${provider}-sub-alice`, email: `alice@${domain}`, displayName: 'Alice Patel', active: true },
            { id: `${provider}-sub-bob`, email: `bob@${domain}`, displayName: 'Bob Chen', active: true },
            { id: `${provider}-sub-carol`, email: `carol@${domain}`, displayName: 'Carol Diaz', active: true },
          ],
        };

        const { mockRedis, kv, hashes } = createMockRedis();
        const { dirSync, requestedUrls } = createUsersOnlyDirectorySyncMock(
          provider,
          directoryState,
        );

        built = await buildApp(
          {
            sqlitePath: ':memory:',
            seedMode: 'bootstrap',
            authMode: 'local_pilot',
            bootstrapAdminEmail: '',
            bootstrapAdminPassword: '',
            sessionSecret: TEST_SESSION_SECRET,
            controlPlaneHost: 'https://portal.example.test',
            gatewayPublicHost: 'https://gateway.example.test',
            oidcClientSecret: 'mock-idp-client-secret-value',
            gcpDirectoryCustomerId: provider === 'gcp_cloud_identity' ? 'C00testorg' : '',
            nodeEnv: 'test',
          },
          {
            redisClient: mockRedis,
            idpDirectorySync: dirSync,
          },
        );

        const deleteKeySpy = vi.spyOn(built.services.litellmClient, 'deleteKey');
        const revokeUserRedisSpy = vi.spyOn(built.services.budgetEngine, 'revokeUserInRedis');

        const adminLogin = await loginForCookie(
          built,
          'admin@local.dev',
          'local-admin-password-change-me',
          '10.0.5.1',
        );
        expect(adminLogin.statusCode).toBe(200);
        const adminCookie = adminLogin.cookie;
        const adminUser = adminLogin.body.user;

        // Create a standalone_local user who MUST NEVER be touched by external IdP sync/offboarding
        const localUserRes = await built.app.inject({
          method: 'POST',
          url: '/api/v1/hierarchy/users',
          headers: { cookie: adminCookie },
          payload: {
            email: 'contractor@local.dev',
            displayName: 'Local Contractor',
            orgId: 'org-enterprise',
            buId: 'bu-pilot',
            teamId: 'team-early-adopters',
            role: 'developer',
            password: 'LocalContractor-Pass-123!',
          },
        });
        expect(localUserRes.statusCode).toBe(201);
        const localContractor = (localUserRes.json() as { user: User }).user;
        expect(localContractor.idpProvider).toBe('standalone_local');

        // Configure IdP source in platform_managed mode with ZERO group mappings!
        const createSourceRes = await built.app.inject({
          method: 'POST',
          url: '/api/v1/identity/sources',
          headers: { cookie: adminCookie },
          payload:
            provider === 'entra_id'
              ? {
                  name: 'Primary Entra ID',
                  provider: 'entra_id',
                  enabled: true,
                  isPrimary: true,
                  priority: 10,
                  entraTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                  entraClientId: 'entra-test-client-id',
                  entraIssuerUrl:
                    'https://login.microsoftonline.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/v2.0',
                  roleManagementMode: 'platform_managed',
                  defaultTeamId: 'team-early-adopters',
                  syncIntervalMinutes: 15,
                  autoOffboardEnabled: true,
                }
              : {
                  name: 'Primary Google Workspace',
                  provider: 'gcp_cloud_identity',
                  enabled: true,
                  isPrimary: true,
                  priority: 10,
                  gcpClientId: 'gcp-test-client-id',
                  gcpDomain: domain,
                  gcpCustomerId: 'C00testorg',
                  roleManagementMode: 'platform_managed',
                  defaultTeamId: 'team-early-adopters',
                  syncIntervalMinutes: 15,
                  autoOffboardEnabled: true,
                },
        });
        expect(createSourceRes.statusCode).toBe(201);
        expect(await built.services.repo.listIdpGroupMappings()).toHaveLength(0);

        // (a) First sync pulls 3 active users with ZERO group mappings -> creates alice, bob, carol as developer in default team + active Redis identity & budget policy
        const sync1Res = await built.app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: { cookie: adminCookie },
          payload: {},
        });
        expect(sync1Res.statusCode).toBe(200);
        const sync1 = sync1Res.json() as IdpSyncResult;
        expect(sync1.syncMode).toBe('directory_api_live');
        expect(sync1.usersCreated).toBe(3);
        expect(sync1.usersOffboarded).toBe(0);
        expect(requestedUrls.some((u) => u.startsWith(expectedUrlFragment))).toBe(true);

        const alice1 = await built.services.repo.getUserByEmail(`alice@${domain}`);
        const bob1 = await built.services.repo.getUserByEmail(`bob@${domain}`);
        const carol1 = await built.services.repo.getUserByEmail(`carol@${domain}`);
        expect(alice1).toBeTruthy();
        expect(bob1).toBeTruthy();
        expect(carol1).toBeTruthy();

        for (const u of [alice1!, bob1!, carol1!]) {
          expect(u.role).toBe('developer');
          expect(u.teamId).toBe('team-early-adopters');
          expect(u.status).toBe('active');
          expect(u.idpProvider).toBe(provider);
          const policy = await built.services.repo.getBudgetPolicy('user', u.userId);
          expect(policy).not.toBeNull();
          expect(hashes.has(`agy:policy:user:${u.userId}`)).toBe(true);
          const redisIdentityRaw = kv.get(`agy:user_id:${u.userId}`);
          expect(redisIdentityRaw).toBeTruthy();
          expect(JSON.parse(redisIdentityRaw!)).toMatchObject({
            user_id: u.userId,
            status: 'active',
          });
        }

        // (b) Admin promotes alice to bu_admin and moves bob to team-platform (bu-engineering) inside the platform
        const promoteAliceRes = await built.app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${alice1!.userId}`,
          headers: { cookie: adminCookie },
          payload: { role: 'bu_admin' },
        });
        expect(promoteAliceRes.statusCode).toBe(200);
        expect((promoteAliceRes.json() as User).role).toBe('bu_admin');

        const moveBobRes = await built.app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${bob1!.userId}`,
          headers: { cookie: adminCookie },
          payload: { teamId: 'team-platform' },
        });
        expect(moveBobRes.statusCode).toBe(200);
        expect((moveBobRes.json() as User).teamId).toBe('team-platform');
        expect((moveBobRes.json() as User).buId).toBe('bu-engineering');

        // (c) Scheduled auto-sync tick: respects interval gating (not due at +5m), runs at +20m,
        //     and NEVER overwrites alice's platform role or bob's platform team!
        const notDueTick = await runScheduledIdpSyncTick(built.services, {
          nowMs: Date.now() + 5 * 60_000,
        });
        expect(notDueTick).toBeNull();

        const tick2 = await runScheduledIdpSyncTick(built.services, {
          nowMs: Date.now() + 20 * 60_000,
        });
        expect(tick2).not.toBeNull();
        expect(tick2!.syncMode).toBe('directory_api_live');
        expect(tick2!.usersOffboarded).toBe(0);

        const aliceAfterTick2 = await built.services.repo.getUser(alice1!.userId);
        const bobAfterTick2 = await built.services.repo.getUser(bob1!.userId);
        expect(aliceAfterTick2?.role).toBe('bu_admin');
        expect(aliceAfterTick2?.teamId).toBe('team-early-adopters');
        expect(bobAfterTick2?.teamId).toBe('team-platform');
        expect(bobAfterTick2?.buId).toBe('bu-engineering');

        // (d) Issue a virtual key AND enroll a DPoP device for BOTH carol and bob, and capture carol's & bob's active sessions
        const carolCookie = await buildSignedSessionCookie(built, carol1!);
        const bobCookie = await buildSignedSessionCookie(built, bobAfterTick2!);

        // Sanity-check carol's session works BEFORE offboarding
        const carolPortalBefore = await built.app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: { cookie: carolCookie },
        });
        expect(carolPortalBefore.statusCode).toBe(200);

        // Explicitly enable legacy static keys to verify offboarding revokes both static keys and DPoP devices
        await built.services.repo.upsertOpsSettings({ allowPhase1StaticKeys: true });

        const carolKeyRes = await built.app.inject({
          method: 'POST',
          url: '/api/v1/portal/keys/issue',
          headers: { cookie: carolCookie },
          payload: { userId: carol1!.userId, alias: 'carol-workstation', durationDays: 14 },
        });
        expect(carolKeyRes.statusCode).toBe(201);
        const carolKeyId = (carolKeyRes.json() as { keyId: string }).keyId;

        const bobKeyRes = await built.app.inject({
          method: 'POST',
          url: '/api/v1/portal/keys/issue',
          headers: { cookie: bobCookie },
          payload: { userId: bob1!.userId, alias: 'bob-workstation', durationDays: 14 },
        });
        expect(bobKeyRes.statusCode).toBe(201);
        const bobKeyId = (bobKeyRes.json() as { keyId: string }).keyId;

        const carolKeyRecord = (
          await built.services.repo.listIssuedKeys({ userId: carol1!.userId, activeOnly: true })
        ).find((k) => k.keyId === carolKeyId);
        const bobKeyRecord = (
          await built.services.repo.listIssuedKeys({ userId: bob1!.userId, activeOnly: true })
        ).find((k) => k.keyId === bobKeyId);
        expect(carolKeyRecord).toBeTruthy();
        expect(bobKeyRecord).toBeTruthy();

        const carolDevice = await enrollDpopDeviceForUser(built, carolCookie, 'Carol MacBook Pro');
        const bobDevice = await enrollDpopDeviceForUser(built, bobCookie, 'Bob Linux Laptop');

        // (e) Carol quits and DISAPPEARS from IdP /users; Bob is DISABLED/SUSPENDED in IdP
        directoryState.current = [
          { id: `${provider}-sub-alice`, email: `alice@${domain}`, displayName: 'Alice Patel', active: true },
          { id: `${provider}-sub-bob`, email: `bob@${domain}`, displayName: 'Bob Chen', active: false },
        ];

        deleteKeySpy.mockClear();
        revokeUserRedisSpy.mockClear();

        // (f) Automatic sync tick runs -> full offboarding + key/device/Redis revocation + per-user audit
        const tick3 = await runScheduledIdpSyncTick(built.services, {
          nowMs: Date.now() + 40 * 60_000,
        });
        expect(tick3).not.toBeNull();
        expect(tick3!.usersOffboarded).toBe(2);
        expect(tick3!.keysRevoked).toBe(2);

        const carolOff = await built.services.repo.getUser(carol1!.userId);
        const bobOff = await built.services.repo.getUser(bob1!.userId);
        expect(carolOff?.status).toBe('offboarded');
        expect(carolOff?.statusSource).toBe('idp');
        expect(bobOff?.status).toBe('offboarded');
        expect(bobOff?.statusSource).toBe('idp');

        // Virtual keys revoked in DB + LiteLLM deleteKey called for both
        expect(
          await built.services.repo.listIssuedKeys({ userId: carol1!.userId, activeOnly: true }),
        ).toHaveLength(0);
        expect(
          await built.services.repo.listIssuedKeys({ userId: bob1!.userId, activeOnly: true }),
        ).toHaveLength(0);
        expect(deleteKeySpy).toHaveBeenCalledWith(carolKeyRecord!.litellmKeyHash);
        expect(deleteKeySpy).toHaveBeenCalledWith(bobKeyRecord!.litellmKeyHash);

        // DPoP devices revoked in DB + Redis
        const carolDevAfter = await built.services.repo.getEnrolledDevice(carolDevice.deviceId);
        const bobDevAfter = await built.services.repo.getEnrolledDevice(bobDevice.deviceId);
        expect(carolDevAfter?.revokedAt).toBeTruthy();
        expect(bobDevAfter?.revokedAt).toBeTruthy();
        expect(kv.get(`agy:revoked:device:${carolDevice.deviceId}`)).toBe('1');
        expect(kv.get(`agy:revoked:device:${bobDevice.deviceId}`)).toBe('1');

        // Redis user revocation called & user tombstone + status synced
        expect(revokeUserRedisSpy).toHaveBeenCalledWith(
          carol1!.userId,
          expect.arrayContaining([carolDevice.deviceId]),
          undefined,
          { throwOnError: true },
        );
        expect(revokeUserRedisSpy).toHaveBeenCalledWith(
          bob1!.userId,
          expect.arrayContaining([bobDevice.deviceId]),
          undefined,
          { throwOnError: true },
        );
        expect(kv.get(`agy:revoked:user:${carol1!.userId}`)).toBe('1');
        expect(kv.get(`agy:revoked:user:${bob1!.userId}`)).toBe('1');
        expect(JSON.parse(kv.get(`agy:user_id:${carol1!.userId}`)!)).toMatchObject({
          status: 'offboarded',
        });
        expect(JSON.parse(kv.get(`agy:user_id:${bob1!.userId}`)!)).toMatchObject({
          status: 'offboarded',
        });

        // Per-user user.idp_offboarded audit events recorded
        const offboardAuditRes = await built.app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?action=user.idp_offboarded',
          headers: { cookie: adminCookie },
        });
        expect(offboardAuditRes.statusCode).toBe(200);
        const offboardEvents = (offboardAuditRes.json() as { events: AdminAuditEvent[] }).events;
        expect(offboardEvents.some((e) => e.targetId === carol1!.userId)).toBe(true);
        expect(offboardEvents.some((e) => e.targetId === bob1!.userId)).toBe(true);

        // standalone_local user, bootstrapAdmin, and last org_admin remain active untouched
        expect((await built.services.repo.getUser(localContractor.userId))?.status).toBe('active');
        expect((await built.services.repo.getUser(adminUser.userId))?.status).toBe('active');

        // (g) Offboarded user's existing session IMMEDIATELY gets 403 USER_INACTIVE
        const carolSessionAfterOffboard = await built.app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: { cookie: carolCookie },
        });
        expect(carolSessionAfterOffboard.statusCode).toBe(403);
        expect(carolSessionAfterOffboard.json()).toMatchObject({ code: 'USER_INACTIVE' });

        const bobSessionAfterOffboard = await built.app.inject({
          method: 'GET',
          url: '/api/v1/models',
          headers: { cookie: bobCookie },
        });
        expect(bobSessionAfterOffboard.statusCode).toBe(403);
        expect(bobSessionAfterOffboard.json()).toMatchObject({ code: 'USER_INACTIVE' });

        // (h) Re-hire test + admin-suspended preservation:
        //     - Admin manually suspends alice (statusSource='admin')
        //     - Carol reappears in IdP as active -> auto-reactivated (status='active', statusSource='idp', audit user.idp_reactivated)
        //     - Alice (admin-suspended) stays suspended and is NEVER reactivated by IdP sync!
        const suspendAliceRes = await built.app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${alice1!.userId}`,
          headers: { cookie: adminCookie },
          payload: { status: 'suspended' },
        });
        expect(suspendAliceRes.statusCode).toBe(200);
        expect((suspendAliceRes.json() as User).status).toBe('suspended');
        expect((suspendAliceRes.json() as User).statusSource).toBe('admin');

        directoryState.current = [
          { id: `${provider}-sub-alice`, email: `alice@${domain}`, displayName: 'Alice Patel', active: true },
          { id: `${provider}-sub-bob`, email: `bob@${domain}`, displayName: 'Bob Chen', active: false },
          { id: `${provider}-sub-carol`, email: `carol@${domain}`, displayName: 'Carol Diaz', active: true },
        ];

        const tick4 = await runScheduledIdpSyncTick(built.services, {
          nowMs: Date.now() + 60 * 60_000,
        });
        expect(tick4).not.toBeNull();

        const carolRehired = await built.services.repo.getUser(carol1!.userId);
        expect(carolRehired?.status).toBe('active');
        expect(carolRehired?.statusSource).toBe('idp');
        // The gateway lets Carol in again at once, and still refuses Bob.
        expect(kv.get(`agy:revoked:user:${carol1!.userId}`)).toBeUndefined();
        expect(JSON.parse(kv.get(`agy:user_id:${carol1!.userId}`)!)).toMatchObject({
          status: 'active',
        });
        expect(kv.get(`agy:revoked:user:${bob1!.userId}`)).toBe('1');

        const reactivatedAuditRes = await built.app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?action=user.idp_reactivated',
          headers: { cookie: adminCookie },
        });
        expect(reactivatedAuditRes.statusCode).toBe(200);
        const reactivatedEvents = (reactivatedAuditRes.json() as { events: AdminAuditEvent[] }).events;
        expect(reactivatedEvents.some((e) => e.targetId === carol1!.userId)).toBe(true);

        // Alice (statusSource='admin') MUST remain suspended — NEVER reactivated by IdP!
        const aliceStillSuspended = await built.services.repo.getUser(alice1!.userId);
        expect(aliceStillSuspended?.status).toBe('suspended');
        expect(aliceStillSuspended?.statusSource).toBe('admin');
      },
    );

    it('Test 4(i): pauses auto-offboarding via >25% circuit breaker (>=5 active users) unless forceOffboard=true, and always protects the last active org_admin', async () => {
      const domain = 'circuit.example';
      const initialSix: MockDirectoryUser[] = Array.from({ length: 6 }, (_, idx) => ({
        id: `entra-cb-${idx + 1}`,
        email: `member${idx + 1}@${domain}`,
        displayName: `Member ${idx + 1}`,
        active: true,
      }));
      const directoryState: { current: MockDirectoryUser[] } = { current: [...initialSix] };
      const { dirSync } = createUsersOnlyDirectorySyncMock('entra_id', directoryState);

      built = await buildApp(
        {
          sqlitePath: ':memory:',
          seedMode: 'bootstrap',
          authMode: 'local_pilot',
          bootstrapAdminEmail: '',
          bootstrapAdminPassword: '',
          sessionSecret: TEST_SESSION_SECRET,
          oidcClientSecret: 'mock-idp-client-secret-value',
          nodeEnv: 'test',
        },
        { idpDirectorySync: dirSync },
      );

      const adminLogin = await loginForCookie(
        built,
        'admin@local.dev',
        'local-admin-password-change-me',
        '10.0.6.1',
      );
      expect(adminLogin.statusCode).toBe(200);
      const adminCookie = adminLogin.cookie;
      const bootstrapAdmin = adminLogin.body.user;

      const sourceRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sources',
        headers: { cookie: adminCookie },
        payload: {
          name: 'Circuit Breaker Entra',
          provider: 'entra_id',
          enabled: true,
          isPrimary: true,
          priority: 10,
          entraTenantId: '99999999-8888-7777-6666-555555555555',
          entraClientId: 'entra-test-client-id',
          entraIssuerUrl:
            'https://login.microsoftonline.com/99999999-8888-7777-6666-555555555555/v2.0',
          roleManagementMode: 'platform_managed',
          defaultTeamId: 'team-early-adopters',
          autoOffboardEnabled: true,
        },
      });
      expect(sourceRes.statusCode).toBe(201);

      // Sync all 6 active directory users
      const firstSyncRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sync',
        headers: { cookie: adminCookie },
        payload: {},
      });
      expect(firstSyncRes.statusCode).toBe(200);
      expect((firstSyncRes.json() as IdpSyncResult).usersCreated).toBe(6);

      // Promote member1 to org_admin and demote admin@local.dev so member1 is the SOLE active org_admin
      const member1 = (await built.services.repo.getUserByEmail(`member1@${domain}`))!;
      const promoteRes = await built.app.inject({
        method: 'PATCH',
        url: `/api/v1/hierarchy/users/${member1.userId}`,
        headers: { cookie: adminCookie },
        payload: { role: 'org_admin' },
      });
      expect(promoteRes.statusCode).toBe(200);

      const member1Cookie = await buildSignedSessionCookie(built, {
        userId: member1.userId,
        email: member1.email,
        role: 'org_admin',
      });
      const demoteBootstrapRes = await built.app.inject({
        method: 'PATCH',
        url: `/api/v1/hierarchy/users/${bootstrapAdmin.userId}`,
        headers: { cookie: member1Cookie },
        payload: { role: 'developer' },
      });
      expect(demoteBootstrapRes.statusCode).toBe(200);

      // Suddenly remove 3 of the 6 users (member1 [sole org_admin], member5, member6):
      // 2 offboardable users out of 6 active source users = 33% > 25% (>=5 active users) -> circuit breaker trips!
      directoryState.current = initialSix.slice(1, 4); // only member2, member3, member4 remain

      const pausedSyncRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sync',
        headers: { cookie: member1Cookie },
        payload: {},
      });
      expect(pausedSyncRes.statusCode).toBe(200);
      const pausedSync = pausedSyncRes.json() as IdpSyncResult;
      expect(pausedSync.usersOffboarded).toBe(0);
      expect(pausedSync.offboardSkippedReason).toBeTruthy();
      expect(pausedSync.offboardSkippedReason).toMatch(/circuit breaker|>25%/i);

      // All 6 users MUST remain active while circuit breaker is engaged
      for (const u of initialSix) {
        const stored = await built.services.repo.getUserByEmail(u.email);
        expect(stored?.status).toBe('active');
      }

      // Now explicitly pass forceOffboard: true -> member5 & member6 are offboarded,
      // while member1 (sole active org_admin) STILL stays active!
      const forcedSyncRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sync',
        headers: { cookie: member1Cookie },
        payload: { forceOffboard: true },
      });
      expect(forcedSyncRes.statusCode).toBe(200);
      const forcedSync = forcedSyncRes.json() as IdpSyncResult;
      expect(forcedSync.usersOffboarded).toBe(2);
      expect(forcedSync.offboardSkippedReason).toBeNull();

      expect((await built.services.repo.getUserByEmail(`member5@${domain}`))?.status).toBe(
        'offboarded',
      );
      expect((await built.services.repo.getUserByEmail(`member6@${domain}`))?.status).toBe(
        'offboarded',
      );
      // Last active org_admin MUST NEVER be offboarded even with forceOffboard=true
      expect((await built.services.repo.getUser(member1.userId))?.status).toBe('active');
      expect((await built.services.repo.getUser(member1.userId))?.role).toBe('org_admin');
    });
  });

  // ---------------------------------------------------------------------------
  // Test 5 — Complete 5-Role RBAC & Segregation of Duties Sweep
  // ---------------------------------------------------------------------------
  it('Test 5: enforces exact 5-role RBAC & Segregation of Duties across /roles/matrix, exports, logs, admin writes, emergency top-ups, and read-only finops_viewer', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      bootstrapAdminEmail: '',
      bootstrapAdminPassword: '',
      sessionSecret: TEST_SESSION_SECRET,
      nodeEnv: 'test',
    });

    const orgAdminLogin = await loginForCookie(
      built,
      'admin@local.dev',
      'local-admin-password-change-me',
      '10.0.7.1',
    );
    expect(orgAdminLogin.statusCode).toBe(200);
    const orgAdminCookie = orgAdminLogin.cookie;
    const orgAdminUser = orgAdminLogin.body.user;

    // Create 4 additional role accounts in bu-engineering + 1 developer in bu-pilot
    const createLocalUser = async (spec: {
      email: string;
      displayName: string;
      buId: string;
      teamId: string;
      role: UserRole;
      password: string;
    }): Promise<User> => {
      const res = await built!.app.inject({
        method: 'POST',
        url: '/api/v1/hierarchy/users',
        headers: { cookie: orgAdminCookie },
        payload: {
          orgId: 'org-enterprise',
          ...spec,
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { user: User }).user;
    };

    const buAdmin = await createLocalUser({
      email: 'rbac-bu-admin@local.dev',
      displayName: 'RBAC BU Admin',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'bu_admin',
      password: 'Rbac-BuAdmin-Pass-123!',
    });
    const teamManager = await createLocalUser({
      email: 'rbac-team-mgr@local.dev',
      displayName: 'RBAC Team Manager',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'team_manager',
      password: 'Rbac-TeamMgr-Pass-123!',
    });
    const finopsViewer = await createLocalUser({
      email: 'rbac-finops@local.dev',
      displayName: 'RBAC FinOps Viewer',
      buId: 'bu-engineering',
      teamId: 'team-product',
      role: 'finops_viewer',
      password: 'Rbac-FinOps-Pass-123!',
    });
    const developer = await createLocalUser({
      email: 'rbac-dev@local.dev',
      displayName: 'RBAC Developer',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'developer',
      password: 'Rbac-DevUser-Pass-123!',
    });
    const otherBuDev = await createLocalUser({
      email: 'rbac-pilot-dev@local.dev',
      displayName: 'RBAC Pilot Developer',
      buId: 'bu-pilot',
      teamId: 'team-early-adopters',
      role: 'developer',
      password: 'Rbac-PilotDev-Pass-123!',
    });

    // Authenticate all 5 tested roles via real POST /api/v1/auth/login
    const cookies: Record<Exclude<UserRole, 'security_auditor'>, string> = {
      org_admin: orgAdminCookie,
      bu_admin: (
        await loginForCookie(built, buAdmin.email, 'Rbac-BuAdmin-Pass-123!', '10.0.7.2')
      ).cookie,
      team_manager: (
        await loginForCookie(built, teamManager.email, 'Rbac-TeamMgr-Pass-123!', '10.0.7.3')
      ).cookie,
      finops_viewer: (
        await loginForCookie(built, finopsViewer.email, 'Rbac-FinOps-Pass-123!', '10.0.7.4')
      ).cookie,
      developer: (
        await loginForCookie(built, developer.email, 'Rbac-DevUser-Pass-123!', '10.0.7.5')
      ).cookie,
    };
    for (const role of Object.keys(cookies) as Array<keyof typeof cookies>) {
      expect(cookies[role]).toMatch(/^agy_session=.+/);
    }

    // Also create a pending top-up request from developer so we can verify finops_viewer cannot decide it
    const pendingTopupRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: cookies.developer },
      payload: {
        scopeType: 'user',
        scopeId: developer.userId,
        requestedUsd: 50,
        durationDays: 7,
        justification: 'Sprint load test quota',
      },
    });
    expect(pendingTopupRes.statusCode).toBe(201);
    const pendingTopupId = (pendingTopupRes.json() as { requestId: string }).requestId;

    // -------------------------------------------------------------------------
    // 1. GET /api/v1/roles/matrix (4 Ops roles -> 200, developer -> 403; exact matrix & scoped counts)
    // -------------------------------------------------------------------------
    // Users breakdown:
    //   org-wide (6): org_admin(1 in bu-engineering/team-platform), bu_admin(1 in bu-engineering/team-platform),
    //                 team_manager(1 in bu-engineering/team-platform), finops_viewer(1 in bu-engineering/team-product),
    //                 developer(2: 1 in bu-engineering/team-platform, 1 in bu-pilot/team-early-adopters)
    //   bu-engineering (5): org_admin(1), bu_admin(1), team_manager(1), finops_viewer(1), developer(1)
    //   team-platform (4):  org_admin(1), bu_admin(1), team_manager(1), finops_viewer(0), developer(1)
    const expectedRoleCounts: Record<
      Exclude<UserRole, 'developer' | 'security_auditor'>,
      Record<UserRole, number>
    > = {
      org_admin: {
        org_admin: 1,
        bu_admin: 1,
        team_manager: 1,
        finops_viewer: 1,
        security_auditor: 0,
        developer: 2,
      },
      finops_viewer: {
        org_admin: 1,
        bu_admin: 1,
        team_manager: 1,
        finops_viewer: 1,
        security_auditor: 0,
        developer: 2,
      },
      bu_admin: {
        org_admin: 1,
        bu_admin: 1,
        team_manager: 1,
        finops_viewer: 1,
        security_auditor: 0,
        developer: 1,
      },
      team_manager: {
        org_admin: 1,
        bu_admin: 1,
        team_manager: 1,
        finops_viewer: 0,
        security_auditor: 0,
        developer: 1,
      },
    };

    for (const role of ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'] as const) {
      const res = await built.app.inject({
        method: 'GET',
        url: '/api/v1/roles/matrix',
        headers: { cookie: cookies[role] },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as RolesMatrixResponse;
      expect(body.currentUserRole).toBe(role);
      expect(body.segregationOfDuties).toEqual(SEGREGATION_OF_DUTIES_RULES);
      expect(body.roles).toHaveLength(ROLE_PERMISSIONS_MATRIX.length);

      for (const canonical of ROLE_PERMISSIONS_MATRIX) {
        const returned = body.roles.find((r) => r.role === canonical.role);
        expect(returned).toBeDefined();
        expect(returned).toMatchObject(canonical);
        expect(returned!.activeUserCount).toBe(expectedRoleCounts[role][canonical.role]);
      }
    }

    const devMatrixRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/roles/matrix',
      headers: { cookie: cookies.developer },
    });
    expect(devMatrixRes.statusCode).toBe(403);
    expect(devMatrixRes.json()).toMatchObject({ code: 'FORBIDDEN_ROLE' });

    // -------------------------------------------------------------------------
    // 2. GET /api/v1/analytics/usage/export.csv (4 Ops roles -> 200, developer -> 403)
    // -------------------------------------------------------------------------
    for (const role of ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'] as const) {
      const res = await built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/usage/export.csv',
        headers: { cookie: cookies[role] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
    }
    const devCsvRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage/export.csv',
      headers: { cookie: cookies.developer },
    });
    expect(devCsvRes.statusCode).toBe(403);

    // -------------------------------------------------------------------------
    // 3. GET /api/v1/logs/admin & GET /api/v1/logs/soc (org_admin & bu_admin -> 200; others -> 403)
    // -------------------------------------------------------------------------
    for (const path of ['/api/v1/logs/admin', '/api/v1/logs/soc']) {
      for (const role of ['org_admin', 'bu_admin'] as const) {
        const okRes = await built.app.inject({
          method: 'GET',
          url: path,
          headers: { cookie: cookies[role] },
        });
        expect(okRes.statusCode).toBe(200);
      }
      for (const role of ['team_manager', 'finops_viewer', 'developer'] as const) {
        const denyRes = await built.app.inject({
          method: 'GET',
          url: path,
          headers: { cookie: cookies[role] },
        });
        expect(denyRes.statusCode).toBe(403);
      }
    }

    // -------------------------------------------------------------------------
    // 4. org_admin-ONLY write endpoints (bu_admin, team_manager, finops_viewer, developer -> 403)
    // -------------------------------------------------------------------------
    const orgAdminOnlyRequests: Array<{
      method: 'POST' | 'PUT';
      url: string;
      payload: Record<string, unknown>;
      expectedOkStatus: number;
    }> = [
      {
        method: 'POST',
        url: '/api/v1/hierarchy/bus',
        payload: {
          orgId: 'org-enterprise',
          name: 'Data Science BU',
          costCenter: 'CC-DS',
          monthlyUsdLimit: 2000,
        },
        expectedOkStatus: 201,
      },
      {
        method: 'PUT',
        url: '/api/v1/ops/settings',
        payload: { defaultResetTimezone: 'UTC' },
        expectedOkStatus: 200,
      },
      {
        method: 'POST',
        url: '/api/v1/models',
        payload: {
          modelId: 'custom-rbac-test-model',
          displayName: 'Custom RBAC Test Model',
          provider: 'google',
          tier: 'pro',
          enabled: false,
          lifecycleStatus: 'draft',
          inputUsdPer1m: 1.0,
          outputUsdPer1m: 2.0,
        },
        expectedOkStatus: 201,
      },
      {
        method: 'PUT',
        url: '/api/v1/identity/config',
        payload: { syncIntervalMinutes: 20 },
        expectedOkStatus: 200,
      },
    ];

    for (const reqSpec of orgAdminOnlyRequests) {
      for (const role of ['bu_admin', 'team_manager', 'finops_viewer', 'developer'] as const) {
        const denyRes = await built.app.inject({
          method: reqSpec.method,
          url: reqSpec.url,
          headers: { cookie: cookies[role] },
          payload: reqSpec.payload,
        });
        expect(denyRes.statusCode).toBe(403);
      }
      const okRes = await built.app.inject({
        method: reqSpec.method,
        url: reqSpec.url,
        headers: { cookie: cookies.org_admin },
        payload: reqSpec.payload,
      });
      expect(okRes.statusCode).toBe(reqSpec.expectedOkStatus);
    }

    // -------------------------------------------------------------------------
    // 5. POST /api/v1/topups/emergency — RBAC & Segregation of Duties
    // -------------------------------------------------------------------------
    // finops_viewer, developer -> 403 (team_manager may boost own active members up to their ceiling,
    // verified in r3BudgetRequests.test.ts, but cannot boost self or a team envelope)
    for (const role of ['finops_viewer', 'developer'] as const) {
      const denyRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/topups/emergency',
        headers: { cookie: cookies[role] },
        payload: {
          scopeType: 'user',
          scopeId: developer.userId,
          amountUsd: 25,
          durationDays: 3,
          reason: 'Unauthorized role attempt',
        },
      });
      expect(denyRes.statusCode).toBe(403);
    }
    const tmTeamDeny = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.team_manager },
      payload: {
        scopeType: 'team',
        scopeId: developer.teamId,
        amountUsd: 25,
        reason: 'Team manager cannot boost team envelope',
      },
    });
    expect(tmTeamDeny.statusCode).toBe(403);

    // bu_admin on own BU -> 403 SELF_CAP_EDIT_FORBIDDEN
    const buOwnBuTopup = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.bu_admin },
      payload: {
        scopeType: 'bu',
        scopeId: buAdmin.buId,
        amountUsd: 500,
        durationDays: 7,
        reason: 'Self BU top-up attempt',
      },
    });
    expect(buOwnBuTopup.statusCode).toBe(403);
    expect(buOwnBuTopup.json()).toMatchObject({ code: 'SELF_CAP_EDIT_FORBIDDEN' });

    // bu_admin on own user -> 403 SELF_CAP_EDIT_FORBIDDEN
    const buOwnUserTopup = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.bu_admin },
      payload: {
        scopeType: 'user',
        scopeId: buAdmin.userId,
        amountUsd: 100,
        durationDays: 7,
        reason: 'Self user top-up attempt',
      },
    });
    expect(buOwnUserTopup.statusCode).toBe(403);
    expect(buOwnUserTopup.json()).toMatchObject({ code: 'SELF_CAP_EDIT_FORBIDDEN' });

    // bu_admin on another BU's team -> 403
    const buOtherTeamTopup = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.bu_admin },
      payload: {
        scopeType: 'team',
        scopeId: 'team-early-adopters',
        amountUsd: 200,
        durationDays: 7,
        reason: 'Cross-BU team top-up attempt',
      },
    });
    expect(buOtherTeamTopup.statusCode).toBe(403);

    // bu_admin on org_admin in own BU -> 403
    const buOrgAdminTopup = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.bu_admin },
      payload: {
        scopeType: 'user',
        scopeId: orgAdminUser.userId,
        amountUsd: 100,
        durationDays: 7,
        reason: 'Org admin target forbidden for bu_admin',
      },
    });
    expect(buOrgAdminTopup.statusCode).toBe(403);

    // bu_admin ALLOWED on a team in own BU (201) AND on another developer in own BU (201)
    const buOwnTeamTopup = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.bu_admin },
      payload: {
        scopeType: 'team',
        scopeId: 'team-platform',
        amountUsd: 250,
        durationDays: 7,
        reason: 'Release week surge for Platform Engineering',
      },
    });
    expect(buOwnTeamTopup.statusCode).toBe(201);

    const buOwnDevTopup = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.bu_admin },
      payload: {
        scopeType: 'user',
        scopeId: developer.userId,
        amountUsd: 75,
        durationDays: 5,
        reason: 'Incident mitigation burst for developer in own BU',
      },
    });
    expect(buOwnDevTopup.statusCode).toBe(201);

    // org_admin ALLOWED on BU (201)
    const orgAdminBuTopup = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: cookies.org_admin },
      payload: {
        scopeType: 'bu',
        scopeId: 'bu-engineering',
        amountUsd: 1000,
        durationDays: 14,
        reason: 'Org-level quarterly engineering burst',
      },
    });
    expect(orgAdminBuTopup.statusCode).toBe(201);

    // -------------------------------------------------------------------------
    // 6. finops_viewer strictly read-only on top-ups, budgets, hierarchy, and identity
    // -------------------------------------------------------------------------
    // Read-only analytics/overview/health/topups succeed (200)
    for (const readPath of [
      '/api/v1/overview',
      '/api/v1/hierarchy',
      '/api/v1/users',
      '/api/v1/topups',
      '/api/v1/ops/health-summary',
      '/api/v1/logs/finops',
    ]) {
      const okRead = await built.app.inject({
        method: 'GET',
        url: readPath,
        headers: { cookie: cookies.finops_viewer },
      });
      expect(okRead.statusCode).toBe(200);
    }

    // All governance writes MUST fail with 403 for finops_viewer
    const finopsForbiddenWrites: Array<{
      method: 'POST' | 'PUT' | 'PATCH';
      url: string;
      payload: Record<string, unknown>;
    }> = [
      // Top-ups (decide, emergency, and requesting for another user)
      {
        method: 'POST',
        url: `/api/v1/topups/${pendingTopupId}/decide`,
        payload: { decision: 'approved', decisionNote: 'Unauthorized FinOps approve' },
      },
      {
        method: 'POST',
        url: '/api/v1/topups/emergency',
        payload: {
          scopeType: 'user',
          scopeId: developer.userId,
          amountUsd: 50,
          durationDays: 7,
          reason: 'Unauthorized FinOps emergency top-up',
        },
      },
      {
        method: 'POST',
        url: '/api/v1/topups',
        payload: {
          scopeType: 'user',
          scopeId: otherBuDev.userId,
          requestedUsd: 50,
          durationDays: 7,
          justification: 'Unauthorized cross-user top-up request',
        },
      },
      // Budgets (single policy update & bulk apply)
      {
        method: 'PUT',
        url: `/api/v1/budgets/user/${developer.userId}`,
        payload: { monthlyUsdLimit: 500 },
      },
      {
        method: 'POST',
        url: '/api/v1/budgets/bulk-apply',
        payload: { teamId: 'team-platform', monthlyUsdLimit: 300 },
      },
      // Hierarchy (BU, Team, User create/update/password)
      {
        method: 'POST',
        url: '/api/v1/hierarchy/bus',
        payload: { orgId: 'org-enterprise', name: 'Forbidden BU', monthlyUsdLimit: 500 },
      },
      {
        method: 'POST',
        url: '/api/v1/hierarchy/teams',
        payload: { buId: 'bu-engineering', name: 'Forbidden Team', managerEmail: 'x@local.dev' },
      },
      {
        method: 'POST',
        url: '/api/v1/hierarchy/users',
        payload: {
          email: 'forbidden-user@local.dev',
          displayName: 'Forbidden User',
          orgId: 'org-enterprise',
          buId: 'bu-engineering',
          teamId: 'team-platform',
          role: 'developer',
        },
      },
      {
        method: 'PATCH',
        url: `/api/v1/hierarchy/users/${developer.userId}`,
        payload: { role: 'bu_admin' },
      },
      {
        method: 'POST',
        url: `/api/v1/hierarchy/users/${developer.userId}/password`,
        payload: { password: 'Forbidden-Reset-123!' },
      },
      // Identity (config, sources, sync, mappings)
      {
        method: 'PUT',
        url: '/api/v1/identity/config',
        payload: { autoOffboardEnabled: false },
      },
      {
        method: 'POST',
        url: '/api/v1/identity/sources',
        payload: { name: 'Forbidden Source', provider: 'entra_id' },
      },
      {
        method: 'POST',
        url: '/api/v1/identity/sync',
        payload: {},
      },
      {
        method: 'POST',
        url: '/api/v1/identity/mappings',
        payload: {
          idpProvider: 'entra_id',
          idpGroupId: 'grp-forbidden',
          idpGroupName: 'Forbidden Group',
          teamId: 'team-platform',
          assignedRole: 'developer',
        },
      },
    ];

    for (const writeReq of finopsForbiddenWrites) {
      const res = await built.app.inject({
        method: writeReq.method,
        url: writeReq.url,
        headers: { cookie: cookies.finops_viewer },
        payload: writeReq.payload,
      });
      expect(res.statusCode, `finops_viewer ${writeReq.method} ${writeReq.url}`).toBe(403);
    }
  });

  // ---------------------------------------------------------------------------
  // Test 7 — Bootstrap Reset Job Scoped Redis Flush (All 13 Prefixes) & Sync
  // ---------------------------------------------------------------------------
  it('Test 7: runBootstrapResetJob flushes all 13 scoped agy:* prefixes via SCAN, preserves unrelated keys, and syncs policies + user identities to Redis', async () => {
    expect(SCOPED_REDIS_PREFIXES).toEqual([
      'agy:policy:',
      'agy:spend:',
      'agy:inflight:',
      'agy:alerted:',
      'agy:model:',
      'agy:ops:',
      'agy:alerts:',
      'agy:user_email:',
      'agy:user_id:',
      'agy:revoked:',
      'agy:broker:',
      'agy:dpop:',
      'agy:ma:',
      'agy:settled:',
      'agy:cache_share:',
    ]);

    const kv = new Map<string, string>([
      ['agy:spend:user_monthly:stale-user:2026-12', '5000000'],
      ['agy:inflight:user_monthly:stale-user:2026-12', '250000'],
      ['agy:alerted:user_monthly:stale-user:2026-12:80', '1'],
      ['agy:alerts:recent', '[{"id":"stale-alert"}]'],
      ['agy:user_email:stale.user@legacy.example', '{"user_id":"stale-user","status":"active"}'],
      ['agy:user_id:stale-user', '{"user_id":"stale-user","status":"active"}'],
      ['agy:revoked:device:stale-device', '1'],
      ['agy:broker:jwks', '{"keys":[{"kid":"stale-kid"}]}'],
      ['agy:dpop:jti:stale-jti-hash', '1'],
      ['agy:ma:v1:stale-prompt-hash', '{"action":"allow"}'],
      ['agy:settled:stale-req-id', '1'],
      ['agy:cache_share:stale-user:conv-1', '0.5'],
      // Unrelated keys that MUST NOT be deleted
      ['litellm:cache:completion:abc', '{"cached":true}'],
      ['unrelated:session:xyz', 'keep-me'],
      ['agy:external_unscoped:keep', 'keep-unscoped-agy-key'],
    ]);
    const hashes = new Map<string, Record<string, string>>([
      ['agy:policy:user:stale-user', { limit_micro_usd: '1000000' }],
      ['agy:model:stale-legacy-model', { enabled: 'true' }],
      ['agy:ops:settings', { model_armor_mode: 'audit' }],
    ]);

    const scanCalls: Array<unknown[]> = [];
    const deletedKeys: string[] = [];
    let flushAllCalled = false;
    let flushDbCalled = false;
    let scanSnapshot: string[] = [];

    const mockRedis = {
      scan: async (cursor: string, ...args: unknown[]) => {
        scanCalls.push([cursor, ...args]);
        if (cursor === '0') {
          const allKeys = Array.from(new Set([...kv.keys(), ...hashes.keys()]));
          const matchIdx = args.indexOf('MATCH');
          const pattern = matchIdx >= 0 ? String(args[matchIdx + 1] ?? '*') : '*';
          const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
          scanSnapshot = allKeys.filter((k) =>
            pattern.endsWith('*') ? k.startsWith(prefix) : k === pattern,
          );
        }
        const offset = Number(cursor);
        const pageSize = 5; // Force multi-page incremental SCAN
        const batch = scanSnapshot.slice(offset, offset + pageSize);
        const nextOffset = offset + pageSize;
        const nextCursor = nextOffset < scanSnapshot.length ? String(nextOffset) : '0';
        return [nextCursor, batch] as [string, string[]];
      },
      del: async (...keys: string[]) => {
        let count = 0;
        for (const key of keys) {
          const existed = kv.delete(key) || hashes.delete(key);
          if (existed) {
            deletedKeys.push(key);
            count += 1;
          }
        }
        return count;
      },
      flushall: async () => {
        flushAllCalled = true;
        throw new Error('FLUSHALL must never be called');
      },
      flushdb: async () => {
        flushDbCalled = true;
        throw new Error('FLUSHDB must never be called');
      },
      hset: async (key: string, fields: Record<string, string>) => {
        const existing = hashes.get(key) ?? {};
        hashes.set(key, { ...existing, ...fields });
        return Object.keys(fields).length;
      },
      hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
      set: async (key: string, val: string) => {
        kv.set(key, val);
        return 'OK';
      },
      get: async (key: string) => kv.get(key) ?? null,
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

    const syncPoliciesSpy = vi.spyOn(BudgetEngine.prototype, 'syncAllPoliciesToRedis');
    const syncIdentitiesSpy = vi.spyOn(BudgetEngine.prototype, 'syncAllUserIdentitiesToRedis');

    const resetRes = await runBootstrapResetJob(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: ':memory:',
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'local_pilot',
        bootstrapAdminEmail: 'platform.admin@enterprise.io',
        bootstrapAdminPassword: 'BootstrapResetPassword-2026!',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: mockRedis },
    );

    // 1. Strictly incremental SCAN — never FLUSHALL/FLUSHDB — and all 15 stale keys deleted
    expect(flushAllCalled).toBe(false);
    expect(flushDbCalled).toBe(false);
    expect(scanCalls.length).toBeGreaterThan(1);
    expect(scanCalls[0]).toEqual(['0', 'MATCH', 'agy:*', 'COUNT', 200]);
    expect(resetRes.redisKeysDeleted).toBe(15);

    // Every stale key across all 15 prefixes was flushed during reset
    expect(deletedKeys).toHaveLength(15);
    expect(deletedKeys).toEqual(
      expect.arrayContaining([
        'agy:policy:user:stale-user',
        'agy:spend:user_monthly:stale-user:2026-12',
        'agy:inflight:user_monthly:stale-user:2026-12',
        'agy:alerted:user_monthly:stale-user:2026-12:80',
        'agy:model:stale-legacy-model',
        'agy:ops:settings',
        'agy:alerts:recent',
        'agy:user_email:stale.user@legacy.example',
        'agy:user_id:stale-user',
        'agy:revoked:device:stale-device',
        'agy:broker:jwks',
        'agy:dpop:jti:stale-jti-hash',
        'agy:ma:v1:stale-prompt-hash',
        'agy:settled:stale-req-id',
        'agy:cache_share:stale-user:conv-1',
      ]),
    );
    expect(hashes.has('agy:policy:user:stale-user')).toBe(false);
    expect(kv.has('agy:spend:user_monthly:stale-user:2026-12')).toBe(false);
    expect(kv.has('agy:inflight:user_monthly:stale-user:2026-12')).toBe(false);
    expect(kv.has('agy:alerted:user_monthly:stale-user:2026-12:80')).toBe(false);
    expect(hashes.has('agy:model:stale-legacy-model')).toBe(false);
    expect(kv.has('agy:alerts:recent')).toBe(false);
    expect(kv.has('agy:user_email:stale.user@legacy.example')).toBe(false);
    expect(kv.has('agy:user_id:stale-user')).toBe(false);
    expect(kv.has('agy:revoked:device:stale-device')).toBe(false);
    expect(kv.has('agy:broker:jwks')).toBe(false);
    expect(kv.has('agy:dpop:jti:stale-jti-hash')).toBe(false);
    expect(kv.has('agy:ma:v1:stale-prompt-hash')).toBe(false);

    // Unrelated and non-scoped Redis keys were strictly preserved
    expect(kv.get('litellm:cache:completion:abc')).toBe('{"cached":true}');
    expect(kv.get('unrelated:session:xyz')).toBe('keep-me');
    expect(kv.get('agy:external_unscoped:keep')).toBe('keep-unscoped-agy-key');

    // 2. Both starter budget policies AND bootstrapped user identities were synced to Redis
    expect(syncPoliciesSpy).toHaveBeenCalledTimes(1);
    expect(syncIdentitiesSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(syncIdentitiesSpy.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(
      syncPoliciesSpy.mock.invocationCallOrder[0]!,
    );
    expect(resetRes.policiesSyncedToRedis).toBe(true);
    expect(hashes.has('agy:policy:org:org-enterprise')).toBe(true);
    expect(hashes.has('agy:policy:bu:bu-engineering')).toBe(true);
    expect(hashes.has('agy:policy:team:team-platform')).toBe(true);

    const syncedEmailRaw = kv.get('agy:user_email:platform.admin@enterprise.io');
    expect(syncedEmailRaw).toBeDefined();
    const syncedIdentity = JSON.parse(syncedEmailRaw!) as {
      org_id: string;
      bu_id: string;
      team_id: string;
      user_id: string;
      user_email: string;
      status: string;
      role: string;
      team_active: boolean;
    };
    expect(syncedIdentity.user_email).toBe('platform.admin@enterprise.io');
    expect(syncedIdentity.org_id).toBe('org-enterprise');
    expect(syncedIdentity.status).toBe('active');
    expect(syncedIdentity.role).toBe('org_admin');
    expect(syncedIdentity.team_active).toBe(true);
    expect(kv.get(`agy:user_id:${syncedIdentity.user_id}`)).toBe(syncedEmailRaw);
    expect(resetRes.brokerJwksSyncedToRedis).toBe(false);
  });

  it('Test 8: runBootstrapResetJob re-publishes fresh ES256 agy:broker:jwks when BROKER_SIGNING_PRIVATE_KEY_PEM is configured, and /jwks.json + /identity/sync uphold contracts', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const signingPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const expectedCrypto = new BrokerCryptoService({
      brokerSigningPrivateKeyPem: signingPem,
      citizenIdPepper: '',
      nodeEnv: 'test',
    });
    const expectedJwks = expectedCrypto.getPublicJwks();

    const kv = new Map<string, string>([
      ['agy:broker:jwks', '{"keys":[{"kid":"stale-kid-before-reset"}]}'],
    ]);
    const hashes = new Map<string, Record<string, string>>();
    const mockRedis = {
      scan: async (cursor: string) => {
        if (cursor !== '0') return ['0', []] as [string, string[]];
        const allKeys = Array.from(new Set([...kv.keys(), ...hashes.keys()])).filter((k) =>
          k.startsWith('agy:'),
        );
        return ['0', allKeys] as [string, string[]];
      },
      del: async (...keys: string[]) => {
        let count = 0;
        for (const key of keys) {
          if (kv.delete(key) || hashes.delete(key)) count += 1;
        }
        return count;
      },
      hset: async (key: string, fields: Record<string, string>) => {
        hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
        return Object.keys(fields).length;
      },
      hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
      set: async (key: string, val: string) => {
        kv.set(key, val);
        return 'OK';
      },
      get: async (key: string) => kv.get(key) ?? null,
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

    const resetRes = await runBootstrapResetJob(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: ':memory:',
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'local_pilot',
        bootstrapAdminEmail: 'platform.admin@enterprise.io',
        bootstrapAdminPassword: 'BootstrapResetPassword-2026!',
        brokerSigningPrivateKeyPem: signingPem,
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: mockRedis },
    );

    expect(resetRes.redisKeysDeleted).toBe(1);
    expect(resetRes.brokerJwksSyncedToRedis).toBe(true);
    expect(kv.get('agy:broker:jwks')).toBe(JSON.stringify(expectedJwks));

    // Also verify Control Plane self-heals agy:broker:jwks on GET /api/v1/broker/.well-known/jwks.json
    // and returns roleManagementMode on POST /api/v1/identity/sync?dryRun=true
    const built = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: ':memory:',
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'platform.admin@enterprise.io',
        bootstrapAdminPassword: 'BootstrapResetPassword-2026!',
        brokerSigningPrivateKeyPem: signingPem,
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: mockRedis },
    );

    try {
      // Simulate external Redis deletion of agy:broker:jwks after startup
      kv.delete('agy:broker:jwks');
      expect(kv.has('agy:broker:jwks')).toBe(false);
      (
        built.services.budgetEngine as unknown as { lastBrokerJwksEnsureAt: number }
      ).lastBrokerJwksEnsureAt = 0;
      const jwksRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/broker/.well-known/jwks.json',
      });
      expect(jwksRes.statusCode).toBe(200);
      expect(jwksRes.json()).toEqual(expectedJwks);
      expect(kv.get('agy:broker:jwks')).toBe(JSON.stringify(expectedJwks));

      // Verify POST /api/v1/identity/sync?dryRun=true returns top-level roleManagementMode
      const adminLogin = await loginForCookie(
        built,
        'platform.admin@enterprise.io',
        'BootstrapResetPassword-2026!',
      );
      expect(adminLogin.statusCode).toBe(200);
      const dryRunRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sync?dryRun=true',
        headers: { cookie: adminLogin.cookie },
        payload: {},
      });
      expect(dryRunRes.statusCode).toBe(200);
      const dryRunBody = dryRunRes.json() as IdpSyncResult;
      expect(dryRunBody.roleManagementMode).toBe('platform_managed');
    } finally {
      await built.app.close();
    }
  });
});
