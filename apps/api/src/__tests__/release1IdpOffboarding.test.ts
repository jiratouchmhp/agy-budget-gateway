import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdpConfig, IdpSourceConfig } from '@agy/shared';
import { loadConfig } from '../config.js';
import { IdpDirectoryReadError, runIdpSyncJob } from '../idpSyncJob.js';
import { buildApp, type BuiltApp } from '../server.js';
import { BudgetEngine } from '../services/budgetEngine.js';
import { MAX_AUTO_OFFBOARD_PER_RUN } from '../services/idpAdapter.js';
import {
  IDP_AUTO_SYNC_LOCK_JOB,
  IDP_SYNC_JOB_LOCK_TTL_SECONDS,
  MAX_UNSYNCED_DEVICE_AGE_DAYS,
  providerSupportsAutoOffboarding,
} from '../services/idpAutoSyncScheduler.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import { buildIdpStatusSummary } from '../services/idpLiveTest.js';
import { getAccessItemDetail, listAccessItems } from '../services/inbox/access.js';
import { loadSharedContext } from '../services/inbox/context.js';
import type { FetchImpl } from '../services/litellmClient.js';

const tempDirs: string[] = [];
const openApps: BuiltApp[] = [];

function makeTempDb(prefix = 'agy-r1-idp-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeBaseIdpConfig(overrides: Partial<IdpConfig> = {}): IdpConfig {
  return {
    activeProvider: 'standalone_local',
    entraTenantId: '',
    entraClientId: '',
    entraIssuerUrl: '',
    gcpClientId: '',
    gcpDomain: '',
    gcpCustomerId: '',
    oidcIssuerUrl: '',
    oidcClientId: '',
    oidcGroupsClaim: 'groups',
    unmappedUserPolicy: 'jit_default_team',
    roleManagementMode: 'platform_managed',
    defaultTeamId: 'team-1',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: false,
    syncIntervalMinutes: 15,
    lastSyncAt: null,
    autoOffboardEnabled: true,
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeSource(overrides: Partial<IdpSourceConfig> = {}): IdpSourceConfig {
  return {
    sourceId: 'src-1',
    name: 'Corporate IdP',
    provider: 'entra_id',
    enabled: true,
    isPrimary: true,
    priority: 10,
    allowedDomains: [],
    entraTenantId: 'tenant-1',
    entraClientId: 'client-1',
    entraIssuerUrl: '',
    gcpClientId: '',
    gcpDomain: '',
    gcpCustomerId: '',
    oidcIssuerUrl: '',
    oidcClientId: '',
    oidcGroupsClaim: 'groups',
    oidcScopes: '',
    oidcAcrValues: '',
    oidcCitizenIdClaim: '',
    allowLocalSelfRegistration: false,
    unmappedUserPolicy: 'jit_default_team',
    roleManagementMode: 'platform_managed',
    defaultTeamId: 'team-1',
    syncIntervalMinutes: 15,
    autoOffboardEnabled: true,
    lastLiveTestAt: null,
    lastLiveTestStatus: null,
    lastLiveTestSummary: null,
    lastSyncAt: null,
    lastSyncMode: null,
    lastSyncGroupsDiscovered: null,
    lastOffboardSkippedReason: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

async function createEntraApp(
  fetchImpl: FetchImpl,
  extraOptions: {
    sleep?: (ms: number) => Promise<void>;
    retryBaseDelayMs?: number;
    sqlitePath?: string;
    roleManagementMode?: 'platform_managed' | 'idp_group_mapped';
  } = {},
): Promise<{ built: BuiltApp; sqlitePath: string }> {
  const sqlitePath = extraOptions.sqlitePath ?? makeTempDb();
  const dir = path.dirname(sqlitePath);
  const cfg = loadConfig({
    nodeEnv: 'test',
    logLevel: 'silent',
    authMode: 'dev_open',
    seedMode: 'bootstrap',
    databaseUrl: '',
    sqlitePath,
    redisUrl: '',
    litellmInternalUrl: '',
    oidcClientSecret: 'test-entra-secret',
    webDistDir: path.join(dir, 'no-web'),
  });
  const dirSync = new IdpDirectorySyncService(cfg, {
    fetchImpl,
    sleep: extraOptions.sleep ?? (async () => {}),
    retryBaseDelayMs: extraOptions.retryBaseDelayMs ?? 0,
  });
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      databaseUrl: '',
      sqlitePath,
      redisUrl: '',
      litellmInternalUrl: '',
      oidcClientSecret: 'test-entra-secret',
      webDistDir: path.join(dir, 'no-web'),
    },
    { idpDirectorySync: dirSync },
  );
  openApps.push(built);
  await built.services.repo.upsertIdpConfig({
    activeProvider: 'entra_id',
    entraTenantId: '11111111-2222-3333-4444-555555555555',
    entraClientId: 'client-entra-1',
    roleManagementMode: extraOptions.roleManagementMode ?? 'platform_managed',
    unmappedUserPolicy:
      extraOptions.roleManagementMode === 'idp_group_mapped' ? 'deny' : 'jit_default_team',
    autoOffboardEnabled: true,
    syncIntervalMinutes: 15,
  });
  return { built, sqlitePath };
}

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.OKTA_API_TOKEN;
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) await app.app.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Release 1 IdP Directory Sync & Offboarding', () => {
  it('Item #10: offboards leavers BEFORE creating/updating active users and skips redundant writes for unchanged users', async () => {
    let members = Array.from({ length: 10 }, (_, i) => ({
      id: `oid-${i}`,
      mail: `dev${i}@example.com`,
      displayName: `Developer ${i}`,
      accountEnabled: true,
    }));

    const mockFetch: FetchImpl = async (input) => {
      const url = urlOf(input);
      if (url.includes('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      if (url.includes('/v1.0/users')) {
        return jsonResponse({ value: members });
      }
      return jsonResponse({}, 404);
    };

    const { built } = await createEntraApp(mockFetch);
    const { repo, idpAdapter, litellmClient, budgetEngine, config, idpDirectorySync } =
      built.services;

    const first = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
      { syncAllSources: true },
    );
    expect(first.usersCreated).toBe(10);

    // Second run: disable dev0, remove dev1 (2 of 10 = 20% <= 25%), rename dev2, add dev10, leave dev3..dev9 unchanged.
    const dev0 = (await repo.getUserByEmail('dev0@example.com'))!;
    const dev1 = (await repo.getUserByEmail('dev1@example.com'))!;
    const dev2 = (await repo.getUserByEmail('dev2@example.com'))!;

    members = [
      { id: 'oid-0', mail: 'dev0@example.com', displayName: 'Developer 0', accountEnabled: false },
      { id: 'oid-2', mail: 'dev2@example.com', displayName: 'Developer Two', accountEnabled: true },
      ...members.slice(3),
      { id: 'oid-10', mail: 'dev10@example.com', displayName: 'Developer 10', accountEnabled: true },
    ];

    const writeEvents: string[] = [];
    const origUpdateUser = repo.updateUser.bind(repo);
    const updateUserSpy = vi.spyOn(repo, 'updateUser').mockImplementation(async (userId, patch) => {
      writeEvents.push(`update:${userId}:${patch.status ?? 'fields'}`);
      return origUpdateUser(userId, patch);
    });
    const origCreateUser = repo.createUser.bind(repo);
    vi.spyOn(repo, 'createUser').mockImplementation(async (input) => {
      writeEvents.push(`create:${input.email}`);
      return origCreateUser(input);
    });
    const upsertIdentitySpy = vi.spyOn(repo, 'upsertUserIdentity');
    const getBudgetPolicySpy = vi.spyOn(repo, 'getBudgetPolicy');

    const second = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
      { syncAllSources: true },
    );
    expect(second.usersOffboarded).toBe(2);
    expect(second.usersCreated).toBe(1);
    expect(second.usersUpdated).toBe(3); // 2 offboarded + 1 renamed

    // Both leavers (disabled dev0 and absent dev1) were offboarded BEFORE dev2 update or dev10 create
    const offboard0Idx = writeEvents.findIndex((e) => e === `update:${dev0.userId}:offboarded`);
    const offboard1Idx = writeEvents.findIndex((e) => e === `update:${dev1.userId}:offboarded`);
    const rename2Idx = writeEvents.findIndex((e) => e.startsWith(`update:${dev2.userId}:`));
    const create10Idx = writeEvents.findIndex((e) => e === 'create:dev10@example.com');
    expect(offboard0Idx).toBeGreaterThanOrEqual(0);
    expect(offboard1Idx).toBeGreaterThanOrEqual(0);
    expect(rename2Idx).toBeGreaterThan(Math.max(offboard0Idx, offboard1Idx));
    expect(create10Idx).toBeGreaterThan(Math.max(offboard0Idx, offboard1Idx));

    // Only dev10 triggered upsertUserIdentity; dev2..dev9 had unchanged identities and policies
    expect(upsertIdentitySpy).toHaveBeenCalledTimes(1);
    const dev10 = (await repo.getUserByEmail('dev10@example.com'))!;
    const userPolicyLookups = getBudgetPolicySpy.mock.calls.filter(
      ([scopeType]) => scopeType === 'user',
    );
    expect(userPolicyLookups.every(([, scopeId]) => scopeId === dev10.userId)).toBe(true);

    // Third run: nothing changed -> 0 per-user updateUser / upsertUserIdentity / getBudgetPolicy calls
    updateUserSpy.mockClear();
    upsertIdentitySpy.mockClear();
    getBudgetPolicySpy.mockClear();
    const third = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
      { syncAllSources: true },
    );
    expect(third.usersUpdated).toBe(0);
    expect(updateUserSpy).not.toHaveBeenCalled();
    expect(upsertIdentitySpy).not.toHaveBeenCalled();
    expect(getBudgetPolicySpy).not.toHaveBeenCalled();
  });

  it('Item #10: skips redundant syncIdpGroupSecondaryMemberships calls for unchanged users in group-mapped mode', async () => {
    const members = [
      { id: 'oid-a', mail: 'alice@example.com', displayName: 'Alice', accountEnabled: true },
      { id: 'oid-b', mail: 'bob@example.com', displayName: 'Bob', accountEnabled: true },
    ];
    const mockFetch: FetchImpl = async (input) => {
      const url = urlOf(input);
      if (url.includes('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      if (url.includes('/groups/grp-1/transitiveMembers')) {
        return jsonResponse({ value: members });
      }
      return jsonResponse({}, 404);
    };

    const { built } = await createEntraApp(mockFetch, { roleManagementMode: 'idp_group_mapped' });
    const { repo, idpAdapter, litellmClient, budgetEngine, config, idpDirectorySync } =
      built.services;
    const team = (await repo.listTeams())[0]!;
    await repo.createIdpGroupMapping({
      idpProvider: 'entra_id',
      idpGroupId: 'grp-1',
      idpGroupName: 'Core Team',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      assignedRole: 'developer',
      priority: 10,
    });

    await idpAdapter.runDirectorySync(repo, litellmClient, budgetEngine, config, idpDirectorySync);

    const updateUserSpy = vi.spyOn(repo, 'updateUser');
    const upsertIdentitySpy = vi.spyOn(repo, 'upsertUserIdentity');
    const syncSecSpy = vi.spyOn(repo, 'syncIdpGroupSecondaryMemberships');

    await idpAdapter.runDirectorySync(repo, litellmClient, budgetEngine, config, idpDirectorySync);
    expect(updateUserSpy).not.toHaveBeenCalled();
    expect(upsertIdentitySpy).not.toHaveBeenCalled();
    expect(syncSecSpy).not.toHaveBeenCalled();
  });

  it('Item #10: runIdpSyncJob acquires and releases the shared idp_auto_sync lock and skips when locked', async () => {
    const { sqlitePath } = await createEntraApp(async () => jsonResponse({}, 500));
    const dir = path.dirname(sqlitePath);

    const lockSpy = vi
      .spyOn(BudgetEngine.prototype, 'acquireDistributedLock')
      .mockResolvedValueOnce({ acquired: false, token: null });
    const releaseSpy = vi.spyOn(BudgetEngine.prototype, 'releaseDistributedLock');

    const skipped = await runIdpSyncJob(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath,
        redisUrl: '',
        litellmInternalUrl: '',
        webDistDir: path.join(dir, 'no-web'),
      },
      { fetchImpl: async () => { throw new Error('must not call fetch when locked'); } },
    );

    expect(lockSpy).toHaveBeenCalledWith(IDP_AUTO_SYNC_LOCK_JOB, IDP_SYNC_JOB_LOCK_TTL_SECONDS, {
      failClosed: true,
    });
    expect(skipped.skippedDueToLock).toBe(true);
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  it('Item #11: HTTP 404 on one mapped group pauses absent-offboarding only for that group, offboards disabled users, and avoids false truncation warning', async () => {
    let deleteGroup2 = false;
    let disableHealthy0 = false;
    let removeHealthy1 = false;

    const makeUsers = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `oid-${prefix}-${i}`,
        mail: `${prefix}${i}@example.com`,
        displayName: `${prefix} ${i}`,
        accountEnabled: !(prefix === 'h' && i === 0 && disableHealthy0),
      })).filter((u) => !(removeHealthy1 && u.mail === 'h1@example.com'));

    const mockFetch: FetchImpl = async (input) => {
      const url = urlOf(input);
      if (url.includes('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      if (url.includes('/groups/grp-healthy/transitiveMembers')) {
        return jsonResponse({ value: makeUsers('h', 8) });
      }
      if (url.includes('/groups/grp-legacy/transitiveMembers')) {
        if (deleteGroup2) return jsonResponse({ error: { code: 'ResourceNotFound' } }, 404);
        return jsonResponse({ value: makeUsers('l', 2) });
      }
      return jsonResponse({}, 404);
    };

    const { built } = await createEntraApp(mockFetch, { roleManagementMode: 'idp_group_mapped' });
    const { repo, idpAdapter, litellmClient, budgetEngine, config, idpDirectorySync } =
      built.services;
    const team = (await repo.listTeams())[0]!;
    await repo.createIdpGroupMapping({
      idpProvider: 'entra_id',
      idpGroupId: 'grp-healthy',
      idpGroupName: 'Healthy Team',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      assignedRole: 'developer',
      priority: 10,
    });
    await repo.createIdpGroupMapping({
      idpProvider: 'entra_id',
      idpGroupId: 'grp-legacy',
      idpGroupName: 'Legacy Team',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      assignedRole: 'developer',
      priority: 20,
    });

    await idpAdapter.runDirectorySync(repo, litellmClient, budgetEngine, config, idpDirectorySync);

    deleteGroup2 = true;
    disableHealthy0 = true;
    removeHealthy1 = true;

    const res = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
    );
    expect(res.truncated).toBe(false);
    expect(res.warning ?? '').not.toMatch(/pagination cap/i);
    expect(res.missingGroups).toEqual([
      { groupId: 'grp-legacy', groupName: 'Legacy Team', status: 404 },
    ]);
    expect(res.offboardSkippedReason).toContain('Legacy Team');
    expect(res.offboardSkippedReason).toContain('grp-legacy');
    expect(res.offboardSkippedReason).toContain('HTTP 404');

    // Disabled user (h0) and user who left healthy group (h1) are BOTH offboarded (2/10 = 20%)
    expect((await repo.getUserByEmail('h0@example.com'))?.status).toBe('offboarded');
    expect((await repo.getUserByEmail('h1@example.com'))?.status).toBe('offboarded');
    // Users in deleted 404 group stay active until admin confirms
    expect((await repo.getUserByEmail('l0@example.com'))?.status).toBe('active');
    expect((await repo.getUserByEmail('l1@example.com'))?.status).toBe('active');

    // Surfaced in Inbox and status summary
    const ctx = await loadSharedContext(built.services);
    const inboxItems = await listAccessItems(built.services, ctx);
    const idpInbox = inboxItems.find((i) => i.id.startsWith('access:idp:'));
    expect(idpInbox?.title).toContain('Mapped group could not be found');
    expect(idpInbox?.detail).toContain('Legacy Team');

    const status = await buildIdpStatusSummary(built.services);
    expect(status.overallStatus).toBe('action_required');
    expect(status.statusHeadline).toContain('could not be found');

    // Passing forceOffboard=true offboards the remaining members of the deleted group
    const forced = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
      { forceOffboard: true },
    );
    expect(forced.usersOffboarded).toBe(2);
    expect((await repo.getUserByEmail('l0@example.com'))?.status).toBe('offboarded');
  });

  it('Item #11: transient HTTP 500 on one group pauses absent-offboarding but still offboards disabled users', async () => {
    let failGroup2 = false;
    let disableH0 = false;
    let removeH1 = false;

    const mockFetch: FetchImpl = async (input) => {
      const url = urlOf(input);
      if (url.includes('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      if (url.includes('/groups/grp-a/transitiveMembers')) {
        return jsonResponse({
          value: Array.from({ length: 6 }, (_, i) => ({
            id: `oid-a-${i}`,
            mail: `a${i}@example.com`,
            displayName: `A ${i}`,
            accountEnabled: !(i === 0 && disableH0),
          })).filter((u) => !(removeH1 && u.mail === 'a1@example.com')),
        });
      }
      if (url.includes('/groups/grp-b/transitiveMembers')) {
        if (failGroup2) return jsonResponse({ error: 'boom' }, 500);
        return jsonResponse({
          value: [{ id: 'oid-b-0', mail: 'b0@example.com', displayName: 'B 0', accountEnabled: true }],
        });
      }
      return jsonResponse({}, 404);
    };

    const { built } = await createEntraApp(mockFetch, { roleManagementMode: 'idp_group_mapped' });
    const { repo, idpAdapter, litellmClient, budgetEngine, config, idpDirectorySync } =
      built.services;
    const team = (await repo.listTeams())[0]!;
    await repo.createIdpGroupMapping({
      idpProvider: 'entra_id',
      idpGroupId: 'grp-a',
      idpGroupName: 'Group A',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      assignedRole: 'developer',
      priority: 10,
    });
    await repo.createIdpGroupMapping({
      idpProvider: 'entra_id',
      idpGroupId: 'grp-b',
      idpGroupName: 'Group B',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      assignedRole: 'developer',
      priority: 20,
    });

    await idpAdapter.runDirectorySync(repo, litellmClient, budgetEngine, config, idpDirectorySync);

    failGroup2 = true;
    disableH0 = true;
    removeH1 = true;

    const res = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
    );
    expect(res.offboardSkippedReason).toContain('API error');
    expect(res.truncated).toBe(false);
    expect((await repo.getUserByEmail('a0@example.com'))?.status).toBe('offboarded');
    expect((await repo.getUserByEmail('a1@example.com'))?.status).toBe('active');
    expect((await repo.getUserByEmail('b0@example.com'))?.status).toBe('active');
  });

  it('Item #11: retries HTTP 429 and 503 with Retry-After capped at 5s and fetches >10,000 Entra users without truncating', async () => {
    const sleptMs: number[] = [];
    let attempts = 0;
    const cfg = loadConfig({ nodeEnv: 'test', oidcClientSecret: 'sec' });
    const svc = new IdpDirectorySyncService(cfg, {
      sleep: async (ms) => {
        sleptMs.push(ms);
      },
      retryBaseDelayMs: 250,
      fetchImpl: async (input) => {
        const url = urlOf(input);
        if (url.includes('/oauth2/v2.0/token')) {
          return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
        }
        attempts += 1;
        if (attempts === 1) {
          return jsonResponse({}, 429, { 'Retry-After': '120' });
        }
        if (attempts === 2) {
          return jsonResponse({}, 503);
        }
        return jsonResponse({
          value: [{ id: 'u1', mail: 'u1@example.com', displayName: 'U1', accountEnabled: true }],
        });
      },
    });

    const idpCfg = makeBaseIdpConfig({
      activeProvider: 'entra_id',
      entraTenantId: 't1',
      entraClientId: 'c1',
    });
    const retryRes = await svc.fetchAllDirectoryUsers(idpCfg);
    expect(retryRes.syncMode).toBe('directory_api_live');
    expect(retryRes.members).toHaveLength(1);
    expect(attempts).toBe(3);
    expect(sleptMs).toEqual([5_000, 500]);

    // 12,000 users across 13 pages at $top=999
    let requestedTop = '';
    const bigSvc = new IdpDirectorySyncService(cfg, {
      fetchImpl: async (input) => {
        const url = urlOf(input);
        if (url.includes('/oauth2/v2.0/token')) {
          return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
        }
        const parsed = new URL(url);
        if (!requestedTop) requestedTop = parsed.searchParams.get('$top') ?? '';
        const page = Number(parsed.searchParams.get('page') ?? '0');
        const pageSize = Number(parsed.searchParams.get('$top') ?? '999');
        const start = page * pageSize;
        const end = Math.min(12_000, start + pageSize);
        const value = Array.from({ length: Math.max(0, end - start) }, (_, idx) => ({
          id: `u-${start + idx}`,
          mail: `u${start + idx}@example.com`,
          displayName: `User ${start + idx}`,
          accountEnabled: true,
        }));
        return jsonResponse({
          value,
          ...(end < 12_000
            ? { '@odata.nextLink': `https://graph.microsoft.com/v1.0/users?$top=${pageSize}&page=${page + 1}` }
            : {}),
        });
      },
    });
    const bigRes = await bigSvc.fetchAllDirectoryUsers(idpCfg);
    expect(requestedTop).toBe('999');
    expect(bigRes.truncated).toBe(false);
    expect(bigRes.members).toHaveLength(12_000);
  });

  it('Item #12: preserves lastSyncAt, records lastSyncFailedAt/lastSyncError, rejects runIdpSyncJob, and surfaces in status + Inbox on 401', async () => {
    let tokenStatus = 200;
    const mockFetch: FetchImpl = async (input) => {
      const url = urlOf(input);
      if (url.includes('/oauth2/v2.0/token')) {
        if (tokenStatus !== 200) return jsonResponse({ error: 'invalid_client' }, tokenStatus);
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      if (url.includes('/v1.0/users')) {
        return jsonResponse({
          value: [{ id: 'oid-1', mail: 'alice@example.com', displayName: 'Alice', accountEnabled: true }],
        });
      }
      return jsonResponse({}, 404);
    };

    const { built, sqlitePath } = await createEntraApp(mockFetch);
    const dir = path.dirname(sqlitePath);
    // Mark live test passed earlier so we prove failed sync is NOT masked as "Connected"
    await built.services.repo.recordIdpLiveTestResult({
      testedAt: '2026-12-30T00:00:00.000Z',
      status: 'passed',
      summary: 'Connected - live pre-flight checks passed',
    });

    const okRes = await runIdpSyncJob(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath,
        redisUrl: '',
        litellmInternalUrl: '',
        oidcClientSecret: 'test-entra-secret',
        webDistDir: path.join(dir, 'no-web'),
      },
      { fetchImpl: mockFetch, sleep: async () => {}, retryBaseDelayMs: 0 },
    );
    expect(okRes.syncMode).toBe('directory_api_live');

    const cfgAfterOk = await built.services.repo.getIdpConfig();
    const savedLastSyncAt = cfgAfterOk.lastSyncAt;
    expect(savedLastSyncAt).toBeTruthy();

    // Expire client secret -> 401
    tokenStatus = 401;
    await expect(
      runIdpSyncJob(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath,
          redisUrl: '',
          litellmInternalUrl: '',
          oidcClientSecret: 'test-entra-secret',
          webDistDir: path.join(dir, 'no-web'),
        },
        { fetchImpl: mockFetch, sleep: async () => {}, retryBaseDelayMs: 0 },
      ),
    ).rejects.toBeInstanceOf(IdpDirectoryReadError);

    const cfgAfterFail1 = await built.services.repo.getIdpConfig();
    expect(cfgAfterFail1.lastSyncAt).toBe(savedLastSyncAt);
    expect(cfgAfterFail1.lastSyncFailedAt).toBeTruthy();
    expect(cfgAfterFail1.lastSyncError).toContain('401');
    const firstFailedAt = cfgAfterFail1.lastSyncFailedAt;

    // Second consecutive failure (503) keeps the FIRST lastSyncFailedAt timestamp
    tokenStatus = 503;
    await expect(
      runIdpSyncJob(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath,
          redisUrl: '',
          litellmInternalUrl: '',
          oidcClientSecret: 'test-entra-secret',
          webDistDir: path.join(dir, 'no-web'),
        },
        { fetchImpl: mockFetch, sleep: async () => {}, retryBaseDelayMs: 0 },
      ),
    ).rejects.toBeInstanceOf(IdpDirectoryReadError);

    const cfgAfterFail2 = await built.services.repo.getIdpConfig();
    expect(cfgAfterFail2.lastSyncAt).toBe(savedLastSyncAt);
    expect(cfgAfterFail2.lastSyncFailedAt).toBe(firstFailedAt);
    expect(cfgAfterFail2.lastSyncError).toContain('503');

    // Status summary reports action_required (NOT connected) and forwards failure fields
    const status = await buildIdpStatusSummary(built.services);
    expect(status.overallStatus).toBe('action_required');
    expect(status.statusHeadline).toMatch(/^Directory could not be read since /);
    expect(status.directorySync.lastSyncAt).toBe(savedLastSyncAt);
    expect(status.directorySync.lastSyncFailedAt).toBe(firstFailedAt);
    expect(status.directorySync.lastSyncError).toContain('503');
    expect(status.sources[0]?.lastSyncFailedAt).toBe(firstFailedAt);

    // Inbox reports urgent "Directory could not be read since ..." item & detail facts
    const ctx = await loadSharedContext(built.services);
    const items = await listAccessItems(built.services, ctx);
    const idpItem = items.find((i) => i.id.startsWith('access:idp:'));
    expect(idpItem).toBeTruthy();
    expect(idpItem!.urgent).toBe(true);
    expect(idpItem!.title).toContain('Directory could not be read since ');
    expect(idpItem!.detail).toContain('503');

    const detail = await getAccessItemDetail(built.services, ctx, idpItem!.id.slice('access:'.length));
    expect(detail?.facts.map((f) => f.label)).toEqual(
      expect.arrayContaining(['Failing since', 'Last successful sync', 'Reason']),
    );

    // Recovery clears lastSyncFailedAt and lastSyncError and advances lastSyncAt
    tokenStatus = 200;
    await runIdpSyncJob(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath,
        redisUrl: '',
        litellmInternalUrl: '',
        oidcClientSecret: 'test-entra-secret',
        webDistDir: path.join(dir, 'no-web'),
      },
      { fetchImpl: mockFetch, sleep: async () => {}, retryBaseDelayMs: 0 },
    );
    const cfgRecovered = await built.services.repo.getIdpConfig();
    expect(cfgRecovered.lastSyncFailedAt).toBeNull();
    expect(cfgRecovered.lastSyncError).toBeNull();
    expect(Date.parse(cfgRecovered.lastSyncAt!)).toBeGreaterThanOrEqual(
      Date.parse(savedLastSyncAt!),
    );
  });

  it('Item #22: enforces MAX_AUTO_OFFBOARD_PER_RUN = 50 cap even when <=25%, and pauses when a previously populated group suddenly empties', async () => {
    expect(MAX_AUTO_OFFBOARD_PER_RUN).toBe(50);

    let disabledCount = 0;
    const total = 250;
    const { built } = await createEntraApp(async () => jsonResponse({}, 404));
    const { repo, idpAdapter, litellmClient, budgetEngine, config, idpDirectorySync } =
      built.services;

    const makeRoster = () =>
      Array.from({ length: total }, (_, i) => ({
        email: `u${i}@example.com`,
        displayName: `User ${i}`,
        idpSubject: `oid-${i}`,
        accountEnabled: i >= disabledCount,
        groupIds: [],
      }));

    vi.spyOn(idpDirectorySync, 'fetchAllDirectoryUsers').mockImplementation(async () => ({
      syncMode: 'directory_api_live',
      groupsDiscovered: 0,
      members: makeRoster(),
      allMappedGroupsSucceeded: true,
      truncated: false,
      warning: null,
      actionRequired: null,
      serviceAccountEmail: null,
    }));

    await idpAdapter.runDirectorySync(repo, litellmClient, budgetEngine, config, idpDirectorySync);

    // 51 of 250 (20.4% <= 25%) exceeds 50-user cap -> paused (dryRun confirms quickly)
    disabledCount = 51;
    const paused51 = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
    );
    expect(paused51.usersOffboarded).toBe(0);
    expect(paused51.offboardSkippedReason).toContain('50-user safety cap');

    // Inbox surfaces safety limit item
    const ctx = await loadSharedContext(built.services);
    const items = await listAccessItems(built.services, ctx);
    expect(items.some((i) => i.title.includes('paused by safety limit'))).toBe(true);

    // 50 of 250 (20%, exactly at cap) is allowed
    disabledCount = 50;
    const allowed50Dry = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
      { dryRun: true },
    );
    expect(allowed50Dry.offboardSkippedReason).toBeNull();
    expect(allowed50Dry.plannedOffboards).toBe(50);

    // forceOffboard=true overrides the 50-user cap
    disabledCount = 51;
    const forced51Dry = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      idpDirectorySync,
      { dryRun: true, forceOffboard: true },
    );
    expect(forced51Dry.offboardSkippedReason).toBeNull();
    expect(forced51Dry.plannedOffboards).toBe(51);

    // Suddenly-empty mapped group guard: 10 groups of 3 = 30 users; 1 group returns 0 members (10% <= 25%)
    let emptyGrp0 = false;
    const emptyFetch: FetchImpl = async (input) => {
      const url = urlOf(input);
      if (url.includes('/oauth2/v2.0/token')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      const match = /\/groups\/(g-\d+)\/transitiveMembers/.exec(url);
      if (match) {
        const gIdx = Number(match[1]!.slice(2));
        if (gIdx === 0 && emptyGrp0) return jsonResponse({ value: [] });
        return jsonResponse({
          value: [0, 1, 2].map((m) => ({
            id: `oid-${gIdx}-${m}`,
            mail: `g${gIdx}u${m}@example.com`,
            displayName: `G${gIdx} U${m}`,
            accountEnabled: true,
          })),
        });
      }
      return jsonResponse({}, 404);
    };

    const { built: grpBuilt } = await createEntraApp(emptyFetch, {
      roleManagementMode: 'idp_group_mapped',
    });
    const gTeam = (await grpBuilt.services.repo.listTeams())[0]!;
    for (let g = 0; g < 10; g += 1) {
      await grpBuilt.services.repo.createIdpGroupMapping({
        idpProvider: 'entra_id',
        idpGroupId: `g-${g}`,
        idpGroupName: `Squad ${g}`,
        orgId: gTeam.orgId,
        buId: gTeam.buId,
        teamId: gTeam.teamId,
        assignedRole: 'developer',
        priority: 10 + g,
      });
    }
    await grpBuilt.services.idpAdapter.runDirectorySync(
      grpBuilt.services.repo,
      grpBuilt.services.litellmClient,
      grpBuilt.services.budgetEngine,
      grpBuilt.services.config,
      grpBuilt.services.idpDirectorySync,
    );

    emptyGrp0 = true;
    const emptyPaused = await grpBuilt.services.idpAdapter.runDirectorySync(
      grpBuilt.services.repo,
      grpBuilt.services.litellmClient,
      grpBuilt.services.budgetEngine,
      grpBuilt.services.config,
      grpBuilt.services.idpDirectorySync,
    );
    expect(emptyPaused.usersOffboarded).toBe(0);
    expect(emptyPaused.offboardSkippedReason).toContain('suddenly returned 0 members');
    expect(emptyPaused.offboardSkippedReason).toContain('Squad 0');
    expect(emptyPaused.suddenlyEmptyGroups).toEqual([
      { groupId: 'g-0', groupName: 'Squad 0', previousMemberCount: 3 },
    ]);

    const emptyForced = await grpBuilt.services.idpAdapter.runDirectorySync(
      grpBuilt.services.repo,
      grpBuilt.services.litellmClient,
      grpBuilt.services.budgetEngine,
      grpBuilt.services.config,
      grpBuilt.services.idpDirectorySync,
      { forceOffboard: true },
    );
    expect(emptyForced.usersOffboarded).toBe(3);
  });

  it('Item #23: skips Google Workspace nested groups (member starting with groups/) and falls back to direct list on HTTP 403', async () => {
    let transitiveStatus = 200;
    let directStatus = 200;

    const gcpFetch: FetchImpl = async (input) => {
      const url = urlOf(input);
      if (url.includes('/groups:lookup')) {
        return jsonResponse({ name: 'groups/g-eng' });
      }
      if (url.includes('/groups/g-eng/memberships:searchTransitiveMemberships')) {
        if (transitiveStatus !== 200) return jsonResponse({ error: 'forbidden' }, transitiveStatus);
        // Matches real Cloud Identity SearchTransitiveMembershipsResponse: no `type` field
        return jsonResponse({
          memberships: [
            { member: 'users/u-ann', preferredMemberKey: [{ id: 'ann@example.com' }] },
            { member: 'users/u-bob', preferredMemberKey: [{ id: 'bob@example.com' }] },
            { member: 'groups/g-pay', preferredMemberKey: [{ id: 'payments-team@example.com' }] },
            { member: 'groups/g-oncall', preferredMemberKey: [{ id: 'payments-oncall@example.com' }] },
          ],
        });
      }
      if (url.includes('/groups/g-eng/memberships')) {
        if (directStatus !== 200) return jsonResponse({ error: 'forbidden' }, directStatus);
        return jsonResponse({
          memberships: [
            {
              name: 'groups/g-eng/memberships/m1',
              type: 'USER',
              preferredMemberKey: { id: 'ann@example.com' },
            },
            {
              name: 'groups/g-eng/memberships/m2',
              type: 'GROUP',
              preferredMemberKey: { id: 'payments-team@example.com' },
            },
          ],
        });
      }
      if (url.includes('admin.googleapis.com/admin/directory/v1/users')) {
        return jsonResponse({}, 403);
      }
      return jsonResponse({}, 404);
    };

    const sqlitePath = makeTempDb('agy-r1-gcp-');
    const dir = path.dirname(sqlitePath);
    const cfg = loadConfig({
      nodeEnv: 'test',
      logLevel: 'silent',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      databaseUrl: '',
      sqlitePath,
      redisUrl: '',
      litellmInternalUrl: '',
      webDistDir: path.join(dir, 'no-web'),
    });
    const dirSync = new IdpDirectorySyncService(cfg, {
      fetchImpl: gcpFetch,
      metadataTokenFetcher: async () => 'gcp-tok',
      saEmailFetcher: async () => 'sa@demo.iam.gserviceaccount.com',
      sleep: async () => {},
      retryBaseDelayMs: 0,
    });
    const built = await buildApp(
      {
        nodeEnv: 'test',
        logLevel: 'silent',
        authMode: 'dev_open',
        seedMode: 'bootstrap',
        databaseUrl: '',
        sqlitePath,
        redisUrl: '',
        litellmInternalUrl: '',
        webDistDir: path.join(dir, 'no-web'),
      },
      { idpDirectorySync: dirSync },
    );
    openApps.push(built);
    const { repo, idpAdapter, litellmClient, budgetEngine, config } = built.services;
    const team = (await repo.listTeams())[0]!;

    await repo.upsertIdpConfig({
      activeProvider: 'gcp_cloud_identity',
      gcpCustomerId: 'C0EXAMPLE',
      roleManagementMode: 'idp_group_mapped',
      unmappedUserPolicy: 'deny',
      autoOffboardEnabled: true,
    });
    await repo.createIdpGroupMapping({
      idpProvider: 'gcp_cloud_identity',
      idpGroupId: 'eng@example.com',
      idpGroupName: 'Engineering',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      assignedRole: 'developer',
      priority: 10,
    });

    // Pre-existing row matching a nested group address must NOT be silently deleted or offboarded
    await repo.createUser({
      email: 'payments-team@example.com',
      displayName: 'Payments Team',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
      statusSource: 'idp',
      idpProvider: 'gcp_cloud_identity',
      idpSubject: 'groups/g-pay',
    });

    const res = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      dirSync,
    );
    expect(res.syncMode).toBe('directory_api_live');
    expect(res.usersCreated).toBe(2); // ann & bob only
    expect(await repo.getUserByEmail('ann@example.com')).toBeTruthy();
    expect(await repo.getUserByEmail('bob@example.com')).toBeTruthy();
    expect(await repo.getUserByEmail('payments-oncall@example.com')).toBeNull();
    expect(res.skippedNestedGroups).toEqual(
      expect.arrayContaining(['payments-team@example.com', 'payments-oncall@example.com']),
    );
    expect((await repo.getUserByEmail('payments-team@example.com'))?.status).toBe('active');
    expect(res.warning).toContain('left unchanged for admin review');

    // 403 on searchTransitiveMemberships falls back to direct memberships list
    transitiveStatus = 403;
    const fallbackRes = await dirSync.fetchMappedMemberships(
      makeBaseIdpConfig({ activeProvider: 'gcp_cloud_identity', gcpCustomerId: 'C0EXAMPLE' }),
      await repo.listIdpGroupMappings(),
    );
    expect(fallbackRes.syncMode).toBe('directory_api_live');
    expect(fallbackRes.members.map((m) => m.email)).toEqual(['ann@example.com']);
    expect(fallbackRes.skippedNestedGroups).toContain('payments-team@example.com');

    // 403 on BOTH transitive and direct returns jit_claims_only + readFailed
    directStatus = 403;
    const both403 = await dirSync.fetchMappedMemberships(
      makeBaseIdpConfig({ activeProvider: 'gcp_cloud_identity', gcpCustomerId: 'C0EXAMPLE' }),
      await repo.listIdpGroupMappings(),
    );
    expect(both403.syncMode).toBe('jit_claims_only');
    expect(both403.readFailed).toBe(true);
    expect(both403.warning).toContain('403');
  });

  it('Item #13: providerSupportsAutoOffboarding accurately classifies providers, Okta tokens, and SCIM', () => {
    expect(MAX_UNSYNCED_DEVICE_AGE_DAYS).toBe(30);

    const cfg = makeBaseIdpConfig({ activeProvider: 'entra_id', autoOffboardEnabled: true });
    expect(providerSupportsAutoOffboarding(cfg)).toBe(true);
    expect(
      providerSupportsAutoOffboarding(
        makeBaseIdpConfig({ activeProvider: 'gcp_cloud_identity', autoOffboardEnabled: true }),
      ),
    ).toBe(true);
    expect(
      providerSupportsAutoOffboarding(
        makeBaseIdpConfig({ activeProvider: 'entra_id', autoOffboardEnabled: false }),
      ),
    ).toBe(false);
    expect(
      providerSupportsAutoOffboarding(
        makeBaseIdpConfig({ activeProvider: 'saml_sso', autoOffboardEnabled: true }),
      ),
    ).toBe(false);
    expect(
      providerSupportsAutoOffboarding(
        makeBaseIdpConfig({
          activeProvider: 'generic_oidc',
          oidcIssuerUrl: 'https://auth.example.com/realms/corp',
          autoOffboardEnabled: true,
        }),
      ),
    ).toBe(false);
    expect(
      providerSupportsAutoOffboarding(
        makeBaseIdpConfig({
          activeProvider: 'generic_oidc',
          oidcIssuerUrl: 'https://acme.okta.com/oauth2/default',
          autoOffboardEnabled: true,
        }),
      ),
    ).toBe(false);

    const entraSrc = makeSource({ sourceId: 's-entra', provider: 'entra_id', isPrimary: true });
    const samlNoScim = makeSource({ sourceId: 's-saml', provider: 'saml_sso', isPrimary: false });
    const samlWithScim = makeSource({
      sourceId: 's-saml-scim',
      provider: 'saml_sso',
      isPrimary: false,
      autoOffboardEnabled: false,
      scimEnabled: true,
      scimTokenConfigured: true,
    });
    const samlScimNoToken = makeSource({
      sourceId: 's-saml-scim-notok',
      provider: 'saml_sso',
      isPrimary: false,
      scimEnabled: true,
      scimTokenConfigured: false,
    });
    const oktaWithToken = makeSource({
      sourceId: 's-okta-tok',
      provider: 'generic_oidc',
      oidcIssuerUrl: 'https://acme.okta.com/oauth2/default',
      clientSecretRef: 'env:OKTA_API_TOKEN',
      isPrimary: false,
    });
    const oktaNoToken = makeSource({
      sourceId: 's-okta-notok',
      provider: 'generic_oidc',
      oidcIssuerUrl: 'https://acme.okta.com/oauth2/default',
      clientSecretRef: null,
      isPrimary: false,
    });
    const disabledEntra = makeSource({
      sourceId: 's-entra-off',
      provider: 'entra_id',
      enabled: false,
      isPrimary: false,
    });

    const sources = [
      entraSrc,
      samlNoScim,
      samlWithScim,
      samlScimNoToken,
      oktaWithToken,
      oktaNoToken,
      disabledEntra,
    ];

    expect(providerSupportsAutoOffboarding(cfg, sources)).toBe(true);
    expect(
      providerSupportsAutoOffboarding(cfg, sources, {
        idpProvider: 'saml_sso',
        authoritativeSourceId: 's-saml',
      }),
    ).toBe(false);
    expect(
      providerSupportsAutoOffboarding(cfg, sources, {
        idpProvider: 'saml_sso',
        authoritativeSourceId: 's-saml-scim',
      }),
    ).toBe(true);
    expect(
      providerSupportsAutoOffboarding(cfg, sources, {
        idpProvider: 'saml_sso',
        authoritativeSourceId: 's-saml-scim-notok',
      }),
    ).toBe(false);
    expect(
      providerSupportsAutoOffboarding(cfg, sources, {
        idpProvider: 'generic_oidc',
        authoritativeSourceId: 's-okta-tok',
      }),
    ).toBe(true);
    expect(
      providerSupportsAutoOffboarding(cfg, sources, {
        idpProvider: 'generic_oidc',
        authoritativeSourceId: 's-okta-notok',
      }),
    ).toBe(false);
    expect(
      providerSupportsAutoOffboarding(cfg, sources, {
        idpProvider: 'entra_id',
        authoritativeSourceId: 's-entra-off',
      }),
    ).toBe(false);
    expect(
      providerSupportsAutoOffboarding(cfg, sources, {
        idpProvider: 'standalone_local',
        authoritativeSourceId: null,
      }),
    ).toBe(false);

    expect(providerSupportsAutoOffboarding(null, [])).toBe(false);
  });
});
