import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  IdpLiveTestResponse,
  IdpSourceConfig,
  IdpStatusSummary,
  IdpSyncPlannedAction,
  IdpSyncResult,
  PaginatedUsersResponse,
  PartnerLiveTestResponse,
  User,
  UserIdentityLink,
} from '@agy/shared';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { buildApp } from '../server.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import {
  runIdpLiveConnectionTest,
  runPartnerLiveConnectionTest,
} from '../services/idpLiveTest.js';
import type { FetchImpl } from '../services/litellmClient.js';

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
  'PARTNER_HMAC_SECRETS_JSON',
  'AGY_PARTNER_SECRET_TEST',
] as const;

interface MockGoogleMember {
  email: string;
  displayName: string;
  subject: string;
}

interface MockGoogleGroup {
  resourceName: string;
  groupEmail: string;
  displayName: string;
  members: MockGoogleMember[];
}

interface MockEntraMember {
  id: string;
  email: string;
  displayName: string;
  accountEnabled?: boolean;
}

interface MockEntraGroup {
  groupId: string;
  displayName: string;
  members: MockEntraMember[];
}

interface MultiIdpDirectoryState {
  googleGroups: MockGoogleGroup[];
  googleSuspendedEmails: Set<string>;
  entraGroups: MockEntraGroup[];
}

interface SyncResponseBody extends IdpSyncResult {
  plannedActions?: IdpSyncPlannedAction[];
}

interface UserIdentitiesResponseBody {
  userId: string;
  authoritativeSourceId: string | null;
  identityConflict: boolean;
  identityConflictDetail: string | null;
  identities: UserIdentityLink[];
}

interface ResolveConflictResponseBody {
  user: User;
  userId: string;
  authoritativeSourceId: string | null;
  identityConflict: boolean;
  identityConflictDetail: string | null;
  identities: UserIdentityLink[];
}

interface UnlinkIdentityResponseBody {
  unlinked: boolean;
  identityId: string;
  userId: string;
  unlinkedIdentityId: string;
  authoritativeSourceId: string | null;
  identityConflict: boolean;
  identityConflictDetail: string | null;
  identities: UserIdentityLink[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createMultiIdpDirectorySync(
  state: MultiIdpDirectoryState,
  options: {
    gcpDirectoryCustomerId?: string;
    oidcClientSecret?: string;
    saEmail?: string;
  } = {},
): IdpDirectorySyncService {
  const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);

    // 1. Google Cloud Identity: list groups
    if (
      parsed.hostname === 'cloudidentity.googleapis.com' &&
      parsed.pathname === '/v1/groups'
    ) {
      return jsonResponse({
        groups: state.googleGroups.map((g) => ({
          name: g.resourceName,
          groupKey: { id: g.groupEmail },
          displayName: g.displayName,
        })),
      });
    }

    // 2. Google Cloud Identity: group lookup by groupKey.id
    if (
      parsed.hostname === 'cloudidentity.googleapis.com' &&
      parsed.pathname === '/v1/groups:lookup'
    ) {
      const keyId = parsed.searchParams.get('groupKey.id')?.trim().toLowerCase() ?? '';
      const matched = state.googleGroups.find(
        (g) =>
          g.groupEmail.toLowerCase() === keyId || g.resourceName.toLowerCase() === keyId,
      );
      if (!matched) {
        return jsonResponse({ error: { message: 'Group not found' } }, 404);
      }
      return jsonResponse({ name: matched.resourceName });
    }

    // 3. Google Cloud Identity: transitive or direct memberships
    if (
      parsed.hostname === 'cloudidentity.googleapis.com' &&
      parsed.pathname.includes('/memberships')
    ) {
      const directSearch = parsed.pathname.includes('searchDirectGroups');
      if (directSearch) {
        const query = parsed.searchParams.get('query') ?? '';
        const emailMatch = /member_key_id=='([^']+)'/.exec(query);
        const email = emailMatch?.[1]?.toLowerCase() ?? '';
        const memberships = state.googleGroups
          .filter((g) => g.members.some((m) => m.email.toLowerCase() === email))
          .map((g) => ({
            group: g.resourceName,
            groupKey: { id: g.groupEmail },
            displayName: g.displayName,
          }));
        return jsonResponse({ memberships });
      }

      const groupMatch = /^\/v1\/(groups\/[^/]+)\/memberships/.exec(parsed.pathname);
      const resourceName = groupMatch?.[1] ?? '';
      const matched = state.googleGroups.find((g) => g.resourceName === resourceName);
      if (!matched) {
        return jsonResponse({ error: { message: 'Group not found' } }, 404);
      }
      return jsonResponse({
        memberships: matched.members.map((m) => ({
          name: m.subject,
          member: m.subject,
          preferredMemberKey: [{ id: m.email }],
          displayName: m.displayName,
        })),
      });
    }

    // 4. Google Workspace Admin SDK Directory: suspended users check (ACC-02)
    if (
      parsed.hostname === 'admin.googleapis.com' &&
      parsed.pathname === '/admin/directory/v1/users'
    ) {
      return jsonResponse({
        users: Array.from(state.googleSuspendedEmails).map((email) => ({
          primaryEmail: email,
          suspended: true,
        })),
      });
    }

    // 5. Microsoft Entra ID: client_credentials token endpoint
    if (
      parsed.hostname === 'login.microsoftonline.com' &&
      parsed.pathname.endsWith('/oauth2/v2.0/token')
    ) {
      return jsonResponse({
        access_token: 'mock-entra-graph-access-token',
        expires_in: 3600,
      });
    }

    // 6. Microsoft Graph: list groups
    if (parsed.hostname === 'graph.microsoft.com' && parsed.pathname === '/v1.0/groups') {
      return jsonResponse({
        value: state.entraGroups.map((g) => ({
          id: g.groupId,
          displayName: g.displayName,
          mail: `${g.groupId}@corp.example`,
        })),
      });
    }

    // 7. Microsoft Graph: transitiveMembers for a group
    if (
      parsed.hostname === 'graph.microsoft.com' &&
      parsed.pathname.includes('/transitiveMembers/microsoft.graph.user')
    ) {
      const m = /^\/v1\.0\/groups\/([^/]+)\/transitiveMembers\/microsoft\.graph\.user$/.exec(
        parsed.pathname,
      );
      const groupId = m ? decodeURIComponent(m[1]) : '';
      const matched = state.entraGroups.find((g) => g.groupId === groupId);
      if (!matched) {
        return jsonResponse({ error: { message: 'Entra group not found' } }, 404);
      }
      return jsonResponse({
        value: matched.members.map((u) => ({
          id: u.id,
          displayName: u.displayName,
          mail: u.email,
          userPrincipalName: u.email,
          accountEnabled: u.accountEnabled ?? true,
        })),
      });
    }

    return jsonResponse({ error: `Unexpected directory mock URL: ${urlStr}` }, 404);
  });

  return new IdpDirectorySyncService(
    {
      nodeEnv: 'test',
      oidcClientId: '',
      oidcClientSecret: options.oidcClientSecret ?? 'mock-entra-graph-secret',
      gcpDirectoryCustomerId: options.gcpDirectoryCustomerId ?? 'C0CORP123',
    },
    {
      fetchImpl: mockFetch as unknown as FetchImpl,
      metadataTokenFetcher: async () => 'mock-gcp-directory-token',
      saEmailFetcher: async () =>
        options.saEmail ?? 'agy-control-plane@demo-proj.iam.gserviceaccount.com',
    },
  );
}

function createEmptyDirectorySync(oidcClientSecret = ''): IdpDirectorySyncService {
  return createMultiIdpDirectorySync(
    {
      googleGroups: [],
      googleSuspendedEmails: new Set(),
      entraGroups: [],
    },
    { oidcClientSecret },
  );
}

function createStandardOidcFetchMock(options: {
  jwksKeys?: Array<Record<string, string>>;
  overrideJwksUri?: string;
  partnerJwksByUrl?: Record<string, { status?: number; body: unknown }>;
} = {}): { fetchImpl: FetchImpl; calls: string[] } {
  const calls: string[] = [];
  const defaultKeys = options.jwksKeys ?? [
    { kty: 'RSA', alg: 'RS256', kid: 'idp-rsa-2026-01', use: 'sig' },
    { kty: 'EC', alg: 'ES256', crv: 'P-256', kid: 'idp-ec-2026-02', use: 'sig' },
  ];

  const fn = vi.fn(async (input: string | URL | Request): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(urlStr);

    if (options.partnerJwksByUrl && urlStr in options.partnerJwksByUrl) {
      const entry = options.partnerJwksByUrl[urlStr];
      return jsonResponse(entry.body, entry.status ?? 200);
    }

    if (urlStr.endsWith('/.well-known/openid-configuration')) {
      const issuer = urlStr.slice(0, -'/.well-known/openid-configuration'.length);
      return jsonResponse({
        issuer,
        authorization_endpoint: `${issuer}/oauth2/v2.0/authorize`,
        token_endpoint: `${issuer}/oauth2/v2.0/token`,
        jwks_uri: options.overrideJwksUri ?? `${issuer}/discovery/v2.0/keys`,
        userinfo_endpoint: `${issuer}/oidc/userinfo`,
      });
    }

    if (urlStr.endsWith('/discovery/v2.0/keys') || urlStr.endsWith('/jwks.json')) {
      return jsonResponse({ keys: defaultKeys });
    }

    return jsonResponse({ error: `Unexpected OIDC mock URL: ${urlStr}` }, 404);
  });

  return { fetchImpl: fn as unknown as FetchImpl, calls };
}

