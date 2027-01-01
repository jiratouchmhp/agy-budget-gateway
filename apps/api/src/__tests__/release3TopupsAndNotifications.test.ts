import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { Redis } from 'ioredis';
import { computeEffectiveLimitUsd, type InboxItemDetail, type User } from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';
import {
  computeAutoApproveTotalUsd,
  computeEndOfBillingMonthIso,
  evaluateTopUpCanDecide,
  resolveTopUpApproverEmails,
} from '../routes/topups.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { SEED_ORG_ID } from '../db/seed.js';

const TEST_SESSION_SECRET = 'release3-topups-notifications-test-secret-0123456789';
const TEST_PORTAL_HOST = 'https://portal.example.test';
const TEST_EMAIL_WEBHOOK_URL = 'https://mailer.example.test/send';

type RequestDetailWithCeiling = InboxItemDetail & {
  monthlyCeilingUsd?: number;
  baseMonthlyCeilingUsd?: number;
  activeMonthlyTopupUsd?: number;
  monthlySpentUsd?: number;
  monthlyRemainingAfterApprovalUsd?: number;
  blockedByMonthlyCeiling?: boolean;
};

interface CapturedEmail {
  to: string[];
  subject: string;
  text: string;
  metadata?: Record<string, unknown>;
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();

  const redis = {
    status: 'ready',
    on: () => redis,
    connect: async () => undefined,
    quit: async () => 'OK',
    disconnect: () => undefined,
    ping: async () => 'PONG',
    get: async (k: string) => kv.get(k) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    set: async (k: string, v: string, ...args: unknown[]) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(k)) return null;
      kv.set(k, v);
      return 'OK';
    },
    del: async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) {
        if (kv.delete(k)) n += 1;
        hashes.delete(k);
      }
      return n;
    },
    incr: async (k: string) => {
      const next = (Number.parseInt(kv.get(k) ?? '0', 10) || 0) + 1;
      kv.set(k, String(next));
      return next;
    },
    expire: async () => 1,
    hset: async (k: string, fields: Record<string, string>) => {
      hashes.set(k, { ...(hashes.get(k) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (k: string) => ({ ...(hashes.get(k) ?? {}) }),
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (k: string, fields: Record<string, string>) => {
          ops.push(() => hashes.set(k, { ...(hashes.get(k) ?? {}), ...fields }));
          return pipe;
        },
        set: (k: string, v: string) => {
          ops.push(() => kv.set(k, v));
          return pipe;
        },
        del: (k: string) => {
          ops.push(() => {
            kv.delete(k);
            hashes.delete(k);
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

async function cookieFor(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret, {
    authMethod: 'password',
  });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDevice(built: BuiltApp, user: User, deviceName: string) {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const pubJwk = await exportJWK(publicKey);
  const jwkThumbprint = crypto
    .createHash('sha256')
    .update(JSON.stringify({ crv: pubJwk.crv, kty: pubJwk.kty, x: pubJwk.x, y: pubJwk.y }))
    .digest('base64url');
  const device = await built.services.repo.createEnrolledDevice({
    userId: user.userId,
    deviceName,
    os: 'linux',
    arch: 'x64',
    clientVersion: '1.2.0',
    publicJwkJson: JSON.stringify(pubJwk),
    jwkThumbprint,
    refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(
      `rt_${crypto.randomBytes(12).toString('hex')}`,
    ),
    refreshFamilyId: crypto.randomUUID(),
    refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });
  const accessToken = await built.services.brokerCrypto.signBrokerAccessToken({
    user,
    deviceId: device.deviceId,
    jwkThumbprint,
    ttlSeconds: 900,
    cohortExpiresAt: null,
  });
  return { accessToken, privateKey, pubJwk };
}

async function createDpop(params: {
  privateKey: Parameters<SignJWT['sign']>[0];
  pubJwk: JWK;
  method: string;
  url: string;
  accessToken: string;
}): Promise<string> {
  const ath = crypto.createHash('sha256').update(params.accessToken, 'utf8').digest('base64url');
  return new SignJWT({
    htm: params.method.toUpperCase(),
    htu: params.url,
    jti: crypto.randomUUID(),
    ath,
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: params.pubJwk })
    .setIssuedAt()
    .sign(params.privateKey);
}

const openApps: BuiltApp[] = [];
const savedEmailWebhookUrl = process.env.ALERT_EMAIL_WEBHOOK_URL;
const savedEmailFrom = process.env.ALERT_EMAIL_FROM;
const savedSmtpHost = process.env.SMTP_HOST;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedEmailWebhookUrl === undefined) delete process.env.ALERT_EMAIL_WEBHOOK_URL;
  else process.env.ALERT_EMAIL_WEBHOOK_URL = savedEmailWebhookUrl;
  if (savedEmailFrom === undefined) delete process.env.ALERT_EMAIL_FROM;
  else process.env.ALERT_EMAIL_FROM = savedEmailFrom;
  if (savedSmtpHost === undefined) delete process.env.SMTP_HOST;
  else process.env.SMTP_HOST = savedSmtpHost;
  while (openApps.length > 0) {
    const built = openApps.pop()!;
    await built.app.close();
  }
});

async function startApp() {
  const mock = createMockRedis();
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      sqlitePath: ':memory:',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      seedMode: 'none',
      authMode: 'local_pilot',
      sessionSecret: TEST_SESSION_SECRET,
      controlPlaneHost: TEST_PORTAL_HOST,
    },
    { redisClient: mock.redis },
  );
  openApps.push(built);
  return { built, ...mock };
}

async function seedOrgFixture(built: BuiltApp) {
  const { repo } = built.services;
  const org = await repo.createOrganization({ orgId: SEED_ORG_ID, name: 'Acme Corp' });
  await repo.upsertBudgetPolicy('org', org.orgId, { monthlyUsdLimit: 50_000, dailyUsdLimit: null });

  const buA = await repo.createBusinessUnit({
    buId: 'bu-payments',
    orgId: org.orgId,
    name: 'Payments Division',
  });
  await repo.upsertBudgetPolicy('bu', buA.buId, { monthlyUsdLimit: 10_000, dailyUsdLimit: null });

  const buB = await repo.createBusinessUnit({
    buId: 'bu-risk',
    orgId: org.orgId,
    name: 'Risk & Analytics',
  });
  await repo.upsertBudgetPolicy('bu', buB.buId, { monthlyUsdLimit: 10_000, dailyUsdLimit: null });

  const teamA = await repo.createTeam({
    teamId: 'team-ledger',
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Core Ledger',
    managerEmail: 'stale-fallback@acme.example',
  });
  await repo.upsertBudgetPolicy('team', teamA.teamId, { monthlyUsdLimit: 5_000, dailyUsdLimit: null });

  const teamB = await repo.createTeam({
    teamId: 'team-fraud',
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Fraud Detection',
    managerEmail: 'fraud-fallback@acme.example',
  });
  await repo.upsertBudgetPolicy('team', teamB.teamId, { monthlyUsdLimit: 5_000, dailyUsdLimit: null });

  const teamNoMgr = await repo.createTeam({
    teamId: 'team-nomgr',
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Checkout Ops',
    managerEmail: 'checkout-lead@acme.example',
  });
  await repo.upsertBudgetPolicy('team', teamNoMgr.teamId, { monthlyUsdLimit: 5_000, dailyUsdLimit: null });

  const teamStarter = await repo.createTeam({
    teamId: 'team-starter',
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Starter Squad',
    managerEmail: 'admin@example.com',
  });
  await repo.upsertBudgetPolicy('team', teamStarter.teamId, { monthlyUsdLimit: 5_000, dailyUsdLimit: null });

  const mkUser = async (
    email: string,
    displayName: string,
    role: User['role'],
    buId: string,
    teamId: string,
    status: User['status'] = 'active',
  ) =>
    repo.createUser({
      orgId: org.orgId,
      buId,
      teamId,
      email,
      displayName,
      role,
      status,
      idpProvider: 'standalone_local',
      idpSubject: `sub-${email}`,
    });

  const orgAdmin = await mkUser('org-admin@acme.example', 'Priya Nair', 'org_admin', buA.buId, teamA.teamId);
  const buAdminA = await mkUser('bu-a@acme.example', 'Elena Rostova', 'bu_admin', buA.buId, teamA.teamId);
  const buAdminB = await mkUser('bu-b@acme.example', 'Marcus Vance', 'bu_admin', buB.buId, teamB.teamId);
  const mgrA = await mkUser('mgr-a@acme.example', 'David Chen', 'team_manager', buA.buId, teamA.teamId);
  const inactiveMgrA = await mkUser(
    'old-mgr-a@acme.example',
    'Former Lead',
    'team_manager',
    buA.buId,
    teamA.teamId,
    'suspended',
  );
  const mgrB = await mkUser('mgr-b@acme.example', 'Sophia Patel', 'team_manager', buB.buId, teamB.teamId);
  const devA = await mkUser('dev-a@acme.example', 'Maya Lin', 'developer', buA.buId, teamA.teamId);
  const devNoMgr = await mkUser('dev-nomgr@acme.example', 'Jordan Kim', 'developer', buA.buId, teamNoMgr.teamId);
  const devStarter = await mkUser('dev-starter@acme.example', 'Sam Lee', 'developer', buA.buId, teamStarter.teamId);
  const viewer = await mkUser('viewer@acme.example', 'FinOps Viewer', 'finops_viewer', buA.buId, teamA.teamId);

  for (const u of [orgAdmin, buAdminA, buAdminB, mgrA, inactiveMgrA, mgrB, devA, devNoMgr, devStarter, viewer]) {
    await repo.upsertBudgetPolicy('user', u.userId, {
      monthlyUsdLimit: 1_000,
      monthlyUncapped: false,
      dailyUsdLimit: 25,
    });
  }

  return {
    org,
    buA,
    buB,
    teamA,
    teamB,
    teamNoMgr,
    teamStarter,
    orgAdmin,
    buAdminA,
    buAdminB,
    mgrA,
    inactiveMgrA,
    mgrB,
    devA,
    devNoMgr,
    devStarter,
    viewer,
  };
}

function captureEmails() {
  delete process.env.SMTP_HOST;
  process.env.ALERT_EMAIL_WEBHOOK_URL = TEST_EMAIL_WEBHOOK_URL;
  process.env.ALERT_EMAIL_FROM = 'alerts@acme.example';
  const sent: CapturedEmail[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) === TEST_EMAIL_WEBHOOK_URL) {
      const body = JSON.parse(String(init?.body ?? '{}')) as CapturedEmail;
      sent.push(body);
    }
    return new Response('ok', { status: 200 });
  });
  return sent;
}

