import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { IdpSourceConfig, PortalMeResponse, ServiceAccount, User } from '@agy/shared';
import { buildApp, isRouteAllowedByPatScopes, type BuiltApp } from '../server.js';
import { loadConfig } from '../config.js';
import { bootstrapProductionData } from '../db/bootstrap.js';
import { buildPgPoolConfig } from '../db/pgRepository.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { clearWorkloadJwksCacheForTests, setWorkloadOidcVerifierForTests } from '../routes/broker.js';
import { isExplicitPlatformManagedMode } from '../services/multiIdpUserResolver.js';
import { extractClientIp } from '../services/rateLimiter.js';
import { clearSecretManagerCache, resolveSecretRef } from '../services/secretManager.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { assertSafePublicHttpsUrlWithDns, setDnsLookupForTests } from '../services/ssrfGuard.js';
import { generateTotpCode } from '../services/totp.js';
import type { FetchImpl } from '../services/litellmClient.js';
import type { Redis } from 'ioredis';

const TEST_SESSION_SECRET = 'pr36-security-audit-session-secret-0123456789abcdef';

function createMockRedis() {
  const kv = new Map<string, string>();
  const ttls = new Map<string, number>();

  const redis = {
    status: 'ready',
    on: () => redis,
    connect: async () => undefined,
    quit: async () => 'OK',
    disconnect: () => undefined,
    get: async (k: string) => kv.get(k) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    set: async (k: string, v: string, ...args: unknown[]) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(k)) return null;
      kv.set(k, v);
      const exIdx = args.findIndex((a) => String(a).toUpperCase() === 'EX');
      if (exIdx >= 0 && typeof args[exIdx + 1] === 'number') {
        ttls.set(k, args[exIdx + 1] as number);
      }
      return 'OK';
    },
    del: async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) {
        if (kv.delete(k)) n += 1;
        ttls.delete(k);
      }
      return n;
    },
    incr: async (k: string) => {
      const next = (Number(kv.get(k) ?? '0') || 0) + 1;
      kv.set(k, String(next));
      return next;
    },
    expire: async (k: string, sec: number) => {
      ttls.set(k, sec);
      return 1;
    },
    hset: async () => 1,
    hgetall: async () => ({}),
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        set: (k: string, v: string, ...args: unknown[]) => {
          ops.push(() => {
            kv.set(k, v);
            const exIdx = args.findIndex((a) => String(a).toUpperCase() === 'EX');
            if (exIdx >= 0 && typeof args[exIdx + 1] === 'number') {
              ttls.set(k, args[exIdx + 1] as number);
            }
          });
          return pipe;
        },
        del: (k: string) => {
          ops.push(() => {
            kv.delete(k);
            ttls.delete(k);
          });
          return pipe;
        },
        hset: () => pipe,
        exec: async () => {
          for (const fn of ops) fn();
          return ops.map(() => [null, 'OK']);
        },
      };
      return pipe;
    },
  } as unknown as Redis;

  return { redis, kv, ttls };
}

async function buildCookieForUser(
  built: BuiltApp,
  user: User,
  authMethod: 'password' | 'oidc' | 'saml' | 'break_glass' = 'password',
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret, { authMethod });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDpopDeviceForUser(built: BuiltApp, user: User, deviceName = 'workstation-1') {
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
    clientVersion: '1.1.0',
    publicJwkJson: JSON.stringify(pubJwk),
    jwkThumbprint,
    refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(`rt_${crypto.randomBytes(16).toString('hex')}`),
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
  return { device, accessToken, privateKey, pubJwk, jwkThumbprint };
}

