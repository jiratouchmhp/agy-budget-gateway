import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { IdpConfig, User } from '@agy/shared';
import { loadConfig } from '../config.js';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from '../db/repository.js';
import {
  isAuthenticatedBrokerRelay,
  resolveAllowlistedServiceAccountUser,
  resolveVerifiedOidcBearerUser,
} from '../routes/context.js';
import { buildApp, type BuiltApp } from '../server.js';
import * as idpDirectorySyncMod from '../services/idpDirectorySync.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import type { FetchImpl } from '../services/litellmClient.js';
import {
  clearSecretManagerCache,
  MAX_SECRET_CACHE_ENTRIES,
  resolveSecretRef,
} from '../services/secretManager.js';
import { createSessionToken, SESSION_COOKIE_NAME } from '../services/sessionAuth.js';

const TEST_SESSION_SECRET = 'wave0-identity-security-session-secret-0123456789';
const POSTGRES_URL = process.env.TEST_POSTGRES_URL?.trim() ?? '';

const tempDirs: string[] = [];

function makeTempDb(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-w0-${prefix}-`));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

async function buildCookieForUser(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret, {
    authMethod: 'password',
  });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function makeRsaSigner(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = kid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [publicJwk] });
  const sign = async (claims: Record<string, unknown>, issuer: string, audience: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  return { jwks, sign };
}

function withTempEnv(
  entries: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(entries)) {
    previous.set(key, process.env[key]);
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  return fn().finally(() => {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  });
}

async function createOrgAndUsers(repo: ControlPlaneRepository) {
  const org = await repo.createOrganization({ name: 'Acme Security Org' });
  const buA = await repo.createBusinessUnit({ orgId: org.orgId, name: 'BU Alpha' });
  const buB = await repo.createBusinessUnit({ orgId: org.orgId, name: 'BU Beta' });
  const teamA = await repo.createTeam({
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Team Alpha',
    managerEmail: 'mgr-a@acme.example',
  });
  const teamB = await repo.createTeam({
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Team Beta',
    managerEmail: 'mgr-b@acme.example',
  });
  const userA = await repo.createUser({
    email: 'alice@acme.example',
    displayName: 'Alice Alpha',
    orgId: org.orgId,
    buId: buA.buId,
    teamId: teamA.teamId,
    role: 'developer',
    status: 'active',
    idpProvider: 'generic_oidc',
    idpSubject: 'sub-alice-initial',
  });
  const userB = await repo.createUser({
    email: 'bob@acme.example',
    displayName: 'Bob Beta',
    orgId: org.orgId,
    buId: buB.buId,
    teamId: teamB.teamId,
    role: 'developer',
    status: 'active',
    idpProvider: 'generic_oidc',
    idpSubject: 'sub-bob-initial',
  });
  return { org, buA, buB, teamA, teamB, userA, userB };
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('API-03: Restrict allowlisted GCP service accounts to verified gcp_cloud_identity', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('rejects spoofed entra_id/generic_oidc tokens and unverified or non-email claims while allowing verified gcp_cloud_identity SA and IAP', async () => {
    const adminSa = 'sync-sa@my-proj.iam.gserviceaccount.com';
    const digestSa = 'digest-sa@my-proj.iam.gserviceaccount.com';
    const googleIssuer = 'https://accounts.google.com';
    const entraIssuer = 'https://login.microsoftonline.com/tenant-1111/v2.0';
    const oktaIssuer = 'https://idp.partner.example/oauth2/default';
    const clientId = 'w0-control-plane-client';

    built = await buildApp({
      sqlitePath: makeTempDb('api03'),
      seedMode: 'bootstrap',
      authMode: 'gcp_identity',
      idpProvider: 'gcp_cloud_identity',
      oidcEnforce: true,
      trustIapHeaders: true,
      oidcClientId: clientId,
      oidcGcpDomain: 'corp.example',
      bootstrapAdminEmail: 'admin@corp.example',
      oidcAllowedServiceAccounts: [adminSa],
      oidcServiceAccountRoles: {
        [adminSa]: 'org_admin',
        [digestSa]: 'finops_digest',
      },
      sessionSecret: TEST_SESSION_SECRET,
      logLevel: 'silent',
    });

    const googleSigner = await makeRsaSigner('google-k1');
    const entraSigner = await makeRsaSigner('entra-k1');
    const oktaSigner = await makeRsaSigner('okta-k1');

    const jwksCache = (
      built.services.idpAdapter as unknown as {
        jwksCache: Map<string, ReturnType<typeof createLocalJWKSet>>;
      }
    ).jwksCache;
    jwksCache.set(googleIssuer, googleSigner.jwks);
    jwksCache.set(entraIssuer, entraSigner.jwks);
    jwksCache.set(oktaIssuer, oktaSigner.jwks);

    await built.services.repo.upsertIdpConfig({
      activeProvider: 'gcp_cloud_identity',
      gcpClientId: clientId,
      gcpDomain: 'corp.example',
      accountLinkingPolicy: 'verified_email',
    });

    const sources = await built.services.repo.listIdpSources();
    const gcpSource = sources.find((s) => s.provider === 'gcp_cloud_identity');
    if (gcpSource) {
      await built.services.repo.updateIdpSource(gcpSource.sourceId, {
        enabled: true,
        isPrimary: true,
        gcpClientId: clientId,
        gcpDomain: 'corp.example',
        allowedDomains: ['corp.example'],
      });
    } else {
      await built.services.repo.createIdpSource({
        sourceId: 'src-gcp-w0',
        name: 'Google Cloud Identity',
        provider: 'gcp_cloud_identity',
        enabled: true,
        isPrimary: true,
        priority: 10,
        gcpClientId: clientId,
        gcpDomain: 'corp.example',
        allowedDomains: ['corp.example'],
      });
    }

    const entraRestricted = await built.services.repo.createIdpSource({
      sourceId: 'src-entra-w0',
      name: 'Entra ID',
      provider: 'entra_id',
      enabled: true,
      isPrimary: false,
      priority: 20,
      entraTenantId: 'tenant-1111',
      entraClientId: clientId,
      entraIssuerUrl: entraIssuer,
      allowedDomains: ['corp.example'],
    });

    const oktaRestricted = await built.services.repo.createIdpSource({
      sourceId: 'src-okta-w0',
      name: 'Generic OIDC',
      provider: 'generic_oidc',
      enabled: true,
      isPrimary: false,
      priority: 30,
      oidcIssuerUrl: oktaIssuer,
      oidcClientId: clientId,
      allowedDomains: ['corp.example'],
    });

    const idpConfig = await built.services.repo.getIdpConfig();
    const allSources = await built.services.repo.listIdpSources();

    // 1. Direct helper blocks non-GCP providers and unverified flags
    expect(
      resolveAllowlistedServiceAccountUser(built.services, {
        email: adminSa,
        subject: '123',
        provider: 'entra_id',
        emailVerified: true,
      }),
    ).toBeNull();
    expect(
      resolveAllowlistedServiceAccountUser(built.services, {
        email: adminSa,
        subject: '123',
        provider: 'generic_oidc',
        emailVerified: true,
      }),
    ).toBeNull();
    expect(
      resolveAllowlistedServiceAccountUser(built.services, {
        email: adminSa,
        subject: '123',
        provider: 'gcp_cloud_identity',
        emailVerified: false,
      }),
    ).toBeNull();
    expect(
      resolveAllowlistedServiceAccountUser(built.services, {
        email: adminSa,
        subject: '123',
        provider: 'gcp_cloud_identity',
        verifiedByJwks: false,
      }),
    ).toBeNull();

    // 2. Spoofed entra_id and generic_oidc tokens do NOT bypass allowedDomains
    for (const claimKey of ['email', 'preferred_username', 'upn'] as const) {
      const entraJwt = await entraSigner.sign(
        { oid: 'entra-spoof', [claimKey]: adminSa, email_verified: true },
        entraIssuer,
        clientId,
      );
      await expect(
        built.services.idpAdapter.verifyOidcToken(entraJwt, idpConfig, undefined, allSources),
      ).rejects.toThrow(/not allowed/i);

      const oktaJwt = await oktaSigner.sign(
        { sub: 'okta-spoof', [claimKey]: adminSa, email_verified: true },
        oktaIssuer,
        clientId,
      );
      await expect(
        built.services.idpAdapter.verifyOidcToken(oktaJwt, idpConfig, undefined, allSources),
      ).rejects.toThrow(/not allowed/i);
    }

    // 3. Even when allowedDomains is empty, entra_id/generic_oidc never get sa:* / org_admin or relay
    await built.services.repo.updateIdpSource(entraRestricted.sourceId, { allowedDomains: [] });
    await built.services.repo.updateIdpSource(oktaRestricted.sourceId, { allowedDomains: [] });

    for (const [signer, issuer] of [
      [entraSigner, entraIssuer],
      [oktaSigner, oktaIssuer],
    ] as const) {
      for (const claimKey of ['email', 'preferred_username', 'upn'] as const) {
        const spoofJwt = await signer.sign(
          { sub: `spoof-${claimKey}`, [claimKey]: adminSa, email_verified: true },
          issuer,
          clientId,
        );
        const resolved = await resolveVerifiedOidcBearerUser(spoofJwt, built.services);
        expect(resolved.user).toBeUndefined();
        expect(resolved.statusCode).toBe(401);

        const fakeReq = {
          headers: {
            'x-agy-broker-relay': 'true',
            authorization: `Bearer ${spoofJwt}`,
          },
        } as unknown as FastifyRequest;
        expect(await isAuthenticatedBrokerRelay(fakeReq, built.services)).toBe(false);
      }
    }

    // 4. gcp_cloud_identity with email_verified: false or omitted fails
    const unverifiedGcpJwt = await googleSigner.sign(
      { sub: '1001', email: adminSa, email_verified: false },
      googleIssuer,
      clientId,
    );
    const unverifiedRes = await resolveVerifiedOidcBearerUser(unverifiedGcpJwt, built.services);
    expect(unverifiedRes.user).toBeUndefined();
    expect(unverifiedRes.statusCode).toBe(401);

    // 5. gcp_cloud_identity with SA email only in preferred_username or upn does NOT grant sa:* / org_admin
    for (const claimKey of ['preferred_username', 'upn'] as const) {
      const nonEmailGcpJwt = await googleSigner.sign(
        { sub: `1002-${claimKey}`, [claimKey]: adminSa, email_verified: true },
        googleIssuer,
        clientId,
      );
      const res = await resolveVerifiedOidcBearerUser(nonEmailGcpJwt, built.services);
      expect(res.user).toBeUndefined();
      expect(res.statusCode).toBe(401);
    }

    // 6. Verified gcp_cloud_identity SA with email_verified: true DOES resolve to sa:* / org_admin & relay
    const validSaJwt = await googleSigner.sign(
      { sub: '1003', email: adminSa, email_verified: true },
      googleIssuer,
      clientId,
    );
    const validSaRes = await resolveVerifiedOidcBearerUser(validSaJwt, built.services);
    expect(validSaRes.user).toMatchObject({
      userId: 'sa:1003',
      email: adminSa,
      idpProvider: 'gcp_cloud_identity',
      role: 'org_admin',
      status: 'active',
    });
    const relayOkReq = {
      headers: {
        'x-agy-broker-relay': 'true',
        authorization: `Bearer ${validSaJwt}`,
      },
    } as unknown as FastifyRequest;
    expect(await isAuthenticatedBrokerRelay(relayOkReq, built.services)).toBe(true);

    // 7. Non-admin SA (finops_digest) cannot authenticate as broker relay
    const digestSaJwt = await googleSigner.sign(
      { sub: '1004', email: digestSa, email_verified: true },
      googleIssuer,
      clientId,
    );
    const digestRes = await resolveVerifiedOidcBearerUser(digestSaJwt, built.services);
    expect(digestRes.user?.role).toBe('finops_digest');
    const relayDeniedReq = {
      headers: {
        'x-agy-broker-relay': 'true',
        authorization: `Bearer ${digestSaJwt}`,
      },
    } as unknown as FastifyRequest;
    expect(await isAuthenticatedBrokerRelay(relayDeniedReq, built.services)).toBe(false);

    // 8. IAP-authenticated allowlisted SA still resolves cleanly
    const whoamiRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: {
        'x-goog-authenticated-user-email': `accounts.google.com:${adminSa}`,
        'x-goog-authenticated-user-id': 'accounts.google.com:1005',
      },
    });
    expect(whoamiRes.statusCode).toBe(200);
    expect(whoamiRes.json()).toMatchObject({
      authenticated: true,
      authSource: 'iap',
      email: adminSa,
      user: { userId: 'sa:1005', role: 'org_admin', status: 'active' },
    });
  });
});

describe('API-04: Block mass assignment of identity-binding fields on PATCH /hierarchy/users/:id', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('rejects bu_admin updates to identity-binding fields and blocks org_admin switching to standalone_local when local auth is disabled', async () => {
    built = await buildApp({
      sqlitePath: makeTempDb('api04'),
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      idpProvider: 'standalone_local',
      bootstrapAdminEmail: 'org-admin@acme.example',
      bootstrapAdminPassword: 'BootstrapPassword2026!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
      logLevel: 'silent',
    });

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const buA = await repo.createBusinessUnit({ orgId: org.orgId, name: 'BU Alpha' });
    const teamA = await repo.createTeam({
      orgId: org.orgId,
      buId: buA.buId,
      name: 'Team Alpha',
      managerEmail: 'mgr@acme.example',
    });
    const orgAdmin = (await repo.getUserByEmail('org-admin@acme.example'))!;
    const buAdmin = await repo.createUser({
      email: 'bu-admin@acme.example',
      displayName: 'BU Admin',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'bu_admin',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:bu-admin',
    });
    const targetDev = await repo.createUser({
      email: 'target-dev@acme.example',
      displayName: 'Target Dev',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
      statusSource: 'idp',
      idpProvider: 'gcp_cloud_identity',
      idpSubject: 'google:target-dev',
      authoritativeSourceId: 'src-orig',
    });

    const buCookie = await buildCookieForUser(built, buAdmin);
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { idpProvider: 'entra_id' },
      { idpSubject: 'hijacked-sub' },
      { citizenIdHash: 'a'.repeat(64) },
      { authoritativeSourceId: 'src-evil' },
      { statusSource: 'admin' },
      { displayName: 'Renamed', idpSubject: 'hijacked-with-name' },
    ];

    for (const payload of forbiddenPayloads) {
      const res = await built.app.inject({
        method: 'PATCH',
        url: `/api/v1/hierarchy/users/${targetDev.userId}`,
        headers: { cookie: buCookie, 'x-agy-csrf': '1' },
        payload,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('FORBIDDEN_IDENTITY_FIELD_UPDATE');
    }

    const afterForbidden = (await repo.getUser(targetDev.userId))!;
    expect(afterForbidden.displayName).toBe('Target Dev');
    expect(afterForbidden.idpProvider).toBe('gcp_cloud_identity');
    expect(afterForbidden.idpSubject).toBe('google:target-dev');
    expect(afterForbidden.authoritativeSourceId).toBe('src-orig');
    expect(afterForbidden.statusSource).toBe('idp');

    // bu_admin can still suspend user and server computes statusSource='admin'
    const suspendRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/users/${targetDev.userId}`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { status: 'suspended' },
    });
    expect(suspendRes.statusCode).toBe(200);
    expect((await repo.getUser(targetDev.userId))?.statusSource).toBe('admin');

    // Configure external IdP and disable local auth; org_admin cannot switch user to standalone_local
    await repo.upsertIdpConfig({
      activeProvider: 'gcp_cloud_identity',
      gcpClientId: 'gcp-client-1',
      gcpDomain: 'acme.example',
      bootstrapAdminRetired: true,
    });
    built.services.config.authMode = 'gcp_identity';

    const flipLocalRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/users/${targetDev.userId}`,
      headers: { cookie: adminCookie, 'x-agy-csrf': '1' },
      payload: { idpProvider: 'standalone_local' },
    });
    expect(flipLocalRes.statusCode).toBe(400);
    expect(flipLocalRes.json().code).toBe('LOCAL_AUTH_DISABLED');
    expect((await repo.getUser(targetDev.userId))?.idpProvider).toBe('gcp_cloud_identity');

    // org_admin CAN update idpSubject to another value and it is audit-logged
    const adminUpdateRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/users/${targetDev.userId}`,
      headers: { cookie: adminCookie, 'x-agy-csrf': '1' },
      payload: { idpSubject: 'google:target-dev-v2' },
    });
    expect(adminUpdateRes.statusCode).toBe(200);
    expect((await repo.getUser(targetDev.userId))?.idpSubject).toBe('google:target-dev-v2');
  });
});