describe('Release 3 #57 (pg1): Top-up notification routing, team name, and requester decision mail', () => {
  it('emails central list plus everyone eligible via evaluateTopUpCanDecide, prefers manager role over fallback, routes own-envelope requests up, and notifies requester on decision', async () => {
    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    const emails = captureEmails();

    await built.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['central-finops@acme.example'],
      topupBuAdminThresholdUsd: 100,
      topupOrgAdminThresholdUsd: 500,
    });

    // 1. Personal request ($25) in teamA -> central + mgrA + buAdminA + orgAdmin (NOT stale-fallback, inactiveMgrA, mgrB, buAdminB, viewer, devA)
    const devCookie = await cookieFor(built, f.devA);
    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'user',
        scopeId: f.devA.userId,
        requestedUsd: 25,
        durationDays: 3,
        justification: 'Sprint finish burst',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const createdId = createRes.json().requestId as string;

    // Sent individually per recipient, nearest approver first (central + team manager only on creation)
    await vi.waitFor(() => expect(emails.length).toBe(2));
    const step1Emails = emails.slice(0, 2);
    expect(step1Emails.every((e) => e.to.length === 1)).toBe(true);
    const step1Recipients = step1Emails.flatMap((e) => e.to);
    expect(step1Recipients).toContain('central-finops@acme.example');
    expect(step1Recipients).toContain(f.mgrA.email);
    expect(step1Recipients).not.toContain(f.buAdminA.email);
    expect(step1Recipients).not.toContain(f.orgAdmin.email);
    expect(step1Recipients).not.toContain('stale-fallback@acme.example');
    expect(step1Recipients).not.toContain(f.inactiveMgrA.email);
    expect(step1Recipients).not.toContain(f.mgrB.email);
    expect(step1Recipients).not.toContain(f.buAdminB.email);
    expect(step1Recipients).not.toContain(f.viewer.email);
    expect(step1Recipients).not.toContain(f.devA.email);
    expect(step1Emails[0].text).toContain('Core Ledger');
    expect(step1Emails[0].text).toContain('Payments Division');
    expect(step1Emails[0].text).toContain('per day');

    // 2. Fallback to team.managerEmail when NO active team_manager user exists, skipping starter admin@example.com
    const ops = await built.services.repo.getOpsSettings();
    const noMgrRecipients = await resolveTopUpApproverEmails(
      built.services,
      {
        status: 'pending',
        requesterUserId: f.devNoMgr.userId,
        scopeType: 'user',
        scopeId: f.devNoMgr.userId,
        requestedUsd: 25,
      },
      ops,
    );
    expect(noMgrRecipients).toContain('checkout-lead@acme.example');
    expect(noMgrRecipients).toContain(f.buAdminA.email);
    expect(noMgrRecipients).toContain(f.orgAdmin.email);

    const starterRecipients = await resolveTopUpApproverEmails(
      built.services,
      {
        status: 'pending',
        requesterUserId: f.devStarter.userId,
        scopeType: 'user',
        scopeId: f.devStarter.userId,
        requestedUsd: 25,
      },
      ops,
    );
    expect(starterRecipients).not.toContain('admin@example.com');
    expect(starterRecipients).toContain(f.buAdminA.email);
    expect(starterRecipients).toContain(f.orgAdmin.email);

    // 3. Team request: own team_manager cannot approve (own_envelope) -> routes to buAdminA + orgAdmin only
    const teamReqRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamA.teamId,
        requestedUsd: 200,
        justification: 'Team release buffer',
      },
    });
    expect(teamReqRes.statusCode, teamReqRes.body).toBe(201);
    await vi.waitFor(() => expect(emails.length).toBe(4));
    const step3Emails = emails.slice(2, 4);
    expect(step3Emails.every((e) => e.to.length === 1)).toBe(true);
    const step3Recipients = step3Emails.flatMap((e) => e.to);
    expect(step3Recipients).toContain('central-finops@acme.example');
    expect(step3Recipients).toContain(f.buAdminA.email);
    expect(step3Recipients).not.toContain(f.orgAdmin.email);
    expect(step3Recipients).not.toContain(f.mgrA.email);
    expect(step3Recipients).not.toContain('stale-fallback@acme.example');
    expect(step3Emails[0].text).toContain('Core Ledger');
    expect(step3Emails[0].text).toContain('Payments Division');

    // 4. BU request: own bu_admin cannot approve (own_envelope) -> routes to orgAdmin only
    const buReqRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'bu',
        scopeId: f.buA.buId,
        requestedUsd: 200,
        justification: 'Division surge',
      },
    });
    expect(buReqRes.statusCode, buReqRes.body).toBe(201);
    await vi.waitFor(() => expect(emails.length).toBe(6));
    const step4Emails = emails.slice(4, 6);
    expect(step4Emails.every((e) => e.to.length === 1)).toBe(true);
    const step4Recipients = step4Emails.flatMap((e) => e.to);
    expect(step4Recipients).toContain('central-finops@acme.example');
    expect(step4Recipients).toContain(f.orgAdmin.email);
    expect(step4Recipients).not.toContain(f.buAdminA.email);
    expect(step4Recipients).not.toContain(f.mgrA.email);
    expect(step4Emails[0].text).toContain('Payments Division');

    // 5. Threshold escalation: $600 personal request exceeds both BU ($100) and Org ($500) ceilings
    const highRecipients = await resolveTopUpApproverEmails(
      built.services,
      {
        status: 'pending',
        requesterUserId: f.devA.userId,
        scopeType: 'user',
        scopeId: f.devA.userId,
        requestedUsd: 600,
      },
      ops,
    );
    expect(highRecipients).toEqual([f.orgAdmin.email]);

    // 6. Approve notifies central list and requester in separate emails (isolated To:)
    const mgrCookie = await cookieFor(built, f.mgrA);
    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${createdId}/decide`,
      headers: { cookie: mgrCookie },
      payload: { decision: 'approved', decisionNote: 'Approved for release week' },
    });
    expect(approveRes.statusCode, approveRes.body).toBe(200);
    await vi.waitFor(() => expect(emails.length).toBe(8));
    const approveEmails = emails.slice(6, 8);
    const approveCentral = approveEmails.find((e) => e.to.includes('central-finops@acme.example'));
    const approveDev = approveEmails.find((e) => e.to.includes(f.devA.email));
    expect(approveCentral?.to).toEqual(['central-finops@acme.example']);
    expect(approveDev?.to).toEqual([f.devA.email]);
    expect(approveDev?.text).toContain('$50.00/day');
    expect(approveDev?.text).toContain('expires');
    expect(approveDev?.text).toContain('Approved for release week');

    // 7. Reject notifies central list and requester in separate emails with reason
    const rejectRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${teamReqRes.json().requestId}/decide`,
      headers: { cookie: await cookieFor(built, f.buAdminA) },
      payload: { decision: 'rejected', decisionNote: 'Wait until next billing cycle' },
    });
    expect(rejectRes.statusCode, rejectRes.body).toBe(200);
    await vi.waitFor(() => expect(emails.length).toBe(10));
    const rejectEmails = emails.slice(8, 10);
    expect(rejectEmails.find((e) => e.to.includes('central-finops@acme.example'))?.to).toEqual([
      'central-finops@acme.example',
    ]);
    const rejectDev = rejectEmails.find((e) => e.to.includes(f.devA.email));
    expect(rejectDev?.to).toEqual([f.devA.email]);
    expect(rejectDev?.text).toContain('Wait until next billing cycle');
  });
});

