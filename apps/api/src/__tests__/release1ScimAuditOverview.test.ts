import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';
import { buildSessionCookieHeader, createSessionToken } from '../services/sessionAuth.js';

const openApps: BuiltApp[] = [];
const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setTempEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function makeTempDb(prefix = 'agy-r1-a4b-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

async function cookieFor(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return buildSessionCookieHeader(token, { secure: false }).split(';')[0];
}

async function startMinimalApp(
  overrides: Parameters<typeof buildApp>[0] = {},
  serviceOverrides: Parameters<typeof buildApp>[1] = {},
) {
  const built = await buildApp(
    {
      nodeEnv: 'test',
      sqlitePath: makeTempDb(),
      seedMode: 'none',
      authMode: 'local_pilot',
      sessionSecret: 'release1-a4b-test-secret-0123456789abcdef',
      ...overrides,
    },
    serviceOverrides,
  );
  openApps.push(built);
  const { repo } = built.services;

  const org = await repo.createOrganization({
    orgId: 'org-acme',
    name: 'Acme Corp',
    costCenter: 'CC-ORG',
  });
  const buA = await repo.createBusinessUnit({
    buId: 'bu-alpha',
    orgId: org.orgId,
    name: 'Alpha Unit',
    costCenter: 'CC-ALPHA',
  });
  const buB = await repo.createBusinessUnit({
    buId: 'bu-beta',
    orgId: org.orgId,
    name: 'Beta Unit',
    costCenter: 'CC-BETA',
  });
  const teamA1 = await repo.createTeam({
    teamId: 'team-a1',
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Alpha Core',
    managerEmail: 'mgr-a1@acme.example',
  });
  const teamA2 = await repo.createTeam({
    teamId: 'team-a2',
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Alpha Data',
    managerEmail: 'mgr-a2@acme.example',
  });
  const teamB1 = await repo.createTeam({
    teamId: 'team-b1',
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Beta Mobile',
    managerEmail: 'mgr-b1@acme.example',
  });

  const orgAdmin = await repo.createUser({
    email: 'admin@acme.example',
    displayName: 'Org Admin',
    orgId: org.orgId,
    buId: buA.buId,
    teamId: teamA1.teamId,
    role: 'org_admin',
    status: 'active',
    idpProvider: 'entra_id',
    idpSubject: 'entra-admin-1',
    authoritativeSourceId: null,
  });
  const buAdminA = await repo.createUser({
    email: 'bu-admin-a@acme.example',
    displayName: 'Alpha Admin',
    orgId: org.orgId,
    buId: buA.buId,
    teamId: teamA1.teamId,
    role: 'bu_admin',
    status: 'active',
    idpProvider: 'entra_id',
    idpSubject: 'entra-bu-admin-1',
    authoritativeSourceId: null,
  });
  const mgrA1 = await repo.createUser({
    email: 'mgr-a1@acme.example',
    displayName: 'Manager A1',
    orgId: org.orgId,
    buId: buA.buId,
    teamId: teamA1.teamId,
    role: 'team_manager',
    status: 'active',
    idpProvider: 'entra_id',
    idpSubject: 'entra-mgr-a1',
    authoritativeSourceId: null,
  });

  return { built, repo, org, buA, buB, teamA1, teamA2, teamB1, orgAdmin, buAdminA, mgrA1 };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  while (openApps.length > 0) {
    const built = openApps.pop()!;
    await built.app.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Item #14: SCIM canonical resolution, link audit, and PUT/PATCH ownership', () => {
  it('blocks secondary SCIM from hijacking privileged admins, enforces PUT/PATCH ownership, and audits legitimate linking', async () => {
    const { built, repo, org, buA, teamA1, orgAdmin, buAdminA } = await startMinimalApp();

    const primarySrc = await repo.createIdpSource({
      sourceId: 'src-primary-entra',
      name: 'Primary Entra',
      provider: 'entra_id',
      enabled: true,
      isPrimary: true,
      priority: 10,
      scimEnabled: true,
      allowedDomains: ['acme.example'],
    });
    const secondarySrc = await repo.createIdpSource({
      sourceId: 'src-secondary-okta',
      name: 'Secondary Okta',
      provider: 'generic_oidc',
      enabled: true,
      isPrimary: false,
      priority: 50,
      scimEnabled: true,
      allowedDomains: [],
    });

    const primaryToken = 'scim_primary_token_0123456789abcdef';
    const secondaryToken = 'scim_secondary_token_0123456789abcdef';
    await repo.setIdpSourceScimTokenHash(primarySrc.sourceId, sha256Hex(primaryToken));
    await repo.setIdpSourceScimTokenHash(secondarySrc.sourceId, sha256Hex(secondaryToken));
    await repo.upsertIdpConfig({
      accountLinkingPolicy: 'verified_email',
      crossSourceOffboardPolicy: 'primary_authoritative',
      defaultTeamId: teamA1.teamId,
    });

    await repo.updateUser(orgAdmin.userId, { authoritativeSourceId: primarySrc.sourceId });
    await repo.updateUser(buAdminA.userId, { authoritativeSourceId: primarySrc.sourceId });

    const devA = await repo.createUser({
      email: 'dev-a@acme.example',
      displayName: 'Dev Alpha',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA1.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'entra-dev-a',
      authoritativeSourceId: primarySrc.sourceId,
    });
    const devB = await repo.createUser({
      email: 'dev-b@acme.example',
      displayName: 'Dev Beta',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA1.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'entra-dev-b',
      authoritativeSourceId: primarySrc.sourceId,
    });
    // Cross-source externalId collision test: primary generic_oidc source + org_admin
    const primaryOidc = await repo.createIdpSource({
      sourceId: 'src-primary-oidc',
      name: 'Primary OIDC',
      provider: 'generic_oidc',
      enabled: true,
      isPrimary: false,
      priority: 20,
      scimEnabled: false,
      allowedDomains: ['acme.example'],
    });
    const oidcAdmin = await repo.createUser({
      email: 'oidc-admin@acme.example',
      displayName: 'OIDC Admin',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA1.teamId,
      role: 'org_admin',
      status: 'active',
      idpProvider: 'generic_oidc',
      idpSubject: 'shared-oidc-sub',
      authoritativeSourceId: primaryOidc.sourceId,
    });
    await repo.upsertUserIdentity({
      userId: oidcAdmin.userId,
      sourceId: primaryOidc.sourceId,
      idpProvider: 'generic_oidc',
      idpSubject: 'shared-oidc-sub',
      externalEmail: oidcAdmin.email,
      emailVerified: true,
      isAuthoritative: true,
      status: 'active',
    });

    // 1. Secondary SCIM cannot link org_admin or bu_admin by email
    for (const targetEmail of [orgAdmin.email, buAdminA.email]) {
      const hijackRes = await built.app.inject({
        method: 'POST',
        url: '/scim/v2/Users',
        headers: {
          authorization: `Bearer ${secondaryToken}`,
          'content-type': 'application/scim+json',
        },
        payload: {
          userName: targetEmail,
          externalId: `okta-spoof-${targetEmail}`,
          displayName: 'Spoofed Admin',
          active: true,
        },
      });
      expect(hijackRes.statusCode).toBe(403);
    }
    const adminLinks = await repo.listUserIdentities(orgAdmin.userId);
    expect(adminLinks.filter((l) => l.sourceId === secondarySrc.sourceId)).toHaveLength(0);

    // 1b. Secondary SCIM cannot take over an admin from another generic_oidc source via colliding externalId
    const collisionRes = await built.app.inject({
      method: 'POST',
      url: '/scim/v2/Users',
      headers: {
        authorization: `Bearer ${secondaryToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        userName: oidcAdmin.email,
        externalId: 'shared-oidc-sub',
        displayName: 'Colliding Admin',
        active: true,
      },
    });
    expect(collisionRes.statusCode).toBe(403);

    // 2. Secondary SCIM cannot PUT or PATCH an unlinked primary-owned user
    const crossPut = await built.app.inject({
      method: 'PUT',
      url: `/scim/v2/Users/${devA.userId}`,
      headers: {
        authorization: `Bearer ${secondaryToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        userName: devA.email,
        displayName: 'Tampered Name',
        active: false,
      },
    });
    expect(crossPut.statusCode).toBe(403);
    expect((await repo.getUser(devA.userId))?.displayName).toBe('Dev Alpha');

    const crossPatch = await built.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${devA.userId}`,
      headers: {
        authorization: `Bearer ${secondaryToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        Operations: [{ op: 'replace', path: 'displayName', value: 'Tampered Patch' }],
      },
    });
    expect(crossPatch.statusCode).toBe(403);
    expect((await repo.getUser(devA.userId))?.displayName).toBe('Dev Alpha');

    // Primary SCIM CAN PUT/PATCH its own user
    const ownPatch = await built.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${devA.userId}`,
      headers: {
        authorization: `Bearer ${primaryToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        Operations: [{ op: 'replace', path: 'displayName', value: 'Dev Alpha Updated' }],
      },
    });
    expect(ownPatch.statusCode).toBe(200);
    expect((await repo.getUser(devA.userId))?.displayName).toBe('Dev Alpha Updated');

    // 3. Legitimate linking of a non-privileged developer writes scim.user_linked audit event
    const linkRes = await built.app.inject({
      method: 'POST',
      url: '/scim/v2/Users',
      headers: {
        authorization: `Bearer ${secondaryToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        userName: devA.email,
        externalId: 'okta-dev-a',
        displayName: 'Dev Alpha Updated',
        active: true,
      },
    });
    expect(linkRes.statusCode).toBe(201);
    const linkAudits = await repo.listAdminAuditEvents({ action: 'scim.user_linked' });
    expect(linkAudits.events).toHaveLength(1);
    expect(linkAudits.events[0].targetId).toBe(devA.userId);
    expect(JSON.parse(linkAudits.events[0].afterJson ?? '{}')).toMatchObject({
      sourceId: secondarySrc.sourceId,
      idpSubject: 'okta-dev-a',
      isAuthoritative: false,
      linkReason: 'verified_email_link',
    });

    // 4. strict_per_source prevents cross-source email linking even for a developer
    await repo.upsertIdpConfig({ accountLinkingPolicy: 'strict_per_source' });
    const strictRes = await built.app.inject({
      method: 'POST',
      url: '/scim/v2/Users',
      headers: {
        authorization: `Bearer ${secondaryToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        userName: devB.email,
        externalId: 'okta-dev-b',
        active: true,
      },
    });
    expect(strictRes.statusCode).toBe(409);
  });
});