describe('API-05: Access review downgrade privilege escalation and stale-snapshot checks', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('blocks role escalation, self-decisions, stale BU/role snapshots, and deleted targets in decide and bulk-decide', async () => {
    built = await buildApp({
      sqlitePath: makeTempDb('api05'),
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      idpProvider: 'standalone_local',
      bootstrapAdminEmail: 'org-admin@acme.example',
      bootstrapAdminPassword: 'BootstrapPassword2026!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
      logLevel: 'silent',
    });

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const buA = await repo.createBusinessUnit({ orgId: org.orgId, name: 'BU Alpha' });
    const buB = await repo.createBusinessUnit({ orgId: org.orgId, name: 'BU Beta' });
    const teamA = await repo.createTeam({
      orgId: org.orgId,
      buId: buA.buId,
      name: 'Team Alpha',
      managerEmail: 'mgr-a@acme.example',
    });
    const teamB = await repo.createTeam({
      orgId: org.orgId,
      buId: buB.buId,
      name: 'Team Beta',
      managerEmail: 'mgr-b@acme.example',
    });

    const orgAdmin = (await repo.getUserByEmail('org-admin@acme.example'))!;
    const buAdminA = await repo.createUser({
      email: 'bu-admin-a@acme.example',
      displayName: 'BU Admin A',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'bu_admin',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:bu-admin-a',
    });
    const devA = await repo.createUser({
      email: 'dev-a@acme.example',
      displayName: 'Dev A',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:dev-a',
    });
    const mgrA = await repo.createUser({
      email: 'mgr-a@acme.example',
      displayName: 'Mgr A',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'team_manager',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:mgr-a',
    });
    const movedUser = await repo.createUser({
      email: 'moved@acme.example',
      displayName: 'Moved User',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:moved',
    });
    const promotedUser = await repo.createUser({
      email: 'promoted@acme.example',
      displayName: 'Promoted User',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:promoted',
    });
    const deletedUser = await repo.createUser({
      email: 'deleted@acme.example',
      displayName: 'Deleted User',
      orgId: org.orgId,
      buId: buA.buId,
      teamId: teamA.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:deleted',
    });

    const orgCookie = await buildCookieForUser(built, orgAdmin);
    const buCookie = await buildCookieForUser(built, buAdminA);

    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/access-reviews',
      headers: { cookie: orgCookie, 'x-agy-csrf': '1' },
      payload: {
        name: 'Q1 Security Access Review',
        quarterLabel: '2027-Q1',
        scopeType: 'bu',
        scopeId: buA.buId,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const campaign = createRes.json() as {
      reviewId: string;
      items: Array<{ itemId: string; userId: string }>;
    };
    const itemFor = (userId: string) => campaign.items.find((i) => i.userId === userId)!;

    // Mutate live users after snapshot creation
    await repo.updateUser(movedUser.userId, { buId: buB.buId, teamId: teamB.teamId });
    await repo.updateUser(promotedUser.userId, { role: 'org_admin' });
    await repo.deleteUser(deletedUser.userId);

    // 1. bu_admin cannot downgrade to security_auditor / finops_viewer (403) or elevate developer to bu_admin (400)
    for (const badRole of ['security_auditor', 'finops_viewer'] as const) {
      const singleRes = await built.app.inject({
        method: 'POST',
        url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(mgrA.userId).itemId}/decide`,
        headers: { cookie: buCookie, 'x-agy-csrf': '1' },
        payload: { decision: 'downgrade', newRole: badRole },
      });
      expect(singleRes.statusCode).toBe(403);
      expect(singleRes.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');

      const bulkRes = await built.app.inject({
        method: 'POST',
        url: `/api/v1/access-reviews/${campaign.reviewId}/items/bulk-decide`,
        headers: { cookie: buCookie, 'x-agy-csrf': '1' },
        payload: {
          itemIds: [itemFor(mgrA.userId).itemId],
          decision: 'downgrade',
          newRole: badRole,
        },
      });
      expect(bulkRes.statusCode).toBe(403);
      expect(bulkRes.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
    }

    const escalateSingle = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(devA.userId).itemId}/decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { decision: 'downgrade', newRole: 'bu_admin' },
    });
    expect(escalateSingle.statusCode).toBe(400);
    expect(escalateSingle.json().code).toBe('INVALID_ROLE_DOWNGRADE');

    const escalateBulk = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/bulk-decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: {
        itemIds: [itemFor(devA.userId).itemId],
        decision: 'downgrade',
        newRole: 'bu_admin',
      },
    });
    expect(escalateBulk.statusCode).toBe(400);
    expect(escalateBulk.json().code).toBe('INVALID_ROLE_DOWNGRADE');

    // Equal-rank downgrade rejected (developer -> developer)
    const sameRankRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(devA.userId).itemId}/decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { decision: 'downgrade', newRole: 'developer' },
    });
    expect(sameRankRes.statusCode).toBe(400);
    expect(sameRankRes.json().code).toBe('INVALID_ROLE_DOWNGRADE');

    // 2. Self-decisions blocked for certify, downgrade, and revoke
    for (const decision of ['certify', 'downgrade', 'revoke'] as const) {
      const selfSingle = await built.app.inject({
        method: 'POST',
        url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(buAdminA.userId).itemId}/decide`,
        headers: { cookie: buCookie, 'x-agy-csrf': '1' },
        payload: decision === 'downgrade' ? { decision, newRole: 'developer' } : { decision },
      });
      expect(selfSingle.statusCode).toBe(403);
      expect(selfSingle.json().code).toBe('FORBIDDEN_SELF_DECISION');

      const selfBulk = await built.app.inject({
        method: 'POST',
        url: `/api/v1/access-reviews/${campaign.reviewId}/items/bulk-decide`,
        headers: { cookie: buCookie, 'x-agy-csrf': '1' },
        payload: {
          itemIds: [itemFor(buAdminA.userId).itemId],
          decision,
          ...(decision === 'downgrade' ? { newRole: 'developer' } : {}),
        },
      });
      expect(selfBulk.statusCode).toBe(403);
      expect(selfBulk.json().code).toBe('FORBIDDEN_SELF_DECISION');
    }

    // 3. Stale snapshot after moving to another BU -> 403 FORBIDDEN_BU_SCOPE
    const movedSingle = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(movedUser.userId).itemId}/decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { decision: 'certify' },
    });
    expect(movedSingle.statusCode).toBe(403);
    expect(movedSingle.json().code).toBe('FORBIDDEN_BU_SCOPE');

    const movedBulk = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/bulk-decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { itemIds: [itemFor(movedUser.userId).itemId], decision: 'certify' },
    });
    expect(movedBulk.statusCode).toBe(403);
    expect(movedBulk.json().code).toBe('FORBIDDEN_BU_SCOPE');

    // 4. Stale snapshot after promotion to org_admin -> 403 FORBIDDEN_ROLE_ESCALATION (even certify)
    for (const decision of ['certify', 'revoke'] as const) {
      const promotedSingle = await built.app.inject({
        method: 'POST',
        url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(promotedUser.userId).itemId}/decide`,
        headers: { cookie: buCookie, 'x-agy-csrf': '1' },
        payload: { decision },
      });
      expect(promotedSingle.statusCode).toBe(403);
      expect(promotedSingle.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
    }
    const promotedBulk = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/bulk-decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { itemIds: [itemFor(promotedUser.userId).itemId], decision: 'certify' },
    });
    expect(promotedBulk.statusCode).toBe(403);
    expect(promotedBulk.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');

    // 5. Deleted target user -> 404 on single decide, skipped with user_not_found on bulk-decide
    const deletedSingle = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(deletedUser.userId).itemId}/decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { decision: 'certify' },
    });
    expect(deletedSingle.statusCode).toBe(404);
    expect(deletedSingle.json().code).toBe('NOT_FOUND');

    const deletedBulk = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/bulk-decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { itemIds: [itemFor(deletedUser.userId).itemId], decision: 'certify' },
    });
    expect(deletedBulk.statusCode).toBe(200);
    expect(deletedBulk.json().skipped).toEqual([
      { itemId: itemFor(deletedUser.userId).itemId, reason: 'user_not_found' },
    ]);

    // 6. Legitimate strictly-lower downgrade (team_manager -> developer) still succeeds
    const validDowngrade = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${itemFor(mgrA.userId).itemId}/decide`,
      headers: { cookie: buCookie, 'x-agy-csrf': '1' },
      payload: { decision: 'downgrade', newRole: 'developer' },
    });
    expect(validDowngrade.statusCode).toBe(200);
    expect((await repo.getUser(mgrA.userId))?.role).toBe('developer');
  });
});