describe('Release 3 #60 (bu2): Auto-approve compares whole amount for uncapped daily top-ups', () => {
  it('computes total exposure accurately and enforces parity between /api/v1/topups and /api/v1/broker/me/topups', async () => {
    expect(computeAutoApproveTotalUsd(50, 14, { monthlyUncapped: true }, 'daily')).toBe(700);
    expect(computeAutoApproveTotalUsd(10, 5, { monthlyUncapped: true }, 'daily')).toBe(50);
    expect(computeAutoApproveTotalUsd(50, 14, { monthlyUncapped: false }, 'daily')).toBe(50);
    expect(computeAutoApproveTotalUsd(50, 14, { monthlyUncapped: true }, 'monthly')).toBe(50);

    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    const emails = captureEmails();

    await built.services.repo.upsertOpsSettings({
      topupAutoApproveMaxUsd: 50,
      alertEmailRecipients: ['central@acme.example'],
    });
    // devA & devNoMgr have NO monthly cap (starter default); devStarter has a $200 monthly cap
    await built.services.repo.upsertBudgetPolicy('user', f.devA.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 25,
    });
    await built.services.repo.upsertBudgetPolicy('user', f.devNoMgr.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 25,
    });
    await built.services.repo.upsertBudgetPolicy('user', f.devStarter.userId, {
      monthlyUsdLimit: 200,
      monthlyUncapped: false,
      dailyUsdLimit: 25,
    });

    // Uncapped devA: $50/day x 14d = $700 > $50 -> stays pending
    const devACookie = await cookieFor(built, f.devA);
    const bigRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devACookie },
      payload: {
        scopeType: 'user',
        scopeId: f.devA.userId,
        requestedUsd: 50,
        durationDays: 14,
        justification: 'Two week burst should need human approval',
      },
    });
    expect(bigRes.statusCode, bigRes.body).toBe(201);
    expect(bigRes.json().status).toBe('pending');
    expect(bigRes.json().autoApproved).toBeUndefined();

    // Uncapped devA: $10/day x 5d = $50 <= $50 -> auto-approved, notifies requester with total
    const smallRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devACookie },
      payload: {
        scopeType: 'user',
        scopeId: f.devA.userId,
        requestedUsd: 10,
        durationDays: 5,
        justification: 'Small five day burst',
      },
    });
    expect(smallRes.statusCode, smallRes.body).toBe(201);
    expect(smallRes.json().status).toBe('approved');
    expect(smallRes.json().autoApproved).toBe(true);
    expect(smallRes.json().decisionNote).toContain('$10.00/day x 5 days = $50.00 total');

    await vi.waitFor(() =>
      expect(emails.filter((e) => e.subject.includes('Auto-Approved')).length).toBe(2),
    );
    const autoEmails = emails.filter((e) => e.subject.includes('Auto-Approved'));
    expect(autoEmails.find((e) => e.to.includes('central@acme.example'))?.to).toEqual([
      'central@acme.example',
    ]);
    const autoDev = autoEmails.find((e) => e.to.includes(f.devA.email));
    expect(autoDev?.to).toEqual([f.devA.email]);
    expect(autoDev?.text).toContain('$50.00 total');
    expect(autoDev?.text).toContain('$35.00/day');

    // Capped devStarter ($200/mo): $50/day x 14d adds $50 once to monthly cap <= $50 -> auto-approved
    const cappedRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: await cookieFor(built, f.devStarter) },
      payload: {
        scopeType: 'user',
        scopeId: f.devStarter.userId,
        requestedUsd: 50,
        durationDays: 14,
        justification: 'Capped user adds 50 once',
      },
    });
    expect(cappedRes.statusCode, cappedRes.body).toBe(201);
    expect(cappedRes.json().status).toBe('approved');
    expect(cappedRes.json().autoApproved).toBe(true);

    // Broker DPoP parity for uncapped devNoMgr
    const enrolled = await enrollDevice(built, f.devNoMgr, 'dev-laptop');
    const brokerUrl = `${TEST_PORTAL_HOST}/api/v1/broker/me/topups`;
    const postBroker = async (requestedUsd: number, durationDays: number) =>
      built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/me/topups',
        headers: {
          authorization: `Bearer ${enrolled.accessToken}`,
          dpop: await createDpop({
            privateKey: enrolled.privateKey,
            pubJwk: enrolled.pubJwk,
            method: 'POST',
            url: brokerUrl,
            accessToken: enrolled.accessToken,
          }),
        },
        payload: {
          scopeType: 'user',
          requestedUsd,
          durationDays,
          justification: 'Broker auto-approve whole amount check',
        },
      });

    const brokerBig = await postBroker(50, 14);
    expect(brokerBig.statusCode, brokerBig.body).toBe(201);
    expect(brokerBig.json().status).toBe('pending');

    const brokerSmall = await postBroker(10, 5);
    expect(brokerSmall.statusCode, brokerSmall.body).toBe(201);
    expect(brokerSmall.json().status).toBe('approved');
    expect(brokerSmall.json().autoApproved).toBe(true);
    expect(brokerSmall.json().decisionNote).toContain('$50.00 total');
  });
});

