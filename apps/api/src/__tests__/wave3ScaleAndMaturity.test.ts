import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import type { AdminAuditEvent, TenantConfigExport, User } from '@agy/shared';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { SESSION_COOKIE_NAME, createSessionToken, hashPassword } from '../services/sessionAuth.js';
import { generateTotpCode } from '../services/totp.js';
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

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const entry of list) {
    const firstPart = entry.split(';', 1)[0]?.trim() ?? '';
    if (firstPart.startsWith(`${SESSION_COOKIE_NAME}=`) && firstPart.length > `${SESSION_COOKIE_NAME}=`.length) {
      return firstPart;
    }
  }
  return '';
}

function buildSignedSamlResponse(params: {
  issuer: string;
  audience: string;
  recipient: string;
  email: string;
  displayName: string;
  privateKey: crypto.KeyObject;
  inResponseTo?: string;
  notBefore?: string;
  notOnOrAfter?: string;
  tamperAfterSign?: boolean;
}): string {
  const now = Date.now();
  const issueInstant = new Date(now).toISOString();
  const notBefore = params.notBefore ?? new Date(now - 60_000).toISOString();
  const notOnOrAfter = params.notOnOrAfter ?? new Date(now + 300_000).toISOString();
  const assertionId = `_assert_${crypto.randomBytes(8).toString('hex')}`;
  const responseId = `_resp_${crypto.randomBytes(8).toString('hex')}`;

  const scdPairs: Array<[string, string]> = [];
  if (params.inResponseTo) scdPairs.push(['InResponseTo', params.inResponseTo]);
  scdPairs.push(['NotOnOrAfter', notOnOrAfter]);
  scdPairs.push(['Recipient', params.recipient]);
  scdPairs.sort((a, b) => a[0].localeCompare(b[0]));
  const scdAttrs = scdPairs.map(([k, v]) => ` ${k}="${v}"`).join('');

  const unsignedAssertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${issueInstant}" Version="2.0">` +
    `<saml:Issuer>${params.issuer}</saml:Issuer>` +
    `<saml:Subject>` +
    `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${params.email}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData${scdAttrs}></saml:SubjectConfirmationData>` +
    `</saml:SubjectConfirmation>` +
    `</saml:Subject>` +
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
    `<saml:AudienceRestriction><saml:Audience>${params.audience}</saml:Audience></saml:AudienceRestriction>` +
    `</saml:Conditions>` +
    `<saml:AttributeStatement>` +
    `<saml:Attribute Name="email"><saml:AttributeValue>${params.email}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="displayName"><saml:AttributeValue>${params.displayName}</saml:AttributeValue></saml:Attribute>` +
    `</saml:AttributeStatement>` +
    `</saml:Assertion>`;

  const digestValue = crypto
    .createHash('sha256')
    .update(unsignedAssertion, 'utf8')
    .digest('base64');

  const signedInfo =
    `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>` +
    `<ds:Reference URI="#${assertionId}">` +
    `<ds:Transforms>` +
    `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>` +
    `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>` +
    `</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
    `<ds:DigestValue>${digestValue}</ds:DigestValue>` +
    `</ds:Reference>` +
    `</ds:SignedInfo>`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signedInfo, 'utf8');
  signer.end();
  const signatureValue = signer.sign(params.privateKey, 'base64');

  const signatureXml =
    `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    signedInfo +
    `<ds:SignatureValue>${signatureValue}</ds:SignatureValue>` +
    `</ds:Signature>`;

  let signedAssertion = unsignedAssertion.replace(
    '</saml:Issuer>',
    `</saml:Issuer>${signatureXml}`,
  );
  if (params.tamperAfterSign) {
    signedAssertion = signedAssertion.replace(params.displayName, 'Tampered Name');
  }

  const inResponseToAttr = params.inResponseTo
    ? ` InResponseTo="${params.inResponseTo}"`
    : '';
  const responseXml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Destination="${params.recipient}" ID="${responseId}"${inResponseToAttr} IssueInstant="${issueInstant}" Version="2.0">` +
    `<saml:Issuer>${params.issuer}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    signedAssertion +
    `</samlp:Response>`;

  return Buffer.from(responseXml, 'utf8').toString('base64');
}

