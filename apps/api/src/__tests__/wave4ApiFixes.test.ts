import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FinOpsAnomaly, InboxItem, InboxResponse, User, UserRole } from '@agy/shared';
import { SEED_BU_IDS, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';

async function cookieFor(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

function makeAnomaly(index: number, overrides: Partial<FinOpsAnomaly> = {}): FinOpsAnomaly {
  const ts = new Date(Date.UTC(2027, 0, 2, 0, 0, 0) - index * 1000).toISOString();
  return {
    anomalyId: `anm-w4-${index}`,
    scopeType: 'bu',
    scopeId: SEED_BU_IDS.platform,
    scopeName: 'Platform Engineering',
    anomalyType: 'hourly_runaway',
    severity: index === 0 ? 'critical' : 'warning',
    observedUsd: 120 + index,
    baselineUsd: 40,
    zScore: 3.1,
    status: 'open',
    detailJson: null,
    detectedAt: ts,
    updatedBy: null,
    updatedAt: ts,
    ...overrides,
  };
}

describe('Wave 4 API post-review fixes', () => {
  const apps: BuiltApp[] = [];
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string | undefined): void {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  async function startTestApp(): Promise<BuiltApp> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w4-fixes-'));
    tempDirs.push(dir);
    setEnv('SQLITE_PATH', path.join(dir, 'w4.db'));
    setEnv('DATABASE_URL', undefined);
    setEnv('REDIS_URL', undefined);
    setEnv('BQ_FINOPS_TABLE', undefined);
    setEnv('BQ_SOC_AUDIT_TABLE', undefined);
    setEnv('AUTH_MODE', 'local_pilot');
    setEnv('SEED_MODE', 'demo');
    setEnv('MODEL_GARDEN_MAAS_ONLY', 'false');
    setEnv('LOG_LEVEL', 'silent');
    const built = await buildApp({});
    await built.app.ready();
    apps.push(built);
    return built;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (apps.length > 0) {
      await apps.pop()!.app.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
      delete savedEnv[key];
    }
  });

  it('loads inbox sources once when filtering across >100 items with search and modelGardenMaasOnly', async () => {
    const built = await startTestApp();
    const { repo } = built.services;
    const orgAdmin = (await repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await cookieFor(built, orgAdmin);

    await repo.createProviderCredential({
      credentialId: 'cred-w4-expiring',
      name: 'Partner API Key',
      provider: 'anthropic',
      storageMode: 'gcp_secret_manager',
      secretManagerRef: 'projects/demo/secrets/partner/versions/latest',
      status: 'verified',
      expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    });
    await repo.updateModel('claude-sonnet-5-5', { credentialId: 'cred-w4-expiring' });

    const manyAnomalies: FinOpsAnomaly[] = Array.from({ length: 105 }, (_, i) =>
      i === 0
        ? makeAnomaly(i, {
            scopeType: 'user',
            scopeId: SEED_USER_IDS.maya,
            scopeName: 'Maya Lin',
          })
        : makeAnomaly(i, {
            scopeType: 'bu',
            scopeId: SEED_BU_IDS.platform,
            scopeName: 'Platform Engineering',
          }),
    );

    const opsSpy = vi.spyOn(repo, 'getOpsSettings');
    const anomalySpy = vi.spyOn(repo, 'listFinOpsAnomalies').mockResolvedValue(manyAnomalies);

    const unfilteredRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?modelGardenMaasOnly=false&kind=access&pageSize=100',
      headers: { cookie: adminCookie },
    });
    expect(unfilteredRes.statusCode).toBe(200);
    const unfiltered = unfilteredRes.json() as InboxResponse;
    expect(unfiltered.items.some((item) => item.id === 'access:credential:cred-w4-expiring')).toBe(true);

    opsSpy.mockClear();
    anomalySpy.mockClear();

    const maasRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?modelGardenMaasOnly=true&page=2&pageSize=10',
      headers: { cookie: adminCookie },
    });
    expect(maasRes.statusCode).toBe(200);
    expect(opsSpy).toHaveBeenCalledTimes(1);
    expect(anomalySpy).toHaveBeenCalledTimes(1);
    const maasBody = maasRes.json() as InboxResponse;
    expect(maasBody.counts.access).toBe(unfiltered.counts.access - 1);
    expect(maasBody.counts.spend).toBe(105);
    expect(maasBody.items).toHaveLength(10);
    expect(maasBody.total).toBe(maasBody.counts.all);
    expect(maasBody.totalPages).toBe(Math.ceil(maasBody.total / 10));

    opsSpy.mockClear();
    anomalySpy.mockClear();

    const searchRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?modelGardenMaasOnly=true&search=maya&kind=spend&page=1&pageSize=10',
      headers: { cookie: adminCookie },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(opsSpy).toHaveBeenCalledTimes(1);
    expect(anomalySpy).toHaveBeenCalledTimes(1);
    const searchBody = searchRes.json() as Omit<InboxResponse, 'items'> & {
      items: Array<InboxItem & { targetUserRole: UserRole | null }>;
    };
    expect(searchBody.counts.spend).toBe(1);
    expect(searchBody.total).toBe(1);
    expect(searchBody.urgent).toBeGreaterThanOrEqual(1);
    expect(searchBody.items).toHaveLength(1);
    expect(searchBody.items[0]?.id).toBe('spend:anm-w4-0');
    expect(searchBody.items[0]?.targetUserRole).toBe('developer');
  });

  it('sets the tightened CSP policy on HTML executive reports while keeping BROWSER_CSP_POLICY elsewhere', async () => {
    const built = await startTestApp();
    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await cookieFor(built, orgAdmin);
    const currentMonth = new Date().toISOString().slice(0, 7);

    const htmlRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/finops/executive-report?format=html&month=${currentMonth}`,
      headers: { cookie: adminCookie },
    });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox allow-modals",
    );

    const healthRes = await built.app.inject({ method: 'GET', url: '/healthz' });
    expect(healthRes.statusCode).toBe(200);
    expect(String(healthRes.headers['content-security-policy'] ?? '')).toContain("font-src 'self'");
    expect(String(healthRes.headers['content-security-policy'] ?? '')).toContain("default-src 'self'");
  });

  it('reports accurate truncation on spend anomalies JSON and CSV endpoints', async () => {
    const built = await startTestApp();
    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await cookieFor(built, orgAdmin);

    const overCap = Array.from({ length: 25_001 }, (_, i) => makeAnomaly(i));
    const anomalySpy = vi.spyOn(built.services.repo, 'listFinOpsAnomalies').mockResolvedValue(overCap);

    const jsonTruncRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/alerts?kind=anomalies&page=1&limit=10',
      headers: { cookie: adminCookie },
    });
    expect(jsonTruncRes.statusCode).toBe(200);
    expect(anomalySpy).toHaveBeenCalledWith({ limit: 25_001 });
    expect(jsonTruncRes.headers['x-agy-truncated']).toBe('true');
    const jsonTrunc = jsonTruncRes.json();
    expect(jsonTrunc.truncated).toBe(true);
    expect(jsonTrunc.total).toBe(25_000);
    expect(jsonTrunc.anomalies).toHaveLength(10);

    const csvTruncRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/alerts/export.csv?kind=anomalies',
      headers: { cookie: adminCookie },
    });
    expect(csvTruncRes.statusCode).toBe(200);
    expect(csvTruncRes.headers['x-agy-truncated']).toBe('true');
    const csvLines = csvTruncRes.body.trimEnd().split('\n');
    expect(csvLines).toHaveLength(25_001);

    const underCap = [makeAnomaly(0), makeAnomaly(1), makeAnomaly(2)];
    anomalySpy.mockResolvedValue(underCap);

    const jsonOkRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/alerts?kind=spend&page=1&limit=10',
      headers: { cookie: adminCookie },
    });
    expect(jsonOkRes.statusCode).toBe(200);
    expect(jsonOkRes.headers['x-agy-truncated']).toBe('false');
    expect(jsonOkRes.json().truncated).toBe(false);
    expect(jsonOkRes.json().total).toBe(3);

    const csvOkRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/alerts/export.csv?kind=spend',
      headers: { cookie: adminCookie },
    });
    expect(csvOkRes.statusCode).toBe(200);
    expect(csvOkRes.headers['x-agy-truncated']).toBe('false');
    expect(csvOkRes.body.trimEnd().split('\n')).toHaveLength(4);
  });

  it('fails closed when a BU admin inspects a team access review whose team was deleted', async () => {
    const built = await startTestApp();
    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const buAdmin = (await built.services.repo.getUser(SEED_USER_IDS.elena))!;
    const adminCookie = await cookieFor(built, orgAdmin);
    const buAdminCookie = await cookieFor(built, buAdmin);

    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/access-reviews',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Team Orphan Check Review',
        quarterLabel: '2027-Q1',
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.paymentsCore,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const campaign = createRes.json() as { reviewId: string };

    const beforeSummary = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${campaign.reviewId}?includeItems=false`,
      headers: { cookie: buAdminCookie },
    });
    expect(beforeSummary.statusCode).toBe(200);

    vi.spyOn(built.services.repo, 'getTeam').mockResolvedValue(null);

    const summaryAfterDelete = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${campaign.reviewId}?includeItems=false`,
      headers: { cookie: buAdminCookie },
    });
    expect(summaryAfterDelete.statusCode).toBe(403);
    expect(summaryAfterDelete.json().code).toBe('FORBIDDEN_BU_SCOPE');

    const fullAfterDelete = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${campaign.reviewId}?includeItems=true`,
      headers: { cookie: buAdminCookie },
    });
    expect(fullAfterDelete.statusCode).toBe(403);
    expect(fullAfterDelete.json().code).toBe('FORBIDDEN_BU_SCOPE');

    const orgAdminAfterDelete = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${campaign.reviewId}?includeItems=false`,
      headers: { cookie: adminCookie },
    });
    expect(orgAdminAfterDelete.statusCode).toBe(200);
  });
});
