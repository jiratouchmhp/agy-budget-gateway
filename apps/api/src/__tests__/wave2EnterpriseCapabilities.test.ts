import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeProtectedHeader, decodeJwt } from 'jose';
import type { Redis } from 'ioredis';
import type {
  AdminAuditEvent,
  FinOpsAnomaly,
  ModelCatalogEntry,
  ServiceAccount,
  TopUpRequest,
  User,
} from '@agy/shared';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import {
  clearWorkloadJwksCacheForTests,
  setWorkloadOidcVerifierForTests,
} from '../routes/broker.js';
import { dispatchAlert } from '../services/alertDispatcher.js';
import { detectSeasonalSpendAnomalies } from '../services/anomalyDetector.js';
import { BrokerCryptoService } from '../services/brokerCrypto.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';

function createMockRedis() {
  const kv = new Map<string, string>();
  const ttls = new Map<string, number>();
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
      const exIdx = args.findIndex((a) => String(a).toUpperCase() === 'EX');
      if (exIdx >= 0 && args[exIdx + 1] !== undefined) {
        ttls.set(key, Number(args[exIdx + 1]));
      }
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    del: async (key: string) => {
      kv.delete(key);
      ttls.delete(key);
      hashes.delete(key);
      return 1;
    },
    incr: async (key: string) => {
      const next = (Number.parseInt(kv.get(key) ?? '0', 10) || 0) + 1;
      kv.set(key, String(next));
      return next;
    },
    lrange: async () => [],
    smembers: async () => [],
    expire: async (key: string, ttl: number) => {
      ttls.set(key, ttl);
      return 1;
    },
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
        set: (key: string, val: string, ...args: Array<string | number>) => {
          ops.push(() => {
            kv.set(key, val);
            const exIdx = args.findIndex((a) => String(a).toUpperCase() === 'EX');
            if (exIdx >= 0 && args[exIdx + 1] !== undefined) {
              ttls.set(key, Number(args[exIdx + 1]));
            }
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
            ttls.delete(key);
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

  return { mockRedis, kv, ttls, hashes };
}

async function buildCookieForUser(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

function generateP256PrivateKeyPem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
}

describe('Wave 2 Enterprise Capabilities Integration Suite', () => {
  let built: BuiltApp | null = null;
  const savedEnv: Record<string, string | undefined> = {};

  function setTempEnv(key: string, value: string | undefined): void {
    if (!(key in savedEnv)) {
      savedEnv[key] = process.env[key];
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  afterEach(async () => {
    setWorkloadOidcVerifierForTests(null);
    clearWorkloadJwksCacheForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedEnv[k];
    }
    vi.restoreAllMocks();
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  // -------------------------------------------------------------------------
  // (a) security_auditor RBAC: read SOC/Admin/FinOps/Health & triage SOC,
  //     strict 403 on ALL write routes
  // -------------------------------------------------------------------------
  it('(a) grants security_auditor audit read + SOC triage while blocking all mutating routes with 403', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const auditor = await built.services.repo.createUser({
      email: 'soc-auditor@enterprise.local',
      displayName: 'SOC Security Auditor',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'security_auditor',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:soc-auditor',
    });
    const auditorCookie = await buildCookieForUser(built, auditor);

    // Seed a SOC audit event to inspect & triage
    const socAuditId = 'soc-wave2-triage-1';
    await built.services.repo.insertSocAuditEvent({
      auditId: socAuditId,
      requestId: 'req-soc-triage-1',
      traceId: '11112222333344445555666677778888',
      eventTs: new Date().toISOString(),
      userEmail: 'dev@enterprise.local',
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      servedModel: 'gemini-4-hydrogen',
      modelArmorVerdict: 'BLOCKED',
      detectedFindings: ['PROMPT_INJECTION'],
      redactedPromptJson: JSON.stringify([{ role: 'user', text: '[REDACTED]' }]),
      redactedResponseText: '[BLOCKED_BY_MODEL_ARMOR]',
      clientIpHash: 'sha256:abc',
    });

    // Seed a pending top-up to verify security_auditor cannot decide/delete it
    const pendingTopup = await built.services.repo.createTopUpRequest({
      requesterUserId: SEED_USER_IDS.alex,
      scopeType: 'user',
      scopeId: SEED_USER_IDS.alex,
      requestedUsd: 50,
      durationDays: 7,
      justification: 'Testing topup write denial for security_auditor',
      status: 'pending',
    });

    // Allowed read endpoints
    for (const readPath of [
      '/api/v1/logs/soc',
      `/api/v1/logs/soc/${socAuditId}`,
      '/api/v1/logs/admin',
      '/api/v1/logs/finops',
      '/api/v1/logs/tools',
      '/api/v1/logs/alerts',
      '/api/v1/roles/matrix',
      '/api/v1/ops/health-summary',
      '/api/v1/analytics/anomalies',
    ]) {
      const res = await built.app.inject({
        method: 'GET',
        url: readPath,
        headers: { cookie: auditorCookie },
      });
      expect(res.statusCode, `GET ${readPath} should allow security_auditor`).toBe(200);
    }

    // Allowed SOC case triage write
    const triageRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/logs/soc/${socAuditId}/triage`,
      headers: { cookie: auditorCookie },
      payload: {
        triageStatus: 'investigating',
        assigneeEmail: 'soc-auditor@enterprise.local',
        resolutionNote: 'Reviewing prompt injection pattern',
        ticketUrl: 'https://jira.example.com/SEC-42',
      },
    });
    expect(triageRes.statusCode).toBe(200);
    const triageBody = triageRes.json();
    expect(triageBody.triageStatus).toBe('investigating');
    expect(triageBody.assigneeEmail).toBe('soc-auditor@enterprise.local');

    // Verify triage is hydrated on GET /api/v1/logs/soc/:auditId
    const detailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/logs/soc/${socAuditId}`,
      headers: { cookie: auditorCookie },
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().triage?.triageStatus).toBe('investigating');

    // Denied write endpoints (403 FORBIDDEN_ROLE)
    const deniedWrites: Array<{
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      {
        method: 'PUT',
        url: `/api/v1/budgets/user/${SEED_USER_IDS.alex}`,
        payload: { monthlyUsdLimit: 999 },
      },
      {
        method: 'PATCH',
        url: `/api/v1/hierarchy/users/${SEED_USER_IDS.alex}`,
        payload: { displayName: 'Tampered Name' },
      },
      {
        method: 'PATCH',
        url: '/api/v1/models/gemini-4-hydrogen',
        payload: { enabled: false },
      },
      {
        method: 'PUT',
        url: '/api/v1/identity/config',
        payload: { autoOffboardEnabled: false },
      },
      {
        method: 'PATCH',
        url: '/api/v1/ops/settings',
        payload: { autoDowngradeEnabled: false },
      },
      {
        method: 'POST',
        url: '/api/v1/topups',
        payload: {
          scopeType: 'user',
          scopeId: auditor.userId,
          requestedUsd: 10,
          durationDays: 7,
          justification: 'Auditor should not submit top-up',
        },
      },
      {
        method: 'POST',
        url: `/api/v1/topups/${pendingTopup.requestId}/decide`,
        payload: { decision: 'approved' },
      },
      {
        method: 'DELETE',
        url: `/api/v1/topups/${pendingTopup.requestId}`,
      },
      {
        method: 'POST',
        url: '/api/v1/logs/soc/enforce-retention',
      },
    ];

    for (const reqSpec of deniedWrites) {
      const res = await built.app.inject({
        method: reqSpec.method,
        url: reqSpec.url,
        headers: { cookie: auditorCookie },
        payload: reqSpec.payload,
      });
      expect(
        res.statusCode,
        `${reqSpec.method} ${reqSpec.url} must return 403 for security_auditor`,
      ).toBe(403);
    }
  });

  // -------------------------------------------------------------------------
  // (b) SCIM 2.0 /scim/v2/Users lifecycle: auth reject, create, deactivate ->
  //     instant offboard + Redis revoke + audit, reactivate
  // -------------------------------------------------------------------------
  it('(b) provisions, instantly offboards on active=false, reactivates, and enforces SCIM 2.0 bearer auth', async () => {
    const { mockRedis, kv } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-scim-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // Ensure an enabled IdP source with scimEnabled=true and rotate a SCIM bearer token
    const sources = await built.services.repo.listIdpSources();
    const targetSource =
      sources[0] ??
      (await built.services.repo.createIdpSource({
        name: 'Okta SCIM Directory',
        provider: 'generic_oidc',
        enabled: true,
        isPrimary: true,
        priority: 10,
        scimEnabled: true,
        defaultTeamId: SEED_TEAM_IDS.paymentsCore,
      }));
    await built.services.repo.updateIdpSource(targetSource.sourceId, {
      enabled: true,
      scimEnabled: true,
      defaultTeamId: SEED_TEAM_IDS.paymentsCore,
      allowedDomains: [],
    });

    const tokenRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/identity/sources/${targetSource.sourceId}/scim-token`,
      headers: { cookie: adminCookie },
    });
    expect(tokenRes.statusCode).toBe(201);
    const scimToken = tokenRes.json().scimToken as string;
    expect(scimToken.startsWith('scim_agy_')).toBe(true);

    // Invalid and missing bearer tokens must return 401
    const unauthRes = await built.app.inject({
      method: 'GET',
      url: '/scim/v2/Users',
    });
    expect(unauthRes.statusCode).toBe(401);

    const badTokenRes = await built.app.inject({
      method: 'POST',
      url: '/scim/v2/Users',
      headers: {
        authorization: 'Bearer scim_agy_invalid_token_123456',
        'content-type': 'application/scim+json',
      },
      payload: { userName: 'reject@example.com', active: true },
    });
    expect(badTokenRes.statusCode).toBe(401);

    // Create SCIM user (RFC 7644 application/scim+json, zero browser session/CSRF needed)
    const createRes = await built.app.inject({
      method: 'POST',
      url: '/scim/v2/Users',
      headers: {
        authorization: `Bearer ${scimToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        externalId: 'okta-ext-9988',
        userName: 'scim.engineer@enterprise.local',
        displayName: 'SCIM Provisioned Engineer',
        active: true,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const scimUser = createRes.json();
    expect(scimUser.id).toBeTruthy();
    expect(scimUser.userName).toBe('scim.engineer@enterprise.local');
    expect(scimUser.active).toBe(true);

    // Deactivate (active: false) -> instant offboard + Redis tombstone + audit
    const deactivateRes = await built.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${scimUser.id}`,
      headers: {
        authorization: `Bearer ${scimToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: false }],
      },
    });
    expect(deactivateRes.statusCode).toBe(200);
    expect(deactivateRes.json().active).toBe(false);

    const offboarded = await built.services.repo.getUser(scimUser.id);
    expect(offboarded?.status).toBe('offboarded');
    expect(kv.get(`agy:revoked:user:${scimUser.id}`)).toBe('1');

    const auditAfterOffboard = await built.services.repo.listAdminAuditEvents({ limit: 50 });
    expect(
      auditAfterOffboard.events.some(
        (ev) => ev.targetId === scimUser.id && ev.action.includes('scim'),
      ),
    ).toBe(true);

    // Reactivate (active: true) -> status returns to 'active'
    const reactivateRes = await built.app.inject({
      method: 'PATCH',
      url: `/scim/v2/Users/${scimUser.id}`,
      headers: {
        authorization: `Bearer ${scimToken}`,
        'content-type': 'application/scim+json',
      },
      payload: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: true }],
      },
    });
    expect(reactivateRes.statusCode).toBe(200);
    expect(reactivateRes.json().active).toBe(true);

    const reactivated = await built.services.repo.getUser(scimUser.id);
    expect(reactivated?.status).toBe('active');
  });

  // -------------------------------------------------------------------------
  // (c) Dual-key BrokerCryptoService JWKS rotation
  // -------------------------------------------------------------------------
  it('(c) publishes both active & previous ES256 JWKS keys and verifies tokens signed by either key', async () => {
    const oldPem = generateP256PrivateKeyPem();
    const newPem = generateP256PrivateKeyPem();

    // Pre-rotation broker signs token using `kid-old`
    const preRotationBroker = new BrokerCryptoService({
      brokerSigningPrivateKeyPem: '',
      brokerSigningKeysJson: JSON.stringify([
        { kid: 'agy-rot-old', privateKeyPem: oldPem, active: true },
      ]),
      citizenIdPepper: 'test-pepper',
      nodeEnv: 'test',
    });

    const sampleUser = {
      userId: SEED_USER_IDS.alex,
      email: 'alex@enterprise.local',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
    };

    const oldToken = await preRotationBroker.signBrokerAccessToken({
      user: sampleUser,
      deviceId: 'dev-rot-1',
      jwkThumbprint: 'thumb-rot-1',
      ttlSeconds: 900,
    });
    expect(decodeProtectedHeader(oldToken.slice('agy_bt_'.length)).kid).toBe('agy-rot-old');

    // Dual-key rotated broker activates `agy-rot-new` while keeping `agy-rot-old` for verification
    const rotatedBroker = new BrokerCryptoService({
      brokerSigningPrivateKeyPem: '',
      brokerSigningKeysJson: JSON.stringify([
        { kid: 'agy-rot-old', privateKeyPem: oldPem, active: false },
        { kid: 'agy-rot-new', privateKeyPem: newPem, active: true },
      ]),
      citizenIdPepper: 'test-pepper',
      nodeEnv: 'test',
    });

    expect(rotatedBroker.getKeyId()).toBe('agy-rot-new');
    const jwks = rotatedBroker.getPublicJwks();
    expect(jwks.keys.map((k) => k.kid).sort()).toEqual(['agy-rot-new', 'agy-rot-old']);

    // New tokens sign with new key; both old and new tokens verify cleanly
    const newToken = await rotatedBroker.signBrokerAccessToken({
      user: sampleUser,
      deviceId: 'dev-rot-1',
      jwkThumbprint: 'thumb-rot-1',
      ttlSeconds: 900,
    });
    expect(decodeProtectedHeader(newToken.slice('agy_bt_'.length)).kid).toBe('agy-rot-new');

    const verifiedOld = await rotatedBroker.verifyBrokerAccessToken(oldToken);
    expect(verifiedOld.sub).toBe(sampleUser.userId);
    const verifiedNew = await rotatedBroker.verifyBrokerAccessToken(newToken);
    expect(verifiedNew.sub).toBe(sampleUser.userId);

    // Also verify HTTP JWKS endpoint publishes both kids
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-jwks-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis, brokerCrypto: rotatedBroker },
    );

    const jwksRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/.well-known/jwks.json',
    });
    expect(jwksRes.statusCode).toBe(200);
    const publishedKids = (jwksRes.json().keys as Array<{ kid: string }>).map((k) => k.kid).sort();
    expect(publishedKids).toEqual(['agy-rot-new', 'agy-rot-old']);
  });

  // -------------------------------------------------------------------------
  // (d) Policy-Driven Tiered Top-Ups: auto-approve (1x/month), BU/Org ceilings,
  //     and DELETE /api/v1/topups/:requestId cancel/revoke + Redis sync
  // -------------------------------------------------------------------------
  it('(d) enforces auto-approve, tiered BU/Org approval ceilings, and DELETE cancel/revoke with immediate Redis sync', async () => {
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-topup-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    // Configure tiered top-up policy thresholds
    await built.services.repo.upsertOpsSettings({
      topupAutoApproveMaxUsd: 25,
      topupBuAdminThresholdUsd: 100,
      topupOrgAdminThresholdUsd: 500,
      updatedBy: 'test-setup',
    });

    const dev = (await built.services.repo.getUser(SEED_USER_IDS.hannah))!;
    const manager = (await built.services.repo.getUser(SEED_USER_IDS.david))!;
    const buAdmin = (await built.services.repo.getUser(SEED_USER_IDS.elena))!;
    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;

    const devCookie = await buildCookieForUser(built, dev);
    const mgrCookie = await buildCookieForUser(built, manager);
    const buCookie = await buildCookieForUser(built, buAdmin);
    const orgCookie = await buildCookieForUser(built, orgAdmin);

    // 1. Auto-approve <= $25 (user-scope, first time this calendar month)
    const autoRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'user',
        scopeId: dev.userId,
        requestedUsd: 20,
        durationDays: 7,
        justification: 'Quick sprint burst under auto-approve limit',
      },
    });
    expect(autoRes.statusCode).toBe(201);
    const autoBody = autoRes.json();
    expect(autoBody.status).toBe('approved');
    expect(autoBody.approverEmail).toBe('policy:auto_approve');
    expect(autoBody.decidedBy).toBe('policy:auto_approve');
    expect(autoBody.autoApproved).toBe(true);

    // Redis policy immediately credited with $20 active grant
    const redisAfterAuto = hashes.get(`agy:policy:user:${dev.userId}`);
    expect(redisAfterAuto).toBeTruthy();
    const grantsAfterAuto = JSON.parse(redisAfterAuto!.active_topups_json) as Array<{
      amount_micro_usd: number;
    }>;
    expect(grantsAfterAuto.some((g) => g.amount_micro_usd === 20_000_000)).toBe(true);

    const auditAuto = await built.services.repo.listAdminAuditEvents({ action: 'topup.auto_approved' });
    expect(auditAuto.events.length).toBeGreaterThanOrEqual(1);

    // 2. Second <= $25 request in the SAME calendar month must NOT auto-approve (stays pending)
    const secondSmallRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'user',
        scopeId: dev.userId,
        requestedUsd: 15,
        durationDays: 7,
        justification: 'Second small request same month must require manager',
      },
    });
    expect(secondSmallRes.statusCode).toBe(201);
    const secondSmall = secondSmallRes.json() as TopUpRequest;
    expect(secondSmall.status).toBe('pending');

    // Requester cancels own pending request via DELETE
    const cancelPendingRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/topups/${secondSmall.requestId}`,
      headers: { cookie: devCookie },
      payload: { reason: 'No longer needed' },
    });
    expect(cancelPendingRes.statusCode).toBe(200);
    expect(cancelPendingRes.json().canceled).toBe(true);
    expect(cancelPendingRes.json().revoked).toBe(false);
    expect((await built.services.repo.getTopUpRequest(secondSmall.requestId))?.status).toBe('rejected');

    // 3. Request $150 (> topupBuAdminThresholdUsd=100, <= topupOrgAdminThresholdUsd=500)
    const midRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'user',
        scopeId: dev.userId,
        requestedUsd: 150,
        durationDays: 7,
        targetPeriod: 'monthly',
        justification: 'Benchmarking workload exceeding team manager ceiling',
      },
    });
    expect(midRes.statusCode).toBe(201);
    const midReq = midRes.json() as TopUpRequest;
    expect(midReq.status).toBe('pending');

    // team_manager rejected with 403 TOPUP_THRESHOLD_REQUIRES_BU_ADMIN
    const mgrTryMid = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${midReq.requestId}/decide`,
      headers: { cookie: mgrCookie },
      payload: { decision: 'approved' },
    });
    expect(mgrTryMid.statusCode).toBe(403);
    expect(mgrTryMid.json().code).toBe('TOPUP_THRESHOLD_REQUIRES_BU_ADMIN');

    // bu_admin approves cleanly
    const buApproveMid = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${midReq.requestId}/decide`,
      headers: { cookie: buCookie },
      payload: { decision: 'approved', decisionNote: 'Approved within BU threshold' },
    });
    expect(buApproveMid.statusCode).toBe(200);
    expect(buApproveMid.json().topup.status).toBe('approved');

    // 4. Request $750 (> topupOrgAdminThresholdUsd=500)
    const highRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/topups',
      headers: { cookie: devCookie },
      payload: {
        scopeType: 'user',
        scopeId: dev.userId,
        requestedUsd: 750,
        durationDays: 7,
        justification: 'Large refactor exceeding BU admin ceiling',
      },
    });
    expect(highRes.statusCode).toBe(201);
    const highReq = highRes.json() as TopUpRequest;

    // Both team_manager and bu_admin rejected with 403 TOPUP_THRESHOLD_REQUIRES_ORG_ADMIN
    const mgrTryHigh = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${highReq.requestId}/decide`,
      headers: { cookie: mgrCookie },
      payload: { decision: 'approved' },
    });
    expect(mgrTryHigh.statusCode).toBe(403);
    expect(mgrTryHigh.json().code).toBe('TOPUP_THRESHOLD_REQUIRES_ORG_ADMIN');

    const buTryHigh = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${highReq.requestId}/decide`,
      headers: { cookie: buCookie },
      payload: { decision: 'approved' },
    });
    expect(buTryHigh.statusCode).toBe(403);
    expect(buTryHigh.json().code).toBe('TOPUP_THRESHOLD_REQUIRES_ORG_ADMIN');

    // org_admin approves cleanly
    const orgApproveHigh = await built.app.inject({
      method: 'POST',
      url: `/api/v1/topups/${highReq.requestId}/decide`,
      headers: { cookie: orgCookie },
      payload: { decision: 'approved', decisionNote: 'Org-level approval granted' },
    });
    expect(orgApproveHigh.statusCode).toBe(200);
    expect(orgApproveHigh.json().topup.status).toBe('approved');

    // 5. Revoke active approved $750 grant early via DELETE -> re-syncs Redis + audits topup.revoked
    const revokeRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/topups/${highReq.requestId}`,
      headers: { cookie: orgCookie },
      payload: { reason: 'Refactor completed early' },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().revoked).toBe(true);
    expect(revokeRes.json().revokedGrantUsd).toBe(750);

    const redisAfterRevoke = hashes.get(`agy:policy:user:${dev.userId}`);
    const grantsAfterRevoke = JSON.parse(redisAfterRevoke!.active_topups_json) as Array<{
      amount_micro_usd: number;
    }>;
    expect(grantsAfterRevoke.some((g) => g.amount_micro_usd === 750_000_000)).toBe(false);
    // Earlier $20 and $150 grants remain intact
    expect(grantsAfterRevoke.some((g) => g.amount_micro_usd === 150_000_000)).toBe(true);

    const revokeAudits = await built.services.repo.listAdminAuditEvents({ action: 'topup.revoked' });
    expect(revokeAudits.events.some((ev) => ev.summary.includes(highReq.requestId))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // (e) Workload Service Accounts CRUD + /api/v1/broker/workload-exchange +
  //     instant revocation via Redis `agy:revoked:sa:<saId>`
  // -------------------------------------------------------------------------
  it('(e) manages workload service accounts, mints agy_workload_bt tokens via WIF exchange, and revokes cleanly', async () => {
    const { mockRedis, kv, ttls } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-wif-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // 1. Create Service Account
    const createSaRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts',
      headers: { cookie: adminCookie },
      payload: {
        name: 'GitHub Actions Release Bot',
        description: 'Automated release notes & PR review workload',
        orgId: SEED_ORG_ID,
        buId: SEED_BU_IDS.platform,
        teamId: SEED_TEAM_IDS.paymentsCore,
        wifIssuer: 'https://token.actions.githubusercontent.com',
        wifSubjectPattern: 'repo:acme/platform-api:ref:refs/heads/main',
        allowedCidrs: ['198.51.100.0/24'],
        allowedModelIds: ['gemini-4-hydrogen'],
        monthlyUsdLimit: 250,
      },
    });
    expect(createSaRes.statusCode).toBe(201);
    const sa = createSaRes.json() as ServiceAccount;
    expect(sa.saId).toBeTruthy();
    expect(sa.status).toBe('active');
    expect(sa.monthlyUsdLimit).toBe(250);

    // 2. List & Update Service Account
    const listSaRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts',
      headers: { cookie: adminCookie },
    });
    expect(listSaRes.statusCode).toBe(200);
    expect((listSaRes.json().items as ServiceAccount[]).some((item) => item.saId === sa.saId)).toBe(
      true,
    );

    const patchSaRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/service-accounts/${sa.saId}`,
      headers: { cookie: adminCookie },
      payload: { monthlyUsdLimit: 300 },
    });
    expect(patchSaRes.statusCode).toBe(200);
    expect(patchSaRes.json().monthlyUsdLimit).toBe(300);

    // 3. Exchange verified WIF OIDC JWT for `agy_workload_bt` (no browser session / CSRF needed)
    setWorkloadOidcVerifierForTests(async ({ oidcToken }) => {
      if (oidcToken === 'mock-valid-gh-oidc-jwt') {
        return {
          iss: 'https://token.actions.githubusercontent.com',
          sub: 'repo:acme/platform-api:ref:refs/heads/main',
          aud: 'agy-gateway',
        };
      }
      return {
        iss: 'https://token.actions.githubusercontent.com',
        sub: 'repo:acme/unauthorized-repo:ref:refs/heads/main',
        aud: 'agy-gateway',
      };
    });

    const exchangeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: {
        saId: sa.saId,
        oidcToken: 'mock-valid-gh-oidc-jwt',
      },
    });
    expect(exchangeRes.statusCode).toBe(200);
    const exchangeBody = exchangeRes.json();
    expect(typeof exchangeBody.accessToken).toBe('string');
    expect(exchangeBody.accessToken.startsWith('agy_bt_')).toBe(true);

    const compactJwt = (exchangeBody.accessToken as string).slice('agy_bt_'.length);
    const header = decodeProtectedHeader(compactJwt);
    const claims = decodeJwt(compactJwt);
    expect(header.alg).toBe('ES256');
    expect(header.typ).toBe('agy_workload_bt');
    expect(claims.sa_id).toBe(sa.saId);
    expect(claims.team_id).toBe(SEED_TEAM_IDS.paymentsCore);
    expect(claims.bu_id).toBe(SEED_BU_IDS.platform);

    // Mismatched subject rejected with 403
    const mismatchRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: {
        saId: sa.saId,
        oidcToken: 'mock-wrong-subject-jwt',
      },
    });
    expect(mismatchRes.statusCode).toBe(403);
    expect(mismatchRes.json().code).toBe('WIF_SUBJECT_MISMATCH');

    // 4. Revoke SA -> writes `agy:revoked:sa:<saId>` (EX 86400) in Redis & blocks future exchanges
    const revokeSaRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/service-accounts/${sa.saId}`,
      headers: { cookie: adminCookie },
    });
    expect(revokeSaRes.statusCode).toBe(200);
    expect(revokeSaRes.json().revoked).toBe(true);
    expect(kv.get(`agy:revoked:sa:${sa.saId}`)).toBe('1');
    expect(ttls.get(`agy:revoked:sa:${sa.saId}`)).toBe(86_400);

    const postRevokeExchange = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: {
        saId: sa.saId,
        oidcToken: 'mock-valid-gh-oidc-jwt',
      },
    });
    expect(postRevokeExchange.statusCode).toBe(401);
    expect(postRevokeExchange.json().code).toBe('SERVICE_ACCOUNT_REVOKED');
  });

  // -------------------------------------------------------------------------
  // (f) Seasonal anomaly detection (weekday vs weekend), /api/v1/internal/alerts/ingest
  //     Pub/Sub persistence & alertDispatcher fan-out, and anomaly triage
  // -------------------------------------------------------------------------
  it('(f) detects weekday-aware seasonal spikes without Monday false positives, ingests Pub/Sub alerts, dispatches webhooks/email, and triages anomalies', async () => {
    // Pure seasonal detector check: Mon–Fri ~$100, Sat–Sun ~$5 -> next Mon $106 is NOT a spike; Tue $350 IS a spike
    const seasonalSeries = [
      { date: '2026-12-07', spendUsd: 100 }, // Mon
      { date: '2026-12-08', spendUsd: 103 }, // Tue
      { date: '2026-12-09', spendUsd: 98 }, // Wed
      { date: '2026-12-10', spendUsd: 101 }, // Thu
      { date: '2026-12-11', spendUsd: 104 }, // Fri
      { date: '2026-12-12', spendUsd: 5 }, // Sat
      { date: '2026-12-13', spendUsd: 4 }, // Sun
      { date: '2026-12-14', spendUsd: 105 }, // Mon (normal after quiet weekend!)
      { date: '2026-12-15', spendUsd: 340 }, // Tue (genuine spike!)
      { date: '2026-12-19', spendUsd: 6 }, // Sat
      { date: '2026-12-20', spendUsd: 5 }, // Sun
      { date: '2026-12-26', spendUsd: 80 }, // Sat (weekend spike vs ~$5 weekend baseline!)
    ];

    const spikes = detectSeasonalSpendAnomalies(seasonalSeries, { minUsd: 10, zThreshold: 3.0 });
    expect(spikes.some((s) => s.date === '2026-12-14')).toBe(false); // Zero Monday false positive!
    const tueSpike = spikes.find((s) => s.date === '2026-12-15');
    expect(tueSpike).toBeTruthy();
    expect(tueSpike!.dayBucket).toBe('weekday');
    expect(tueSpike!.severity).toBe('critical');
    const satSpike = spikes.find((s) => s.date === '2026-12-26');
    expect(satSpike).toBeTruthy();
    expect(satSpike!.dayBucket).toBe('weekend');
    expect(satSpike!.severity).toBe('critical');

    // Integration test with Control Plane app
    setTempEnv('ALERT_INGEST_TOKEN', 'internal-pubsub-secret-token-123');
    setTempEnv('ALERT_EMAIL_WEBHOOK_URL', 'https://mail-relay.example.com/v1/send');
    setTempEnv('ALERT_PAGERDUTY_WEBHOOK_URL', 'https://events.pagerduty.com/v2/enqueue');

    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-alerts-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    await built.services.repo.upsertOpsSettings({
      slackWebhookUrl: 'https://hooks.slack.com/services/T00/B00/XXXX',
      alertEmailRecipients: ['finops@enterprise.local'],
      updatedBy: 'test-setup',
    });

    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      fetchCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // Reject unauthenticated Pub/Sub push
    const unauthPush = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/alerts/ingest',
      payload: {
        message: {
          data: Buffer.from(JSON.stringify({ type: 'hourly_runaway' })).toString('base64'),
        },
      },
    });
    expect(unauthPush.statusCode).toBe(401);

    // Valid Pub/Sub push for hourly_runaway persists budget_alert + finops_anomaly & dispatches
    const runawayPayload = {
      type: 'hourly_runaway',
      event_type: 'HOURLY_RUNAWAY_BURST',
      timestamp: '2026-12-22T03:45:00.000Z',
      hour_bucket: '2026122203',
      hourly_spend_usd: 42.5,
      runaway_threshold_usd: 15.0,
      requested_model: 'gemini-4-argon',
      hierarchy: {
        org_id: SEED_ORG_ID,
        bu_id: SEED_BU_IDS.platform,
        team_id: SEED_TEAM_IDS.paymentsCore,
        user_id: SEED_USER_IDS.alex,
        user_email: 'alex.chen@enterprise.local',
      },
    };
    const pushRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/alerts/ingest',
      headers: { authorization: 'Bearer internal-pubsub-secret-token-123' },
      payload: {
        message: {
          messageId: 'pubsub-msg-runaway-1',
          publishTime: new Date().toISOString(),
          data: Buffer.from(JSON.stringify(runawayPayload)).toString('base64'),
        },
        subscription: 'projects/demo/subscriptions/agy-alerts-push',
      },
    });
    expect(pushRes.statusCode).toBe(200);
    const pushBody = pushRes.json();
    expect(pushBody.ok).toBe(true);
    expect(pushBody.deduplicated).toBe(false);
    expect(pushBody.anomaly?.anomalyType).toBe('hourly_runaway');
    expect(pushBody.anomaly?.observedUsd).toBe(42.5);
    expect(pushBody.anomaly?.severity).toBe('critical');

    // Verify fan-out hit Slack, Email Webhook, and PagerDuty
    expect(fetchCalls.some((c) => c.url.includes('hooks.slack.com'))).toBe(true);
    expect(fetchCalls.some((c) => c.url.includes('mail-relay.example.com'))).toBe(true);
    expect(fetchCalls.some((c) => c.url.includes('events.pagerduty.com'))).toBe(true);

    // Verify persisted in SQL budget_alerts and finops_anomalies
    const sqlAlerts = await built.services.repo.listBudgetAlerts({ limit: 50 });
    expect(sqlAlerts.alerts.some((a) => a.alertId === pushBody.alert.alertId)).toBe(true);

    // Duplicate Pub/Sub redelivery is cleanly deduplicated without re-dispatching
    const callCountBeforeDup = fetchCalls.length;
    const dupPushRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/alerts/ingest',
      headers: { authorization: 'Bearer internal-pubsub-secret-token-123' },
      payload: {
        message: {
          messageId: 'pubsub-msg-runaway-1',
          publishTime: new Date().toISOString(),
          data: Buffer.from(JSON.stringify(runawayPayload)).toString('base64'),
        },
      },
    });
    expect(dupPushRes.statusCode).toBe(200);
    expect(dupPushRes.json().deduplicated).toBe(true);
    expect(fetchCalls.length).toBe(callCountBeforeDup);

    // Verify graceful unconfigured email transport logging (never throws)
    setTempEnv('ALERT_EMAIL_WEBHOOK_URL', undefined);
    setTempEnv('SMTP_HOST', undefined);
    const warnMessages: string[] = [];
    const unconfRes = await dispatchAlert(
      built.services,
      {
        category: 'finops_anomaly',
        severity: 'warning',
        title: 'Test unconfigured email',
        summary: 'Test summary',
        text: 'Test body',
        emailRecipients: ['ops@enterprise.local'],
      },
      {
        log: {
          info: () => {},
          warn: (_meta: unknown, msg?: string) => {
            if (typeof msg === 'string') warnMessages.push(msg);
          },
          error: () => {},
        },
      },
    );
    expect(warnMessages).toContain('email_transport_unconfigured');
    expect(
      unconfRes.channels.some((c) => c.reason === 'email_transport_unconfigured'),
    ).toBe(true);

    // List anomalies + triage as security_auditor
    const auditor = await built.services.repo.createUser({
      email: 'anomalies-auditor@enterprise.local',
      displayName: 'Anomalies Auditor',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'security_auditor',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:anomalies-auditor',
    });
    const auditorCookie = await buildCookieForUser(built, auditor);

    // Security auditor can read anomalies without triggering org-wide sweeps,
    // while ?evaluate=true is restricted to org_admin only.
    const evalAsAuditorRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/anomalies?evaluate=true',
      headers: { cookie: auditorCookie },
    });
    expect(evalAsAuditorRes.statusCode).toBe(403);

    const listAnomaliesRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/anomalies',
      headers: { cookie: auditorCookie },
    });
    expect(listAnomaliesRes.statusCode).toBe(200);
    const anomalies = listAnomaliesRes.json().anomalies as FinOpsAnomaly[];
    expect(anomalies.some((a) => a.anomalyId === pushBody.anomaly.anomalyId)).toBe(true);

    // Strict SoD: security_auditor is read-only on FinOps spend anomalies (SOC findings triage only)
    const auditorTriageRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/analytics/anomalies/${pushBody.anomaly.anomalyId}`,
      headers: { cookie: auditorCookie },
      payload: { status: 'resolved' },
    });
    expect(auditorTriageRes.statusCode).toBe(403);

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const orgCookie = await buildCookieForUser(built, orgAdmin);
    const triageAnomalyRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/analytics/anomalies/${pushBody.anomaly.anomalyId}`,
      headers: { cookie: orgCookie },
      payload: { status: 'resolved' },
    });
    expect(triageAnomalyRes.statusCode).toBe(200);
    expect(triageAnomalyRes.json().status).toBe('resolved');
    expect(triageAnomalyRes.json().updatedBy).toBe(orgAdmin.email);
  });

  // -------------------------------------------------------------------------
  // (g) Admin Audit CSV & SIEM NDJSON exports (clientIp, requestId, buId)
  //     and POST /api/v1/logs/soc/enforce-retention
  // -------------------------------------------------------------------------
  it('(g) exports Admin Audit CSV & SIEM NDJSON with forensic metadata and enforces SOC retention purge', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-audit-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    const auditor = await built.services.repo.createUser({
      email: 'siem-auditor@enterprise.local',
      displayName: 'SIEM Auditor',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'security_auditor',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:siem-auditor',
    });
    const auditorCookie = await buildCookieForUser(built, auditor);

    // Perform an audited admin action carrying x-forwarded-for
    const policyRes = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/team/${SEED_TEAM_IDS.paymentsCore}`,
      headers: {
        cookie: adminCookie,
        'x-forwarded-for': '203.0.113.77',
        'user-agent': 'Wave2-SIEM-Test/1.0',
      },
      payload: {
        monthlyUsdLimit: 2500,
        allowedMcpServers: ['github-mcp'],
        blockedMcpServers: ['untrusted-mcp'],
        blockedTools: ['shell_exec*'],
        maxToolSchemaEstTokens: 12000,
        maxInputTokensPerRequest: 64000,
        maxCostUsdPerRequest: 1.5,
      },
    });
    expect(policyRes.statusCode).toBe(200);

    // Verify Admin Audit CSV export includes client_ip, request_id, bu_id
    const csvRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin/export.csv',
      headers: { cookie: auditorCookie },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    const csvLines = csvRes.body.trim().split('\n');
    expect(csvLines[0]).toContain('client_ip');
    expect(csvLines[0]).toContain('request_id');
    expect(csvLines[0]).toContain('bu_id');
    expect(csvRes.body).toContain('203.0.113.77');
    expect(csvRes.body).toContain(SEED_BU_IDS.platform);

    // Verify Admin Audit SIEM NDJSON export parses line-by-line with forensic metadata
    const ndjsonRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/admin/export.ndjson',
      headers: { cookie: auditorCookie },
    });
    expect(ndjsonRes.statusCode).toBe(200);
    expect(ndjsonRes.headers['content-type']).toContain('application/x-ndjson');
    const ndjsonEvents = ndjsonRes.body
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AdminAuditEvent);
    const matchedBudgetAudit = ndjsonEvents.find(
      (ev) => ev.targetId === SEED_TEAM_IDS.paymentsCore && ev.clientIp === '203.0.113.77',
    );
    expect(matchedBudgetAudit).toBeTruthy();
    expect(matchedBudgetAudit!.requestId).toBeTruthy();
    expect(matchedBudgetAudit!.buId).toBe(SEED_BU_IDS.platform);

    // Seed expired (120d old) and fresh SOC audit records, then enforce 90d retention
    await built.services.repo.upsertOpsSettings({
      promptAuditRetentionDays: 90,
      updatedBy: orgAdmin.email,
    });
    const oldTs = new Date(Date.now() - 120 * 86_400_000).toISOString();
    const freshTs = new Date().toISOString();
    await built.services.repo.insertSocAuditEvent({
      auditId: 'soc-expired-120d',
      requestId: 'req-expired-120d',
      traceId: 'aaaa1111bbbb2222cccc3333dddd4444',
      eventTs: oldTs,
      userEmail: 'old@enterprise.local',
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      servedModel: 'gemini-4-hydrogen',
      modelArmorVerdict: 'MASKED',
      detectedFindings: ['EMAIL_ADDRESS'],
      redactedPromptJson: '[]',
      redactedResponseText: '[REDACTED]',
      clientIpHash: null,
    });
    await built.services.repo.insertSocAuditEvent({
      auditId: 'soc-fresh-today',
      requestId: 'req-fresh-today',
      traceId: 'eeee5555ffff6666aaaa7777bbbb8888',
      eventTs: freshTs,
      userEmail: 'fresh@enterprise.local',
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      servedModel: 'gemini-4-hydrogen',
      modelArmorVerdict: 'PASS',
      detectedFindings: [],
      redactedPromptJson: '[]',
      redactedResponseText: 'ok',
      clientIpHash: null,
    });

    const retentionRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/logs/soc/enforce-retention',
      headers: { cookie: adminCookie },
    });
    expect(retentionRes.statusCode).toBe(200);
    expect(retentionRes.json().retentionDays).toBe(90);
    expect(retentionRes.json().deletedRows).toBeGreaterThanOrEqual(1);

    expect(await built.services.repo.getSocAuditEventById('soc-expired-120d')).toBeNull();
    expect(await built.services.repo.getSocAuditEventById('soc-fresh-today')).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // (h) BudgetEngine Redis sync for MCP/per-request caps, model fallback_model_ids,
  //     ops settings runaway/min_client_version, and Model Armor health probe
  // -------------------------------------------------------------------------
  it('(h) syncs MCP/request caps, model fallback_model_ids, ops runaway/min_client_version to Redis and probes Model Armor health', async () => {
    setTempEnv('MODEL_ARMOR_TEMPLATE_ID', 'projects/demo-proj/locations/asia-southeast1/templates/sdp-v1');
    setTempEnv('MODEL_ARMOR_LOCATION', 'asia-southeast1');
    setTempEnv('MODEL_ARMOR_HEALTH_ACCESS_TOKEN', 'test-adc-token');

    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave2-redis-sync-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // 1. Policy MCP & per-request cap Redis sync
    const polRes = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/budgets/team/${SEED_TEAM_IDS.paymentsCore}`,
      headers: { cookie: adminCookie },
      payload: {
        monthlyUsdLimit: 3000,
        allowedMcpServers: ['github-mcp', 'linear-mcp'],
        blockedMcpServers: ['evil-mcp'],
        blockedTools: ['run_shell'],
        maxToolSchemaEstTokens: 8000,
        maxInputTokensPerRequest: 100000,
        maxCostUsdPerRequest: 2.25,
      },
    });
    expect(polRes.statusCode).toBe(200);
    const teamHash = hashes.get(`agy:policy:team:${SEED_TEAM_IDS.paymentsCore}`);
    expect(teamHash).toBeTruthy();
    expect(JSON.parse(teamHash!.allowed_mcp_servers)).toEqual(['github-mcp', 'linear-mcp']);
    expect(JSON.parse(teamHash!.blocked_mcp_servers)).toEqual(['evil-mcp']);
    expect(JSON.parse(teamHash!.blocked_tools)).toEqual(['run_shell']);
    expect(teamHash!.max_tool_schema_est_tokens).toBe('8000');
    expect(teamHash!.max_input_tokens_per_request).toBe('100000');
    expect(teamHash!.max_cost_usd_per_request).toBe('2.25');

    // 2. Model fallbackModelIds persistence & Redis sync
    const patchModelRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/models/gemini-4-argon',
      headers: { cookie: adminCookie },
      payload: {
        fallbackModelIds: ['gemini-4-hydrogen', 'gemini-4-argon'], // self-ref stripped
      },
    });
    expect(patchModelRes.statusCode).toBe(200);
    const updatedModel = patchModelRes.json() as ModelCatalogEntry;
    expect(updatedModel.fallbackModelIds).toEqual(['gemini-4-hydrogen']);
    const modelHash = hashes.get('agy:model:gemini-4-argon');
    expect(JSON.parse(modelHash!.fallback_model_ids)).toEqual(['gemini-4-hydrogen']);

    // 3. Ops settings runaway_hourly_usd_threshold & min_client_version Redis sync
    const opsRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        runawayHourlyUsdThreshold: 22.5,
        minClientVersion: '1.2.0',
      },
    });
    expect(opsRes.statusCode).toBe(200);
    const opsHash = hashes.get('agy:ops:settings');
    expect(opsHash!.runaway_hourly_usd_threshold).toBe('22.5');
    expect(opsHash!.min_client_version).toBe('1.2.0');

    // 4. Health summary live Model Armor SDP template probe
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('modelarmor.asia-southeast1.rep.googleapis.com')) {
        return new Response(JSON.stringify({ name: 'projects/demo-proj/locations/asia-southeast1/templates/sdp-v1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    });

    const healthRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary?force=true',
      headers: { cookie: adminCookie },
    });
    expect(healthRes.statusCode).toBe(200);
    const components = healthRes.json().components as Array<{
      id: string;
      status: string;
      detail: string;
    }>;
    const armorComp = components.find((c) => c.id === 'model_armor');
    expect(armorComp).toBeTruthy();
    expect(armorComp!.status).toBe('healthy');
    expect(armorComp!.detail).toContain('asia-southeast1');
  });
});