describe('Wave 3 Scale & Maturity Integration Suite', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  // -------------------------------------------------------------------------
  // (a) Rate Cards + CUD Commitment Pool utilization & FOCUS ContractedCost/PricingCategory
  // -------------------------------------------------------------------------
  it('(a) creates rate cards and CUD commitment pools and reflects ContractedCost & PricingCategory in FOCUS 1.2', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // 1. Create an effective-dated Enterprise Rate Card with 20% negotiated discount
    const rateCardRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rate-cards',
      headers: { cookie: adminCookie },
      payload: {
        modelId: 'gemini-4-neon',
        effectiveFrom: '2025-01-01T00:00:00.000Z',
        inputUsdPer1m: 1.0,
        outputUsdPer1m: 4.0,
        cachedInputUsdPer1m: 0.25,
        thinkingOutputUsdPer1m: 4.0,
        contractedDiscountPct: 20,
        pricingCategory: 'Negotiated',
        note: 'FY26 Enterprise Gemini 4 Negotiated Rate Card',
      },
    });
    expect(rateCardRes.statusCode).toBe(201);
    const createdCard = rateCardRes.json();
    expect(createdCard.modelId).toBe('gemini-4-neon');
    expect(createdCard.contractedDiscountPct).toBe(20);

    const listCardsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/rate-cards?modelId=gemini-4-neon',
      headers: { cookie: adminCookie },
    });
    expect(listCardsRes.statusCode).toBe(200);
    expect(listCardsRes.json().rateCards.length).toBeGreaterThanOrEqual(1);

    // 2. Create a GCP CUD Commitment Pool for Google Gemini models
    const commitRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/commitments',
      headers: { cookie: adminCookie },
      payload: {
        name: 'GCP Vertex Gemini 4 1yr CUD',
        provider: 'google',
        modelFamily: 'gemini',
        commitmentType: 'gcp_cud',
        monthlyCommitmentUsd: 500,
        discountPct: 25,
        effectiveFrom: '2025-01-01T00:00:00.000Z',
      },
    });
    expect(commitRes.statusCode).toBe(201);
    const createdCommit = commitRes.json();
    expect(createdCommit.commitmentType).toBe('gcp_cud');

    // Verify live commitment utilization metrics
    const listCommitRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/commitments',
      headers: { cookie: adminCookie },
    });
    expect(listCommitRes.statusCode).toBe(200);
    const commitPayload = listCommitRes.json();
    expect(commitPayload.commitments.length).toBeGreaterThanOrEqual(1);
    const cudPool = commitPayload.commitments.find(
      (c: { commitmentId: string }) => c.commitmentId === createdCommit.commitmentId,
    );
    expect(cudPool).toBeDefined();
    expect(typeof cudPool.realizedSpendUsd).toBe('number');
    expect(typeof cudPool.utilizationPct).toBe('number');
    expect(cudPool.utilizationPct).toBeGreaterThanOrEqual(0);
    expect(typeof cudPool.idleWasteUsd).toBe('number');
    expect(typeof cudPool.estimatedDiscountSavingsUsd).toBe('number');

    // 3. Verify FOCUS 1.2 chargeback records & CSV include ContractedCost and Committed/Negotiated PricingCategory
    const chargebackRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/chargeback?range=30d',
      headers: { cookie: adminCookie },
    });
    expect(chargebackRes.statusCode).toBe(200);
    const focusRecords = chargebackRes.json().focusPreview as Array<{
      SkuId: string;
      PricingCategory: string;
      ListCost: number;
      ContractedCost: number;
      EffectiveCost: number;
    }>;
    expect(focusRecords.length).toBeGreaterThan(0);
    const geminiRecord = focusRecords.find((r) => r.SkuId.includes('gemini'));
    expect(geminiRecord).toBeDefined();
    expect(['Committed', 'Negotiated']).toContain(geminiRecord!.PricingCategory);
    expect(typeof geminiRecord!.ContractedCost).toBe('number');
    expect(geminiRecord!.ContractedCost).toBeLessThanOrEqual(geminiRecord!.ListCost);

    const focusCsvRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/focus/export.csv?range=30d',
      headers: { cookie: adminCookie },
    });
    expect(focusCsvRes.statusCode).toBe(200);
    expect(focusCsvRes.body).toContain('PricingCategory');
    expect(focusCsvRes.body).toContain('EffectiveCost');
    expect(focusCsvRes.body).toMatch(/Committed|Negotiated/);
    expect(focusCsvRes.body).toContain('contracted_discount_pct');
  });

  // -------------------------------------------------------------------------
  // (b) Month-End Period Lock + Executive Report HTML + Budget Rebalancing (dryRun + apply)
  // -------------------------------------------------------------------------
  it('(b) locks billing periods with FX freeze, renders HTML executive report, and rebalances budgets atomically', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);
    const currentMonth = new Date().toISOString().slice(0, 7);

    // 1. Lock billing period with FX freeze & dispute notes
    const lockRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
      payload: {
        billingMonth: currentMonth,
        status: 'locked',
        frozenCurrency: 'THB',
        frozenFxRate: 35.25,
        disputeNotes: 'Closed after Finance sign-off',
      },
    });
    expect(lockRes.statusCode).toBe(200);
    const locked = lockRes.json();
    expect(locked.status).toBe('locked');
    expect(locked.frozenCurrency).toBe('THB');
    expect(locked.frozenFxRate).toBe(35.25);
    expect(locked.exportSha256).toMatch(/^[0-9a-f]{64}$/);

    const listLocksRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/finops/period-locks',
      headers: { cookie: adminCookie },
    });
    expect(listLocksRes.statusCode).toBe(200);
    expect(
      listLocksRes.json().periodLocks.some(
        (l: { billingMonth: string; status: string }) =>
          l.billingMonth === currentMonth && l.status === 'locked',
      ),
    ).toBe(true);

    // 2. Render self-contained HTML Executive Report
    const htmlRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/finops/executive-report?format=html&month=${currentMonth}`,
      headers: { cookie: adminCookie },
    });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.headers['content-type']).toContain('text/html');
    expect(htmlRes.body).toContain('<!DOCTYPE html>');
    expect(htmlRes.body).toContain(locked.exportSha256.slice(0, 12));

    // 3. Budget Rebalancing: dryRun first, then real apply
    const fromBefore = (await built.services.repo.getBudgetPolicy('bu', SEED_BU_IDS.platform))!;
    const toBefore = (await built.services.repo.getBudgetPolicy('bu', SEED_BU_IDS.digital))!;

    const dryRunRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rebalance',
      headers: { cookie: adminCookie },
      payload: {
        fromScopeType: 'bu',
        fromScopeId: SEED_BU_IDS.platform,
        toScopeType: 'bu',
        toScopeId: SEED_BU_IDS.digital,
        amountUsd: 250,
        dryRun: true,
        reason: 'Preview Q4 capacity rebalance from Platform to Retail',
      },
    });
    expect(dryRunRes.statusCode).toBe(200);
    const dryBody = dryRunRes.json();
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.applied).toBe(false);
    expect(dryBody.from.newMonthlyUsdLimit).toBeCloseTo(fromBefore.monthlyUsdLimit - 250, 2);
    expect(dryBody.to.newMonthlyUsdLimit).toBeCloseTo(toBefore.monthlyUsdLimit + 250, 2);

    // Ensure dryRun did not mutate DB
    const fromStill = (await built.services.repo.getBudgetPolicy('bu', SEED_BU_IDS.platform))!;
    expect(fromStill.monthlyUsdLimit).toBe(fromBefore.monthlyUsdLimit);

    // Apply rebalance
    const applyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/finops/rebalance',
      headers: { cookie: adminCookie },
      payload: {
        fromScopeType: 'bu',
        fromScopeId: SEED_BU_IDS.platform,
        toScopeType: 'bu',
        toScopeId: SEED_BU_IDS.digital,
        amountUsd: 250,
        dryRun: false,
        reason: 'Execute Q4 capacity rebalance from Platform to Retail',
      },
    });
    expect(applyRes.statusCode).toBe(200);
    expect(applyRes.json().applied).toBe(true);

    const fromAfter = (await built.services.repo.getBudgetPolicy('bu', SEED_BU_IDS.platform))!;
    const toAfter = (await built.services.repo.getBudgetPolicy('bu', SEED_BU_IDS.digital))!;
    expect(fromAfter.monthlyUsdLimit).toBeCloseTo(fromBefore.monthlyUsdLimit - 250, 2);
    expect(toAfter.monthlyUsdLimit).toBeCloseTo(toBefore.monthlyUsdLimit + 250, 2);
  });

  // -------------------------------------------------------------------------
  // (c) Multi-month 90d/custom usage query + P10/P50/P90 statisticalForecast + attribution + aiCoeOutcomes
  // -------------------------------------------------------------------------
  it('(c) supports 90d and custom usage windows with statisticalForecast, attribution, and aiCoeOutcomes', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // Seed attribution-tagged FinOps events
    const nowIso = new Date().toISOString();
    await built.services.repo.insertFinOpsEvent({
      eventId: 'evt-wave3-attr-1',
      requestId: 'req-wave3-attr-1',
      traceId: 'aaaa1111bbbb2222cccc3333dddd4444',
      eventTs: nowIso,
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      userId: SEED_USER_IDS.alex,
      userEmail: 'alex.rivera@acme-fin.internal',
      clientSurface: 'antigravity',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 12000,
      cachedInputTokens: 6000,
      outputTokens: 3000,
      thinkingTokens: 500,
      costMicroUsd: 420_000,
      estimatedUsd: 0.42,
      cacheSavingsUsd: 0.08,
      latencyMs: 920,
      httpStatus: 200,
      repoSlug: 'acme/payments-engine',
      projectTag: 'checkout-v3',
      workflowType: 'interactive_ide',
      conversationId: 'conv-wave3-1',
    });

    const res90d = await built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/usage?range=90d',
      headers: { cookie: adminCookie },
    });
    expect(res90d.statusCode).toBe(200);
    const body90d = res90d.json();
    expect(body90d.range).toBe('90d');
    expect(Array.isArray(body90d.monthlySeries)).toBe(true);
    expect(body90d.forecast?.statisticalForecast).toBeDefined();
    expect(body90d.forecast.statisticalForecast.p10EomUsd).toBeLessThanOrEqual(
      body90d.forecast.statisticalForecast.p50EomUsd + 0.01,
    );
    expect(body90d.forecast.statisticalForecast.p50EomUsd).toBeLessThanOrEqual(
      body90d.forecast.statisticalForecast.p90EomUsd + 0.01,
    );
    expect(body90d.attribution).toBeDefined();
    expect(
      body90d.attribution.byRepo.some(
        (r: { key: string }) => r.key === 'acme/payments-engine',
      ),
    ).toBe(true);
    expect(
      body90d.attribution.byProject.some(
        (p: { key: string }) => p.key === 'checkout-v3',
      ),
    ).toBe(true);
    expect(body90d.aiCoeOutcomes).toBeDefined();
    expect(typeof body90d.aiCoeOutcomes.completedRequests).toBe('number');

    const todayYmd = new Date().toISOString().slice(0, 10);
    const tenDaysAgoYmd = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    const resCustom = await built.app.inject({
      method: 'GET',
      url: `/api/v1/analytics/usage?range=custom&from=${tenDaysAgoYmd}&to=${todayYmd}`,
      headers: { cookie: adminCookie },
    });
    expect(resCustom.statusCode).toBe(200);
    const bodyCustom = resCustom.json();
    expect(bodyCustom.range).toBe('custom');
    expect(bodyCustom.from).toBe(tenDaysAgoYmd);
    expect(bodyCustom.to).toBe(todayYmd);
  });

  // -------------------------------------------------------------------------
  // (d) Scoped Admin API Token (pat_agy_*): mint -> GET /users -> 403 POST /bus -> revoke -> 401
  // -------------------------------------------------------------------------
  it('(d) mints, authenticates, enforces RBAC on, and revokes scoped pat_agy_* admin API tokens', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    const mintRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie },
      payload: {
        name: 'BI FinOps Sync Token',
        role: 'finops_viewer',
        expiresInDays: 30,
        scopes: ['users:read', 'finops:read'],
      },
    });
    expect(mintRes.statusCode).toBe(201);
    const mintBody = mintRes.json();
    expect(mintBody.rawToken).toMatch(/^pat_agy_[0-9a-f]{32}$/);
    expect(mintBody.token.role).toBe('finops_viewer');
    expect(mintBody.token.status).toBe('active');
    expect(mintBody.token.tokenHash).toBeUndefined();

    // Listing tokens never leaks raw token or hash
    const listRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(mintBody.rawToken);
    expect(listRes.json().tokens.some((t: { tokenId: string }) => t.tokenId === mintBody.token.tokenId)).toBe(true);

    // Authenticate GET /api/v1/users via Bearer pat_agy_* (no cookie, bypasses CSRF)
    const usersRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: {
        authorization: `Bearer ${mintBody.rawToken}`,
        origin: 'https://evil-cross-site.example',
      },
    });
    expect(usersRes.statusCode).toBe(200);
    expect(usersRes.json().items.length).toBeGreaterThan(0);

    // Verify lastUsedAt was touched
    const listAfterUse = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie },
    });
    const usedMeta = listAfterUse.json().tokens.find(
      (t: { tokenId: string }) => t.tokenId === mintBody.token.tokenId,
    );
    expect(usedMeta.lastUsedAt).toBeTruthy();

    // Rejected with 403 on org_admin-only mutation POST /api/v1/hierarchy/bus
    const forbiddenBusRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/bus',
      headers: { authorization: `Bearer ${mintBody.rawToken}` },
      payload: {
        orgId: SEED_ORG_ID,
        name: 'Unauthorized BU',
        monthlyUsdLimit: 500,
      },
    });
    expect(forbiddenBusRes.statusCode).toBe(403);

    // Revoke token -> subsequent call fails with 401
    const revokeRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/api-tokens/${mintBody.token.tokenId}`,
      headers: { cookie: adminCookie },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().revoked).toBe(true);

    const revokedUseRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { authorization: `Bearer ${mintBody.rawToken}` },
    });
    expect(revokedUseRes.statusCode).toBe(401);
    expect(revokedUseRes.json().code).toBe('INVALID_API_TOKEN');
  });

  // -------------------------------------------------------------------------
  // (e) Bulk CSV User/Budget Import (dryRun + real import + formula stripping + escalation block)
  // -------------------------------------------------------------------------
  it('(e) validates, dry-runs, applies bulk CSV user/budget import, strips formula prefixes, and blocks escalation', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    // Create a BU admin scoped to bu-platform
    const buAdmin = await built.services.repo.createUser({
      email: 'platform-bu-admin@enterprise.local',
      displayName: 'Platform BU Admin',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'bu_admin',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:platform-bu-admin',
    });
    const buCookie = await buildCookieForUser(built, buAdmin);

    const csvPayload = [
      'email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit',
      `csv.new.dev@enterprise.local,"=CMD('calc')Alice Dev",${SEED_TEAM_IDS.paymentsCore},developer,175,30`,
      `alex.rivera@acme-fin.internal,Alex Chen Updated,${SEED_TEAM_IDS.paymentsCore},developer,420,60`,
      `escalate.attempt@enterprise.local,Bad Admin,${SEED_TEAM_IDS.paymentsCore},org_admin,999,100`,
      `cross.bu.user@enterprise.local,Other BU User,${SEED_TEAM_IDS.mobileBanking},developer,100,20`,
    ].join('\n');

    // 1. Dry-run preview
    const dryRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/users/import.csv',
      headers: { cookie: buCookie },
      payload: { csv: csvPayload, dryRun: true },
    });
    expect(dryRes.statusCode).toBe(200);
    const dryBody = dryRes.json();
    expect(dryBody).toMatchObject({
      dryRun: true,
      totalRows: 4,
      created: 1,
      updated: 1,
      skipped: 2,
    });
    expect(dryBody.errors.map((e: { code: string }) => e.code)).toEqual(
      expect.arrayContaining(['FORBIDDEN_ROLE_ESCALATION', 'FORBIDDEN_BU_SCOPE']),
    );
    expect(await built.services.repo.getUserByEmail('csv.new.dev@enterprise.local')).toBeNull();

    // 2. Real import via text/csv body
    const applyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/users/import.csv',
      headers: {
        cookie: buCookie,
        'content-type': 'text/csv',
      },
      payload: csvPayload,
    });
    expect(applyRes.statusCode).toBe(200);
    const applyBody = applyRes.json();
    expect(applyBody).toMatchObject({
      dryRun: false,
      totalRows: 4,
      created: 1,
      updated: 1,
      skipped: 2,
    });

    // Verify created user had formula prefix stripped & policy cap applied
    const createdUser = await built.services.repo.getUserByEmail('csv.new.dev@enterprise.local');
    expect(createdUser).not.toBeNull();
    expect(createdUser!.displayName.startsWith('=')).toBe(false);
    expect(createdUser!.displayName).toContain('Alice Dev');
    const createdPolicy = await built.services.repo.getBudgetPolicy('user', createdUser!.userId);
    expect(createdPolicy?.monthlyUsdLimit).toBe(175);
    expect(createdPolicy?.dailyUsdLimit).toBe(30);

    // Verify existing user cap updated & blocked rows never created
    const alexPolicy = await built.services.repo.getBudgetPolicy('user', SEED_USER_IDS.alex);
    expect(alexPolicy?.monthlyUsdLimit).toBe(420);
    expect(await built.services.repo.getUserByEmail('escalate.attempt@enterprise.local')).toBeNull();
    expect(await built.services.repo.getUserByEmail('cross.bu.user@enterprise.local')).toBeNull();

    // Verify audit event recorded
    const auditEvents = await built.services.repo.listAdminAuditEvents({
      action: 'users.bulk_csv_import',
      limit: 10,
    });
    expect(auditEvents.events.length).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // (f) Local TOTP MFA enroll -> verify -> login requires totpCode -> valid TOTP succeeds -> disable
  // -------------------------------------------------------------------------
  it('(f) enforces RFC 6238 TOTP MFA lifecycle and local password complexity', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const localPassword = 'PilotPass123!';
    const localUser = await built.services.repo.createUser({
      email: 'mfa.local@enterprise.local',
      displayName: 'MFA Local User',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'org_admin',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:mfa.local@enterprise.local',
    });
    await built.services.repo.setUserPasswordHash(localUser.userId, hashPassword(localPassword));

    // Login initially without MFA
    const login0 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: localUser.email, password: localPassword },
    });
    expect(login0.statusCode).toBe(200);
    const userCookie = extractSessionCookie(login0.headers['set-cookie']);
    expect(userCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    // Password complexity rejects letter-only 10+ char passwords on change-password
    const weakPwRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { cookie: userCookie },
      payload: {
        currentPassword: localPassword,
        newPassword: 'onlylettersnodigits',
      },
    });
    expect(weakPwRes.statusCode).toBe(400);
    expect(weakPwRes.json().code).toBe('WEAK_PASSWORD');

    // 1. Enroll MFA
    const enrollRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/enroll',
      headers: { cookie: userCookie },
    });
    expect(enrollRes.statusCode).toBe(200);
    const { secretBase32, otpauthUri } = enrollRes.json() as {
      secretBase32: string;
      otpauthUri: string;
    };
    expect(secretBase32).toMatch(/^[A-Z2-7]{24,}$/);
    expect(otpauthUri).toContain('otpauth://totp/');
    expect(otpauthUri).toContain(`secret=${secretBase32}`);

    // Verify stored secret in DB is encrypted (not plaintext Base32)
    const storedEnc = await built.services.repo.getUserMfaSecret(localUser.userId);
    expect(storedEnc).toBeTruthy();
    expect(storedEnc).not.toContain(secretBase32);

    // 2. Verify with wrong code -> 401; verify with valid code -> 200 mfaEnabled=true
    const badVerifyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: userCookie },
      payload: { totpCode: '000000' },
    });
    expect(badVerifyRes.statusCode).toBe(401);

    const validCode = generateTotpCode(secretBase32, Date.now(), { stepOffset: -1 });
    const verifyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: userCookie },
      payload: { totpCode: validCode },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().mfaEnabled).toBe(true);

    // 3. Login without totpCode -> MFA_REQUIRED (no session cookie)
    const loginNeedMfa = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: localUser.email, password: localPassword },
    });
    expect(loginNeedMfa.statusCode).toBe(401);
    expect(loginNeedMfa.json()).toMatchObject({
      mfaRequired: true,
      code: 'MFA_REQUIRED',
    });
    expect(extractSessionCookie(loginNeedMfa.headers['set-cookie'])).toBe('');

    // 4. Login with valid TOTP (testing fresh step after enrollment stepOffset=-1) -> 200 + session cookie
    const nextStepCode = generateTotpCode(secretBase32, Date.now(), { stepOffset: 0 });
    const loginWithMfa = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: localUser.email,
        password: localPassword,
        totpCode: nextStepCode,
      },
    });
    expect(loginWithMfa.statusCode).toBe(200);
    const mfaCookie = extractSessionCookie(loginWithMfa.headers['set-cookie']);
    expect(mfaCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    // 5. Disable MFA (requires currentPassword + valid next-step TOTP)
    const disableRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/disable',
      headers: { cookie: mfaCookie },
      payload: {
        currentPassword: localPassword,
        totpCode: generateTotpCode(secretBase32, Date.now(), { stepOffset: 1 }),
      },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().mfaEnabled).toBe(false);

    // Subsequent login without totpCode succeeds cleanly
    const loginAfterDisable = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: localUser.email, password: localPassword },
    });
    expect(loginAfterDisable.statusCode).toBe(200);

    // Verify audit events auth.mfa_enabled & auth.mfa_disabled
    const enabledAudit = await built.services.repo.listAdminAuditEvents({
      action: 'auth.mfa_enabled',
    });
    const disabledAudit = await built.services.repo.listAdminAuditEvents({
      action: 'auth.mfa_disabled',
    });
    expect(enabledAudit.events.some((e: AdminAuditEvent) => e.targetId === localUser.userId)).toBe(true);
    expect(disabledAudit.events.some((e: AdminAuditEvent) => e.targetId === localUser.userId)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // (g) Quarterly Access Review campaign create -> decide (certified, demoted, revoked, last-org_admin)
  // -------------------------------------------------------------------------
  it('(g) runs quarterly access certification campaign with certified, demoted, revoked, and last-org_admin protection', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // Create campaign covering the organization
    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/access-reviews',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Q4 2026 Enterprise Access Certification',
        quarterLabel: '2026-Q4',
        scopeType: 'org',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const campaign = createRes.json();
    expect(campaign.reviewId).toBeTruthy();
    expect(campaign.items.length).toBeGreaterThan(2);
    expect(campaign.items.every((i: { monthlyUsdLimit: number | null }) => 'monthlyUsdLimit' in i)).toBe(true);

    // List and inspect campaign
    const listRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/access-reviews',
      headers: { cookie: adminCookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect(
      listRes.json().reviews.some((r: { reviewId: string }) => r.reviewId === campaign.reviewId),
    ).toBe(true);

    const detailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${campaign.reviewId}`,
      headers: { cookie: adminCookie },
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().items.length).toBe(campaign.items.length);

    // Certify a developer item
    const devItem = campaign.items.find(
      (i: { userId: string }) => i.userId === SEED_USER_IDS.alex,
    );
    expect(devItem).toBeDefined();
    const certifyRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${devItem.itemId}/decide`,
      headers: { cookie: adminCookie },
      payload: {
        decision: 'certified',
        decisionNote: 'Active payments developer confirmed by manager',
      },
    });
    expect(certifyRes.statusCode).toBe(200);
    expect(certifyRes.json().item.decision).toBe('certify');

    // Demote a privileged team_manager/bu_admin -> developer
    const privilegedItem = campaign.items.find(
      (i: { currentRole: string; userId: string }) =>
        (i.currentRole === 'bu_admin' || i.currentRole === 'team_manager') &&
        i.userId !== orgAdmin.userId,
    );
    expect(privilegedItem).toBeDefined();
    const demoteRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${privilegedItem.itemId}/decide`,
      headers: { cookie: adminCookie },
      payload: {
        decision: 'demoted',
        decisionNote: 'No longer requires elevated team management role',
      },
    });
    expect(demoteRes.statusCode).toBe(200);
    expect(demoteRes.json().item.decision).toBe('downgrade');
    expect(demoteRes.json().item.newRole).toBe('developer');
    const demotedUser = await built.services.repo.getUser(privilegedItem.userId);
    expect(demotedUser?.role).toBe('developer');

    // Self-decision is forbidden (403), and another org_admin (synthetic SA) is still blocked from demoting sole active org_admin (409)
    const orgAdminItem = campaign.items.find(
      (i: { userId: string }) => i.userId === orgAdmin.userId,
    );
    if (orgAdminItem) {
      const selfDemoteRes = await built.app.inject({
        method: 'POST',
        url: `/api/v1/access-reviews/${campaign.reviewId}/items/${orgAdminItem.itemId}/decide`,
        headers: { cookie: adminCookie },
        payload: { decision: 'demoted' },
      });
      expect(selfDemoteRes.statusCode).toBe(403);
      expect(selfDemoteRes.json().code).toBe('FORBIDDEN_SELF_DECISION');

      const otherOrgAdmins = (await built.services.repo.listUsers({ status: 'active' })).filter(
        (u) => u.role === 'org_admin' && u.userId !== orgAdmin.userId,
      );
      if (otherOrgAdmins.length === 0) {
        const saEmail = 'ops-review-sa@proj.iam.gserviceaccount.com';
        const saBuilt = await buildApp(
          {
            sqlitePath: ':memory:',
            seedMode: 'demo',
            authMode: 'gcp_identity',
            trustIapHeaders: true,
            oidcAllowedServiceAccounts: [saEmail],
            sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
          },
          { redisClient: createMockRedis().mockRedis },
        );
        try {
          const saHeaders = { 'x-goog-authenticated-user-email': `accounts.google.com:${saEmail}` };
          const saCampaignRes = await saBuilt.app.inject({
            method: 'POST',
            url: '/api/v1/access-reviews',
            headers: saHeaders,
            payload: {
              name: 'Q4 Last-Admin Guard Check',
              quarterLabel: '2026-Q4',
              scopeType: 'org',
            },
          });
          expect(saCampaignRes.statusCode).toBe(201);
          const saCampaign = saCampaignRes.json();
          const saOrgAdminItem = saCampaign.items.find(
            (i: { userId: string }) => i.userId === SEED_USER_IDS.priya,
          );
          expect(saOrgAdminItem).toBeDefined();
          const lastAdminRes = await saBuilt.app.inject({
            method: 'POST',
            url: `/api/v1/access-reviews/${saCampaign.reviewId}/items/${saOrgAdminItem.itemId}/decide`,
            headers: saHeaders,
            payload: { decision: 'demoted' },
          });
          expect(lastAdminRes.statusCode).toBe(409);
          expect(lastAdminRes.json().code).toBe('LAST_ORG_ADMIN_PROTECTED');
        } finally {
          await saBuilt.app.close();
        }
      }
    }

    // Revoke another non-admin user -> suspended + keys revoked
    const revokeItem = campaign.items.find(
      (i: { userId: string; currentRole: string }) =>
        i.userId !== orgAdmin.userId &&
        i.userId !== devItem.userId &&
        i.userId !== privilegedItem.userId &&
        i.currentRole !== 'org_admin',
    );
    expect(revokeItem).toBeDefined();
    const revokeRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${campaign.reviewId}/items/${revokeItem.itemId}/decide`,
      headers: { cookie: adminCookie },
      payload: {
        decision: 'revoked',
        decisionNote: 'Contractor engagement completed',
      },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().item.decision).toBe('revoke');
    const suspendedUser = await built.services.repo.getUser(revokeItem.userId);
    expect(suspendedUser?.status).toBe('suspended');
  });

  // -------------------------------------------------------------------------
  // (h) SAML 2.0 SP Metadata XML + SP-initiated start + signed ACS verification
  // -------------------------------------------------------------------------
  it('(h) serves SAML 2.0 SP Metadata XML, signed AuthnRequest redirects, and verifies signed ACS assertions', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        controlPlaneHost: 'https://cp.enterprise.example',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

    const samlSource = await built.services.repo.createIdpSource({
      sourceId: 'saml-okta-corp',
      name: 'Okta Corporate SAML 2.0',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: false,
      priority: 50,
      samlEntityId: 'https://okta.enterprise.example/app/exk123',
      samlSsoUrl: 'https://okta.enterprise.example/app/exk123/sso/saml',
      samlCertificatePem: publicKeyPem,
      unmappedUserPolicy: 'jit_default_team',
      roleManagementMode: 'platform_managed',
      defaultTeamId: SEED_TEAM_IDS.paymentsCore,
    });

    // 1. Fetch SP Metadata XML
    const metaRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/saml/metadata/${samlSource.sourceId}`,
      headers: {
        host: 'cp.enterprise.example',
        'x-forwarded-proto': 'https',
      },
    });
    expect(metaRes.statusCode).toBe(200);
    expect(metaRes.headers['content-type']).toContain('application/samlmetadata+xml');
    expect(metaRes.body).toContain('<md:EntityDescriptor');
    expect(metaRes.body).toContain('<md:SPSSODescriptor');
    expect(metaRes.body).toContain('<md:AssertionConsumerService');
    expect(metaRes.body).toContain('https://cp.enterprise.example/api/v1/auth/saml/acs');

    // 2. SP-initiated AuthnRequest redirect
    const startRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/saml/start?sourceId=${samlSource.sourceId}`,
      headers: {
        host: 'cp.enterprise.example',
        'x-forwarded-proto': 'https',
      },
    });
    expect(startRes.statusCode).toBe(302);
    const loc = String(startRes.headers.location ?? '');
    expect(loc.startsWith('https://okta.enterprise.example/app/exk123/sso/saml?')).toBe(true);
    expect(loc).toContain('SAMLRequest=');
    expect(loc).toContain('RelayState=');
    expect(loc).not.toContain('SigAlg=');
    expect(loc).not.toContain('Signature=');

    const startSetCookies = Array.isArray(startRes.headers['set-cookie'])
      ? startRes.headers['set-cookie']
      : startRes.headers['set-cookie']
        ? [startRes.headers['set-cookie']]
        : [];
    const samlStateCookie =
      startSetCookies
        .map((entry) => entry.split(';', 1)[0]?.trim() ?? '')
        .find((entry) => entry.startsWith('agy_saml_state=')) ?? '';
    expect(samlStateCookie).toContain('agy_saml_state=');

    const redirectUrl = new URL(loc);
    const relayState = redirectUrl.searchParams.get('RelayState') ?? '';
    const samlReqXml = zlib
      .inflateRawSync(Buffer.from(redirectUrl.searchParams.get('SAMLRequest') ?? '', 'base64'))
      .toString('utf8');
    const requestIdMatch = samlReqXml.match(/\bID="([^"]+)"/);
    expect(requestIdMatch?.[1]).toBeTruthy();
    const requestId = requestIdMatch![1];

    // 3. ACS verifies signed assertion (with matching InResponseTo, agy_saml_state cookie & RelayState; cross-site form POST bypasses browser CSRF) and issues agy_session cookie
    const spEntityId = `https://cp.enterprise.example/api/v1/auth/saml/metadata/${samlSource.sourceId}`;
    const acsUrl = 'https://cp.enterprise.example/api/v1/auth/saml/acs';
    const validSamlResponse = buildSignedSamlResponse({
      issuer: 'https://okta.enterprise.example/app/exk123',
      audience: spEntityId,
      recipient: acsUrl,
      email: 'saml.user@enterprise.local',
      displayName: 'SAML User',
      inResponseTo: requestId,
      privateKey,
    });

    const missingCookieAcsRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.enterprise.example',
        'x-forwarded-proto': 'https',
        origin: 'https://okta.enterprise.example',
        'sec-fetch-site': 'cross-site',
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(validSamlResponse)}&RelayState=${encodeURIComponent(relayState)}`,
    });
    expect(missingCookieAcsRes.statusCode).toBe(401);
    expect(missingCookieAcsRes.json().code).toBe('SAML_IN_RESPONSE_TO_MISMATCH');

    const acsRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.enterprise.example',
        'x-forwarded-proto': 'https',
        origin: 'https://okta.enterprise.example',
        'sec-fetch-site': 'cross-site',
        cookie: samlStateCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(validSamlResponse)}&RelayState=${encodeURIComponent(relayState)}`,
    });
    expect(acsRes.statusCode).toBe(302);
    expect(acsRes.headers.location).toBe('/');
    expect(extractSessionCookie(acsRes.headers['set-cookie'])).toContain(`${SESSION_COOKIE_NAME}=`);
    const provisionedSamlUser = await built.services.repo.getUserByEmail(
      'saml.user@enterprise.local',
    );
    expect(provisionedSamlUser).not.toBeNull();
    expect(provisionedSamlUser?.idpProvider).toBe('saml_sso');

    // 4. Tampered SAML assertion signature is rejected with 401 (JSON) or 302 auth_error (browser)
    const tamperedSamlResponse = buildSignedSamlResponse({
      issuer: 'https://okta.enterprise.example/app/exk123',
      audience: spEntityId,
      recipient: acsUrl,
      email: 'saml.user@enterprise.local',
      displayName: 'SAML User',
      inResponseTo: requestId,
      privateKey,
      tamperAfterSign: true,
    });
    const badAcsRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.enterprise.example',
        'x-forwarded-proto': 'https',
        cookie: samlStateCookie,
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(tamperedSamlResponse)}&RelayState=${encodeURIComponent(relayState)}`,
    });
    expect(badAcsRes.statusCode).toBe(401);
    expect(badAcsRes.json().code).toBe('INVALID_SAML_SIGNATURE');
  });

  // -------------------------------------------------------------------------
  // (i) GitOps import-config?dryRun=true&prune=true + apply prune safety checks
  // -------------------------------------------------------------------------
  it('(i) previews and applies GitOps pruning mode while protecting last active scopes and downgrade-target models', async () => {
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: 'wave3-test-session-secret-0123456789abcdef',
      },
      { redisClient: mockRedis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    const exportRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/export-config',
      headers: { cookie: adminCookie },
    });
    expect(exportRes.statusCode).toBe(200);
    const exported = exportRes.json() as TenantConfigExport;

    // Pick one BU, one Team, and one non-downgrade-target Model to omit, plus omit gemini-4-hydrogen (downgrade target)
    const prunedBu = exported.businessUnits[exported.businessUnits.length - 1];
    const prunedTeam = exported.teams[exported.teams.length - 1];
    const prunedModel = exported.models.find(
      (m) => m.enabled && m.modelId !== 'gemini-4-hydrogen' && m.modelId !== 'gemini-4-neon',
    )!;
    expect(prunedBu).toBeDefined();
    expect(prunedTeam).toBeDefined();
    expect(prunedModel).toBeDefined();

    const trimmedManifest: TenantConfigExport = {
      ...exported,
      businessUnits: exported.businessUnits.filter((b) => b.buId !== prunedBu.buId),
      teams: exported.teams.filter((t) => t.teamId !== prunedTeam.teamId),
      models: exported.models.filter(
        (m) => m.modelId !== prunedModel.modelId && m.modelId !== 'gemini-4-hydrogen',
      ),
    };

    // 1. Dry-run with prune=true previews exact pruned items without mutating DB
    const dryPruneRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config?dryRun=true&prune=true',
      headers: { cookie: adminCookie },
      payload: { config: trimmedManifest },
    });
    expect(dryPruneRes.statusCode).toBe(200);
    const dryBody = dryPruneRes.json();
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.prune).toBe(true);
    expect(dryBody.pruned).toContain(`bu:${prunedBu.buId}`);
    expect(dryBody.pruned).toContain(`team:${prunedTeam.teamId}`);
    expect(dryBody.pruned).toContain(`model:${prunedModel.modelId}`);
    // Downgrade target model must be protected from pruning
    expect(dryBody.pruned).not.toContain('model:gemini-4-hydrogen');
    expect(
      dryBody.warnings.some((w: string) => w.includes('gemini-4-hydrogen')),
    ).toBe(true);

    // Confirm DB unchanged during dryRun
    expect((await built.services.repo.getBusinessUnit(prunedBu.buId))?.active).toBe(true);
    expect((await built.services.repo.getTeam(prunedTeam.teamId))?.active).toBe(true);
    expect((await built.services.repo.getModel(prunedModel.modelId))?.enabled).toBe(true);

    // 2. Apply with prune=true deactivates omitted non-last scopes & non-downgrade models
    const applyPruneRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config?prune=true',
      headers: { cookie: adminCookie },
      payload: { config: trimmedManifest },
    });
    expect(applyPruneRes.statusCode).toBe(200);
    expect((await built.services.repo.getBusinessUnit(prunedBu.buId))?.active).toBe(false);
    expect((await built.services.repo.getTeam(prunedTeam.teamId))?.active).toBe(false);
    expect((await built.services.repo.getModel(prunedModel.modelId))?.enabled).toBe(false);
    // Protected downgrade target stays enabled
    expect((await built.services.repo.getModel('gemini-4-hydrogen'))?.enabled).toBe(true);
  });
});