describe('Release 3 #62 (bu4): Team, BU, and org top-up default to end of billing month and accept explicit expiresAt', () => {
  it('defaults omitted durationDays/expiresAt to end of active billing month and accepts explicit expiresAt across create, decide, and emergency', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));

    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    await built.services.repo.upsertOpsSettings({
      defaultResetTimezone: 'Asia/Bangkok',
      billingCycleStartDay: 15,
    });
    const expectedCycleEnd = computeEndOfBillingMonthIso(
      new Date('2026-12-20T12:00:00.000Z'),
      'Asia/Bangkok',
      15,
    );
    // 2027-01-15 00:00 Asia/Bangkok == 2027-01-14T17:00:00.000Z
    expect(expectedCycleEnd).toBe('2027-01-14T17:00:00.000Z');

    const adminCookie = await cookieFor(built, f.orgAdmin);
    const devCookie = await cookieFor(built, f.devA);

    // 1. Team request omitting durationDays & expiresAt -> end of active billing month, preserved on approve
    const teamReq = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamA.teamId,
        requestedUsd: 500,
        justification: 'Carry team through month end',
      },
    });
    expect(teamReq.statusCode, teamReq.body).toBe(201);
    expect(teamReq.json().expiresAt).toBe(expectedCycleEnd);

    const approveTeam = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${teamReq.json().requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved' },
    });
    expect(approveTeam.statusCode, approveTeam.body).toBe(200);
    expect(approveTeam.json().topup.expiresAt).toBe(expectedCycleEnd);

    // 2. Explicit expiresAt date-only string on create & ISO override on decide
    const explicitReq = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'bu',
        scopeId: f.buA.buId,
        requestedUsd: 300,
        expiresAt: '2027-01-10',
        justification: 'Explicit end date for migration',
      },
    });
    expect(explicitReq.statusCode, explicitReq.body).toBe(201);
    // End of 2027-01-10 in Asia/Bangkok == 2027-01-10T17:00:00.000Z
    expect(explicitReq.json().expiresAt).toBe('2027-01-10T17:00:00.000Z');

    const rejectWithExp = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${explicitReq.json().requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'rejected', expiresAt: '2027-01-12T00:00:00.000Z' },
    });
    expect(rejectWithExp.statusCode).toBe(400);

    const approveOverride = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${explicitReq.json().requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', expiresAt: '2027-01-12T06:00:00.000Z' },
    });
    expect(approveOverride.statusCode, approveOverride.body).toBe(200);
    expect(approveOverride.json().topup.expiresAt).toBe('2027-01-12T06:00:00.000Z');

    // 3. Past / invalid expiresAt rejected
    const pastReq = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamA.teamId,
        requestedUsd: 100,
        expiresAt: '2026-12-01T00:00:00.000Z',
        justification: 'Past date should fail',
      },
    });
    expect(pastReq.statusCode).toBe(400);

    // 4. Explicit durationDays still honored
    const durReq = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamA.teamId,
        requestedUsd: 100,
        durationDays: 5,
        justification: 'Five day explicit duration',
      },
    });
    expect(durReq.statusCode).toBe(201);
    const approveDur = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${durReq.json().requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved' },
    });
    expect(approveDur.json().topup.expiresAt).toBe('2026-12-25T12:00:00.000Z');

    // 5. Emergency top-up for org, bu, team omitting durationDays defaults to end of billing month
    const emgOrg = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: adminCookie },
      payload: {
        scopeType: 'org',
        scopeId: f.org.orgId,
        amountUsd: 1_000,
        reason: 'Org emergency through cycle end',
      },
    });
    expect(emgOrg.statusCode, emgOrg.body).toBe(201);
    expect(emgOrg.json().policy.tempTopupExpiresAt).toBe(expectedCycleEnd);

    const emgExplicit = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: adminCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamB.teamId,
        amountUsd: 400,
        expiresAt: '2027-01-05T08:00:00.000Z',
        reason: 'Explicit emergency expiry',
      },
    });
    expect(emgExplicit.statusCode, emgExplicit.body).toBe(201);
    expect(emgExplicit.json().topup.expiresAt).toBe('2027-01-05T08:00:00.000Z');
  });
});