describe('Item #15: Ops settings diff audit, onboarding audit, and portal self-enroll BU guard', () => {
  it('audits every changed OpsSettings field with redacted webhook URLs', async () => {
    const { built, repo, orgAdmin } = await startMinimalApp();
    const adminCookie = await cookieFor(built, orgAdmin);

    const slackUrl = 'https://hooks.slack.com/services/T11111/B22222/SUPERSECRET4321';
    const teamsUrl =
      'https://contoso.webhook.office.com/webhookb2/aaa/IncomingWebhook/bbb/TEAMTOK9876';

    const putRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        promptAuditRetentionDays: 1,
        slackWebhookUrl: slackUrl,
        teamsWebhookUrl: teamsUrl,
        alertEmailRecipients: ['security@acme.example'],
        modelArmorToolResultPiAction: 'stop_call',
      },
    });
    expect(putRes.statusCode).toBe(200);

    const audits = await repo.listAdminAuditEvents({ action: 'ops.settings_update', limit: 5 });
    expect(audits.events).toHaveLength(1);
    const ev = audits.events[0];
    const before = JSON.parse(ev.beforeJson ?? '{}') as Record<string, unknown>;
    const after = JSON.parse(ev.afterJson ?? '{}') as Record<string, unknown>;

    expect(Object.keys(after).sort()).toEqual([
      'alertEmailRecipients',
      'modelArmorToolResultPiAction',
      'promptAuditRetentionDays',
      'slackWebhookUrl',
      'teamsWebhookUrl',
    ]);
    expect(before.promptAuditRetentionDays).toBe(90);
    expect(after.promptAuditRetentionDays).toBe(1);
    expect(before.slackWebhookUrl).toBeNull();
    expect(after.slackWebhookUrl).toBe('https://hooks.slack.com/.../4321');
    expect(after.teamsWebhookUrl).toBe('https://contoso.webhook.office.com/.../9876');
    expect(after.alertEmailRecipients).toEqual(['security@acme.example']);
    expect(before.modelArmorToolResultPiAction).toBe('leave_out');
    expect(after.modelArmorToolResultPiAction).toBe('stop_call');
    expect(ev.summary).toContain('promptAuditRetentionDays');
    expect(ev.summary).toContain('slackWebhookUrl');
    expect(ev.summary).toContain('modelArmorToolResultPiAction');

    const serialized = `${ev.summary}\n${ev.beforeJson}\n${ev.afterJson}`;
    expect(serialized).not.toContain('SUPERSECRET');
    expect(serialized).not.toContain('T11111');
    expect(serialized).not.toContain('TEAMTOK');

    // Rotating to a different secret sharing the same last 4 chars still records a diff
    const rotateRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        slackWebhookUrl: 'https://hooks.slack.com/services/T99999/B88888/OTHERSECRET4321',
      },
    });
    expect(rotateRes.statusCode).toBe(200);
    const afterRotate = await repo.listAdminAuditEvents({ action: 'ops.settings_update', limit: 5 });
    const latest = afterRotate.events[0];
    expect(latest.summary).toContain('slackWebhookUrl');
    expect(latest.afterJson).not.toContain('OTHERSECRET');

    // No-op PATCH records empty before/after and explicit summary
    const noopRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        promptAuditRetentionDays: 1,
      },
    });
    expect(noopRes.statusCode).toBe(200);
    const afterNoop = await repo.listAdminAuditEvents({ action: 'ops.settings_update', limit: 5 });
    expect(afterNoop.events[0].summary).toContain('no field changes');
    expect(JSON.parse(afterNoop.events[0].beforeJson ?? '{}')).toEqual({});
    expect(JSON.parse(afterNoop.events[0].afterJson ?? '{}')).toEqual({});
  });

  it('records audit entries for onboarding wizard steps even after completion', async () => {
    const { built, repo, teamA1, orgAdmin } = await startMinimalApp();
    const adminCookie = await cookieFor(built, orgAdmin);
    await repo.upsertOnboardingState({ completed: true, currentStep: 4 });
    await repo.upsertIdpConfig({ autoOffboardEnabled: true });

    const idpRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/idp',
      headers: { cookie: adminCookie },
      payload: {
        activeProvider: 'standalone_local',
        autoOffboardEnabled: false,
      },
    });
    expect(idpRes.statusCode).toBe(200);

    const mapRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/role-mappings',
      headers: { cookie: adminCookie },
      payload: {
        replaceExisting: true,
        mappings: [
          {
            idpProvider: 'entra_id',
            idpGroupId: 'grp-contractors',
            idpGroupName: 'All contractors',
            teamId: teamA1.teamId,
            assignedRole: 'org_admin',
            priority: 10,
          },
        ],
      },
    });
    expect(mapRes.statusCode).toBe(200);

    const syncRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/sync-idp-users',
      headers: { cookie: adminCookie },
      payload: {},
    });
    expect(syncRes.statusCode).toBe(200);

    const completeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/complete',
      headers: { cookie: adminCookie },
      payload: {
        newAdminPassword: 'VeryStrongPassword!2026#',
      },
    });
    expect(completeRes.statusCode).toBe(200);
    const rotatedSetCookie = completeRes.headers['set-cookie'];
    const rotatedCookie = (
      Array.isArray(rotatedSetCookie) ? rotatedSetCookie[0] : (rotatedSetCookie ?? '')
    ).split(';')[0];
    expect(rotatedCookie).toBeTruthy();

    const resetRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/reset',
      headers: { cookie: rotatedCookie },
      payload: {},
    });
    expect(resetRes.statusCode).toBe(200);

    const allAudits = await repo.listAdminAuditEvents({ limit: 20 });
    const byAction = new Map(allAudits.events.map((e) => [e.action, e]));
    expect(byAction.has('onboarding.idp_save')).toBe(true);
    expect(JSON.parse(byAction.get('onboarding.idp_save')!.beforeJson ?? '{}')).toMatchObject({
      autoOffboardEnabled: true,
    });
    expect(JSON.parse(byAction.get('onboarding.idp_save')!.afterJson ?? '{}')).toMatchObject({
      autoOffboardEnabled: false,
    });

    expect(byAction.has('onboarding.role_mappings_save')).toBe(true);
    expect(byAction.get('onboarding.role_mappings_save')!.afterJson).toContain('grp-contractors');
    expect(byAction.get('onboarding.role_mappings_save')!.afterJson).toContain('org_admin');

    expect(byAction.has('onboarding.idp_sync')).toBe(true);

    const completeEv = byAction.get('onboarding.complete')!;
    expect(completeEv).toBeTruthy();
    expect(JSON.parse(completeEv.afterJson ?? '{}')).toMatchObject({ passwordRotated: true });
    expect(completeEv.afterJson).not.toContain('VeryStrongPassword');

    expect(byAction.has('onboarding.reset')).toBe(true);
  });

  it('blocks bu_admin cross-BU enrollment and audits portal self-enroll', async () => {
    const { built, repo, org, buB, teamA1, teamB1, buAdminA } = await startMinimalApp();
    const buCookie = await cookieFor(built, buAdminA);

    await repo.createUser({
      email: 'existing-beta@acme.example',
      displayName: 'Existing Beta',
      orgId: org.orgId,
      buId: buB.buId,
      teamId: teamB1.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'entra-existing-beta',
    });

    // Cross-BU explicit teamId -> 403
    const crossTeamRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { cookie: buCookie },
      payload: {
        email: 'outsider@acme.example',
        displayName: 'Outsider',
        teamId: teamB1.teamId,
      },
    });
    expect(crossTeamRes.statusCode).toBe(403);
    expect(crossTeamRes.json().code).toBe('FORBIDDEN_BU_SCOPE');
    expect(await repo.getUserByEmail('outsider@acme.example')).toBeNull();

    // Cross-BU defaultTeamId fallback -> 403
    await repo.upsertIdpConfig({ defaultTeamId: teamB1.teamId });
    const crossDefaultRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { cookie: buCookie },
      payload: {
        email: 'outsider-default@acme.example',
      },
    });
    expect(crossDefaultRes.statusCode).toBe(403);
    expect(crossDefaultRes.json().code).toBe('FORBIDDEN_BU_SCOPE');

    // Existing user in another BU -> 403
    const crossExistingRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { cookie: buCookie },
      payload: {
        email: 'existing-beta@acme.example',
      },
    });
    expect(crossExistingRes.statusCode).toBe(403);
    expect(crossExistingRes.json().code).toBe('FORBIDDEN_BU_SCOPE');

    // Own BU enrollment succeeds and writes audit row
    const ownRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/self-enroll',
      headers: { cookie: buCookie },
      payload: {
        email: 'insider@acme.example',
        displayName: 'Insider Dev',
        teamId: teamA1.teamId,
      },
    });
    expect(ownRes.statusCode).toBe(201);
    const createdId = ownRes.json().user.userId as string;

    const audits = await repo.listAdminAuditEvents({ action: 'user.self_enrolled' });
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0].actorEmail).toBe(buAdminA.email);
    expect(audits.events[0].targetId).toBe(createdId);
    expect(audits.events[0].buId).toBe(buAdminA.buId);
  });
});