async function openSqliteRepo() {
  const repo = new SqliteControlPlaneRepository(makeTempDb('api06-sqlite'));
  await repo.init();
  return { repo: repo as ControlPlaneRepository, close: () => repo.close() };
}

async function openPostgresRepo() {
  const schema = `w0_id_${crypto.randomBytes(4).toString('hex')}`;
  const client = new pg.Client({ connectionString: POSTGRES_URL });
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(POSTGRES_URL);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  const repo = new PgControlPlaneRepository(url.toString());
  await repo.init();
  return {
    repo: repo as ControlPlaneRepository,
    close: async () => {
      await repo.close();
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    },
  };
}

describe.each([
  { name: 'sqlite', open: openSqliteRepo, skip: false },
  { name: 'postgres', open: openPostgresRepo, skip: !POSTGRES_URL },
])('API-06: upsertUserIdentity conflict guard ($name)', ({ open, skip }) => {
  if (skip) {
    it.skip('needs TEST_POSTGRES_URL', () => {});
    return;
  }

  it('rejects reassigning user_id or source_id unless allowRelink is true', async () => {
    const store = await open();
    try {
      const { userA, userB } = await createOrgAndUsers(store.repo);

      const initial = await store.repo.upsertUserIdentity({
        userId: userA.userId,
        sourceId: 'src-a',
        idpProvider: 'generic_oidc',
        idpSubject: 'ext-shared-01',
        externalEmail: userA.email,
      });
      expect(initial.userId).toBe(userA.userId);
      expect(initial.sourceId).toBe('src-a');

      // Same user + same source updates cleanly
      const refreshed = await store.repo.upsertUserIdentity({
        userId: userA.userId,
        sourceId: 'src-a',
        idpProvider: 'generic_oidc',
        idpSubject: 'ext-shared-01',
        externalEmail: 'alice-new@acme.example',
      });
      expect(refreshed.externalEmail).toBe('alice-new@acme.example');

      // Different user without allowRelink -> IDENTITY_LINK_CONFLICT
      await expect(
        store.repo.upsertUserIdentity({
          userId: userB.userId,
          sourceId: 'src-a',
          idpProvider: 'generic_oidc',
          idpSubject: 'ext-shared-01',
          externalEmail: userB.email,
        }),
      ).rejects.toMatchObject({ code: 'IDENTITY_LINK_CONFLICT' });

      // Different source without allowRelink -> IDENTITY_LINK_CONFLICT
      await expect(
        store.repo.upsertUserIdentity({
          userId: userA.userId,
          sourceId: 'src-b',
          idpProvider: 'generic_oidc',
          idpSubject: 'ext-shared-01',
          externalEmail: userA.email,
        }),
      ).rejects.toMatchObject({ code: 'IDENTITY_LINK_CONFLICT' });

      const unchanged = await store.repo.getUserIdentityByProviderSubject(
        'generic_oidc',
        'ext-shared-01',
      );
      expect(unchanged?.userId).toBe(userA.userId);
      expect(unchanged?.sourceId).toBe('src-a');

      // Explicit allowRelink: true reassigns cleanly
      const relinked = await store.repo.upsertUserIdentity({
        userId: userB.userId,
        sourceId: 'src-b',
        idpProvider: 'generic_oidc',
        idpSubject: 'ext-shared-01',
        externalEmail: userB.email,
        allowRelink: true,
      });
      expect(relinked.userId).toBe(userB.userId);
      expect(relinked.sourceId).toBe('src-b');

      // Legacy null source_id can be backfilled for the same user without allowRelink
      await store.repo.upsertUserIdentity({
        userId: userA.userId,
        sourceId: null,
        idpProvider: 'generic_oidc',
        idpSubject: 'ext-legacy-null',
        externalEmail: userA.email,
      });
      const backfilled = await store.repo.upsertUserIdentity({
        userId: userA.userId,
        sourceId: 'src-a',
        idpProvider: 'generic_oidc',
        idpSubject: 'ext-legacy-null',
        externalEmail: userA.email,
      });
      expect(backfilled.sourceId).toBe('src-a');
    } finally {
      await store.close();
    }
  });
});

