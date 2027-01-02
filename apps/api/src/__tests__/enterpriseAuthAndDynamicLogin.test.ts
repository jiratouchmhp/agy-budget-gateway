import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { Redis } from 'ioredis';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthDiscoverResponseSchema,
  AuthPostureReadinessResponseSchema,
  OpsCapabilitiesSchema,
  PublicLoginMethodsResponseSchema,
  type AdminAuditEvent,
  type EcP256PublicJwk,
  type IdpSourceConfig,
  type User,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { buildApp, type BuiltApp } from '../server.js';
import { computeJwkThumbprint } from '../services/brokerCrypto.js';
import type { FetchImpl } from '../services/litellmClient.js';
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  hashPassword,
} from '../services/sessionAuth.js';
import { generateTotpCode, hashRecoveryCode } from '../services/totp.js';
import { canonicalizeExclusiveC14n, verifySamlXmlSignature } from '../routes/samlSso.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';

const TEST_SESSION_SECRET = 'enterprise-auth-test-secret-0123456789abcdef';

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
    del: async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (kv.delete(k) || hashes.delete(k)) count += 1;
        ttls.delete(k);
      }
      return count;
    },
    eval: async () => [0, 0],
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => undefined,
    on: () => undefined,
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
        set: (key: string, val: string) => {
          ops.push(() => kv.set(key, val));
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

function getSetCookieList(header: string | string[] | undefined): string[] {
  if (!header) return [];
  return Array.isArray(header) ? header : [header];
}

function extractCookieByName(
  setCookieHeader: string | string[] | undefined,
  cookieName: string,
): string {
  for (const entry of getSetCookieList(setCookieHeader)) {
    const first = entry.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${cookieName}=`) && first.length > `${cookieName}=`.length) {
      return first;
    }
  }
  return '';
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  return extractCookieByName(setCookieHeader, SESSION_COOKIE_NAME);
}

async function buildCookieForUser(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
  authMethod: 'password' | 'oidc' | 'saml' | 'break_glass' = 'password',
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret, { authMethod });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function createMockOidcIdp(issuer: string, clientId: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'mock-idp-kid-1';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  let nextClaims: Record<string, unknown> = {};
  const tokenRequests: Array<{ body: string }> = [];

  const fetchImpl: FetchImpl = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const base = issuer.replace(/\/+$/, '');
    if (url === `${base}/.well-known/openid-configuration`) {
      return new Response(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          jwks_uri: `${base}/jwks`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === `${base}/jwks`) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === `${base}/token`) {
      tokenRequests.push({ body: String(init?.body ?? '') });
      const idToken = await new SignJWT(nextClaims)
        .setProtectedHeader({ alg: 'RS256', kid: 'mock-idp-kid-1', typ: 'JWT' })
        .setIssuer(base)
        .setAudience(clientId)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
      return new Response(
        JSON.stringify({ id_token: idToken, access_token: 'mock-access-token' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('Not found', { status: 404 });
  };

  return {
    fetchImpl,
    tokenRequests,
    setNextClaims: (claims: Record<string, unknown>) => {
      nextClaims = claims;
    },
  };
}

/**
 * Builds a W3C Exclusive C14N signed SAML 2.0 Response with deliberately non-alphabetical
 * attribute order & self-closing SignedInfo child elements to prove full Exc-C14N compliance.
 */
function buildExcC14nSamlResponse(params: {
  issuer: string;
  audience: string;
  destination?: string;
  email: string;
  displayName: string;
  privateKey: crypto.KeyObject;
  inResponseTo?: string;
  assertionId?: string;
  groups?: string[];
  injectSecondEvilAssertion?: boolean;
  wrapSignatureInExtensions?: boolean;
  duplicateAssertionIdCollision?: boolean;
}): { base64: string; assertionId: string } {
  const now = Date.now();
  const issueInstant = new Date(now).toISOString();
  const notBefore = new Date(now - 60_000).toISOString();
  const notOnOrAfter = new Date(now + 300_000).toISOString();
  const assertionId = params.assertionId ?? `_assert_${crypto.randomBytes(8).toString('hex')}`;
  const responseId = `_resp_${crypto.randomBytes(8).toString('hex')}`;

  const groupAttrs = (params.groups ?? [])
    .map((g) => `<saml:AttributeValue>${g}</saml:AttributeValue>`)
    .join('');
  const groupXml = groupAttrs
    ? `<saml:Attribute Name="groups">${groupAttrs}</saml:Attribute>`
    : '';

  const subjConfDataAttrs = [
    ...(params.inResponseTo ? [`InResponseTo="${params.inResponseTo}"`] : []),
    `NotOnOrAfter="${notOnOrAfter}"`,
    ...(params.destination ? [`Recipient="${params.destination}"`] : []),
  ].join(' ');
  const subjectConfirmationRaw =
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData ${subjConfDataAttrs}/>` +
    `</saml:SubjectConfirmation>`;
  const subjectConfirmationCanonical =
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData ${subjConfDataAttrs}></saml:SubjectConfirmationData>` +
    `</saml:SubjectConfirmation>`;

  // Deliberately unsorted attributes (Version before ID before IssueInstant) + Exc-C14N canonical digest
  const unsignedAssertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Version="2.0" ID="${assertionId}" IssueInstant="${issueInstant}">` +
    `<saml:Issuer>${params.issuer}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${params.email}</saml:NameID>${subjectConfirmationRaw}</saml:Subject>` +
    `<saml:Conditions NotOnOrAfter="${notOnOrAfter}" NotBefore="${notBefore}">` +
    `<saml:AudienceRestriction><saml:Audience>${params.audience}</saml:Audience></saml:AudienceRestriction>` +
    `</saml:Conditions>` +
    `<saml:AttributeStatement>` +
    `<saml:Attribute Name="email"><saml:AttributeValue>${params.email}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="displayName"><saml:AttributeValue>${params.displayName}</saml:AttributeValue></saml:Attribute>` +
    groupXml +
    `</saml:AttributeStatement>` +
    `</saml:Assertion>`;

  // Canonical form matching W3C Exc-C14N (attributes sorted alphabetically, explicit closing tags)
  const canonicalUnsignedAssertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${issueInstant}" Version="2.0">` +
    `<saml:Issuer>${params.issuer}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${params.email}</saml:NameID>${subjectConfirmationCanonical}</saml:Subject>` +
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
    `<saml:AudienceRestriction><saml:Audience>${params.audience}</saml:Audience></saml:AudienceRestriction>` +
    `</saml:Conditions>` +
    `<saml:AttributeStatement>` +
    `<saml:Attribute Name="email"><saml:AttributeValue>${params.email}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="displayName"><saml:AttributeValue>${params.displayName}</saml:AttributeValue></saml:Attribute>` +
    groupXml +
    `</saml:AttributeStatement>` +
    `</saml:Assertion>`;

  const digestValue = crypto
    .createHash('sha256')
    .update(canonicalUnsignedAssertion, 'utf8')
    .digest('base64');

  const signedInfoRaw =
    `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>` +
    `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>` +
    `<ds:Reference URI="#${assertionId}">` +
    `<ds:Transforms>` +
    `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>` +
    `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>` +
    `</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>` +
    `<ds:DigestValue>${digestValue}</ds:DigestValue>` +
    `</ds:Reference>` +
    `</ds:SignedInfo>`;

  // W3C Exc-C14N expands self-closing elements to explicit start+end tags
  const canonicalSignedInfo =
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
  signer.update(canonicalSignedInfo, 'utf8');
  signer.end();
  const signatureValue = signer.sign(params.privateKey, 'base64');

  const signatureXml =
    `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    signedInfoRaw +
    `<ds:SignatureValue>${signatureValue}</ds:SignatureValue>` +
    `</ds:Signature>`;

  const signedAssertion = unsignedAssertion.replace(
    '</saml:Issuer>',
    `</saml:Issuer>${signatureXml}`,
  );

  const evilAssertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_evil_${crypto.randomBytes(4).toString('hex')}" Version="2.0" IssueInstant="${issueInstant}">` +
    `<saml:Issuer>${params.issuer}</saml:Issuer>` +
    `<saml:Subject><saml:NameID>attacker@evil.example</saml:NameID></saml:Subject>` +
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
    `<saml:AudienceRestriction><saml:Audience>${params.audience}</saml:Audience></saml:AudienceRestriction>` +
    `</saml:Conditions>` +
    `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>attacker@evil.example</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>` +
    `</saml:Assertion>`;

  const inResponseToAttr = params.inResponseTo ? ` InResponseTo="${params.inResponseTo}"` : '';
  const destAttr = params.destination ? ` Destination="${params.destination}"` : '';

  let bodyInner = signedAssertion;
  if (params.injectSecondEvilAssertion) {
    bodyInner = `${evilAssertion}${signedAssertion}`;
  } else if (params.wrapSignatureInExtensions) {
    bodyInner = `<samlp:Extensions>${signedAssertion}</samlp:Extensions>${evilAssertion}`;
  } else if (params.duplicateAssertionIdCollision) {
    bodyInner = `<samlp:Extensions><saml:Dummy ID="${assertionId}"/></samlp:Extensions>${signedAssertion}`;
  }

  const responseXml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${responseId}"${inResponseToAttr}${destAttr} Version="2.0" IssueInstant="${issueInstant}">` +
    `<saml:Issuer>${params.issuer}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    bodyInner +
    `</samlp:Response>`;

  return {
    base64: Buffer.from(responseXml, 'utf8').toString('base64'),
    assertionId,
  };
}

function extractSamlStartRequestIdAndRelay(locationHeader: string): {
  requestId: string;
  relayState: string;
} {
  const url = new URL(locationHeader);
  const relayState = url.searchParams.get('RelayState') ?? '';
  const samlReqB64 = url.searchParams.get('SAMLRequest') ?? '';
  const xml = zlib.inflateRawSync(Buffer.from(samlReqB64, 'base64')).toString('utf8');
  const match = xml.match(/\bID="([^"]+)"/);
  return {
    requestId: match?.[1] ?? '',
    relayState,
  };
}

async function createDpopProof(params: {
  privateKey: crypto.KeyObject;
  publicJwk: EcP256PublicJwk;
  htm: string;
  htu: string;
}): Promise<string> {
  return new SignJWT({
    htm: params.htm,
    htu: params.htu,
    jti: crypto.randomUUID(),
  })
    .setProtectedHeader({
      alg: 'ES256',
      typ: 'dpop+jwt',
      jwk: params.publicJwk,
    })
    .setIssuedAt()
    .sign(params.privateKey);
}

describe('Enterprise Platform-Auth-First, IdP Lifecycle, SAML Security & Dynamic Login Suite', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  // -------------------------------------------------------------------------
  // 1. Production Fail-Closed AUTH_MODE, SESSION_SECRET & Placeholder Filtering
  // -------------------------------------------------------------------------
  it('fails closed in production (local_pilot default, rejects missing/placeholder SESSION_SECRET, filters placeholder OIDC_CLIENT_SECRET)', async () => {
    const prodCfg = loadConfig({
      nodeEnv: 'production',
      trustIapHeaders: false,
      oidcEnforce: false,
      oidcClientSecret: 'placeholder-oidc-client-secret-replace-me',
      sessionSecret: 'placeholder-session-secret-replace-me',
    });
    expect(prodCfg.authMode).toBe('local_pilot');
    expect(prodCfg.oidcClientSecret).toBe('');
    expect(prodCfg.sessionSecret).toBe('');

    await expect(
      buildApp({
        nodeEnv: 'production',
        sqlitePath: ':memory:',
        seedMode: 'none',
        sessionSecret: '',
      }),
    ).rejects.toThrow(/SESSION_SECRET/i);

    await expect(
      buildApp({
        nodeEnv: 'production',
        sqlitePath: ':memory:',
        seedMode: 'none',
        authMode: 'gcp_identity',
        sessionSecret: 'placeholder-oidc-client-secret-replace-me',
      }),
    ).rejects.toThrow(/SESSION_SECRET/i);
  });

  // -------------------------------------------------------------------------
  // 2. Forced First-Login Password Rotation (`mustChangePassword`) End-to-End
  // -------------------------------------------------------------------------
  it('enforces mustChangePassword across API routes until rotated via /auth/change-password', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      idpProvider: 'standalone_local',
      bootstrapAdminEmail: 'day0.admin@acme.example',
      bootstrapAdminPassword: 'TempBootstrapPassword2026!',
      bootstrapForcePasswordChange: true,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
    });

    // 1. Day-0 login succeeds with mustChangePassword=true & authMethod='password'
    const loginRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'day0.admin@acme.example',
        password: 'TempBootstrapPassword2026!',
      },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.json().mustChangePassword).toBe(true);
    expect(loginRes.json().user.mustChangePassword).toBe(true);
    expect(loginRes.json().authMethod).toBe('password');
    const tempCookie = extractSessionCookie(loginRes.headers['set-cookie']);
    expect(tempCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    // 2. /portal/whoami surfaces mustChangePassword=true & authMethod='password'
    const whoamiRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: { cookie: tempCookie },
    });
    expect(whoamiRes.statusCode).toBe(200);
    expect(whoamiRes.json().authMethod).toBe('password');
    expect(whoamiRes.json().user.mustChangePassword).toBe(true);

    // 3. Regular API routes are strictly blocked with 403 PASSWORD_CHANGE_REQUIRED
    const blockedOverview = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: tempCookie },
    });
    expect(blockedOverview.statusCode).toBe(403);
    expect(blockedOverview.json().code).toBe('PASSWORD_CHANGE_REQUIRED');

    // Exempt auth endpoints remain reachable
    const methodsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/methods',
      headers: { cookie: tempCookie },
    });
    expect(methodsRes.statusCode).toBe(200);

    // 4. Rotating password via /api/v1/auth/change-password clears mustChangePassword,
    //    invalidates old cookie, and unlocks console APIs with refreshed cookie
    const rotateRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { cookie: tempCookie },
      payload: {
        currentPassword: 'TempBootstrapPassword2026!',
        newPassword: 'PermanentStrongPassword2026!',
      },
    });
    expect(rotateRes.statusCode).toBe(200);
    const freshCookie = extractSessionCookie(rotateRes.headers['set-cookie']);
    expect(freshCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(freshCookie).not.toBe(tempCookie);

    const oldCookieBlocked = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: tempCookie },
    });
    expect(oldCookieBlocked.statusCode).toBe(401);
    expect(oldCookieBlocked.json().code).toBe('SESSION_REVOKED');

    const unlockedOverview = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: freshCookie },
    });
    expect(unlockedOverview.statusCode).toBe(200);

    const whoamiAfter = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: { cookie: freshCookie },
    });
    expect(whoamiAfter.json().user.mustChangePassword).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 3. TOTP MFA Challenge, Replay Blocking, Single-Use Recovery Codes & Admin Reset
  // -------------------------------------------------------------------------
  it('enforces TOTP MFA replay blocking, 8 single-use recovery codes, dedicated MFA_ENCRYPTION_KEY, and org_admin MFA reset', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'demo',
      authMode: 'local_pilot',
      sessionSecret: TEST_SESSION_SECRET,
      mfaEncryptionKey: 'dedicated-mfa-master-key-9876543210fedcba',
    });

    const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const buAdmin = (await built.services.repo.getUser(SEED_USER_IDS.marcus))!;
    const devUser = await built.services.repo.createUser({
      email: 'mfa.dev@acme.example',
      displayName: 'MFA Developer',
      orgId: orgAdmin.orgId,
      buId: orgAdmin.buId,
      teamId: SEED_TEAM_IDS.paymentsCore,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'standalone_local:mfa.dev@acme.example',
    });
    const devPassword = 'DevMfaStrongPassword2026!';
    await built.services.repo.setUserPasswordHash(devUser.userId, hashPassword(devPassword));

    const devCookie = await buildCookieForUser(built, devUser);
    const adminCookie = await buildCookieForUser(built, orgAdmin);
    const buAdminCookie = await buildCookieForUser(built, buAdmin);

    // 1. Enroll & verify MFA -> mints 8 single-use recovery codes
    const enrollRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/enroll',
      headers: { cookie: devCookie },
    });
    expect(enrollRes.statusCode).toBe(200);
    const { secretBase32 } = enrollRes.json() as { secretBase32: string };

    const verifyRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { cookie: devCookie },
      payload: { totpCode: generateTotpCode(secretBase32, Date.now(), { stepOffset: -1 }) },
    });
    expect(verifyRes.statusCode).toBe(200);
    const { mfaEnabled, recoveryCodes } = verifyRes.json() as {
      mfaEnabled: boolean;
      recoveryCodes: string[];
    };
    expect(mfaEnabled).toBe(true);
    expect(recoveryCodes).toHaveLength(8);
    expect(new Set(recoveryCodes).size).toBe(8);
    expect(recoveryCodes[0]).toMatch(
      /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/,
    );

    // Stored DB recovery codes are hashed only (never plaintext)
    const mfaState = await built.services.repo.getUserMfaState(devUser.userId);
    expect(mfaState?.recoveryCodeHashes).toHaveLength(8);
    expect(mfaState?.recoveryCodeHashes).not.toContain(recoveryCodes[0]);

    // 2. Login without totpCode/recoveryCode -> 401 MFA_REQUIRED
    const needMfaRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: devUser.email, password: devPassword },
    });
    expect(needMfaRes.statusCode).toBe(401);
    expect(needMfaRes.json()).toMatchObject({ mfaRequired: true, code: 'MFA_REQUIRED' });

    // 3. Login with current TOTP code -> 200; replaying exact same TOTP code -> 401 TOTP_CODE_REPLAYED
    const codeStep0 = generateTotpCode(secretBase32);
    const okTotpLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: devUser.email, password: devPassword, totpCode: codeStep0 },
    });
    expect(okTotpLogin.statusCode).toBe(200);

    const replayTotpLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: devUser.email, password: devPassword, totpCode: codeStep0 },
    });
    expect(replayTotpLogin.statusCode).toBe(401);
    expect(replayTotpLogin.json()).toMatchObject({
      mfaRequired: true,
      code: 'TOTP_CODE_REPLAYED',
    });

    // 4. Single-use backup recovery code succeeds once and is then rejected on reuse
    const firstRecovery = recoveryCodes[0];
    const recoveryLogin1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: devUser.email, password: devPassword, recoveryCode: firstRecovery },
    });
    expect(recoveryLogin1.statusCode).toBe(200);
    const activeDevCookie = extractSessionCookie(recoveryLogin1.headers['set-cookie']);

    const recoveryLoginReuse = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: devUser.email, password: devPassword, recoveryCode: firstRecovery },
    });
    expect(recoveryLoginReuse.statusCode).toBe(401);
    expect(recoveryLoginReuse.json().code).toBe('INVALID_RECOVERY_CODE');

    // 5. MFA reset is strictly org_admin (bu_admin denied 403), clears MFA + revokes session + audits
    const buResetDenied = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${devUser.userId}/mfa/reset`,
      headers: { cookie: buAdminCookie },
      payload: {},
    });
    expect(buResetDenied.statusCode).toBe(403);

    const adminResetRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${devUser.userId}/mfa/reset`,
      headers: { cookie: adminCookie },
      payload: {},
    });
    expect(adminResetRes.statusCode).toBe(200);
    expect(adminResetRes.json()).toEqual({
      reset: true,
      mfaEnabled: false,
      userId: devUser.userId,
    });

    // Previous dev cookie is immediately revoked by sessionVersion bump
    const staleRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: activeDevCookie },
    });
    expect(staleRes.statusCode).toBe(401);
    expect(staleRes.json().code).toBe('SESSION_REVOKED');

    // Subsequent password login works cleanly without MFA
    const loginAfterReset = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: devUser.email, password: devPassword },
    });
    expect(loginAfterReset.statusCode).toBe(200);

    const resetAudits = await built.services.repo.listAdminAuditEvents({
      action: 'auth.mfa_reset',
    });
    expect(resetAudits.events.some((e: AdminAuditEvent) => e.targetId === devUser.userId)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 4. Interactive OIDC SSO Test (?mode=test), Entra ID Omitted email_verified,
  //    Atomic standalone_local -> Corporate IdP Migration & Per-Source Invalidation
  // -------------------------------------------------------------------------
  it('runs interactive OIDC ?mode=test without clobbering session, links Entra ID (omitted email_verified) atomically under strict_per_source, and invalidates verification on config edit', async () => {
    const tenantId = '11111111-2222-3333-4444-555555555555';
    const entraIssuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
    const entraClientId = 'entra-app-client-1234';
    const mockIdp = await createMockOidcIdp(entraIssuer, entraClientId);

    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'bootstrap',
        authMode: 'local_pilot',
        idpProvider: 'standalone_local',
        oidcClientSecret: 'placeholder-oidc-client-secret-replace-me',
        bootstrapAdminEmail: 'admin@contoso.example',
        bootstrapAdminPassword: 'BootstrapAdminPassword2026!',
        bootstrapForcePasswordChange: false,
        bootstrapSkipWizard: true,
        sessionSecret: TEST_SESSION_SECRET,
      },
      { oidcFetchImpl: mockIdp.fetchImpl },
    );

    const adminUser = (await built.services.repo.getUserByEmail('admin@contoso.example'))!;
    const adminCookie = await buildCookieForUser(built, adminUser);

    // Enable strict_per_source to verify standalone_local -> Entra linking STILL works cleanly
    await built.services.repo.upsertIdpConfig({
      accountLinkingPolicy: 'strict_per_source',
    });

    // Add Entra ID source
    const createSrcRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/sources',
      headers: { cookie: adminCookie },
      payload: {
        sourceId: 'entra-corp',
        name: 'Contoso Entra ID',
        provider: 'entra_id',
        enabled: true,
        isPrimary: true,
        priority: 10,
        allowedDomains: ['contoso.example'],
        entraTenantId: tenantId,
        entraClientId,
        entraIssuerUrl: entraIssuer,
        roleManagementMode: 'platform_managed',
      },
    });
    expect(createSrcRes.statusCode).toBe(201);
    const entraSource = createSrcRes.json() as IdpSourceConfig;

    // Unauthenticated ?mode=test is rejected with 401
    const unauthTestStart = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/start?sourceId=${entraSource.sourceId}&mode=test`,
    });
    expect(unauthTestStart.statusCode).toBe(401);

    // 1. Authenticated org_admin runs Interactive SSO Test (`?mode=test&returnTo=/access`)
    const testStartRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/start?sourceId=${entraSource.sourceId}&mode=test&returnTo=%2Faccess`,
      headers: { cookie: adminCookie },
    });
    expect(testStartRes.statusCode).toBe(302);
    const authUrl = new URL(String(testStartRes.headers.location));
    const oidcStateCookie = extractCookieByName(testStartRes.headers['set-cookie'], 'agy_oidc_state');

    // Entra v2 ID token OMITS `email_verified` and sends `preferred_username` + `tid`
    mockIdp.setNextClaims({
      sub: 'entra-oid-admin-001',
      oid: 'entra-oid-admin-001',
      tid: tenantId,
      preferred_username: 'admin@contoso.example',
      name: 'Contoso Org Admin',
      nonce: authUrl.searchParams.get('nonce'),
    });

    const testCbRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/callback?code=code-test-1&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`,
      headers: { cookie: `${adminCookie}; ${oidcStateCookie}` },
    });
    expect(testCbRes.statusCode).toBe(302);
    const testLoc = String(testCbRes.headers.location ?? '');
    expect(testLoc).toContain('/access?');
    expect(testLoc).toContain('sso_test=pass');
    expect(testLoc).toContain(`sourceId=${entraSource.sourceId}`);
    expect(testLoc).toContain('verifiedEmail=admin%40contoso.example');

    // Must NOT overwrite or emit `agy_session` cookie on ?mode=test!
    expect(extractSessionCookie(testCbRes.headers['set-cookie'])).toBe('');

    // Placeholder OIDC_CLIENT_SECRET was stripped and NEVER sent in the PKCE token exchange!
    expect(mockIdp.tokenRequests.length).toBe(1);
    expect(mockIdp.tokenRequests[0].body).not.toContain('client_secret=');

    // Per-source verification is stamped and readiness now unlocks canDisableLocalAuth=true!
    const readinessPass = AuthPostureReadinessResponseSchema.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/identity/auth-posture/readiness',
          headers: { cookie: adminCookie },
        })
      ).json(),
    );
    expect(readinessPass.canDisableLocalAuth).toBe(true);
    expect(readinessPass.verifiedAdminSsoSources).toHaveLength(1);
    expect(readinessPass.verifiedAdminSsoSources[0].sourceId).toBe(entraSource.sourceId);

    // 2. Editing routing config (`entraClientId`) invalidates `lastVerifiedAdminSsoAt`!
    const editRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/identity/sources/${entraSource.sourceId}`,
      headers: { cookie: adminCookie },
      payload: { entraClientId: 'entra-app-client-changed' },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().lastVerifiedAdminSsoAt).toBeNull();

    const readinessInvalidated = AuthPostureReadinessResponseSchema.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/identity/auth-posture/readiness',
          headers: { cookie: adminCookie },
        })
      ).json(),
    );
    expect(readinessInvalidated.canDisableLocalAuth).toBe(false);
    expect(readinessInvalidated.blockers.some((b) => b.code === 'SSO_ADMIN_UNVERIFIED')).toBe(true);

    // Restore original clientId for real login tests below
    await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/identity/sources/${entraSource.sourceId}`,
      headers: { cookie: adminCookie },
      payload: { entraClientId },
    });

    // 3. Explicit `email_verified: false` from Entra is REJECTED with `email_unverified`
    const loginStartBad = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/start?sourceId=${entraSource.sourceId}`,
    });
    const badAuthUrl = new URL(String(loginStartBad.headers.location));
    const badStateCookie = extractCookieByName(loginStartBad.headers['set-cookie'], 'agy_oidc_state');
    mockIdp.setNextClaims({
      sub: 'entra-oid-admin-001',
      oid: 'entra-oid-admin-001',
      tid: tenantId,
      preferred_username: 'admin@contoso.example',
      email_verified: false,
      nonce: badAuthUrl.searchParams.get('nonce'),
    });
    const badCbRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/callback?code=code-bad&state=${encodeURIComponent(badAuthUrl.searchParams.get('state')!)}`,
      headers: { cookie: badStateCookie },
    });
    expect(badCbRes.statusCode).toBe(302);
    expect(badCbRes.headers.location).toBe('/?auth_error=email_unverified');

    // 4. Real OIDC login with Entra omitted `email_verified` + `returnTo` preservation atomically
    //    migrates `standalone_local` -> `entra_id` and preserves `returnTo`!
    const returnToPath = '/device?enrollmentId=enr-test-42';
    const loginStart = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/start?sourceId=${entraSource.sourceId}&returnTo=${encodeURIComponent(returnToPath)}`,
    });
    expect(loginStart.statusCode).toBe(302);
    const loginAuthUrl = new URL(String(loginStart.headers.location));
    const loginStateCookie = extractCookieByName(loginStart.headers['set-cookie'], 'agy_oidc_state');
    mockIdp.setNextClaims({
      sub: 'entra-oid-admin-001',
      oid: 'entra-oid-admin-001',
      tid: tenantId,
      preferred_username: 'admin@contoso.example',
      name: 'Contoso Org Admin',
      nonce: loginAuthUrl.searchParams.get('nonce'),
    });
    const loginCb = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/callback?code=code-login-1&state=${encodeURIComponent(loginAuthUrl.searchParams.get('state')!)}`,
      headers: { cookie: loginStateCookie },
    });
    expect(loginCb.statusCode).toBe(302);
    expect(loginCb.headers.location).toBe(returnToPath);
    const ssoCookie = extractSessionCookie(loginCb.headers['set-cookie']);
    expect(ssoCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    // Verify `users.idpProvider` migrated atomically from standalone_local -> entra_id
    const migratedUser = (await built.services.repo.getUser(adminUser.userId))!;
    expect(migratedUser.idpProvider).toBe('entra_id');
    expect(migratedUser.idpSubject).toBe('entra-oid-admin-001');
    expect(migratedUser.authoritativeSourceId).toBe(entraSource.sourceId);

    // /portal/whoami surfaces accurate `authMethod: 'oidc'`
    const whoamiSso = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: { cookie: ssoCookie },
    });
    expect(whoamiSso.statusCode).toBe(200);
    expect(whoamiSso.json().authMethod).toBe('oidc');

    // Open-redirect returnTo (`//evil.example` / `https://evil.example`) is safely stripped to `/`
    const evilStart = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/start?sourceId=${entraSource.sourceId}&returnTo=${encodeURIComponent('//evil.example/steal')}`,
    });
    const evilUrl = new URL(String(evilStart.headers.location));
    const evilState = extractCookieByName(evilStart.headers['set-cookie'], 'agy_oidc_state');
    mockIdp.setNextClaims({
      sub: 'entra-oid-admin-001',
      oid: 'entra-oid-admin-001',
      tid: tenantId,
      preferred_username: 'admin@contoso.example',
      nonce: evilUrl.searchParams.get('nonce'),
    });
    const evilCb = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/callback?code=code-evil&state=${encodeURIComponent(evilUrl.searchParams.get('state')!)}`,
      headers: { cookie: evilState },
    });
    expect(evilCb.statusCode).toBe(302);
    expect(evilCb.headers.location).toBe('/');
  });

  // -------------------------------------------------------------------------
  // 5. SAML 2.0 Hardening: Exc-C14N, XSW Rejection, Replay Defense, InResponseTo,
  //    ?mode=test, Browser auth_error Redirects & returnTo Preservation
  // -------------------------------------------------------------------------
  it('enforces SAML 2.0 Exc-C14N, XSW defenses, Assertion-ID replay defense, InResponseTo validation, ?mode=test, and browser redirects', async () => {
    expect(typeof canonicalizeExclusiveC14n).toBe('function');
    const { mockRedis } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'bootstrap',
        authMode: 'local_pilot',
        idpProvider: 'standalone_local',
        controlPlaneHost: 'https://cp.corp.example',
        bootstrapAdminEmail: 'saml.admin@corp.example',
        bootstrapAdminPassword: 'SamlBootstrapPassword2026!',
        bootstrapForcePasswordChange: false,
        bootstrapSkipWizard: true,
        sessionSecret: TEST_SESSION_SECRET,
      },
      { redisClient: mockRedis },
    );

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

    const adminUser = (await built.services.repo.getUserByEmail('saml.admin@corp.example'))!;
    const adminCookie = await buildCookieForUser(built, adminUser);

    const samlSource = (
      await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sources',
        headers: { cookie: adminCookie },
        payload: {
          sourceId: 'saml-corp',
          name: 'Corporate SAML 2.0',
          provider: 'saml_sso',
          enabled: true,
          isPrimary: true,
          priority: 10,
          allowedDomains: ['corp.example'],
          samlEntityId: 'https://idp.corp.example/saml/metadata',
          samlSsoUrl: 'https://idp.corp.example/saml/sso',
          samlCertificatePem: publicKeyPem,
          roleManagementMode: 'platform_managed',
          unmappedUserPolicy: 'jit_default_team',
        },
      })
    ).json() as IdpSourceConfig;

    // 1. SP metadata advertises AuthnRequestsSigned="false" and WantAssertionsSigned="true"
    const metaRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/saml/metadata/${samlSource.sourceId}`,
      headers: { host: 'cp.corp.example', 'x-forwarded-proto': 'https' },
    });
    expect(metaRes.statusCode).toBe(200);
    expect(metaRes.body).toContain('AuthnRequestsSigned="false"');
    expect(metaRes.body).toContain('WantAssertionsSigned="true"');

    const spEntityId = `https://cp.corp.example/api/v1/auth/saml/metadata/${samlSource.sourceId}`;
    const acsUrl = 'https://cp.corp.example/api/v1/auth/saml/acs';

    // 2. Unsolicited IdP-initiated SAML POST (missing InResponseTo/state) is rejected with browser redirect
    const unsolicited = buildExcC14nSamlResponse({
      issuer: 'https://idp.corp.example/saml/metadata',
      audience: spEntityId,
      destination: acsUrl,
      email: 'saml.admin@corp.example',
      displayName: 'SAML Admin',
      privateKey,
    });
    const unsolicitedRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.corp.example',
        'x-forwarded-proto': 'https',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(unsolicited.base64)}`,
    });
    expect(unsolicitedRes.statusCode).toBe(302);
    expect(unsolicitedRes.headers.location).toBe('/?auth_error=saml_in_response_to_mismatch');

    // 3. Interactive SAML Test (`?mode=test`) stamps per-source verification without overwriting agy_session
    const testStart = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/saml/start?sourceId=${samlSource.sourceId}&mode=test&returnTo=%2Faccess`,
      headers: { host: 'cp.corp.example', 'x-forwarded-proto': 'https', cookie: adminCookie },
    });
    expect(testStart.statusCode).toBe(302);
    const testStartInfo = extractSamlStartRequestIdAndRelay(String(testStart.headers.location));
    const testStateCookie = extractCookieByName(testStart.headers['set-cookie'], 'agy_saml_state');
    const testSamlResp = buildExcC14nSamlResponse({
      issuer: 'https://idp.corp.example/saml/metadata',
      audience: spEntityId,
      destination: acsUrl,
      email: 'saml.admin@corp.example',
      displayName: 'SAML Admin',
      inResponseTo: testStartInfo.requestId,
      privateKey,
    });
    const testAcsRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.corp.example',
        'x-forwarded-proto': 'https',
        cookie: `${adminCookie}; ${testStateCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(testSamlResp.base64)}&RelayState=${encodeURIComponent(testStartInfo.relayState)}`,
    });
    expect(testAcsRes.statusCode).toBe(302);
    expect(String(testAcsRes.headers.location)).toContain('/access?');
    expect(String(testAcsRes.headers.location)).toContain('sso_test=pass');
    expect(String(testAcsRes.headers.location)).toContain(`sourceId=${samlSource.sourceId}`);
    expect(extractSessionCookie(testAcsRes.headers['set-cookie'])).toBe('');

    // Verify per-source verification recorded
    const verifiedSamlSrc = await built.services.repo.getIdpSource(samlSource.sourceId);
    expect(verifiedSamlSrc?.lastVerifiedAdminSsoAt).toBeTruthy();

    // 4. SP-initiated Login with Exc-C14N + returnTo preservation -> sets am:'saml', migrates standalone_local -> saml_sso
    const loginStart = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/saml/start?sourceId=${samlSource.sourceId}&returnTo=%2Fdevice%3FenrollmentId%3Dsaml-99`,
      headers: { host: 'cp.corp.example', 'x-forwarded-proto': 'https' },
    });
    expect(loginStart.statusCode).toBe(302);
    const loginInfo = extractSamlStartRequestIdAndRelay(String(loginStart.headers.location));
    const loginStateCookie = extractCookieByName(loginStart.headers['set-cookie'], 'agy_saml_state');

    const validLoginResp = buildExcC14nSamlResponse({
      issuer: 'https://idp.corp.example/saml/metadata',
      audience: spEntityId,
      destination: acsUrl,
      email: 'saml.admin@corp.example',
      displayName: 'SAML Admin',
      inResponseTo: loginInfo.requestId,
      privateKey,
    });

    const acsOk = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.corp.example',
        'x-forwarded-proto': 'https',
        cookie: loginStateCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(validLoginResp.base64)}&RelayState=${encodeURIComponent(loginInfo.relayState)}`,
    });
    expect(acsOk.statusCode).toBe(302);
    expect(acsOk.headers.location).toBe('/device?enrollmentId=saml-99');
    const samlCookie = extractSessionCookie(acsOk.headers['set-cookie']);
    expect(samlCookie).toContain(`${SESSION_COOKIE_NAME}=`);

    const whoamiSaml = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: { cookie: samlCookie },
    });
    expect(whoamiSaml.json().authMethod).toBe('saml');
    expect((await built.services.repo.getUser(adminUser.userId))?.idpProvider).toBe('saml_sso');

    // 5. Replaying the exact same signed Assertion ID is BLOCKED (`saml_replay_detected`)
    const replayRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.corp.example',
        'x-forwarded-proto': 'https',
        cookie: loginStateCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(validLoginResp.base64)}&RelayState=${encodeURIComponent(loginInfo.relayState)}`,
    });
    expect(replayRes.statusCode).toBe(302);
    expect(replayRes.headers.location).toBe('/?auth_error=saml_replay_detected');

    // 6. XSW Attack #1 (multiple Assertions), #2 (wrapped signature inside Extensions),
    //    and #3 (duplicate ID collision) are ALL strictly rejected!
    for (const variant of [
      { label: 'multi_assertion', opts: { injectSecondEvilAssertion: true } },
      { label: 'wrapped_extensions', opts: { wrapSignatureInExtensions: true } },
      { label: 'duplicate_id', opts: { duplicateAssertionIdCollision: true } },
    ] as const) {
      const xswStart = await built.app.inject({
        method: 'GET',
        url: `/api/v1/auth/saml/start?sourceId=${samlSource.sourceId}`,
        headers: { host: 'cp.corp.example', 'x-forwarded-proto': 'https' },
      });
      const xswInfo = extractSamlStartRequestIdAndRelay(String(xswStart.headers.location));
      const xswStateCookie = extractCookieByName(xswStart.headers['set-cookie'], 'agy_saml_state');
      const xswPayload = buildExcC14nSamlResponse({
        issuer: 'https://idp.corp.example/saml/metadata',
        audience: spEntityId,
        destination: acsUrl,
        email: 'saml.admin@corp.example',
        displayName: 'SAML Admin',
        inResponseTo: xswInfo.requestId,
        privateKey,
        ...variant.opts,
      });

      const xswJsonRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/saml/acs',
        headers: {
          host: 'cp.corp.example',
          'x-forwarded-proto': 'https',
          cookie: xswStateCookie,
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        payload: `SAMLResponse=${encodeURIComponent(xswPayload.base64)}&RelayState=${encodeURIComponent(xswInfo.relayState)}`,
      });
      expect(xswJsonRes.statusCode, `XSW ${variant.label} JSON`).toBe(401);
      expect(xswJsonRes.json().code, `XSW ${variant.label} code`).toBe('SAML_XSW_DETECTED');

      const xswBrowserRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/saml/acs',
        headers: {
          host: 'cp.corp.example',
          'x-forwarded-proto': 'https',
          cookie: xswStateCookie,
          'content-type': 'application/x-www-form-urlencoded',
        },
        payload: `SAMLResponse=${encodeURIComponent(xswPayload.base64)}&RelayState=${encodeURIComponent(xswInfo.relayState)}`,
      });
      expect(xswBrowserRes.statusCode, `XSW ${variant.label} browser`).toBe(302);
      expect(xswBrowserRes.headers.location, `XSW ${variant.label} redirect`).toBe(
        '/?auth_error=saml_assertion_invalid',
      );
    }

    // 7. Mismatched InResponseTo is rejected
    const wrongIrtStart = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/saml/start?sourceId=${samlSource.sourceId}`,
      headers: { host: 'cp.corp.example', 'x-forwarded-proto': 'https' },
    });
    const wrongIrtInfo = extractSamlStartRequestIdAndRelay(String(wrongIrtStart.headers.location));
    const wrongIrtStateCookie = extractCookieByName(
      wrongIrtStart.headers['set-cookie'],
      'agy_saml_state',
    );
    const wrongIrtPayload = buildExcC14nSamlResponse({
      issuer: 'https://idp.corp.example/saml/metadata',
      audience: spEntityId,
      destination: acsUrl,
      email: 'saml.admin@corp.example',
      displayName: 'SAML Admin',
      inResponseTo: '_wrong_request_id_999',
      privateKey,
    });
    const wrongIrtRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        host: 'cp.corp.example',
        'x-forwarded-proto': 'https',
        cookie: wrongIrtStateCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `SAMLResponse=${encodeURIComponent(wrongIrtPayload.base64)}&RelayState=${encodeURIComponent(wrongIrtInfo.relayState)}`,
    });
    expect(wrongIrtRes.statusCode).toBe(302);
    expect(wrongIrtRes.headers.location).toBe('/?auth_error=saml_in_response_to_mismatch');
  });

  // -------------------------------------------------------------------------
  // 6. Anti-Lockout Guards, Zero-Gap Option A Cutover & Post-Disablement Enforcement
  // -------------------------------------------------------------------------
  it('blocks all 4 lockout holes and enforces Option A zero-gap idp_only cutover (sessions, passwords, local creation, broker refresh)', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      idpProvider: 'standalone_local',
      controlPlaneHost: 'https://cp.corp.example',
      bootstrapAdminEmail: 'boss@corp.example',
      bootstrapAdminPassword: 'BossInitialPassword2026!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
    });

    const boss = (await built.services.repo.getUserByEmail('boss@corp.example'))!;
    const bossCookie = await buildCookieForUser(built, boss);
    const teams = await built.services.repo.listTeams();
    const defaultTeam = teams[0];

    // Add an unlinked local-only developer + active agy-connect DPoP device
    const localDev = await built.services.repo.createUser({
      email: 'local.dev@corp.example',
      displayName: 'Local Dev',
      orgId: defaultTeam.orgId,
      buId: defaultTeam.buId,
      teamId: defaultTeam.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'standalone_local:local.dev@corp.example',
    });
    await built.services.repo.setUserPasswordHash(localDev.userId, hashPassword('LocalDevPass2026!'));
    const localDevCookie = await buildCookieForUser(built, localDev);

    // Enroll a real DPoP device for localDev
    const { privateKey: devDpopPriv, publicKey: devDpopPub } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    });
    const devPublicJwk = devDpopPub.export({ format: 'jwk' }) as EcP256PublicJwk;
    const devThumbprint = computeJwkThumbprint(devPublicJwk);
    const rawRefreshToken = 'rt_unlinked_local_device_token_0123456789abcdef';
    const localDevice = await built.services.repo.createEnrolledDevice({
      userId: localDev.userId,
      deviceName: 'Local MacBook',
      os: 'macos',
      arch: 'arm64',
      clientVersion: '1.0.0',
      publicJwkJson: JSON.stringify(devPublicJwk),
      jwkThumbprint: devThumbprint,
      refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(rawRefreshToken),
      refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });

    // Connect an OIDC IdP source (unverified so far)
    const oidcSource = (
      await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/sources',
        headers: { cookie: bossCookie },
        payload: {
          sourceId: 'okta-corp',
          name: 'Okta Corp',
          provider: 'generic_oidc',
          enabled: true,
          isPrimary: true,
          priority: 10,
          oidcIssuerUrl: 'https://okta.corp.example/oauth2/default',
          oidcClientId: 'okta-client-id-1',
          roleManagementMode: 'platform_managed',
        },
      })
    ).json() as IdpSourceConfig;

    // Manually creating an external-provider org_admin MUST NOT bypass SSO verification!
    const fakeExternalAdmin = await built.services.repo.createUser({
      email: 'unverified.sso.admin@corp.example',
      displayName: 'Unverified External Admin',
      orgId: defaultTeam.orgId,
      buId: defaultTeam.buId,
      teamId: defaultTeam.teamId,
      role: 'org_admin',
      status: 'active',
      idpProvider: 'generic_oidc',
      idpSubject: 'manual-sub-never-logged-in',
    });
    const linkedSsoAdminCookie = await buildCookieForUser(built, fakeExternalAdmin, 'oidc');

    // Hole #1: PUT /identity/auth-posture blocked (409 SSO_ADMIN_UNVERIFIED)
    const blockPosture = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/auth-posture',
      headers: { cookie: bossCookie },
      payload: { localAuthEnabled: false },
    });
    expect(blockPosture.statusCode).toBe(409);
    expect(blockPosture.json().code).toBe('SSO_ADMIN_UNVERIFIED');

    // Hole #2: PUT /identity/config blocked (409 SSO_ADMIN_UNVERIFIED)
    const blockConfig = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: { cookie: bossCookie },
      payload: { bootstrapAdminRetired: true },
    });
    expect(blockConfig.statusCode).toBe(409);
    expect(blockConfig.json().code).toBe('SSO_ADMIN_UNVERIFIED');

    // Hole #3: POST /ops/import-config CANNOT bypass SSO verification!
    // Without applySecuritySettings=true, security-sensitive idpConfig fields are ignored;
    // with applySecuritySettings=true, posture safety rejects with 409 SSO_ADMIN_UNVERIFIED.
    const importPayloadConfig = {
      schemaVersion: '1.0',
      organizations: [],
      businessUnits: [],
      teams: [],
      budgetPolicies: [],
      models: [],
      idpConfig: { bootstrapAdminRetired: true, localAuthEnabled: false },
    };
    const ignoredImport = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: { cookie: bossCookie },
      payload: { config: importPayloadConfig },
    });
    expect(ignoredImport.statusCode).toBe(200);
    expect((await built.services.repo.getIdpConfig()).bootstrapAdminRetired).toBe(false);

    const blockImport = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: { cookie: bossCookie },
      payload: {
        applySecuritySettings: true,
        config: importPayloadConfig,
      },
    });
    expect(blockImport.statusCode).toBe(409);
    expect(blockImport.json().code).toBe('SSO_ADMIN_UNVERIFIED');

    // Readiness previews exact unlinked local users & active devices
    const readinessBefore = AuthPostureReadinessResponseSchema.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/identity/auth-posture/readiness',
          headers: { cookie: bossCookie },
        })
      ).json(),
    );
    expect(readinessBefore.canDisableLocalAuth).toBe(false);
    expect(readinessBefore.unlinkedLocalUsersCount).toBe(2); // boss + localDev
    expect(readinessBefore.unlinkedLocalDeviceCount).toBe(1);

    // Record REAL verified org_admin SSO on okta-corp (no group mapping needed in platform_managed!)
    await built.services.repo.recordIdpSourceSsoVerification(oidcSource.sourceId, {
      verifiedAt: new Date().toISOString(),
      isOrgAdmin: true,
      email: fakeExternalAdmin.email,
    });

    // POST /onboarding/complete succeeds in platform_managed mode without org_admin group mapping!
    const completeOk = await built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/complete',
      headers: { cookie: linkedSsoAdminCookie },
      payload: { retireBootstrapAdmin: true, autoRedirectSso: true },
    });
    expect(completeOk.statusCode).toBe(200);
    expect(completeOk.json().idpConfig.bootstrapAdminRetired).toBe(true);
    expect(completeOk.json().idpConfig.autoRedirectSso).toBe(true);

    // 1. Unlinked local developer's browser cookie is IMMEDIATELY revoked (401 SESSION_REVOKED)
    const revokedDevRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: localDevCookie },
    });
    expect(revokedDevRes.statusCode).toBe(401);
    expect(revokedDevRes.json().code).toBe('SESSION_REVOKED');

    // 2. Unlinked local developer's agy-connect DPoP token refresh is REJECTED (403 LOCAL_AUTH_DISABLED)
    const dpopProof = await createDpopProof({
      privateKey: devDpopPriv,
      publicJwk: devPublicJwk,
      htm: 'POST',
      htu: 'https://cp.corp.example/api/v1/broker/token/refresh',
    });
    const refreshBlocked = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token/refresh',
      headers: { dpop: dpopProof },
      payload: {
        deviceId: localDevice.deviceId,
        refreshToken: rawRefreshToken,
      },
    });
    expect(refreshBlocked.statusCode).toBe(403);
    expect(refreshBlocked.json().code).toBe('LOCAL_AUTH_DISABLED');

    // 3. Hole #4: Disabling, converting to standalone_local, or deleting the LAST active external IdP
    //    while localAuthEnabled=false is blocked with 409 LAST_ACTIVE_IDP_REQUIRED!
    const disableLastIdp = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/identity/sources/${oidcSource.sourceId}`,
      headers: { cookie: linkedSsoAdminCookie },
      payload: { enabled: false },
    });
    expect(disableLastIdp.statusCode).toBe(409);
    expect(disableLastIdp.json().code).toBe('LAST_ACTIVE_IDP_REQUIRED');

    const convertLastIdp = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/identity/sources/${oidcSource.sourceId}`,
      headers: { cookie: linkedSsoAdminCookie },
      payload: { provider: 'standalone_local' },
    });
    expect(convertLastIdp.statusCode).toBe(409);
    expect(convertLastIdp.json().code).toBe('LAST_ACTIVE_IDP_REQUIRED');

    const deleteLastIdp = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/identity/sources/${oidcSource.sourceId}`,
      headers: { cookie: linkedSsoAdminCookie },
    });
    expect(deleteLastIdp.statusCode).toBe(409);
    expect(deleteLastIdp.json().code).toBe('LAST_ACTIVE_IDP_REQUIRED');

    // 4. All post-disablement local auth mutations are strictly blocked even under AUTH_MODE=local_pilot!
    const blockedChangePw = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { cookie: linkedSsoAdminCookie },
      payload: { currentPassword: 'OldPassword2026!', newPassword: 'NewPassword2026!' },
    });
    expect(blockedChangePw.statusCode).toBe(403);
    expect(blockedChangePw.json().code).toBe('LOCAL_AUTH_DISABLED');

    const blockedAdminSetPw = await built.app.inject({
      method: 'POST',
      url: `/api/v1/hierarchy/users/${localDev.userId}/password`,
      headers: { cookie: linkedSsoAdminCookie },
      payload: { password: 'AnotherStrongPassword2026!' },
    });
    expect(blockedAdminSetPw.statusCode).toBe(403);
    expect(blockedAdminSetPw.json().code).toBe('LOCAL_AUTH_DISABLED');

    const blockedCreateLocalUser = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      headers: { cookie: linkedSsoAdminCookie },
      payload: {
        email: 'sneaky.local@corp.example',
        displayName: 'Sneaky Local',
        orgId: defaultTeam.orgId,
        buId: defaultTeam.buId,
        teamId: defaultTeam.teamId,
        idpProvider: 'standalone_local',
        password: 'SneakyPassword2026!',
      },
    });
    expect(blockedCreateLocalUser.statusCode).toBe(403);
    expect(blockedCreateLocalUser.json().code).toBe('LOCAL_AUTH_DISABLED');

    const blockedRegister = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'new.dev@corp.example',
        displayName: 'New Dev',
        password: 'NewDevPassword2026!',
        teamId: defaultTeam.teamId,
      },
    });
    expect(blockedRegister.statusCode).toBe(403);
    expect(blockedRegister.json().code).toBe('LOCAL_AUTH_DISABLED');

    // 5. Re-enabling Platform Auth via PUT /identity/auth-posture clears autoRedirectSso & audits
    const reenableRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/auth-posture',
      headers: { cookie: linkedSsoAdminCookie },
      payload: { localAuthEnabled: true },
    });
    expect(reenableRes.statusCode).toBe(200);
    expect(reenableRes.json().localAuthEnabled).toBe(true);
    expect(reenableRes.json().autoRedirectSso).toBe(false);
    expect(reenableRes.json().authPosture).toBe('hybrid');

    const postureAudits = await built.services.repo.listAdminAuditEvents({
      action: 'auth.posture_changed',
    });
    expect(postureAudits.events.length).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // 7. Break-Glass Recovery under BOTH idp_only (local_pilot) AND gcp_identity
  // -------------------------------------------------------------------------
  it('supports audited org_admin break-glass recovery (with MFA) under both idp_only and gcp_identity', async () => {
    // Part A: idp_only under local_pilot with ALLOW_BOOTSTRAP_RECOVERY=true
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      idpProvider: 'standalone_local',
      allowBootstrapRecovery: true,
      bootstrapAdminEmail: 'breakglass.admin@corp.example',
      bootstrapAdminPassword: 'BreakGlassAdminPass2026!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
    });

    const admin = (await built.services.repo.getUserByEmail('breakglass.admin@corp.example'))!;
    const teams = await built.services.repo.listTeams();
    const dev = await built.services.repo.createUser({
      email: 'regular.dev@corp.example',
      displayName: 'Regular Dev',
      orgId: teams[0].orgId,
      buId: teams[0].buId,
      teamId: teams[0].teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'standalone_local:regular.dev@corp.example',
    });
    await built.services.repo.setUserPasswordHash(dev.userId, hashPassword('RegularDevPass2026!'));
    await built.services.repo.upsertIdpConfig({ bootstrapAdminRetired: true, localAuthEnabled: false });

    // Non-admin developer is STILL blocked even with ALLOW_BOOTSTRAP_RECOVERY=true
    const devBlocked = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: dev.email, password: 'RegularDevPass2026!' },
    });
    expect(devBlocked.statusCode).toBe(403);
    expect(devBlocked.json().code).toBe('LOCAL_AUTH_DISABLED');

    // Active org_admin succeeds -> authMethod='break_glass' + high-severity audit log
    const bgLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: admin.email, password: 'BreakGlassAdminPass2026!' },
    });
    expect(bgLogin.statusCode).toBe(200);
    expect(bgLogin.json().authMethod).toBe('break_glass');
    const bgCookie = extractSessionCookie(bgLogin.headers['set-cookie']);

    const whoamiBg = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/whoami',
      headers: { cookie: bgCookie },
    });
    expect(whoamiBg.json().authMethod).toBe('break_glass');

    const bgAudits = await built.services.repo.listAdminAuditEvents({
      action: 'auth.bootstrap_recovery_login',
    });
    expect(bgAudits.events.some((e: AdminAuditEvent) => e.targetId === admin.userId)).toBe(true);

    await built.app.close();
    built = null;

    // Part B: AUTH_MODE=gcp_identity + ALLOW_BOOTSTRAP_RECOVERY=true -> agy_session coexists!
    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      allowBootstrapRecovery: true,
      idpProvider: 'gcp_cloud_identity',
      bootstrapAdminEmail: 'iap.breakglass@corp.example',
      bootstrapAdminPassword: 'IapBreakGlassPass2026!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
    });

    const methodsIap = PublicLoginMethodsResponseSchema.parse(
      (await built.app.inject({ method: 'GET', url: '/api/v1/auth/methods' })).json(),
    );
    expect(methodsIap.authPosture).toBe('iap_enforced');
    expect(methodsIap.iapProtected).toBe(true);
    expect(methodsIap.breakGlassAvailable).toBe(true);
    expect(methodsIap.localAuthEnabled).toBe(false);

    const iapBgLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'iap.breakglass@corp.example', password: 'IapBreakGlassPass2026!' },
    });
    expect(iapBgLogin.statusCode).toBe(200);
    expect(iapBgLogin.json().authMethod).toBe('break_glass');
    const iapBgCookie = extractSessionCookie(iapBgLogin.headers['set-cookie']);

    // Protected route works with break-glass agy_session cookie even without IAP headers!
    const overviewRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie: iapBgCookie },
    });
    expect(overviewRes.statusCode).toBe(200);
  });

  // -------------------------------------------------------------------------
  // 8. Public /auth/methods (Zero Infra Leaks), Privacy-Preserving /auth/discover (HRD),
  //    /auth/teams Gating, and Sanitized Unauthenticated /ops/capabilities
  // -------------------------------------------------------------------------
  it('serves zero-leak /auth/methods, privacy-preserving HRD /auth/discover, gated /auth/teams, and sanitized unauth /ops/capabilities', async () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const samlCertPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

    built = await buildApp({
      sqlitePath: ':memory:',
      seedMode: 'bootstrap',
      authMode: 'local_pilot',
      idpProvider: 'standalone_local',
      bqFinopsTable: 'secret-gcp-proj.finops_ds.events',
      selfServeAllowedDomains: ['secret-domain.example'],
      allowBootstrapRecovery: false,
      bootstrapAdminEmail: 'admin@hq.example',
      bootstrapAdminPassword: 'HqAdminPassword2026!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: false,
      sessionSecret: TEST_SESSION_SECRET,
    });

    const admin = (await built.services.repo.getUserByEmail('admin@hq.example'))!;
    const adminCookie = await buildCookieForUser(built, admin);

    // 1. /auth/teams strictly returns 403 when self-registration or onboarding is incomplete
    const teamsBlocked = await built.app.inject({ method: 'GET', url: '/api/v1/auth/teams' });
    expect(teamsBlocked.statusCode).toBe(403);
    expect(teamsBlocked.json().code).toBe('SELF_REGISTRATION_DISABLED');

    // Enable onboarding + allowLocalSelfRegistration -> /auth/teams returns 200
    await built.services.repo.upsertOnboardingState({ completed: true, currentStep: 4 });
    await built.services.repo.upsertIdpConfig({ allowLocalSelfRegistration: true });
    const teamsAllowed = await built.app.inject({ method: 'GET', url: '/api/v1/auth/teams' });
    expect(teamsAllowed.statusCode).toBe(200);
    expect(teamsAllowed.json().teams.length).toBeGreaterThanOrEqual(1);

    // Configure 2 external sources: OIDC (hq.example, shared.example) + SAML 2.0 (subsidiary.example, shared.example)
    await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/sources',
      headers: { cookie: adminCookie },
      payload: {
        sourceId: 'google-hq',
        name: 'Google Workspace HQ',
        provider: 'gcp_cloud_identity',
        enabled: true,
        isPrimary: true,
        priority: 10,
        gcpClientId: 'google-client-hq.apps.googleusercontent.com',
        gcpDomain: 'hq.example',
        allowedDomains: ['hq.example', 'shared.example'],
      },
    });
    await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/sources',
      headers: { cookie: adminCookie },
      payload: {
        sourceId: 'saml-sub',
        name: 'Subsidiary SAML',
        provider: 'saml_sso',
        enabled: true,
        isPrimary: false,
        priority: 20,
        allowedDomains: ['subsidiary.example', 'shared.example'],
        samlEntityId: 'https://saml.subsidiary.example/metadata',
        samlSsoUrl: 'https://saml.subsidiary.example/sso',
        samlCertificatePem: samlCertPem,
      },
    });

    // 2. Public GET /api/v1/auth/methods returns both OIDC & SAML, hrdEnabled=true, zero infra leaks
    const methodsRaw = (await built.app.inject({ method: 'GET', url: '/api/v1/auth/methods' })).json();
    const methods = PublicLoginMethodsResponseSchema.parse(methodsRaw);
    expect(methods.authPosture).toBe('hybrid');
    expect(methods.localAuthEnabled).toBe(true);
    expect(methods.hrdEnabled).toBe(true);
    expect(methods.deviceFlowSupported).toBe(true);
    expect(methods.providers).toHaveLength(2);
    expect(methods.providers[0]).toMatchObject({
      sourceId: 'google-hq',
      protocol: 'oidc',
      startUrl: '/api/v1/auth/oidc/start?sourceId=google-hq',
      domainCount: 2,
    });
    expect(methods.providers[1]).toMatchObject({
      sourceId: 'saml-sub',
      protocol: 'saml',
      startUrl: '/api/v1/auth/saml/start?sourceId=saml-sub',
      domainCount: 2,
    });
    // Zero sensitive infra fields on /auth/methods
    const methodsText = JSON.stringify(methodsRaw);
    expect(methodsText).not.toContain('secret-gcp-proj');
    expect(methodsText).not.toContain('secret-domain.example');
    expect(methodsText).not.toContain('hq.example');
    expect(methodsText).not.toContain('subsidiary.example');

    // 3. Privacy-preserving POST /api/v1/auth/discover (domain-only, zero user enumeration!)
    const discoverGoogle = AuthDiscoverResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/discover',
          payload: { email: 'nonexistent.person@hq.example' },
        })
      ).json(),
    );
    expect(discoverGoogle).toMatchObject({
      strategy: 'sso',
      provider: { sourceId: 'google-hq', protocol: 'oidc' },
    });

    const discoverSaml = AuthDiscoverResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/discover',
          payload: { email: 'alice@subsidiary.example' },
        })
      ).json(),
    );
    expect(discoverSaml).toMatchObject({
      strategy: 'sso',
      provider: { sourceId: 'saml-sub', protocol: 'saml' },
    });

    // Overlapping domain -> choose
    const discoverAmbiguous = AuthDiscoverResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/discover',
          payload: { email: 'both@shared.example' },
        })
      ).json(),
    );
    expect(discoverAmbiguous).toEqual({ strategy: 'choose' });

    // Unknown domain when localAuthEnabled=true -> local (identical for existing vs non-existing users!)
    const discoverLocalUnknown = AuthDiscoverResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/discover',
          payload: { email: 'nobody@contractor.example' },
        })
      ).json(),
    );
    expect(discoverLocalUnknown).toEqual({ strategy: 'local' });

    // Unknown domain when localAuthEnabled=false -> choose
    await built.services.repo.upsertIdpConfig({ bootstrapAdminRetired: true, localAuthEnabled: false });
    const discoverIdpOnlyUnknown = AuthDiscoverResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/discover',
          payload: { email: 'nobody@contractor.example' },
        })
      ).json(),
    );
    expect(discoverIdpOnlyUnknown).toEqual({ strategy: 'choose' });

    // 4. Unauthenticated /api/v1/ops/capabilities strips all sensitive fields & per-source domains,
    //    while authenticated /api/v1/ops/capabilities includes them + unified enabledSsoSources!
    const unauthCapsRaw = (
      await built.app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })
    ).json();
    const unauthCaps = OpsCapabilitiesSchema.parse(unauthCapsRaw);
    expect(unauthCaps.gcpProjectId).toBeUndefined();
    expect(unauthCaps.controlPlaneServiceAccountEmail).toBeUndefined();
    expect(unauthCaps.allowedPrivateEndpointHosts).toBeUndefined();
    expect(unauthCaps.activePhase1KeyCount).toBeUndefined();
    expect(unauthCaps.activeEnrolledDeviceCount).toBeUndefined();
    expect(unauthCaps.scimBaseUrl).toBeUndefined();
    expect(unauthCaps.selfServeAllowedDomains).toBeUndefined();
    expect(unauthCaps.emailTransport).toBeUndefined();
    expect(unauthCaps.allowBootstrapRecovery).toBe(false);
    expect(unauthCaps.localAuthEnabled).toBe(false);
    expect(unauthCaps.authPosture).toBe('idp_only');
    expect(unauthCaps.enabledSsoSources).toHaveLength(2);
    expect(unauthCaps.enabledSsoSources?.[0].allowedDomains).toBeUndefined();
    expect(unauthCaps.enabledOidcSources?.[0].allowedDomains).toBeUndefined();

    // Authenticated admin sees all ops fields + per-source allowedDomains
    const freshAdmin = (await built.services.repo.getUser(admin.userId))!;
    const freshAdminCookie = await buildCookieForUser(built, freshAdmin, 'oidc');
    const authCaps = OpsCapabilitiesSchema.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/ops/capabilities',
          headers: { cookie: freshAdminCookie },
        })
      ).json(),
    );
    expect(authCaps.gcpProjectId).toBe('secret-gcp-proj');
    expect(authCaps.selfServeAllowedDomains).toEqual(['secret-domain.example']);
    expect(authCaps.emailTransport).toBe('none');
    expect(authCaps.scimBaseUrl).toBeTruthy();
    expect(authCaps.enabledSsoSources).toHaveLength(2);
    expect(authCaps.enabledSsoSources?.[0].allowedDomains).toEqual(['hq.example', 'shared.example']);
  });

  // -------------------------------------------------------------------------
  // 9. Anti-Lockout Hardening on PUT /identity/config, /ops/import-config,
  //    SAML InResponseTo/Duplicate-Attr Hardening, OIDC login_hint, & HRD Gating
  // -------------------------------------------------------------------------
  it('blocks simultaneous routing mutation + local auth disablement, blocks deconfiguring sole IdP in idp_only, and hardens SAML & OIDC login_hint', async () => {
    const oidcIssuer = 'https://login.hardening.example/oauth2/v2.0';
    const oidcClientId = 'hardening-oidc-client';
    const mockOidc = await createMockOidcIdp(oidcIssuer, oidcClientId);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const samlCertPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

    built = await buildApp(
      {
        sqlitePath: ':memory:',
        seedMode: 'bootstrap',
        authMode: 'local_pilot',
        idpProvider: 'standalone_local',
        bootstrapAdminEmail: 'admin@hardening.example',
        bootstrapAdminPassword: 'HardeningAdminPassword2026!',
        bootstrapForcePasswordChange: false,
        bootstrapSkipWizard: true,
        sessionSecret: TEST_SESSION_SECRET,
      },
      { oidcFetchImpl: mockOidc.fetchImpl },
    );

    const admin = (await built.services.repo.getUserByEmail('admin@hardening.example'))!;
    const adminCookie = await buildCookieForUser(built, admin);

    // Connect primary OIDC source & stamp verified admin SSO on it
    await built.services.repo.upsertIdpConfig({
      activeProvider: 'generic_oidc',
      oidcIssuerUrl: oidcIssuer,
      oidcClientId,
    });
    const sourcesAfterOidc = await built.services.repo.listIdpSources();
    const primarySrc = sourcesAfterOidc.find((s) => s.isPrimary)!;
    await built.services.repo.recordIdpSourceSsoVerification(primarySrc.sourceId, {
      isOrgAdmin: true,
      email: admin.email,
    });

    // 1. OIDC /start forwards sanitized `login_hint` cleanly to the IdP authorize URL
    const startWithHint = await built.app.inject({
      method: 'GET',
      url: `/api/v1/auth/oidc/start?sourceId=${encodeURIComponent(primarySrc.sourceId)}&login_hint=${encodeURIComponent('dev@hardening.example')}`,
    });
    expect(startWithHint.statusCode).toBe(302);
    const authorizeUrl = new URL(String(startWithHint.headers.location));
    expect(authorizeUrl.searchParams.get('login_hint')).toBe('dev@hardening.example');

    // 2. Simultaneous routing change + disable local auth on PUT /identity/config MUST return 409 SSO_ADMIN_UNVERIFIED
    const simultaneousBypass = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: { cookie: adminCookie },
      payload: {
        oidcIssuerUrl: 'https://untested-other-idp.example/oauth2/v2.0',
        bootstrapAdminRetired: true,
      },
    });
    expect(simultaneousBypass.statusCode).toBe(409);
    expect(simultaneousBypass.json().code).toBe('SSO_ADMIN_UNVERIFIED');

    // 3. Same simultaneous routing change + disable via POST /ops/import-config MUST return 409 SSO_ADMIN_UNVERIFIED
    const exportRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/export-config',
      headers: { cookie: adminCookie },
    });
    expect(exportRes.statusCode).toBe(200);
    const exportedConfig = exportRes.json();
    const importSimultaneousRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: { cookie: adminCookie },
      payload: {
        dryRun: false,
        applySecuritySettings: true,
        config: {
          ...exportedConfig,
          idpConfig: {
            ...exportedConfig.idpConfig,
            oidcIssuerUrl: 'https://untested-import-idp.example/oauth2/v2.0',
            bootstrapAdminRetired: true,
          },
        },
      },
    });
    expect(importSimultaneousRes.statusCode).toBe(409);
    expect(importSimultaneousRes.json().code).toBe('SSO_ADMIN_UNVERIFIED');

    // 4. Legitimately switch to idp_only (without mutating verified issuer)
    const disableRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/auth-posture',
      headers: { cookie: adminCookie },
      payload: { localAuthEnabled: false },
    });
    expect(disableRes.statusCode).toBe(200);

    // Re-issue admin cookie with `oidc` authMethod (local session was bumped on cutover)
    const freshAdmin = (await built.services.repo.getUser(admin.userId))!;
    const ssoAdminCookie = await buildCookieForUser(built, freshAdmin, 'oidc');

    // 5. While in idp_only, PUT /identity/config switching sole IdP to standalone_local MUST return 409 LAST_ACTIVE_IDP_REQUIRED
    const breakSoleViaConfig = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/identity/config',
      headers: { cookie: ssoAdminCookie },
      payload: { activeProvider: 'standalone_local' },
    });
    expect(breakSoleViaConfig.statusCode).toBe(409);
    expect(breakSoleViaConfig.json().code).toBe('LAST_ACTIVE_IDP_REQUIRED');

    // 6. Same via /ops/import-config MUST also return 409 LAST_ACTIVE_IDP_REQUIRED
    const breakSoleViaImport = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: { cookie: ssoAdminCookie },
      payload: {
        dryRun: false,
        applySecuritySettings: true,
        config: {
          ...exportedConfig,
          idpConfig: {
            ...exportedConfig.idpConfig,
            activeProvider: 'standalone_local',
            bootstrapAdminRetired: true,
          },
        },
      },
    });
    expect(breakSoleViaImport.statusCode).toBe(409);
    expect(breakSoleViaImport.json().code).toBe('LAST_ACTIVE_IDP_REQUIRED');

    // 7. When 2 enabled SSO sources have NO routing domains, hrdEnabled is false
    await built.app.inject({
      method: 'POST',
      url: '/api/v1/identity/sources',
      headers: { cookie: ssoAdminCookie },
      payload: {
        sourceId: 'saml-no-domains',
        name: 'SAML Without Domains',
        provider: 'saml_sso',
        enabled: true,
        isPrimary: false,
        priority: 20,
        allowedDomains: [],
        samlEntityId: 'https://saml.nodomain.example/entity',
        samlSsoUrl: 'https://saml.nodomain.example/sso',
        samlCertificatePem: samlCertPem,
      },
    });
    const methodsNoDomain = (
      await built.app.inject({ method: 'GET', url: '/api/v1/auth/methods' })
    ).json();
    expect(methodsNoDomain.providers).toHaveLength(2);
    expect(methodsNoDomain.hrdEnabled).toBe(false);

    // 8. SAML strict XML parser rejects duplicate attribute injection (e.g. duplicate ID)
    const dupAttrXml =
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r1" Version="2.0">` +
      `<saml:Assertion ID="_a1" ID="_a2" Version="2.0"><saml:Issuer>https://saml.nodomain.example/entity</saml:Issuer></saml:Assertion>` +
      `</samlp:Response>`;
    const dupAttrCheck = verifySamlXmlSignature(dupAttrXml, samlCertPem);
    expect(dupAttrCheck.valid).toBe(false);

    // 9. SAML conflicting unsigned Response@InResponseTo vs signed SubjectConfirmationData@InResponseTo is rejected
    const samlStart = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/saml/start?sourceId=saml-no-domains&mode=json',
    });
    expect(samlStart.statusCode).toBe(200);
    const { requestId: activeReqId, spEntityId } = samlStart.json() as {
      requestId: string;
      spEntityId: string;
    };
    const samlStateCookie = extractCookieByName(samlStart.headers['set-cookie'], 'agy_saml_state');

    const now = Date.now();
    const issueInstant = new Date(now).toISOString();
    const notBefore = new Date(now - 60_000).toISOString();
    const notOnOrAfter = new Date(now + 300_000).toISOString();
    const assertId = `_conf_${crypto.randomBytes(6).toString('hex')}`;
    const canonicalConfAssertion =
      `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertId}" IssueInstant="${issueInstant}" Version="2.0">` +
      `<saml:Issuer>https://saml.nodomain.example/entity</saml:Issuer>` +
      `<saml:Subject>` +
      `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">admin@hardening.example</saml:NameID>` +
      `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
      `<saml:SubjectConfirmationData InResponseTo="_stolen_other_request" NotOnOrAfter="${notOnOrAfter}"></saml:SubjectConfirmationData>` +
      `</saml:SubjectConfirmation>` +
      `</saml:Subject>` +
      `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
      `<saml:AudienceRestriction><saml:Audience>${spEntityId}</saml:Audience></saml:AudienceRestriction>` +
      `</saml:Conditions>` +
      `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>admin@hardening.example</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>` +
      `</saml:Assertion>`;
    const confDigest = crypto.createHash('sha256').update(canonicalConfAssertion, 'utf8').digest('base64');
    const confSignedInfo =
      `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
      `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
      `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>` +
      `<ds:Reference URI="#${assertId}">` +
      `<ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform></ds:Transforms>` +
      `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
      `<ds:DigestValue>${confDigest}</ds:DigestValue>` +
      `</ds:Reference></ds:SignedInfo>`;
    const confSigner = crypto.createSign('RSA-SHA256');
    confSigner.update(confSignedInfo, 'utf8');
    confSigner.end();
    const confSigVal = confSigner.sign(privateKey).toString('base64');
    const confSigXml = `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${confSignedInfo}<ds:SignatureValue>${confSigVal}</ds:SignatureValue></ds:Signature>`;
    const confSignedAssertion = canonicalConfAssertion.replace('</saml:Issuer>', `</saml:Issuer>${confSigXml}`);
    // Unsigned outer Response claims activeReqId, while signed Assertion SubjectConfirmationData says _stolen_other_request
    const confRespXml =
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_resp_conf" InResponseTo="${activeReqId}" Version="2.0" IssueInstant="${issueInstant}">` +
      `<saml:Issuer>https://saml.nodomain.example/entity</saml:Issuer>` +
      `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>` +
      confSignedAssertion +
      `</samlp:Response>`;

    const conflictAcsRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/saml/acs',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        cookie: samlStateCookie,
      },
      payload: `SAMLResponse=${encodeURIComponent(Buffer.from(confRespXml, 'utf8').toString('base64'))}`,
    });
    expect(conflictAcsRes.statusCode).toBe(401);
    expect(conflictAcsRes.json().code).toBe('SAML_IN_RESPONSE_TO_MISMATCH');
  });

  // -------------------------------------------------------------------------
  // 10. PostgreSQL 16 Parity Audit (Mocked PG Query & Placeholder Verification
  //     + Live Real PostgreSQL 16 Execution in CI when TEST_POSTGRES_URL is set)
  // -------------------------------------------------------------------------
  it('validates PostgreSQL 16 SQL parameter placeholders and zero SQLite-isms across all new enterprise auth PgRepository methods', async () => {
    const pgRepo = new PgControlPlaneRepository('postgres://nobody@127.0.0.1:1/none');
    const sent: Array<{ text: string; params: unknown[] }> = [];
    const nowIso = new Date().toISOString();

    const sampleUserRow = {
      user_id: '00000000-0000-4000-8000-000000000001',
      idp_provider: 'standalone_local',
      idp_subject: 'standalone_local:admin@pg.example',
      email: 'admin@pg.example',
      display_name: 'PG Admin',
      password_hash: 'scrypt:dummy',
      mfa_secret_enc: 'v1:iv:tag:ct',
      mfa_enabled: true,
      mfa_last_used_step: '58000000',
      mfa_recovery_codes_json: JSON.stringify([hashRecoveryCode('ABCD-EFGH')]),
      must_change_password: false,
      citizen_id_hash: null,
      authoritative_source_id: null,
      identity_conflict: false,
      identity_conflict_detail: null,
      session_version: 1,
      org_id: 'org-1',
      bu_id: 'bu-1',
      team_id: 'team-1',
      role: 'org_admin',
      status: 'active',
      status_source: 'idp',
      last_idp_sync_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const sampleIdpConfigRow = {
      id: 'default',
      active_provider: 'saml_sso',
      entra_tenant_id: '',
      entra_client_id: '',
      entra_issuer_url: '',
      gcp_client_id: '',
      gcp_domain: '',
      gcp_customer_id: '',
      oidc_issuer_url: '',
      oidc_client_id: '',
      oidc_groups_claim: 'groups',
      oidc_scopes: '',
      oidc_acr_values: '',
      oidc_citizen_id_claim: '',
      saml_entity_id: 'https://idp.pg.example/entity',
      saml_sso_url: 'https://idp.pg.example/sso',
      saml_cert_pem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      saml_metadata_url: null,
      saml_allow_idp_initiated: false,
      unmapped_user_policy: 'deny',
      role_management_mode: 'platform_managed',
      default_team_id: null,
      allow_local_self_registration: false,
      bootstrap_admin_retired: false,
      auto_redirect_sso: false,
      require_admin_mfa: false,
      sync_interval_minutes: 15,
      last_sync_at: null,
      last_verified_sso_at: nowIso,
      last_verified_admin_sso_at: nowIso,
      last_verified_admin_sso_email: 'admin@pg.example',
      last_sync_mode: null,
      last_sync_groups_discovered: null,
      last_offboard_skipped_reason: null,
      last_live_test_at: null,
      last_live_test_status: null,
      last_live_test_summary: null,
      account_linking_policy: 'verified_email',
      multi_idp_conflict_policy: 'source_priority',
      cross_source_offboard_policy: 'primary_authoritative',
      auto_offboard_enabled: true,
      updated_at: nowIso,
    };

    const sampleSourceRow = {
      source_id: 'src-pg-1',
      name: 'PG SAML',
      provider: 'saml_sso',
      enabled: true,
      is_primary: true,
      priority: 10,
      allowed_domains_json: ['pg.example'],
      entra_tenant_id: '',
      entra_client_id: '',
      entra_issuer_url: '',
      gcp_client_id: '',
      gcp_domain: '',
      gcp_customer_id: '',
      oidc_issuer_url: '',
      oidc_client_id: '',
      oidc_groups_claim: 'groups',
      oidc_scopes: '',
      oidc_acr_values: '',
      oidc_citizen_id_claim: '',
      saml_entity_id: 'https://idp.pg.example/entity',
      saml_sso_url: 'https://idp.pg.example/sso',
      saml_certificate_pem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      saml_metadata_url: null,
      saml_allow_idp_initiated: false,
      client_secret_ref: null,
      scim_enabled: false,
      scim_token_hash: null,
      allow_local_self_registration: false,
      unmapped_user_policy: 'deny',
      role_management_mode: 'platform_managed',
      default_team_id: null,
      sync_interval_minutes: 15,
      auto_offboard_enabled: false,
      last_verified_sso_at: nowIso,
      last_verified_admin_sso_at: nowIso,
      last_verified_admin_sso_email: 'admin@pg.example',
      last_live_test_at: null,
      last_live_test_status: null,
      last_live_test_summary: null,
      last_sync_at: null,
      last_sync_mode: null,
      last_sync_groups_discovered: null,
      last_offboard_skipped_reason: null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const mockQuery = async (text: string, params: unknown[] = []) => {
      if (!/^(BEGIN|COMMIT|ROLLBACK)$/i.test(text.trim())) {
        sent.push({ text, params });
      }
      if (/FROM users/i.test(text) && /mfa_recovery_codes_json/i.test(text)) {
        return { rows: [sampleUserRow], rowCount: 1 };
      }
      if (/COUNT\(\*\)::int AS cnt/i.test(text)) {
        return { rows: [{ cnt: 1 }], rowCount: 1 };
      }
      if (/FROM users/i.test(text) || /UPDATE users/i.test(text)) {
        return { rows: [sampleUserRow], rowCount: 1 };
      }
      if (/FROM idp_config/i.test(text) || /INSERT INTO idp_config/i.test(text) || /UPDATE idp_config/i.test(text)) {
        return { rows: [sampleIdpConfigRow], rowCount: 1 };
      }
      if (/SELECT \* FROM idp_sources\s+ORDER BY/i.test(text)) {
        return {
          rows: [sampleSourceRow, { ...sampleSourceRow, source_id: 'src-pg-2', is_primary: false, last_verified_admin_sso_at: null }],
          rowCount: 2,
        };
      }
      if (/FROM idp_sources/i.test(text) || /INSERT INTO idp_sources/i.test(text) || /UPDATE idp_sources/i.test(text) || /DELETE FROM idp_sources/i.test(text)) {
        return { rows: [sampleSourceRow], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    };

    const mockClient = { query: mockQuery, release: () => undefined };
    const pool = (pgRepo as unknown as { pool: { query: typeof mockQuery; connect: () => Promise<typeof mockClient> } }).pool;
    pool.query = mockQuery;
    pool.connect = async () => mockClient;

    // Exercise every new/modified enterprise auth method on PgControlPlaneRepository
    await pgRepo.getUserMfaState(sampleUserRow.user_id);
    await pgRepo.updateUserMfa(sampleUserRow.user_id, null, false);
    await pgRepo.recordUserMfaUsedStep(sampleUserRow.user_id, 58000001);
    await pgRepo.setUserMfaRecoveryCodes(sampleUserRow.user_id, [hashRecoveryCode('WXYZ-2345')]);
    await pgRepo.consumeUserMfaRecoveryCode(sampleUserRow.user_id, hashRecoveryCode('ABCD-EFGH'));
    await pgRepo.clearUserMfa(sampleUserRow.user_id);
    await pgRepo.listUnlinkedLocalUsersAndDevices(10);
    await pgRepo.bumpSessionVersionForUnlinkedLocalUsers();
    await pgRepo.isUserUnlinkedLocalOnly(sampleUserRow.user_id);
    await pgRepo.updateUser(sampleUserRow.user_id, {
      idpProvider: 'entra_id',
      idpSubject: 'entra_id:sub-1',
    });
    await pgRepo.upsertIdpConfig({
      activeProvider: 'saml_sso',
      samlEntityId: 'https://idp.pg.example/entity',
      samlSsoUrl: 'https://idp.pg.example/sso',
      samlCertificatePem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      autoRedirectSso: false,
      requireAdminMfa: true,
    });
    await pgRepo.recordIdpSourceSsoVerification('src-pg-1', {
      isOrgAdmin: true,
      email: 'admin@pg.example',
    });
    await pgRepo.createIdpSource({
      name: 'Secondary SAML',
      provider: 'saml_sso',
      enabled: true,
      isPrimary: false,
      priority: 20,
      samlEntityId: 'https://idp2.pg.example/entity',
      samlSsoUrl: 'https://idp2.pg.example/sso',
      samlCertificatePem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
    });
    await pgRepo.updateIdpSource('src-pg-1', { name: 'Updated PG SAML' });
    await pgRepo.deleteIdpSource('src-pg-1');

    expect(sent.length).toBeGreaterThanOrEqual(20);
    for (const { text, params } of sent) {
      const placeholderNums = Array.from(new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))).sort((a, b) => a - b);
      expect(placeholderNums, `Placeholder mismatch in SQL:\n${text}`).toEqual(
        params.map((_, i) => i + 1),
      );
      expect(text, `Unexpected ? or undefined in PG SQL:\n${text}`).not.toMatch(/\?|\bundefined\b/);
    }
    await pgRepo.close();
  });

  it.skipIf(!postgresUrl)('verifies live PostgreSQL 16 parity with SQLite across MFA, unlinked local users, SAML config, and per-source verification', async () => {
    const schema = `ent_auth_${crypto.randomBytes(4).toString('hex')}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ent-pg-'));
    const sqlitePath = path.join(tmpDir, 'test.sqlite');
    const raw = new pg.Client({ connectionString: postgresUrl });
    await raw.connect();
    await raw.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(postgresUrl);
    url.searchParams.set('options', `-c search_path=${schema},public`);
    const pgRepo = new PgControlPlaneRepository(url.toString());
    const sqliteRepo = new SqliteControlPlaneRepository(sqlitePath);
    try {
      await pgRepo.init();
      await sqliteRepo.init();

      for (const repo of [pgRepo, sqliteRepo]) {
        await repo.createOrganization({ orgId: 'org-p', name: 'Parity Org' });
        await repo.createBusinessUnit({ buId: 'bu-p', orgId: 'org-p', name: 'Parity BU', buAdminEmail: 'owner@p.example' });
        await repo.createTeam({ teamId: 'team-p', orgId: 'org-p', buId: 'bu-p', name: 'Parity Team', managerEmail: 'mgr@p.example' });
        const user = await repo.createUser({
          email: 'local@p.example',
          displayName: 'Local Parity',
          orgId: 'org-p',
          buId: 'bu-p',
          teamId: 'team-p',
          role: 'org_admin',
          status: 'active',
          idpProvider: 'standalone_local',
          idpSubject: 'standalone_local:local@p.example',
          mustChangePassword: true,
        });
        expect(user.mustChangePassword).toBe(true);
        expect(await repo.isUserUnlinkedLocalOnly(user.userId)).toBe(true);

        const recoveryHash = hashRecoveryCode('AAAA-BBBB');
        await repo.updateUserMfa(user.userId, 'v1:iv:tag:ct', true);
        await repo.setUserMfaRecoveryCodes(user.userId, [recoveryHash]);
        expect(await repo.recordUserMfaUsedStep(user.userId, 100)).toBe(true);
        expect(await repo.recordUserMfaUsedStep(user.userId, 100)).toBe(false);
        expect(await repo.consumeUserMfaRecoveryCode(user.userId, recoveryHash)).toBe(true);
        expect(await repo.consumeUserMfaRecoveryCode(user.userId, recoveryHash)).toBe(false);

        const unlinked = await repo.listUnlinkedLocalUsersAndDevices(10);
        expect(unlinked.unlinkedLocalUsersCount).toBe(1);
        expect(await repo.bumpSessionVersionForUnlinkedLocalUsers()).toBe(1);

        const samlSource = await repo.createIdpSource({
          sourceId: 'src-saml-p',
          name: 'Parity SAML',
          provider: 'saml_sso',
          enabled: true,
          isPrimary: true,
          priority: 10,
          samlEntityId: 'https://saml.p.example/entity',
          samlSsoUrl: 'https://saml.p.example/sso',
          samlCertPem: '-----BEGIN CERTIFICATE-----\nPARITY\n-----END CERTIFICATE-----',
        });
        expect(samlSource.samlCertificatePem).toContain('PARITY');
        expect(samlSource.samlCertPem).toContain('PARITY');
        const verified = await repo.recordIdpSourceSsoVerification(samlSource.sourceId, {
          isOrgAdmin: true,
          email: user.email,
        });
        expect(verified?.lastVerifiedAdminSsoAt).toBeTruthy();

        const linked = await repo.updateUser(user.userId, {
          idpProvider: 'saml_sso',
          idpSubject: 'saml_sso:local@p.example',
        });
        expect(linked?.idpProvider).toBe('saml_sso');
        expect(await repo.isUserUnlinkedLocalOnly(user.userId)).toBe(false);
      }
    } finally {
      await pgRepo.close();
      await sqliteRepo.close();
      await raw.query(`DROP SCHEMA ${schema} CASCADE`);
      await raw.end();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