describe('Item #24: GET /api/v1/overview scopes pendingTopups and count by caller role', () => {
  it('filters pending top-ups for team_manager and bu_admin while keeping org_admin unfiltered', async () => {
    const { built, repo, org, buA, buB, teamA1, teamA2, teamB1, orgAdmin, buAdminA, mgrA1 } =
      await startMinimalApp();

    const devA1 = await repo.createUser({
      email: 'dev-a1@acme.example',
      displayName: 'Dev A1',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA1.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'sub-dev-a1',
    });
    const devA2 = await repo.createUser({
      email: 'dev-a2@acme.example',
      displayName: 'Dev A2',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA2.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'sub-dev-a2',
    });
    const devB1 = await repo.createUser({
      email: 'dev-b1@acme.example',
      displayName: 'Dev B1',
      orgId: org.orgId,
      buId: buB.buId,
      teamId: teamB1.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'entra_id',
      idpSubject: 'sub-dev-b1',
    });

    await repo.createTopUpRequest({
      requestId: 'req-user-a1',
      requesterUserId: devA1.userId,
      scopeType: 'user',
      scopeId: devA1.userId,
      requestedUsd: 50,
      durationDays: 7,
      justification: 'A1 user need',
    });
    await repo.createTopUpRequest({
      requestId: 'req-team-a1',
      requesterUserId: mgrA1.userId,
      scopeType: 'team',
      scopeId: teamA1.teamId,
      requestedUsd: 200,
      durationDays: 14,
      justification: 'A1 team need',
    });
    await repo.createTopUpRequest({
      requestId: 'req-user-a2',
      requesterUserId: devA2.userId,
      scopeType: 'user',
      scopeId: devA2.userId,
      requestedUsd: 75,
      durationDays: 7,
      justification: 'A2 user need',
    });
    await repo.createTopUpRequest({
      requestId: 'req-team-a2',
      requesterUserId: devA2.userId,
      scopeType: 'team',
      scopeId: teamA2.teamId,
      requestedUsd: 150,
      durationDays: 14,
      justification: 'A2 team need',
    });
    await repo.createTopUpRequest({
      requestId: 'req-bu-a',
      requesterUserId: buAdminA.userId,
      scopeType: 'bu',
      scopeId: buA.buId,
      requestedUsd: 500,
      durationDays: 30,
      justification: 'BU A need',
    });
    await repo.createTopUpRequest({
      requestId: 'req-user-b1',
      requesterUserId: devB1.userId,
      scopeType: 'user',
      scopeId: devB1.userId,
      requestedUsd: 350,
      durationDays: 7,
      justification: 'Confidential Beta project',
    });
    await repo.createTopUpRequest({
      requestId: 'req-team-b1',
      requesterUserId: devB1.userId,
      scopeType: 'team',
      scopeId: teamB1.teamId,
      requestedUsd: 300,
      durationDays: 14,
      justification: 'B1 team need',
    });
    await repo.createTopUpRequest({
      requestId: 'req-bu-b',
      requesterUserId: devB1.userId,
      scopeType: 'bu',
      scopeId: buB.buId,
      requestedUsd: 900,
      durationDays: 30,
      justification: 'BU B need',
    });

    const mgrRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: await cookieFor(built, mgrA1) },
    });
    expect(mgrRes.statusCode).toBe(200);
    const mgrBody = mgrRes.json();
    expect(mgrBody.kpis.pendingTopupsCount).toBe(2);
    expect(mgrBody.pendingTopups.map((t: { requestId: string }) => t.requestId).sort()).toEqual([
      'req-team-a1',
      'req-user-a1',
    ]);

    const buRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/overview?scopeType=team&scopeId=${teamA1.teamId}`,
      headers: { cookie: await cookieFor(built, buAdminA) },
    });
    expect(buRes.statusCode).toBe(200);
    const buBody = buRes.json();
    expect(buBody.kpis.pendingTopupsCount).toBe(5);
    expect(buBody.pendingTopups.map((t: { requestId: string }) => t.requestId).sort()).toEqual([
      'req-bu-a',
      'req-team-a1',
      'req-team-a2',
      'req-user-a1',
      'req-user-a2',
    ]);

    const orgRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: await cookieFor(built, orgAdmin) },
    });
    expect(orgRes.statusCode).toBe(200);
    expect(orgRes.json().kpis.pendingTopupsCount).toBe(8);
  });
});

describe('Items #12 & #13: Directory sync health status and supportsAutoOffboarding flags', () => {
  it('does not mark idp_sync degraded for 0 groups in platform_managed mode and surfaces read failures', async () => {
    const { built, repo, orgAdmin } = await startMinimalApp();
    const adminCookie = await cookieFor(built, orgAdmin);
    const freshSync = new Date(Date.now() - 60_000).toISOString();

    await repo.upsertIdpConfig({
      activeProvider: 'entra_id',
      roleManagementMode: 'platform_managed',
      lastSyncMode: 'directory_api_live',
      lastSyncGroupsDiscovered: 0,
      lastSyncAt: freshSync,
      lastOffboardSkippedReason: null,
      lastSyncFailedAt: null,
      lastSyncError: null,
    });

    const healthyRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary',
      headers: { cookie: adminCookie },
    });
    expect(healthyRes.statusCode).toBe(200);
    const idpHealthy = healthyRes
      .json()
      .components.find((c: { id: string }) => c.id === 'idp_sync');
    expect(idpHealthy?.status).toBe('healthy');

    // Older failure before latest successful sync does not mark degraded
    const olderFailure = new Date(Date.now() - 600_000).toISOString();
    await repo.upsertIdpConfig({
      lastSyncFailedAt: olderFailure,
      lastSyncError: 'Old transient timeout',
    });
    const recoveredRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary',
      headers: { cookie: adminCookie },
    });
    const idpRecovered = recoveredRes
      .json()
      .components.find((c: { id: string }) => c.id === 'idp_sync');
    expect(idpRecovered?.status).toBe('healthy');

    // Group-mapped mode with 0 groups IS degraded
    await repo.upsertIdpConfig({ roleManagementMode: 'idp_group_mapped' });
    const groupMappedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary',
      headers: { cookie: adminCookie },
    });
    const idpGroupMapped = groupMappedRes
      .json()
      .components.find((c: { id: string }) => c.id === 'idp_sync');
    expect(idpGroupMapped?.status).toBe('degraded');
    expect(idpGroupMapped?.detail).toContain('Directory sync discovered 0 groups');

    // Newer failure marks degraded with "Directory could not be read since ..."
    const failedAt = '2026-12-30T04:00:00.000Z';
    await repo.upsertIdpConfig({
      roleManagementMode: 'platform_managed',
      lastSyncAt: '2026-12-30T03:00:00.000Z',
      lastSyncFailedAt: failedAt,
      lastSyncError: 'HTTP 401 client secret expired',
    });
    const failedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary',
      headers: { cookie: adminCookie },
    });
    const idpFailed = failedRes
      .json()
      .components.find((c: { id: string }) => c.id === 'idp_sync');
    expect(idpFailed?.status).toBe('degraded');
    expect(idpFailed?.detail).toContain('Directory could not be read since ');
    expect(idpFailed?.detail).toContain('HTTP 401 client secret expired');
  });

  it('exposes lastSyncFailedAt, lastSyncError, and truthful supportsAutoOffboarding on identity and roles endpoints', async () => {
    setTempEnv('OKTA_API_TOKEN', undefined);
    const { built, repo, orgAdmin } = await startMinimalApp();
    const adminCookie = await cookieFor(built, orgAdmin);

    const samlNoScim = await repo.createIdpSource({
      sourceId: 'src-saml-no-scim',
      name: 'SAML No SCIM',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: true,
      priority: 10,
      autoOffboardEnabled: true,
      scimEnabled: false,
      samlEntityId: 'https://idp.acme.example/entity',
      samlSsoUrl: 'https://idp.acme.example/sso',
      samlCertificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    });
    const samlWithScim = await repo.createIdpSource({
      sourceId: 'src-saml-scim',
      name: 'SAML With SCIM',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: false,
      priority: 20,
      autoOffboardEnabled: false,
      scimEnabled: true,
    });
    await repo.setIdpSourceScimTokenHash(samlWithScim.sourceId, sha256Hex('scim_saml_token_1234'));
    await repo.createIdpSource({
      sourceId: 'src-okta-no-token',
      name: 'Okta No Token',
      provider: 'generic_oidc',
      enabled: true,
      isPrimary: false,
      priority: 30,
      autoOffboardEnabled: true,
      oidcIssuerUrl: 'https://acme.okta.com/oauth2/default',
      oidcClientId: 'okta-client-1',
    });
    const failedAt = '2026-12-30T04:10:00.000Z';
    await repo.updateIdpSource(samlNoScim.sourceId, {
      lastSyncFailedAt: failedAt,
      lastSyncError: 'Read error sample',
    });

    const statusRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/identity/status',
      headers: { cookie: adminCookie },
    });
    expect(statusRes.statusCode).toBe(200);
    const status = statusRes.json();
    expect(status.supportsAutoOffboarding).toBe(false);
    expect(status.directorySync.supportsAutoOffboarding).toBe(false);
    expect(status.directorySync.lastSyncFailedAt).toBe(failedAt);
    expect(status.directorySync.lastSyncError).toBe('Read error sample');
    const byId = new Map<string, Record<string, unknown>>(
      status.sources.map((s: Record<string, unknown>) => [String(s.sourceId), s]),
    );
    expect(byId.get('src-saml-no-scim')?.supportsAutoOffboarding).toBe(false);
    expect(byId.get('src-saml-scim')?.supportsAutoOffboarding).toBe(true);
    expect(byId.get('src-okta-no-token')?.supportsAutoOffboarding).toBe(false);

    const cfgRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/identity/config',
      headers: { cookie: adminCookie },
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json()).toMatchObject({
      supportsAutoOffboarding: false,
      lastSyncFailedAt: failedAt,
      lastSyncError: 'Read error sample',
    });

    const sourcesRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/identity/sources',
      headers: { cookie: adminCookie },
    });
    expect(sourcesRes.statusCode).toBe(200);
    const listedById = new Map<string, Record<string, unknown>>(
      sourcesRes.json().sources.map((s: Record<string, unknown>) => [String(s.sourceId), s]),
    );
    expect(listedById.get('src-saml-no-scim')?.supportsAutoOffboarding).toBe(false);
    expect(listedById.get('src-saml-scim')?.supportsAutoOffboarding).toBe(true);

    const matrixRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/roles/matrix',
      headers: { cookie: adminCookie },
    });
    expect(matrixRes.statusCode).toBe(200);
    expect(matrixRes.json().supportsAutoOffboarding).toBe(false);

    // Enable SCIM token on primary SAML source -> overall supportsAutoOffboarding flips to true
    await repo.updateIdpSource(samlNoScim.sourceId, { scimEnabled: true });
    await repo.setIdpSourceScimTokenHash(samlNoScim.sourceId, sha256Hex('scim_primary_saml_5678'));
    const matrixAfter = await built.app.inject({
      method: 'GET',
      url: '/api/v1/roles/matrix',
      headers: { cookie: adminCookie },
    });
    expect(matrixAfter.json().supportsAutoOffboarding).toBe(true);
  });
});

describe('Item #7: Forward Model Armor template updateTime to BudgetEngine', () => {
  it('publishes updateTime from health probe and active template inspect, ignores non-active candidate inspect, and clears on template change', async () => {
    const activeTpl = 'projects/demo-proj/locations/asia-southeast1/templates/active-tpl';
    setTempEnv('MODEL_ARMOR_TEMPLATE_ID', activeTpl);
    setTempEnv('MODEL_ARMOR_LOCATION', 'asia-southeast1');
    setTempEnv('MODEL_ARMOR_HEALTH_ACCESS_TOKEN', 'test-ma-token');
    setTempEnv('MODEL_ARMOR_ENABLED', 'true');

    const { built, repo, orgAdmin } = await startMinimalApp();
    const adminCookie = await cookieFor(built, orgAdmin);
    await repo.upsertOpsSettings({
      modelArmorMode: 'enforce_mask',
      modelArmorTemplateId: activeTpl,
    });

    const spy = vi.spyOn(built.services.budgetEngine, 'setModelArmorTemplateUpdatedAt');

    let returnedUpdateTime = '2026-12-30T03:00:00Z';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/templates/active-tpl')) {
        return new Response(
          JSON.stringify({
            name: activeTpl,
            updateTime: returnedUpdateTime,
            filterConfig: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/templates/candidate-tpl')) {
        return new Response(
          JSON.stringify({
            name: 'projects/demo-proj/locations/asia-southeast1/templates/candidate-tpl',
            updateTime: '2026-12-30T09:30:00Z',
            filterConfig: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    // 1. health-summary probe forwards updateTime
    const healthRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary?force=true',
      headers: { cookie: adminCookie },
    });
    expect(healthRes.statusCode).toBe(200);
    expect(spy).toHaveBeenCalledWith('2026-12-30T03:00:00Z');

    // 2. Active template inspect forwards updated updateTime
    spy.mockClear();
    returnedUpdateTime = '2026-12-30T04:15:00Z';
    const inspectRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/model-armor/template?force=true',
      headers: { cookie: adminCookie },
    });
    expect(inspectRes.statusCode).toBe(200);
    expect(spy).toHaveBeenCalledWith('2026-12-30T04:15:00Z');

    // 3. Inspecting a different candidate template does NOT overwrite active template updateTime
    spy.mockClear();
    const candidateRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/model-armor/template?templateId=projects/demo-proj/locations/asia-southeast1/templates/candidate-tpl&force=true',
      headers: { cookie: adminCookie },
    });
    expect(candidateRes.statusCode).toBe(200);
    expect(spy).not.toHaveBeenCalled();

    // 4. Switching configured template clears stale updateTime (null)
    spy.mockClear();
    const switchRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        modelArmorTemplateId:
          'projects/demo-proj/locations/asia-southeast1/templates/candidate-tpl',
      },
    });
    expect(switchRes.statusCode).toBe(200);
    expect(spy).toHaveBeenCalledWith(null);
  });
});
