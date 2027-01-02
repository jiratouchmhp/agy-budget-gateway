import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { Redis } from 'ioredis';
import {
  LiveCapStatusResponseSchema,
  type BrokerPersonalUsageResponse,
  type EnforcementScope,
  type InboxItemDetail,
  type InboxResponse,
  type LiveCapStatusResponse,
  type PaginatedUsersResponse,
  type PortalMeResponse,
  type TopUpRequest,
  type User,
} from '@agy/shared';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { buildApp, getRequiredRolesForRoute, type BuiltApp } from '../server.js';
import { getPeriodKeys } from '../services/budgetEngine.js';
import { buildMetrics, computeEffectiveUserStatus } from '../routes/context.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

interface MockRedisBundle {
  redis: Redis;
  kv: Map<string, string>;
  hashes: Map<string, Record<string, string>>;
}

function createMockRedis(): MockRedisBundle {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const redis = {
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
    del: async (...keys: string[]) => {
      for (const k of keys) {
        kv.delete(k);
        hashes.delete(k);
      }
      return keys.length;
    },
    lrange: async () => [],
    smembers: async () => [],
    sadd: async () => 1,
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
        del: (...keys: string[]) => {
          ops.push(() => {
            for (const k of keys) {
              kv.delete(k);
              hashes.delete(k);
            }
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
  return { redis, kv, hashes };
}

async function cookieFor(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function createBrokerAuthHeaders(
  built: BuiltApp,
  user: User,
  method: string,
  urlPath: string,
): Promise<{ authorization: string; dpop: string; deviceId: string }> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const pubJwk = await exportJWK(publicKey);
  const jwkThumbprint = await built.services.brokerCrypto.computeJwkThumbprint(
    pubJwk as Parameters<typeof built.services.brokerCrypto.computeJwkThumbprint>[0],
  );
  const device = await built.services.repo.createEnrolledDevice({
    userId: user.userId,
    deviceName: 'Phase2 Test Device',
    os: 'linux',
    arch: 'x64',
    clientVersion: '1.2.2',
    publicJwkJson: JSON.stringify(pubJwk),
    jwkThumbprint,
    refreshTokenHash: crypto.createHash('sha256').update(`rt-${crypto.randomUUID()}`).digest('hex'),
    refreshExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  });
  const accessToken = await built.services.brokerCrypto.signBrokerAccessToken({
    user,
    deviceId: device.deviceId,
    jwkThumbprint,
    ttlSeconds: 900,
    cohortExpiresAt: null,
  });
  const ath = crypto.createHash('sha256').update(accessToken, 'utf8').digest('base64url');
  const dpop = await new SignJWT({
    htm: method.toUpperCase(),
    htu: `https://cp.acme.example${urlPath}`,
    jti: crypto.randomUUID(),
    ath,
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: pubJwk })
    .setIssuedAt()
    .sign(privateKey);
  return {
    authorization: `DPoP ${accessToken}`,
    dpop,
    deviceId: device.deviceId,
  };
}

describe('Phase 2 — Daily-Only Personal Quotas, Org Admin Self-Approval, Inbox, Block Reasons & Live Cap Status', () => {
  const apps: BuiltApp[] = [];
  const tempDirs: string[] = [];

  async function startBootstrapApp(redisClient?: Redis): Promise<BuiltApp> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-phase2-test-'));
    tempDirs.push(dir);
    const built = await buildApp(
      {
        sqlitePath: path.join(dir, 'phase2.db'),
        authMode: 'local_pilot',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        bootstrapAdminPassword: 'StrongAdminPassword!2026',
        sessionSecret: 'phase2-test-secret-0123456789abcdef',
        gatewayPublicHost: 'https://gw.acme.example',
        controlPlaneHost: 'https://cp.acme.example',
        logLevel: 'silent',
      },
      { redisClient },
    );
    await built.app.ready();
    apps.push(built);
    return built;
  }

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.app.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('maintains strict 3-file DDL parity (db/schema.sql, repository.ts, pgRepository.ts) and runs SQLite migrations cleanly', async () => {
    const schemaSql = fs.readFileSync(path.join(REPO_ROOT, 'db/schema.sql'), 'utf8');
    const sqliteSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/api/src/db/repository.ts'), 'utf8');
    const pgSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/api/src/db/pgRepository.ts'), 'utf8');

    const parityColumns = [
      'allow_org_admin_self_approval',
      'target_period',
      'approved_usd',
      'default_member_daily_usd_limit',
      'default_member_monthly_usd_limit',
      'default_member_monthly_uncapped',
      'allowance_source',
    ];
    for (const col of parityColumns) {
      expect(schemaSql, `db/schema.sql missing ${col}`).toContain(col);
      expect(sqliteSrc, `repository.ts missing ${col}`).toContain(col);
      expect(pgSrc, `pgRepository.ts missing ${col}`).toContain(col);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-phase2-mig-'));
    tempDirs.push(dir);
    const repo = new SqliteControlPlaneRepository(path.join(dir, 'mig.db'));
    await repo.init();
    const ops = await repo.getOpsSettings();
    expect(ops.allowOrgAdminSelfApproval).toBe(true);
    const toggled = await repo.upsertOpsSettings({ allowOrgAdminSelfApproval: false });
    expect(toggled.allowOrgAdminSelfApproval).toBe(false);
    // Partial update preserves allowOrgAdminSelfApproval
    const partial = await repo.upsertOpsSettings({ cacheTargetPct: 75 });
    expect(partial.allowOrgAdminSelfApproval).toBe(false);
    await repo.close();
  });

  it('seeds daily-only personal defaults on bootstrap and detects $0 daily freezes & daily blocks when monthlyUncapped=true', async () => {
    const built = await startBootstrapApp();
    const { repo } = built.services;

    const [org] = await repo.listOrganizations();
    const orgPol = await repo.getBudgetPolicy('org', org.orgId);
    expect(orgPol?.monthlyUsdLimit).toBe(5000);
    expect(orgPol?.monthlyUncapped).toBe(false);
    expect(orgPol?.defaultMemberDailyUsdLimit).toBe(25);
    expect(orgPol?.defaultMemberMonthlyUncapped).toBe(true);

    const admin = (await repo.getUserByEmail('admin@acme.example'))!;
    const adminPol = (await repo.getBudgetPolicy('user', admin.userId))!;
    expect(adminPol.dailyUsdLimit).toBe(25);
    expect(adminPol.monthlyUncapped).toBe(true);
    expect(adminPol.allowanceSource).toBe('inherited');

    // $0 daily freeze with monthlyUncapped=true MUST evaluate as blocked at 100% on user_daily!
    const now = new Date();
    const frozenPolicy = {
      ...adminPol,
      dailyUsdLimit: 0,
      monthlyUncapped: true,
      monthlyUsdLimit: 0,
      tempTopupUsd: 0,
      activeTopupGrants: [],
    };
    const frozenMetrics = buildMetrics({
      policy: frozenPolicy,
      agg: undefined,
      dailyMicroUsd: 0,
      inflightMicroUsd: 0,
      now,
    });
    expect(frozenMetrics.dailyLimitUsd).toBe(0);
    expect(frozenMetrics.dailyUtilizationPct).toBe(100);
    expect(frozenMetrics.status).toBe('blocked');
    const frozenEff = computeEffectiveUserStatus({ userMetrics: frozenMetrics });
    expect(frozenEff.effectiveStatus).toBe('blocked');
    expect(frozenEff.limitingScope).toBe('user_daily');

    // Daily spend > daily cap with monthlyUncapped=true evaluates as blocked on user_daily!
    const overDailyMetrics = buildMetrics({
      policy: adminPol,
      agg: undefined,
      dailyMicroUsd: 26_000_000,
      inflightMicroUsd: 0,
      now,
    });
    expect(overDailyMetrics.status).toBe('blocked');
    expect(overDailyMetrics.dailyUtilizationPct).toBe(104);
    const overDailyEff = computeEffectiveUserStatus({ userMetrics: overDailyMetrics });
    expect(overDailyEff.effectiveStatus).toBe('blocked');
    expect(overDailyEff.limitingScope).toBe('user_daily');
  });

  it('allows org_admin audited self-approval by default, enforces strict 2-admin mode when disabled, keeps BU/team SoD strict, and wires Inbox daily picture + withdraw', async () => {
    const { redis, hashes } = createMockRedis();
    const built = await startBootstrapApp(redis);
    const { repo } = built.services;

    const [org] = await repo.listOrganizations();
    const [bu] = await repo.listBusinessUnits();
    const [team] = await repo.listTeams();
    const orgAdmin = (await repo.getUserByEmail('admin@acme.example'))!;
    const buAdmin = await repo.createUser({
      email: 'bu-admin@acme.example',
      displayName: 'BU Admin',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'bu_admin',
      status: 'active',
    });
    const teamMgr = await repo.createUser({
      email: 'team-mgr@acme.example',
      displayName: 'Team Manager',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'team_manager',
      status: 'active',
    });
    await repo.upsertBudgetPolicy('user', buAdmin.userId, { monthlyUsdLimit: 0, monthlyUncapped: true, dailyUsdLimit: 25 });
    await repo.upsertBudgetPolicy('user', teamMgr.userId, { monthlyUsdLimit: 0, monthlyUncapped: true, dailyUsdLimit: 25 });

    const adminCookie = await cookieFor(built, orgAdmin);
    const buCookie = await cookieFor(built, buAdmin);
    const tmCookie = await cookieFor(built, teamMgr);

    // 1. org_admin requests a 7-day personal boost -> targetPeriod defaults to 'daily'
    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: adminCookie },
      payload: {
        scopeType: 'user',
        scopeId: orgAdmin.userId,
        requestedUsd: 25,
        durationDays: 7,
        justification: 'Incident debugging multi-day sprint',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const createdReq = createRes.json() as TopUpRequest;
    expect(createdReq.targetPeriod).toBe('daily');

    // 2. Inbox shows canWithdraw=true, selfAdminOverride=true, /budgets/users openPath, and Daily Allowance BudgetPicture ($25/d -> $50/d)
    const inboxRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?kind=request',
      headers: { cookie: adminCookie },
    });
    expect(inboxRes.statusCode).toBe(200);
    const inboxBody = inboxRes.json() as InboxResponse;
    const item = inboxBody.items.find((i) => i.id === `request:${createdReq.requestId}`)!;
    expect(item).toBeDefined();
    expect(item.actions).toEqual(['approve', 'decline', 'open']);
    expect(item.canWithdraw).toBe(true);
    expect(item.selfAdminOverride).toBe(true);
    expect(item.targetPeriod).toBe('daily');
    expect(item.requesterRole).toBe('org_admin');
    expect(item.openPath).toBe(`/budgets/users?q=${encodeURIComponent(orgAdmin.email)}`);
    expect(item.openLabel).toBe('Open in User caps');

    const detailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/inbox/${encodeURIComponent(item.id)}`,
      headers: { cookie: adminCookie },
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json() as InboxItemDetail;
    expect(detail.canWithdraw).toBe(true);
    expect(detail.selfAdminOverride).toBe(true);
    expect(detail.targetPeriod).toBe('daily');
    expect(detail.requesterRole).toBe('org_admin');
    expect(detail.facts.some((f) => f.label === 'Today')).toBe(true);
    expect(detail.effects.some((e) => e.label.startsWith('Daily allowance if approved') && e.before === '$25/day' && e.after === '$50/day')).toBe(true);
    expect(detail.picture).toMatchObject({
      type: 'budget',
      period: 'daily',
      periodLabel: 'Today',
      capUsd: 25,
      capAfterUsd: 50,
    });

    // 3. org_admin self-approves -> succeeds, syncs 7-day boost to Redis user_daily, logs topup.self_approve_admin
    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${createdReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', decisionNote: 'Self-approved for incident response' },
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);
    const dailyHash = hashes.get(`agy:policy:user_daily:${orgAdmin.userId}`)!;
    expect(Number(dailyHash.topup_micro_usd)).toBe(25_000_000);
    expect(Number(dailyHash.topup_expires_epoch)).toBeGreaterThan(Math.floor(Date.now() / 1000) + 6 * 86_400);

    const { events: auditEvents } = await repo.listAdminAuditEvents({ limit: 20, offset: 0 });
    const selfAudit = auditEvents.find((e) => e.action === 'topup.self_approve_admin');
    expect(selfAudit).toBeDefined();
    expect(JSON.parse(selfAudit!.afterJson!)).toMatchObject({
      requestId: createdReq.requestId,
      selfAdminOverride: true,
      targetPeriod: 'daily',
    });

    // 4. Turn ON strict two-admin sign-off (allowOrgAdminSelfApproval: false) -> org_admin self-approval now returns 403 SELF_APPROVAL_FORBIDDEN
    const disableSelfRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { allowOrgAdminSelfApproval: false },
    });
    expect(disableSelfRes.statusCode).toBe(200);
    expect(disableSelfRes.json().allowOrgAdminSelfApproval).toBe(false);

    const req2 = (
      await built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: adminCookie },
        payload: {
          scopeType: 'user',
          scopeId: orgAdmin.userId,
          requestedUsd: 15,
          durationDays: 3,
          justification: 'Second self-request under strict 2-admin mode',
        },
      })
    ).json() as TopUpRequest;

    const strictInbox = (
      await built.app.inject({
        method: 'GET',
        url: '/api/v1/inbox?kind=request',
        headers: { cookie: adminCookie },
      })
    ).json() as InboxResponse;
    const strictItem = strictInbox.items.find((i) => i.id === `request:${req2.requestId}`)!;
    expect(strictItem.actions).toEqual(['open']);
    expect(strictItem.canWithdraw).toBe(true);
    expect(strictItem.selfAdminOverride).toBe(false);

    const blockedSelf = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${req2.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved' },
    });
    expect(blockedSelf.statusCode).toBe(403);
    expect(blockedSelf.json().code).toBe('SELF_APPROVAL_FORBIDDEN');

    // 5. Re-enable allowOrgAdminSelfApproval -> bu_admin & team_manager STILL strictly prohibited (403 SELF_APPROVAL_FORBIDDEN)
    await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { allowOrgAdminSelfApproval: true },
    });

    const buReq = (
      await built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: buCookie },
        payload: {
          scopeType: 'bu',
          scopeId: bu.buId,
          requestedUsd: 500,
          durationDays: 7,
          justification: 'BU monthly pool boost',
        },
      })
    ).json() as TopUpRequest;
    expect(buReq.targetPeriod).toBe('monthly');

    const buSelfDecide = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${buReq.requestId}/decide`,
      headers: { cookie: buCookie },
      payload: { decision: 'approved' },
    });
    expect(buSelfDecide.statusCode).toBe(403);
    expect(buSelfDecide.json().code).toBe('SELF_APPROVAL_FORBIDDEN');

    const tmReq = (
      await built.app.inject({
        method: 'POST',
        url: '/api/v1/topups',
        headers: { cookie: tmCookie },
        payload: {
          scopeType: 'team',
          scopeId: team.teamId,
          requestedUsd: 200,
          durationDays: 7,
          justification: 'Team monthly pool boost',
        },
      })
    ).json() as TopUpRequest;
    expect(tmReq.targetPeriod).toBe('monthly');

    const tmSelfDecide = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${tmReq.requestId}/decide`,
      headers: { cookie: tmCookie },
      payload: { decision: 'approved' },
    });
    expect(tmSelfDecide.statusCode).toBe(403);
    expect(tmSelfDecide.json().code).toBe('SELF_APPROVAL_FORBIDDEN');
  });

  it('propagates exact block reasons on /api/v1/broker/me/usage and /api/v1/portal/me and persists targetPeriod on /broker/me/topups', async () => {
    const built = await startBootstrapApp();
    const { repo } = built.services;
    const [org] = await repo.listOrganizations();
    const [bu] = await repo.listBusinessUnits();
    const [team] = await repo.listTeams();

    const dev = await repo.createUser({
      email: 'dev-blocks@acme.example',
      displayName: 'Dev Blocks',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
    });
    await repo.upsertBudgetPolicy('user', dev.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 25,
    });

    const nowMs = Date.now();
    const baseEvent = {
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      userId: dev.userId,
      userEmail: dev.email,
      clientSurface: 'vscode-ext',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google' as const,
      wasDowngraded: false,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      costMicroUsd: 0,
      estimatedUsd: 0,
      cacheSavingsUsd: 0,
      latencyMs: 12,
    };

    await repo.insertFinOpsEvent({
      ...baseEvent,
      eventId: 'evt-conc',
      requestId: 'req-conc',
      traceId: 'tr-conc',
      eventTs: new Date(nowMs - 10_000).toISOString(),
      budgetAction: 'BLOCK',
      triggeredScope: 'user_monthly',
      httpStatus: 429,
      errorCode: 'RATE_LIMIT_CONCURRENCY',
    });
    await repo.insertFinOpsEvent({
      ...baseEvent,
      eventId: 'evt-armor',
      requestId: 'req-armor',
      traceId: 'tr-armor',
      eventTs: new Date(nowMs - 20_000).toISOString(),
      budgetAction: 'BLOCK',
      triggeredScope: null,
      httpStatus: 400,
      errorCode: 'MODEL_ARMOR_PROMPT_INJECTION',
    });
    await repo.insertFinOpsEvent({
      ...baseEvent,
      eventId: 'evt-daily',
      requestId: 'req-daily',
      traceId: 'tr-daily',
      eventTs: new Date(nowMs - 30_000).toISOString(),
      budgetAction: 'BLOCK',
      triggeredScope: 'user_daily',
      httpStatus: 429,
      errorCode: 'BUDGET_EXCEEDED',
    });
    await repo.insertFinOpsEvent({
      ...baseEvent,
      eventId: 'evt-ok',
      requestId: 'req-ok',
      traceId: 'tr-ok',
      eventTs: new Date(nowMs - 40_000).toISOString(),
      budgetAction: 'ALLOW',
      triggeredScope: null,
      httpStatus: 200,
      inputTokens: 500,
      outputTokens: 200,
      costMicroUsd: 4000,
      estimatedUsd: 0.004,
    });

    // A later block in a test run says nothing about the person whose identity it used.
    await repo.insertFinOpsEvent({
      ...baseEvent,
      eventId: 'evt-eval',
      requestId: 'req-eval',
      traceId: 'tr-eval',
      eventTs: new Date(nowMs - 1_000).toISOString(),
      clientSurface: 'ops-eval-runner',
      budgetAction: 'BLOCK',
      triggeredScope: 'model_armor_response' as unknown as EnforcementScope,
      httpStatus: 400,
      errorCode: 'MODEL_ARMOR_RESPONSE_BLOCKED',
    });
    const capAdmin = (await repo.getUserByEmail('admin@acme.example'))!;
    const capRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status',
      headers: { cookie: await cookieFor(built, capAdmin) },
    });
    expect(capRes.statusCode, capRes.body).toBe(200);
    const capUser = (capRes.json() as LiveCapStatusResponse).users.find((u) => u.userId === dev.userId);
    expect(capUser?.lastBlockErrorCode).toBe('RATE_LIMIT_CONCURRENCY');

    // Check /api/v1/portal/me
    const devCookie = await cookieFor(built, dev);
    const portalRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(portalRes.statusCode).toBe(200);
    const portal = portalRes.json() as PortalMeResponse;
    const byIdPortal = new Map((portal.recentRequests ?? []).map((r) => [r.requestId, r]));
    expect(byIdPortal.get('req-conc')).toMatchObject({
      errorCode: 'RATE_LIMIT_CONCURRENCY',
      triggeredScope: 'user_monthly',
      httpStatus: 429,
      blockCategory: 'rate_limit',
      blockReasonLabel: 'Too many parallel calls (retry in 5s)',
    });
    expect(byIdPortal.get('req-armor')).toMatchObject({
      errorCode: 'MODEL_ARMOR_PROMPT_INJECTION',
      httpStatus: 400,
      blockCategory: 'guardrail',
      blockReasonLabel: 'Blocked by Model Armor',
    });
    expect(byIdPortal.get('req-daily')).toMatchObject({
      errorCode: 'BUDGET_EXCEEDED',
      triggeredScope: 'user_daily',
      httpStatus: 429,
      blockCategory: 'budget',
      blockReasonLabel: 'Daily allowance reached',
    });
    expect(byIdPortal.get('req-ok')).toMatchObject({
      httpStatus: 200,
      errorCode: null,
      blockCategory: null,
      blockReasonLabel: null,
    });

    // Check /api/v1/broker/me/usage
    const usageHeaders = await createBrokerAuthHeaders(built, dev, 'GET', '/api/v1/broker/me/usage');
    const brokerRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage?details=1',
      headers: {
        authorization: usageHeaders.authorization,
        dpop: usageHeaders.dpop,
      },
    });
    expect(brokerRes.statusCode, brokerRes.body).toBe(200);
    const brokerUsage = brokerRes.json() as BrokerPersonalUsageResponse;
    const byIdBroker = new Map(brokerUsage.recentRequests.map((r) => [r.requestId, r]));
    expect(byIdBroker.get('req-conc')?.blockCategory).toBe('rate_limit');
    expect(byIdBroker.get('req-conc')?.blockReasonLabel).toBe('Too many parallel calls (retry in 5s)');
    expect(byIdBroker.get('req-daily')?.blockCategory).toBe('budget');
    expect(byIdBroker.get('req-daily')?.blockReasonLabel).toBe('Daily allowance reached');

    // Check POST /api/v1/broker/me/topups persists targetPeriod='daily'
    const topupHeaders = await createBrokerAuthHeaders(built, dev, 'POST', '/api/v1/broker/me/topups');
    const brokerTopupRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: {
        authorization: topupHeaders.authorization,
        dpop: topupHeaders.dpop,
      },
      payload: {
        requestedUsd: 20,
        durationDays: 3,
        justification: 'Extra daily allowance from IDE extension',
      },
    });
    expect(brokerTopupRes.statusCode, brokerTopupRes.body).toBe(201);
    expect(brokerTopupRes.json().targetPeriod).toBe('daily');
  });

  it('serves live Redis daily blocks on GET /api/v1/budgets/cap-status and GET /api/v1/users?budgetStatus=blocked with strict RBAC clamping', async () => {
    const { redis, kv } = createMockRedis();
    const built = await startBootstrapApp(redis);
    const { repo } = built.services;

    const [org] = await repo.listOrganizations();
    const bus = await repo.listBusinessUnits();
    const buEng = bus[0];
    const buPilot = bus[1];
    const teams = await repo.listTeams();
    const teamEngA = teams.find((t) => t.buId === buEng.buId)!;
    const teamPilot = teams.find((t) => t.buId === buPilot.buId)!;

    const orgAdmin = (await repo.getUserByEmail('admin@acme.example'))!;
    const buAdminEng = await repo.createUser({
      email: 'bu-eng@acme.example',
      displayName: 'BU Eng Admin',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'bu_admin',
      status: 'active',
    });
    const teamMgrEng = await repo.createUser({
      email: 'tm-eng@acme.example',
      displayName: 'TM Eng',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'team_manager',
      status: 'active',
    });
    const finopsViewer = await repo.createUser({
      email: 'finops@acme.example',
      displayName: 'FinOps Viewer',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'finops_viewer',
      status: 'active',
    });
    const auditor = await repo.createUser({
      email: 'auditor@acme.example',
      displayName: 'Auditor',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'security_auditor',
      status: 'active',
    });
    const devBlocked = await repo.createUser({
      email: 'blocked-live@acme.example',
      displayName: 'Blocked Live Dev',
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      role: 'developer',
      status: 'active',
    });
    const devPilotNear = await repo.createUser({
      email: 'pilot-near@acme.example',
      displayName: 'Pilot Near Cap Dev',
      orgId: org.orgId,
      buId: buPilot.buId,
      teamId: teamPilot.teamId,
      role: 'developer',
      status: 'active',
    });

    await repo.upsertBudgetPolicy('user', devBlocked.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 25,
    });
    await repo.upsertBudgetPolicy('user', devPilotNear.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 25,
    });

    // Inject live Redis daily spend ONLY (zero SQL/BQ rows for spend!)
    const { dayKey } = getPeriodKeys(new Date(), 'UTC', 1);
    kv.set(`agy:spend:user_daily:${devBlocked.userId}:${dayKey}`, String(25_500_000)); // $25.50 / $25 => blocked!
    kv.set(`agy:inflight:user_daily:${devBlocked.userId}:${dayKey}`, String(250_000)); // $0.25 inflight
    kv.set(`agy:spend:user_daily:${devPilotNear.userId}:${dayKey}`, String(20_000_000)); // $20 / $25 => 80% alert

    // Insert a recent blocked FinOps event + pending request for devBlocked
    await repo.insertFinOpsEvent({
      eventId: 'evt-live-cap-blk',
      requestId: 'req-live-cap-blk',
      traceId: 'tr-live-cap-blk',
      eventTs: new Date(Date.now() - 60_000).toISOString(),
      orgId: org.orgId,
      buId: buEng.buId,
      teamId: teamEngA.teamId,
      userId: devBlocked.userId,
      userEmail: devBlocked.email,
      clientSurface: 'antigravity-ide',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google',
      budgetAction: 'BLOCK',
      triggeredScope: 'user_daily',
      wasDowngraded: false,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      costMicroUsd: 0,
      estimatedUsd: 0,
      cacheSavingsUsd: 0,
      latencyMs: 9,
      httpStatus: 429,
      errorCode: 'BUDGET_EXCEEDED',
    });
    const pendingReq = await repo.createTopUpRequest({
      requesterUserId: devBlocked.userId,
      scopeType: 'user',
      scopeId: devBlocked.userId,
      requestedUsd: 25,
      durationDays: 3,
      targetPeriod: 'daily',
      justification: 'Hit daily allowance during migration',
    });

    // Verify static RBAC registration
    expect(getRequiredRolesForRoute('GET', '/api/v1/budgets/cap-status')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
      'finops_viewer',
    ]);

    const adminCookie = await cookieFor(built, orgAdmin);
    const buCookie = await cookieFor(built, buAdminEng);
    const tmCookie = await cookieFor(built, teamMgrEng);
    const finopsCookie = await cookieFor(built, finopsViewer);
    const auditorCookie = await cookieFor(built, auditor);
    const devCookie = await cookieFor(built, devBlocked);

    // RBAC denials
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/budgets/cap-status', headers: { cookie: devCookie } })).statusCode,
    ).toBe(403);
    expect(
      (await built.app.inject({ method: 'GET', url: '/api/v1/budgets/cap-status', headers: { cookie: auditorCookie } })).statusCode,
    ).toBe(403);

    // FinOps viewer can read org-wide cap status
    const finopsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status',
      headers: { cookie: finopsCookie },
    });
    expect(finopsRes.statusCode, finopsRes.body).toBe(200);
    const capStatus = LiveCapStatusResponseSchema.parse(finopsRes.json()) as LiveCapStatusResponse;
    expect(capStatus.counts.blockedUsers).toBe(1);
    expect(capStatus.counts.nearCapUsers).toBe(1);
    expect(capStatus.counts.pendingRequests).toBe(1);
    expect(capStatus.users[0]).toMatchObject({
      userId: devBlocked.userId,
      effectiveStatus: 'blocked',
      limitingScope: 'user_daily',
      dailySpendUsd: 25.5,
      dailyInflightUsd: 0.25,
      dailyLimitUsd: 25,
      lastBlockCategory: 'budget',
      lastBlockReason: 'Daily allowance reached',
      pendingRequestId: pendingReq.requestId,
      pendingRequestedUsd: 25,
    });
    expect(capStatus.users[1]).toMatchObject({
      userId: devPilotNear.userId,
      effectiveStatus: 'alert',
      dailySpendUsd: 20,
    });

    // Scope clamping: BU Eng admin ONLY sees devBlocked (NOT devPilotNear from buPilot)
    const buRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status',
      headers: { cookie: buCookie },
    });
    expect(buRes.statusCode).toBe(200);
    const buCap = buRes.json() as LiveCapStatusResponse;
    expect(buCap.users.map((u) => u.userId)).toEqual([devBlocked.userId]);
    // Requesting another BU returns 403
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/budgets/cap-status?scopeType=bu&scopeId=${buPilot.buId}`,
          headers: { cookie: buCookie },
        })
      ).statusCode,
    ).toBe(403);

    // Team manager sees own team only; requesting another team returns 403
    const tmRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/cap-status',
      headers: { cookie: tmCookie },
    });
    expect(tmRes.statusCode).toBe(200);
    expect((tmRes.json() as LiveCapStatusResponse).users.map((u) => u.userId)).toEqual([devBlocked.userId]);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/budgets/cap-status?scopeType=team&scopeId=${teamPilot.teamId}`,
          headers: { cookie: tmCookie },
        })
      ).statusCode,
    ).toBe(403);

    // GET /api/v1/users?budgetStatus=blocked merges live Redis daily spend BEFORE filtering!
    const usersBlockedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users?budgetStatus=blocked',
      headers: { cookie: adminCookie },
    });
    expect(usersBlockedRes.statusCode, usersBlockedRes.body).toBe(200);
    const usersBlocked = usersBlockedRes.json() as PaginatedUsersResponse;
    expect(usersBlocked.facets.blocked).toBe(1);
    expect(usersBlocked.facets.alert).toBe(1);
    expect(usersBlocked.items.map((u) => u.userId)).toEqual([devBlocked.userId]);
    expect(usersBlocked.items[0].dailySpendUsd).toBe(25.5);
    expect(usersBlocked.items[0].limitingScope).toBe('user_daily');
  });
});