async function createDpopProof(params: {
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

function buildSignedSamlResponseXml(opts: {
  issuer: string;
  audiences?: string[];
  audienceRestrictions?: string[][];
  destination?: string;
  email: string;
  displayName?: string;
  inResponseTo?: string;
  notBefore?: string;
  notOnOrAfter?: string | null;
  privateKey: crypto.KeyObject;
  digestAlgUri?: string;
  sigAlgUri?: string;
  nodeHashAlg?: 'sha256' | 'sha1';
  nodeSignAlg?: 'RSA-SHA256' | 'RSA-SHA1';
}): string {
  const responseId = `_resp_${crypto.randomBytes(8).toString('hex')}`;
  const assertionId = `_assert_${crypto.randomBytes(8).toString('hex')}`;
  const issueInstant = new Date().toISOString();
  const notBefore = opts.notBefore ?? new Date(Date.now() - 60_000).toISOString();
  const includeNotOnOrAfter = opts.notOnOrAfter !== null;
  const notOnOrAfter = opts.notOnOrAfter ?? new Date(Date.now() + 5 * 60_000).toISOString();
  const digestAlgUri = opts.digestAlgUri ?? 'http://www.w3.org/2001/04/xmlenc#sha256';
  const sigAlgUri = opts.sigAlgUri ?? 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
  const nodeHashAlg = opts.nodeHashAlg ?? 'sha256';
  const nodeSignAlg = opts.nodeSignAlg ?? 'RSA-SHA256';

  const restrictionGroups =
    opts.audienceRestrictions ??
    (opts.audiences && opts.audiences.length > 0 ? [opts.audiences] : []);
  const audienceXml = restrictionGroups
    .map(
      (group) =>
        `<saml:AudienceRestriction>${group
          .map((a) => `<saml:Audience>${a}</saml:Audience>`)
          .join('')}</saml:AudienceRestriction>`,
    )
    .join('');

  const subjConfAttrs = [
    opts.inResponseTo ? `InResponseTo="${opts.inResponseTo}"` : '',
    includeNotOnOrAfter ? `NotOnOrAfter="${notOnOrAfter}"` : '',
    opts.destination ? `Recipient="${opts.destination}"` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const condAttrs = [
    `NotBefore="${notBefore}"`,
    includeNotOnOrAfter ? `NotOnOrAfter="${notOnOrAfter}"` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const assertionBody =
    `<saml:Issuer>${opts.issuer}</saml:Issuer>` +
    `<saml:Subject>` +
    `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${opts.email}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData ${subjConfAttrs}></saml:SubjectConfirmationData>` +
    `</saml:SubjectConfirmation>` +
    `</saml:Subject>` +
    `<saml:Conditions ${condAttrs}>${audienceXml}</saml:Conditions>` +
    `<saml:AttributeStatement>` +
    `<saml:Attribute Name="email"><saml:AttributeValue>${opts.email}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="displayName"><saml:AttributeValue>${opts.displayName ?? 'SAML User'}</saml:AttributeValue></saml:Attribute>` +
    `</saml:AttributeStatement>`;

  const canonicalUnsignedAssertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${issueInstant}" Version="2.0">` +
    assertionBody +
    `</saml:Assertion>`;

  const digestValue = crypto
    .createHash(nodeHashAlg)
    .update(canonicalUnsignedAssertion, 'utf8')
    .digest('base64');

  const signedInfo =
    `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${sigAlgUri}"></ds:SignatureMethod>` +
    `<ds:Reference URI="#${assertionId}">` +
    `<ds:Transforms>` +
    `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>` +
    `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>` +
    `</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="${digestAlgUri}"></ds:DigestMethod>` +
    `<ds:DigestValue>${digestValue}</ds:DigestValue>` +
    `</ds:Reference>` +
    `</ds:SignedInfo>`;

  const signer = crypto.createSign(nodeSignAlg);
  signer.update(signedInfo, 'utf8');
  signer.end();
  const signatureValue = signer.sign(opts.privateKey, 'base64');

  const signatureXml =
    `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    signedInfo.replace(' xmlns:ds="http://www.w3.org/2000/09/xmldsig#"', '') +
    `<ds:SignatureValue>${signatureValue}</ds:SignatureValue>` +
    `</ds:Signature>`;

  const signedAssertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${issueInstant}" Version="2.0">` +
    `<saml:Issuer>${opts.issuer}</saml:Issuer>` +
    signatureXml +
    assertionBody.slice(`<saml:Issuer>${opts.issuer}</saml:Issuer>`.length) +
    `</saml:Assertion>`;

  const respAttrs = [
    `xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"`,
    `xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"`,
    `ID="${responseId}"`,
    `Version="2.0"`,
    `IssueInstant="${issueInstant}"`,
    opts.destination ? `Destination="${opts.destination}"` : '',
    opts.inResponseTo ? `InResponseTo="${opts.inResponseTo}"` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const xml =
    `<samlp:Response ${respAttrs}>` +
    `<saml:Issuer>${opts.issuer}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>` +
    signedAssertion +
    `</samlp:Response>`;

  return Buffer.from(xml, 'utf8').toString('base64');
}

describe('PR36 Security, Auth, RBAC, Multi-IdP, SSRF & DB Parity Hardening', () => {
  let built: BuiltApp | null = null;
  const tempFiles: string[] = [];

  afterEach(async () => {
    setDnsLookupForTests(null);
    setWorkloadOidcVerifierForTests(null);
    clearWorkloadJwksCacheForTests();
    clearSecretManagerCache();
    if (built) {
      await built.app.close();
      built = null;
    }
    while (tempFiles.length > 0) {
      const f = tempFiles.pop()!;
      try {
        fs.rmSync(f, { force: true });
      } catch {
        // ignore cleanup
      }
    }
  });

  // 1. Shared DNS-Validating SSRF Guard
  it('blocks private, metadata, CGNAT, ULA, and IPv4-mapped IPv6 DNS-rebinding targets via assertSafePublicHttpsUrlWithDns', async () => {
    for (const addr of ['169.254.169.254', '127.0.0.1', '10.0.0.8', '100.64.0.10', '::ffff:169.254.169.254', 'fd00:ec2::254', 'fe80::1']) {
      setDnsLookupForTests(async () => [{ address: addr, family: addr.includes(':') ? 6 : 4 }]);
      const res = await assertSafePublicHttpsUrlWithDns('https://rebind.idp.example/jwks');
      expect(res.ok, `expected ${addr} to be blocked`).toBe(false);
    }

    setDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);
    const okRes = await assertSafePublicHttpsUrlWithDns('https://idp.example.com/.well-known/openid-configuration');
    expect(okRes.ok).toBe(true);

    // Embedded credentials and non-HTTPS are always blocked
    expect((await assertSafePublicHttpsUrlWithDns('https://user:pass@idp.example.com')).ok).toBe(false);
    expect((await assertSafePublicHttpsUrlWithDns('http://idp.example.com')).ok).toBe(false);
  });

  // 2. WIF Audience Validation & DNS SSRF enforcement on /api/v1/broker/workload-exchange
  it('enforces WIF audience validation (explicit wifAudience and default controlPlaneHost) and DNS SSRF guard', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
    const pubJwk = await exportJWK(publicKey);
    pubJwk.kid = 'wif-k1';
    pubJwk.alg = 'RS256';
    pubJwk.use = 'sig';

    const issuer = 'https://wif.ci.example';
    const jwksUri = 'https://wif.ci.example/.well-known/jwks.json';
    const oidcFetchImpl: FetchImpl = async (input) => {
      const url = String(input);
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return new Response(JSON.stringify({ issuer, jwks_uri: jwksUri }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === jwksUri) {
        return new Response(JSON.stringify({ keys: [pubJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        controlPlaneHost: 'https://portal.enterprise.example',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis, oidcFetchImpl },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    const createSa = await built.app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts',
      headers: { cookie: adminCookie },
      payload: {
        name: 'CI WIF Strict Aud',
        orgId: SEED_ORG_ID,
        buId: SEED_BU_IDS.platform,
        teamId: SEED_TEAM_IDS.paymentsCore,
        wifIssuer: issuer,
        wifSubjectPattern: 'repo:org/app:ref:refs/heads/main',
        wifAudience: 'https://custom-aud.enterprise.example',
        monthlyUsdLimit: 250,
      },
    });
    expect(createSa.statusCode).toBe(201);
    const sa = createSa.json() as ServiceAccount;
    expect(sa.wifAudience).toBe('https://custom-aud.enterprise.example');

    // Wrong aud is rejected with 401
    const wrongAudJwt = await new SignJWT({ sub: 'repo:org/app:ref:refs/heads/main' })
      .setProtectedHeader({ alg: 'RS256', kid: 'wif-k1' })
      .setIssuer(issuer)
      .setAudience('https://wrong-audience.example')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    const wrongAudRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: { saId: sa.saId, oidcToken: wrongAudJwt },
    });
    expect(wrongAudRes.statusCode).toBe(401);

    // Matching aud succeeds with 200
    const goodAudJwt = await new SignJWT({ sub: 'repo:org/app:ref:refs/heads/main' })
      .setProtectedHeader({ alg: 'RS256', kid: 'wif-k1' })
      .setIssuer(issuer)
      .setAudience('https://custom-aud.enterprise.example')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    const goodAudRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: { saId: sa.saId, oidcToken: goodAudJwt },
    });
    expect(goodAudRes.statusCode).toBe(200);
    expect(goodAudRes.json().accessToken).toMatch(/^agy_bt_/);

    // Behind IAP Gateway relay, caller WIF JWT travels in X-AGY-Relayed-Bearer while Authorization holds Gateway IAM token
    const relayedAudRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      headers: {
        authorization: 'Bearer gateway-iam-id-token-not-wif',
        'x-agy-broker-relay': 'true',
        'x-agy-relayed-bearer': goodAudJwt,
      },
      payload: { saId: sa.saId },
    });
    expect(relayedAudRes.statusCode).toBe(200);
    expect(relayedAudRes.json().accessToken).toMatch(/^agy_bt_/);

    // DNS rebinding to metadata IP blocks WIF discovery
    clearWorkloadJwksCacheForTests();
    setDnsLookupForTests(async () => [{ address: '169.254.169.254', family: 4 }]);
    const rebindRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/workload-exchange',
      payload: { saId: sa.saId, oidcToken: goodAudJwt },
    });
    expect(rebindRes.statusCode).toBe(400);
    expect(rebindRes.json().code).toBe('INVALID_WIF_ISSUER');
  });

  // 3. Real Local Device Revocation on IdP-Only Cutover
  it('revokes real enrolled_devices rows and writes Redis revocations for unlinked local users on IdP-only cutover', async () => {
    const { redis, kv } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // Create an unlinked standalone_local user and enroll a device
    const localUser = await built.services.repo.createUser({
      email: 'local.only@corp.example',
      displayName: 'Local Only Dev',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'developer',
      idpProvider: 'standalone_local',
      idpSubject: 'local:only-dev',
    });
    const localEnrolled = await enrollDpopDeviceForUser(built, localUser, 'local-laptop');

    // Enroll a device for an external SSO-linked user
    const ssoUser = (await built.services.repo.getUser(SEED_USER_IDS.alex))!;
    const ssoEnrolled = await enrollDpopDeviceForUser(built, ssoUser, 'sso-laptop');

    // Configure an enabled external IdP source in platform_managed mode & mark admin SSO verified
    const createSrcRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/sources',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Corporate Entra ID',
        provider: 'entra_id',
        enabled: true,
        isPrimary: true,
        roleManagementMode: 'platform_managed',
        entraTenantId: '11111111-2222-3333-4444-555555555555',
        entraClientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        entraIssuerUrl:
          'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
      },
    });
    expect(createSrcRes.statusCode).toBe(201);
    const src = createSrcRes.json() as IdpSourceConfig;
    await built.services.repo.recordIdpSourceSsoVerification(src.sourceId, {
      email: orgAdmin.email,
      isOrgAdmin: true,
    });

    const cutoverRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/auth-posture',
      headers: { cookie: adminCookie },
      payload: { localAuthEnabled: false },
    });
    expect(cutoverRes.statusCode).toBe(200);
    const body = cutoverRes.json();
    expect(body.revokedLocalDevicesCount).toBe(1);

    const localDevAfter = await built.services.repo.getEnrolledDevice(localEnrolled.device.deviceId);
    expect(localDevAfter?.status).toBe('revoked');
    expect(localDevAfter?.revokeReason).toBe('idp_only_cutover');
    expect(kv.get(`agy:revoked:device:${localEnrolled.device.deviceId}`)).toBe('1');

    // External SSO user's device remains active
    const ssoDevAfter = await built.services.repo.getEnrolledDevice(ssoEnrolled.device.deviceId);
    expect(ssoDevAfter?.status).toBe('active');
    expect(kv.has(`agy:revoked:device:${ssoEnrolled.device.deviceId}`)).toBe(false);
  });

  // 4. Secret Ref Env Var Allowlist
  it('blocks arbitrary env vars like env:LITELLM_MASTER_KEY and env:SESSION_SECRET while allowing AGY_IDP_*', async () => {
    const prevMaster = process.env.LITELLM_MASTER_KEY;
    const prevSession = process.env.SESSION_SECRET;
    const prevDb = process.env.DATABASE_URL;
    const prevAllowed = process.env.AGY_IDP_OKTA_CLIENT_SECRET;

    try {
      process.env.LITELLM_MASTER_KEY = 'sk-super-secret-master-key';
      process.env.SESSION_SECRET = 'super-secret-session-signing-key';
      process.env.DATABASE_URL = 'postgresql://user:pass@10.0.0.2/db';
      process.env.AGY_IDP_OKTA_CLIENT_SECRET = 'okta-real-client-secret';

      for (const forbidden of [
        'env:LITELLM_MASTER_KEY',
        'LITELLM_MASTER_KEY',
        'env:SESSION_SECRET',
        'env:DATABASE_URL',
      ]) {
        const res = await resolveSecretRef(forbidden, 'global-fallback-secret');
        expect(res.resolvedFromRef, `${forbidden} must not resolve`).toBe(false);
        expect(res.secret, `${forbidden} must return empty secret`).toBe('');
        expect(res.source).toBe('none');
        expect(res.error).toContain('disallowed');
      }

      const okRes = await resolveSecretRef('env:AGY_IDP_OKTA_CLIENT_SECRET');
      expect(okRes.resolvedFromRef).toBe(true);
      expect(okRes.source).toBe('env');
      expect(okRes.secret).toBe('okta-real-client-secret');
    } finally {
      if (prevMaster === undefined) delete process.env.LITELLM_MASTER_KEY;
      else process.env.LITELLM_MASTER_KEY = prevMaster;
      if (prevSession === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSession;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
      if (prevAllowed === undefined) delete process.env.AGY_IDP_OKTA_CLIENT_SECRET;
      else process.env.AGY_IDP_OKTA_CLIENT_SECRET = prevAllowed;
    }
  });

  // 5. Granular PAT Scope Enforcement + teamId Requirement
  it('enforces granular PAT route scopes and requires teamId for team_manager/developer PATs', async () => {
    // Unit checks on scope matcher
    expect(isRouteAllowedByPatScopes(['budgets:write'], 'PUT', '/api/v1/budgets/team/t1')).toBe(true);
    expect(isRouteAllowedByPatScopes(['budgets:write'], 'GET', '/api/v1/identity/config')).toBe(false);
    expect(isRouteAllowedByPatScopes(['budgets:write'], 'GET', '/api/v1/model-credentials')).toBe(false);
    expect(isRouteAllowedByPatScopes(['budgets:write'], 'GET', '/api/v1/logs/soc')).toBe(false);
    expect(isRouteAllowedByPatScopes(['budgets:write'], 'GET', '/api/v1/ops/settings')).toBe(false);
    expect(isRouteAllowedByPatScopes(['budgets:read'], 'PUT', '/api/v1/budgets/team/t1')).toBe(false);
    expect(isRouteAllowedByPatScopes(['*'], 'GET', '/api/v1/ops/settings')).toBe(true);

    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // Reject creating team_manager PAT without teamId
    const missingTeamRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Unscoped Manager PAT',
        role: 'team_manager',
        scopes: ['budgets:write'],
        expiresInDays: 30,
      },
    });
    expect(missingTeamRes.statusCode).toBe(400);

    // Creating team_manager PAT with valid teamId succeeds & persists teamId
    const teamPatRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Scoped Manager PAT',
        role: 'team_manager',
        teamId: SEED_TEAM_IDS.paymentsCore,
        scopes: ['budgets:write'],
        expiresInDays: 30,
      },
    });
    expect(teamPatRes.statusCode).toBe(201);
    expect(teamPatRes.json().token.teamId).toBe(SEED_TEAM_IDS.paymentsCore);

    // Narrow org_admin PAT with ['budgets:write'] is blocked from unrelated admin routes
    const budgetPatRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Narrow Budget PAT',
        role: 'org_admin',
        scopes: ['budgets:write'],
        expiresInDays: 30,
      },
    });
    expect(budgetPatRes.statusCode).toBe(201);
    const budgetRawToken = budgetPatRes.json().rawToken as string;

    for (const blockedUrl of [
      '/api/v1/identity/config',
      '/api/v1/model-credentials',
      '/api/v1/logs/soc',
      '/api/v1/ops/settings',
    ]) {
      const r = await built.app.inject({
        method: 'GET',
        url: blockedUrl,
        headers: { authorization: `Bearer ${budgetRawToken}` },
      });
      expect(r.statusCode, `expected 403 on ${blockedUrl}`).toBe(403);
      expect(r.json().code).toBe('INSUFFICIENT_TOKEN_SCOPE');
    }

    const allowedBudgetRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/budgets/limits',
      headers: { authorization: `Bearer ${budgetRawToken}` },
    });
    expect(allowedBudgetRes.statusCode).toBe(200);
  });

  // 6. Anti-Spoof IP Extraction & Authenticated Relay Rate Limit
  it('uses rightmost untrusted X-Forwarded-For IP and ignores unauthenticated X-AGY-Broker-Relay headers', async () => {
    const fakeReq = {
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.77' },
      ip: '10.0.0.1',
    } as never;
    expect(extractClientIp(fakeReq, 1)).toBe('198.51.100.77');

    const multiHopReq = {
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.77, 10.1.2.3' },
      ip: '10.0.0.1',
    } as never;
    expect(extractClientIp(multiHopReq, 2)).toBe('198.51.100.77');

    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: TEST_SESSION_SECRET,
        brokerRelaySecret: 'verified-gateway-relay-secret-xyz',
        trustedProxyHops: 1,
      },
      { redisClient: redis },
    );

    // 30 unauthenticated requests with spoofed X-AGY-Broker-Relay: true hit the non-relay limit (30/min) at request 31
    let lastStatus = 0;
    for (let i = 0; i < 31; i += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/me/topups',
        headers: {
          'x-forwarded-for': `203.0.113.${i}, 198.51.100.99`,
          'x-agy-broker-relay': 'true',
        },
        payload: {},
      });
      lastStatus = res.statusCode;
    }
    expect(lastStatus).toBe(429);

    // Authenticated relay secret gets the elevated 300/min limit
    const authRelayRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: {
        'x-forwarded-for': '198.51.100.99',
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': 'verified-gateway-relay-secret-xyz',
      },
      payload: {},
    });
    expect(authRelayRes.statusCode).not.toBe(429);

    // Deterministic HMAC derivation matches gateway/otel_ingest.py byte-for-byte
    const derivedCfg = loadConfig({
      litellmMasterKey: 'sk-master-cross-track-key',
      brokerRelaySecret: 'placeholder-relay-secret',
      nodeEnv: 'test',
      sessionSecret: TEST_SESSION_SECRET,
    });
    const expectedHmac = crypto
      .createHmac('sha256', 'sk-master-cross-track-key')
      .update('agy-broker-relay-v1')
      .digest('hex');
    expect(derivedCfg.brokerRelaySecret).toBe(expectedHmac);
  });

  // 7. break_glass mustChangePassword + MFA /verify replay & overwrite block
  it('enforces mustChangePassword on break_glass sessions and blocks MFA /verify overwrite and enrollment replay', async () => {
    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );

    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    await built.services.repo.setUserMustChangePassword(admin.userId, true);
    const reloadedAdmin = (await built.services.repo.getUser(admin.userId))!;
    const breakGlassCookie = await buildCookieForUser(built, reloadedAdmin, 'break_glass');

    const blockedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: breakGlassCookie },
    });
    expect(blockedRes.statusCode).toBe(403);
    expect(blockedRes.json().code).toBe('PASSWORD_CHANGE_REQUIRED');

    // Clear mustChangePassword and test MFA verify replay & overwrite protection
    await built.services.repo.setUserMustChangePassword(admin.userId, false);
    const localUser = await built.services.repo.createUser({
      email: 'mfa.hardening@corp.example',
      displayName: 'MFA Hardening User',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'developer',
      idpProvider: 'standalone_local',
      idpSubject: 'local:mfa-hardening',
    });
    const pw = 'StrongPassword2026!@#';
    const { hashPassword } = await import('../services/sessionAuth.js');
    await built.services.repo.setUserPasswordHash(localUser.userId, hashPassword(pw));
    const userCookie = await buildCookieForUser(built, localUser, 'password');

    const enrollRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/enroll',
      headers: { cookie: userCookie },
    });
    expect(enrollRes.statusCode).toBe(200);
    const { secretBase32 } = enrollRes.json() as { secretBase32: string };

    const enrollCode = generateTotpCode(secretBase32);
    const verify1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: userCookie },
      payload: { totpCode: enrollCode },
    });
    expect(verify1.statusCode).toBe(200);
    expect(verify1.json().mfaEnabled).toBe(true);

    // /mfa/verify rotates the session version & issues a fresh cookie; the pre-MFA cookie is revoked
    const rawSetCookies = verify1.headers['set-cookie'];
    const setCookieList = Array.isArray(rawSetCookies)
      ? rawSetCookies
      : rawSetCookies
        ? [rawSetCookies]
        : [];
    const rotatedCookie = (
      setCookieList.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) ?? ''
    ).split(';')[0];
    expect(rotatedCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    const staleVerify = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: userCookie },
      payload: { totpCode: generateTotpCode(secretBase32, Date.now(), { stepOffset: 1 }) },
    });
    expect(staleVerify.statusCode).toBe(401);

    // Second /mfa/verify with the rotated cookie must fail with 409 MFA_ALREADY_ENABLED (no passwordless recovery-code overwrite)
    const verify2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: rotatedCookie },
      payload: { totpCode: generateTotpCode(secretBase32, Date.now(), { stepOffset: 1 }) },
    });
    expect(verify2.statusCode).toBe(409);
    expect(verify2.json().code).toBe('MFA_ALREADY_ENABLED');

    // Replaying the enrollment TOTP code during login must fail with 401 TOTP_CODE_REPLAYED
    const replayLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: localUser.email, password: pw, totpCode: enrollCode },
    });
    expect(replayLogin.statusCode).toBe(401);
    expect(replayLogin.json().code).toBe('TOTP_CODE_REPLAYED');
  });

  // 8. service-accounts GET RBAC, portal/me developer redaction, broker/me/topups security_auditor block & auto-approve
  it('enforces service-accounts GET RBAC, redacts portal/me org/BU dollars for developers, and blocks security_auditor on broker/me/topups', async () => {
    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        controlPlaneHost: 'https://portal.example.test',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const teamMgr = (await built.services.repo.getUser(SEED_USER_IDS.david))!;
    const dev = (await built.services.repo.getUser(SEED_USER_IDS.alex))!;
    const auditor = await built.services.repo.createUser({
      email: 'sec.auditor@corp.example',
      displayName: 'Security Auditor',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'security_auditor',
      idpProvider: 'standalone_local',
    });

    const ownSa = await built.services.repo.createServiceAccount({
      name: 'Own Team SA',
      orgId: SEED_ORG_ID,
      buId: teamMgr.buId,
      teamId: teamMgr.teamId,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:org/own:*',
      monthlyUsdLimit: 100,
    });
    const otherTeamSa = await built.services.repo.createServiceAccount({
      name: 'Other Team SA',
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.digital,
      teamId: SEED_TEAM_IDS.mobileBanking,
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:org/other:*',
      monthlyUsdLimit: 100,
    });

    const auditorCookie = await buildCookieForUser(built, auditor);
    const mgrCookie = await buildCookieForUser(built, teamMgr);
    const devCookie = await buildCookieForUser(built, dev);

    // security_auditor can GET list and single SA across org
    const audList = await built.app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts',
      headers: { cookie: auditorCookie },
    });
    expect(audList.statusCode).toBe(200);
    expect(audList.json().items.length).toBeGreaterThanOrEqual(2);

    const audSingle = await built.app.inject({
      method: 'GET',
      url: `/api/v1/service-accounts/${otherTeamSa.saId}`,
      headers: { cookie: auditorCookie },
    });
    expect(audSingle.statusCode).toBe(200);

    // team_manager sees ONLY own team's SA and is blocked 403 from other team's SA
    const mgrList = await built.app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts',
      headers: { cookie: mgrCookie },
    });
    expect(mgrList.statusCode).toBe(200);
    expect(mgrList.json().items.map((s: ServiceAccount) => s.saId)).toEqual([ownSa.saId]);

    const mgrOther = await built.app.inject({
      method: 'GET',
      url: `/api/v1/service-accounts/${otherTeamSa.saId}`,
      headers: { cookie: mgrCookie },
    });
    expect(mgrOther.statusCode).toBe(403);
    expect(mgrOther.json().code).toBe('FORBIDDEN_TEAM_SCOPE');

    // developer is still blocked 403 from GET /api/v1/service-accounts
    const devList = await built.app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts',
      headers: { cookie: devCookie },
    });
    expect(devList.statusCode).toBe(403);

    // developer /api/v1/portal/me redacts org & BU exact dollar caps/spend while preserving safe status
    const meRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: devCookie },
    });
    expect(meRes.statusCode).toBe(200);
    const me = meRes.json() as PortalMeResponse;
    expect(me.org.monthlySpendUsd).toBe(0);
    expect(me.org.effectiveLimitUsd).toBe(0);
    expect(me.bu.monthlySpendUsd).toBe(0);
    expect(me.bu.effectiveLimitUsd).toBe(0);
    expect(['healthy', 'alert', 'downgraded', 'blocked']).toContain(me.org.status);
    expect(me.user.effectiveLimitUsd).toBeGreaterThan(0);

    // broker/me/topups rejects security_auditor with 403 FORBIDDEN_ROLE
    const auditorDev = await enrollDpopDeviceForUser(built, auditor, 'auditor-laptop');
    const auditorDpop = await createDpopProof({
      privateKey: auditorDev.privateKey,
      pubJwk: auditorDev.pubJwk,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/me/topups',
      accessToken: auditorDev.accessToken,
    });
    const audTopupRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: {
        authorization: `Bearer ${auditorDev.accessToken}`,
        dpop: auditorDpop,
      },
      payload: {
        scopeType: 'user',
        requestedUsd: 10,
        durationDays: 7,
        justification: 'Should be blocked for security_auditor',
      },
    });
    expect(audTopupRes.statusCode).toBe(403);
    expect(audTopupRes.json().code).toBe('FORBIDDEN_ROLE');

    // broker/me/topups evaluates opsSettings.topupAutoApproveMaxUsd consistently
    await built.services.repo.upsertOpsSettings({ topupAutoApproveMaxUsd: 25 });
    const devEnrolled = await enrollDpopDeviceForUser(built, dev, 'dev-laptop');
    const devDpop = await createDpopProof({
      privateKey: devEnrolled.privateKey,
      pubJwk: devEnrolled.pubJwk,
      method: 'POST',
      url: 'https://portal.example.test/api/v1/broker/me/topups',
      accessToken: devEnrolled.accessToken,
    });
    const devTopupRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/me/topups',
      headers: {
        authorization: `Bearer ${devEnrolled.accessToken}`,
        dpop: devDpop,
      },
      payload: {
        scopeType: 'user',
        requestedUsd: 15,
        durationDays: 7,
        justification: 'Small auto-approved topup from IDE broker',
      },
    });
    expect(devTopupRes.statusCode).toBe(201);
    expect(devTopupRes.json().status).toBe('approved');
    expect(devTopupRes.json().autoApproved).toBe(true);
    expect(orgAdmin.role).toBe('org_admin');
  });

  // 9. SAML SHA-1 rejection, missing NotOnOrAfter rejection, multi-audience validation, and Host header preference
  it('rejects SAML SHA-1 signatures, missing NotOnOrAfter, unsatisfied multi-audience restrictions, and spoofed Host headers', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'demo',
        authMode: 'local_pilot',
        controlPlaneHost: 'https://cp.trusted.example',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );

    const samlSource: IdpSourceConfig = await built.services.repo.createIdpSource({
      name: 'Strict SAML IdP',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: true,
      samlEntityId: 'https://idp.trusted.example/saml',
      samlSsoUrl: 'https://idp.trusted.example/saml/sso',
      samlCertificatePem: publicKeyPem,
      samlAllowIdpInitiated: true,
      unmappedUserPolicy: 'jit_default_team',
      roleManagementMode: 'platform_managed',
      defaultTeamId: SEED_TEAM_IDS.paymentsCore,
    });

    // Metadata ignores spoofed Host / X-Forwarded-Host when controlPlaneHost is configured
    const metaRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/saml/metadata/${samlSource.sourceId}`,
      headers: {
        host: 'evil.attacker.example',
        'x-forwarded-host': 'evil.attacker.example',
        'x-forwarded-proto': 'https',
      },
    });
    expect(metaRes.statusCode).toBe(200);
    expect(metaRes.body).toContain('https://cp.trusted.example/api/v1/auth/saml/acs');
    expect(metaRes.body).not.toContain('evil.attacker.example');

    const spEntityId = `https://cp.trusted.example/api/v1/auth/saml/metadata/${samlSource.sourceId}`;
    const acsUrl = 'https://cp.trusted.example/api/v1/auth/saml/acs';

    // 1. SHA-1 XML signature is rejected
    const sha1Resp = buildSignedSamlResponseXml({
      issuer: 'https://idp.trusted.example/saml',
      audiences: [spEntityId],
      destination: acsUrl,
      email: 'sha1.user@trusted.example',
      privateKey,
      digestAlgUri: 'http://www.w3.org/2000/09/xmldsig#sha1',
      sigAlgUri: 'http://www.w3.org/2000/09/xmldsig#rsa-sha1',
      nodeHashAlg: 'sha1',
      nodeSignAlg: 'RSA-SHA1',
    });
    const sha1Res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(sha1Resp)}`,
    });
    expect(sha1Res.statusCode).toBe(401);

    // 2. Missing NotOnOrAfter is rejected
    const noExpiryResp = buildSignedSamlResponseXml({
      issuer: 'https://idp.trusted.example/saml',
      audiences: [spEntityId],
      destination: acsUrl,
      email: 'noexp.user@trusted.example',
      notOnOrAfter: null,
      privateKey,
    });
    const noExpiryRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(noExpiryResp)}`,
    });
    expect(noExpiryRes.statusCode).toBe(401);
    expect(noExpiryRes.json().code).toBe('SAML_MISSING_NOT_ON_OR_AFTER');

    // 3. Multiple <AudienceRestriction> where second fails -> rejected 401
    const badMultiAudResp = buildSignedSamlResponseXml({
      issuer: 'https://idp.trusted.example/saml',
      audienceRestrictions: [[spEntityId], ['https://other-sp.example']],
      destination: acsUrl,
      email: 'bad.aud@trusted.example',
      privateKey,
    });
    const badMultiAudRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(badMultiAudResp)}`,
    });
    expect(badMultiAudRes.statusCode).toBe(401);
    expect(badMultiAudRes.json().code).toBe('INVALID_SAML_AUDIENCE');

    // 4. Single <AudienceRestriction> listing another SP first and our SP second -> accepted 302
    const goodMultiAudResp = buildSignedSamlResponseXml({
      issuer: 'https://idp.trusted.example/saml',
      audiences: ['https://other-sp.example', spEntityId],
      destination: acsUrl,
      email: 'good.aud@trusted.example',
      privateKey,
    });
    const goodMultiAudRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `SAMLResponse=${encodeURIComponent(goodMultiAudResp)}`,
    });
    expect(goodMultiAudRes.statusCode).toBe(302);
    expect(String(goodMultiAudRes.headers['set-cookie'] ?? '')).toContain(SESSION_COOKIE_NAME);
  });

  // 10. Persistent explicit_role_management_mode across DB restart + Access Review 409 immutability
  it('persists explicit_role_management_mode across repository restarts and returns 409 on immutable Access Review decisions', async () => {
    const tmpDb = path.join(os.tmpdir(), `agy-pr36-${crypto.randomBytes(6).toString('hex')}.sqlite`);
    tempFiles.push(tmpDb);

    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: tmpDb,
        seedMode: 'demo',
        authMode: 'local_pilot',
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, orgAdmin);

    // Explicitly save roleManagementMode='platform_managed' via API
    const cfgRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: { cookie: adminCookie },
      payload: { roleManagementMode: 'platform_managed' },
    });
    expect(cfgRes.statusCode).toBe(200);

    // Create a single-team access review and verify 409 immutability on double-decision / completed review
    const createReview = await built.app.inject({
      method: 'POST',
      url: '/api/v1/access-reviews',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Q4 Immutability Review',
        quarterLabel: '2026-Q4',
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.paymentsCore,
      },
    });
    expect(createReview.statusCode).toBe(201);
    const review = createReview.json() as {
      reviewId: string;
      items: Array<{ itemId: string }>;
    };
    expect(review.items.length).toBeGreaterThan(0);
    const firstItem = review.items[0];

    const decide1 = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${review.reviewId}/items/${firstItem.itemId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'certify' },
    });
    expect(decide1.statusCode).toBe(200);

    // Re-deciding the same item returns 409 Conflict
    const decideAgain = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${review.reviewId}/items/${firstItem.itemId}/decide`,
      headers: { cookie: adminCookie },
      payload: { decision: 'revoke' },
    });
    expect(decideAgain.statusCode).toBe(409);
    expect(['ACCESS_REVIEW_CLOSED', 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED']).toContain(
      decideAgain.json().code,
    );

    // Close app and reopen a brand-new repository instance to prove persistence (not volatile WeakMap)
    await built.app.close();
    built = null;

    const reopenedRepo = new SqliteControlPlaneRepository(tmpDb);
    try {
      await reopenedRepo.init();
      expect(await isExplicitPlatformManagedMode(reopenedRepo)).toBe(true);
    } finally {
      await reopenedRepo.close();
    }
  });

  // 11. PG CA TLS config + Bootstrap retention reconciliation + export-config completeness
  it('supports PG CA cert verification, reconciles bootstrap promptAuditRetentionDays, and exports sanitized idpSources/SAML/alertChannels', async () => {
    const fakeCa = '-----BEGIN CERTIFICATE-----\nMIIB...FAKECA...\n-----END CERTIFICATE-----';
    const pgCfg = buildPgPoolConfig('postgresql://agy:pw@10.0.0.9:5432/agy?sslmode=require', {
      sslCaCert: fakeCa,
    });
    expect(pgCfg.ssl).toEqual({ ca: fakeCa, rejectUnauthorized: true });
    expect(pgCfg.connectionString).not.toContain('sslmode=');

    const { redis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'bootstrap',
        authMode: 'local_pilot',
        deployedPromptAuditRetentionDays: 30,
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: redis },
    );

    // Simulate drifted higher retention in DB, then re-run bootstrapProductionData -> clamped to 30
    await built.services.repo.upsertOpsSettings({ promptAuditRetentionDays: 90 });
    await bootstrapProductionData(built.services.repo, {
      ...built.services.config,
      deployedPromptAuditRetentionDays: 30,
    });
    const reconciledOps = await built.services.repo.getOpsSettings();
    expect(reconciledOps.promptAuditRetentionDays).toBe(30);

    // Verify GET /api/v1/ops/export-config includes sanitized idpSources, SAML/posture fields, and alertChannels without secrets
    await built.services.repo.upsertOpsSettings({
      slackWebhookUrl: 'https://hooks.slack.com/services/T00/B00/SECRET',
    });
    const admins = await built.services.repo.listUsers();
    const adminCookie = await buildCookieForUser(built, admins[0]);
    const expRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/export-config',
      headers: { cookie: adminCookie },
    });
    expect(expRes.statusCode).toBe(200);
    const expBody = expRes.json();
    expect(Array.isArray(expBody.idpSources)).toBe(true);
    expect(expBody.alertChannels).toMatchObject({ slackConfigured: true, teamsConfigured: false });
    expect(expBody.opsSettings.slackWebhookUrl).toBeUndefined();
    expect(expBody.authPosture).toHaveProperty('localAuthEnabled');
    expect(expBody.idpConfig).toHaveProperty('bootstrapAdminRetired');
    expect(expBody.idpConfig).toHaveProperty('samlAllowIdpInitiated');
  });
});
