import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CreateUserInputSchema,
  PaginatedUsersQuerySchema,
  type PaginatedUsersResponse,
  type User,
} from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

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

async function cookieFor(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

describe('Directory Facets, New Sort Orders, RBAC Scope Clamping & Inherited User Creation', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('validates role_asc and offboarded_desc in PaginatedUsersQuerySchema and optional allowanceSource in CreateUserInputSchema', () => {
    const roleSort = PaginatedUsersQuerySchema.parse({ sortBy: 'role_asc' });
    expect(roleSort.sortBy).toBe('role_asc');

    const offboardedSort = PaginatedUsersQuerySchema.parse({ sortBy: 'offboarded_desc' });
    expect(offboardedSort.sortBy).toBe('offboarded_desc');

    expect(PaginatedUsersQuerySchema.safeParse({ sortBy: 'invalid_sort' }).success).toBe(false);

    const omittedCaps = CreateUserInputSchema.parse({
      email: 'no-cap@acme.example',
      displayName: 'No Cap User',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
    });
    expect(omittedCaps.monthlyUsdLimit).toBeUndefined();
    expect(omittedCaps.dailyUsdLimit).toBeUndefined();
    expect(omittedCaps.allowanceSource).toBeUndefined();

    const inheritedInput = CreateUserInputSchema.parse({
      email: 'inherited@acme.example',
      displayName: 'Inherited User',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      allowanceSource: 'inherited',
    });
    expect(inheritedInput.allowanceSource).toBe('inherited');
  });

  it('computes server-side directory facets, respects RBAC scope clamping, and sorts cleanly by role_asc and offboarded_desc', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        bootstrapAdminPassword: 'StrongAdminPassword!2026',
        sessionSecret: 'test-secret-directory-facets-sorting-123456',
        gatewayPublicHost: 'https://gw.acme.example',
        controlPlaneHost: 'https://cp.acme.example',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const [buEng] = await repo.listBusinessUnits();
    await repo.updateBusinessUnit(buEng.buId, { name: 'Engineering' });
    const [teamEngA] = await repo.listTeams();
    const teamEngB = await repo.createTeam({
      orgId: org.orgId,
      buId: buEng.buId,
      name: 'Platform',
      managerEmail: 'mgr-platform@acme.example',
    });

    const buFin = await repo.createBusinessUnit({
      orgId: org.orgId,
      name: 'Finance',
      costCenter: 'CC-FIN',
      buAdminEmail: 'fin-admin@acme.example',
    });
    const teamFin = await repo.createTeam({
      orgId: org.orgId,
      buId: buFin.buId,
      name: 'FP&A',
      managerEmail: 'mgr-fin@acme.example',
    });

    const orgAdmin = (await repo.getUserByEmail('admin@acme.example'))!;
    await repo.updateUser(orgAdmin.userId, { displayName: 'Zara OrgAdmin' });
    await repo.updateUserMfa(orgAdmin.userId, 'enc-secret-org-admin', true);

    const engBuAdmin = await repo.createUser({
      email: 'bu-eng@acme.example',
      displayName: 'Bob BuAdmin',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'bu_admin',
      status: 'active',
      idpProvider: 'entra_id',
    });
    await repo.updateUserMfa(engBuAdmin.userId, 'enc-secret-bu-eng', true);

    const teamMgr = await repo.createUser({
      email: 'mgr-platform@acme.example',
      displayName: 'Carol Manager',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngB.teamId,
      role: 'team_manager',
      status: 'active',
      idpProvider: 'gcp_cloud_identity',
    });

    const devCustomConflict = await repo.createUser({
      email: 'dev-conflict@acme.example',
      displayName: 'Alice Developer',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngB.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      identityConflict: true,
      identityConflictDetail: 'Duplicate email across Entra and Google',
    });
    await repo.upsertBudgetPolicy('user', devCustomConflict.userId, {
      monthlyUsdLimit: 900,
      dailyUsdLimit: 120,
      allowanceSource: 'custom',
      updatedBy: orgAdmin.email,
    });

    const devSuspended = await repo.createUser({
      email: 'dev-suspended@acme.example',
      displayName: 'Aaron Suspended',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'developer',
      status: 'suspended',
      idpProvider: 'entra_id',
    });

    const devOffboardedOlder = await repo.createUser({
      email: 'dev-off-old@acme.example',
      displayName: 'Derek OffboardedOld',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'developer',
      status: 'offboarded',
      offboardedAt: '2026-12-20T09:00:00.000Z',
      idpProvider: 'gcp_cloud_identity',
    });

    const finViewer = await repo.createUser({
      email: 'finops@acme.example',
      displayName: 'Elena FinOps',
      orgId: org.orgId,
      buId: buFin.buId,
      teamId: teamFin.teamId,
      role: 'finops_viewer',
      status: 'active',
      idpProvider: 'gcp_cloud_identity',
    });
    await repo.upsertBudgetPolicy('user', finViewer.userId, {
      monthlyUsdLimit: 600,
      dailyUsdLimit: 80,
      allowanceSource: 'custom',
      updatedBy: orgAdmin.email,
    });

    const secAuditor = await repo.createUser({
      email: 'auditor@acme.example',
      displayName: 'Frank Auditor',
      orgId: org.orgId,
      buId: buFin.buId,
      teamId: teamFin.teamId,
      role: 'security_auditor',
      status: 'active',
      idpProvider: 'saml_sso',
    });
    await repo.updateUserMfa(secAuditor.userId, 'enc-secret-auditor', true);

    const finOffboardedNewer = await repo.createUser({
      email: 'fin-off-new@acme.example',
      displayName: 'Zoe OffboardedNew',
      orgId: org.orgId,
      buId: buFin.buId,
      teamId: teamFin.teamId,
      role: 'developer',
      status: 'offboarded',
      offboardedAt: '2026-12-26T15:30:00.000Z',
      idpProvider: 'entra_id',
      identityConflict: true,
    });

    // Add finViewer as a secondary member of teamEngB to verify secondary team visibility in facets
    await repo.upsertUserMembership({
      userId: finViewer.userId,
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngB.teamId,
      membershipType: 'secondary',
      source: 'manual',
    });

    const orgAdminCookie = await cookieFor(built, orgAdmin);
    const engBuAdminCookie = await cookieFor(built, engBuAdmin);
    const teamMgrCookie = await cookieFor(built, teamMgr);

    // 1. Org-wide facets + role_asc ordering
    const roleRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users?sortBy=role_asc&page=1&pageSize=50',
      headers: { cookie: orgAdminCookie },
    });
    expect(roleRes.statusCode, roleRes.body).toBe(200);
    const roleBody = roleRes.json() as PaginatedUsersResponse;

    expect(roleBody.facets.total).toBe(9);
    expect(roleBody.facets.active).toBe(6);
    expect(roleBody.facets.suspended).toBe(1);
    expect(roleBody.facets.offboarded).toBe(2);
    expect(roleBody.facets.conflictCount).toBe(2);
    // bootstrap orgAdmin inherits the daily-only starter default; devCustomConflict + finViewer have allowanceSource='custom'
    expect((await repo.getBudgetPolicy('user', orgAdmin.userId))?.allowanceSource).toBe('inherited');
    expect(roleBody.facets.customCapCount).toBe(2);
    expect(roleBody.facets.mfaEnrolledCount).toBe(3);
    expect(roleBody.facets.byRole).toEqual({
      org_admin: 1,
      bu_admin: 1,
      team_manager: 1,
      finops_viewer: 1,
      security_auditor: 1,
      developer: 4,
    });
    expect(roleBody.facets.byProvider).toEqual({
      standalone_local: 1,
      entra_id: 4,
      gcp_cloud_identity: 3,
      saml_sso: 1,
    });
    expect(roleBody.facets.byBu).toEqual([
      { buId: buEng.buId, buName: 'Engineering', activeCount: 4, totalCount: 6 },
      { buId: buFin.buId, buName: 'Finance', activeCount: 2, totalCount: 3 },
    ]);

    // Verify exact role priority order, then displayName ASC among developers
    expect(roleBody.items.map((u) => `${u.role}:${u.displayName}`)).toEqual([
      'org_admin:Zara OrgAdmin',
      'bu_admin:Bob BuAdmin',
      'team_manager:Carol Manager',
      'finops_viewer:Elena FinOps',
      'security_auditor:Frank Auditor',
      'developer:Aaron Suspended',
      'developer:Alice Developer',
      'developer:Derek OffboardedOld',
      'developer:Zoe OffboardedNew',
    ]);

    // 2. Facets stay full-scope when filtering by role or userStatus
    const filteredRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users?role=developer&userStatus=offboarded',
      headers: { cookie: orgAdminCookie },
    });
    expect(filteredRes.statusCode).toBe(200);
    const filteredBody = filteredRes.json() as PaginatedUsersResponse;
    expect(filteredBody.total).toBe(2);
    expect(filteredBody.facets.total).toBe(9);
    expect(filteredBody.facets.conflictCount).toBe(2);
    expect(filteredBody.facets.customCapCount).toBe(2);
    expect(filteredBody.facets.byBu?.length).toBe(2);

    // 3. offboarded_desc ordering: offboarded/suspended first ordered by offboarded_at DESC NULLS LAST, then display_name ASC
    const offboardedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users?sortBy=offboarded_desc&page=1&pageSize=50',
      headers: { cookie: orgAdminCookie },
    });
    expect(offboardedRes.statusCode, offboardedRes.body).toBe(200);
    const offboardedBody = offboardedRes.json() as PaginatedUsersResponse;
    expect(offboardedBody.items.map((u) => u.email)).toEqual([
      finOffboardedNewer.email, // offboarded 2026-12-26 (most recent)
      devOffboardedOlder.email, // offboarded 2026-12-20
      devSuspended.email, // suspended, offboardedAt=null (NULLS LAST among inactive)
      devCustomConflict.email, // active: Alice Developer
      engBuAdmin.email, // active: Bob BuAdmin
      teamMgr.email, // active: Carol Manager
      finViewer.email, // active: Elena FinOps
      secAuditor.email, // active: Frank Auditor
      orgAdmin.email, // active: Zara OrgAdmin
    ]);

    // 4. Repository-level listUsers sortBy matches route sortBy
    const repoRoleSorted = await repo.listUsers({ sortBy: 'role_asc' });
    expect(repoRoleSorted.map((u) => u.email)).toEqual(roleBody.items.map((u) => u.email));

    const repoOffboardedSorted = await repo.listUsers({ sortBy: 'offboarded_desc' });
    expect(repoOffboardedSorted.map((u) => u.email)).toEqual(
      offboardedBody.items.map((u) => u.email),
    );

    // 5. CSV export also supports role_asc & offboarded_desc cleanly
    const csvRoleRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users/export.csv?sortBy=role_asc',
      headers: { cookie: orgAdminCookie },
    });
    expect(csvRoleRes.statusCode).toBe(200);
    const csvEmails = csvRoleRes.body
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => line.split(',')[2]);
    expect(csvEmails).toEqual(roleBody.items.map((u) => u.email));

    // 6. RBAC clamping: bu_admin sees ONLY own BU facets even when passing another buId
    const buAdminRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/users?buId=${encodeURIComponent(buFin.buId)}&sortBy=role_asc`,
      headers: { cookie: engBuAdminCookie },
    });
    expect(buAdminRes.statusCode).toBe(200);
    const buAdminBody = buAdminRes.json() as PaginatedUsersResponse;
    expect(buAdminBody.facets.total).toBe(6);
    expect(buAdminBody.facets.active).toBe(4);
    expect(buAdminBody.facets.suspended).toBe(1);
    expect(buAdminBody.facets.offboarded).toBe(1);
    expect(buAdminBody.facets.conflictCount).toBe(1);
    // Engineering BU has devCustomConflict (orgAdmin inherits the daily-only starter default)
    expect(buAdminBody.facets.customCapCount).toBe(1);
    expect(buAdminBody.facets.mfaEnrolledCount).toBe(2);
    expect(buAdminBody.facets.byBu).toEqual([
      { buId: buEng.buId, buName: 'Engineering', activeCount: 4, totalCount: 6 },
    ]);
    expect(buAdminBody.facets.byRole).toEqual({
      org_admin: 1,
      bu_admin: 1,
      team_manager: 1,
      developer: 3,
    });

    // bu_admin passing another BU's teamId gets zero users & zero facets (no cross-BU leak)
    const buAdminCrossTeamRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/users?teamId=${encodeURIComponent(teamFin.teamId)}`,
      headers: { cookie: engBuAdminCookie },
    });
    expect(buAdminCrossTeamRes.statusCode).toBe(200);
    const buAdminCrossTeamBody = buAdminCrossTeamRes.json() as PaginatedUsersResponse;
    expect(buAdminCrossTeamBody.total).toBe(0);
    expect(buAdminCrossTeamBody.facets.total).toBe(0);
    expect(buAdminCrossTeamBody.facets.byBu).toEqual([]);

    // 7. RBAC clamping: team_manager sees ONLY own team (primary + secondary members) even when passing another buId/teamId
    const mgrRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/users?buId=${encodeURIComponent(buFin.buId)}&teamId=${encodeURIComponent(teamEngA.teamId)}`,
      headers: { cookie: teamMgrCookie },
    });
    expect(mgrRes.statusCode).toBe(200);
    const mgrBody = mgrRes.json() as PaginatedUsersResponse;
    // teamEngB has 2 primary (teamMgr, devCustomConflict) + 1 secondary (finViewer) = 3 scoped users
    expect(mgrBody.facets.total).toBe(3);
    expect(mgrBody.facets.active).toBe(3);
    expect(mgrBody.facets.conflictCount).toBe(1);
    expect(mgrBody.facets.customCapCount).toBe(2); // devCustomConflict + finViewer
    expect(mgrBody.facets.mfaEnrolledCount).toBe(0);
    expect(mgrBody.facets.byRole).toEqual({
      team_manager: 1,
      developer: 1,
      finops_viewer: 1,
    });
  });

  it('creates users with inherited company/BU/team allowances when limits are omitted or allowanceSource is inherited', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        bootstrapAdminPassword: 'StrongAdminPassword!2026',
        sessionSecret: 'test-secret-inherited-user-creation-123456',
        gatewayPublicHost: 'https://gw.acme.example',
        controlPlaneHost: 'https://cp.acme.example',
        logLevel: 'silent',
      },
      { redisClient: mockRedis },
    );

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const [bu] = await repo.listBusinessUnits();
    const [teamDefault] = await repo.listTeams();
    const teamCustomDefault = await repo.createTeam({
      orgId: org.orgId,
      buId: bu.buId,
      name: 'Research Team',
      managerEmail: 'research-lead@acme.example',
    });

    const orgAdmin = (await repo.getUserByEmail('admin@acme.example'))!;
    const adminCookie = await cookieFor(built, orgAdmin);

    // Configure company default ($30/day, $240/mo) and Team B override ($60/day, $480/mo)
    const defaultsRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: { dailyUsdLimit: 30, monthlyUsdLimit: 240, dryRun: false },
    });
    expect(defaultsRes.statusCode, defaultsRes.body).toBe(200);

    const teamPolRes = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/team/${encodeURIComponent(teamCustomDefault.teamId)}`,
      headers: { cookie: adminCookie },
      payload: {
        monthlyUsdLimit: 10_000,
        defaultMemberDailyUsdLimit: 60,
        defaultMemberMonthlyUsdLimit: 480,
      },
    });
    expect(teamPolRes.statusCode, teamPolRes.body).toBe(200);

    // Capture baseline customCapCount before creating new users (bootstrap orgAdmin has a custom cap)
    const beforeUsersRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: adminCookie },
    });
    expect(beforeUsersRes.statusCode).toBe(200);
    const baselineCustomCaps = (beforeUsersRes.json() as PaginatedUsersResponse).facets.customCapCount ?? 0;

    // 1. Omitting monthlyUsdLimit and dailyUsdLimit in Team A inherits Company defaults
    const omittedCompanyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'hire-company@acme.example',
        displayName: 'Hire Company Default',
        orgId: org.orgId,
        buId: bu.buId,
        teamId: teamDefault.teamId,
        role: 'developer',
      },
    });
    expect(omittedCompanyRes.statusCode, omittedCompanyRes.body).toBe(201);
    expect(omittedCompanyRes.json().policy).toMatchObject({
      allowanceSource: 'inherited',
      dailyUsdLimit: 30,
      monthlyUsdLimit: 240,
    });

    // 2. Omitting limits in Team B inherits Team B defaults
    const omittedTeamRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'hire-team@acme.example',
        displayName: 'Hire Team Default',
        orgId: org.orgId,
        buId: bu.buId,
        teamId: teamCustomDefault.teamId,
        role: 'developer',
      },
    });
    expect(omittedTeamRes.statusCode, omittedTeamRes.body).toBe(201);
    expect(omittedTeamRes.json().policy).toMatchObject({
      allowanceSource: 'inherited',
      dailyUsdLimit: 60,
      monthlyUsdLimit: 480,
    });

    // 3. Explicitly passing allowanceSource: 'inherited' (even if stale caps are included) inherits Team B defaults
    const explicitInheritedRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'hire-explicit-inherited@acme.example',
        displayName: 'Hire Explicit Inherited',
        orgId: org.orgId,
        buId: bu.buId,
        teamId: teamCustomDefault.teamId,
        role: 'developer',
        allowanceSource: 'inherited',
        monthlyUsdLimit: 999,
        dailyUsdLimit: 99,
      },
    });
    expect(explicitInheritedRes.statusCode, explicitInheritedRes.body).toBe(201);
    expect(explicitInheritedRes.json().policy).toMatchObject({
      allowanceSource: 'inherited',
      dailyUsdLimit: 60,
      monthlyUsdLimit: 480,
    });

    // 4. Passing explicit custom caps creates allowanceSource: 'custom' and increments customCapCount
    const customRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'hire-custom@acme.example',
        displayName: 'Hire Custom Cap',
        orgId: org.orgId,
        buId: bu.buId,
        teamId: teamDefault.teamId,
        role: 'developer',
        monthlyUsdLimit: 750,
        dailyUsdLimit: 95,
      },
    });
    expect(customRes.statusCode, customRes.body).toBe(201);
    expect(customRes.json().policy).toMatchObject({
      allowanceSource: 'custom',
      dailyUsdLimit: 95,
      monthlyUsdLimit: 750,
    });

    const usersRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: adminCookie },
    });
    expect(usersRes.statusCode).toBe(200);
    const usersBody = usersRes.json() as PaginatedUsersResponse;
    expect(usersBody.facets.customCapCount).toBe(baselineCustomCaps + 1);
  });

  it('maintains SQLite/PostgreSQL parity in pgRepository.ts for directory facets and new sort orders', () => {
    const pgRepoPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../db/pgRepository.ts',
    );
    const pgSource = fs.readFileSync(pgRepoPath, 'utf8');

    expect(pgSource).toContain('public async getUserDirectoryFacetSummary(');
    expect(pgSource).toContain('bp.scope_id = u.user_id::text');
    expect(pgSource).toContain("bp.allowance_source = 'custom'");
    expect(pgSource).toContain('u.identity_conflict = TRUE');
    expect(pgSource).toContain('u.mfa_enabled = TRUE');
    expect(pgSource).toContain("COALESCE(NULLIF(TRIM(u.idp_provider), ''), 'local')");
    expect(pgSource).toContain('ORDER BY active_cnt DESC, total_cnt DESC, bu_name ASC');
    expect(pgSource).toContain("filter?.sortBy === 'role_asc'");
    expect(pgSource).toContain("filter?.sortBy === 'offboarded_desc'");
    expect(pgSource).toContain('offboarded_at DESC NULLS LAST');
  });
});
