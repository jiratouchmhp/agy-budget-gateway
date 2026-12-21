import crypto from 'node:crypto';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BulkAssignUsersResponse,
  DeleteScopeResponse,
  EcP256PublicJwk,
  HierarchyTreeResponse,
  Organization,
  PaginatedUsersResponse,
  Team,
  User,
} from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';
import { computeJwkThumbprint } from '../services/brokerCrypto.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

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

const TEST_SESSION_SECRET = 'scope-lifecycle-test-session-secret-min-32-chars';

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

async function cookieFor(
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
): Promise<{ deviceId: string; keyPair: TestDeviceKeyPair }> {
  const ops = await built.services.repo.getOpsSettings();
  const controlPlaneHost = ops.controlPlaneHost.replace(/\/+$/, '');
  const keyPair = generateDeviceKeyPair();
  const pkce = makePkcePair();

  const startRes = await built.app.inject({
    method: 'POST',
    url: '/api/v1/broker/device/start',
    payload: {
      deviceName,
      os: 'darwin',
      arch: 'arm64',
      clientVersion: '1.2.0',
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

describe('Scope Lifecycle Management, Atomic Reassignment, Bulk Assignment & Permanent User Delete', () => {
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

  async function createBootstrappedApp(authMode: 'local_pilot' | 'dev_open' = 'local_pilot') {
    const redis = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'bootstrap',
        authMode,
        bootstrapAdminEmail: 'admin@local.dev',
        bootstrapAdminPassword: 'local-admin-password-change-me',
        sessionSecret: TEST_SESSION_SECRET,
        nodeEnv: 'test',
        logLevel: 'silent',
      },
      {
        redisClient: redis.mockRedis,
      },
    );
    await built.services.budgetEngine.syncAllPoliciesToRedis();
    const admin = (await built.services.repo.getUserByEmail('admin@local.dev'))!;
    const adminCookie = await cookieFor(built, admin);
    return { built, redis, admin, adminCookie };
  }

  // ---------------------------------------------------------------------------
  // 1. Organization Rename & Delete
  // ---------------------------------------------------------------------------
  it('Org Rename & Delete: renames org & costCenter with audit, protects last/non-empty org, and deletes extra empty org + Redis policy', async () => {
    const { built: appCtx, redis, adminCookie } = await createBootstrappedApp();

    // Create a BU admin to verify org delete RBAC protection
    const buAdmin = await appCtx.services.repo.createUser({
      email: 'buadmin@local.dev',
      displayName: 'BU Admin',
      orgId: 'org-enterprise',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'bu_admin',
      status: 'active',
      idpProvider: 'standalone_local',
    });
    const buAdminCookie = await cookieFor(appCtx, buAdmin);

    // Rename org & update costCenter
    const patchRes = await appCtx.app.inject({
      method: 'PATCH',
      url: '/api/v1/hierarchy/orgs/org-enterprise',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Acme Cloud Engineering',
        costCenter: 'CC-ACME-4200',
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const updatedOrg = patchRes.json() as Organization;
    expect(updatedOrg.name).toBe('Acme Cloud Engineering');
    expect(updatedOrg.costCenter).toBe('CC-ACME-4200');

    // Verify hierarchy reflects updated org metadata
    const hierRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/hierarchy',
      headers: { cookie: adminCookie },
    });
    expect(hierRes.statusCode).toBe(200);
    const tree = hierRes.json() as HierarchyTreeResponse;
    expect(tree.organizations[0].name).toBe('Acme Cloud Engineering');
    expect(tree.organizations[0].costCenter).toBe('CC-ACME-4200');

    // Verify org.update audit recorded
    const updateAudits = await appCtx.services.repo.listAdminAuditEvents({ action: 'org.update' });
    expect(updateAudits.total).toBe(1);
    expect(updateAudits.events[0].targetId).toBe('org-enterprise');
    expect(updateAudits.events[0].summary).toContain('Acme Cloud Engineering');

    // Deleting the sole active organization must fail with 409 LAST_ORG_PROTECTED
    const deleteLastRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/orgs/org-enterprise',
      headers: { cookie: adminCookie },
    });
    expect(deleteLastRes.statusCode).toBe(409);
    expect(deleteLastRes.json()).toMatchObject({ code: 'LAST_ORG_PROTECTED' });

    // Create a second org that contains a BU (non-empty)
    const createNonEmptyOrg = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/orgs',
      headers: { cookie: adminCookie },
      payload: { orgId: 'org-nonempty', name: 'Non-Empty Org', monthlyUsdLimit: 4000 },
    });
    expect(createNonEmptyOrg.statusCode).toBe(201);

    const createChildBu = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/bus',
      headers: { cookie: adminCookie },
      payload: {
        buId: 'bu-nonempty-child',
        orgId: 'org-nonempty',
        name: 'Child BU',
        monthlyUsdLimit: 1000,
      },
    });
    expect(createChildBu.statusCode).toBe(201);

    // Deleting non-empty org must fail with 409 ORG_NOT_EMPTY and report buCount
    const deleteNonEmptyRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/orgs/org-nonempty',
      headers: { cookie: adminCookie },
    });
    expect(deleteNonEmptyRes.statusCode).toBe(409);
    expect(deleteNonEmptyRes.json()).toMatchObject({
      code: 'ORG_NOT_EMPTY',
      buCount: 1,
    });

    // Create an extra empty org (syncs Redis policy)
    const createEmptyOrg = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/orgs',
      headers: { cookie: adminCookie },
      payload: { orgId: 'org-extra-empty', name: 'Extra Empty Org', monthlyUsdLimit: 2500 },
    });
    expect(createEmptyOrg.statusCode).toBe(201);
    expect(redis.hashes.has('agy:policy:org:org-extra-empty')).toBe(true);

    // BU admin must be blocked from deleting any org (403)
    const buAdminDeleteOrgRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/orgs/org-extra-empty',
      headers: { cookie: buAdminCookie },
    });
    expect(buAdminDeleteOrgRes.statusCode).toBe(403);

    // Org admin deletes extra empty org -> 200 + Redis policy deleted + DB cleaned + audit recorded
    const deleteEmptyRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/orgs/org-extra-empty',
      headers: { cookie: adminCookie },
    });
    expect(deleteEmptyRes.statusCode).toBe(200);
    expect(deleteEmptyRes.json() as DeleteScopeResponse).toEqual({
      deleted: true,
      scopeType: 'org',
      scopeId: 'org-extra-empty',
    });
    expect(await appCtx.services.repo.getOrganization('org-extra-empty')).toBeNull();
    expect(await appCtx.services.repo.getBudgetPolicy('org', 'org-extra-empty')).toBeNull();
    expect(redis.hashes.has('agy:policy:org:org-extra-empty')).toBe(false);

    const deleteAudits = await appCtx.services.repo.listAdminAuditEvents({ action: 'org.delete' });
    expect(deleteAudits.total).toBe(1);
    expect(deleteAudits.events[0].targetId).toBe('org-extra-empty');
  });

  // ---------------------------------------------------------------------------
  // 2. Business Unit Delete & Atomic Reassignment (Query Param AND Body)
  // ---------------------------------------------------------------------------
  it('BU Delete & Reassignment: blocks bu_admin, reports BU_NOT_EMPTY counts, atomically reassigns via query AND body, syncs Redis, and protects last active BU', async () => {
    const { built: appCtx, redis, adminCookie } = await createBootstrappedApp();

    // Create BU admin in bu-engineering
    const buAdmin = await appCtx.services.repo.createUser({
      email: 'buadmin-eng@local.dev',
      displayName: 'Eng BU Admin',
      orgId: 'org-enterprise',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'bu_admin',
      status: 'active',
      idpProvider: 'standalone_local',
    });
    const buAdminCookie = await cookieFor(appCtx, buAdmin);

    // Create a third BU ("Data Platform") with a team, a member, and an IdP group mapping
    const createBuRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/bus',
      headers: { cookie: adminCookie },
      payload: {
        buId: 'bu-data',
        orgId: 'org-enterprise',
        name: 'Data Platform',
        costCenter: 'CC-DATA',
        monthlyUsdLimit: 2000,
      },
    });
    expect(createBuRes.statusCode).toBe(201);
    expect(redis.hashes.has('agy:policy:bu:bu-data')).toBe(true);

    const createTeamRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/teams',
      headers: { cookie: adminCookie },
      payload: {
        teamId: 'team-mlops',
        orgId: 'org-enterprise',
        buId: 'bu-data',
        name: 'ML Ops',
        managerEmail: 'admin@local.dev',
        monthlyUsdLimit: 1200,
      },
    });
    expect(createTeamRes.statusCode).toBe(201);

    const createDataUserRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'ml.eng@local.dev',
        displayName: 'ML Engineer',
        orgId: 'org-enterprise',
        buId: 'bu-data',
        teamId: 'team-mlops',
        role: 'developer',
      },
    });
    expect(createDataUserRes.statusCode).toBe(201);
    const mlUser = (createDataUserRes.json() as { user: User }).user;

    const dataMapping = await appCtx.services.repo.createIdpGroupMapping({
      idpProvider: 'gcp_cloud_identity',
      idpGroupId: 'ml-ops-group@example.com',
      idpGroupName: 'ML Ops Group',
      orgId: 'org-enterprise',
      buId: 'bu-data',
      teamId: 'team-mlops',
      assignedRole: 'developer',
      priority: 100,
    });

    // Verify bu_admin is blocked from deleting any BU (403)
    const buAdminDelRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/bus/bu-data',
      headers: { cookie: buAdminCookie },
    });
    expect(buAdminDelRes.statusCode).toBe(403);

    // Deleting non-empty BU without reassignToBuId -> 409 BU_NOT_EMPTY with teamCount & userCount
    const notEmptyRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/bus/bu-data',
      headers: { cookie: adminCookie },
    });
    expect(notEmptyRes.statusCode).toBe(409);
    expect(notEmptyRes.json()).toMatchObject({
      code: 'BU_NOT_EMPTY',
      teamCount: 1,
      userCount: 1,
      mappingCount: 1,
    });

    // Self-reassignment rejected (400)
    const selfReassignRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/bus/bu-data?reassignToBuId=bu-data',
      headers: { cookie: adminCookie },
    });
    expect(selfReassignRes.statusCode).toBe(400);
    expect(selfReassignRes.json()).toMatchObject({ code: 'INVALID_REASSIGN_TARGET' });

    // Reassign via QUERY PARAMETER (?reassignToBuId=bu-engineering)
    const delQueryRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/bus/bu-data?reassignToBuId=bu-engineering',
      headers: { cookie: adminCookie },
    });
    expect(delQueryRes.statusCode).toBe(200);
    expect(delQueryRes.json() as DeleteScopeResponse).toEqual({
      deleted: true,
      scopeType: 'bu',
      scopeId: 'bu-data',
      reassignedTeams: 1,
      reassignedUsers: 1,
      reassignedMappings: 1,
    });

    // Verify DB & Redis state after query-param reassignment
    expect(await appCtx.services.repo.getBusinessUnit('bu-data')).toBeNull();
    expect(await appCtx.services.repo.getBudgetPolicy('bu', 'bu-data')).toBeNull();
    expect(redis.hashes.has('agy:policy:bu:bu-data')).toBe(false);

    const movedTeam = await appCtx.services.repo.getTeam('team-mlops');
    expect(movedTeam?.buId).toBe('bu-engineering');

    const movedMlUser = await appCtx.services.repo.getUser(mlUser.userId);
    expect(movedMlUser?.buId).toBe('bu-engineering');
    expect(movedMlUser?.teamId).toBe('team-mlops');

    const redisMlIdentity = JSON.parse(redis.kv.get(`agy:user_id:${mlUser.userId}`) ?? '{}') as {
      bu_id?: string;
      team_id?: string;
    };
    expect(redisMlIdentity.bu_id).toBe('bu-engineering');
    expect(redisMlIdentity.team_id).toBe('team-mlops');

    const redisMlEmail = JSON.parse(redis.kv.get('agy:user_email:ml.eng@local.dev') ?? '{}') as {
      bu_id?: string;
    };
    expect(redisMlEmail.bu_id).toBe('bu-engineering');

    const movedDataMapping = await appCtx.services.repo.getIdpGroupMapping(dataMapping.mappingId);
    expect(movedDataMapping?.buId).toBe('bu-engineering');

    // Now seed a user + IdP mapping inside bu-pilot and delete bu-pilot via JSON BODY
    const pilotUserRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'pilot.user@local.dev',
        displayName: 'Pilot User',
        orgId: 'org-enterprise',
        buId: 'bu-pilot',
        teamId: 'team-early-adopters',
        role: 'developer',
      },
    });
    expect(pilotUserRes.statusCode).toBe(201);
    const pilotUser = (pilotUserRes.json() as { user: User }).user;

    const pilotMapping = await appCtx.services.repo.createIdpGroupMapping({
      idpProvider: 'entra_id',
      idpGroupId: 'pilot-group-uuid',
      idpGroupName: 'Pilot Group',
      orgId: 'org-enterprise',
      buId: 'bu-pilot',
      teamId: 'team-early-adopters',
      assignedRole: 'developer',
      priority: 100,
    });
    expect(redis.hashes.has('agy:policy:bu:bu-pilot')).toBe(true);

    // Reassign via JSON BODY ({ reassignToBuId: 'bu-engineering' })
    const delBodyRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/bus/bu-pilot',
      headers: { cookie: adminCookie },
      payload: { reassignToBuId: 'bu-engineering' },
    });
    expect(delBodyRes.statusCode).toBe(200);
    expect(delBodyRes.json() as DeleteScopeResponse).toEqual({
      deleted: true,
      scopeType: 'bu',
      scopeId: 'bu-pilot',
      reassignedTeams: 1,
      reassignedUsers: 1,
      reassignedMappings: 1,
    });

    expect(await appCtx.services.repo.getBusinessUnit('bu-pilot')).toBeNull();
    expect(redis.hashes.has('agy:policy:bu:bu-pilot')).toBe(false);
    expect((await appCtx.services.repo.getTeam('team-early-adopters'))?.buId).toBe('bu-engineering');
    expect((await appCtx.services.repo.getUser(pilotUser.userId))?.buId).toBe('bu-engineering');
    expect((await appCtx.services.repo.getIdpGroupMapping(pilotMapping.mappingId))?.buId).toBe(
      'bu-engineering',
    );
    const redisPilotIdentity = JSON.parse(
      redis.kv.get(`agy:user_id:${pilotUser.userId}`) ?? '{}',
    ) as { bu_id?: string };
    expect(redisPilotIdentity.bu_id).toBe('bu-engineering');

    // Audit trail recorded both BU deletions
    const buDeleteAudits = await appCtx.services.repo.listAdminAuditEvents({ action: 'bu.delete' });
    expect(buDeleteAudits.total).toBe(2);

    // Only one active BU remains (bu-engineering) -> deleting it must fail with 409 LAST_BU_PROTECTED
    const lastBuRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/bus/bu-engineering',
      headers: { cookie: adminCookie },
    });
    expect(lastBuRes.statusCode).toBe(409);
    expect(lastBuRes.json()).toMatchObject({ code: 'LAST_BU_PROTECTED' });
  });

  // ---------------------------------------------------------------------------
  // 3. Team Move Across BUs, Team Delete & Reassignment, idp_config.defaultTeamId & BU Admin Scope
  // ---------------------------------------------------------------------------
  it('Team Move, Delete & Reassignment: moving team updates members buId + Redis, reassigns users/mappings/idp_config.defaultTeamId, enforces bu_admin scope, and protects last team', async () => {
    const { built: appCtx, redis, adminCookie } = await createBootstrappedApp();

    // Provision a BU admin in bu-engineering and a developer in team-product
    const buAdminRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'buadmin.team@local.dev',
        displayName: 'BU Admin',
        orgId: 'org-enterprise',
        buId: 'bu-engineering',
        teamId: 'team-platform',
        role: 'bu_admin',
      },
    });
    expect(buAdminRes.statusCode).toBe(201);
    const buAdmin = (buAdminRes.json() as { user: User }).user;
    const buAdminCookie = await cookieFor(appCtx, buAdmin);

    const moverRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'mover@local.dev',
        displayName: 'Mover Dev',
        orgId: 'org-enterprise',
        buId: 'bu-engineering',
        teamId: 'team-product',
        role: 'developer',
      },
    });
    expect(moverRes.statusCode).toBe(201);
    const mover = (moverRes.json() as { user: User }).user;

    // 1. Move team-product from bu-engineering -> bu-pilot
    const moveTeamRes = await appCtx.app.inject({
      method: 'PATCH',
      url: '/api/v1/hierarchy/teams/team-product',
      headers: { cookie: adminCookie },
      payload: { buId: 'bu-pilot' },
    });
    expect(moveTeamRes.statusCode).toBe(200);
    expect((moveTeamRes.json() as Team).buId).toBe('bu-pilot');

    // Member's buId must be updated in DB AND Redis immediately
    const moverAfterMove = await appCtx.services.repo.getUser(mover.userId);
    expect(moverAfterMove?.buId).toBe('bu-pilot');
    expect(moverAfterMove?.teamId).toBe('team-product');
    const moverRedisAfterMove = JSON.parse(
      redis.kv.get(`agy:user_id:${mover.userId}`) ?? '{}',
    ) as { bu_id?: string; team_id?: string };
    expect(moverRedisAfterMove.bu_id).toBe('bu-pilot');
    expect(moverRedisAfterMove.team_id).toBe('team-product');

    // 2. Point idp_config.defaultTeamId and an IdP group mapping at team-product
    await appCtx.services.repo.upsertIdpConfig({ defaultTeamId: 'team-product' });
    const teamMapping = await appCtx.services.repo.createIdpGroupMapping({
      idpProvider: 'gcp_cloud_identity',
      idpGroupId: 'product-eng@example.com',
      idpGroupName: 'Product Engineering',
      orgId: 'org-enterprise',
      buId: 'bu-pilot',
      teamId: 'team-product',
      assignedRole: 'developer',
      priority: 50,
    });

    // 3. bu_admin (in bu-engineering) cannot delete team-product (in bu-pilot) -> 403 FORBIDDEN_BU_SCOPE
    const buAdminCrossDel = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-product?reassignToTeamId=team-early-adopters',
      headers: { cookie: buAdminCookie },
    });
    expect(buAdminCrossDel.statusCode).toBe(403);
    expect(buAdminCrossDel.json()).toMatchObject({ code: 'FORBIDDEN_BU_SCOPE' });

    // Create a second team in bu-engineering so bu_admin can test cross-BU reassign rejection vs in-BU delete
    const tempTeamRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/teams',
      headers: { cookie: buAdminCookie },
      payload: {
        teamId: 'team-eng-sub',
        orgId: 'org-enterprise',
        buId: 'bu-engineering',
        name: 'Eng Subteam',
        managerEmail: 'buadmin.team@local.dev',
        monthlyUsdLimit: 800,
      },
    });
    expect(tempTeamRes.statusCode).toBe(201);

    const subDevRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: buAdminCookie },
      payload: {
        email: 'subdev@local.dev',
        displayName: 'Sub Dev',
        orgId: 'org-enterprise',
        buId: 'bu-engineering',
        teamId: 'team-eng-sub',
        role: 'developer',
      },
    });
    expect(subDevRes.statusCode).toBe(201);
    const subDev = (subDevRes.json() as { user: User }).user;

    // bu_admin cannot reassign team-eng-sub into another BU (team-early-adopters in bu-pilot)
    const buAdminCrossReassign = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-eng-sub?reassignToTeamId=team-early-adopters',
      headers: { cookie: buAdminCookie },
    });
    expect(buAdminCrossReassign.statusCode).toBe(403);
    expect(buAdminCrossReassign.json()).toMatchObject({ code: 'FORBIDDEN_BU_SCOPE' });

    // bu_admin CAN delete & reassign within their own BU
    const buAdminSameBuDel = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-eng-sub?reassignToTeamId=team-platform',
      headers: { cookie: buAdminCookie },
    });
    expect(buAdminSameBuDel.statusCode).toBe(200);
    expect(buAdminSameBuDel.json() as DeleteScopeResponse).toEqual({
      deleted: true,
      scopeType: 'team',
      scopeId: 'team-eng-sub',
      reassignedUsers: 1,
      reassignedMappings: 0,
    });
    expect((await appCtx.services.repo.getUser(subDev.userId))?.teamId).toBe('team-platform');
    expect(redis.hashes.has('agy:policy:team:team-eng-sub')).toBe(false);

    // bu_admin cannot delete the last remaining active team in their own BU
    const buAdminLastInBu = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-platform',
      headers: { cookie: buAdminCookie },
    });
    expect(buAdminLastInBu.statusCode).toBe(409);
    expect(buAdminLastInBu.json()).toMatchObject({ code: 'LAST_TEAM_PROTECTED' });

    // 4. Org admin attempting to delete non-empty team-product without reassignToTeamId -> 409 TEAM_NOT_EMPTY
    const teamNotEmptyRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-product',
      headers: { cookie: adminCookie },
    });
    expect(teamNotEmptyRes.statusCode).toBe(409);
    expect(teamNotEmptyRes.json()).toMatchObject({
      code: 'TEAM_NOT_EMPTY',
      userCount: 1,
      mappingCount: 1,
    });

    // 5. Org admin deletes team-product with reassignToTeamId='team-platform' (cross-BU reassignment)
    expect(redis.hashes.has('agy:policy:team:team-product')).toBe(true);
    const deleteProductRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-product',
      headers: { cookie: adminCookie },
      payload: { reassignToTeamId: 'team-platform' },
    });
    expect(deleteProductRes.statusCode).toBe(200);
    expect(deleteProductRes.json() as DeleteScopeResponse).toEqual({
      deleted: true,
      scopeType: 'team',
      scopeId: 'team-product',
      reassignedUsers: 1,
      reassignedMappings: 1,
    });

    // Verify user, mapping, idp_config.defaultTeamId, and Redis are all atomically updated
    expect(await appCtx.services.repo.getTeam('team-product')).toBeNull();
    expect(redis.hashes.has('agy:policy:team:team-product')).toBe(false);

    const moverFinal = await appCtx.services.repo.getUser(mover.userId);
    expect(moverFinal?.teamId).toBe('team-platform');
    expect(moverFinal?.buId).toBe('bu-engineering');

    const moverRedisFinal = JSON.parse(redis.kv.get(`agy:user_id:${mover.userId}`) ?? '{}') as {
      bu_id?: string;
      team_id?: string;
    };
    expect(moverRedisFinal.bu_id).toBe('bu-engineering');
    expect(moverRedisFinal.team_id).toBe('team-platform');

    const mappingFinal = await appCtx.services.repo.getIdpGroupMapping(teamMapping.mappingId);
    expect(mappingFinal?.teamId).toBe('team-platform');
    expect(mappingFinal?.buId).toBe('bu-engineering');

    const idpConfigFinal = await appCtx.services.repo.getIdpConfig();
    expect(idpConfigFinal.defaultTeamId).toBe('team-platform');

    // 6. Delete team-early-adopters (empty, sending Content-Type: application/json with empty body)
    //    so only team-platform remains -> 409 LAST_TEAM_PROTECTED
    const delEarlyRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-early-adopters',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
    });
    expect(delEarlyRes.statusCode).toBe(200);

    const delLastTeamRes = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/v1/hierarchy/teams/team-platform',
      headers: { cookie: adminCookie },
    });
    expect(delLastTeamRes.statusCode).toBe(409);
    expect(delLastTeamRes.json()).toMatchObject({ code: 'LAST_TEAM_PROTECTED' });
  });

  // ---------------------------------------------------------------------------
  // 4. Bulk User Scope & Role Assignment (POST /api/v1/hierarchy/users/bulk-assign)
  // ---------------------------------------------------------------------------
  it('Bulk Assign: supports dryRun preview, moves team+BU+role with Redis sync, enforces bu_admin scope, protects self and last org_admin', async () => {
    const { built: appCtx, redis, admin, adminCookie } = await createBootstrappedApp();

    // Seed users across both BUs and roles
    const createU = async (payload: {
      email: string;
      displayName: string;
      buId: string;
      teamId: string;
      role: User['role'];
    }) => {
      const res = await appCtx.app.inject({
        method: 'POST',
        url: '/api/v1/hierarchy/users',
        headers: { cookie: adminCookie },
        payload: { orgId: 'org-enterprise', ...payload },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { user: User }).user;
    };

    const eng1 = await createU({
      email: 'bulk.eng1@local.dev',
      displayName: 'Bulk Eng One',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'developer',
    });
    const eng2 = await createU({
      email: 'bulk.eng2@local.dev',
      displayName: 'Bulk Eng Two',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'developer',
    });
    const pilotEng = await createU({
      email: 'bulk.pilot@local.dev',
      displayName: 'Bulk Pilot Eng',
      buId: 'bu-pilot',
      teamId: 'team-early-adopters',
      role: 'developer',
    });
    const buAdmin = await createU({
      email: 'bulk.buadmin@local.dev',
      displayName: 'Bulk BU Admin',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'bu_admin',
    });
    const secondOrgAdmin = await createU({
      email: 'bulk.orgadmin2@local.dev',
      displayName: 'Second Org Admin',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'org_admin',
    });

    const buAdminCookie = await cookieFor(appCtx, buAdmin);
    const devCookie = await cookieFor(appCtx, eng1);

    // Developer cannot call bulk-assign (403)
    const devBlocked = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: devCookie },
      payload: { userIds: [eng2.userId], targetRole: 'team_manager' },
    });
    expect(devBlocked.statusCode).toBe(403);

    // 1. Dry-run preview returns exact counts with ZERO mutations
    const dryRunRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: adminCookie },
      payload: {
        userIds: [eng1.userId, eng2.userId, 'missing-user-id'],
        targetTeamId: 'team-early-adopters',
        targetRole: 'team_manager',
        dryRun: true,
      },
    });
    expect(dryRunRes.statusCode).toBe(200);
    const dryBody = dryRunRes.json() as BulkAssignUsersResponse;
    expect(dryBody).toMatchObject({
      dryRun: true,
      requestedCount: 3,
      updatedCount: 2,
      skippedCount: 1,
      targetTeamId: 'team-early-adopters',
      targetTeamName: 'Early Adopters',
      targetBuId: 'bu-pilot',
      targetBuName: 'AI Pilot',
      targetRole: 'team_manager',
    });
    expect(dryBody.skippedReasons).toEqual([{ userId: 'missing-user-id', reason: 'not_found' }]);

    // Confirm zero DB & Redis changes occurred during dryRun
    const eng1AfterDry = await appCtx.services.repo.getUser(eng1.userId);
    expect(eng1AfterDry?.teamId).toBe('team-platform');
    expect(eng1AfterDry?.buId).toBe('bu-engineering');
    expect(eng1AfterDry?.role).toBe('developer');
    const eng1RedisAfterDry = JSON.parse(redis.kv.get(`agy:user_id:${eng1.userId}`) ?? '{}') as {
      team_id?: string;
      bu_id?: string;
      role?: string;
    };
    expect(eng1RedisAfterDry).toMatchObject({
      team_id: 'team-platform',
      bu_id: 'bu-engineering',
      role: 'developer',
    });

    // 2. Real bulk move across BUs + role update + immediate Redis sync
    const applyRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: adminCookie },
      payload: {
        userIds: [eng1.userId, eng2.userId],
        targetTeamId: 'team-early-adopters',
        targetRole: 'team_manager',
      },
    });
    expect(applyRes.statusCode).toBe(200);
    const applyBody = applyRes.json() as BulkAssignUsersResponse;
    expect(applyBody).toMatchObject({
      dryRun: false,
      requestedCount: 2,
      updatedCount: 2,
      skippedCount: 0,
      targetTeamId: 'team-early-adopters',
      targetBuId: 'bu-pilot',
      targetRole: 'team_manager',
    });

    for (const u of [eng1, eng2]) {
      const refreshed = await appCtx.services.repo.getUser(u.userId);
      expect(refreshed?.teamId).toBe('team-early-adopters');
      expect(refreshed?.buId).toBe('bu-pilot');
      expect(refreshed?.role).toBe('team_manager');

      const redisId = JSON.parse(redis.kv.get(`agy:user_id:${u.userId}`) ?? '{}') as {
        bu_id?: string;
        team_id?: string;
        role?: string;
      };
      expect(redisId).toMatchObject({
        bu_id: 'bu-pilot',
        team_id: 'team-early-adopters',
        role: 'team_manager',
      });

      const redisEmail = JSON.parse(redis.kv.get(`agy:user_email:${u.email}`) ?? '{}') as {
        bu_id?: string;
        team_id?: string;
        role?: string;
      };
      expect(redisEmail).toMatchObject({
        bu_id: 'bu-pilot',
        team_id: 'team-early-adopters',
        role: 'team_manager',
      });
    }

    // 3. bu_admin RBAC guards: 403 on targetRole='org_admin' and cross-BU targetTeamId
    const buEscalateRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: buAdminCookie },
      payload: {
        userIds: [buAdmin.userId],
        targetRole: 'org_admin',
      },
    });
    expect(buEscalateRes.statusCode).toBe(403);
    expect(buEscalateRes.json()).toMatchObject({ code: 'FORBIDDEN_ROLE_ESCALATION' });

    const buCrossTeamRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: buAdminCookie },
      payload: {
        userIds: [buAdmin.userId],
        targetTeamId: 'team-early-adopters',
      },
    });
    expect(buCrossTeamRes.statusCode).toBe(403);
    expect(buCrossTeamRes.json()).toMatchObject({ code: 'FORBIDDEN_BU_SCOPE' });

    // bu_admin bulk-assign skips out-of-BU users & org_admins while moving in-BU developer
    const inBuDev = await createU({
      email: 'bulk.inbu@local.dev',
      displayName: 'In-BU Dev',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'developer',
    });

    const buScopedBulkRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: buAdminCookie },
      payload: {
        userIds: [pilotEng.userId, admin.userId, inBuDev.userId],
        targetTeamId: 'team-product',
      },
    });
    expect(buScopedBulkRes.statusCode).toBe(200);
    const buScopedBody = buScopedBulkRes.json() as BulkAssignUsersResponse;
    expect(buScopedBody.updatedCount).toBe(1);
    expect(buScopedBody.skippedCount).toBe(2);
    expect(buScopedBody.skippedReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: pilotEng.userId, reason: 'bu_scope_forbidden' }),
        expect.objectContaining({ userId: admin.userId, reason: 'org_admin_protected' }),
      ]),
    );
    expect((await appCtx.services.repo.getUser(inBuDev.userId))?.teamId).toBe('team-product');
    expect((await appCtx.services.repo.getUser(pilotEng.userId))?.teamId).toBe(
      'team-early-adopters',
    );

    // 4. Self suspend/offboard protection
    const selfSuspendRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: adminCookie },
      payload: {
        userIds: [admin.userId, eng1.userId],
        targetStatus: 'suspended',
      },
    });
    expect(selfSuspendRes.statusCode).toBe(200);
    const selfSuspendBody = selfSuspendRes.json() as BulkAssignUsersResponse;
    expect(selfSuspendBody.updatedCount).toBe(1);
    expect(selfSuspendBody.skippedCount).toBe(1);
    expect(selfSuspendBody.skippedReasons).toEqual([
      expect.objectContaining({
        userId: admin.userId,
        reason: 'self_status_change_forbidden',
      }),
    ]);
    expect((await appCtx.services.repo.getUser(admin.userId))?.status).toBe('active');
    expect((await appCtx.services.repo.getUser(eng1.userId))?.status).toBe('suspended');
    expect(redis.kv.get(`agy:revoked:user:${eng1.userId}`)).toBe('1');

    // 5. Last active org_admin protection (demoting both org_admins leaves the last one protected)
    const demoteAdminsRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users/bulk-assign',
      headers: { cookie: adminCookie },
      payload: {
        userIds: [secondOrgAdmin.userId, admin.userId],
        targetRole: 'developer',
      },
    });
    expect(demoteAdminsRes.statusCode).toBe(200);
    const demoteAdminsBody = demoteAdminsRes.json() as BulkAssignUsersResponse;
    expect(demoteAdminsBody.updatedCount).toBe(1);
    expect(demoteAdminsBody.skippedCount).toBe(1);
    expect(demoteAdminsBody.skippedReasons).toEqual([
      expect.objectContaining({
        userId: admin.userId,
        reason: 'last_org_admin_protected',
      }),
    ]);
    expect((await appCtx.services.repo.getUser(secondOrgAdmin.userId))?.role).toBe('developer');
    expect((await appCtx.services.repo.getUser(admin.userId))?.role).toBe('org_admin');

    // Audit trail recorded
    const bulkAudits = await appCtx.services.repo.listAdminAuditEvents({
      action: 'user.bulk_assign',
    });
    expect(bulkAudits.total).toBeGreaterThanOrEqual(4);
  });

  // ---------------------------------------------------------------------------
  // 5. Permanent User Delete: Guards, Key/Device/Redis Revocation, FK Cleanup & Audit Preservation
  // ---------------------------------------------------------------------------
  it('Permanent User Delete: enforces RBAC/self/last-org-admin guards, revokes keys & DPoP devices + Redis, cleans topup_requests without FK errors, and preserves finops_events & admin_audit_events', async () => {
    const { built: appCtx, redis, admin, adminCookie } = await createBootstrappedApp();

    const createUserViaApi = async (payload: {
      email: string;
      displayName: string;
      buId: string;
      teamId: string;
      role: User['role'];
    }) => {
      const res = await appCtx.app.inject({
        method: 'POST',
        url: '/api/v1/hierarchy/users',
        headers: { cookie: adminCookie },
        payload: { orgId: 'org-enterprise', ...payload },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { user: User }).user;
    };

    const buAdmin = await createUserViaApi({
      email: 'del.buadmin@local.dev',
      displayName: 'Delete Test BU Admin',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'bu_admin',
    });
    const targetDev = await createUserViaApi({
      email: 'del.target@local.dev',
      displayName: 'Target Engineer',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'developer',
    });
    const pilotDev = await createUserViaApi({
      email: 'del.pilot@local.dev',
      displayName: 'Pilot Engineer',
      buId: 'bu-pilot',
      teamId: 'team-early-adopters',
      role: 'developer',
    });
    const ownBuExtraDev = await createUserViaApi({
      email: 'del.ownbu@local.dev',
      displayName: 'Own BU Extra Dev',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'developer',
    });

    const buAdminCookie = await cookieFor(appCtx, buAdmin);
    const targetDevCookie = await cookieFor(appCtx, targetDev);

    // 1. Self-delete blocked -> 409 SELF_DELETE_FORBIDDEN
    const selfDelRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${admin.userId}`,
      headers: { cookie: adminCookie },
    });
    expect(selfDelRes.statusCode).toBe(409);
    expect(selfDelRes.json()).toMatchObject({ code: 'SELF_DELETE_FORBIDDEN' });

    // 2. bu_admin cannot delete org_admin -> 403 FORBIDDEN_ROLE_ESCALATION
    const buDelOrgAdminRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${admin.userId}`,
      headers: { cookie: buAdminCookie },
    });
    expect(buDelOrgAdminRes.statusCode).toBe(403);
    expect(buDelOrgAdminRes.json()).toMatchObject({ code: 'FORBIDDEN_ROLE_ESCALATION' });

    // 3. bu_admin cannot delete out-of-BU user -> 403 FORBIDDEN_BU_SCOPE
    const buDelCrossRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${pilotDev.userId}`,
      headers: { cookie: buAdminCookie },
    });
    expect(buDelCrossRes.statusCode).toBe(403);
    expect(buDelCrossRes.json()).toMatchObject({ code: 'FORBIDDEN_BU_SCOPE' });

    // 4. developer cannot delete users -> 403
    const devDelRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${ownBuExtraDev.userId}`,
      headers: { cookie: targetDevCookie },
    });
    expect(devDelRes.statusCode).toBe(403);

    // 5. bu_admin CAN delete a non-org_admin user inside their own BU
    const buDelOwnRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${ownBuExtraDev.userId}`,
      headers: { cookie: buAdminCookie },
    });
    expect(buDelOwnRes.statusCode).toBe(200);
    expect(await appCtx.services.repo.getUser(ownBuExtraDev.userId)).toBeNull();

    // 6. Prepare full dependent graph for targetDev:
    //    - Active virtual key (with LiteLLM deleteKey spy)
    //    - Enrolled DPoP device
    //    - topup_requests row (FK requester_user_id -> users.user_id)
    //    - user_identities row
    //    - finops_events row (MUST be preserved)
    //    - prior admin_audit_events row (MUST be preserved)
    const issuedKey = await appCtx.services.repo.createIssuedKey({
      userId: targetDev.userId,
      keyPrefix: 'sk-agy-p1-del',
      litellmKeyHash: 'litellm-hash-target-dev-active-1',
      keyAlias: 'target-dev-key',
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    });
    const deleteKeySpy = vi
      .spyOn(appCtx.services.litellmClient, 'deleteKey')
      .mockResolvedValue(undefined);

    const { deviceId } = await enrollDpopDeviceForUser(
      appCtx,
      targetDevCookie,
      'Target Dev Workstation',
    );

    const topup = await appCtx.services.repo.createTopUpRequest({
      requesterUserId: targetDev.userId,
      scopeType: 'user',
      scopeId: targetDev.userId,
      requestedUsd: 150,
      durationDays: 7,
      justification: 'Urgent migration benchmark run',
    });
    expect(topup.requestId).toBeTruthy();

    await appCtx.services.repo.upsertUserIdentity({
      userId: targetDev.userId,
      sourceId: null,
      idpProvider: 'standalone_local',
      idpSubject: `linked-sub-${targetDev.userId}`,
      externalEmail: targetDev.email,
      status: 'active',
    });

    await appCtx.services.repo.insertFinOpsEvent({
      eventId: 'finops-evt-preserved-delete-user',
      requestId: 'req-preserved-1',
      traceId: 'trace-preserved-1',
      eventTs: new Date().toISOString(),
      orgId: targetDev.orgId,
      buId: targetDev.buId,
      teamId: targetDev.teamId,
      userId: targetDev.userId,
      userEmail: targetDev.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'gemini-4-pro',
      servedModel: 'gemini-4-pro',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1200,
      cachedInputTokens: 200,
      outputTokens: 600,
      thinkingTokens: 0,
      costMicroUsd: 12_500_000,
      estimatedUsd: 12.5,
      cacheSavingsUsd: 0.2,
      latencyMs: 840,
      httpStatus: 200,
    });

    await appCtx.services.repo.recordAdminAuditEvent({
      actorEmail: admin.email,
      actorRole: admin.role,
      action: 'user.note',
      targetType: 'user',
      targetId: targetDev.userId,
      summary: 'Pre-deletion compliance audit marker',
      beforeJson: null,
      afterJson: null,
    });

    // Confirm Redis keys exist prior to deletion
    expect(redis.kv.has(`agy:user_id:${targetDev.userId}`)).toBe(true);
    expect(redis.kv.has(`agy:user_email:${targetDev.email}`)).toBe(true);
    expect(redis.hashes.has(`agy:policy:user:${targetDev.userId}`)).toBe(true);
    expect(redis.hashes.has(`agy:policy:user_daily:${targetDev.userId}`)).toBe(true);

    // Execute permanent deletion
    const deleteRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${targetDev.userId}`,
      headers: { cookie: adminCookie },
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json() as DeleteScopeResponse).toEqual({
      deleted: true,
      scopeType: 'user',
      scopeId: targetDev.userId,
      keysRevoked: 1,
      devicesRevoked: 1,
    });

    // LiteLLM deleteKey was invoked for the active virtual key
    expect(deleteKeySpy).toHaveBeenCalledTimes(1);
    expect(deleteKeySpy).toHaveBeenCalledWith(issuedKey.litellmKeyHash);

    // Redis revocation tombstones set & identity/policy keys removed
    expect(redis.kv.get(`agy:revoked:user:${targetDev.userId}`)).toBe('1');
    expect(redis.kv.get(`agy:revoked:device:${deviceId}`)).toBe('1');
    expect(redis.kv.has(`agy:user_id:${targetDev.userId}`)).toBe(false);
    expect(redis.kv.has(`agy:user_email:${targetDev.email}`)).toBe(false);
    expect(redis.hashes.has(`agy:policy:user:${targetDev.userId}`)).toBe(false);
    expect(redis.hashes.has(`agy:policy:user_daily:${targetDev.userId}`)).toBe(false);

    // DB dependent records cleanly deleted with zero FK errors
    expect(await appCtx.services.repo.getUser(targetDev.userId)).toBeNull();
    expect(await appCtx.services.repo.getBudgetPolicy('user', targetDev.userId)).toBeNull();
    expect(
      await appCtx.services.repo.listTopUpRequests({ requesterUserId: targetDev.userId }),
    ).toEqual([]);
    expect(await appCtx.services.repo.listIssuedKeys({ userId: targetDev.userId })).toEqual([]);
    expect(
      (await appCtx.services.repo.listEnrolledDevices({ userId: targetDev.userId })).items,
    ).toEqual([]);
    expect(await appCtx.services.repo.listUserIdentities(targetDev.userId)).toEqual([]);

    // Immutable compliance & FinOps ledgers MUST remain preserved
    const preservedFinops = await appCtx.services.repo.listFinOpsEvents({
      userId: targetDev.userId,
    });
    expect(preservedFinops.total).toBe(1);
    expect(preservedFinops.events[0].eventId).toBe('finops-evt-preserved-delete-user');
    expect(preservedFinops.events[0].estimatedUsd).toBe(12.5);

    const preservedPriorAudit = await appCtx.services.repo.listAdminAuditEvents({
      action: 'user.note',
    });
    expect(preservedPriorAudit.total).toBe(1);
    expect(preservedPriorAudit.events[0].targetId).toBe(targetDev.userId);

    const deleteUserAudits = await appCtx.services.repo.listAdminAuditEvents({
      action: 'user.delete',
    });
    expect(deleteUserAudits.events.some((e) => e.targetId === targetDev.userId)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 6. Last Active org_admin Permanent Delete Guard (409 LAST_ORG_ADMIN_PROTECTED)
  // ---------------------------------------------------------------------------
  it('Permanent User Delete: blocks deleting the last active org_admin with 409 LAST_ORG_ADMIN_PROTECTED', async () => {
    // Use dev_open so the request bypasses SELF_DELETE_FORBIDDEN and exercises LAST_ORG_ADMIN_PROTECTED directly
    const { built: appCtx, admin } = await createBootstrappedApp('dev_open');

    const delLastAdminRes = await appCtx.app.inject({
      method: 'DELETE',
      url: `/api/v1/hierarchy/users/${admin.userId}`,
    });
    expect(delLastAdminRes.statusCode).toBe(409);
    expect(delLastAdminRes.json()).toMatchObject({ code: 'LAST_ORG_ADMIN_PROTECTED' });
    expect(await appCtx.services.repo.getUser(admin.userId)).not.toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 7. Users Directory Query Normalization (userStatus=all & budgetStatus=all)
  // ---------------------------------------------------------------------------
  it('Users Directory: normalizes userStatus=all and budgetStatus=all (case-insensitive / empty) to unfiltered HTTP 200', async () => {
    const { built: appCtx, adminCookie } = await createBootstrappedApp();

    await appCtx.services.repo.createUser({
      email: 'suspended.member@local.dev',
      displayName: 'Suspended Member',
      orgId: 'org-enterprise',
      buId: 'bu-engineering',
      teamId: 'team-platform',
      role: 'developer',
      status: 'suspended',
      idpProvider: 'standalone_local',
    });

    const res = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users?userStatus=all&budgetStatus=all&pageSize=20',
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PaginatedUsersResponse;
    expect(body.pageSize).toBe(20);
    expect(body.total).toBeGreaterThanOrEqual(2);
    expect(body.items.length).toBeGreaterThanOrEqual(2);
    const emails = body.items.map((item) => item.email);
    expect(emails).toContain('admin@local.dev');
    expect(emails).toContain('suspended.member@local.dev');

    // Case-insensitive "ALL" and empty string "" also normalize cleanly to unfiltered 200
    const resUpperAndEmpty = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users?userStatus=ALL&budgetStatus=&pageSize=20',
      headers: { cookie: adminCookie },
    });
    expect(resUpperAndEmpty.statusCode).toBe(200);
    expect((resUpperAndEmpty.json() as PaginatedUsersResponse).total).toBe(body.total);

    // Invalid status values continue to be rejected with HTTP 400
    const resInvalid = await appCtx.app.inject({
      method: 'GET',
      url: '/api/v1/users?userStatus=invalid_status&pageSize=20',
      headers: { cookie: adminCookie },
    });
    expect(resInvalid.statusCode).toBe(400);
  });
});
