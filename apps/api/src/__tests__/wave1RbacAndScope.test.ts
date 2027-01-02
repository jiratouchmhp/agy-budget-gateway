import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FinOpsEvent, SocAuditEvent, ToolUsageEvent, User } from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';
import type { AppConfig } from '../config.js';
import { hashVirtualKey } from '../services/litellmClient.js';
import { SESSION_COOKIE_NAME, createSessionToken, hashPassword } from '../services/sessionAuth.js';
import { getRequestItemDetail } from '../services/inbox/requests.js';
import { loadSharedContext } from '../services/inbox/context.js';
import { closeRoutineFindings } from '../services/inbox/close.js';

const TEST_SESSION_SECRET = 'wave1-rbac-scope-test-session-secret-0123456789';
const openApps: BuiltApp[] = [];
const tempDirs: string[] = [];

function makeTempSqlite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w1-rbac-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.app.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function cookieFor(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(
    {
      userId: user.userId,
      email: user.email,
      role: user.role,
      sessionVersion: user.sessionVersion ?? 1,
    },
    built.services.config.sessionSecret,
    { authMethod: 'password' },
  );
  return `${SESSION_COOKIE_NAME}=${token}`;
}

function makeToolEvent(
  overrides: Partial<ToolUsageEvent> &
    Pick<ToolUsageEvent, 'eventId' | 'eventTs' | 'traceId' | 'orgId' | 'buId' | 'teamId' | 'userId' | 'userEmail' | 'toolName' | 'toolCategory'>,
): ToolUsageEvent {
  return {
    telemetrySource: 'client_otlp',
    eventKind: 'tool_execution',
    requestId: null,
    conversationId: null,
    trajectoryId: null,
    executionId: null,
    toolCallId: null,
    clientSurface: 'antigravity',
    clientVersion: null,
    authMethod: 'virtual_key',
    servedModel: 'gemini-4-neon',
    mcpServer: null,
    stepType: null,
    status: 'DONE',
    errorCode: null,
    durationMs: 10,
    argBytes: null,
    resultBytes: null,
    resultEstTokens: null,
    declaredToolCount: null,
    toolSchemaEstTokens: null,
    attributedUsd: null,
    generatorInvocations: null,
    programmingLanguage: null,
    terminationReason: null,
    ...overrides,
  };
}

async function createOrgFixture(overrides: Partial<AppConfig> = {}) {
  const built = await buildApp({
    nodeEnv: 'test',
    logLevel: 'silent',
    databaseUrl: '',
    sqlitePath: makeTempSqlite(),
    redisUrl: '',
    litellmInternalUrl: '',
    seedMode: 'none',
    authMode: 'local_pilot',
    sessionSecret: TEST_SESSION_SECRET,
    controlPlaneHost: 'https://portal.acme.example',
    gatewayPublicHost: 'https://gateway.acme.example',
    enableGatewaySimulator: true,
    ...overrides,
  });
  openApps.push(built);
  const repo = built.services.repo;

  const org = await repo.createOrganization({
    orgId: 'org-acme',
    name: 'Acme Org',
    costCenter: 'CC-ORG',
  });
  const buA = await repo.createBusinessUnit({
    buId: 'bu-alpha',
    orgId: org.orgId,
    name: 'Alpha BU',
    costCenter: 'CC-ALPHA',
    buAdminEmail: 'bu-admin-a@acme.example',
  });
  const buB = await repo.createBusinessUnit({
    buId: 'bu-beta',
    orgId: org.orgId,
    name: 'Beta BU',
    costCenter: 'CC-BETA',
    buAdminEmail: 'bu-admin-b@acme.example',
  });
  const teamA1 = await repo.createTeam({
    teamId: 'team-a1',
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Alpha Core',
    managerEmail: 'tm-a1@acme.example',
  });
  const teamA2 = await repo.createTeam({
    teamId: 'team-a2',
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Alpha Platform',
    managerEmail: 'tm-a2@acme.example',
  });
  const teamB1 = await repo.createTeam({
    teamId: 'team-b1',
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Beta Core',
    managerEmail: 'tm-b1@acme.example',
  });

  await repo.upsertBudgetPolicy('org', org.orgId, {
    monthlyUsdLimit: 50_000,
    monthlyUncapped: false,
    updatedBy: 'setup',
  });
  await repo.upsertBudgetPolicy('bu', buA.buId, {
    monthlyUsdLimit: 10_000,
    monthlyUncapped: false,
    updatedBy: 'setup',
  });
  await repo.upsertBudgetPolicy('bu', buB.buId, {
    monthlyUsdLimit: 10_000,
    monthlyUncapped: false,
    updatedBy: 'setup',
  });
  await repo.upsertBudgetPolicy('team', teamA1.teamId, {
    monthlyUsdLimit: 2_000,
    monthlyUncapped: false,
    updatedBy: 'setup',
  });
  await repo.upsertBudgetPolicy('team', teamA2.teamId, {
    monthlyUsdLimit: 2_000,
    monthlyUncapped: false,
    updatedBy: 'setup',
  });
  await repo.upsertBudgetPolicy('team', teamB1.teamId, {
    monthlyUsdLimit: 2_000,
    monthlyUncapped: false,
    updatedBy: 'setup',
  });

  const makeUser = async (
    email: string,
    role: User['role'],
    buId: string,
    teamId: string,
    displayName = email.split('@')[0]!,
  ) => {
    const u = await repo.createUser({
      email,
      displayName,
      orgId: org.orgId,
      buId,
      teamId,
      role,
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: `local:${email}`,
    });
    await repo.setUserPasswordHash(u.userId, hashPassword('Strong-Pass-123!'));
    await repo.upsertBudgetPolicy('user', u.userId, {
      monthlyUsdLimit: 200,
      monthlyUncapped: false,
      dailyUsdLimit: 25,
      allowanceSource: 'inherited',
      updatedBy: 'setup',
    });
    return u;
  };

  const orgAdmin = await makeUser('admin@acme.example', 'org_admin', buA.buId, teamA1.teamId, 'Org Admin');
  const orgAdmin2 = await makeUser('admin2@acme.example', 'org_admin', buB.buId, teamB1.teamId, 'Org Admin 2');
  const buAdminA = await makeUser('bu-admin-a@acme.example', 'bu_admin', buA.buId, teamA1.teamId, 'BU Admin A');
  const peerBuAdminA = await makeUser('bu-admin-a2@acme.example', 'bu_admin', buA.buId, teamA2.teamId, 'Peer BU Admin A');
  const finopsViewer = await makeUser('finops@acme.example', 'finops_viewer', buA.buId, teamA1.teamId, 'FinOps Viewer');
  const secAuditor = await makeUser('auditor@acme.example', 'security_auditor', buA.buId, teamA1.teamId, 'Sec Auditor');
  const tmA1 = await makeUser('tm-a1@acme.example', 'team_manager', buA.buId, teamA1.teamId, 'TM A1');
  const devA1 = await makeUser('dev-a1@acme.example', 'developer', buA.buId, teamA1.teamId, 'Dev A1');
  const devA1Peer = await makeUser('dev-a1-peer@acme.example', 'developer', buA.buId, teamA1.teamId, 'Dev A1 Peer');
  const devB1 = await makeUser('dev-b1@acme.example', 'developer', buB.buId, teamB1.teamId, 'Dev B1');

  await repo.upsertIdpConfig({
    activeProvider: 'standalone_local',
    localAuthEnabled: true,
    defaultTeamId: teamA1.teamId,
    unmappedUserPolicy: 'jit_default_team',
  });

  return {
    built,
    repo,
    org,
    buA,
    buB,
    teamA1,
    teamA2,
    teamB1,
    orgAdmin,
    orgAdmin2,
    buAdminA,
    peerBuAdminA,
    finopsViewer,
    secAuditor,
    tmA1,
    devA1,
    devA1Peer,
    devB1,
    makeUser,
  };
}