describe('Release 3 #63 (wm1): Monthly ceiling visibility in Inbox and optional inline raise on approval', () => {
  it('surfaces monthly ceiling fields/copy, prevents false Restored text, and raises ceiling atomically with audit and Redis sync', async () => {
    const { built, kv, hashes } = await startApp();
    const f = await seedOrgFixture(built);
    const adminCookie = await cookieFor(built, f.orgAdmin);
    const now = new Date();
    const monthKey = now.toISOString().slice(0, 7);

    // Maya: $1,674 spent of $1,300 monthly ceiling, $0 of $200/day
    await built.services.repo.upsertBudgetPolicy('user', f.devA.userId, {
      monthlyUsdLimit: 1_300,
      monthlyUncapped: false,
      dailyUsdLimit: 200,
    });
    kv.set(`agy:spend:user_monthly:${f.devA.userId}:${monthKey}`, String(1_674_000_000));

    // Jordan: $1,202 spent of $1,200 monthly ceiling, $0 of $200/day
    await built.services.repo.upsertBudgetPolicy('user', f.devNoMgr.userId, {
      monthlyUsdLimit: 1_200,
      monthlyUncapped: false,
      dailyUsdLimit: 200,
    });
    kv.set(`agy:spend:user_monthly:${f.devNoMgr.userId}:${monthKey}`, String(1_202_000_000));

    // Sam: uncapped monthly
    await built.services.repo.upsertBudgetPolicy('user', f.devStarter.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      dailyUsdLimit: 25,
    });

    const mayaReq = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devA.userId,
      scopeType: 'user',
      scopeId: f.devA.userId,
      requestedUsd: 250,
      durationDays: 10,
      targetPeriod: 'daily',
      justification: 'Need unblock for release',
    });
    const jordanReq = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devNoMgr.userId,
      scopeType: 'user',
      scopeId: f.devNoMgr.userId,
      requestedUsd: 350,
      durationDays: 7,
      targetPeriod: 'daily',
      justification: 'Need extra room this week',
    });
    const samReq = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devStarter.userId,
      scopeType: 'user',
      scopeId: f.devStarter.userId,
      requestedUsd: 25,
      durationDays: 3,
      targetPeriod: 'daily',
      justification: 'Uncapped user check',
    });

    const mayaDetail = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/inbox/${encodeURIComponent(`request:${mayaReq.requestId}`)}`,
        headers: { cookie: adminCookie },
      })
    ).json() as RequestDetailWithCeiling;
    expect(mayaDetail.monthlyCeilingUsd).toBe(1300);
    expect(mayaDetail.monthlySpentUsd).toBe(1674);
    expect(mayaDetail.monthlyRemainingAfterApprovalUsd).toBe(0);
    expect(mayaDetail.blockedByMonthlyCeiling).toBe(true);
    expect(
      mayaDetail.effects.some(
        (e) =>
          e.before === 'This month: $1,674 of $1,300' &&
          e.after === 'Can spend at most $0 more this month',
      ),
    ).toBe(true);
    const mayaAccess = mayaDetail.effects.find((e) => e.label === 'Model access after approval')!;
    expect(mayaAccess.after.toLowerCase()).not.toContain('restored');
    expect(mayaAccess.after).toContain('Remains paused');

    const jordanDetail = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/inbox/${encodeURIComponent(`request:${jordanReq.requestId}`)}`,
        headers: { cookie: adminCookie },
      })
    ).json() as RequestDetailWithCeiling;
    expect(jordanDetail.monthlyCeilingUsd).toBe(1200);
    expect(jordanDetail.monthlySpentUsd).toBe(1202);
    expect(jordanDetail.monthlyRemainingAfterApprovalUsd).toBe(348);
    expect(jordanDetail.blockedByMonthlyCeiling).toBe(true);
    expect(
      jordanDetail.effects.some(
        (e) =>
          e.before === 'This month: $1,202 of $1,200' &&
          e.after === 'Can spend at most $348 more this month',
      ),
    ).toBe(true);
    const jordanAccess = jordanDetail.effects.find((e) => e.label === 'Model access after approval')!;
    expect(jordanAccess.after).toBe('Requested model restored');

    const samDetail = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/inbox/${encodeURIComponent(`request:${samReq.requestId}`)}`,
        headers: { cookie: adminCookie },
      })
    ).json() as RequestDetailWithCeiling;
    expect(samDetail.monthlyCeilingUsd).toBeUndefined();
    expect(samDetail.blockedByMonthlyCeiling).toBeUndefined();

    // Lowering ceiling fails with 400 and rolls back approval atomically
    const lowerRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${mayaReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 1_000 },
    });
    expect(lowerRes.statusCode).toBe(400);
    expect((await built.services.repo.getTopUpRequest(mayaReq.requestId))?.status).toBe('pending');
    expect((await built.services.repo.getBudgetPolicy('user', f.devA.userId))?.tempTopupUsd).toBe(0);

    // Other team manager cannot approve/raise Maya's ceiling
    const wrongMgrRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${mayaReq.requestId}/decide`,
      headers: { cookie: await cookieFor(built, f.mgrB) },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 2_000 },
    });
    expect(wrongMgrRes.statusCode).toBe(403);

    // Passing both newMonthlyCeilingUsd and monthlyCeilingIncreaseUsd is rejected (400) and stays pending
    const bothRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${mayaReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: {
        decision: 'approved',
        newMonthlyCeilingUsd: 2_000,
        monthlyCeilingIncreaseUsd: 100,
      },
    });
    expect(bothRes.statusCode).toBe(400);
    expect((await built.services.repo.getTopUpRequest(mayaReq.requestId))?.status).toBe('pending');

    // Approve Maya with newMonthlyCeilingUsd only
    const approveMaya = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${mayaReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: {
        decision: 'approved',
        newMonthlyCeilingUsd: 2_000,
      },
    });
    expect(approveMaya.statusCode, approveMaya.body).toBe(200);
    expect(approveMaya.json().policy.monthlyUsdLimit).toBe(2_000);
    expect(approveMaya.json().policy.tempTopupUsd).toBe(250);
    expect(approveMaya.json().policy.allowanceSource).toBe('custom');
    expect(approveMaya.json().monthlyCeilingChange).toEqual({
      previousMonthlyUsdLimit: 1_300,
      newMonthlyUsdLimit: 2_000,
    });
    expect(Number(hashes.get(`agy:policy:user:${f.devA.userId}`)?.limit_micro_usd)).toBe(2_000_000_000);

    const budgetAudits = await built.services.repo.listAdminAuditEvents({ action: 'budget.update' });
    expect(
      budgetAudits.events.some(
        (e) => e.targetId === f.devA.userId && e.summary.includes('2000.00'),
      ),
    ).toBe(true);

    // Approve Jordan with monthlyCeilingIncreaseUsd
    const approveJordan = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${jordanReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', monthlyCeilingIncreaseUsd: 500 },
    });
    expect(approveJordan.statusCode, approveJordan.body).toBe(200);
    expect(approveJordan.json().policy.monthlyUsdLimit).toBe(1_700);
    expect(approveJordan.json().policy.tempTopupUsd).toBe(350);

    // Uncapped user cannot raise monthly ceiling (and stays pending)
    const uncappedRaise = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${samReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 500 },
    });
    expect(uncappedRaise.statusCode).toBe(400);
    expect((await built.services.repo.getTopUpRequest(samReq.requestId))?.status).toBe('pending');

    // Rejecting with newMonthlyCeilingUsd returns 400
    const rejectWithCeiling = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${samReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'rejected', newMonthlyCeilingUsd: 500 },
    });
    expect(rejectWithCeiling.statusCode).toBe(400);

    // Non-user request cannot raise monthly ceiling (400)
    const teamReq = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devA.userId,
      scopeType: 'team',
      scopeId: f.teamA.teamId,
      requestedUsd: 100,
      durationDays: 7,
      targetPeriod: 'monthly',
      justification: 'Team scope ceiling guard',
    });
    const teamRaise = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${teamReq.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 9_000 },
    });
    expect(teamRaise.statusCode).toBe(400);

    // Anti-escalation: team_manager cannot raise a bu_admin's personal monthly ceiling (403)
    const buAdminReq = await built.services.repo.createTopUpRequest({
      requesterUserId: f.buAdminA.userId,
      scopeType: 'user',
      scopeId: f.buAdminA.userId,
      requestedUsd: 10,
      durationDays: 1,
      targetPeriod: 'daily',
      justification: 'BU admin personal request',
    });
    const escRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${buAdminReq.requestId}/decide`,
      headers: { cookie: await cookieFor(built, f.mgrA) },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 5_000 },
    });
    expect(escRes.statusCode).toBe(403);
  });
});

describe('Release 3 #64 (wm2): Bulk apply onlyLower skips users already below target cap', () => {
  it('skips strictly lower users on dryRun and apply while lowering higher and uncapped users', async () => {
    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    const adminCookie = await cookieFor(built, f.orgAdmin);

    await built.services.repo.upsertBudgetPolicy('user', f.devA.userId, {
      monthlyUsdLimit: 100,
      monthlyUncapped: false,
      allowanceSource: 'inherited',
    });
    await built.services.repo.upsertBudgetPolicy('user', f.devNoMgr.userId, {
      monthlyUsdLimit: 150,
      monthlyUncapped: false,
      allowanceSource: 'inherited',
    });
    await built.services.repo.upsertBudgetPolicy('user', f.devStarter.userId, {
      monthlyUsdLimit: 400,
      monthlyUncapped: false,
      allowanceSource: 'inherited',
    });
    await built.services.repo.upsertBudgetPolicy('user', f.viewer.userId, {
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      allowanceSource: 'inherited',
    });

    const userIds = [f.devA.userId, f.devNoMgr.userId, f.devStarter.userId, f.viewer.userId];

    const dryRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: adminCookie },
      payload: { userIds, monthlyUsdLimit: 150, onlyLower: true, dryRun: true },
    });
    expect(dryRes.statusCode, dryRes.body).toBe(200);
    expect(dryRes.json().affectedCount).toBe(3);
    expect(dryRes.json().skippedLowerCount).toBe(1);
    expect(dryRes.json().skippedUsers).toEqual([
      expect.objectContaining({
        userId: f.devA.userId,
        email: f.devA.email,
        currentMonthlyUsdLimit: 100,
      }),
    ]);

    const applyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: adminCookie },
      payload: { userIds, monthlyUsdLimit: 150, onlyLower: true },
    });
    expect(applyRes.statusCode, applyRes.body).toBe(200);
    expect(applyRes.json().updatedCount).toBe(3);
    expect(applyRes.json().skippedLowerCount).toBe(1);
    expect(applyRes.json().skippedUsers).toHaveLength(1);
    expect(applyRes.json().skippedUsers[0].userId).toBe(f.devA.userId);

    const lowPol = await built.services.repo.getBudgetPolicy('user', f.devA.userId);
    expect(lowPol?.monthlyUsdLimit).toBe(100);
    expect(lowPol?.allowanceSource).toBe('inherited');
    expect((await built.services.repo.getBudgetPolicy('user', f.devNoMgr.userId))?.monthlyUsdLimit).toBe(150);
    expect((await built.services.repo.getBudgetPolicy('user', f.devStarter.userId))?.monthlyUsdLimit).toBe(150);
    const uncappedPol = await built.services.repo.getBudgetPolicy('user', f.viewer.userId);
    expect(uncappedPol?.monthlyUncapped).toBe(false);
    expect(uncappedPol?.monthlyUsdLimit).toBe(150);

    // Without onlyLower, default behavior still raises caps
    const raiseRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: adminCookie },
      payload: { userIds: [f.devA.userId], monthlyUsdLimit: 150 },
    });
    expect(raiseRes.statusCode).toBe(200);
    expect((await built.services.repo.getBudgetPolicy('user', f.devA.userId))?.monthlyUsdLimit).toBe(150);

    // Non-boolean onlyLower rejected
    const badRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: adminCookie },
      payload: { userIds: [f.devA.userId], monthlyUsdLimit: 150, onlyLower: 'yes' },
    });
    expect(badRes.statusCode).toBe(400);

    // onlyLower with monthlyUncapped: true skips already-capped users (since uncapped would raise them)
    const uncappedSkipRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/budgets/bulk-apply',
      headers: { cookie: adminCookie },
      payload: { userIds: [f.devA.userId], monthlyUncapped: true, onlyLower: true },
    });
    expect(uncappedSkipRes.statusCode, uncappedSkipRes.body).toBe(200);
    expect(uncappedSkipRes.json().updatedCount).toBe(0);
    expect(uncappedSkipRes.json().skippedLowerCount).toBe(1);
    expect((await built.services.repo.getBudgetPolicy('user', f.devA.userId))?.monthlyUncapped).toBe(false);
  });
});

describe('Release 3 #72 (bu6): Team move provenance', () => {
  it('records and returns movedFromBuId, movedFromBuName, and movedAt on BU move and preserves them across renames', async () => {
    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    const adminCookie = await cookieFor(built, f.orgAdmin);

    const renameBefore = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${f.teamA.teamId}`,
      headers: { cookie: adminCookie },
      payload: { name: 'Core Ledger Ops' },
    });
    expect(renameBefore.statusCode, renameBefore.body).toBe(200);
    expect(renameBefore.json().movedFromBuId).toBeNull();
    expect(renameBefore.json().movedFromBuName).toBeNull();
    expect(renameBefore.json().movedAt).toBeNull();

    const moveRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${f.teamA.teamId}`,
      headers: { cookie: adminCookie },
      payload: { buId: f.buB.buId },
    });
    expect(moveRes.statusCode, moveRes.body).toBe(200);
    const moved = moveRes.json() as {
      buId: string;
      movedFromBuId: string | null;
      movedFromBuName: string | null;
      movedAt: string | null;
    };
    expect(moved.buId).toBe(f.buB.buId);
    expect(moved.movedFromBuId).toBe(f.buA.buId);
    expect(moved.movedFromBuName).toBe(f.buA.name);
    expect(moved.movedAt).toBeTruthy();

    const renameAfter = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/teams/${f.teamA.teamId}`,
      headers: { cookie: adminCookie },
      payload: { name: 'Core Ledger v2' },
    });
    expect(renameAfter.statusCode, renameAfter.body).toBe(200);
    expect(renameAfter.json().movedFromBuId).toBe(f.buA.buId);
    expect(renameAfter.json().movedFromBuName).toBe(f.buA.name);
    expect(renameAfter.json().movedAt).toBe(moved.movedAt);

    const audits = await built.services.repo.listAdminAuditEvents({ action: 'team.update' });
    expect(
      audits.events.some(
        (e) =>
          e.targetId === f.teamA.teamId &&
          e.summary.includes('Payments Division') &&
          e.summary.includes('Risk & Analytics'),
      ),
    ).toBe(true);
  });
});

