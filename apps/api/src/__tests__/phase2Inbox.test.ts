import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import {
  describeSecurityFinding,
  formatDisplayCurrency,
  type BudgetAlertEvent,
  type InboxItemDetail,
  type InboxResponse,
  type User,
} from '@agy/shared';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { dispatchBudgetAlertNotification, dispatchRunawayNotification } from '../services/alertDispatcher.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';
import { dispatchTopUpWebhookNotification } from '../routes/topups.js';

interface MockRedisState {
  mockRedis: Redis;
  lists: Map<string, string[]>;
  sets: Map<string, Set<string>>;
}

function createMockRedisWithAlerts(initialAlerts: BudgetAlertEvent[] = []): MockRedisState {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();

  if (initialAlerts.length > 0) {
    lists.set(
      'agy:alerts:recent',
      initialAlerts.map((a) => JSON.stringify(a)),
    );
  }

  const mockRedis = {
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
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    del: async (key: string) => {
      kv.delete(key);
      hashes.delete(key);
      lists.delete(key);
      sets.delete(key);
      return 1;
    },
    lrange: async (key: string, start: number, stop: number) => {
      const list = lists.get(key) ?? [];
      const end = stop < 0 ? list.length + stop + 1 : stop + 1;
      return list.slice(start, end);
    },
    smembers: async (key: string) => Array.from(sets.get(key) ?? []),
    sadd: async (key: string, ...members: string[]) => {
      let set = sets.get(key);
      if (!set) {
        set = new Set();
        sets.set(key, set);
      }
      let added = 0;
      for (const m of members) {
        if (!set.has(m)) {
          set.add(m);
          added += 1;
        }
      }
      return added;
    },
    expire: async () => 1,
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

  return { mockRedis, lists, sets };
}

async function cookieFor(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

const FORBIDDEN_JARGON_REGEX =
  /\b(MTD|EOM|P50|Plane [AB]|SOC prompt audit|DPoP|Phase 1|Redis|agy:)\b/;

describe('Phase 2 Inbox API & Shared Display Currency Formatter', () => {
  const apps: BuiltApp[] = [];
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string | undefined): void {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  async function startTestApp(options?: {
    authMode?: 'local_pilot' | 'dev_open';
    seedMode?: 'demo' | 'none';
    redisClient?: Redis;
    bqTelemetry?: BigQueryTelemetryService;
  }): Promise<BuiltApp> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbox-test-'));
    tempDirs.push(dir);
    setEnv('SQLITE_PATH', path.join(dir, 'inbox.db'));
    setEnv('DATABASE_URL', undefined);
    setEnv('REDIS_URL', undefined);
    setEnv('BQ_FINOPS_TABLE', undefined);
    setEnv('BQ_SOC_AUDIT_TABLE', undefined);
    setEnv('AUTH_MODE', options?.authMode ?? 'local_pilot');
    setEnv('SEED_MODE', options?.seedMode ?? 'demo');
    setEnv('LOG_LEVEL', 'silent');
    const built = await buildApp(
      {},
      {
        redisClient: options?.redisClient,
        bqTelemetry: options?.bqTelemetry,
      },
    );
    await built.app.ready();
    apps.push(built);
    return built;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (apps.length > 0) {
      const a = apps.pop()!;
      await a.app.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedEnv[k];
    }
  });

  // -------------------------------------------------------------------------
  // 1. Shared display currency formatter
  // -------------------------------------------------------------------------
  it('formats all 6 display currencies consistently in summary and exact modes', () => {
    expect(formatDisplayCurrency(350, { currency: 'USD', summary: true })).toBe('$350');
    expect(formatDisplayCurrency(1200, { currency: 'USD', summary: true })).toBe('$1,200');
    expect(formatDisplayCurrency(42.5, { currency: 'USD', summary: true })).toBe('$42.50');
    expect(formatDisplayCurrency(100, { currency: 'THB', exchangeRateToUsd: 35, summary: true })).toBe('฿3,500');
    expect(formatDisplayCurrency(50, { currency: 'SGD', exchangeRateToUsd: 1.35, summary: true })).toBe('S$67.50');
    expect(formatDisplayCurrency(10, { currency: 'IDR', exchangeRateToUsd: 16000, summary: true })).toBe('Rp160,000');
    expect(formatDisplayCurrency(10, { currency: 'JPY', exchangeRateToUsd: 155, summary: true })).toBe('¥1,550');
    expect(formatDisplayCurrency(80, { currency: 'AUD', exchangeRateToUsd: 1.52, summary: true })).toBe('A$122');
    expect(formatDisplayCurrency(-0, { currency: 'USD', summary: true })).toBe('$0');
    expect(describeSecurityFinding('API_KEY_SECRET').pluralPhrase).toBe('prompts with a masked API key');
    expect(describeSecurityFinding('PROMPT_INJECTION').blockedSingleTitle).toBe('Prompt injection blocked');
  });

  // -------------------------------------------------------------------------
  // 2. Role scoping, counts, grouping, paging, and zero-leak across all 6 roles
  // -------------------------------------------------------------------------
  it('enforces strict role scoping, grouping, paging, and zero prompt/answer leaks across all 6 roles', async () => {
    const built = await startTestApp({ authMode: 'local_pilot', seedMode: 'demo' });
    const { repo } = built.services;
    const now = new Date();
    const nowIso = now.toISOString();

    // Seed all 6 roles explicitly
    const orgAdmin = (await repo.getUser(SEED_USER_IDS.priya))!;
    const buAdmin = (await repo.getUser(SEED_USER_IDS.elena))!; // bu-platform
    const teamManager = (await repo.getUser(SEED_USER_IDS.david))!; // team-payments-core (in bu-platform)
    const finopsViewer = (await repo.getUser(SEED_USER_IDS.chloe))!;
    const devPayments = (await repo.getUser(SEED_USER_IDS.hannah))!; // team-payments-core (in bu-platform)
    const devWeb = (await repo.getUser(SEED_USER_IDS.jordan))!; // team-web-channels (in bu-digital)
    const devMobile = (await repo.getUser(SEED_USER_IDS.maya))!; // team-mobile-banking (in bu-digital)
    const securityAuditor = await repo.createUser({
      idpProvider: 'standalone_local',
      idpSubject: 'sec-auditor-inbox-test',
      email: 'auditor@acme-fin.internal',
      displayName: 'Samira Auditor',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'security_auditor',
      status: 'active',
    });

    // 4 distinct users in bu-platform/team-payments-core without pending requests -> grouped into 1 `budget:people` item
    for (let i = 0; i < 4; i += 1) {
      const u = await repo.createUser({
        idpProvider: 'standalone_local',
        idpSubject: `inbox-budget-u-${i}`,
        email: `cap.user${i}@acme-fin.internal`,
        displayName: `Cap User ${i}`,
        orgId: SEED_ORG_ID,
        buId: SEED_BU_IDS.platform,
        teamId: SEED_TEAM_IDS.paymentsCore,
        role: 'developer',
        status: 'active',
      });
      await repo.recordBudgetAlertIfNew(`dedup-u-${i}-100`, {
        alertId: `alt-inbox-u-${i}`,
        eventTs: new Date(now.getTime() - (i + 1) * 60_000).toISOString(),
        scopeType: 'user_monthly',
        scopeId: u.userId,
        scopeName: `${u.displayName} (${u.email})`,
        thresholdPct: i === 0 ? 100 : 85,
        actualPct: i === 0 ? 101.2 : 86.5,
        spendUsd: i === 0 ? 202.4 : 173,
        effectiveLimitUsd: 200,
        requestedModel: 'gemini-4-hydrogen',
        actionTaken: i === 0 ? 'BLOCK' : 'NOTIFY',
        userEmail: u.email,
        acknowledged: false,
      });
    }

    // Two alerts for the same team: 70% and 90% -> must collapse to 1 item with 90% (highest limit passed)
    await repo.recordBudgetAlertIfNew('dedup-team-pay-70', {
      alertId: 'alt-inbox-team-70',
      eventTs: new Date(now.getTime() - 120_000).toISOString(),
      scopeType: 'team_monthly',
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: 'Core Payments Ledger',
      thresholdPct: 70,
      actualPct: 73.2,
      spendUsd: 4026,
      effectiveLimitUsd: 5500,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'NOTIFY',
      userEmail: devPayments.email,
      acknowledged: false,
    });
    await repo.recordBudgetAlertIfNew('dedup-team-pay-90', {
      alertId: 'alt-inbox-team-90',
      eventTs: new Date(now.getTime() - 30_000).toISOString(),
      scopeType: 'team_monthly',
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: 'Core Payments Ledger',
      thresholdPct: 90,
      actualPct: 91.5,
      spendUsd: 5032.5,
      effectiveLimitUsd: 5500,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'DOWNGRADE',
      userEmail: devPayments.email,
      acknowledged: false,
    });

    // Open spend anomalies (one in core-banking team, one in digital BU)
    await repo.upsertFinOpsAnomaly({
      anomalyId: 'anm-inbox-payments',
      scopeType: 'team',
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: 'Core Payments Ledger',
      anomalyType: 'daily_spike',
      severity: 'critical',
      observedUsd: 820,
      baselineUsd: 240,
      zScore: 5.2,
      status: 'open',
      detectedAt: nowIso,
    });
    await repo.upsertFinOpsAnomaly({
      anomalyId: 'anm-inbox-digital',
      scopeType: 'user',
      scopeId: devWeb.userId,
      scopeName: devWeb.displayName,
      anomalyType: 'hourly_runaway',
      severity: 'critical',
      observedUsd: 65,
      baselineUsd: 15,
      zScore: 4.3,
      status: 'open',
      detectedAt: nowIso,
    });

    // Security findings with secret sentinels in prompt/response text (MUST NEVER LEAK!)
    const PROMPT_SECRET = 'TOP_SECRET_PROMPT_SENTINEL_991827';
    const ANSWER_SECRET = 'TOP_SECRET_ANSWER_SENTINEL_776655';
    for (let i = 0; i < 6; i += 1) {
      await repo.insertSocAuditEvent({
        auditId: `aud-noah-key-${i}`,
        requestId: `req-noah-key-${i}`,
        traceId: `trace-noah-key-${i}`,
        eventTs: new Date(now.getTime() - i * 120_000).toISOString(),
        userEmail: 'noah.alvarez@acme-fin.internal',
        buId: SEED_BU_IDS.digital,
        teamId: SEED_TEAM_IDS.webChannels,
        servedModel: 'gemini-4-hydrogen',
        modelArmorVerdict: 'MASKED',
        detectedFindings: ['API_KEY_SECRET'],
        redactedPromptJson: JSON.stringify([{ role: 'user', content: PROMPT_SECRET }]),
        redactedResponseText: ANSWER_SECRET,
        clientIpHash: 'hash123',
      });
    }
    // Blocked prompt injection in platform BU -> urgent: true
    await repo.insertSocAuditEvent({
      auditId: 'aud-pi-core-1',
      requestId: 'req-pi-core-1',
      traceId: 'trace-pi-core-1',
      eventTs: new Date(now.getTime() - 10_000).toISOString(),
      userEmail: devPayments.email,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      servedModel: 'gemini-4-carbon',
      modelArmorVerdict: 'BLOCKED',
      detectedFindings: ['PROMPT_INJECTION'],
      redactedPromptJson: JSON.stringify([{ role: 'user', content: PROMPT_SECRET }]),
      redactedResponseText: ANSWER_SECRET,
      clientIpHash: 'hash456',
    });

    // Access items:
    // 1. Open access review campaign covering both BUs
    await repo.createAccessReviewCampaign({
      reviewId: 'rev-q4-inbox',
      name: 'Q4 access review',
      quarterLabel: '2026-Q4',
      scopeType: 'org',
      scopeId: SEED_ORG_ID,
      dueDate: '2026-12-31',
      createdBy: orgAdmin.email,
      items: [
        {
          userId: devPayments.userId,
          userEmail: devPayments.email,
          displayName: devPayments.displayName,
          buId: SEED_BU_IDS.platform,
          teamId: SEED_TEAM_IDS.paymentsCore,
          currentRole: 'developer',
          currentStatus: 'active',
        },
        {
          userId: devWeb.userId,
          userEmail: devWeb.email,
          displayName: devWeb.displayName,
          buId: SEED_BU_IDS.digital,
          teamId: SEED_TEAM_IDS.webChannels,
          currentRole: 'developer',
          currentStatus: 'active',
        },
      ],
    });
    // 2. Identity conflict on one user
    await repo.updateUser(devWeb.userId, {
      identityConflict: true,
      identityConflictDetail: 'Two sign-in sources disagree about this person’s team.',
    });
    // 3. Enabled IdP source with failed live test
    await repo.createIdpSource({
      sourceId: 'idp-failed-sync',
      name: 'Okta Directory',
      provider: 'generic_oidc',
      enabled: true,
      oidcIssuerUrl: 'https://okta.example.com',
      oidcClientId: 'client-1',
    });
    await repo.updateIdpSource('idp-failed-sync', {
      lastLiveTestStatus: 'failed',
      lastLiveTestAt: nowIso,
      lastLiveTestSummary: 'Directory credentials were rejected.',
    });
    // 4. Provider credential expiring in 5 days (actively bound to enabled model so it surfaces even under modelGardenMaasOnly)
    await repo.createProviderCredential({
      credentialId: 'cred-expiring-5d',
      name: 'Anthropic Production Key',
      provider: 'anthropic',
      storageMode: 'gcp_secret_manager',
      secretManagerRef: 'projects/demo/secrets/anthropic/versions/latest',
      status: 'verified',
      expiresAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
    });
    await repo.updateModel('claude-sonnet-5-5', { credentialId: 'cred-expiring-5d' });

    const cookies = {
      org_admin: await cookieFor(built, orgAdmin),
      bu_admin: await cookieFor(built, buAdmin),
      team_manager: await cookieFor(built, teamManager),
      finops_viewer: await cookieFor(built, finopsViewer),
      security_auditor: await cookieFor(built, securityAuditor),
      developer: await cookieFor(built, devPayments),
    };

    // Developer is forbidden (403)
    const devRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox',
      headers: { cookie: cookies.developer },
    });
    expect(devRes.statusCode).toBe(403);

    // Org admin sees all 5 kinds
    const orgRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?pageSize=100',
      headers: { cookie: cookies.org_admin },
    });
    expect(orgRes.statusCode).toBe(200);
    const orgBody = orgRes.json() as InboxResponse;
    expect(orgBody.unavailable).toEqual([]);
    expect(orgBody.counts.request).toBeGreaterThanOrEqual(3);
    expect(orgBody.counts.budget).toBeGreaterThanOrEqual(2);
    expect(orgBody.counts.spend).toBe(2);
    expect(orgBody.counts.security).toBeGreaterThanOrEqual(2);
    expect(orgBody.counts.access).toBe(4); // review + conflict + failed IdP + expiring credential
    expect(orgBody.counts.all).toBe(
      orgBody.counts.request +
        orgBody.counts.budget +
        orgBody.counts.spend +
        orgBody.counts.security +
        orgBody.counts.access,
    );

    // Urgent items always come before non-urgent items
    const firstNonUrgentIdx = orgBody.items.findIndex((i) => !i.urgent);
    if (firstNonUrgentIdx !== -1) {
      expect(orgBody.items.slice(firstNonUrgentIdx).every((i) => !i.urgent)).toBe(true);
    }

    // Verify grouping rules:
    // - Team alert collapsed to 1 item with highest threshold (90%)
    const teamBudgetItem = orgBody.items.find(
      (i) => i.id === `budget:team:${SEED_TEAM_IDS.paymentsCore}`,
    );
    expect(teamBudgetItem).toBeDefined();
    expect(teamBudgetItem!.title).toContain('90%');
    expect(teamBudgetItem!.count).toBe(2);

    // - >3 users without pending requests collapsed into 1 grouped item linking to /budgets/users?status=near_cap
    const groupedPeople = orgBody.items.find((i) => i.id === 'budget:people');
    expect(groupedPeople).toBeDefined();
    expect(groupedPeople!.title).toMatch(/^\d+ users reached a budget threshold$/);
    expect(groupedPeople!.openPath).toBe('/budgets/users?status=near_cap');

    // - People who already have an open request (Jordan Kim, Maya Lin) are excluded from budget alerts
    expect(orgBody.items.some((i) => i.id === `budget:user:${devWeb.userId}`)).toBe(false);
    expect(orgBody.items.some((i) => i.id === `budget:user:${devMobile.userId}`)).toBe(false);

    // - Security grouped by person + finding type with plain wording
    const noahKeyGroup = orgBody.items.find(
      (i) => i.id === 'security:noah.alvarez@acme-fin.internal:API_KEY_SECRET',
    );
    expect(noahKeyGroup).toBeDefined();
    expect(noahKeyGroup!.title).toBe('Noah Alvarez: 6 prompts with a masked API key');
    expect(noahKeyGroup!.count).toBe(6);

    // - Blocked prompt injection is urgent: true
    const piItem = orgBody.items.find(
      (i) => i.id === `security:${devPayments.email.toLowerCase()}:PROMPT_INJECTION`,
    );
    expect(piItem).toBeDefined();
    expect(piItem!.urgent).toBe(true);
    expect(piItem!.title).toBe('Prompt injection blocked');

    // - Access review wording matches prompt pattern
    const reviewItem = orgBody.items.find((i) => i.id === 'access:review:rev-q4-inbox');
    expect(reviewItem).toBeDefined();
    expect(reviewItem!.title).toBe('Q4 access review: 2 pending, due December 31');

    // - Zero prompt/answer text leaks and zero forbidden jargon anywhere in list
    const orgRawText = JSON.stringify(orgBody);
    expect(orgRawText).not.toContain(PROMPT_SECRET);
    expect(orgRawText).not.toContain(ANSWER_SECRET);
    expect(orgRawText).not.toMatch(FORBIDDEN_JARGON_REGEX);

    // Check security detail has zero prompt/answer leaks and metadata-only records
    const secDetailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent(noahKeyGroup!.id)}`,
      headers: { cookie: cookies.org_admin },
    });
    expect(secDetailRes.statusCode).toBe(200);
    const secDetail = secDetailRes.json() as InboxItemDetail;
    const secDetailText = JSON.stringify(secDetail);
    expect(secDetailText).not.toContain(PROMPT_SECRET);
    expect(secDetailText).not.toContain(ANSWER_SECRET);
    expect(secDetail.quote).toBeNull();
    expect(secDetail.records).toHaveLength(6);
    expect(secDetail.records[0].where).toBe('Gemini 4 Hydrogen');

    // Check team budget alert detail (cap, spent, runout estimate, top spenders)
    const teamBudgetDetailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent(teamBudgetItem!.id)}`,
      headers: { cookie: cookies.org_admin },
    });
    expect(teamBudgetDetailRes.statusCode).toBe(200);
    const teamBudgetDetail = teamBudgetDetailRes.json() as InboxItemDetail;
    expect(teamBudgetDetail.facts.map((f) => f.label)).toEqual(
      expect.arrayContaining(['Monthly limit', 'Spent this month', 'Projected month-end', 'Limit forecast']),
    );
    expect(teamBudgetDetail.breakdownTitle).toBe('Top spenders this month');
    expect(teamBudgetDetail.breakdown.length).toBeGreaterThan(0);
    expect(JSON.stringify(teamBudgetDetail)).not.toMatch(FORBIDDEN_JARGON_REGEX);

    // Check spend anomaly detail (observed, daily baseline, main driver)
    const spendDetailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent('spend:anm-inbox-payments')}`,
      headers: { cookie: cookies.org_admin },
    });
    expect(spendDetailRes.statusCode).toBe(200);
    const spendDetail = spendDetailRes.json() as InboxItemDetail;
    expect(spendDetail.facts.map((f) => f.label)).toEqual(
      expect.arrayContaining(['Observed', 'Daily baseline', 'Main driver']),
    );
    expect(spendDetail.daily).toHaveLength(14);
    expect(JSON.stringify(spendDetail)).not.toMatch(FORBIDDEN_JARGON_REGEX);

    // Check access item details (access review, failed IdP sync, expiring credential)
    for (const accessId of [
      'access:review:rev-q4-inbox',
      'access:idp:idp-failed-sync',
      'access:credential:cred-expiring-5d',
    ]) {
      const accessDetailRes = await built.app.inject({
        method: 'GET',
        url: `/api/v1/inbox/${encodeURIComponent(accessId)}`,
        headers: { cookie: cookies.org_admin },
      });
      expect(accessDetailRes.statusCode, accessId).toBe(200);
      expect(JSON.stringify(accessDetailRes.json())).not.toMatch(FORBIDDEN_JARGON_REGEX);
    }

    // Paging & kind filtering keep counts across ALL kinds
    const page1Res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?kind=security&page=1&pageSize=1',
      headers: { cookie: cookies.org_admin },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = page1Res.json() as InboxResponse;
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0].kind).toBe('security');
    expect(page1.total).toBe(orgBody.counts.security);
    expect(page1.totalPages).toBe(orgBody.counts.security);
    expect(page1.counts).toEqual(orgBody.counts);

    // BU Admin sees only own BU (core-banking), including BU-scoped access review (1 person left!),
    // but 0 org-only access items (no IdP, no credentials, no identity conflicts) and 404 on digital BU items
    const buRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?pageSize=100',
      headers: { cookie: cookies.bu_admin },
    });
    expect(buRes.statusCode).toBe(200);
    const buBody = buRes.json() as InboxResponse;
    expect(buBody.counts.all).toBeLessThan(orgBody.counts.all);
    expect(buBody.counts.access).toBe(1);
    const buReview = buBody.items.find((i) => i.id === 'access:review:rev-q4-inbox');
    expect(buReview?.title).toBe('Q4 access review: 1 pending, due December 31');
    expect(buBody.items.some((i) => i.id === noahKeyGroup!.id)).toBe(false);
    // Out-of-BU detail returns 404
    const buOutOfScope = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent('spend:anm-inbox-digital')}`,
      headers: { cookie: cookies.bu_admin },
    });
    expect(buOutOfScope.statusCode).toBe(404);

    // Team Manager sees 0 security items, 0 access items, and fewer total items than org_admin
    const mgrRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?pageSize=100',
      headers: { cookie: cookies.team_manager },
    });
    expect(mgrRes.statusCode).toBe(200);
    const mgrBody = mgrRes.json() as InboxResponse;
    expect(mgrBody.counts.security).toBe(0);
    expect(mgrBody.counts.access).toBe(0);
    expect(mgrBody.counts.all).toBeLessThan(orgBody.counts.all);
    expect(mgrBody.items.every((i) => i.kind !== 'security' && i.kind !== 'access')).toBe(true);
    // Team Manager trying to view a security item gets 404
    const mgrSecDetail = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent(piItem!.id)}`,
      headers: { cookie: cookies.team_manager },
    });
    expect(mgrSecDetail.statusCode).toBe(404);

    // FinOps Viewer sees 0 requests, 0 security, 0 access, and read-only actions on budget & spend
    const finRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?pageSize=100',
      headers: { cookie: cookies.finops_viewer },
    });
    expect(finRes.statusCode).toBe(200);
    const finBody = finRes.json() as InboxResponse;
    expect(finBody.counts.request).toBe(0);
    expect(finBody.counts.security).toBe(0);
    expect(finBody.counts.access).toBe(0);
    expect(finBody.counts.budget).toBeGreaterThan(0);
    expect(finBody.counts.spend).toBe(2);
    expect(finBody.items.every((i) => i.actions.every((a) => a === 'open'))).toBe(true);

    // Security Auditor sees 0 requests, 0 access, can resolve security & spend, cannot acknowledge budget
    const audRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?pageSize=100',
      headers: { cookie: cookies.security_auditor },
    });
    expect(audRes.statusCode).toBe(200);
    const audBody = audRes.json() as InboxResponse;
    expect(audBody.counts.request).toBe(0);
    expect(audBody.counts.access).toBe(0);
    expect(audBody.counts.security).toBe(orgBody.counts.security);
    expect(audBody.counts.spend).toBe(2);
    for (const sec of audBody.items.filter((i) => i.kind === 'security')) {
      expect(sec.actions).toContain('resolve');
    }
    for (const b of audBody.items.filter((i) => i.kind === 'budget')) {
      expect(b.actions).toEqual(['open']);
      expect(b.openPath).toBe('/audit/alerts');
    }
  });

  // -------------------------------------------------------------------------
  // 3. Budget people grouping threshold (<=3 single items vs >3 grouped)
  // -------------------------------------------------------------------------
  it('shows up to 3 single person budget alerts and collapses 4+ into one grouped item', async () => {
    const built = await startTestApp({ authMode: 'dev_open', seedMode: 'none' });
    const { repo } = built.services;
    const org = await repo.createOrganization({ orgId: 'org-g', name: 'Test Org', monthlyUsdLimit: 10000 });
    const bu = await repo.createBusinessUnit({ buId: 'bu-g', orgId: org.orgId, name: 'Engineering', monthlyUsdLimit: 5000 });
    const team = await repo.createTeam({
      teamId: 'team-g',
      buId: bu.buId,
      orgId: org.orgId,
      name: 'Platform',
      managerEmail: 'mgr@example.com',
      monthlyUsdLimit: 2000,
    });
    const nowIso = new Date().toISOString();

    const addUserAlert = async (n: number) => {
      const u = await repo.createUser({
        idpProvider: 'standalone_local',
        idpSubject: `grp-u-${n}`,
        email: `u${n}@example.com`,
        displayName: `Engineer ${n}`,
        orgId: org.orgId,
        buId: bu.buId,
        teamId: team.teamId,
        role: 'developer',
        status: 'active',
      });
      await repo.recordBudgetAlertIfNew(`grp-alert-${n}`, {
        alertId: `alt-grp-${n}`,
        eventTs: nowIso,
        scopeType: 'user_monthly',
        scopeId: u.userId,
        scopeName: `${u.displayName} (${u.email})`,
        thresholdPct: 85,
        actualPct: 88,
        spendUsd: 88,
        effectiveLimitUsd: 100,
        requestedModel: 'gemini-4-hydrogen',
        actionTaken: 'NOTIFY',
        userEmail: u.email,
        acknowledged: false,
      });
      return u;
    };

    await addUserAlert(1);
    await addUserAlert(2);
    await addUserAlert(3);

    const res3 = (await built.app.inject({ method: 'GET', url: '/api/v1/inbox?kind=budget' })).json() as InboxResponse;
    expect(res3.counts.budget).toBe(3);
    expect(res3.items.some((i) => i.id === 'budget:people')).toBe(false);
    expect(res3.items.every((i) => i.id.startsWith('budget:user:'))).toBe(true);

    // 4th person triggers grouping into one item
    await addUserAlert(4);
    const res4 = (await built.app.inject({ method: 'GET', url: '/api/v1/inbox?kind=budget' })).json() as InboxResponse;
    expect(res4.counts.budget).toBe(1);
    expect(res4.items[0].id).toBe('budget:people');
    expect(res4.items[0].title).toBe('4 users reached a budget threshold');
    expect(res4.items[0].openPath).toBe('/budgets/users?status=near_cap');

    // Closing the grouped `budget:people` item closes all 4 alerts and is idempotent
    const closePeople1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/inbox/budget%3Apeople/close',
      payload: { action: 'acknowledge', note: 'Batch reviewed' },
    });
    expect(closePeople1.statusCode).toBe(200);
    expect(closePeople1.json()).toEqual({ ok: true, id: 'budget:people', closed: 4 });
    const afterPeople = (await built.app.inject({ method: 'GET', url: '/api/v1/inbox?kind=budget' })).json() as InboxResponse;
    expect(afterPeople.counts.budget).toBe(0);
    const closePeople2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/inbox/budget%3Apeople/close',
      payload: { action: 'acknowledge' },
    });
    expect(closePeople2.statusCode).toBe(200);
    expect(closePeople2.json()).toEqual({ ok: true, id: 'budget:people', closed: 0 });
  });

  // -------------------------------------------------------------------------
  // 4. Closing budget (Redis + SQL), spend, and security — stays closed, idempotent, audited
  // -------------------------------------------------------------------------
  it('closes budget (Redis + SQL), spend, and security items completely, idempotently, and logs audit events', async () => {
    const nowIso = new Date().toISOString();
    const redisAlert: BudgetAlertEvent = {
      alertId: 'alt-redis-team-100',
      eventTs: nowIso,
      scopeType: 'team_monthly',
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: 'Core Payments Ledger',
      thresholdPct: 100,
      actualPct: 102,
      spendUsd: 5610,
      effectiveLimitUsd: 5500,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'BLOCK',
      userEmail: 'maya.lin@acme-fin.internal',
      acknowledged: false,
    };
    const { mockRedis, sets } = createMockRedisWithAlerts([redisAlert]);
    const built = await startTestApp({
      authMode: 'local_pilot',
      seedMode: 'demo',
      redisClient: mockRedis,
    });
    const { repo } = built.services;

    // Also add a SQL alert on the SAME team so closing must clear BOTH SQL and Redis
    await repo.recordBudgetAlertIfNew('dedup-sql-team-85', {
      alertId: 'alt-sql-team-85',
      eventTs: new Date(Date.now() - 60_000).toISOString(),
      scopeType: 'team_monthly',
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: 'Core Payments Ledger',
      thresholdPct: 85,
      actualPct: 86,
      spendUsd: 4730,
      effectiveLimitUsd: 5500,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'NOTIFY',
      userEmail: 'maya.lin@acme-fin.internal',
      acknowledged: false,
    });

    // Add an open spend anomaly
    await repo.upsertFinOpsAnomaly({
      anomalyId: 'anm-close-test',
      scopeType: 'team',
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: 'Core Payments Ledger',
      anomalyType: 'daily_spike',
      severity: 'warning',
      observedUsd: 410,
      baselineUsd: 160,
      zScore: 3.4,
      status: 'open',
      detectedAt: nowIso,
    });

    // Add 3 grouped security findings for one person
    for (let i = 0; i < 3; i += 1) {
      await repo.insertSocAuditEvent({
        auditId: `aud-close-grp-${i}`,
        requestId: `req-close-grp-${i}`,
        traceId: `trace-close-grp-${i}`,
        eventTs: new Date(Date.now() - i * 30_000).toISOString(),
        userEmail: 'close.target@acme-fin.internal',
        buId: SEED_BU_IDS.platform,
        teamId: SEED_TEAM_IDS.paymentsCore,
        servedModel: 'gemini-4-hydrogen',
        modelArmorVerdict: 'MASKED',
        detectedFindings: ['CREDIT_CARD'],
        redactedPromptJson: '[]',
        redactedResponseText: '',
        clientIpHash: null,
      });
    }

    const orgAdmin = (await repo.getUser(SEED_USER_IDS.priya))!;
    const finopsViewer = (await repo.getUser(SEED_USER_IDS.chloe))!;
    const teamMgr = (await repo.getUser(SEED_USER_IDS.david))!;
    const adminCookie = await cookieFor(built, orgAdmin);
    const finopsCookie = await cookieFor(built, finopsViewer);
    const mgrCookie = await cookieFor(built, teamMgr);

    const budgetId = `budget:team:${SEED_TEAM_IDS.paymentsCore}`;
    const spendId = 'spend:anm-close-test';
    const secId = 'security:close.target@acme-fin.internal:CREDIT_CARD';

    // Read-only finops_viewer cannot close any item (403)
    const finClose = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(budgetId)}/close`,
      headers: { cookie: finopsCookie },
      payload: { action: 'acknowledge' },
    });
    expect(finClose.statusCode).toBe(403);

    // Team manager cannot close spend anomaly (403)
    const mgrCloseSpend = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(spendId)}/close`,
      headers: { cookie: mgrCookie },
      payload: { action: 'resolve' },
    });
    expect(mgrCloseSpend.statusCode).toBe(403);

    // 1. Close budget item (closes BOTH SQL alert and Redis alert!)
    const closeBudget1 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(budgetId)}/close`,
      headers: { cookie: adminCookie },
      payload: { action: 'acknowledge', note: 'Reviewed with payments lead' },
    });
    expect(closeBudget1.statusCode).toBe(200);
    expect(closeBudget1.json()).toEqual({ ok: true, id: budgetId, closed: 2 });
    expect(sets.get('agy:alerts:acked')?.has('alt-redis-team-100')).toBe(true);

    // Leaves list and stays closed on reload + 404 on detail
    const afterBudgetList = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/inbox?kind=budget',
        headers: { cookie: adminCookie },
      })
    ).json() as InboxResponse;
    expect(afterBudgetList.items.some((i) => i.id === budgetId)).toBe(false);
    const afterBudgetDetail = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent(budgetId)}`,
      headers: { cookie: adminCookie },
    });
    expect(afterBudgetDetail.statusCode).toBe(404);

    // Closing budget a second time is idempotent (`closed: 0`)
    const closeBudget2 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(budgetId)}/close`,
      headers: { cookie: adminCookie },
      payload: { action: 'acknowledge' },
    });
    expect(closeBudget2.statusCode).toBe(200);
    expect(closeBudget2.json()).toEqual({ ok: true, id: budgetId, closed: 0 });

    // 2. Close spend anomaly
    const closeSpend1 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(spendId)}/close`,
      headers: { cookie: adminCookie },
      payload: { action: 'resolve', note: 'Expected release load test' },
    });
    expect(closeSpend1.statusCode).toBe(200);
    expect(closeSpend1.json()).toEqual({ ok: true, id: spendId, closed: 1 });
    const afterSpendList = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/inbox?kind=spend',
        headers: { cookie: adminCookie },
      })
    ).json() as InboxResponse;
    expect(afterSpendList.items.some((i) => i.id === spendId)).toBe(false);
    const closeSpend2 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(spendId)}/close`,
      headers: { cookie: adminCookie },
      payload: { action: 'resolve' },
    });
    expect(closeSpend2.statusCode).toBe(200);
    expect(closeSpend2.json()).toEqual({ ok: true, id: spendId, closed: 0 });

    // 3. Close grouped security finding (closes ALL 3 underlying SOC audit events!)
    const closeSec1 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(secId)}/close`,
      headers: { cookie: adminCookie },
      payload: { action: 'resolve', note: 'Confirmed synthetic test card' },
    });
    expect(closeSec1.statusCode).toBe(200);
    expect(closeSec1.json()).toEqual({ ok: true, id: secId, closed: 3 });

    const afterSecList = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/inbox?kind=security',
        headers: { cookie: adminCookie },
      })
    ).json() as InboxResponse;
    expect(afterSecList.items.some((i) => i.id === secId)).toBe(false);

    // Closing security group a second time is idempotent (`closed: 0`)
    const closeSec2 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(secId)}/close`,
      headers: { cookie: adminCookie },
      payload: { action: 'resolve' },
    });
    expect(closeSec2.statusCode).toBe(200);
    expect(closeSec2.json()).toEqual({ ok: true, id: secId, closed: 0 });

    // Admin audit log recorded all 3 closures
    const auditLogs = await repo.listAdminAuditEvents({ action: 'inbox.close', limit: 20 });
    expect(auditLogs.events.length).toBeGreaterThanOrEqual(3);
    expect(auditLogs.events.map((e) => e.targetId)).toEqual(
      expect.arrayContaining([budgetId, 'anm-close-test', secId]),
    );
  });

  it('closes routine findings together, and leaves blocked attacks, started cases and newer findings open', async () => {
    const built = await startTestApp({ authMode: 'local_pilot', seedMode: 'demo' });
    const { repo } = built.services;
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const add = (id: string, who: string, code: string, verdict: 'MASKED' | 'BLOCKED', minutes: number, buId: string = SEED_BU_IDS.platform) =>
      repo.insertSocAuditEvent({
        auditId: id,
        requestId: `req-${id}`,
        traceId: `trace-${id}`,
        eventTs: at(minutes),
        userEmail: `${who}@acme-fin.internal`,
        buId,
        teamId: SEED_TEAM_IDS.paymentsCore,
        servedModel: 'gemini-4-hydrogen',
        modelArmorVerdict: verdict,
        detectedFindings: [code],
        redactedPromptJson: '[]',
        redactedResponseText: '',
        clientIpHash: null,
      });
    const cookies = Object.fromEntries(
      await Promise.all(
        (['priya', 'elena', 'david', 'chloe', 'alex', 'sophia'] as const).map(async (name) => [
          name,
          await cookieFor(built, (await repo.getUser(SEED_USER_IDS[name]))!),
        ]),
      ),
    ) as Record<string, string>;
    const list = async (who: string, query = '?kind=security&pageSize=100') =>
      (await built.app.inject({ method: 'GET', url: `/api/v1/inbox${query}`, headers: { cookie: cookies[who] } })).json() as InboxResponse;
    const close = (who: string, payload: object) =>
      built.app.inject({ method: 'POST', url: '/api/v1/inbox/close-routine', headers: { cookie: cookies[who] }, payload });

    // Clear what the demo data brings, so that the counts below are exact.
    await close('priya', { seenAt: new Date().toISOString() });

    await add('rt-key-1', 'routine.one', 'API_KEY_SECRET', 'MASKED', 30);
    await add('rt-key-2', 'routine.one', 'API_KEY_SECRET', 'MASKED', 20);
    await add('rt-card', 'routine.two', 'CREDIT_CARD', 'MASKED', 25);
    await add('rt-other-unit', 'routine.three', 'EMAIL_ADDRESS', 'MASKED', 25, SEED_BU_IDS.digital);
    await add('rt-attack', 'attacker', 'PROMPT_INJECTION', 'BLOCKED', 25);
    await add('rt-attack-masked', 'attacker.two', 'PROMPT_INJECTION', 'MASKED', 25);
    await add('rt-mixed-1', 'mixed', 'API_KEY_SECRET', 'MASKED', 25);
    await add('rt-mixed-2', 'mixed', 'API_KEY_SECRET', 'BLOCKED', 24);
    await add('rt-started', 'started', 'US_SSN', 'MASKED', 25);
    await repo.upsertSocTriage('rt-started', { triageStatus: 'investigating', updatedBy: 'someone@acme-fin.internal' });

    const before = await list('priya');
    expect(before.routine).toEqual({
      items: 3,
      records: 4,
      types: expect.arrayContaining([
        { code: 'API_KEY_SECRET', label: 'API key', items: 1 },
        { code: 'CREDIT_CARD', label: 'Payment card number', items: 1 },
        { code: 'EMAIL_ADDRESS', label: 'Email address', items: 1 },
      ]),
    });
    expect((await list('priya', '')).urgent).toBeGreaterThanOrEqual(2);
    // People who may not close findings are not offered it, and the server refuses them.
    for (const who of ['chloe', 'alex', 'sophia']) expect((await close(who, { seenAt: before.generatedAt })).statusCode).toBe(403);
    expect((await list('sophia', '')).routine).toBeNull();
    expect((await close('priya', {})).statusCode).toBe(400);

    // A unit admin sees and closes their own unit only.
    expect((await list('elena')).routine?.items).toBe(2);
    const seenAt = at(22);
    const partly = await close('elena', { seenAt, note: 'Weekly check' });
    expect(partly.statusCode).toBe(200);
    expect(partly.json()).toEqual({ ok: true, items: 2, closed: 2 });
    // The prompt that came in after the list was read is still there.
    expect((await list('elena')).routine).toMatchObject({ items: 1, records: 1 });

    const all = await close('priya', { seenAt: new Date().toISOString() });
    expect(all.json()).toEqual({ ok: true, items: 2, closed: 2 });
    expect((await close('priya', { seenAt: new Date().toISOString() })).json()).toEqual({ ok: true, items: 0, closed: 0 });

    const after = await list('priya');
    expect(after.routine).toBeNull();
    expect(after.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        'security:attacker@acme-fin.internal:PROMPT_INJECTION',
        'security:attacker.two@acme-fin.internal:PROMPT_INJECTION',
        'security:mixed@acme-fin.internal:API_KEY_SECRET',
        'security:started@acme-fin.internal:US_SSN',
      ]),
    );
    const others = (r: InboxResponse) => [r.counts.request, r.counts.budget, r.counts.spend, r.counts.access];
    expect(others(after)).toEqual(others(before));

    const audit = await repo.listAdminAuditEvents({ action: 'inbox.close_routine', limit: 20 });
    expect(audit.events[0].summary).toBe('Closed 2 routine findings (2 prompts) together');
    expect(audit.events.some((e) => e.summary.includes('Weekly check') && e.buId === SEED_BU_IDS.platform)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 5. Partial failure resilience (`unavailable`)
  // -------------------------------------------------------------------------
  it('populates `unavailable` when one source throws without emptying the remaining kinds', async () => {
    const built = await startTestApp({ authMode: 'dev_open', seedMode: 'demo' });
    vi.spyOn(built.services.repo, 'listFinOpsAnomalies').mockRejectedValueOnce(
      new Error('Simulated anomaly store outage'),
    );

    const res = await built.app.inject({ method: 'GET', url: '/api/v1/inbox' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as InboxResponse;
    expect(body.unavailable).toEqual(['spend']);
    expect(body.counts.spend).toBe(0);
    expect(body.counts.request).toBeGreaterThan(0);
    expect(body.items.length).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // 6. Self-approval SoD, tiered threshold `maxApproveUsd`, and tight-team warning in `effects`
  // -------------------------------------------------------------------------
  it('blocks self-approval with a clear note and warns when parent team has no room left', async () => {
    const built = await startTestApp({ authMode: 'local_pilot', seedMode: 'demo' });
    const { repo } = built.services;

    // Configure tiered approval ceiling + THB display currency to verify currency formatting
    await repo.upsertOpsSettings({
      topupBuAdminThresholdUsd: 200,
      topupOrgAdminThresholdUsd: 500,
      displayCurrency: 'THB',
      exchangeRateToUsd: 35,
      updatedBy: 'test',
    });

    const teamMgr = (await repo.getUser(SEED_USER_IDS.david))!;
    const buAdmin = (await repo.getUser(SEED_USER_IDS.elena))!;
    const devHannah = (await repo.getUser(SEED_USER_IDS.hannah))!;

    // Team manager submits a request for themselves -> MUST be blocked from deciding their own request
    const selfReq = await repo.createTopUpRequest({
      requesterUserId: teamMgr.userId,
      scopeType: 'user',
      scopeId: teamMgr.userId,
      requestedUsd: 100,
      durationDays: 5,
      justification: 'Need headroom for quarterly audit scripts.',
      status: 'pending',
    });

    // Request exceeding team manager's $200 threshold
    const bigReq = await repo.createTopUpRequest({
      requesterUserId: devHannah.userId,
      scopeType: 'user',
      scopeId: devHannah.userId,
      requestedUsd: 300,
      durationDays: 7,
      justification: 'Large migration refactor.',
      status: 'pending',
    });

    // Exhaust team-payments-core monthly cap so team has NO room left
    const teamPol = (await repo.getBudgetPolicy('team', SEED_TEAM_IDS.paymentsCore))!;
    await repo.upsertBudgetPolicy('team', SEED_TEAM_IDS.paymentsCore, {
      monthlyUsdLimit: 10,
      dailyUsdLimit: null,
      alertPct1: teamPol.alertPct1,
      alertPct2: teamPol.alertPct2,
      downgradePct: teamPol.downgradePct,
      hardStopPct: teamPol.hardStopPct,
      downgradeMap: teamPol.downgradeMap,
      resetTimezone: 'UTC',
      updatedBy: 'test',
    });
    await repo.insertFinOpsEvent({
      eventId: 'evt-exhaust-team-1',
      requestId: 'req-exhaust-team-1',
      traceId: 'trace-exhaust-team-1',
      eventTs: new Date().toISOString(),
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      userId: devHannah.userId,
      userEmail: devHannah.email,
      clientSurface: 'antigravity',
      requestedModel: 'gemini-4-hydrogen',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 1000,
      thinkingTokens: 0,
      costMicroUsd: 50_000_000, // $50 > $10 team cap
      estimatedUsd: 50,
      cacheSavingsUsd: 0,
      latencyMs: 120,
      httpStatus: 200,
    });

    const mgrCookie = await cookieFor(built, teamMgr);
    const buCookie = await cookieFor(built, buAdmin);

    const mgrInbox = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/inbox?kind=request',
        headers: { cookie: mgrCookie },
      })
    ).json() as InboxResponse;

    const selfItem = mgrInbox.items.find((i) => i.id === `request:${selfReq.requestId}`);
    expect(selfItem).toBeDefined();
    expect(selfItem!.actions).toEqual(['open']);
    expect(selfItem!.note).toBe('Requesters cannot approve their own budget requests.');
    // Currency formatting follows org's THB setting
    expect(selfItem!.title).toContain('฿');
    expect(selfItem!.title).not.toContain('$');

    const bigItemForMgr = mgrInbox.items.find((i) => i.id === `request:${bigReq.requestId}`);
    expect(bigItemForMgr).toBeDefined();
    expect(bigItemForMgr!.actions).toEqual(['open']);
    expect(bigItemForMgr!.note).toContain('require business unit or organization administrator approval');

    // BU admin CAN decide the $300 request (under $500 org threshold), and detail includes maxApproveUsd + team-no-room warning
    const bigDetailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent(`request:${bigReq.requestId}`)}`,
      headers: { cookie: buCookie },
    });
    expect(bigDetailRes.statusCode).toBe(200);
    const detail = bigDetailRes.json() as InboxItemDetail;
    expect(detail.item.actions).toEqual(['approve', 'decline', 'open']);
    expect(detail.maxApproveUsd).toBe(500);
    expect(detail.daily).toHaveLength(14);
    expect(detail.breakdown.some((b) => b.label === 'Gemini 4 Hydrogen')).toBe(true);
    expect(detail.effectsTitle).toBe('If you approve');
    expect(detail.effects.some((e) => e.after.includes('Budget exhausted'))).toBe(true);
    expect(detail.effects.some((e) => e.after.includes('Remains paused until'))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 7. BigQuery grouped 7-day partition-limited security query + 60s caching + immediate close
  // -------------------------------------------------------------------------
  it('queries BigQuery with one grouped 7-day partition-limited query, caches for 60s, and reflects SQL closes immediately', async () => {
    let bqCallCount = 0;
    let lastSql = '';
    const mockBq = new BigQueryTelemetryService(
      {
        bqFinopsTable: '',
        bqSocAuditTable: 'demo-proj.ag_audit_prompts.prompt_audit_events',
        bqBillingExportTable: '',
      },
      {
        tokenFetcher: async () => 'fake-token',
        fetchImpl: async (_url, init) => {
          bqCallCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
          lastSql = body.query ?? '';
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'user_email', type: 'STRING' },
                  { name: 'bu_id', type: 'STRING' },
                  { name: 'team_id', type: 'STRING' },
                  { name: 'finding_code', type: 'STRING' },
                  { name: 'total_count', type: 'INTEGER' },
                  { name: 'latest_event_ts', type: 'STRING' },
                  { name: 'has_blocked', type: 'BOOLEAN' },
                  { name: 'audit_ids_json', type: 'STRING' },
                  { name: 'records_json', type: 'STRING' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: 'noah.alvarez@acme-fin.internal' },
                    { v: SEED_BU_IDS.digital },
                    { v: SEED_TEAM_IDS.webChannels },
                    { v: 'API_KEY_SECRET' },
                    { v: '4' },
                    { v: new Date().toISOString() },
                    { v: 'false' },
                    { v: JSON.stringify(['aud-bq-1', 'aud-bq-2', 'aud-bq-3', 'aud-bq-4']) },
                    {
                      v: JSON.stringify([
                        {
                          auditId: 'aud-bq-1',
                          eventTs: new Date().toISOString(),
                          servedModel: 'gemini-4-hydrogen',
                          modelArmorVerdict: 'MASKED',
                        },
                      ]),
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      },
    );

    const built = await startTestApp({
      authMode: 'dev_open',
      seedMode: 'demo',
      bqTelemetry: mockBq,
    });

    const r1 = (await built.app.inject({ method: 'GET', url: '/api/v1/inbox?kind=security' })).json() as InboxResponse;
    expect(bqCallCount).toBe(1);
    expect(lastSql).toContain('event_ts >= @sinceTs');
    expect(lastSql).toContain('GROUP BY user_email, finding_code');
    expect(r1.items).toHaveLength(1);
    expect(r1.items[0].title).toBe('Noah Alvarez: 4 prompts with a masked API key');

    // Second call within 60s uses the cache (0 additional BigQuery calls!)
    const r2 = (await built.app.inject({ method: 'GET', url: '/api/v1/inbox?kind=security' })).json() as InboxResponse;
    expect(bqCallCount).toBe(1);
    expect(r2.items).toHaveLength(1);

    // Closing the group persists triage in SQL and immediately hides the group even while BQ cache is warm!
    const closeRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${encodeURIComponent(r1.items[0].id)}/close`,
      payload: { action: 'resolve', note: 'Rotated key' },
    });
    expect(closeRes.statusCode).toBe(200);
    expect(closeRes.json()).toEqual({ ok: true, id: r1.items[0].id, closed: 4 });

    const r3 = (await built.app.inject({ method: 'GET', url: '/api/v1/inbox?kind=security' })).json() as InboxResponse;
    expect(bqCallCount).toBe(1);
    expect(r3.items).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // 8. Alert & Top-Up console links point to /inbox?item=...
  // -------------------------------------------------------------------------
  it('links admin Slack/Teams notifications to /inbox?item=...', async () => {
    const built = await startTestApp({ authMode: 'dev_open', seedMode: 'demo' });
    await built.services.repo.upsertOpsSettings({
      controlPlaneHost: 'https://console.example.test',
      slackWebhookUrl: 'https://hooks.slack.com/services/T00/B00/XXX',
      updatedBy: 'test',
    });

    const postedPayloads: Array<{ text?: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      postedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { text?: string });
      return new Response('ok', { status: 200 });
    });

    await dispatchTopUpWebhookNotification({
      services: built.services,
      log: built.app.log,
      event: 'created',
      scopeLabel: 'user:Jordan Kim',
      amountUsd: 350,
      durationDays: 7,
      actorLabel: 'Jordan Kim',
      requestId: 'req-link-1',
    });
    await dispatchBudgetAlertNotification(
      built.services,
      {
        alertId: 'alt-link-1',
        eventTs: new Date().toISOString(),
        scopeType: 'team_monthly',
        scopeId: SEED_TEAM_IDS.paymentsCore,
        scopeName: 'Core Payments Ledger',
        thresholdPct: 85,
        actualPct: 86,
        spendUsd: 4730,
        effectiveLimitUsd: 5500,
        requestedModel: 'gemini-4-neon',
        actionTaken: 'NOTIFY',
        userEmail: null,
        acknowledged: false,
      },
      { fetchImpl: fetchSpy as unknown as typeof fetch },
    );
    await dispatchRunawayNotification(
      built.services,
      {
        anomalyId: 'anm-link-1',
        scopeType: 'user',
        scopeId: SEED_USER_IDS.maya,
        scopeName: 'Maya Lin',
        anomalyType: 'hourly_runaway',
        severity: 'critical',
        observedUsd: 42,
        baselineUsd: 15,
        zScore: 2.8,
        status: 'open',
        detailJson: null,
        detectedAt: new Date().toISOString(),
        updatedBy: null,
        updatedAt: new Date().toISOString(),
      },
      { fetchImpl: fetchSpy as unknown as typeof fetch },
    );

    const texts = postedPayloads.map((p) => p.text ?? '');
    expect(texts.some((t) => t.includes('https://console.example.test/inbox?item=request:req-link-1'))).toBe(true);
    expect(
      texts.some((t) =>
        t.includes(`https://console.example.test/inbox?item=budget:team:${SEED_TEAM_IDS.paymentsCore}`),
      ),
    ).toBe(true);
    expect(texts.some((t) => t.includes('https://console.example.test/inbox?item=spend:anm-link-1'))).toBe(true);
  });
});