describe('Wave 1 Stage 2A: RBAC, Scope Isolation & FinOps/Analytics Routes', () => {
  it('API-14: blocks bu_admin from /finops/commitments and strictly scopes /finops/period-locks snapshots', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);
    const finopsCookie = await cookieFor(f.built, f.finopsViewer);
    const buCookie = await cookieFor(f.built, f.buAdminA);

    expect(
      (await f.built.app.inject({ method: 'GET', url: '/api/v1/finops/commitments', headers: { cookie: buCookie } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await f.built.app.inject({ method: 'GET', url: '/api/v1/finops/commitments', headers: { cookie: adminCookie } }))
        .statusCode,
    ).toBe(200);
    expect(
      (await f.built.app.inject({ method: 'GET', url: '/api/v1/finops/commitments', headers: { cookie: finopsCookie } }))
        .statusCode,
    ).toBe(200);

    await f.repo.upsertBillingPeriodClosure({
      billingMonth: '2026-09',
      status: 'locked',
      frozenCurrency: 'USD',
      frozenFxRate: 1,
      totalSpendUsd: 900,
      totalBudgetUsd: 20_000,
      disputeNotes: 'Confidential org-wide dispute note',
      exportSha256: 'a'.repeat(64),
      lockedBy: f.orgAdmin.email,
      lockedAt: '2026-10-01T00:00:00.000Z',
      snapshot: {
        costCenters: [
          {
            costCenter: 'CC-ALPHA',
            buIds: [f.buA.buId],
            buNames: [f.buA.name],
            allocatedBudgetUsd: 10_000,
            effectiveBudgetUsd: 10_000,
            actualSpendUsd: 120,
            varianceUsd: -9_880,
            utilizationPct: 1.2,
            allocationHealth: 'under_utilized',
          },
          {
            costCenter: 'CC-BETA',
            buIds: [f.buB.buId],
            buNames: [f.buB.name],
            allocatedBudgetUsd: 10_000,
            effectiveBudgetUsd: 10_000,
            actualSpendUsd: 780,
            varianceUsd: -9_220,
            utilizationPct: 7.8,
            allocationHealth: 'under_utilized',
          },
        ],
        totalSpendUsd: 900,
        totalBudgetUsd: 20_000,
        totalAllocatedBudgetUsd: 20_000,
        totalTopUpsGrantedUsd: 0,
        unattributedSpendUsd: 50,
        displayCurrency: 'USD',
        exchangeRateToUsd: 1,
        periodStart: '2026-09-01',
        periodEnd: '2026-09-30',
      },
    });

    // Shared multi-BU cost center must hide snapshot from bu_admin
    await f.repo.upsertBillingPeriodClosure({
      billingMonth: '2026-08',
      status: 'locked',
      frozenCurrency: 'USD',
      frozenFxRate: 1,
      totalSpendUsd: 500,
      totalBudgetUsd: 5_000,
      disputeNotes: 'Shared CC note',
      exportSha256: 'b'.repeat(64),
      lockedBy: f.orgAdmin.email,
      lockedAt: '2026-09-01T00:00:00.000Z',
      snapshot: {
        costCenters: [
          {
            costCenter: 'CC-SHARED',
            buIds: [f.buA.buId, f.buB.buId],
            buNames: [f.buA.name, f.buB.name],
            allocatedBudgetUsd: 5_000,
            effectiveBudgetUsd: 5_000,
            actualSpendUsd: 500,
            varianceUsd: -4_500,
            utilizationPct: 10,
            allocationHealth: 'under_utilized',
          },
        ],
        totalSpendUsd: 500,
        totalBudgetUsd: 5_000,
        totalAllocatedBudgetUsd: 5_000,
        totalTopUpsGrantedUsd: 0,
        unattributedSpendUsd: 0,
        displayCurrency: 'USD',
        exchangeRateToUsd: 1,
        periodStart: '2026-08-01',
        periodEnd: '2026-08-31',
      },
    });

    const buRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: buCookie },
    });
    expect(buRes.statusCode).toBe(200);
    const locks = buRes.json().periodLocks as Array<Record<string, unknown>>;
    const sep = locks.find((l) => l.billingMonth === '2026-09')!;
    expect(sep.totalSpendUsd).toBe(120);
    expect(sep.totalBudgetUsd).toBe(10_000);
    expect(sep.disputeNotes).toBeNull();
    expect(sep.exportSha256).toBeNull();
    const sepSnap = sep.snapshot as { costCenters: Array<{ costCenter: string }>; unattributedSpendUsd: number };
    expect(sepSnap.costCenters.map((c) => c.costCenter)).toEqual(['CC-ALPHA']);
    expect(sepSnap.unattributedSpendUsd).toBe(0);
    expect(JSON.stringify(sep)).not.toContain('CC-BETA');
    expect(JSON.stringify(sep)).not.toContain('Confidential org-wide dispute note');

    const aug = locks.find((l) => l.billingMonth === '2026-08')!;
    expect(aug.snapshot).toBeNull();
    expect(aug.totalSpendUsd).toBe(0);
    expect(aug.disputeNotes).toBeNull();

    // Cross-BU query param explicitly rejected
    const crossBuRes = await f.built.app.inject({
      method: 'GET',
      url: `/api/v1/finops/period-locks?buId=${f.buB.buId}`,
      headers: { cookie: buCookie },
    });
    expect(crossBuRes.statusCode).toBe(403);
    expect(crossBuRes.json().code).toBe('FORBIDDEN_BU_SCOPE');
  });

  it('API-15, API-49, API-74: secondary membership isolation, org-wide revoke guard, team deactivation, CSV lockout, peer bu_admin & existence oracle', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);
    const buCookie = await cookieFor(f.built, f.buAdminA);

    // API-15(a): bu_admin cannot attach external-BU user or org-wide user via secondary membership
    for (const target of [f.devB1, f.orgAdmin, f.finopsViewer, f.secAuditor]) {
      const res = await f.built.app.inject({
        method: 'POST',
        url: `/api/v1/hierarchy/users/${target.userId}/memberships`,
        headers: { cookie: buCookie },
        payload: { teamId: f.teamA2.teamId, membershipType: 'secondary' },
      });
      expect(res.statusCode).toBe(403);
    }
    // Cannot assign org-wide scopeRole
    const badScopeRole = await f.built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${f.devA1.userId}/memberships`,
      headers: { cookie: buCookie },
      payload: { teamId: f.teamA2.teamId, membershipType: 'secondary', scopeRole: 'org_admin' },
    });
    expect(badScopeRole.statusCode).toBe(403);

    // API-15(b): bu_admin cannot revoke finops_viewer / security_auditor or view offboard-impact
    for (const target of [f.finopsViewer, f.secAuditor]) {
      const rev = await f.built.app.inject({
        method: 'POST',
        url: `/api/v1/identity/users/${target.userId}/revoke`,
        headers: { cookie: buCookie },
        payload: { offboard: true, reason: 'test' },
      });
      expect(rev.statusCode).toBe(403);
      expect(rev.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
      const imp = await f.built.app.inject({
        method: 'GET',
        url: `/api/v1/hierarchy/users/${target.userId}/offboard-impact`,
        headers: { cookie: buCookie },
      });
      expect(imp.statusCode).toBe(403);
    }

    // API-15(c): bu_admin cannot deactivate team holding active org_admin (primary OR secondary)
    const addSecAdmin = await f.built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${f.orgAdmin.userId}/memberships`,
      headers: { cookie: adminCookie },
      payload: { teamId: f.teamA2.teamId, membershipType: 'secondary' },
    });
    expect(addSecAdmin.statusCode).toBe(201);

    const deactSecTeam = await f.built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${f.teamA2.teamId}`,
      headers: { cookie: buCookie },
      payload: { active: false },
    });
    expect(deactSecTeam.statusCode).toBe(403);
    expect(deactSecTeam.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');

    // Remove secondary org_admin; peerBuAdminA trying to deactivate teamA1 (primary org_admin) -> 403
    await f.repo.removeUserSecondaryMembership(f.orgAdmin.userId, f.teamA2.teamId);
    const peerCookie = await cookieFor(f.built, f.peerBuAdminA);
    const deactPrimTeam = await f.built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${f.teamA1.teamId}`,
      headers: { cookie: peerCookie },
      payload: { active: false },
    });
    expect(deactPrimTeam.statusCode).toBe(403);

    // Self primary team deactivation -> 409 SELF_OFFBOARD_FORBIDDEN
    const deactOwn = await f.built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${f.teamA2.teamId}`,
      headers: { cookie: peerCookie },
      payload: { active: false },
    });
    expect(deactOwn.statusCode).toBe(409);
    expect(deactOwn.json().code).toBe('SELF_OFFBOARD_FORBIDDEN');

    // Deactivating last active team in BU -> 409 LAST_TEAM_PROTECTED
    const buAdminB = await f.makeUser('bu-admin-b@acme.example', 'bu_admin', f.buB.buId, f.teamB1.teamId);
    const buBCookie = await cookieFor(f.built, buAdminB);
    const deactLastBu = await f.built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${f.teamB1.teamId}`,
      headers: { cookie: buBCookie },
      payload: { active: false },
    });
    expect(deactLastBu.statusCode).toBe(409);
    expect(deactLastBu.json().code).toBe('LAST_TEAM_PROTECTED');

    // API-74: uniform 403 FORBIDDEN_BU_SCOPE for nonexistent vs cross-BU userId
    const ghostId = '00000000-0000-0000-0000-00000000dead';
    const checkOracle = async (method: 'GET' | 'PATCH' | 'DELETE' | 'POST', urlFor: (id: string) => string, payload?: object) => {
      const rMissing = await f.built.app.inject({ method, url: urlFor(ghostId), headers: { cookie: buCookie }, payload });
      const rCross = await f.built.app.inject({ method, url: urlFor(f.devB1.userId), headers: { cookie: buCookie }, payload });
      expect(rMissing.statusCode).toBe(403);
      expect(rCross.statusCode).toBe(403);
      expect(rMissing.json()).toEqual(rCross.json());
    };
    await checkOracle('GET', (id) => `/api/v1/identity/users/${id}/identities`);
    await checkOracle('PATCH', (id) => `/api/v1/hierarchy/users/${id}`, { displayName: 'Probe' });
    await checkOracle('DELETE', (id) => `/api/v1/hierarchy/users/${id}`);
    await checkOracle('POST', (id) => `/api/v1/hierarchy/users/${id}/password`, { password: 'Probe-Password-123!' });
    await checkOracle('POST', (id) => `/api/v1/identity/users/${id}/revoke`, { offboard: false, reason: 'probe' });

    // API-74: peer bu_admin protection
    expect(
      (await f.built.app.inject({
        method: 'POST',
        url: `/api/v1/hierarchy/users/${f.peerBuAdminA.userId}/password`,
        headers: { cookie: buCookie },
        payload: { password: 'Peer-Reset-123!' },
      })).statusCode,
    ).toBe(403);
    expect(
      (await f.built.app.inject({
        method: 'PATCH',
        url: `/api/v1/hierarchy/users/${f.peerBuAdminA.userId}`,
        headers: { cookie: buCookie },
        payload: { role: 'developer' },
      })).statusCode,
    ).toBe(403);
    expect(
      (await f.built.app.inject({
        method: 'DELETE',
        url: `/api/v1/hierarchy/users/${f.peerBuAdminA.userId}`,
        headers: { cookie: buCookie },
      })).statusCode,
    ).toBe(403);
    expect(
      (await f.built.app.inject({
        method: 'POST',
        url: `/api/v1/identity/users/${f.peerBuAdminA.userId}/revoke`,
        headers: { cookie: buCookie },
        payload: { offboard: false, reason: 'peer' },
      })).statusCode,
    ).toBe(403);

    // API-49: CSV import omits cross-BU buId and blocks peer bu_admin
    const buCsvRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/users/import.csv',
      headers: { cookie: buCookie },
      payload: {
        csv: [
          'email,teamId,role',
          `${f.devB1.email},${f.teamA1.teamId},developer`,
          `${f.peerBuAdminA.email},${f.teamA1.teamId},developer`,
        ].join('\n'),
      },
    });
    expect(buCsvRes.statusCode).toBe(200);
    const buCsvBody = buCsvRes.json() as { errors: Array<{ code: string; message: string }> };
    expect(buCsvBody.errors.some((e) => e.code === 'FORBIDDEN_BU_SCOPE')).toBe(true);
    expect(JSON.stringify(buCsvBody.errors)).not.toContain(f.buB.buId);
    expect(buCsvBody.errors.some((e) => e.code === 'FORBIDDEN_ROLE_ESCALATION')).toBe(true);

    // API-49: CSV batch demoting ALL active org_admins rejects the final one
    const lockoutCsvRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/users/import.csv',
      headers: { cookie: adminCookie },
      payload: {
        csv: [
          'email,role',
          `${f.orgAdmin.email},developer`,
          `${f.orgAdmin2.email},developer`,
        ].join('\n'),
      },
    });
    expect(lockoutCsvRes.statusCode).toBe(200);
    const lockoutBody = lockoutCsvRes.json() as { errors: Array<{ code: string }> };
    expect(lockoutBody.errors.some((e) => e.code === 'LAST_ORG_ADMIN_PROTECTED')).toBe(true);
    const remainingAdmins = (await f.repo.listUsers({ status: 'active' })).filter((u) => u.role === 'org_admin');
    expect(remainingAdmins.length).toBe(1);
  });

  it('API-16: scopes /api/v1/identity/* strictly to org_admin while keeping BU-scoped user identities and directory_sync SA', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);
    const buCookie = await cookieFor(f.built, f.buAdminA);

    const orgAdminOnlyRoutes: Array<{ method: 'GET' | 'POST' | 'PUT'; url: string; payload?: object }> = [
      { method: 'GET', url: '/api/v1/identity/auth-posture/readiness' },
      { method: 'GET', url: '/api/v1/identity/status' },
      { method: 'GET', url: '/api/v1/identity/sources' },
      { method: 'GET', url: '/api/v1/identity/config' },
      { method: 'GET', url: '/api/v1/identity/mappings' },
      { method: 'GET', url: '/api/v1/identity/discover-groups' },
      { method: 'POST', url: '/api/v1/identity/test-connection', payload: {} },
      { method: 'PUT', url: '/api/v1/identity/policies', payload: {} },
      { method: 'POST', url: '/api/v1/identity/sync', payload: { dryRun: true } },
    ];
    for (const r of orgAdminOnlyRoutes) {
      const buRes = await f.built.app.inject({
        method: r.method,
        url: r.url,
        headers: { cookie: buCookie },
        payload: r.payload,
      });
      expect(buRes.statusCode, `bu_admin ${r.method} ${r.url}`).toBe(403);
      expect(buRes.json().code).toBe('FORBIDDEN_ROLE');
    }

    // org_admin succeeds
    expect(
      (await f.built.app.inject({ method: 'GET', url: '/api/v1/identity/sources', headers: { cookie: adminCookie } }))
        .statusCode,
    ).toBe(200);
    expect(
      (await f.built.app.inject({ method: 'GET', url: '/api/v1/identity/status', headers: { cookie: adminCookie } }))
        .statusCode,
    ).toBe(200);

    // bu_admin keeps BU-scoped identities for own-BU developer, blocked for org_admin
    expect(
      (await f.built.app.inject({
        method: 'GET',
        url: `/api/v1/identity/users/${f.devA1.userId}/identities`,
        headers: { cookie: buCookie },
      })).statusCode,
    ).toBe(200);
    expect(
      (await f.built.app.inject({
        method: 'GET',
        url: `/api/v1/identity/users/${f.orgAdmin.userId}/identities`,
        headers: { cookie: buCookie },
      })).statusCode,
    ).toBe(403);
  });

  it('API-17, API-68, API-74: pins portal self-enroll to defaultTeamId, rejects expired cohorts, enforces per-source deny/domain, and hides org_admin from bu_admin', async () => {
    const f = await createOrgFixture({
      authMode: 'local_pilot',
      oidcEnforce: true,
      trustIapHeaders: true,
      requireIapJwtAssertion: false,
    });
    const buCookie = await cookieFor(f.built, f.buAdminA);

    // API-74: bu_admin cannot read same-BU org_admin via self-enroll
    const orgAdminRead = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { cookie: buCookie },
      payload: { email: f.orgAdmin.email },
    });
    expect(orgAdminRead.statusCode).toBe(403);
    expect(orgAdminRead.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');

    // Per-source deny overrides singleton jit_default_team even outside authMode === 'gcp_identity'
    // (create a primary generic_oidc source with jit_default_team + secondary GCP source with deny)
    await f.repo.upsertIdpConfig({
      unmappedUserPolicy: 'jit_default_team',
      defaultTeamId: f.teamA1.teamId,
    });
    const gcpSrc = await f.repo.createIdpSource({
      name: 'GCP Secondary',
      provider: 'gcp_cloud_identity',
      enabled: true,
      isPrimary: false,
      priority: 10,
      unmappedUserPolicy: 'deny',
      allowedDomains: ['acme.example'],
      defaultTeamId: f.teamA1.teamId,
    });
    expect((await f.repo.getIdpConfig()).unmappedUserPolicy).toBe('jit_default_team');
    expect((await f.repo.getIdpSource(gcpSrc.sourceId))!.unmappedUserPolicy).toBe('deny');

    const deniedBySource = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:newbie@acme.example' },
      payload: {},
    });
    expect(deniedBySource.statusCode).toBe(403);
    expect(deniedBySource.json().code).toBe('UNMAPPED_IDP_GROUP');

    // Switch source to jit_default_team; wrong domain still rejected
    await f.repo.updateIdpSource(gcpSrc.sourceId, { unmappedUserPolicy: 'jit_default_team' });
    const deniedDomain = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:intruder@other.example' },
      payload: {},
    });
    expect(deniedDomain.statusCode).toBe(403);
    expect(deniedDomain.json().code).toBe('EMAIL_DOMAIN_NOT_ALLOWED');

    // Arbitrary team selection rejected
    const pickTeam = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:newbie@acme.example' },
      payload: { teamId: f.teamB1.teamId },
    });
    expect(pickTeam.statusCode).toBe(403);
    expect(pickTeam.json().code).toBe('FORBIDDEN_TEAM_SCOPE');

    // Expired cohort defaultTeamId rejected (API-17 / API-68)
    const expiredTeam = await f.repo.createTeam({
      teamId: 'team-expired',
      orgId: f.org.orgId,
      buId: f.buA.buId,
      name: 'Expired Cohort',
      managerEmail: 'tm-a1@acme.example',
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    await f.repo.updateIdpSource(gcpSrc.sourceId, { defaultTeamId: expiredTeam.teamId });
    await f.repo.upsertIdpConfig({ defaultTeamId: expiredTeam.teamId });
    const expiredRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:newbie@acme.example' },
      payload: {},
    });
    expect(expiredRes.statusCode).toBe(400);
    expect(expiredRes.json().code).toBe('COHORT_EXPIRED');

    // No defaultTeamId configured -> no teams[0] fallback
    await f.repo.updateIdpSource(gcpSrc.sourceId, { defaultTeamId: null });
    await f.repo.upsertIdpConfig({ defaultTeamId: null });
    const noDefaultRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:newbie@acme.example' },
      payload: {},
    });
    expect(noDefaultRes.statusCode).toBe(400);
    expect(noDefaultRes.json().code).toBe('NO_ACTIVE_TEAM');

    // Active unexpired defaultTeamId succeeds
    await f.repo.updateIdpSource(gcpSrc.sourceId, { defaultTeamId: f.teamA2.teamId });
    await f.repo.upsertIdpConfig({ defaultTeamId: f.teamA2.teamId });
    const okRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:newbie@acme.example' },
      payload: {},
    });
    expect(okRes.statusCode).toBe(201);
    expect(okRes.json().user.teamId).toBe(f.teamA2.teamId);
  });

  it('API-46: isolates developer analytics pending top-ups/alerts, cap-status ancestor %, developer-defaults updatedBy, and tools BQ fallback', async () => {
    const f = await createOrgFixture();
    const nowIso = new Date().toISOString();

    await f.repo.createTopUpRequest({
      requesterUserId: f.devA1.userId,
      scopeType: 'user',
      scopeId: f.devA1.userId,
      requestedUsd: 10,
      durationDays: 1,
      justification: 'Own request',
      targetPeriod: 'daily',
    });
    await f.repo.createTopUpRequest({
      requesterUserId: f.devA1Peer.userId,
      scopeType: 'user',
      scopeId: f.devA1Peer.userId,
      requestedUsd: 40,
      durationDays: 1,
      justification: 'Colleague secret justification',
      targetPeriod: 'daily',
    });
    await f.repo.createTopUpRequest({
      requesterUserId: f.tmA1.userId,
      scopeType: 'team',
      scopeId: f.teamA1.teamId,
      requestedUsd: 500,
      durationDays: 7,
      justification: 'Team secret justification',
    });

    await f.repo.recordBudgetAlertIfNew('dedup-dev-own', {
      alertId: 'al-dev-own',
      eventTs: nowIso,
      scopeType: 'user_daily',
      scopeId: f.devA1.userId,
      scopeName: f.devA1.displayName,
      thresholdPct: 70,
      actualPct: 75,
      spendUsd: 18,
      effectiveLimitUsd: 25,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'NOTIFY',
      userEmail: f.devA1.email,
      acknowledged: false,
    });
    await f.repo.recordBudgetAlertIfNew('dedup-team-a1', {
      alertId: 'al-team-a1',
      eventTs: nowIso,
      scopeType: 'team_monthly',
      scopeId: f.teamA1.teamId,
      scopeName: f.teamA1.name,
      thresholdPct: 70,
      actualPct: 80,
      spendUsd: 1600,
      effectiveLimitUsd: 2000,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'NOTIFY',
      userEmail: null,
      acknowledged: false,
    });

    const devCookie = await cookieFor(f.built, f.devA1);
    const usageRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?range=30d',
      headers: { cookie: devCookie },
    });
    expect(usageRes.statusCode).toBe(200);
    const usageBody = usageRes.json() as {
      guardrails: { nearCapTeamsCount: number };
      pendingTopups: Array<{ justification: string; scopeType: string }>;
      recentAlerts: Array<{ alertId: string }>;
    };
    expect(usageBody.guardrails.nearCapTeamsCount).toBe(0);
    expect(usageBody.pendingTopups.map((t) => t.justification)).toEqual(['Own request']);
    expect(usageBody.recentAlerts.map((a) => a.alertId)).toEqual(['al-dev-own']);

    // cap-status: push BU A over 100% while devA1 & teamA1 are healthy so BU A is the limitingScope
    await f.repo.upsertBudgetPolicy('bu', f.buA.buId, {
      monthlyUsdLimit: 100,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    await f.repo.upsertBudgetPolicy('team', f.teamA1.teamId, {
      monthlyUsdLimit: 10_000,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    await f.repo.insertFinOpsEvent({
      eventId: 'evt-cap-bu',
      requestId: 'req-cap-bu',
      traceId: 'trace-cap-bu',
      eventTs: nowIso,
      orgId: f.org.orgId,
      buId: f.buA.buId,
      teamId: f.teamA1.teamId,
      userId: f.devA1.userId,
      userEmail: f.devA1.email,
      clientSurface: 'antigravity',
      authMethod: 'virtual_key',
      provider: 'google',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      wasDowngraded: false,
      budgetAction: 'ALLOW',
      triggeredScope: null,
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 500,
      thinkingTokens: 0,
      costMicroUsd: 120_000_000,
      estimatedUsd: 120,
      cacheSavingsUsd: 0,
      latencyMs: 50,
      httpStatus: 200,
      errorCode: null,
    });
    await f.repo.upsertBudgetPolicy('user', f.devA1.userId, {
      monthlyUsdLimit: 5000,
      monthlyUncapped: false,
      dailyUsdLimit: 5000,
      updatedBy: 'test',
    });

    const tmCookie = await cookieFor(f.built, f.tmA1);
    const adminCookie = await cookieFor(f.built, f.orgAdmin);
    const tmCapRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status?includeHealthy=true',
      headers: { cookie: tmCookie },
    });
    expect(tmCapRes.statusCode).toBe(200);
    const tmCap = tmCapRes.json() as {
      pools: Array<{ scopeType: string }>;
      users: Array<{ userId: string; limitingScope: string | null; limitingScopePct: number | null }>;
    };
    expect(tmCap.pools.every((p) => p.scopeType === 'team')).toBe(true);
    const devRow = tmCap.users.find((u) => u.userId === f.devA1.userId)!;
    expect(devRow.limitingScope).toBe('bu_monthly');
    expect(devRow.limitingScopePct).toBeNull();

    // org_admin still sees limitingScopePct
    const adminCapRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status?includeHealthy=true',
      headers: { cookie: adminCookie },
    });
    expect(adminCapRes.statusCode).toBe(200);
    const adminDevRow = (adminCapRes.json() as typeof tmCap).users.find((u) => u.userId === f.devA1.userId)!;
    expect(adminDevRow.limitingScopePct).not.toBeNull();

    // developer-defaults redacts pendingDefault.updatedBy for non-org_admin
    await f.repo.setPendingDeveloperDefault({
      dailyUsdLimit: 30,
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      resetCustomOverrides: false,
      effectiveDate: '2027-02-01',
      updatedBy: 'secret-admin@acme.example',
      setAt: nowIso,
    });
    const tmDef = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: tmCookie },
    });
    expect(tmDef.statusCode).toBe(200);
    expect(tmDef.json().pendingDefault.updatedBy).toBeNull();

    const adminDef = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
    });
    expect(adminDef.json().pendingDefault.updatedBy).toBe('secret-admin@acme.example');

    // tools.ts: scoped caller does NOT fall back to unscoped getModelSpendBreakdown
    const bq = f.built.services.bqTelemetry as unknown as Record<string, unknown>;
    const origFinops = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(bq), 'isFinOpsEnabled');
    Object.defineProperty(bq, 'isFinOpsEnabled', { configurable: true, get: () => true });
    vi.spyOn(f.built.services.bqTelemetry, 'getInferenceToolTokenSummary').mockResolvedValue({
      totalRequests: 0,
      totalInputTokens: 0,
      totalSchemaEstTokens: 0,
      totalEstimatedUsd: 0,
    });
    vi.spyOn(f.built.services.bqTelemetry, 'getUsageAnalyticsBuckets').mockRejectedValue(new Error('BQ transient'));
    const breakdownSpy = vi
      .spyOn(f.built.services.bqTelemetry, 'getModelSpendBreakdown')
      .mockResolvedValue([]);

    const toolsRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/tools?range=7d',
      headers: { cookie: tmCookie },
    });
    expect(toolsRes.statusCode).toBe(200);
    expect(breakdownSpy).not.toHaveBeenCalled();
    if (origFinops) {
      Object.defineProperty(bq, 'isFinOpsEnabled', origFinops);
    }
  });

  it('API-47 & API-74 (inbox): redacts parent BU/org spend & limits for non-org callers, handles null requesterUserId, and clamps close-routine seenAt', async () => {
    const f = await createOrgFixture();
    await f.repo.upsertBudgetPolicy('bu', f.buA.buId, {
      monthlyUsdLimit: 4321,
      monthlyUncapped: false,
      updatedBy: 'test',
    });
    await f.repo.upsertBudgetPolicy('org', f.org.orgId, {
      monthlyUsdLimit: 98765,
      monthlyUncapped: false,
      updatedBy: 'test',
    });

    const teamReq = await f.repo.createTopUpRequest({
      requesterUserId: f.tmA1.userId,
      scopeType: 'team',
      scopeId: f.teamA1.teamId,
      requestedUsd: 500,
      durationDays: 5,
      justification: 'Need more team budget',
    });

    const ctx = await loadSharedContext(f.built.services, new Date());
    const tmDetail = await getRequestItemDetail(f.built.services, ctx, teamReq.requestId, f.tmA1);
    expect(tmDetail).not.toBeNull();
    const tmJson = JSON.stringify(tmDetail);
    expect(tmJson).not.toContain('4,321');
    expect(tmJson).not.toContain('4321');
    expect(tmJson).not.toContain('98,765');
    expect(tmJson).not.toContain('98765');
    if (tmDetail!.picture && tmDetail!.picture.type === 'budget') {
      expect(tmDetail!.picture.parent).toBeNull();
    }

    const adminDetail = await getRequestItemDetail(f.built.services, ctx, teamReq.requestId, f.orgAdmin);
    expect(adminDetail).not.toBeNull();
    expect(JSON.stringify(adminDetail)).toContain('4,321');

    // portal/me redacts bu/org spend & limits for team_manager
    const tmCookie = await cookieFor(f.built, f.tmA1);
    const meRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: tmCookie },
    });
    expect(meRes.statusCode).toBe(200);
    const me = meRes.json() as {
      bu: { effectiveLimitUsd: number; monthlySpendUsd: number; redacted?: boolean };
      org: { effectiveLimitUsd: number; monthlySpendUsd: number; redacted?: boolean };
    };
    expect(me.bu.effectiveLimitUsd).toBe(0);
    expect(me.bu.monthlySpendUsd).toBe(0);
    expect(me.bu.redacted).toBe(true);
    expect(me.org.effectiveLimitUsd).toBe(0);
    expect(me.org.monthlySpendUsd).toBe(0);
    expect(me.org.redacted).toBe(true);

    // Null requesterUserId after requester deletion does not throw
    const tempRequester = await f.makeUser('temp-req@acme.example', 'developer', f.buA.buId, f.teamA1.teamId);
    const orphanReq = await f.repo.createTopUpRequest({
      requesterUserId: tempRequester.userId,
      scopeType: 'team',
      scopeId: f.teamA1.teamId,
      requestedUsd: 100,
      durationDays: 2,
      justification: 'Before leaving',
    });
    await f.repo.deleteUser(tempRequester.userId);
    const freshCtx = await loadSharedContext(f.built.services, new Date());
    const orphanDetail = await getRequestItemDetail(f.built.services, freshCtx, orphanReq.requestId, f.orgAdmin);
    expect(orphanDetail).not.toBeNull();

    // API-74: closeRoutineFindings clamps future seenAt to now
    const now = new Date('2027-01-02T10:00:00.000Z');
    await f.repo.insertSocAuditEvent({
      auditId: 'soc-future-1',
      requestId: 'req-soc-f1',
      traceId: 'trace-soc-f1',
      eventTs: '2027-01-02T10:05:00.000Z',
      buId: f.buA.buId,
      teamId: f.teamA1.teamId,
      userEmail: f.devA1.email,
      servedModel: 'gemini-4-neon',
      modelArmorVerdict: 'MASKED',
      detectedFindings: ['EMAIL_ADDRESS'],
      redactedPromptJson: '{"text":"masked"}',
      redactedResponseText: 'ok',
      clientIpHash: 'hash',
      isTest: false,
      isEval: false,
    });
    const closeRes = await closeRoutineFindings(f.built.services, {
      authUser: f.orgAdmin,
      actorEmail: f.orgAdmin.email,
      seenAt: '2027-01-02T12:00:00.000Z',
      now,
    });
    expect(closeRes.response.closed).toBe(0);
  });

  it('API-48: gateway/simulate verifies input.apiKey belongs to input.userId and is active', async () => {
    const f = await createOrgFixture();
    const auditorCookie = await cookieFor(f.built, f.secAuditor);
    const victimKeyRaw = `sk-agy-${crypto.randomBytes(16).toString('hex')}`;
    await f.repo.createIssuedKey({
      keyId: 'key-victim',
      userId: f.devB1.userId,
      keyAlias: 'victim-key',
      keyPrefix: victimKeyRaw.slice(0, 10),
      litellmKeyHash: hashVirtualKey(victimKeyRaw),
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const ownKeyRaw = `sk-agy-${crypto.randomBytes(16).toString('hex')}`;
    await f.repo.createIssuedKey({
      keyId: 'key-auditor',
      userId: f.secAuditor.userId,
      keyAlias: 'auditor-key',
      keyPrefix: ownKeyRaw.slice(0, 10),
      litellmKeyHash: hashVirtualKey(ownKeyRaw),
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    // Mismatched owner -> 403 API_KEY_OWNER_MISMATCH
    const mismatchRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/gateway/simulate',
      headers: { cookie: auditorCookie },
      payload: {
        userId: f.secAuditor.userId,
        modelId: 'gemini-4-neon',
        prompt: 'hello',
        apiKey: victimKeyRaw,
      },
    });
    expect(mismatchRes.statusCode).toBe(403);
    expect(mismatchRes.json().code).toBe('API_KEY_OWNER_MISMATCH');

    // Unknown key -> 401
    const unknownRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/gateway/simulate',
      headers: { cookie: auditorCookie },
      payload: {
        userId: f.secAuditor.userId,
        modelId: 'gemini-4-neon',
        prompt: 'hello',
        apiKey: 'sk-agy-nonexistent',
      },
    });
    expect(unknownRes.statusCode).toBe(401);

    // Revoked own key -> 401 KEY_REVOKED
    await f.repo.revokeAllUserKeys(f.secAuditor.userId, 'test', new Date().toISOString());
    const revokedRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/gateway/simulate',
      headers: { cookie: auditorCookie },
      payload: {
        userId: f.secAuditor.userId,
        modelId: 'gemini-4-neon',
        prompt: 'hello',
        apiKey: ownKeyRaw,
      },
    });
    expect(revokedRes.statusCode).toBe(401);
    expect(revokedRes.json().code).toBe('KEY_REVOKED');
  });

  it('API-52: rebalance forbids cross-tier transfers, locks scope pair in tx, and triggers Redis/LiteLLM sync post-commit', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);

    const crossTier = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rebalance',
      headers: { cookie: adminCookie },
      payload: {
        fromScopeType: 'org',
        fromScopeId: f.org.orgId,
        toScopeType: 'user',
        toScopeId: f.devA1.userId,
        amountUsd: 100,
        reason: 'Invalid cross-tier',
      },
    });
    expect(crossTier.statusCode).toBe(400);
    expect(crossTier.json().code).toBe('CROSS_TIER_REBALANCE_FORBIDDEN');

    const buToTeam = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rebalance',
      headers: { cookie: adminCookie },
      payload: {
        fromScopeType: 'bu',
        fromScopeId: f.buA.buId,
        toScopeType: 'team',
        toScopeId: f.teamA1.teamId,
        amountUsd: 100,
        reason: 'Invalid BU to team',
      },
    });
    expect(buToTeam.statusCode).toBe(400);
    expect(buToTeam.json().code).toBe('CROSS_TIER_REBALANCE_FORBIDDEN');

    const lockSpy = vi.spyOn(f.repo, 'lockScopePairForRebalance');
    const syncRedisSpy = vi.spyOn(f.built.services.budgetEngine, 'syncPolicyToRedis');
    const invalidateSpy = vi.spyOn(f.built.services.litellmClient, 'invalidateGatewayCache');
    const ltc = f.built.services.litellmClient as unknown as Record<string, unknown>;
    const origRemote = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ltc), 'isRemote');
    Object.defineProperty(ltc, 'isRemote', { configurable: true, get: () => true });
    const syncTeamSpy = vi.spyOn(f.built.services.litellmClient, 'syncTeam').mockResolvedValue({
      teamId: 'team-synced',
      synced: true,
    } as never);

    const okRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rebalance',
      headers: { cookie: adminCookie },
      payload: {
        fromScopeType: 'team',
        fromScopeId: f.teamA1.teamId,
        toScopeType: 'team',
        toScopeId: f.teamA2.teamId,
        amountUsd: 250,
        reason: 'Valid same-tier rebalance',
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(lockSpy).toHaveBeenCalledTimes(1);
    expect(syncRedisSpy).toHaveBeenCalledTimes(2);
    expect(syncTeamSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    if (origRemote) {
      Object.defineProperty(ltc, 'isRemote', origRemote);
    }
  });

  it('API-53: GET /api/v1/overview excludes ops-eval-runner spend in SQL mode', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);
    const nowIso = new Date().toISOString();

    const insertEvt = (id: string, surface: string, usd: number) =>
      f.repo.insertFinOpsEvent({
        eventId: id,
        requestId: `req-${id}`,
        traceId: `trace-${id}`,
        eventTs: nowIso,
        orgId: f.org.orgId,
        buId: f.buA.buId,
        teamId: f.teamA1.teamId,
        userId: f.devA1.userId,
        userEmail: f.devA1.email,
        clientSurface: surface,
        authMethod: 'virtual_key',
        provider: 'google',
        requestedModel: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        wasDowngraded: false,
        budgetAction: 'ALLOW',
        triggeredScope: null,
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        costMicroUsd: Math.round(usd * 1_000_000),
        estimatedUsd: usd,
        cacheSavingsUsd: 0,
        latencyMs: 40,
        httpStatus: 200,
        errorCode: null,
      });

    await insertEvt('evt-real-1', 'antigravity', 2);
    await insertEvt('evt-eval-1', 'ops-eval-runner', 50);

    const res = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/overview?range=7d',
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      kpis: { totalRequestsMonth: number };
      dailySeries: Array<{ requestCount: number }>;
    };
    expect(body.kpis.totalRequestsMonth).toBe(1);
    const sumDailyReqs = body.dailySeries.reduce((s, d) => s + d.requestCount, 0);
    expect(sumDailyReqs).toBe(1);
  });

  it('API-55: counts $0/day users as capped, runs developer-defaults & undo atomically, preserves concurrent top-ups, and skips custom overrides', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);

    await f.repo.upsertBudgetPolicy('user', f.devA1.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 0,
      allowanceSource: 'inherited',
      updatedBy: 'test',
    });
    await f.repo.upsertBudgetPolicy('user', f.devA1Peer.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: null,
      allowanceSource: 'inherited',
      updatedBy: 'test',
    });

    const limitsRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/limits',
      headers: { cookie: adminCookie },
    });
    expect(limitsRes.statusCode).toBe(200);
    expect(limitsRes.json().peopleWithoutCap).toBe(1);

    // Update developer defaults
    const updateRes = await f.built.app.inject({
      method: 'PUT',
      url: '/api/v1/budgets/developer-defaults',
      headers: { cookie: adminCookie },
      payload: {
        dailyUsdLimit: 40,
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
      },
    });
    expect(updateRes.statusCode).toBe(200);
    const undoToken = updateRes.json().undoToken as string;
    expect(typeof undoToken).toBe('string');

    // Simulate concurrent top-up + custom tpmLimit on devA1 after default update
    await f.repo.upsertBudgetPolicy('user', f.devA1.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 40,
      tempTopupUsd: 15,
      tempTopupExpiresAt: '2027-02-01T00:00:00.000Z',
      activeTopupGrants: [
        { requestId: 'req-top', amountUsd: 15, expiresAt: '2027-02-01T00:00:00.000Z', targetPeriod: 'daily' },
      ],
      tpmLimit: 12345,
      allowedModelIds: ['gemini-4-neon'],
      allowanceSource: 'inherited',
      updatedBy: 'topup',
    });
    // Mark devA1Peer as custom with the exact same dollar numbers -> undo MUST skip it
    await f.repo.upsertBudgetPolicy('user', f.devA1Peer.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 40,
      allowanceSource: 'custom',
      updatedBy: 'admin',
    });

    const lockSpy = vi.spyOn(f.repo, 'lockBudgetPolicyScope');
    const undoRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/developer-defaults/undo',
      headers: { cookie: adminCookie },
      payload: { undoToken },
    });
    expect(undoRes.statusCode).toBe(200);
    expect(lockSpy).toHaveBeenCalled();

    const devA1After = (await f.repo.getBudgetPolicy('user', f.devA1.userId))!;
    expect(devA1After.dailyUsdLimit).toBe(0);
    expect(devA1After.tempTopupUsd).toBe(15);
    expect(devA1After.activeTopupGrants).toHaveLength(1);
    expect(devA1After.tpmLimit).toBe(12345);
    expect(devA1After.allowedModelIds).toEqual(['gemini-4-neon']);

    const peerAfter = (await f.repo.getBudgetPolicy('user', f.devA1Peer.userId))!;
    expect(peerAfter.dailyUsdLimit).toBe(40);
    expect(peerAfter.allowanceSource).toBe('custom');
  });

  it('API-34, API-37, API-64, API-70: alert offset cap, full SOC view auditing, trace SOC/tool scoping, alert ack >200 & audit, CSV escape', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);
    const buCookie = await cookieFor(f.built, f.buAdminA);
    const tmCookie = await cookieFor(f.built, f.tmA1);

    // API-34: offset cap
    expect(
      (await f.built.app.inject({
        method: 'GET',
        url: '/api/v1/logs/alerts?offset=100001',
        headers: { cookie: adminCookie },
      })).statusCode,
    ).toBe(400);
    expect(
      (await f.built.app.inject({
        method: 'GET',
        url: '/api/v1/logs/alerts?page=5000&limit=50',
        headers: { cookie: adminCookie },
      })).statusCode,
    ).toBe(400);

    // API-37: GET /logs/soc ALWAYS audits soc.view even without includeFullBody or reason
    await f.repo.insertSocAuditEvent({
      auditId: 'soc-view-1',
      requestId: 'req-sv-1',
      traceId: 'trace-sv-1',
      eventTs: new Date().toISOString(),
      buId: f.buA.buId,
      teamId: f.teamA1.teamId,
      userEmail: f.devA1.email,
      servedModel: 'gemini-4-neon',
      modelArmorVerdict: 'BLOCKED',
      detectedFindings: ['PROMPT_INJECTION'],
      redactedPromptJson: '{"text":"blocked"}',
      redactedResponseText: '',
      clientIpHash: 'h',
    });
    const socRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/soc',
      headers: { cookie: adminCookie },
    });
    expect(socRes.statusCode).toBe(200);
    const socAudits = await f.repo.listAdminAuditEvents({ action: 'soc.view' });
    expect(socAudits.events.length).toBeGreaterThanOrEqual(1);

    // API-37 & API-64: Trace Tier 3 strips SOC verdicts for team_manager & filters cross-team tool events
    const sharedTraceId = '11111111222222223333333344444444';
    const bq = f.built.services.bqTelemetry as unknown as Record<string, unknown>;
    Object.defineProperty(bq, 'isFinOpsEnabled', { configurable: true, get: () => true });
    Object.defineProperty(bq, 'isSocEnabled', { configurable: true, get: () => true });
    Object.defineProperty(bq, 'isToolUsageEnabled', { configurable: true, get: () => true });

    const mockFinOps: FinOpsEvent = {
      eventId: 'evt-tr-1',
      requestId: 'req-tr-1',
      traceId: sharedTraceId,
      eventTs: new Date().toISOString(),
      orgId: f.org.orgId,
      buId: f.buA.buId,
      teamId: f.teamA1.teamId,
      userId: f.devA1.userId,
      userEmail: f.devA1.email,
      clientSurface: 'antigravity',
      authMethod: 'virtual_key',
      provider: 'google',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      wasDowngraded: false,
      budgetAction: 'ALLOW',
      triggeredScope: null,
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
      thinkingTokens: 0,
      costMicroUsd: 1000,
      estimatedUsd: 0.001,
      cacheSavingsUsd: 0,
      latencyMs: 120,
      modelArmorMs: 15,
      budgetCheckMs: 5,
      ttftMs: 40,
      httpStatus: 200,
      errorCode: null,
    };
    const mockSoc: SocAuditEvent = {
      auditId: 'soc-tr-1',
      requestId: 'req-tr-1',
      traceId: sharedTraceId,
      eventTs: mockFinOps.eventTs,
      buId: f.buA.buId,
      teamId: f.teamA1.teamId,
      userEmail: f.devA1.email,
      servedModel: 'gemini-4-neon',
      modelArmorVerdict: 'MASKED',
      detectedFindings: ['CREDIT_CARD_NUMBER'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: 'h',
    };
    const mockTools: ToolUsageEvent[] = [
      makeToolEvent({
        eventId: 'tool-own',
        eventTs: mockFinOps.eventTs,
        traceId: sharedTraceId,
        requestId: 'req-tr-1',
        orgId: f.org.orgId,
        buId: f.buA.buId,
        teamId: f.teamA1.teamId,
        userId: f.devA1.userId,
        userEmail: f.devA1.email,
        toolName: 'own_read_file',
        toolCategory: 'filesystem',
      }),
      makeToolEvent({
        eventId: 'tool-other',
        eventTs: mockFinOps.eventTs,
        traceId: sharedTraceId,
        requestId: 'req-tr-2',
        orgId: f.org.orgId,
        buId: f.buB.buId,
        teamId: f.teamB1.teamId,
        userId: f.devB1.userId,
        userEmail: f.devB1.email,
        toolName: 'secret_other_team_tool',
        toolCategory: 'mcp',
        durationMs: 12,
      }),
    ];
    vi.spyOn(f.built.services.bqTelemetry, 'getEventByTraceId').mockResolvedValue(mockFinOps);
    const socTraceSpy = vi.spyOn(f.built.services.bqTelemetry, 'getSocAuditByTraceId').mockResolvedValue(mockSoc);
    vi.spyOn(f.built.services.bqTelemetry, 'getToolUsageEventsByTraceId').mockResolvedValue(mockTools);

    const tmTraceRes = await f.built.app.inject({
      method: 'GET',
      url: `/api/v1/logs/traces/${sharedTraceId}`,
      headers: { cookie: tmCookie },
    });
    expect(tmTraceRes.statusCode).toBe(200);
    expect(socTraceSpy).not.toHaveBeenCalled();
    const tmTraceStr = JSON.stringify(tmTraceRes.json());
    expect(tmTraceStr).not.toContain('CREDIT_CARD_NUMBER');
    expect(tmTraceStr).not.toContain('model_armor.verdict');
    expect(tmTraceStr).toContain('own_read_file');
    expect(tmTraceStr).not.toContain('secret_other_team_tool');

    // Tier 4 standalone cross-scope tool trace -> 403
    vi.spyOn(f.built.services.bqTelemetry, 'getEventByTraceId').mockResolvedValue(null);
    vi.spyOn(f.built.services.bqTelemetry, 'getToolUsageEventsByTraceId').mockResolvedValue([mockTools[1]!]);
    const tmTier4Res = await f.built.app.inject({
      method: 'GET',
      url: `/api/v1/logs/traces/${sharedTraceId}`,
      headers: { cookie: tmCookie },
    });
    expect(tmTier4Res.statusCode).toBe(403);

    // API-70: alert ack works beyond top 200 and records admin audit
    const baseMs = Date.now();
    await f.repo.recordBudgetAlertIfNew('dedup-old-target', {
      alertId: 'alert-old-205-target',
      eventTs: new Date(baseMs - 500_000).toISOString(),
      scopeType: 'team_monthly',
      scopeId: f.teamA1.teamId,
      scopeName: ' =SUM(1,1)',
      thresholdPct: 70,
      actualPct: 72,
      spendUsd: 100,
      effectiveLimitUsd: 200,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'NOTIFY',
      userEmail: null,
      acknowledged: false,
    });
    for (let i = 0; i < 205; i += 1) {
      await f.repo.recordBudgetAlertIfNew(`dedup-newer-${i}`, {
        alertId: `alert-newer-${i}`,
        eventTs: new Date(baseMs - i * 1_000).toISOString(),
        scopeType: 'team_monthly',
        scopeId: f.teamA1.teamId,
        scopeName: f.teamA1.name,
        thresholdPct: 70,
        actualPct: 71,
        spendUsd: 100,
        effectiveLimitUsd: 200,
        requestedModel: 'gemini-4-neon',
        actionTaken: 'NOTIFY',
        userEmail: null,
        acknowledged: false,
      });
    }
    const ackRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/logs/alerts/alert-old-205-target/ack',
      headers: { cookie: buCookie },
    });
    expect(ackRes.statusCode).toBe(200);
    expect(ackRes.json().acknowledged).toBe(true);
    const ackAudits = await f.repo.listAdminAuditEvents({ action: 'alerts.ack' });
    expect(ackAudits.events.some((e) => e.targetId === 'alert-old-205-target')).toBe(true);

    // CSV formula escape handles leading whitespace before '='
    const csvRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/alerts/export.csv?search=alert-old-205-target',
      headers: { cookie: adminCookie },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['x-agy-truncated']).toBe('false');
    expect(csvRes.body).toContain("' =SUM(1,1)");
  });

  it('API-69: month 01-12 validation, locked-period commitment & overwrite guards, FOCUS CSV ContractedCost & timezone timestamps', async () => {
    const f = await createOrgFixture();
    const adminCookie = await cookieFor(f.built, f.orgAdmin);

    // Invalid month rejected
    const badMonth = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
      payload: { billingMonth: '2026-13', status: 'locked' },
    });
    expect(badMonth.statusCode).toBe(400);

    // Lock 2026-11
    const lockRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
      payload: { billingMonth: '2026-11', status: 'locked', frozenCurrency: 'USD', frozenFxRate: 1 },
    });
    expect(lockRes.statusCode).toBe(200);

    // Overwriting locked totals/currency without unlocking -> 409 PERIOD_LOCKED
    const overwriteRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
      payload: { billingMonth: '2026-11', status: 'locked', totalSpendUsd: 999 },
    });
    expect(overwriteRes.statusCode).toBe(409);
    expect(overwriteRes.json().code).toBe('PERIOD_LOCKED');

    // Updating disputeNotes alone on locked period still succeeds
    const noteRes = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
      payload: { billingMonth: '2026-11', status: 'locked', disputeNotes: 'Reviewed' },
    });
    expect(noteRes.statusCode).toBe(200);

    // Creating commitment overlapping locked period -> 409 PERIOD_LOCKED
    const commitLocked = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/commitments',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Backdated CUD',
        provider: 'google',
        commitmentType: 'gcp_cud',
        monthlyCommitmentUsd: 1000,
        discountPct: 20,
        effectiveFrom: '2026-11-10',
        status: 'active',
      },
    });
    expect(commitLocked.statusCode).toBe(409);
    expect(commitLocked.json().code).toBe('PERIOD_LOCKED');

    // Creating commitment in future open period succeeds, then locking blocks DELETE
    const commitOk = await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/commitments',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Dec CUD',
        provider: 'google',
        commitmentType: 'gcp_cud',
        monthlyCommitmentUsd: 1000,
        discountPct: 20,
        effectiveFrom: '2026-12-01',
        status: 'active',
      },
    });
    expect(commitOk.statusCode).toBe(201);
    const commitmentId = commitOk.json().commitmentId as string;

    await f.built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
      payload: { billingMonth: '2026-12', status: 'locked' },
    });
    const delLocked = await f.built.app.inject({
      method: 'DELETE',
      url: `/api/v1/finops/commitments/${commitmentId}`,
      headers: { cookie: adminCookie },
    });
    expect(delLocked.statusCode).toBe(409);
    expect(delLocked.json().code).toBe('PERIOD_LOCKED');

    // FOCUS CSV includes ContractedCost, preserves ListCost,EffectiveCost,BilledCost, sets X-AGY-Truncated,
    // and emits timezone-aware UTC instant for Asia/Bangkok
    await f.repo.upsertOpsSettings({ defaultResetTimezone: 'Asia/Bangkok', updatedBy: 'test' });
    await f.repo.insertFinOpsEvent({
      eventId: 'evt-focus-1',
      requestId: 'req-focus-1',
      traceId: 'trace-focus-1',
      eventTs: new Date().toISOString(),
      orgId: f.org.orgId,
      buId: f.buA.buId,
      teamId: f.teamA1.teamId,
      userId: f.devA1.userId,
      userEmail: f.devA1.email,
      clientSurface: 'antigravity',
      authMethod: 'virtual_key',
      provider: 'google',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      wasDowngraded: false,
      budgetAction: 'ALLOW',
      triggeredScope: null,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      costMicroUsd: 1_000_000,
      estimatedUsd: 1,
      cacheSavingsUsd: 0,
      latencyMs: 50,
      httpStatus: 200,
      errorCode: null,
    });
    const focusRes = await f.built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/focus/export.csv?range=7d',
      headers: { cookie: adminCookie },
    });
    expect(focusRes.statusCode).toBe(200);
    expect(focusRes.headers['x-agy-truncated']).toBe('false');
    const lines = focusRes.body.trim().split('\n');
    const headers = lines[0]!.split(',');
    expect(lines[0]).toContain('ListCost,EffectiveCost,BilledCost');
    expect(headers).toContain('ContractedCost');
    expect(lines.length).toBeGreaterThan(1);
    // Asia/Bangkok local midnight is 17:00:00Z the prior UTC day
    expect(lines[1]).toContain('T17:00:00Z');
  });
});