describe('Release 3 review fixes (B4, B5, I8, I9)', () => {
  it('B4: exposes baseMonthlyCeilingUsd and activeMonthlyTopupUsd and raises against the base limit', async () => {
    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    const adminCookie = await cookieFor(built, f.orgAdmin);
    const futureExpiry = new Date(Date.now() + 10 * 86_400_000).toISOString();

    for (const u of [f.devA, f.devNoMgr]) {
      await built.services.repo.upsertBudgetPolicy('user', u.userId, {
        monthlyUsdLimit: 100,
        monthlyUncapped: false,
        dailyUsdLimit: 50,
      });
      await built.services.repo.applyTopUpToPolicy(
        'user',
        u.userId,
        50,
        futureExpiry,
        'org-admin@acme.example',
        `prior-${u.userId}`,
      );
    }

    const reqA = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devA.userId,
      scopeType: 'user',
      scopeId: f.devA.userId,
      requestedUsd: 25,
      durationDays: 5,
      targetPeriod: 'daily',
      justification: 'Raise base between 100 and 150',
    });
    const detailA = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/inbox/${encodeURIComponent(`request:${reqA.requestId}`)}`,
        headers: { cookie: adminCookie },
      })
    ).json() as RequestDetailWithCeiling;
    expect(detailA.monthlyCeilingUsd).toBe(150);
    expect(detailA.baseMonthlyCeilingUsd).toBe(100);
    expect(detailA.activeMonthlyTopupUsd).toBe(50);

    // Below base ceiling ($99 < $100) rejected
    const tooLow = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${reqA.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 99 },
    });
    expect(tooLow.statusCode).toBe(400);

    // Raising base from $100 to $125 (below $150 effective) succeeds -> $125 + $50 + $25 = $200 effective
    const raise125 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${reqA.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 125 },
    });
    expect(raise125.statusCode, raise125.body).toBe(200);
    expect(raise125.json().monthlyCeilingChange).toEqual({
      previousMonthlyUsdLimit: 100,
      newMonthlyUsdLimit: 125,
    });
    expect(computeEffectiveLimitUsd(raise125.json().policy, new Date())).toBe(200);

    // Raising base from $100 to $200 -> $200 + $50 + $25 = $275 effective
    const reqB = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devNoMgr.userId,
      scopeType: 'user',
      scopeId: f.devNoMgr.userId,
      requestedUsd: 25,
      durationDays: 5,
      targetPeriod: 'daily',
      justification: 'Raise base to 200',
    });
    const raise200 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${reqB.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', newMonthlyCeilingUsd: 200 },
    });
    expect(raise200.statusCode, raise200.body).toBe(200);
    expect(computeEffectiveLimitUsd(raise200.json().policy, new Date())).toBe(275);
  });

  it('B5: rejects durationDays + expiresAt together, rejects expiresAt on user requests, and shows exact UTC expiry in created notifications', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));

    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    const slackUrl = 'https://hooks.slack.com/services/T00/B00/B5TEST';
    delete process.env.SMTP_HOST;
    process.env.ALERT_EMAIL_WEBHOOK_URL = TEST_EMAIL_WEBHOOK_URL;
    const slackTexts: string[] = [];
    const emailPayloads: CapturedEmail[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const s = String(url);
      if (s === slackUrl) {
        slackTexts.push(String((JSON.parse(String(init?.body ?? '{}')) as { text?: string }).text ?? ''));
      } else if (s === TEST_EMAIL_WEBHOOK_URL) {
        emailPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CapturedEmail);
      }
      return new Response('ok', { status: 200 });
    });
    await built.services.repo.upsertOpsSettings({
      slackWebhookUrl: slackUrl,
      alertEmailRecipients: ['central@acme.example'],
    });

    const devCookie = await cookieFor(built, f.devA);
    const adminCookie = await cookieFor(built, f.orgAdmin);

    // Reject both durationDays and expiresAt on POST /api/v1/topups
    const bothCreate = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamA.teamId,
        requestedUsd: 100,
        durationDays: 1,
        expiresAt: '2027-06-01T00:00:00.000Z',
        justification: 'Conflicting duration and expiry',
      },
    });
    expect(bothCreate.statusCode).toBe(400);

    // Reject expiresAt on scopeType === 'user'
    const userExp = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'user',
        scopeId: f.devA.userId,
        requestedUsd: 25,
        expiresAt: '2027-06-01T00:00:00.000Z',
        justification: 'Personal request with expiry date',
      },
    });
    expect(userExp.statusCode).toBe(400);
    expect(userExp.json().error).toBe(
      'Personal requests use a number of days (1 to 31) instead of an expiry date.',
    );

    // Reject both durationDays and expiresAt on POST /api/v1/topups/emergency
    const bothEmergency = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups/emergency',
      headers: { cookie: adminCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamA.teamId,
        amountUsd: 100,
        durationDays: 2,
        expiresAt: '2027-06-01T00:00:00.000Z',
        reason: 'Conflicting emergency expiry',
      },
    });
    expect(bothEmergency.statusCode).toBe(400);

    // Team request with explicit long-horizon expiresAt shows exact UTC YYYY-MM-DD and un-clamped days in created notification
    const longTeam = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'team',
        scopeId: f.teamA.teamId,
        requestedUsd: 500,
        expiresAt: '2027-06-01T00:00:00.000Z',
        justification: 'Multi-month migration pool',
      },
    });
    expect(longTeam.statusCode, longTeam.body).toBe(201);
    expect(longTeam.json().expiresAt).toBe('2027-06-01T00:00:00.000Z');
    expect(longTeam.json().durationDays).toBe(31);

    await vi.waitFor(() => expect(slackTexts.length).toBe(1));
    await vi.waitFor(() => expect(emailPayloads.length).toBe(2));
    expect(slackTexts[0]).toContain('2027-06-01');
    expect(slackTexts[0]).toContain('163d');
    expect(emailPayloads.every((e) => e.text.includes('2027-06-01') && e.text.includes('163d'))).toBe(true);
  });

  it('I8: isolates revoked decision emails, avoids full-org developer scan, and guards undefined buId/teamId', async () => {
    const { built } = await startApp();
    const f = await seedOrgFixture(built);

    // Seed 35 extra active developers so an unbounded scan would return > 40 rows
    for (let i = 0; i < 35; i += 1) {
      await built.services.repo.createUser({
        orgId: f.org.orgId,
        buId: f.buA.buId,
        teamId: f.teamA.teamId,
        email: `bulk-dev-${i}@acme.example`,
        displayName: `Bulk Dev ${i}`,
        role: 'developer',
        status: 'active',
        idpProvider: 'standalone_local',
        idpSubject: `sub-bulk-dev-${i}`,
      });
    }

    const listUsersSpy = vi.spyOn(built.services.repo, 'listUsers');
    const listTeamsSpy = vi.spyOn(built.services.repo, 'listTeams');
    const ops = await built.services.repo.getOpsSettings();
    const approvers = await resolveTopUpApproverEmails(
      built.services,
      {
        status: 'pending',
        requesterUserId: f.devA.userId,
        scopeType: 'user',
        scopeId: f.devA.userId,
        requestedUsd: 25,
      },
      ops,
    );
    expect(approvers).toEqual([f.mgrA.email, f.buAdminA.email, f.orgAdmin.email]);
    expect(listTeamsSpy).not.toHaveBeenCalled();
    expect(listUsersSpy).toHaveBeenCalled();
    for (const [filter] of listUsersSpy.mock.calls) {
      expect(filter?.sortBy).toBe('role_asc');
      expect(typeof filter?.limit).toBe('number');
      expect(filter!.limit!).toBeLessThan(15);
    }

    // Undefined buId / teamId cannot match missing map entries
    const noBuAdmin = { ...f.buAdminA, buId: undefined as unknown as string };
    expect(
      evaluateTopUpCanDecide(
        {
          status: 'pending',
          requesterUserId: 'other-user',
          scopeType: 'team',
          scopeId: 'missing-team',
          requestedUsd: 10,
        },
        { authUser: noBuAdmin, opsSettings: ops, teamBuById: new Map(), userById: new Map() },
      ),
    ).toMatchObject({ allowed: false, reason: 'out_of_scope' });
    expect(
      evaluateTopUpCanDecide(
        {
          status: 'pending',
          requesterUserId: 'other-user',
          scopeType: 'user',
          scopeId: 'missing-user',
          requestedUsd: 10,
        },
        { authUser: noBuAdmin, opsSettings: ops, teamBuById: new Map(), userById: new Map() },
      ),
    ).toMatchObject({ allowed: false, reason: 'out_of_scope' });
    const noTeamMgr = { ...f.mgrA, teamId: undefined as unknown as string };
    expect(
      evaluateTopUpCanDecide(
        {
          status: 'pending',
          requesterUserId: 'other-user',
          scopeType: 'user',
          scopeId: 'missing-user',
          requestedUsd: 10,
        },
        { authUser: noTeamMgr, opsSettings: ops, userById: new Map() },
      ),
    ).toMatchObject({ allowed: false, reason: 'out_of_scope' });

    // Revoked request sends requester email separately from alertEmailRecipients (and Slack only once)
    const slackUrl = 'https://hooks.slack.com/services/T00/B00/I8TEST';
    delete process.env.SMTP_HOST;
    process.env.ALERT_EMAIL_WEBHOOK_URL = TEST_EMAIL_WEBHOOK_URL;
    let slackCount = 0;
    const sentEmails: CapturedEmail[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === slackUrl) slackCount += 1;
      if (String(url) === TEST_EMAIL_WEBHOOK_URL) {
        sentEmails.push(JSON.parse(String(init?.body ?? '{}')) as CapturedEmail);
      }
      return new Response('ok', { status: 200 });
    });
    await built.services.repo.upsertOpsSettings({
      slackWebhookUrl: slackUrl,
      alertEmailRecipients: ['central-1@acme.example', 'central-2@acme.example'],
    });
    const pending = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devA.userId,
      scopeType: 'user',
      scopeId: f.devA.userId,
      requestedUsd: 20,
      durationDays: 2,
      targetPeriod: 'daily',
      justification: 'Revoke isolation test',
    });
    const delRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/topups/${pending.requestId}`,
      headers: { cookie: await cookieFor(built, f.orgAdmin) },
      payload: { reason: 'No longer needed' },
    });
    expect(delRes.statusCode, delRes.body).toBe(200);
    await vi.waitFor(() => expect(sentEmails.length).toBe(2));
    expect(slackCount).toBe(1);
    const devMail = sentEmails.find((e) => e.to.includes(f.devA.email));
    const opsMail = sentEmails.find((e) => e.to.includes('central-1@acme.example'));
    expect(devMail?.to).toEqual([f.devA.email]);
    expect(opsMail?.to).toEqual(['central-1@acme.example', 'central-2@acme.example']);
  });

  it('I9: rejects inline monthly ceiling raises above $500,000 or supplying both ceiling fields', async () => {
    const { built } = await startApp();
    const f = await seedOrgFixture(built);
    const adminCookie = await cookieFor(built, f.orgAdmin);

    const req = await built.services.repo.createTopUpRequest({
      requesterUserId: f.devA.userId,
      scopeType: 'user',
      scopeId: f.devA.userId,
      requestedUsd: 25,
      durationDays: 3,
      targetPeriod: 'daily',
      justification: 'Cap boundary check',
    });

    // $1,000 + $500,000 = $501,000 > $500,000 -> 400 and stays pending
    const overCap = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${req.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', monthlyCeilingIncreaseUsd: 500_000 },
    });
    expect(overCap.statusCode).toBe(400);
    expect((await built.services.repo.getTopUpRequest(req.requestId))?.status).toBe('pending');

    // Simultaneous newMonthlyCeilingUsd and monthlyCeilingIncreaseUsd (even 0) -> 400
    const bothFields = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${req.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: {
        decision: 'approved',
        newMonthlyCeilingUsd: 2_000,
        monthlyCeilingIncreaseUsd: 0,
      },
    });
    expect(bothFields.statusCode).toBe(400);
    expect((await built.services.repo.getTopUpRequest(req.requestId))?.status).toBe('pending');

    // Exact $500,000 ceiling succeeds ($1,000 + $499,000)
    const exactCap = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${req.requestId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'approved', monthlyCeilingIncreaseUsd: 499_000 },
    });
    expect(exactCap.statusCode, exactCap.body).toBe(200);
    expect(exactCap.json().policy.monthlyUsdLimit).toBe(500_000);
  });
});