describe('Phase 4B: Multi-IdP Governance, Live Connection Tests & Partner Verification', () => {
  const envBackup = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  beforeEach(() => {
    for (const k of TEMP_ENV_KEYS) {
      envBackup.set(k, process.env[k]);
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of TEMP_ENV_KEYS) {
      const prev = envBackup.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDb(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return path.join(dir, 'test.sqlite');
  }

  // =========================================================================
  // 1. Access IdP Status (`GET /api/v1/identity/status`)
  // =========================================================================

  describe('1. Access IdP Status (GET /api/v1/identity/status)', () => {
    it('classifies not_configured, action_required (failed test & 0 groups/JIT warning), connected, and local_mode; enforces RBAC', async () => {
      const dbPath = makeTempDb('agy-idp-status-');
      const { app, services } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: dbPath,
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'demo',
      });

      const orgAdminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
      };
      const buAdminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:elena.rostova@acme-fin.internal',
      };
      const devHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:alex.rivera@acme-fin.internal',
      };

      try {
        // RBAC: org_admin allowed; bu_admin and developer blocked with 403
        const orgRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: orgAdminHeaders,
        });
        expect(orgRes.statusCode).toBe(200);

        const buRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: buAdminHeaders,
        });
        expect(buRes.statusCode).toBe(403);
        expect((buRes.json() as { code: string }).code).toBe('FORBIDDEN_ROLE');

        const devRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: devHeaders,
        });
        expect(devRes.statusCode).toBe(403);
        expect((devRes.json() as { code: string }).code).toBe('FORBIDDEN_ROLE');

        // Case A: not_configured (Entra ID missing tenant/client/issuer)
        await services.repo.upsertIdpConfig({
          activeProvider: 'entra_id',
          entraTenantId: '',
          entraClientId: '',
          entraIssuerUrl: '',
          lastLiveTestAt: null,
          lastLiveTestStatus: null,
          lastLiveTestSummary: null,
          lastSyncMode: null,
          lastOffboardSkippedReason: null,
        });

        const notConfiguredRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: orgAdminHeaders,
        });
        expect(notConfiguredRes.statusCode).toBe(200);
        const notConfigured = notConfiguredRes.json() as IdpStatusSummary;
        expect(notConfigured.overallStatus).toBe('not_configured');
        expect(notConfigured.ssoReady).toBe(false);
        expect(notConfigured.sources[0]?.overallStatus).toBe('not_configured');

        // Case B1: action_required (failed live test)
        await services.repo.upsertIdpConfig({
          activeProvider: 'entra_id',
          entraTenantId: '11111111-2222-3333-4444-555555555555',
          entraClientId: '22222222-3333-4444-5555-666666666666',
          entraIssuerUrl:
            'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
          unmappedUserPolicy: 'jit_default_team',
        });
        await services.repo.recordIdpLiveTestResult({
          testedAt: '2026-12-17T01:00:00.000Z',
          status: 'failed',
          summary: 'OIDC discovery endpoint returned HTTP 500',
        });

        const failedTestRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: orgAdminHeaders,
        });
        expect(failedTestRes.statusCode).toBe(200);
        const failedTest = failedTestRes.json() as IdpStatusSummary;
        expect(failedTest.overallStatus).toBe('action_required');
        expect(failedTest.lastLiveTest.status).toBe('failed');
        expect(failedTest.remediation).toContain('HTTP 500');

        // Case B2: action_required (0 mapped groups with unmappedUserPolicy='deny')
        await services.repo.deleteAllIdpGroupMappings();
        await services.repo.upsertIdpConfig({
          unmappedUserPolicy: 'deny',
          lastLiveTestAt: null,
          lastLiveTestStatus: null,
          lastLiveTestSummary: null,
        });

        const zeroGroupsRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: orgAdminHeaders,
        });
        expect(zeroGroupsRes.statusCode).toBe(200);
        const zeroGroups = zeroGroupsRes.json() as IdpStatusSummary;
        expect(zeroGroups.overallStatus).toBe('action_required');
        expect(zeroGroups.statusHeadline.toLowerCase()).toContain('0 group mappings');

        // Case B3: action_required (JIT claims warning recorded from live test)
        await services.repo.upsertIdpConfig({
          unmappedUserPolicy: 'jit_default_team',
        });
        await services.repo.recordIdpLiveTestResult({
          testedAt: '2026-12-17T01:05:00.000Z',
          status: 'warning',
          summary: 'Directory API unavailable; falling back to JIT OIDC claims.',
        });

        const jitWarnRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: orgAdminHeaders,
        });
        expect(jitWarnRes.statusCode).toBe(200);
        const jitWarn = jitWarnRes.json() as IdpStatusSummary;
        expect(jitWarn.overallStatus).toBe('action_required');
        expect(jitWarn.lastLiveTest.status).toBe('warning');

        // Case C: connected (valid config + passed live test)
        await services.repo.recordIdpLiveTestResult({
          testedAt: '2026-12-17T01:10:00.000Z',
          status: 'passed',
          summary: 'Verified live OIDC discovery, 2 JWKS signing keys, and 2 directory groups.',
        });

        const connectedRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: orgAdminHeaders,
        });
        expect(connectedRes.statusCode).toBe(200);
        const connected = connectedRes.json() as IdpStatusSummary;
        expect(connected.overallStatus).toBe('connected');
        expect(connected.ssoReady).toBe(true);
        expect(connected.lastLiveTest.status).toBe('passed');

        // Case D: local_mode (standalone_local provider)
        await services.repo.upsertIdpConfig({
          activeProvider: 'standalone_local',
        });

        const localRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: orgAdminHeaders,
        });
        expect(localRes.statusCode).toBe(200);
        const localStatus = localRes.json() as IdpStatusSummary;
        expect(localStatus.overallStatus).toBe('local_mode');
        expect(localStatus.activeProvider).toBe('standalone_local');
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 2. Pre-Apply Live Connection Test (`POST /api/v1/identity/test-connection`)
  // =========================================================================

  describe('2. Pre-Apply Live Connection Test (POST /api/v1/identity/test-connection)', () => {
    it('passes oidc_discovery, jwks_keys (keys.length > 0), and directory_api for valid Google & Entra candidates, and rejects empty JWKS', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/g-eng',
            groupEmail: 'eng-leads@acme-fin.internal',
            displayName: 'Engineering Leads',
            members: [],
          },
          {
            resourceName: 'groups/g-devs',
            groupEmail: 'eng-devs@acme-fin.internal',
            displayName: 'Engineering Developers',
            members: [],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-grp-01',
            displayName: 'Entra AI Admins',
            members: [],
          },
          {
            groupId: 'entra-grp-02',
            displayName: 'Entra AI Developers',
            members: [],
          },
        ],
      };

      const oidcMock = createStandardOidcFetchMock();
      const dirSync = createMultiIdpDirectorySync(dirState, {
        gcpDirectoryCustomerId: 'C0ACME123',
        oidcClientSecret: 'test-entra-secret-value',
      });

      // 2a. Valid Google Cloud Identity candidate under AUTH_MODE=gcp_identity
      const { app: gcpApp } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-gcp-'),
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
          oidcClientSecret: 'test-entra-secret-value',
        },
        { oidcFetchImpl: oidcMock.fetchImpl, idpDirectorySync: dirSync },
      );

      const orgAdminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
      };
      const buAdminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:elena.rostova@acme-fin.internal',
      };

      try {
        const gcpRes = await gcpApp.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          headers: orgAdminHeaders,
          payload: {
            provider: 'gcp_cloud_identity',
            gcpDomain: 'acme-fin.internal',
            gcpCustomerId: 'C0ACME123',
            unmappedUserPolicy: 'jit_default_team',
          },
        });
        expect(gcpRes.statusCode).toBe(200);
        const gcpBody = gcpRes.json() as IdpLiveTestResponse;
        expect(gcpBody.ok).toBe(true);
        expect(gcpBody.canApply).toBe(true);
        expect(gcpBody.overallStatus).toBe('passed');
        expect(gcpBody.totalLatencyMs).toBeGreaterThanOrEqual(1);
        expect(gcpBody.discoveredGroups).toHaveLength(2);

        const discCheck = gcpBody.checks.find((c) => c.id === 'oidc_discovery');
        const jwksCheck = gcpBody.checks.find((c) => c.id === 'jwks_keys');
        const dirCheck = gcpBody.checks.find((c) => c.id === 'directory_api');
        expect(discCheck?.status).toBe('pass');
        expect(jwksCheck?.status).toBe('pass');
        expect(Number(jwksCheck?.metadata?.keyCount)).toBeGreaterThan(0);
        expect(dirCheck?.status).toBe('pass');

        // RBAC: bu_admin receives 403 on POST /api/v1/identity/test-connection
        const buForbidden = await gcpApp.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          headers: buAdminHeaders,
          payload: { provider: 'gcp_cloud_identity' },
        });
        expect(buForbidden.statusCode).toBe(403);
        expect((buForbidden.json() as { code: string }).code).toBe('FORBIDDEN_ROLE');
      } finally {
        await gcpApp.close();
      }

      // 2b. Valid Entra ID candidate under AUTH_MODE=dev_open (or oidc_sso)
      const { app: entraApp } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-entra-'),
          authMode: 'dev_open',
          seedMode: 'demo',
          oidcClientSecret: 'test-entra-secret-value',
        },
        { oidcFetchImpl: oidcMock.fetchImpl, idpDirectorySync: dirSync },
      );

      try {
        const entraRes = await entraApp.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'entra_id',
            entraTenantId: '11111111-2222-3333-4444-555555555555',
            entraClientId: '22222222-3333-4444-5555-666666666666',
            entraIssuerUrl:
              'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
            unmappedUserPolicy: 'deny',
            stagedMappings: [
              {
                idpProvider: 'entra_id',
                idpGroupId: 'entra-grp-01',
                idpGroupName: 'Entra AI Admins',
                teamId: SEED_TEAM_IDS.cloudInfra,
                assignedRole: 'org_admin',
                priority: 10,
              },
            ],
          },
        });
        expect(entraRes.statusCode).toBe(200);
        const entraBody = entraRes.json() as IdpLiveTestResponse;
        expect(entraBody.canApply).toBe(true);
        expect(entraBody.overallStatus).toBe('passed');
        expect(entraBody.discoveredGroups).toHaveLength(2);
        expect(entraBody.checks.find((c) => c.id === 'oidc_discovery')?.status).toBe('pass');
        expect(entraBody.checks.find((c) => c.id === 'jwks_keys')?.status).toBe('pass');
        expect(entraBody.checks.find((c) => c.id === 'directory_api')?.status).toBe('pass');
      } finally {
        await entraApp.close();
      }

      // 2c. Empty JWKS keys array fails jwks_keys check -> overallStatus='failed', canApply=false
      const emptyJwksMock = createStandardOidcFetchMock({ jwksKeys: [] });
      const { app: emptyJwksApp } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-empty-jwks-'),
          authMode: 'dev_open',
          seedMode: 'demo',
          oidcClientSecret: 'test-entra-secret-value',
        },
        { oidcFetchImpl: emptyJwksMock.fetchImpl, idpDirectorySync: dirSync },
      );

      try {
        const res = await emptyJwksApp.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'generic_oidc',
            oidcIssuerUrl: 'https://sso.corp.example',
            oidcClientId: 'agy-client-id',
          },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as IdpLiveTestResponse;
        expect(body.overallStatus).toBe('failed');
        expect(body.canApply).toBe(false);
        expect(body.checks.find((c) => c.id === 'jwks_keys')?.status).toBe('fail');
      } finally {
        await emptyJwksApp.close();
      }
    });

    it('enforces SSRF guards against metadata (169.254.169.254) and loopback (127.0.0.1) issuer/JWKS URLs', async () => {
      const oidcMock = createStandardOidcFetchMock();
      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-ssrf-'),
          authMode: 'dev_open',
          seedMode: 'demo',
          oidcIssuerUrl: 'http://169.254.169.254',
        },
        {
          oidcFetchImpl: oidcMock.fetchImpl,
          idpDirectorySync: createEmptyDirectorySync(),
        },
      );

      try {
        // Zod schema boundary rejects unsafe issuer URLs immediately with 400 and zero fetches
        const metadataBodyRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'generic_oidc',
            oidcIssuerUrl: 'http://169.254.169.254',
            oidcClientId: 'client-1',
          },
        });
        expect(metadataBodyRes.statusCode).toBe(400);
        expect((metadataBodyRes.json() as { code: string }).code).toBe('VALIDATION_ERROR');

        const loopbackBodyRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'entra_id',
            entraIssuerUrl: 'https://127.0.0.1',
            entraClientId: 'client-1',
          },
        });
        expect(loopbackBodyRes.statusCode).toBe(400);
        expect((loopbackBodyRes.json() as { code: string }).code).toBe('VALIDATION_ERROR');

        // Runtime SSRF guard via env fallback on POST /api/v1/identity/test-connection
        const envFallbackRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'generic_oidc',
            oidcClientId: 'client-1',
          },
        });
        expect(envFallbackRes.statusCode).toBe(200);
        const envFallbackBody = envFallbackRes.json() as IdpLiveTestResponse;
        expect(envFallbackBody.overallStatus).toBe('failed');
        expect(envFallbackBody.canApply).toBe(false);
        expect(envFallbackBody.checks.find((c) => c.id === 'oidc_discovery')?.status).toBe('fail');
        expect(envFallbackBody.checks.find((c) => c.id === 'jwks_keys')?.status).toBe('skipped');

        // Service-level direct SSRF check for both 169.254.169.254 and 127.0.0.1
        const metaDirect = await runIdpLiveConnectionTest(
          {
            provider: 'generic_oidc',
            oidcIssuerUrl: 'http://169.254.169.254',
            oidcClientId: 'client-1',
          },
          services,
        );
        expect(metaDirect.overallStatus).toBe('failed');
        expect(metaDirect.canApply).toBe(false);
        expect(metaDirect.checks.find((c) => c.id === 'oidc_discovery')?.status).toBe('fail');

        const loopbackDirect = await runIdpLiveConnectionTest(
          {
            provider: 'entra_id',
            entraIssuerUrl: 'https://127.0.0.1',
            entraClientId: 'client-1',
          },
          services,
        );
        expect(loopbackDirect.overallStatus).toBe('failed');
        expect(loopbackDirect.canApply).toBe(false);
        expect(loopbackDirect.checks.find((c) => c.id === 'oidc_discovery')?.status).toBe('fail');

        // Zero outbound HTTP calls made to any SSRF target
        expect(oidcMock.calls).toHaveLength(0);
      } finally {
        await app.close();
      }

      // Malicious discovery doc returning private metadata jwks_uri is also blocked
      const maliciousDiscoveryMock = createStandardOidcFetchMock({
        overrideJwksUri: 'http://169.254.169.254/computeMetadata/v1/',
      });
      const { app: discApp } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-ssrf-jwks-'),
          authMode: 'dev_open',
          seedMode: 'demo',
        },
        {
          oidcFetchImpl: maliciousDiscoveryMock.fetchImpl,
          idpDirectorySync: createEmptyDirectorySync(),
        },
      );

      try {
        const res = await discApp.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'generic_oidc',
            oidcIssuerUrl: 'https://evil-idp.example',
            oidcClientId: 'client-1',
          },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as IdpLiveTestResponse;
        expect(body.overallStatus).toBe('failed');
        expect(body.canApply).toBe(false);
        expect(body.checks.find((c) => c.id === 'oidc_discovery')?.status).toBe('fail');
        expect(body.checks.find((c) => c.id === 'jwks_keys')?.status).toBe('skipped');
        // Only the public discovery endpoint was fetched, never the metadata jwks_uri
        expect(maliciousDiscoveryMock.calls).toEqual([
          'https://evil-idp.example/.well-known/openid-configuration',
        ]);
      } finally {
        await discApp.close();
      }
    });

    it('flags AUTH_MODE=gcp_identity incompatibilities (critical fail for standalone_local; critical warning for Entra/Generic OIDC)', async () => {
      const oidcMock = createStandardOidcFetchMock();
      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-authmode-'),
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
        },
        {
          oidcFetchImpl: oidcMock.fetchImpl,
          idpDirectorySync: createEmptyDirectorySync(),
        },
      );

      const orgAdminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
      };

      try {
        // Standalone local under AUTH_MODE=gcp_identity -> critical fail, canApply: false
        const localRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          headers: orgAdminHeaders,
          payload: { provider: 'standalone_local' },
        });
        expect(localRes.statusCode).toBe(200);
        const localBody = localRes.json() as IdpLiveTestResponse;
        expect(localBody.overallStatus).toBe('failed');
        expect(localBody.canApply).toBe(false);
        const localAuthCheck = localBody.checks.find((c) => c.id === 'auth_mode_compatibility');
        expect(localAuthCheck?.severity).toBe('critical');
        expect(localAuthCheck?.status).toBe('fail');

        // Entra ID candidate under AUTH_MODE=gcp_identity -> critical-severity auth_mode_compatibility warning
        const entraRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          headers: orgAdminHeaders,
          payload: {
            provider: 'entra_id',
            entraTenantId: '11111111-2222-3333-4444-555555555555',
            entraClientId: '22222222-3333-4444-5555-666666666666',
            entraIssuerUrl:
              'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
          },
        });
        expect(entraRes.statusCode).toBe(200);
        const entraBody = entraRes.json() as IdpLiveTestResponse;
        const entraAuthCheck = entraBody.checks.find((c) => c.id === 'auth_mode_compatibility');
        expect(entraAuthCheck?.severity).toBe('critical');
        expect(entraAuthCheck?.status).toBe('warn');
        expect(entraAuthCheck?.detail).toContain("AUTH_MODE='oidc_sso'");
        expect(entraBody.overallStatus).not.toBe('passed');

        // Generic OIDC candidate with missing issuer under AUTH_MODE=gcp_identity -> failed & canApply: false
        const oidcMissingRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          headers: orgAdminHeaders,
          payload: {
            provider: 'generic_oidc',
            oidcIssuerUrl: '',
            oidcClientId: '',
          },
        });
        expect(oidcMissingRes.statusCode).toBe(200);
        const oidcMissingBody = oidcMissingRes.json() as IdpLiveTestResponse;
        const oidcAuthCheck = oidcMissingBody.checks.find(
          (c) => c.id === 'auth_mode_compatibility',
        );
        expect(oidcAuthCheck?.severity).toBe('critical');
        expect(oidcAuthCheck?.status).toBe('warn');
        expect(oidcMissingBody.overallStatus).toBe('failed');
        expect(oidcMissingBody.canApply).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('accurately previews user/group resolution across mapped, jit_default_team, and denied outcomes', async () => {
      const oidcMock = createStandardOidcFetchMock();
      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-preview-'),
          authMode: 'dev_open',
          seedMode: 'demo',
        },
        {
          oidcFetchImpl: oidcMock.fetchImpl,
          idpDirectorySync: createEmptyDirectorySync(),
        },
      );

      const stagedMappings = [
        {
          idpProvider: 'entra_id' as const,
          idpGroupId: 'grp-payments-leads',
          idpGroupName: 'Payments Leads',
          teamId: SEED_TEAM_IDS.paymentsCore,
          assignedRole: 'team_manager' as const,
          priority: 10,
        },
      ];

      try {
        // 1. Mapped outcome
        const mappedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'entra_id',
            entraTenantId: '11111111-2222-3333-4444-555555555555',
            entraClientId: '22222222-3333-4444-5555-666666666666',
            unmappedUserPolicy: 'deny',
            stagedMappings,
            testUserEmail: 'alice@corp.example',
            sampleGroups: ['grp-payments-leads', 'all-staff'],
          },
        });
        expect(mappedRes.statusCode).toBe(200);
        const mappedPreview = (mappedRes.json() as IdpLiveTestResponse).userPreview;
        expect(mappedPreview).not.toBeNull();
        expect(mappedPreview?.outcome).toBe('mapped');
        expect(mappedPreview?.resolvedRole).toBe('team_manager');
        expect(mappedPreview?.resolvedTeamName).toBe('Core Payments Ledger');
        expect(mappedPreview?.resolvedBuName).toBe('Core Platform Engineering');
        expect(mappedPreview?.matchedGroups).toContain('grp-payments-leads');

        // 2. JIT default team outcome
        const jitRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'entra_id',
            entraTenantId: '11111111-2222-3333-4444-555555555555',
            entraClientId: '22222222-3333-4444-5555-666666666666',
            unmappedUserPolicy: 'jit_default_team',
            defaultTeamId: SEED_TEAM_IDS.cloudInfra,
            stagedMappings,
            testUserEmail: 'bob@corp.example',
            sampleGroups: ['unmapped-contractors'],
          },
        });
        expect(jitRes.statusCode).toBe(200);
        const jitPreview = (jitRes.json() as IdpLiveTestResponse).userPreview;
        expect(jitPreview?.outcome).toBe('jit_default_team');
        expect(jitPreview?.resolvedRole).toBe('developer');
        expect(jitPreview?.resolvedTeamName).toBe('Cloud Infrastructure & SRE');
        expect(jitPreview?.matchedGroups).toEqual([]);

        // 3. Denied outcome (unmappedUserPolicy='deny')
        const deniedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'entra_id',
            entraTenantId: '11111111-2222-3333-4444-555555555555',
            entraClientId: '22222222-3333-4444-5555-666666666666',
            unmappedUserPolicy: 'deny',
            stagedMappings,
            testUserEmail: 'charlie@corp.example',
            sampleGroups: ['unmapped-contractors'],
          },
        });
        expect(deniedRes.statusCode).toBe(200);
        const deniedPreview = (deniedRes.json() as IdpLiveTestResponse).userPreview;
        expect(deniedPreview?.outcome).toBe('denied');
        expect(deniedPreview?.resolvedRole).toBeNull();
        expect(deniedPreview?.resolvedTeamName).toBeNull();

        // 4. Denied outcome via allowedDomains enforcement even when group matches
        const domainDeniedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'entra_id',
            entraTenantId: '11111111-2222-3333-4444-555555555555',
            entraClientId: '22222222-3333-4444-5555-666666666666',
            allowedDomains: ['corp.example'],
            unmappedUserPolicy: 'jit_default_team',
            stagedMappings,
            testUserEmail: 'outsider@external.example',
            sampleGroups: ['grp-payments-leads'],
          },
        });
        expect(domainDeniedRes.statusCode).toBe(200);
        const domainDeniedPreview = (domainDeniedRes.json() as IdpLiveTestResponse).userPreview;
        expect(domainDeniedPreview?.outcome).toBe('denied');
        expect(domainDeniedPreview?.reason.toLowerCase()).toContain('domain');
      } finally {
        await app.close();
      }
    });

    it('performs ZERO DB writes when persistStatus is omitted/false, and records lastLiveTestAt/Status/Summary when persistStatus is true', async () => {
      const oidcMock = createStandardOidcFetchMock();
      const dirSync = createMultiIdpDirectorySync(
        {
          googleGroups: [],
          googleSuspendedEmails: new Set(),
          entraGroups: [
            {
              groupId: 'entra-persisted-grp',
              displayName: 'Persisted Entra Group',
              members: [],
            },
          ],
        },
        { oidcClientSecret: 'test-secret-for-entra' },
      );
      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-live-persist-'),
          authMode: 'dev_open',
          seedMode: 'demo',
          oidcClientSecret: 'test-secret-for-entra',
        },
        { oidcFetchImpl: oidcMock.fetchImpl, idpDirectorySync: dirSync },
      );

      try {
        const beforeCfg = await services.repo.getIdpConfig();
        const beforeMappings = await services.repo.listIdpGroupMappings();
        expect(beforeCfg.lastLiveTestAt).toBeNull();
        expect(beforeCfg.lastLiveTestStatus).toBeNull();
        expect(beforeCfg.lastLiveTestSummary).toBeNull();

        // Candidate test with persistStatus omitted -> ZERO DB writes
        const dryCandidateRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'generic_oidc',
            oidcIssuerUrl: 'https://candidate-sso.example',
            oidcClientId: 'candidate-client',
            stagedMappings: [
              {
                idpProvider: 'generic_oidc',
                idpGroupId: 'staged-group',
                teamId: SEED_TEAM_IDS.paymentsCore,
                assignedRole: 'developer',
              },
            ],
          },
        });
        expect(dryCandidateRes.statusCode).toBe(200);

        const afterOmittedCfg = await services.repo.getIdpConfig();
        const afterOmittedMappings = await services.repo.listIdpGroupMappings();
        expect(afterOmittedCfg.activeProvider).toBe(beforeCfg.activeProvider);
        expect(afterOmittedCfg.oidcIssuerUrl).toBe(beforeCfg.oidcIssuerUrl);
        expect(afterOmittedCfg.updatedAt).toBe(beforeCfg.updatedAt);
        expect(afterOmittedCfg.lastLiveTestAt).toBeNull();
        expect(afterOmittedCfg.lastLiveTestStatus).toBeNull();
        expect(afterOmittedCfg.lastLiveTestSummary).toBeNull();
        expect(afterOmittedMappings).toHaveLength(beforeMappings.length);

        // Candidate test with explicit persistStatus: false -> still ZERO DB writes
        const explicitFalseRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            provider: 'generic_oidc',
            oidcIssuerUrl: 'https://candidate-sso.example',
            oidcClientId: 'candidate-client',
            persistStatus: false,
          },
        });
        expect(explicitFalseRes.statusCode).toBe(200);
        const afterFalseCfg = await services.repo.getIdpConfig();
        expect(afterFalseCfg.updatedAt).toBe(beforeCfg.updatedAt);
        expect(afterFalseCfg.lastLiveTestAt).toBeNull();

        // Persist test result -> writes lastLiveTestAt, lastLiveTestStatus, lastLiveTestSummary
        const persistRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/test-connection',
          payload: {
            persistStatus: true,
          },
        });
        expect(persistRes.statusCode).toBe(200);
        const persistBody = persistRes.json() as IdpLiveTestResponse;

        const afterPersistCfg = await services.repo.getIdpConfig();
        expect(afterPersistCfg.lastLiveTestAt).toBe(persistBody.testedAt);
        expect(afterPersistCfg.lastLiveTestStatus).toBe(persistBody.overallStatus);
        expect(afterPersistCfg.lastLiveTestSummary).toBe(persistBody.message.slice(0, 500));

        const sourcesAfterPersist = await services.repo.listIdpSources();
        const primarySource = sourcesAfterPersist.find((s) => s.isPrimary);
        expect(primarySource?.lastLiveTestAt).toBe(persistBody.testedAt);
        expect(primarySource?.lastLiveTestStatus).toBe(persistBody.overallStatus);
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 3. Candidate Dry-Run Sync (`POST /api/v1/identity/sync?dryRun=true`)
  // =========================================================================

  describe('3. Candidate Dry-Run Sync (POST /api/v1/identity/sync?dryRun=true)', () => {
    it('computes planned creates/updates against candidateConfig + candidateMappings with ZERO DB writes, and ignores them when dryRun=false', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/gcp-persisted',
            groupEmail: 'persisted-gcp@corp.example',
            displayName: 'Persisted GCP Group',
            members: [
              {
                email: 'persisted.gcp.user@corp.example',
                displayName: 'Persisted GCP User',
                subject: 'users/gcp-persisted-1',
              },
            ],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-candidate-grp',
            displayName: 'Candidate Entra Managers',
            members: [
              {
                id: 'entra-oid-cand-new',
                email: 'new.candidate@corp.example',
                displayName: 'New Candidate User',
                accountEnabled: true,
              },
              {
                id: 'entra-oid-hannah',
                email: 'hannah.brooks@acme-fin.internal',
                displayName: 'Hannah Brooks',
                accountEnabled: true,
              },
            ],
          },
        ],
      };

      const dirSync = createMultiIdpDirectorySync(dirState, {
        gcpDirectoryCustomerId: 'C0PERSISTED',
        oidcClientSecret: 'entra-cand-secret',
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-cand-sync-'),
          authMode: 'dev_open',
          seedMode: 'demo',
          oidcClientSecret: 'entra-cand-secret',
          gcpDirectoryCustomerId: 'C0PERSISTED',
        },
        { idpDirectorySync: dirSync },
      );

      try {
        // Persist Google Cloud Identity config + 1 persisted GCP group mapping
        await services.repo.deleteAllIdpGroupMappings();
        const persistedCfg = await services.repo.upsertIdpConfig({
          activeProvider: 'gcp_cloud_identity',
          gcpCustomerId: 'C0PERSISTED',
          gcpDomain: 'corp.example',
          autoOffboardEnabled: false,
        });
        await services.repo.createIdpGroupMapping({
          idpProvider: 'gcp_cloud_identity',
          idpGroupId: 'persisted-gcp@corp.example',
          idpGroupName: 'Persisted GCP Group',
          orgId: SEED_ORG_ID,
          buId: SEED_BU_IDS.platform,
          teamId: SEED_TEAM_IDS.cloudInfra,
          assignedRole: 'developer',
          priority: 10,
        });

        const hannahBefore = await services.repo.getUser(SEED_USER_IDS.hannah);
        expect(hannahBefore?.role).toBe('developer');
        dirState.entraGroups[0].members[1].id = hannahBefore!.idpSubject;
        const userCountBefore = (await services.repo.listUsers()).length;
        const mappingsCountBefore = (await services.repo.listIdpGroupMappings()).length;

        const candidatePayload = {
          candidateConfig: {
            activeProvider: 'entra_id' as const,
            entraTenantId: '11111111-2222-3333-4444-555555555555',
            entraClientId: '22222222-3333-4444-5555-666666666666',
            entraIssuerUrl:
              'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
            autoOffboardEnabled: false,
          },
          candidateMappings: [
            {
              idpProvider: 'entra_id' as const,
              idpGroupId: 'entra-candidate-grp',
              idpGroupName: 'Candidate Entra Managers',
              teamId: SEED_TEAM_IDS.paymentsCore,
              assignedRole: 'team_manager' as const,
              priority: 10,
            },
          ],
        };

        // 1. Dry-run honors candidateConfig & candidateMappings with ZERO DB writes
        const dryRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync?dryRun=true',
          payload: candidatePayload,
        });
        expect(dryRes.statusCode).toBe(200);
        const dryBody = dryRes.json() as SyncResponseBody;
        expect(dryBody.dryRun).toBe(true);
        expect(dryBody.provider).toBe('entra_id');
        expect(dryBody.syncMode).toBe('directory_api_live');
        expect(dryBody.usersCreated).toBe(0);
        expect(dryBody.usersUpdated).toBe(0);
        expect(dryBody.plannedCreates).toBe(1);
        expect(dryBody.plannedUpdates).toBe(1);
        expect(dryBody.plannedActions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              email: 'new.candidate@corp.example',
              action: 'create',
              toTeam: SEED_TEAM_IDS.paymentsCore,
              toRole: 'team_manager',
            }),
            expect.objectContaining({
              email: 'hannah.brooks@acme-fin.internal',
              action: 'update',
              fromRole: 'developer',
              toRole: 'team_manager',
            }),
          ]),
        );

        // Verify ZERO DB writes after dry-run
        expect((await services.repo.listUsers()).length).toBe(userCountBefore);
        expect(await services.repo.getUserByEmail('new.candidate@corp.example')).toBeNull();
        const hannahAfterDry = await services.repo.getUser(SEED_USER_IDS.hannah);
        expect(hannahAfterDry?.role).toBe('developer');
        expect(hannahAfterDry?.updatedAt).toBe(hannahBefore?.updatedAt);
        const cfgAfterDry = await services.repo.getIdpConfig();
        expect(cfgAfterDry.activeProvider).toBe('gcp_cloud_identity');
        expect(cfgAfterDry.updatedAt).toBe(persistedCfg.updatedAt);
        expect((await services.repo.listIdpGroupMappings()).length).toBe(mappingsCountBefore);

        // 2. Non-dry-run (dryRun=false) MUST IGNORE candidateConfig & candidateMappings and sync persisted GCP config
        const liveRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync?dryRun=false',
          payload: candidatePayload,
        });
        expect(liveRes.statusCode).toBe(200);
        const liveBody = liveRes.json() as SyncResponseBody;
        expect(liveBody.dryRun).toBe(false);
        expect(liveBody.provider).toBe('gcp_cloud_identity');
        expect(liveBody.usersCreated).toBe(1);

        // Persisted GCP user created; candidate Entra user NOT created; Hannah NOT promoted
        const createdPersisted = await services.repo.getUserByEmail(
          'persisted.gcp.user@corp.example',
        );
        expect(createdPersisted).not.toBeNull();
        expect(createdPersisted?.teamId).toBe(SEED_TEAM_IDS.cloudInfra);
        expect(await services.repo.getUserByEmail('new.candidate@corp.example')).toBeNull();
        expect((await services.repo.getUser(SEED_USER_IDS.hannah))?.role).toBe('developer');
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 4. Partner Federation Live Test (`POST /api/v1/identity/partners/test`)
  // =========================================================================

  describe('4. Partner Federation Live Test (POST /api/v1/identity/partners/test)', () => {
    it('verifies JWKS fetch, blocks SSRF URLs, validates valid vs invalid PEM public keys, and checks HMAC secret without leaking values', async () => {
      const secretValue = 'super-sensitive-partner-hmac-secret-never-leak-9f8e7d6c';
      process.env.AGY_PARTNER_SECRET_TEST = secretValue;

      const partnerJwksUrl = 'https://partner-idp.gov.example/.well-known/jwks.json';
      const emptyPartnerJwksUrl = 'https://empty-partner.gov.example/.well-known/jwks.json';
      const oidcMock = createStandardOidcFetchMock({
        partnerJwksByUrl: {
          [partnerJwksUrl]: {
            body: {
              keys: [
                { kty: 'EC', crv: 'P-256', alg: 'ES256', kid: 'partner-ec-2026' },
                { kty: 'RSA', alg: 'RS256', kid: 'partner-rsa-2026' },
              ],
            },
          },
          [emptyPartnerJwksUrl]: {
            body: { keys: [] },
          },
        },
      });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb('agy-partner-live-'),
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'demo',
          partnerHmacSecretsJson: JSON.stringify({
            JSON_MAP_PARTNER_SECRET: 'json-map-secret-do-not-expose-12345',
          }),
        },
        { oidcFetchImpl: oidcMock.fetchImpl },
      );

      const orgAdminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
      };
      const buAdminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:elena.rostova@acme-fin.internal',
      };

      try {
        // 4a. Live JWKS fetch verifies keyCount & keyIds
        const jwksRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://partner-idp.gov.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'jwks_url',
            jwksUrl: partnerJwksUrl,
          },
        });
        expect(jwksRes.statusCode).toBe(200);
        const jwksBody = jwksRes.json() as PartnerLiveTestResponse;
        expect(jwksBody.ok).toBe(true);
        expect(jwksBody.verificationMethod).toBe('jwks_url');
        expect(jwksBody.keyCount).toBe(2);
        expect(jwksBody.keyIds).toEqual(['partner-ec-2026', 'partner-rsa-2026']);
        expect(jwksBody.algorithmHint).toContain('ES256');

        // Empty JWKS array returns ok: false
        const emptyRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://empty-partner.gov.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'jwks_url',
            jwksUrl: emptyPartnerJwksUrl,
          },
        });
        expect(emptyRes.statusCode).toBe(200);
        const emptyBody = emptyRes.json() as PartnerLiveTestResponse;
        expect(emptyBody.ok).toBe(false);
        expect(emptyBody.keyCount).toBe(0);

        // 4b. SSRF URL rejection (route Zod guard + service-level SSRF guard)
        const callsBeforeSsrf = oidcMock.calls.length;
        const ssrfRouteRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://partner-idp.gov.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'jwks_url',
            jwksUrl: 'http://169.254.169.254/latest/meta-data/',
          },
        });
        expect(ssrfRouteRes.statusCode).toBe(400);
        expect((ssrfRouteRes.json() as { code: string }).code).toBe('VALIDATION_ERROR');

        const ssrfDirectRes = await runPartnerLiveConnectionTest(
          {
            issuer: 'https://partner-idp.gov.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'jwks_url',
            jwksUrl: 'https://127.0.0.1/jwks.json',
          },
          services,
        );
        expect(ssrfDirectRes.ok).toBe(false);
        expect(oidcMock.calls.length).toBe(callsBeforeSsrf);

        // 4c. Valid vs invalid PEM public key
        const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const validPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

        const validPemRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://pem-partner.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'public_key_pem',
            publicKeyPem: validPem,
          },
        });
        expect(validPemRes.statusCode).toBe(200);
        const validPemBody = validPemRes.json() as PartnerLiveTestResponse;
        expect(validPemBody.ok).toBe(true);
        expect(validPemBody.keyCount).toBe(1);
        expect(validPemBody.algorithmHint).toContain('ES256');

        const invalidPemRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://pem-partner.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'public_key_pem',
            publicKeyPem:
              '-----BEGIN PUBLIC KEY-----\nCORRUPTED_NOT_A_REAL_ASN1_KEY_BLOCK\n-----END PUBLIC KEY-----',
          },
        });
        expect(invalidPemRes.statusCode).toBe(200);
        const invalidPemBody = invalidPemRes.json() as PartnerLiveTestResponse;
        expect(invalidPemBody.ok).toBe(false);
        expect(invalidPemBody.message).toContain('Invalid public key PEM');

        // 4d. HMAC secret env var & JSON map presence check (ZERO secret value leakage)
        const hmacEnvRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://hmac-partner.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'hmac_secret',
            secretEnvVar: 'AGY_PARTNER_SECRET_TEST',
          },
        });
        expect(hmacEnvRes.statusCode).toBe(200);
        const hmacEnvRaw = hmacEnvRes.body;
        const hmacEnvBody = hmacEnvRes.json() as PartnerLiveTestResponse;
        expect(hmacEnvBody.ok).toBe(true);
        expect(hmacEnvBody.keyCount).toBe(1);
        expect(hmacEnvRaw).not.toContain(secretValue);

        const hmacMapRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://hmac-partner.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'hmac_secret',
            secretEnvVar: 'JSON_MAP_PARTNER_SECRET',
          },
        });
        expect(hmacMapRes.statusCode).toBe(200);
        expect((hmacMapRes.json() as PartnerLiveTestResponse).ok).toBe(true);
        expect(hmacMapRes.body).not.toContain('json-map-secret-do-not-expose-12345');

        const hmacMissingRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: orgAdminHeaders,
          payload: {
            issuer: 'https://hmac-partner.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'hmac_secret',
            secretEnvVar: 'NONEXISTENT_PARTNER_SECRET_VAR',
          },
        });
        expect(hmacMissingRes.statusCode).toBe(200);
        const hmacMissingBody = hmacMissingRes.json() as PartnerLiveTestResponse;
        expect(hmacMissingBody.ok).toBe(false);
        expect(hmacMissingBody.keyCount).toBe(0);

        // RBAC: bu_admin blocked with 403
        const buDeniedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners/test',
          headers: buAdminHeaders,
          payload: {
            issuer: 'https://hmac-partner.example',
            audience: 'agy-budget-gateway',
            verificationMethod: 'hmac_secret',
            secretEnvVar: 'AGY_PARTNER_SECRET_TEST',
          },
        });
        expect(buDeniedRes.statusCode).toBe(403);
      } finally {
        await app.close();
      }
    });
  });

  // =========================================================================
  // 5. Multi-IdP User Lifecycle Business Logic & PostgreSQL Parity
  // =========================================================================

  describe('5. Multi-IdP User Lifecycle Business Logic (idp_sources, user_identities, policies & guards)', () => {
    const BOOTSTRAP_ORG_ID = 'org-enterprise';
    const BOOTSTRAP_BU_ENG = 'bu-engineering';
    const TEAM_A = 'team-platform';
    const TEAM_B = 'team-product';
    const ADMIN_EMAIL = 'admin@corp.example';
    const PRIMARY_GOOGLE_SOURCE_ID = 'idp-primary';
    const SECONDARY_ENTRA_SOURCE_ID = 'idp-entra-secondary';
    let savedEntraSecret: string | undefined;

    beforeEach(() => {
      savedEntraSecret = process.env.ENTRA_CLIENT_SECRET;
      process.env.ENTRA_CLIENT_SECRET = 'dual-idp-entra-secret';
    });

    afterEach(() => {
      if (savedEntraSecret === undefined) {
        delete process.env.ENTRA_CLIENT_SECRET;
      } else {
        process.env.ENTRA_CLIENT_SECRET = savedEntraSecret;
      }
    });

    async function setupDualIdpApp(
      prefix: string,
      dirState: MultiIdpDirectoryState,
      options: {
        googleRole?: 'developer' | 'team_manager' | 'bu_admin' | 'org_admin';
        entraRole?: 'developer' | 'team_manager' | 'bu_admin' | 'org_admin';
      } = {},
    ) {
      const dirSync = createMultiIdpDirectorySync(dirState, {
        gcpDirectoryCustomerId: 'C0CORP123',
        oidcClientSecret: 'dual-idp-entra-secret',
      });
      const built = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: makeTempDb(prefix),
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'bootstrap',
          idpProvider: 'gcp_cloud_identity',
          gcpDirectoryCustomerId: 'C0CORP123',
          oidcGcpDomain: 'corp.example',
          oidcClientSecret: 'dual-idp-entra-secret',
          bootstrapAdminEmail: ADMIN_EMAIL,
        },
        { idpDirectorySync: dirSync },
      );

      const adminHeaders = {
        'x-goog-authenticated-user-email': `accounts.google.com:${ADMIN_EMAIL}`,
      };

      // Configure Primary Google Cloud Identity (priority 10)
      const patchPrimaryRes = await built.app.inject({
        method: 'PATCH',
        url: `/api/v1/identity/sources/${PRIMARY_GOOGLE_SOURCE_ID}`,
        headers: adminHeaders,
        payload: {
          name: 'Google Cloud Identity (Primary)',
          priority: 10,
          isPrimary: true,
          enabled: true,
          gcpDomain: 'corp.example',
          gcpCustomerId: 'C0CORP123',
          autoOffboardEnabled: true,
          unmappedUserPolicy: 'deny',
        },
      });
      expect(patchPrimaryRes.statusCode).toBe(200);

      // Register Secondary Microsoft Entra ID (priority 20)
      const createEntraRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sources',
        headers: adminHeaders,
        payload: {
          sourceId: SECONDARY_ENTRA_SOURCE_ID,
          name: 'Microsoft Entra ID (Secondary)',
          provider: 'entra_id',
          enabled: true,
          isPrimary: false,
          priority: 20,
          entraTenantId: '11111111-2222-3333-4444-555555555555',
          entraClientId: '22222222-3333-4444-5555-666666666666',
          entraIssuerUrl:
            'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
          clientSecretRef: 'env:ENTRA_CLIENT_SECRET',
          autoOffboardEnabled: true,
          unmappedUserPolicy: 'deny',
        },
      });
      expect(createEntraRes.statusCode).toBe(201);

      // Map Primary Google group -> Team A
      const mapGoogleRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/mappings',
        headers: adminHeaders,
        payload: {
          sourceId: PRIMARY_GOOGLE_SOURCE_ID,
          idpProvider: 'gcp_cloud_identity',
          idpGroupId: 'team-a-leads@corp.example',
          idpGroupName: 'Google Team A Leads',
          orgId: BOOTSTRAP_ORG_ID,
          buId: BOOTSTRAP_BU_ENG,
          teamId: TEAM_A,
          assignedRole: options.googleRole ?? 'team_manager',
          priority: 10,
        },
      });
      expect(mapGoogleRes.statusCode).toBe(201);

      // Map Secondary Entra group -> Team B
      const mapEntraRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/mappings',
        headers: adminHeaders,
        payload: {
          sourceId: SECONDARY_ENTRA_SOURCE_ID,
          idpProvider: 'entra_id',
          idpGroupId: 'entra-team-b-grp',
          idpGroupName: 'Entra Team B Group',
          orgId: BOOTSTRAP_ORG_ID,
          buId: BOOTSTRAP_BU_ENG,
          teamId: TEAM_B,
          assignedRole: options.entraRole ?? 'developer',
          priority: 20,
        },
      });
      expect(mapEntraRes.statusCode).toBe(201);

      return {
        ...built,
        adminHeaders,
        entraMappingId: (mapEntraRes.json() as { mappingId: string }).mappingId,
      };
    }

    it('enforces 1 Person = 1 Canonical User, 2 linked user_identities, and 1 Budget Cap across Google (prio 10) + Entra (prio 20)', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/gcp-team-a',
            groupEmail: 'team-a-leads@corp.example',
            displayName: 'Google Team A Leads',
            members: [
              {
                email: 'alice@corp.example',
                displayName: 'Alice Mercer',
                subject: 'users/gcp-alice',
              },
            ],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-team-b-grp',
            displayName: 'Entra Team B Group',
            members: [
              {
                id: 'entra-oid-alice',
                email: 'alice@corp.example',
                displayName: 'Alice Mercer (Entra)',
                accountEnabled: true,
              },
            ],
          },
        ],
      };

      const { app, services, adminHeaders } = await setupDualIdpApp(
        'agy-multi-1person-',
        dirState,
      );

      try {
        const syncRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(syncRes.statusCode).toBe(200);
        const syncBody = syncRes.json() as SyncResponseBody;
        expect(syncBody.perSourceResults).toHaveLength(2);
        expect(syncBody.usersCreated).toBe(1);
        expect(syncBody.identitiesLinked).toBeGreaterThanOrEqual(1);

        // Exactly ONE canonical user for alice@corp.example
        const allUsers = await services.repo.listUsers();
        const aliceRows = allUsers.filter((u) => u.email === 'alice@corp.example');
        expect(aliceRows).toHaveLength(1);
        const alice = aliceRows[0];
        expect(alice.teamId).toBe(TEAM_A);
        expect(alice.role).toBe('team_manager');
        expect(alice.authoritativeSourceId).toBe(PRIMARY_GOOGLE_SOURCE_ID);

        // Exactly TWO user_identities rows linked to the SAME canonical user_id
        const idRes = await app.inject({
          method: 'GET',
          url: `/api/v1/identity/users/${alice.userId}/identities`,
          headers: adminHeaders,
        });
        expect(idRes.statusCode).toBe(200);
        const idBody = idRes.json() as UserIdentitiesResponseBody;
        expect(idBody.identities).toHaveLength(2);
        expect(idBody.identities.map((i) => i.idpProvider).sort()).toEqual([
          'entra_id',
          'gcp_cloud_identity',
        ]);
        expect(
          idBody.identities.find((i) => i.idpProvider === 'gcp_cloud_identity')?.isAuthoritative,
        ).toBe(true);
        expect(
          idBody.identities.find((i) => i.idpProvider === 'entra_id')?.isAuthoritative,
        ).toBe(false);

        // Exactly ONE user budget policy cap
        const policies = await services.repo.listBudgetPolicies();
        const alicePolicies = policies.filter(
          (p) => p.scopeType === 'user' && p.scopeId === alice.userId,
        );
        expect(alicePolicies).toHaveLength(1);

        // GET /api/v1/users reports linkedIdentitiesCount === 2 and both providers
        const usersRes = await app.inject({
          method: 'GET',
          url: '/api/v1/users?q=alice@corp.example',
          headers: adminHeaders,
        });
        expect(usersRes.statusCode).toBe(200);
        const usersBody = usersRes.json() as PaginatedUsersResponse;
        expect(usersBody.items).toHaveLength(1);
        expect(usersBody.items[0].linkedIdentitiesCount).toBe(2);
        expect(usersBody.items[0].linkedProviders?.slice().sort()).toEqual([
          'entra_id',
          'gcp_cloud_identity',
        ]);
        expect(usersBody.items[0].authoritativeSourceId).toBe(PRIMARY_GOOGLE_SOURCE_ID);

        // Unified status counts Alice as a multi-source user
        const statusRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/status',
          headers: adminHeaders,
        });
        expect(statusRes.statusCode).toBe(200);
        expect((statusRes.json() as IdpStatusSummary).directorySync.multiSourceUsersCount).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('enforces accountLinkingPolicy: strict_per_source blocks cross-source auto-linking and flags conflict, whereas verified_email links cleanly', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/gcp-team-a',
            groupEmail: 'team-a-leads@corp.example',
            displayName: 'Google Team A Leads',
            members: [
              {
                email: 'bob@corp.example',
                displayName: 'Bob Sterling',
                subject: 'users/gcp-bob',
              },
            ],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-team-b-grp',
            displayName: 'Entra Team B Group',
            members: [
              {
                id: 'entra-oid-bob',
                email: 'bob@corp.example',
                displayName: 'Bob Sterling',
                accountEnabled: true,
              },
            ],
          },
        ],
      };

      const { app, services, adminHeaders } = await setupDualIdpApp(
        'agy-multi-linking-',
        dirState,
      );

      try {
        // Set strict_per_source
        const policyRes = await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/policies',
          headers: adminHeaders,
          payload: { accountLinkingPolicy: 'strict_per_source' },
        });
        expect(policyRes.statusCode).toBe(200);

        const strictSync = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(strictSync.statusCode).toBe(200);
        const strictBody = strictSync.json() as SyncResponseBody;
        expect(strictBody.conflictsFlagged).toBeGreaterThanOrEqual(1);

        const bobStrict = await services.repo.getUserByEmail('bob@corp.example');
        expect(bobStrict).not.toBeNull();
        expect(bobStrict?.identityConflict).toBe(true);
        expect(bobStrict?.identityConflictDetail).toContain('strict_per_source_account_linking');

        // Secondary Entra identity MUST NOT be auto-linked under strict_per_source
        const strictIdentities = await services.repo.listUserIdentities(bobStrict!.userId);
        expect(strictIdentities).toHaveLength(1);
        expect(strictIdentities[0].idpProvider).toBe('gcp_cloud_identity');

        // Switch to verified_email -> secondary Entra links cleanly and conflict clears
        const relaxPolicyRes = await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/policies',
          headers: adminHeaders,
          payload: { accountLinkingPolicy: 'verified_email' },
        });
        expect(relaxPolicyRes.statusCode).toBe(200);

        const verifiedSync = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(verifiedSync.statusCode).toBe(200);

        const bobLinked = await services.repo.getUserByEmail('bob@corp.example');
        expect(bobLinked?.identityConflict).toBe(false);
        const linkedIdentities = await services.repo.listUserIdentities(bobLinked!.userId);
        expect(linkedIdentities).toHaveLength(2);
      } finally {
        await app.close();
      }
    });

    it('enforces multiIdpConflictPolicy across source_priority, highest_privilege, and manual_review + resolve-conflict', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/gcp-team-a',
            groupEmail: 'team-a-leads@corp.example',
            displayName: 'Google Team A Leads',
            members: [
              {
                email: 'alice@corp.example',
                displayName: 'Alice Mercer',
                subject: 'users/gcp-alice',
              },
            ],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-team-b-grp',
            displayName: 'Entra Team B Group',
            members: [
              {
                id: 'entra-oid-alice',
                email: 'alice@corp.example',
                displayName: 'Alice Mercer',
                accountEnabled: true,
              },
            ],
          },
        ],
      };

      const { app, services, adminHeaders, entraMappingId } = await setupDualIdpApp(
        'agy-multi-conflict-',
        dirState,
        { googleRole: 'team_manager', entraRole: 'developer' },
      );

      try {
        // 1. source_priority: Secondary Entra (developer / Team B) does NOT overwrite Primary Google (team_manager / Team A)
        await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/policies',
          headers: adminHeaders,
          payload: {
            accountLinkingPolicy: 'verified_email',
            multiIdpConflictPolicy: 'source_priority',
          },
        });
        const spRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(spRes.statusCode).toBe(200);

        const aliceSp = await services.repo.getUserByEmail('alice@corp.example');
        expect(aliceSp).not.toBeNull();
        expect(aliceSp?.role).toBe('team_manager');
        expect(aliceSp?.teamId).toBe(TEAM_A);
        expect(aliceSp?.identityConflict).toBe(false);

        // 2. highest_privilege: Secondary Entra (bu_admin / Team B) upgrades role to bu_admin while keeping Primary Google's Team A
        const patchMapRes = await app.inject({
          method: 'PATCH',
          url: `/api/v1/identity/mappings/${entraMappingId}`,
          headers: adminHeaders,
          payload: { assignedRole: 'bu_admin' },
        });
        expect(patchMapRes.statusCode).toBe(200);

        await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/policies',
          headers: adminHeaders,
          payload: { multiIdpConflictPolicy: 'highest_privilege' },
        });
        const hpRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(hpRes.statusCode).toBe(200);

        const aliceHp = await services.repo.getUserByEmail('alice@corp.example');
        expect(aliceHp?.role).toBe('bu_admin');
        expect(aliceHp?.teamId).toBe(TEAM_A);
        expect(aliceHp?.authoritativeSourceId).toBe(PRIMARY_GOOGLE_SOURCE_ID);
        expect(aliceHp?.identityConflict).toBe(false);

        // 3. manual_review: Flags identityConflict=true with detail; resolve-conflict resolves & clears cleanly
        await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/policies',
          headers: adminHeaders,
          payload: { multiIdpConflictPolicy: 'manual_review' },
        });
        const mrRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(mrRes.statusCode).toBe(200);
        expect((mrRes.json() as SyncResponseBody).conflictsFlagged).toBeGreaterThanOrEqual(1);

        const aliceConflict = await services.repo.getUserByEmail('alice@corp.example');
        expect(aliceConflict?.identityConflict).toBe(true);
        expect(aliceConflict?.identityConflictDetail).toContain('bu_admin/team-product');
        expect(aliceConflict?.role).toBe('team_manager');
        expect(aliceConflict?.teamId).toBe(TEAM_A);

        const resolveRes = await app.inject({
          method: 'POST',
          url: `/api/v1/identity/users/${aliceConflict!.userId}/resolve-conflict`,
          headers: adminHeaders,
          payload: {
            authoritativeSourceId: SECONDARY_ENTRA_SOURCE_ID,
            roleOverride: 'bu_admin',
            teamIdOverride: TEAM_B,
            note: 'Confirmed Entra BU Admin transfer to Product Engineering',
          },
        });
        expect(resolveRes.statusCode).toBe(200);
        const resolved = resolveRes.json() as ResolveConflictResponseBody;
        expect(resolved.identityConflict).toBe(false);
        expect(resolved.identityConflictDetail).toBeNull();
        expect(resolved.authoritativeSourceId).toBe(SECONDARY_ENTRA_SOURCE_ID);
        expect(resolved.user.role).toBe('bu_admin');
        expect(resolved.user.teamId).toBe(TEAM_B);
        expect(
          resolved.identities.find((i) => i.sourceId === SECONDARY_ENTRA_SOURCE_ID)
            ?.isAuthoritative,
        ).toBe(true);
        expect(
          resolved.identities.find((i) => i.sourceId === PRIMARY_GOOGLE_SOURCE_ID)
            ?.isAuthoritative,
        ).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('performs safe cross-source offboarding: secondary removal unlinks only, primary disable or all-sources absence offboards & revokes keys/devices, admin suspension preserved', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/gcp-team-a',
            groupEmail: 'team-a-leads@corp.example',
            displayName: 'Google Team A Leads',
            members: [
              {
                email: 'alice@corp.example',
                displayName: 'Alice Mercer',
                subject: 'users/gcp-alice',
              },
              {
                email: 'carol@corp.example',
                displayName: 'Carol Nguyen',
                subject: 'users/gcp-carol',
              },
              {
                email: 'dave@corp.example',
                displayName: 'Dave Park',
                subject: 'users/gcp-dave',
              },
            ],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-team-b-grp',
            displayName: 'Entra Team B Group',
            members: [
              {
                id: 'entra-oid-alice',
                email: 'alice@corp.example',
                displayName: 'Alice Mercer',
                accountEnabled: true,
              },
              {
                id: 'entra-oid-carol',
                email: 'carol@corp.example',
                displayName: 'Carol Nguyen',
                accountEnabled: true,
              },
              {
                id: 'entra-oid-dave',
                email: 'dave@corp.example',
                displayName: 'Dave Park',
                accountEnabled: true,
              },
            ],
          },
        ],
      };

      const { app, services, adminHeaders } = await setupDualIdpApp(
        'agy-multi-offboard-',
        dirState,
      );

      async function provisionKeyAndDevice(userId: string, label: string) {
        await services.repo.createIssuedKey({
          userId,
          keyPrefix: `sk-agy-${label}-0001`,
          litellmKeyHash: crypto
            .createHash('sha256')
            .update(`raw-key-${label}-${userId}`)
            .digest('hex'),
          keyAlias: `${label}-workstation`,
          authPhase: 'phase1_portal',
          expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        });
        await services.repo.createEnrolledDevice({
          deviceId: `dev-${label}`,
          userId,
          deviceName: `${label} MacBook`,
          os: 'macos',
          arch: 'arm64',
          clientVersion: '1.2.0',
          publicJwkJson: JSON.stringify({
            kty: 'EC',
            crv: 'P-256',
            x: 'a'.repeat(43),
            y: 'b'.repeat(43),
          }),
          jwkThumbprint: `jkt-${label}`,
          refreshTokenHash: crypto
            .createHash('sha256')
            .update(`refresh-${label}-${userId}`)
            .digest('hex'),
          refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        });
      }

      try {
        // Initial multi-source sync provisions Alice, Carol, Dave with 2 identities each
        const initSync = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(initSync.statusCode).toBe(200);

        const alice = (await services.repo.getUserByEmail('alice@corp.example'))!;
        const carol = (await services.repo.getUserByEmail('carol@corp.example'))!;
        const dave = (await services.repo.getUserByEmail('dave@corp.example'))!;
        expect(alice).toBeTruthy();
        expect(carol).toBeTruthy();
        expect(dave).toBeTruthy();

        await provisionKeyAndDevice(alice.userId, 'alice');
        await provisionKeyAndDevice(dave.userId, 'dave');

        // A. Remove Alice from Secondary Entra ONLY while still active in Primary Google
        dirState.entraGroups[0].members = dirState.entraGroups[0].members.filter(
          (m) => m.email !== 'alice@corp.example',
        );

        const secRemoveRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(secRemoveRes.statusCode).toBe(200);
        const secRemoveBody = secRemoveRes.json() as SyncResponseBody;
        expect(secRemoveBody.secondaryIdentitiesUnlinked).toBeGreaterThanOrEqual(1);
        expect(secRemoveBody.usersOffboarded).toBe(0);

        // Alice stays active with keys & DPoP devices intact; ONLY Entra identity is unlinked
        const aliceAfterSecRemove = (await services.repo.getUser(alice.userId))!;
        expect(aliceAfterSecRemove.status).toBe('active');
        const aliceIdsAfterSec = await services.repo.listUserIdentities(alice.userId);
        expect(
          aliceIdsAfterSec.find((i) => i.sourceId === SECONDARY_ENTRA_SOURCE_ID)?.status,
        ).toBe('unlinked');
        expect(
          aliceIdsAfterSec.find((i) => i.sourceId === PRIMARY_GOOGLE_SOURCE_ID)?.status,
        ).toBe('active');
        expect(
          await services.repo.listIssuedKeys({ userId: alice.userId, activeOnly: true }),
        ).toHaveLength(1);
        expect(await services.repo.listActiveDevicesForUser(alice.userId)).toHaveLength(1);

        // B. Explicitly disable Alice in Primary Google -> immediate offboard + key/device revocation
        dirState.entraGroups[0].members.push({
          id: 'entra-oid-alice',
          email: 'alice@corp.example',
          displayName: 'Alice Mercer',
          accountEnabled: true,
        });
        // Re-link Entra first so Alice has both active identities before Google disablement
        await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });

        dirState.googleSuspendedEmails.add('alice@corp.example');
        const googleDisableRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(googleDisableRes.statusCode).toBe(200);
        expect(
          (googleDisableRes.json() as SyncResponseBody).usersOffboarded,
        ).toBeGreaterThanOrEqual(1);

        const aliceAfterDisable = (await services.repo.getUser(alice.userId))!;
        expect(aliceAfterDisable.status).toBe('offboarded');
        expect(
          await services.repo.listIssuedKeys({ userId: alice.userId, activeOnly: true }),
        ).toHaveLength(0);
        expect(await services.repo.listActiveDevicesForUser(alice.userId)).toHaveLength(0);
        const aliceIdsAfterDisable = await services.repo.listUserIdentities(alice.userId);
        expect(
          aliceIdsAfterDisable.find((i) => i.sourceId === PRIMARY_GOOGLE_SOURCE_ID)?.status,
        ).toBe('disabled_in_idp');

        // C. Under all_sources_absent: removing Dave from Google keeps Dave active (Entra promoted),
        //    then removing Dave from Entra too offboards Dave & revokes keys/devices
        await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/policies',
          headers: adminHeaders,
          payload: { crossSourceOffboardPolicy: 'all_sources_absent' },
        });
        dirState.googleGroups[0].members = dirState.googleGroups[0].members.filter(
          (m) => m.email !== 'dave@corp.example',
        );
        const daveOneAbsentRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(daveOneAbsentRes.statusCode).toBe(200);

        const daveMid = (await services.repo.getUser(dave.userId))!;
        expect(daveMid.status).toBe('active');
        expect(daveMid.authoritativeSourceId).toBe(SECONDARY_ENTRA_SOURCE_ID);
        expect(
          await services.repo.listIssuedKeys({ userId: dave.userId, activeOnly: true }),
        ).toHaveLength(1);
        expect(await services.repo.listActiveDevicesForUser(dave.userId)).toHaveLength(1);

        // Now remove Dave from Entra as well -> absent from ALL sources -> offboarded & revoked
        dirState.entraGroups[0].members = dirState.entraGroups[0].members.filter(
          (m) => m.email !== 'dave@corp.example',
        );
        const daveAllAbsentRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(daveAllAbsentRes.statusCode).toBe(200);
        const daveAfterAllAbsent = (await services.repo.getUser(dave.userId))!;
        expect(daveAfterAllAbsent.status).toBe('offboarded');
        expect(
          await services.repo.listIssuedKeys({ userId: dave.userId, activeOnly: true }),
        ).toHaveLength(0);
        expect(await services.repo.listActiveDevicesForUser(dave.userId)).toHaveLength(0);

        // D. Admin-initiated suspension (statusSource='admin') is NEVER reactivated by either IdP source
        const adminSuspendRes = await app.inject({
          method: 'POST',
          url: `/api/v1/identity/users/${carol.userId}/revoke`,
          headers: adminHeaders,
          payload: { offboard: false, reason: 'incident_investigation_hold' },
        });
        expect(adminSuspendRes.statusCode).toBe(200);

        // Carol is still active & enabled in BOTH Google and Entra; re-sync must preserve admin suspension
        const preserveDryRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync?dryRun=true',
          headers: adminHeaders,
          payload: {},
        });
        expect(preserveDryRes.statusCode).toBe(200);
        expect(
          (preserveDryRes.json() as SyncResponseBody).plannedActions?.some(
            (a) => a.email === 'carol@corp.example' && a.action === 'skip_admin_suspended',
          ),
        ).toBe(true);

        const preserveLiveRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(preserveLiveRes.statusCode).toBe(200);

        const carolAfterSync = (await services.repo.getUser(carol.userId))!;
        expect(carolAfterSync.status).toBe('suspended');
        expect(carolAfterSync.statusSource).toBe('admin');
      } finally {
        await app.close();
      }
    });

    it('enforces Last Source (409) and Last Identity (409) deletion/unlink guards', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/gcp-team-a',
            groupEmail: 'team-a-leads@corp.example',
            displayName: 'Google Team A Leads',
            members: [
              {
                email: 'alice@corp.example',
                displayName: 'Alice Mercer',
                subject: 'users/gcp-alice',
              },
            ],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-team-b-grp',
            displayName: 'Entra Team B Group',
            members: [
              {
                id: 'entra-oid-alice',
                email: 'alice@corp.example',
                displayName: 'Alice Mercer',
                accountEnabled: true,
              },
            ],
          },
        ],
      };

      const { app, services, adminHeaders } = await setupDualIdpApp(
        'agy-multi-guards-',
        dirState,
      );

      try {
        await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        const alice = (await services.repo.getUserByEmail('alice@corp.example'))!;
        const identities = await services.repo.listUserIdentities(alice.userId);
        expect(identities).toHaveLength(2);

        const entraIdentity = identities.find((i) => i.sourceId === SECONDARY_ENTRA_SOURCE_ID)!;
        const googleIdentity = identities.find((i) => i.sourceId === PRIMARY_GOOGLE_SOURCE_ID)!;

        // Unlinking secondary Entra identity succeeds while Google remains active
        const unlinkFirst = await app.inject({
          method: 'POST',
          url: `/api/v1/identity/users/${alice.userId}/unlink-identity/${entraIdentity.identityId}`,
          headers: adminHeaders,
          payload: {},
        });
        expect(unlinkFirst.statusCode).toBe(200);
        expect((unlinkFirst.json() as UnlinkIdentityResponseBody).unlinked).toBe(true);

        // Attempting to unlink the last remaining active Google identity returns 409
        const unlinkLast = await app.inject({
          method: 'POST',
          url: `/api/v1/identity/users/${alice.userId}/unlink-identity/${googleIdentity.identityId}`,
          headers: adminHeaders,
          payload: {},
        });
        expect(unlinkLast.statusCode).toBe(409);
        expect((unlinkLast.json() as { code: string }).code).toBe('LAST_IDENTITY_PROTECTED');

        // Deleting secondary source succeeds when 2 sources exist
        const deleteSecondary = await app.inject({
          method: 'DELETE',
          url: `/api/v1/identity/sources/${SECONDARY_ENTRA_SOURCE_ID}`,
          headers: adminHeaders,
        });
        expect(deleteSecondary.statusCode).toBe(200);

        // Attempting to delete the final remaining IdP source returns 409
        const deleteLast = await app.inject({
          method: 'DELETE',
          url: `/api/v1/identity/sources/${PRIMARY_GOOGLE_SOURCE_ID}`,
          headers: adminHeaders,
        });
        expect(deleteLast.statusCode).toBe(409);
        expect((deleteLast.json() as { code: string }).code).toBe('LAST_IDP_SOURCE_PROTECTED');

        const remainingSources = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/sources',
          headers: adminHeaders,
        });
        expect(remainingSources.statusCode).toBe(200);
        expect(
          (remainingSources.json() as { sources: IdpSourceConfig[] }).sources.map(
            (s) => s.sourceId,
          ),
        ).toEqual([PRIMARY_GOOGLE_SOURCE_ID]);
      } finally {
        await app.close();
      }
    });

    it('filters paginated GET /api/v1/users cleanly by sourceId, idpProvider, and hasConflict=true', async () => {
      const dirState: MultiIdpDirectoryState = {
        googleGroups: [
          {
            resourceName: 'groups/gcp-team-a',
            groupEmail: 'team-a-leads@corp.example',
            displayName: 'Google Team A Leads',
            members: [
              {
                email: 'alice@corp.example',
                displayName: 'Alice Dual',
                subject: 'users/gcp-alice',
              },
              {
                email: 'googleonly@corp.example',
                displayName: 'Grace Google',
                subject: 'users/gcp-grace',
              },
              {
                email: 'conflict@corp.example',
                displayName: 'Connor Conflict',
                subject: 'users/gcp-connor',
              },
            ],
          },
        ],
        googleSuspendedEmails: new Set(),
        entraGroups: [
          {
            groupId: 'entra-team-b-grp',
            displayName: 'Entra Team B Group',
            members: [
              {
                id: 'entra-oid-alice',
                email: 'alice@corp.example',
                displayName: 'Alice Dual',
                accountEnabled: true,
              },
              {
                id: 'entra-oid-only',
                email: 'entraonly@corp.example',
                displayName: 'Evan Entra',
                accountEnabled: true,
              },
            ],
          },
        ],
      };

      const { app, services, adminHeaders } = await setupDualIdpApp(
        'agy-multi-users-filter-',
        dirState,
      );

      try {
        // Initial sync links Alice (both), Grace (Google only), Connor (Google only), Evan (Entra only)
        const sync1 = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(sync1.statusCode).toBe(200);

        // Now add Connor to Entra under strict_per_source so ONLY Connor has identityConflict=true
        await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/policies',
          headers: adminHeaders,
          payload: { accountLinkingPolicy: 'strict_per_source' },
        });
        dirState.entraGroups[0].members.push({
          id: 'entra-oid-connor',
          email: 'conflict@corp.example',
          displayName: 'Connor Conflict',
          accountEnabled: true,
        });
        const sync2 = await app.inject({
          method: 'POST',
          url: `/api/v1/identity/sources/${SECONDARY_ENTRA_SOURCE_ID}/sync`,
          headers: adminHeaders,
          payload: {},
        });
        expect(sync2.statusCode).toBe(200);
        expect(
          (await services.repo.getUserByEmail('conflict@corp.example'))?.identityConflict,
        ).toBe(true);

        // Filter by sourceId=idp-entra-secondary
        const byEntraSource = await app.inject({
          method: 'GET',
          url: `/api/v1/users?sourceId=${SECONDARY_ENTRA_SOURCE_ID}`,
          headers: adminHeaders,
        });
        expect(byEntraSource.statusCode).toBe(200);
        const entraSourceEmails = (byEntraSource.json() as PaginatedUsersResponse).items
          .map((u) => u.email)
          .sort();
        expect(entraSourceEmails).toEqual(['alice@corp.example', 'entraonly@corp.example']);

        // Filter by sourceId=idp-primary
        const byGoogleSource = await app.inject({
          method: 'GET',
          url: `/api/v1/users?sourceId=${PRIMARY_GOOGLE_SOURCE_ID}`,
          headers: adminHeaders,
        });
        expect(byGoogleSource.statusCode).toBe(200);
        const googleSourceEmails = (byGoogleSource.json() as PaginatedUsersResponse).items.map(
          (u) => u.email,
        );
        expect(googleSourceEmails).toContain('alice@corp.example');
        expect(googleSourceEmails).toContain('googleonly@corp.example');
        expect(googleSourceEmails).toContain('conflict@corp.example');
        expect(googleSourceEmails).not.toContain('entraonly@corp.example');

        // Filter by idpProvider=entra_id
        const byEntraProvider = await app.inject({
          method: 'GET',
          url: '/api/v1/users?idpProvider=entra_id',
          headers: adminHeaders,
        });
        expect(byEntraProvider.statusCode).toBe(200);
        expect(
          (byEntraProvider.json() as PaginatedUsersResponse).items
            .map((u) => u.email)
            .sort(),
        ).toEqual(['alice@corp.example', 'entraonly@corp.example']);

        // Filter by idpProvider=gcp_cloud_identity
        const byGcpProvider = await app.inject({
          method: 'GET',
          url: '/api/v1/users?idpProvider=gcp_cloud_identity',
          headers: adminHeaders,
        });
        expect(byGcpProvider.statusCode).toBe(200);
        const gcpEmails = (byGcpProvider.json() as PaginatedUsersResponse).items.map(
          (u) => u.email,
        );
        expect(gcpEmails).toContain('alice@corp.example');
        expect(gcpEmails).toContain('googleonly@corp.example');
        expect(gcpEmails).not.toContain('entraonly@corp.example');

        // Filter by hasConflict=true
        const byConflict = await app.inject({
          method: 'GET',
          url: '/api/v1/users?hasConflict=true',
          headers: adminHeaders,
        });
        expect(byConflict.statusCode).toBe(200);
        const conflictBody = byConflict.json() as PaginatedUsersResponse;
        expect(conflictBody.total).toBe(1);
        expect(conflictBody.items.map((u) => u.email)).toEqual(['conflict@corp.example']);
        expect(conflictBody.items[0].identityConflict).toBe(true);

        // Filter by hasConflict=false excludes conflict@corp.example
        const withoutConflict = await app.inject({
          method: 'GET',
          url: '/api/v1/users?hasConflict=false',
          headers: adminHeaders,
        });
        expect(withoutConflict.statusCode).toBe(200);
        expect(
          (withoutConflict.json() as PaginatedUsersResponse).items.map((u) => u.email),
        ).not.toContain('conflict@corp.example');
      } finally {
        await app.close();
      }
    });

    it('verifies static PostgreSQL schema migration parity in apps/api/src/db/pgRepository.ts', () => {
      const pgRepoPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../db/pgRepository.ts',
      );
      const source = fs.readFileSync(pgRepoPath, 'utf8');

      const requiredTokens = [
        'idp_sources',
        'user_identities',
        'last_live_test_at',
        'account_linking_policy',
        'multi_idp_conflict_policy',
        'cross_source_offboard_policy',
        'authoritative_source_id',
      ] as const;

      for (const token of requiredTokens) {
        expect(source).toContain(token);
      }

      // Confirm tables & columns are created idempotently in DDL
      expect(source).toContain('CREATE TABLE IF NOT EXISTS idp_sources');
      expect(source).toContain('CREATE TABLE IF NOT EXISTS user_identities');
      expect(source).toContain('ALTER TABLE users ADD COLUMN IF NOT EXISTS authoritative_source_id');
      expect(source).toContain('ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_live_test_at');
      expect(source).toContain(
        'ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS account_linking_policy',
      );
      expect(source).toContain(
        'ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS multi_idp_conflict_policy',
      );
      expect(source).toContain(
        'ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS cross_source_offboard_policy',
      );
    });
  });
});