describe('API-06: SCIM PUT/PATCH returns 409 uniqueness on colliding externalId', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('rejects PUT and PATCH attempts to steal another user externalId without mutating profile fields', async () => {
    built = await buildApp({
      sqlitePath: makeTempDb('api06-scim'),
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      bootstrapAdminEmail: 'admin@acme.example',
      bootstrapAdminPassword: 'BootstrapPassword2026!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
      logLevel: 'silent',
    });

    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const bu = await repo.createBusinessUnit({ orgId: org.orgId, name: 'BU Eng' });
    const team = await repo.createTeam({
      orgId: org.orgId,
      buId: bu.buId,
      name: 'Team Core',
      managerEmail: 'mgr@acme.example',
    });
    const scimSource = await repo.createIdpSource({
      sourceId: 'src-scim-a',
      name: 'SCIM Source A',
      provider: 'generic_oidc',
      enabled: true,
      isPrimary: false,
      priority: 10,
      scimEnabled: true,
      allowedDomains: ['acme.example'],
    });
    const scimToken = 'scim_w0_token_0123456789abcdef';
    await repo.setIdpSourceScimTokenHash(scimSource.sourceId, sha256Hex(scimToken));

    const userA = await repo.createUser({
      email: 'victim@acme.example',
      displayName: 'Victim User',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'generic_oidc',
      idpSubject: 'ext-victim-id',
      authoritativeSourceId: scimSource.sourceId,
    });
    const userB = await repo.createUser({
      email: 'other@acme.example',
      displayName: 'Other User',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'generic_oidc',
      idpSubject: 'ext-other-id',
      authoritativeSourceId: scimSource.sourceId,
    });
    await repo.upsertUserIdentity({
      userId: userA.userId,
      sourceId: scimSource.sourceId,
      idpProvider: 'generic_oidc',
      idpSubject: 'ext-victim-id',
      externalEmail: userA.email,
      isAuthoritative: true,
    });
    await repo.upsertUserIdentity({
      userId: userB.userId,
      sourceId: scimSource.sourceId,
      idpProvider: 'generic_oidc',
      idpSubject: 'ext-other-id',
      externalEmail: userB.email,
      isAuthoritative: true,
    });

    const headers = {
      authorization: `Bearer ${scimToken}`,
      'content-type': 'application/scim+json',
    };

    const putRes = await built.app.inject({
      method: 'PUT',
      url: `/scim/v2/Users/${userB.userId}`,
      headers,
      payload: {
        userName: userB.email,
        displayName: 'Mutated By Put',
        externalId: 'ext-victim-id',
        active: true,
      },
    });
    expect(putRes.statusCode).toBe(409);
    expect(putRes.json()).toEqual({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '409',
      scimType: 'uniqueness',
      detail: 'externalId is already linked to another user.',
    });
    expect((await repo.getUser(userB.userId))?.displayName).toBe('Other User');

    const patchRes = await built.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${userB.userId}`,
      headers,
      payload: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [
          { op: 'replace', path: 'displayName', value: 'Mutated By Patch' },
          { op: 'replace', path: 'externalId', value: 'ext-victim-id' },
        ],
      },
    });
    expect(patchRes.statusCode).toBe(409);
    expect(patchRes.json()).toEqual({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '409',
      scimType: 'uniqueness',
      detail: 'externalId is already linked to another user.',
    });
    expect((await repo.getUser(userB.userId))?.displayName).toBe('Other User');

    const victimIdentity = await repo.getUserIdentityByProviderSubject(
      'generic_oidc',
      'ext-victim-id',
    );
    expect(victimIdentity?.userId).toBe(userA.userId);
  });
});

describe('API-07: Secret resolver hardening and single-source delegation', () => {
  afterEach(() => {
    clearSecretManagerCache();
  });

  it('rejects disallowed env vars, cross-project refs, non-prefixed secrets, traversal, and silent global fallback', async () => {
    expect('resolveIdpClientSecret' in idpDirectorySyncMod).toBe(false);

    await withTempEnv(
      {
        SESSION_SECRET: 'top-secret-session',
        DATABASE_URL: 'postgres://user:pass@127.0.0.1/db',
        LITELLM_MASTER_KEY: 'sk-master-xyz',
        BROKER_SIGNING_PRIVATE_KEY_PEM: 'pem-body-placeholder',
        OIDC_CLIENT_SECRET: 'primary-oidc-secret',
        AGY_IDP_OKTA_KEY: 'okta-idp-secret',
        AGY_OIDC_CLIENT_SECRET_PARTNER: 'partner-oidc-secret',
        SCIM_CUSTOM_TOKEN: 'scim-custom-secret',
        AGY_IDP_MISSING: undefined,
        GCP_PROJECT_ID: 'my-proj',
        GOOGLE_CLOUD_PROJECT: undefined,
      },
      async () => {
        for (const badEnv of [
          'env:SESSION_SECRET',
          'SESSION_SECRET',
          'env:DATABASE_URL',
          'env:LITELLM_MASTER_KEY',
          'env:BROKER_SIGNING_PRIVATE_KEY_PEM',
          'env:PATH',
          'env:AGY_OIDC_ARBITRARY',
        ]) {
          const res = await resolveSecretRef(badEnv, 'global-fallback', {
            allowGlobalFallback: true,
          });
          expect(res.secret, badEnv).toBe('');
          expect(res.source, badEnv).toBe('none');
          expect(res.resolvedFromRef, badEnv).toBe(false);
          expect(res.error, badEnv).toMatch(/disallowed/i);
        }

        expect((await resolveSecretRef('env:OIDC_CLIENT_SECRET')).secret).toBe(
          'primary-oidc-secret',
        );
        expect((await resolveSecretRef('env:AGY_IDP_OKTA_KEY')).secret).toBe('okta-idp-secret');
        expect((await resolveSecretRef('env:AGY_OIDC_CLIENT_SECRET_PARTNER')).secret).toBe(
          'partner-oidc-secret',
        );
        expect(
          (
            await resolveSecretRef('env:SCIM_CUSTOM_TOKEN', '', {
              allowedEnvPrefixes: ['SCIM_'],
            })
          ).secret,
        ).toBe('scim-custom-secret');

        const fetchSpy = vi.fn<FetchImpl>(async () => {
          throw new Error('fetch must not be called for rejected secret refs');
        });

        for (const badGcp of [
          'projects/other/secrets/agy-idp-x',
          'projects/other-proj/secrets/agy-idp-x',
          'projects/other-proj/secrets/agy-idp-x/versions/latest',
          'projects/my-proj/secrets/agy-session-secret',
          'projects/my-proj/secrets/agy-idp-../versions/latest',
          'projects/my-proj/secrets/../secrets/agy-idp-x',
          'projects/my..proj/secrets/agy-idp-x',
          'agy-idp-foo..bar',
          'agy-session-secret',
        ]) {
          const res = await resolveSecretRef(badGcp, 'global-fallback', {
            fetchImpl: fetchSpy,
            metadataTokenFetcher: async () => 'tok',
            expectedProjectId: 'my-proj',
            allowGlobalFallback: true,
          });
          expect(res.secret, badGcp).toBe('');
          expect(res.source, badGcp).toBe('none');
          expect(res.resolvedFromRef, badGcp).toBe(false);
        }
        expect(fetchSpy).not.toHaveBeenCalled();

        // Explicit ref failure does NOT silently fall back to global fallbackValue
        const missingEnv = await resolveSecretRef('env:AGY_IDP_MISSING', 'global-fallback');
        expect(missingEnv.secret).toBe('');
        expect(missingEnv.source).toBe('none');
        expect(missingEnv.resolvedFromRef).toBe(false);

        const missingGcp = await resolveSecretRef(
          'projects/my-proj/secrets/agy-idp-missing/versions/latest',
          'global-fallback',
          {
            expectedProjectId: 'my-proj',
            metadataTokenFetcher: async () => 'tok',
            fetchImpl: async () => new Response('not found', { status: 404 }),
          },
        );
        expect(missingGcp.secret).toBe('');
        expect(missingGcp.source).toBe('none');

        // Blank ref does NOT fall back when isPrimary === false, DOES fall back when primary/default
        const secondaryBlank = await resolveSecretRef(null, 'global-fallback', {
          isPrimary: false,
        });
        expect(secondaryBlank.secret).toBe('');
        expect(secondaryBlank.source).toBe('none');

        const primaryBlank = await resolveSecretRef(null, 'global-fallback');
        expect(primaryBlank.secret).toBe('global-fallback');
        expect(primaryBlank.source).toBe('fallback_global');

        // Explicit allowGlobalFallback: true opts back in for unset allowlisted env ref
        const explicitOptIn = await resolveSecretRef('env:AGY_IDP_MISSING', 'global-fallback', {
          allowGlobalFallback: true,
        });
        expect(explicitOptIn.secret).toBe('global-fallback');
        expect(explicitOptIn.source).toBe('fallback_global');

        // Valid pinned Secret Manager ref resolves cleanly
        const validGcp = await resolveSecretRef(
          'projects/my-proj/secrets/agy-idp-okta/versions/latest',
          'global-fallback',
          {
            expectedProjectId: 'my-proj',
            metadataTokenFetcher: async () => 'tok',
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  payload: { data: Buffer.from('sm-okta-secret', 'utf8').toString('base64') },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
          },
        );
        expect(validGcp.secret).toBe('sm-okta-secret');
        expect(validGcp.source).toBe('gcp_secret_manager');
        expect(validGcp.resolvedFromRef).toBe(true);

        // IdpDirectorySyncService delegates to resolveSecretRef (never reads SESSION_SECRET or falls back on explicit ref)
        const dirFetch = vi.fn<FetchImpl>(async () => {
          throw new Error('directory token endpoint must not be called');
        });
        const dirSync = new IdpDirectorySyncService(
          loadConfig({ nodeEnv: 'test', oidcClientSecret: 'global-fallback' }),
          { fetchImpl: dirFetch, metadataTokenFetcher: async () => 'tok' },
        );
        const badEntraConfig: IdpConfig & { clientSecretRef?: string | null } = {
          activeProvider: 'entra_id',
          entraTenantId: 'tenant-1',
          entraClientId: 'client-1',
          entraIssuerUrl: '',
          gcpClientId: '',
          gcpDomain: '',
          gcpCustomerId: '',
          oidcIssuerUrl: '',
          oidcClientId: '',
          oidcGroupsClaim: 'groups',
          unmappedUserPolicy: 'deny',
          defaultTeamId: null,
          allowLocalSelfRegistration: false,
          bootstrapAdminRetired: false,
          syncIntervalMinutes: 60,
          lastSyncAt: null,
          autoOffboardEnabled: false,
          updatedAt: new Date().toISOString(),
          clientSecretRef: 'env:SESSION_SECRET',
        };
        const discoverRes = await dirSync.discoverGroups(badEntraConfig);
        expect(discoverRes.groups).toEqual([]);
        expect(dirFetch).not.toHaveBeenCalled();

        // Cache is bounded at MAX_SECRET_CACHE_ENTRIES (256) and evicts oldest entry
        clearSecretManagerCache();
        let fetchCount = 0;
        const cacheFetch: FetchImpl = async (input) => {
          fetchCount += 1;
          const url = typeof input === 'string' ? input : input.toString();
          return new Response(
            JSON.stringify({
              payload: { data: Buffer.from(`val-${url}`, 'utf8').toString('base64') },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        };
        const total = MAX_SECRET_CACHE_ENTRIES + 4;
        for (let i = 0; i < total; i += 1) {
          await resolveSecretRef(`projects/my-proj/secrets/agy-idp-cache-${i}/versions/1`, '', {
            expectedProjectId: 'my-proj',
            metadataTokenFetcher: async () => 'tok',
            fetchImpl: cacheFetch,
            now: () => 1_700_000_000_000,
          });
        }
        expect(fetchCount).toBe(total);
        // Newest entry is still cached
        await resolveSecretRef(
          `projects/my-proj/secrets/agy-idp-cache-${total - 1}/versions/1`,
          '',
          {
            expectedProjectId: 'my-proj',
            metadataTokenFetcher: async () => 'tok',
            fetchImpl: cacheFetch,
            now: () => 1_700_000_000_000,
          },
        );
        expect(fetchCount).toBe(total);
        // Oldest entry (0) was evicted -> re-fetches
        await resolveSecretRef('projects/my-proj/secrets/agy-idp-cache-0/versions/1', '', {
          expectedProjectId: 'my-proj',
          metadataTokenFetcher: async () => 'tok',
          fetchImpl: cacheFetch,
          now: () => 1_700_000_000_000,
        });
        expect(fetchCount).toBe(total + 1);
      },
    );
  });
});
