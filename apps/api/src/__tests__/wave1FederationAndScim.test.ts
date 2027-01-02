import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { SignJWT, createLocalJWKSet, decodeJwt, exportJWK, type JWK } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdpGroupMapping, User } from '@agy/shared';
import { loadConfig } from '../config.js';
import {
  SAML_MAX_XML_DEPTH,
  SAML_MAX_XML_NODES,
  SAML_STATE_COOKIE_NAME,
  checkXmlSafetyLimits,
  verifySamlXmlSignature,
} from '../routes/samlSso.js';
import { buildApp, type BuiltApp } from '../server.js';
import { IdpAdapter, MAX_JWKS_CACHE_ENTRIES } from '../services/idpAdapter.js';
import { IDP_AUTO_SYNC_LOCK_JOB } from '../services/idpAutoSyncScheduler.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import { runIdpLiveConnectionTest } from '../services/idpLiveTest.js';
import type { FetchImpl } from '../services/litellmClient.js';
import {
  evaluateCrossSourceOffboarding,
  resolveCanonicalUserForSource,
  resolveMultiSourceMembershipChange,
} from '../services/multiIdpUserResolver.js';
import {
  SESSION_COOKIE_NAME,
  buildSessionCookieHeader,
  createSessionToken,
} from '../services/sessionAuth.js';
import { setDnsLookupForTests } from '../services/ssrfGuard.js';

const TEST_SESSION_SECRET = 'wave1-federation-scim-test-secret-0123456789abcdef';
const TEST_PEPPER = 'wave1-federation-citizen-pepper-0123456789abcdef';

const tempDirs: string[] = [];
const openApps: BuiltApp[] = [];
const touchedEnvKeys = new Set<string>();

function makeTempDb(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, 'cp.sqlite');
}

function setTestEnv(key: string, value: string | undefined): void {
  touchedEnvKeys.add(key);
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function extractCookiePair(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const header of list) {
    const first = header.split(';')[0]?.trim() ?? '';
    if (first.startsWith(`${name}=`)) return first;
  }
  return '';
}

function extractCookieValue(setCookie: string | string[] | undefined, name: string): string {
  const pair = extractCookiePair(setCookie, name);
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : '';
}

async function makeAdminCookie(built: BuiltApp, user: User): Promise<string> {
  const tok = await createSessionToken(user, built.services.sessionSecret, {
    authMethod: 'password',
  });
  return buildSessionCookieHeader(tok, { secure: false }).split(';')[0]!;
}

// ---------------------------------------------------------------------------
// Minimal pure-JS DER self-signed X.509 v3 certificate generator (RSA-SHA256)
// so tests verify crypto.X509Certificate validFrom/validTo with zero binaries.
// ---------------------------------------------------------------------------
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const str = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(str, 'ascii'));
}

function createSelfSignedX509Pem(
  keyPair: crypto.KeyPairKeyObjectResult,
  notBefore: Date,
  notAfter: Date,
): string {
  // OID 1.2.840.113549.1.1.11 (sha256WithRSAEncryption)
  const sha256RsaOid = derTag(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]));
  const algId = derSeq([sha256RsaOid, derTag(0x05, Buffer.alloc(0))]);
  // OID 2.5.4.3 (commonName)
  const cnOid = derTag(0x06, Buffer.from([0x55, 0x04, 0x03]));
  const cnVal = derTag(0x0c, Buffer.from('Test SAML IdP', 'utf8'));
  const name = derSeq([derTag(0x31, derSeq([cnOid, cnVal]))]);
  const version = derTag(0xa0, derTag(0x02, Buffer.from([0x02]))); // v3
  const serial = derTag(0x02, Buffer.from([0x01]));
  const validity = derSeq([derUtcTime(notBefore), derUtcTime(notAfter)]);
  const spki = keyPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const tbs = derSeq([version, serial, algId, name, validity, name, spki]);
  const sig = crypto.sign('RSA-SHA256', tbs, keyPair.privateKey);
  const sigBitString = derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]));
  const certDer = derSeq([tbs, algId, sigBitString]);
  const b64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n').trim();
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

function createSignedSamlXml(opts: {
  issuer?: string | null;
  responseIssuer?: string | null;
  audience?: string | null;
  omitAudience?: boolean;
  recipient?: string | null;
  destination?: string | null;
  method?: string | null;
  statusCode?: string | null;
  responseInResponseTo?: string | null;
  assertionInResponseTo?: string | null;
  conditionsNotBefore?: string | null;
  conditionsNotOnOrAfter?: string | null;
  subjectNotOnOrAfter?: string | null;
  email?: string;
  assertionId?: string;
  signTarget?: 'assertion' | 'response' | 'both';
  signingKey: crypto.KeyObject;
}): { xml: string; base64: string; assertionId: string } {
  const now = Date.now();
  const issueInstant = new Date(now).toISOString();
  const assertionId = opts.assertionId ?? `_assert_${crypto.randomBytes(8).toString('hex')}`;
  const responseId = `_resp_${crypto.randomBytes(8).toString('hex')}`;
  const email = opts.email ?? 'alice@corp.example';
  const signTarget = opts.signTarget ?? 'assertion';

  const issuerXml =
    opts.issuer === null
      ? ''
      : `<saml:Issuer>${opts.issuer ?? 'https://idp.corp.example/saml'}</saml:Issuer>`;
  const respIssuerXml =
    opts.responseIssuer === null
      ? ''
      : opts.responseIssuer !== undefined
        ? `<saml:Issuer>${opts.responseIssuer}</saml:Issuer>`
        : `<saml:Issuer>https://idp.corp.example/saml</saml:Issuer>`;

  const condNb =
    opts.conditionsNotBefore === undefined
      ? new Date(now - 60_000).toISOString()
      : opts.conditionsNotBefore;
  const condNoa =
    opts.conditionsNotOnOrAfter === undefined
      ? new Date(now + 5 * 60_000).toISOString()
      : opts.conditionsNotOnOrAfter;
  const subjNoa =
    opts.subjectNotOnOrAfter === undefined
      ? new Date(now + 5 * 60_000).toISOString()
      : opts.subjectNotOnOrAfter;

  const scdPairs: Array<[string, string]> = [];
  if (opts.assertionInResponseTo) scdPairs.push(['InResponseTo', opts.assertionInResponseTo]);
  if (subjNoa) scdPairs.push(['NotOnOrAfter', subjNoa]);
  if (opts.recipient) scdPairs.push(['Recipient', opts.recipient]);
  scdPairs.sort((a, b) => a[0].localeCompare(b[0]));
  const scdAttrs = scdPairs.map(([k, v]) => ` ${k}="${v}"`).join('');

  const subjConfXml =
    opts.method === null
      ? ''
      : `<saml:SubjectConfirmation Method="${opts.method ?? 'urn:oasis:names:tc:SAML:2.0:cm:bearer'}">` +
        `<saml:SubjectConfirmationData${scdAttrs}></saml:SubjectConfirmationData>` +
        `</saml:SubjectConfirmation>`;

  const condPairs: Array<[string, string]> = [];
  if (condNb) condPairs.push(['NotBefore', condNb]);
  if (condNoa) condPairs.push(['NotOnOrAfter', condNoa]);
  condPairs.sort((a, b) => a[0].localeCompare(b[0]));
  const condAttrs = condPairs.map(([k, v]) => ` ${k}="${v}"`).join('');

  const audXml = opts.omitAudience
    ? ''
    : `<saml:AudienceRestriction><saml:Audience>${opts.audience ?? 'https://cp.corp.example/api/v1/auth/saml/metadata/saml-1'}</saml:Audience></saml:AudienceRestriction>`;

  const makeSig = (canonicalXml: string, refId: string): string => {
    const digest = crypto.createHash('sha256').update(canonicalXml, 'utf8').digest('base64');
    const signedInfo =
      `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
      `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
      `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>` +
      `<ds:Reference URI="#${refId}">` +
      `<ds:Transforms>` +
      `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>` +
      `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>` +
      `</ds:Transforms>` +
      `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
      `<ds:DigestValue>${digest}</ds:DigestValue>` +
      `</ds:Reference>` +
      `</ds:SignedInfo>`;
    const sigVal = crypto.sign('RSA-SHA256', Buffer.from(signedInfo, 'utf8'), opts.signingKey).toString('base64');
    return `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfo}<ds:SignatureValue>${sigVal}</ds:SignatureValue></ds:Signature>`;
  };

  const assertionInner =
    issuerXml +
    `<saml:Subject>` +
    `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>` +
    subjConfXml +
    `</saml:Subject>` +
    `<saml:Conditions${condAttrs}>${audXml}</saml:Conditions>` +
    `<saml:AttributeStatement>` +
    `<saml:Attribute Name="email"><saml:AttributeValue>${email}</saml:AttributeValue></saml:Attribute>` +
    `</saml:AttributeStatement>`;

  const canonicalAssertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${issueInstant}" Version="2.0">` +
    assertionInner +
    `</saml:Assertion>`;

  let assertionXml = canonicalAssertion;
  if (signTarget === 'assertion' || signTarget === 'both') {
    const sig = makeSig(canonicalAssertion, assertionId);
    assertionXml =
      `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${issueInstant}" Version="2.0">` +
      sig +
      assertionInner +
      `</saml:Assertion>`;
  }

  const statusXml =
    opts.statusCode === null
      ? ''
      : `<samlp:Status><samlp:StatusCode Value="${opts.statusCode ?? 'urn:oasis:names:tc:SAML:2.0:status:Success'}"></samlp:StatusCode></samlp:Status>`;

  const respPairs: Array<[string, string]> = [
    ['ID', responseId],
    ['IssueInstant', issueInstant],
    ['Version', '2.0'],
  ];
  if (opts.destination) respPairs.push(['Destination', opts.destination]);
  if (opts.responseInResponseTo) respPairs.push(['InResponseTo', opts.responseInResponseTo]);
  respPairs.sort((a, b) => a[0].localeCompare(b[0]));
  const respAttrs = respPairs.map(([k, v]) => ` ${k}="${v}"`).join('');

  // Note: responseIssuer and status use saml/samlp prefixes; emit canonical xmlns:samlp on Response
  // and canonical xmlns:saml on inner elements that visibly utilize it.
  const canonicalRespIssuer = respIssuerXml.replace(
    '<saml:Issuer>',
    '<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">',
  );
  const respInner = canonicalRespIssuer + statusXml + assertionXml;
  const canonicalResponse =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"${respAttrs}>` +
    respInner +
    `</samlp:Response>`;

  let xml = canonicalResponse;
  if (signTarget === 'response' || signTarget === 'both') {
    const sig = makeSig(canonicalResponse, responseId);
    xml =
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"${respAttrs}>` +
      sig +
      respInner +
      `</samlp:Response>`;
  }

  return { xml, base64: Buffer.from(xml, 'utf8').toString('base64'), assertionId };
}

function createFakeRedisLock() {
  const store = new Map<string, string>();
  const redis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, val: string, ...args: string[]) => {
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, val);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
      if (store.get(key) === token) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
    ping: vi.fn(async () => 'PONG'),
    on: vi.fn(),
    quit: vi.fn(async () => 'OK'),
  };
  return { store, redis: redis as unknown as Redis };
}

afterEach(async () => {
  vi.restoreAllMocks();
  setDnsLookupForTests(null);
  while (openApps.length > 0) {
    const built = openApps.pop()!;
    await built.app.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const key of touchedEnvKeys) {
    delete process.env[key];
  }
  touchedEnvKeys.clear();
});

async function startApp(
  overrides: Parameters<typeof buildApp>[0] = {},
  serviceOverrides: Parameters<typeof buildApp>[1] = {},
): Promise<BuiltApp> {
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: makeTempDb('agy-w1-fed-'),
      authMode: 'local_pilot',
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin@corp.example',
      bootstrapAdminPassword: 'BootstrapPassword2027!',
      bootstrapForcePasswordChange: false,
      bootstrapSkipWizard: true,
      sessionSecret: TEST_SESSION_SECRET,
      citizenIdPepper: TEST_PEPPER,
      controlPlaneHost: 'https://cp.corp.example',
      gatewayPublicHost: 'https://gw.corp.example',
      ...overrides,
    },
    serviceOverrides,
  );
  openApps.push(built);
  return built;
}

describe('Wave 1 Federation & SCIM Hardening', () => {
  describe('API-18 & API-73 & API-27: SAML 2.0 strict validation, CSRF, cert expiry, depth, replay & metadata', () => {
    it('enforces XML depth/node caps and DOCTYPE/ENTITY rejection', () => {
      const tooDeep =
        '<a'.repeat(SAML_MAX_XML_DEPTH + 1)
          .replace(/<a/g, '<a>') + '</a>'.repeat(SAML_MAX_XML_DEPTH + 1);
      expect(checkXmlSafetyLimits(tooDeep).ok).toBe(false);

      const tooMany = `<r>${'<x/>'.repeat(SAML_MAX_XML_NODES)}</r>`;
      expect(checkXmlSafetyLimits(tooMany).ok).toBe(false);

      const withDtd = '<!DOCTYPE foo><r/>';
      expect(checkXmlSafetyLimits(withDtd).ok).toBe(false);

      const okXml = '<a><b>text</b></a>';
      expect(checkXmlSafetyLimits(okXml)).toEqual({ ok: true });
    });

    it('rejects expired and not-yet-valid IdP X.509 certificates', () => {
      const keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const now = Date.now();
      const expiredCert = createSelfSignedX509Pem(
        keyPair,
        new Date(now - 10 * 86400_000),
        new Date(now - 86400_000),
      );
      const futureCert = createSelfSignedX509Pem(
        keyPair,
        new Date(now + 86400_000),
        new Date(now + 10 * 86400_000),
      );
      const validCert = createSelfSignedX509Pem(
        keyPair,
        new Date(now - 86400_000),
        new Date(now + 10 * 86400_000),
      );

      const saml = createSignedSamlXml({ signingKey: keyPair.privateKey });
      expect(verifySamlXmlSignature(saml.xml, expiredCert).code).toBe('SAML_CERT_EXPIRED');
      expect(verifySamlXmlSignature(saml.xml, futureCert).code).toBe('SAML_CERT_NOT_YET_VALID');
      expect(verifySamlXmlSignature(saml.xml, validCert).valid).toBe(true);
    });

    it('blocks login CSRF without cookieState, omits ephemeral SigAlg/Signature, validates SAML Core fields, and persists replay in DB across restarts', async () => {
      const sqlitePath = makeTempDb('agy-w1-saml-');
      const built = await startApp({ sqlitePath });
      const keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const certPem = createSelfSignedX509Pem(
        keyPair,
        new Date(Date.now() - 86400_000),
        new Date(Date.now() + 30 * 86400_000),
      );
      const teams = await built.services.repo.listTeams();
      const src = await built.services.repo.createIdpSource({
        sourceId: 'saml-1',
        name: 'Corp SAML',
        provider: 'saml_sso',
        enabled: true,
        isPrimary: true,
        priority: 10,
        allowedDomains: ['corp.example'],
        samlEntityId: 'https://idp.corp.example/saml',
        samlSsoUrl: 'https://idp.corp.example/saml/sso',
        samlCertificatePem: certPem,
        samlAllowIdpInitiated: false,
        roleManagementMode: 'platform_managed',
        unmappedUserPolicy: 'jit_default_team',
        defaultTeamId: teams[0]!.teamId,
      });

      const spEntityId = `https://cp.corp.example/api/v1/auth/saml/metadata/${src.sourceId}`;
      const acsUrl = 'https://cp.corp.example/api/v1/auth/saml/acs';

      // /saml/start omits ephemeral SigAlg/Signature (API-73)
      const startRes = await built.app.inject({
        method: 'GET',
        url: `/api/v1/auth/saml/start?sourceId=${src.sourceId}`,
      });
      expect(startRes.statusCode).toBe(302);
      const loc = new URL(String(startRes.headers.location));
      expect(loc.searchParams.has('SigAlg')).toBe(false);
      expect(loc.searchParams.has('Signature')).toBe(false);
      const relayState = loc.searchParams.get('RelayState')!;
      const stateCookie = extractCookiePair(startRes.headers['set-cookie'], SAML_STATE_COOKIE_NAME);
      expect(stateCookie).toContain(`${SAML_STATE_COOKIE_NAME}=`);

      const startJson = await built.app.inject({
        method: 'GET',
        url: `/api/v1/auth/saml/start?sourceId=${src.sourceId}&mode=json`,
      });
      const jsonBody = startJson.json() as { requestId: string; redirectUrl: string };
      const jsonRelay = new URL(jsonBody.redirectUrl).searchParams.get('RelayState')!;
      const jsonCookie = extractCookiePair(startJson.headers['set-cookie'], SAML_STATE_COOKIE_NAME);

      const postAcs = (
        base64: string,
        opts: { cookie?: string; relay?: string; appInstance?: BuiltApp } = {},
      ) =>
        (opts.appInstance ?? built).app.inject({
          method: 'POST',
          url: '/api/v1/auth/saml/acs',
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
            ...(opts.cookie ? { cookie: opts.cookie } : {}),
          },
          payload:
            `SAMLResponse=${encodeURIComponent(base64)}` +
            (opts.relay !== undefined ? `&RelayState=${encodeURIComponent(opts.relay)}` : ''),
        });

      const validResp = createSignedSamlXml({
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signingKey: keyPair.privateKey,
      });

      // Missing cookie with signed RelayState -> blocked (login CSRF)
      const noCookieRes = await postAcs(validResp.base64, { relay: jsonRelay });
      expect(noCookieRes.statusCode).toBe(401);
      expect(noCookieRes.json().code).toBe('SAML_IN_RESPONSE_TO_MISMATCH');

      // Mismatched cookie vs RelayState -> blocked
      const mismatchRes = await postAcs(validResp.base64, {
        cookie: stateCookie,
        relay: jsonRelay,
      });
      expect(mismatchRes.statusCode).toBe(401);

      // Unsigned <Response InResponseTo> without SubjectConfirmationData@InResponseTo when only <Assertion> is signed -> blocked
      const unsignedIrt = createSignedSamlXml({
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        responseInResponseTo: jsonBody.requestId,
        assertionInResponseTo: null,
        signTarget: 'assertion',
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(unsignedIrt.base64, { cookie: jsonCookie, relay: jsonRelay })).statusCode).toBe(401);

      // Unsigned <Response>/<Issuer> without <Assertion>/<Issuer> -> blocked
      const unsignedIssuer = createSignedSamlXml({
        issuer: null,
        responseIssuer: 'https://idp.corp.example/saml',
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signTarget: 'assertion',
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(unsignedIssuer.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'INVALID_SAML_ISSUER',
      );

      // Missing Recipient -> blocked
      const noRecipient = createSignedSamlXml({
        audience: spEntityId,
        recipient: null,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(noRecipient.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'INVALID_SAML_DESTINATION',
      );

      // Audience = shared ACS URL or bare origin -> rejected (only exact spEntityId allowed)
      const acsAsAud = createSignedSamlXml({
        audience: acsUrl,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(acsAsAud.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'INVALID_SAML_AUDIENCE',
      );

      // Missing AudienceRestriction -> rejected
      const noAud = createSignedSamlXml({
        omitAudience: true,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(noAud.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'INVALID_SAML_AUDIENCE',
      );

      // Missing StatusCode -> rejected
      const noStatus = createSignedSamlXml({
        statusCode: null,
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(noStatus.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'SAML_AUTH_FAILED',
      );

      // Wrong SubjectConfirmation Method -> rejected
      const wrongMethod = createSignedSamlXml({
        method: 'urn:oasis:names:tc:SAML:2.0:cm:holder-of-key',
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(wrongMethod.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'INVALID_SAML_SUBJECT_CONFIRMATION',
      );

      // min(SubjectConfirmationData@NotOnOrAfter, Conditions@NotOnOrAfter): expired SubjectConfirmationData rejected
      const expiredScd = createSignedSamlXml({
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        conditionsNotOnOrAfter: new Date(Date.now() + 10 * 60_000).toISOString(),
        subjectNotOnOrAfter: new Date(Date.now() - 5 * 60_000).toISOString(),
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(expiredScd.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'SAML_ASSERTION_EXPIRED',
      );

      // Lifetime > 24h rejected
      const tooLong = createSignedSamlXml({
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        conditionsNotOnOrAfter: new Date(Date.now() + 48 * 3600_000).toISOString(),
        subjectNotOnOrAfter: new Date(Date.now() + 48 * 3600_000).toISOString(),
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(tooLong.base64, { cookie: jsonCookie, relay: jsonRelay })).json().code).toBe(
        'SAML_ASSERTION_EXPIRED',
      );

      // Deep XML -> 400 UNSAFE_SAML_XML before parsing
      const deepB64 = Buffer.from(
        '<a>'.repeat(70) + '</a>'.repeat(70),
        'utf8',
      ).toString('base64');
      expect((await postAcs(deepB64)).json().code).toBe('UNSAFE_SAML_XML');

      // Valid request succeeds & sets session cookie
      const okRes = await postAcs(validResp.base64, { cookie: jsonCookie, relay: jsonRelay });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().authMethod).toBe('saml');

      // Replay against a SECOND replica sharing the same SQLite DB (no Redis) is blocked!
      const replica = await startApp({ sqlitePath });
      const replayRes = await postAcs(validResp.base64, {
        cookie: jsonCookie,
        relay: jsonRelay,
        appInstance: replica,
      });
      expect(replayRes.statusCode).toBe(401);
      expect(replayRes.json().code).toBe('SAML_REPLAY_DETECTED');

      // DB error on recordSamlAssertionReplay fails closed (503)
      const freshResp = createSignedSamlXml({
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: jsonBody.requestId,
        signingKey: keyPair.privateKey,
      });
      vi.spyOn(built.services.repo, 'recordSamlAssertionReplay').mockRejectedValueOnce(
        new Error('db unavailable'),
      );
      const errRes = await postAcs(freshResp.base64, { cookie: jsonCookie, relay: jsonRelay });
      expect(errRes.statusCode).toBe(503);
      expect(errRes.json().code).toBe('SAML_REPLAY_STORE_UNAVAILABLE');

      // IdP-initiated only allowed when samlAllowIdpInitiated=true AND InResponseTo is absent
      await built.services.repo.updateIdpSource(src.sourceId, { samlAllowIdpInitiated: true });
      const idpInitWithIrt = createSignedSamlXml({
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        assertionInResponseTo: '_unsolicited_irt',
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(idpInitWithIrt.base64)).statusCode).toBe(401);

      // Even with samlAllowIdpInitiated=true, cookie-less signed RelayState is still blocked!
      expect((await postAcs(validResp.base64, { relay: relayState })).statusCode).toBe(401);

      const idpInitClean = createSignedSamlXml({
        audience: spEntityId,
        recipient: acsUrl,
        destination: acsUrl,
        signingKey: keyPair.privateKey,
      });
      expect((await postAcs(idpInitClean.base64)).statusCode).toBe(200);
    });

    it('uses safeFetchPublicHttps (rejects redirects) and XML safety checks for remote SAML metadata fetch', async () => {
      let mode: 'redirect' | 'dtd' = 'redirect';
      const mockFetch: FetchImpl = async () => {
        if (mode === 'redirect') {
          return new Response('', {
            status: 302,
            headers: { location: 'https://internal.corp.example/meta' },
          });
        }
        return new Response('<!DOCTYPE x><md:EntityDescriptor/>', { status: 200 });
      };
      const built = await startApp({}, { oidcFetchImpl: mockFetch });
      const redirRes = await runIdpLiveConnectionTest(
        {
          provider: 'saml_sso',
          samlEntityId: 'https://idp.example',
          samlSsoUrl: 'https://idp.example/sso',
          samlMetadataUrl: 'https://idp.example/metadata.xml',
        },
        built.services,
      );
      expect(redirRes.checks.find((c) => c.id === 'saml_metadata_url')?.status).toBe('warn');
      expect(redirRes.checks.find((c) => c.id === 'saml_metadata_url')?.detail).toMatch(/redirect/i);

      mode = 'dtd';
      const dtdRes = await runIdpLiveConnectionTest(
        {
          provider: 'saml_sso',
          samlEntityId: 'https://idp.example',
          samlSsoUrl: 'https://idp.example/sso',
          samlMetadataUrl: 'https://idp.example/metadata.xml',
        },
        built.services,
      );
      expect(dtdRes.checks.find((c) => c.id === 'saml_metadata_url')?.status).toBe('fail');
      expect(dtdRes.checks.find((c) => c.id === 'saml_metadata_url')?.detail).toMatch(/DOCTYPE|ENTITY/i);
    });
  });

  describe('API-19, LIVE-08 & API-74: OIDC disabled primary, issuer, alg, azp, tid, emailVerified & LRU jwksCache', () => {
    it('rejects disabled primary OIDC source without legacy fallback, enforces azp/tid/issuer/emailVerified', async () => {
      const rsaKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const pubJwk: JWK = { ...(await exportJWK(rsaKeys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
      const issuer = 'https://idp.corp.example';
      const clientId = 'client-app-1';
      let discoveryIssuer = issuer;
      let nextClaims: Record<string, unknown> = {};
      let nextAud: string | string[] = clientId;

      const mockFetch: FetchImpl = async (url) => {
        const s = String(url);
        if (s.endsWith('/.well-known/openid-configuration')) {
          return new Response(
            JSON.stringify({
              issuer: discoveryIssuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              jwks_uri: `${issuer}/jwks`,
            }),
            { status: 200 },
          );
        }
        if (s.endsWith('/jwks')) {
          return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
        }
        if (s.endsWith('/token')) {
          const nowSec = Math.floor(Date.now() / 1000);
          const idToken = await new SignJWT(nextClaims)
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer(discoveryIssuer)
            .setAudience(nextAud)
            .setIssuedAt(nowSec)
            .setExpirationTime(nowSec + 300)
            .sign(rsaKeys.privateKey);
          return new Response(JSON.stringify({ id_token: idToken, access_token: 'at' }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      };

      const built = await startApp(
        { authMode: 'oidc_sso', oidcEnforce: true },
        { oidcFetchImpl: mockFetch },
      );
      const teams = await built.services.repo.listTeams();
      await built.services.repo.upsertIdpConfig({
        activeProvider: 'generic_oidc',
        oidcIssuerUrl: issuer,
        oidcClientId: clientId,
        unmappedUserPolicy: 'jit_default_team',
        defaultTeamId: teams[0]!.teamId,
      });
      const src = await built.services.repo.createIdpSource({
        sourceId: 'oidc-1',
        name: 'Primary OIDC',
        provider: 'generic_oidc',
        enabled: true,
        isPrimary: true,
        priority: 10,
        oidcIssuerUrl: issuer,
        oidcClientId: clientId,
        unmappedUserPolicy: 'jit_default_team',
        defaultTeamId: teams[0]!.teamId,
      });
      // Remove any other auto-created primary source
      for (const s of await built.services.repo.listIdpSources()) {
        if (s.sourceId !== src.sourceId) {
          await built.services.repo.deleteIdpSource(s.sourceId).catch(() => {});
        }
      }

      const runFlow = async (claims: Record<string, unknown>, aud: string | string[] = clientId) => {
        const start = await built.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
        if (start.statusCode !== 302) return start;
        const authUrl = new URL(String(start.headers.location));
        const cookie = extractCookiePair(start.headers['set-cookie'], 'agy_oidc_state');
        nextClaims = { ...claims, nonce: authUrl.searchParams.get('nonce') };
        nextAud = aud;
        return built.app.inject({
          method: 'GET',
          url: `/api/v1/auth/oidc/callback?code=c1&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`,
          headers: { cookie },
        });
      };

      // Mismatched discovery issuer rejected at /start
      discoveryIssuer = 'https://evil-issuer.example';
      const badDisc = await built.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
      expect(badDisc.statusCode).toBe(502);
      discoveryIssuer = `${issuer}/`; // trailing slash normalized -> accepted

      // Multi-aud without azp -> rejected
      const noAzp = await runFlow(
        { sub: 'u1', email: 'u1@corp.example', email_verified: true },
        [clientId, 'other-client'],
      );
      expect(String(noAzp.headers.location)).toContain('auth_error=invalid_id_token');

      // Multi-aud with wrong azp -> rejected
      const wrongAzp = await runFlow(
        { sub: 'u1', email: 'u1@corp.example', email_verified: true, azp: 'other-client' },
        [clientId, 'other-client'],
      );
      expect(String(wrongAzp.headers.location)).toContain('auth_error=invalid_id_token');

      // generic_oidc JIT without email_verified=true -> rejected
      const unverified = await runFlow({ sub: 'u1', email: 'u1@corp.example' });
      expect(String(unverified.headers.location)).toContain('auth_error=email_unverified');
      expect(await built.services.repo.getUserByEmail('u1@corp.example')).toBeNull();

      // Valid multi-aud with matching azp & email_verified=true -> succeeds
      const ok = await runFlow(
        { sub: 'u1', email: 'u1@corp.example', email_verified: true, azp: clientId },
        [clientId, 'other-client'],
      );
      expect(ok.headers.location).toBe('/');
      expect(await built.services.repo.getUserByEmail('u1@corp.example')).not.toBeNull();

      // Disable primary source -> /start returns 403 and verifyOidcToken rejects (no global fallback)
      await built.services.repo.updateIdpSource(src.sourceId, { enabled: false });
      const disabledStart = await built.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
      expect(disabledStart.statusCode).toBe(403);
      expect(disabledStart.json().code).toBe('IDP_SOURCE_DISABLED');

      const cache = (
        built.services.idpAdapter as unknown as {
          jwksCache: Map<string, ReturnType<typeof createLocalJWKSet>>;
        }
      ).jwksCache;
      cache.set(issuer, createLocalJWKSet({ keys: [pubJwk] }));
      const bearerJwt = await new SignJWT({ sub: 'u1', email: 'u1@corp.example', email_verified: true })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(rsaKeys.privateKey);
      const idpConfig = await built.services.repo.getIdpConfig();
      const allSources = await built.services.repo.listIdpSources();
      await expect(
        built.services.idpAdapter.verifyOidcToken(bearerJwt, idpConfig, undefined, allSources),
      ).rejects.toThrow(/No enabled OIDC/i);

      // Entra tid enforcement (missing or mismatched rejected in verifyOidcToken)
      const tenantId = '11111111-2222-3333-4444-555555555555';
      const entraIssuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
      const entraSrc = await built.services.repo.createIdpSource({
        sourceId: 'entra-1',
        name: 'Entra',
        provider: 'entra_id',
        enabled: true,
        isPrimary: false,
        priority: 20,
        entraTenantId: tenantId,
        entraClientId: clientId,
        entraIssuerUrl: entraIssuer,
      });
      cache.set(entraIssuer, createLocalJWKSet({ keys: [pubJwk] }));
      const sourcesWithEntra = await built.services.repo.listIdpSources();

      const noTidJwt = await new SignJWT({ oid: 'e1', preferred_username: 'e1@corp.example' })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(entraIssuer)
        .setAudience(clientId)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(rsaKeys.privateKey);
      await expect(
        built.services.idpAdapter.verifyOidcToken(noTidJwt, idpConfig, undefined, sourcesWithEntra),
      ).rejects.toThrow(/tenant ID/i);

      const okEntraJwt = await new SignJWT({
        oid: 'e1',
        preferred_username: 'e1@corp.example',
        tid: tenantId,
        azp: clientId,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(entraIssuer)
        .setAudience([clientId, 'api-2'])
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(rsaKeys.privateKey);
      const claims = await built.services.idpAdapter.verifyOidcToken(
        okEntraJwt,
        idpConfig,
        undefined,
        sourcesWithEntra,
      );
      expect(claims.sourceId).toBe(entraSrc.sourceId);

      // Symmetric HS256 rejected
      const hsJwt = await new SignJWT({ oid: 'e1', tid: tenantId })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(entraIssuer)
        .setAudience(clientId)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode('some-hmac-secret-0123456789abcdef'));
      await expect(
        built.services.idpAdapter.verifyOidcToken(hsJwt, idpConfig, undefined, sourcesWithEntra),
      ).rejects.toThrow();
    });

    it('bounds IdpAdapter.jwksCache to 128 entries with LRU eviction', async () => {
      const adapter = new IdpAdapter(
        loadConfig({ nodeEnv: 'test', oidcEnforce: true, sqlitePath: ':memory:' }),
      );
      const internal = adapter as unknown as {
        jwksCache: Map<string, ReturnType<typeof createLocalJWKSet>>;
        getJwks: (issuer: string, override?: boolean) => Promise<unknown>;
        resolveJwksUri: (issuer: string) => Promise<string>;
      };
      vi.spyOn(internal, 'resolveJwksUri').mockImplementation(
        async (issuer: string) => `${issuer}/jwks`,
      );
      for (let i = 0; i < MAX_JWKS_CACHE_ENTRIES; i += 1) {
        await internal.getJwks(`https://idp-${i}.example`);
      }
      expect(internal.jwksCache.size).toBe(MAX_JWKS_CACHE_ENTRIES);
      // Touch entry 0 so entry 1 becomes least-recently-used
      await internal.getJwks('https://idp-0.example');
      await internal.getJwks('https://idp-new.example');
      expect(internal.jwksCache.size).toBe(MAX_JWKS_CACHE_ENTRIES);
      expect(internal.jwksCache.has('https://idp-0.example')).toBe(true);
      expect(internal.jwksCache.has('https://idp-1.example')).toBe(false);
      expect(internal.jwksCache.has('https://idp-new.example')).toBe(true);
    });

    it('LIVE-08 & API-40: identity/status reports localAuthEnabled=false under gcp_identity and ignores spoofed Host', async () => {
      const built = await startApp({
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        controlPlaneHost: 'https://cp.trusted.example',
      });
      await built.services.repo.upsertIdpConfig({ bootstrapAdminRetired: false });
      const res = await built.app.inject({
        method: 'GET',
        url: '/api/v1/identity/status',
        headers: {
          'x-goog-authenticated-user-email': 'accounts.google.com:admin@corp.example',
          'x-forwarded-host': 'evil.attacker.example',
          host: 'evil.attacker.example',
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { localAuthEnabled: boolean; oidcRedirectUri: string };
      expect(body.localAuthEnabled).toBe(false);
      expect(body.oidcRedirectUri).toBe('https://cp.trusted.example/api/v1/auth/oidc/callback');
    });
  });

  describe('API-20, API-21, API-22, API-40 & API-73: SCIM isolation, authority, recycled-email & unquoted booleans', () => {
    it('isolates SCIM GET Users/Groups by source, blocks non-authoritative email/reactivation, ignores spoofed Host, and supports unquoted boolean filters', async () => {
      const built = await startApp({ controlPlaneHost: 'https://cp.corp.example' });
      const { repo } = built.services;
      const team = (await repo.listTeams())[0]!;

      const srcA = await repo.createIdpSource({
        sourceId: 'src-a',
        name: 'Primary Entra',
        provider: 'entra_id',
        enabled: true,
        isPrimary: true,
        priority: 10,
        scimEnabled: true,
      });
      const srcB = await repo.createIdpSource({
        sourceId: 'src-b',
        name: 'Secondary Okta',
        provider: 'generic_oidc',
        enabled: true,
        isPrimary: false,
        priority: 50,
        scimEnabled: true,
      });
      const tokA = 'scim_tok_a_0123456789abcdef';
      const tokB = 'scim_tok_b_0123456789abcdef';
      await repo.setIdpSourceScimTokenHash(srcA.sourceId, sha256Hex(tokA));
      await repo.setIdpSourceScimTokenHash(srcB.sourceId, sha256Hex(tokB));

      const onlyA = await repo.createUser({
        email: 'only-a@corp.example',
        displayName: 'Only A',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        role: 'developer',
        status: 'active',
        idpProvider: 'entra_id',
        idpSubject: 'secret-entra-sub-only-a',
        authoritativeSourceId: srcA.sourceId,
      });
      const shared = await repo.createUser({
        email: 'shared@corp.example',
        displayName: 'Shared User',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        role: 'developer',
        status: 'offboarded',
        statusSource: 'idp',
        idpProvider: 'entra_id',
        idpSubject: 'secret-entra-sub-shared',
        authoritativeSourceId: srcA.sourceId,
      });
      await repo.upsertUserIdentity({
        userId: shared.userId,
        sourceId: srcB.sourceId,
        idpProvider: 'generic_oidc',
        idpSubject: 'okta-sub-shared',
        externalEmail: shared.email,
        emailVerified: true,
        isAuthoritative: false,
        status: 'disabled_in_idp',
      });

      // Source B list only sees `shared` (NOT `onlyA`), exposes its own externalId, and ignores spoofed Host
      const listB = await built.app.inject({
        method: 'GET',
        url: '/scim/v2/Users',
        headers: {
          authorization: `Bearer ${tokB}`,
          'x-forwarded-host': 'evil.example',
        },
      });
      expect(listB.statusCode).toBe(200);
      const listBody = listB.json() as {
        totalResults: number;
        Resources: Array<{ id: string; externalId: string; meta: { location: string } }>;
      };
      expect(listBody.totalResults).toBe(1);
      expect(listBody.Resources[0]!.id).toBe(shared.userId);
      expect(listBody.Resources[0]!.externalId).toBe('okta-sub-shared');
      expect(listBody.Resources[0]!.meta.location).toBe(
        `https://cp.corp.example/scim/v2/Users/${shared.userId}`,
      );

      // Source B cannot GET onlyA by id (404)
      const getOther = await built.app.inject({
        method: 'GET',
        url: `/scim/v2/Users/${onlyA.userId}`,
        headers: { authorization: `Bearer ${tokB}` },
      });
      expect(getOther.statusCode).toBe(404);

      // Source B cannot filter by Source A's externalId
      const filterOther = await built.app.inject({
        method: 'GET',
        url: `/scim/v2/Users?filter=${encodeURIComponent('externalId eq "secret-entra-sub-shared"')}`,
        headers: { authorization: `Bearer ${tokB}` },
      });
      expect(filterOther.json().totalResults).toBe(0);

      // Source B GET Groups only includes owned/linked members
      const groupsB = await built.app.inject({
        method: 'GET',
        url: `/scim/v2/Groups/${team.teamId}`,
        headers: { authorization: `Bearer ${tokB}` },
      });
      expect(groupsB.json().members).toHaveLength(0);

      const groupsA = await built.app.inject({
        method: 'GET',
        url: `/scim/v2/Groups/${team.teamId}`,
        headers: { authorization: `Bearer ${tokA}` },
      });
      expect((groupsA.json().members as Array<{ value: string }>).map((m) => m.value)).toEqual([
        onlyA.userId,
      ]);

      // Unquoted boolean filters (API-73)
      const activeTrue = await built.app.inject({
        method: 'GET',
        url: `/scim/v2/Users?filter=${encodeURIComponent('active eq true')}`,
        headers: { authorization: `Bearer ${tokA}` },
      });
      expect(activeTrue.statusCode).toBe(200);
      expect(activeTrue.json().totalResults).toBe(1);

      const activeFalse = await built.app.inject({
        method: 'GET',
        url: `/scim/v2/Users?filter=${encodeURIComponent('active eq false')}`,
        headers: { authorization: `Bearer ${tokA}` },
      });
      expect(activeFalse.statusCode).toBe(200);
      expect(activeFalse.json().totalResults).toBe(1);

      // Non-authoritative Source B cannot edit email (403)
      const emailEditB = await built.app.inject({
        method: 'PATCH',
        url: `/scim/v2/Users/${shared.userId}`,
        headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/scim+json' },
        payload: { Operations: [{ op: 'replace', path: 'userName', value: 'hijack@corp.example' }] },
      });
      expect(emailEditB.statusCode).toBe(403);
      expect((await repo.getUser(shared.userId))?.email).toBe('shared@corp.example');

      // Non-authoritative Source B cannot reactivate offboarded user (403)
      const reactivateB = await built.app.inject({
        method: 'PATCH',
        url: `/scim/v2/Users/${shared.userId}`,
        headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/scim+json' },
        payload: { Operations: [{ op: 'replace', path: 'active', value: true }] },
      });
      expect(reactivateB.statusCode).toBe(403);
      expect((await repo.getUser(shared.userId))?.status).toBe('offboarded');

      // Authoritative Source A CAN reactivate, while keeping Source B's disabled_in_idp identity untouched
      const reactivateA = await built.app.inject({
        method: 'PATCH',
        url: `/scim/v2/Users/${shared.userId}`,
        headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/scim+json' },
        payload: { Operations: [{ op: 'replace', path: 'active', value: true }] },
      });
      expect(reactivateA.statusCode).toBe(200);
      expect((await repo.getUser(shared.userId))?.status).toBe('active');
      const sharedIds = await repo.listUserIdentities(shared.userId);
      expect(sharedIds.find((i) => i.sourceId === srcB.sourceId)?.status).toBe('disabled_in_idp');

      // Excessive PATCH Operations capped at 100
      const tooManyOps = await built.app.inject({
        method: 'PATCH',
        url: `/scim/v2/Users/${onlyA.userId}`,
        headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/scim+json' },
        payload: {
          Operations: Array.from({ length: 101 }, () => ({
            op: 'replace',
            path: 'displayName',
            value: 'X',
          })),
        },
      });
      expect(tooManyOps.statusCode).toBe(400);
      expect(tooManyOps.json().scimType).toBe('tooMany');
    });

    it('blocks recycled-email takeover, offboarded email link, non-primary adoption of local org_admin, and active statusSource=admin immunity', async () => {
      const built = await startApp();
      const { repo } = built.services;
      const team = (await repo.listTeams())[0]!;
      const primary = await repo.createIdpSource({
        sourceId: 'idp-p',
        name: 'Primary',
        provider: 'entra_id',
        enabled: true,
        isPrimary: true,
        priority: 10,
      });
      const secondary = await repo.createIdpSource({
        sourceId: 'idp-s',
        name: 'Secondary',
        provider: 'generic_oidc',
        enabled: true,
        isPrimary: false,
        priority: 50,
      });
      const allSources = await repo.listIdpSources();

      // Existing active user with distinct non-synthetic subject on same source
      await repo.createUser({
        email: 'recycled@corp.example',
        displayName: 'Old Employee',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        role: 'developer',
        status: 'active',
        idpProvider: 'entra_id',
        idpSubject: 'oid-original-1',
        authoritativeSourceId: primary.sourceId,
      });
      const mismatch = await resolveCanonicalUserForSource({
        repo,
        source: primary,
        idpSubject: 'oid-new-hire-2',
        email: 'recycled@corp.example',
        emailVerified: true,
        accountLinkingPolicy: 'verified_email',
        sources: allSources,
      });
      expect(mismatch.outcome).toBe('conflict');
      expect(mismatch.reason).toBe('subject_mismatch_for_email');

      // Offboarded user cannot be linked by email even from a different source
      await repo.createUser({
        email: 'former@corp.example',
        displayName: 'Former',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        role: 'developer',
        status: 'offboarded',
        idpProvider: 'entra_id',
        idpSubject: 'oid-former',
        authoritativeSourceId: primary.sourceId,
      });
      const offboardedRes = await resolveCanonicalUserForSource({
        repo,
        source: secondary,
        idpSubject: 'okta-former-new',
        email: 'former@corp.example',
        emailVerified: true,
        accountLinkingPolicy: 'verified_email',
        sources: allSources,
      });
      expect(offboardedRes.outcome).toBe('conflict');
      expect(offboardedRes.reason).toBe('offboarded_account_link_denied');

      // Non-primary source CANNOT adopt standalone_local org_admin; primary CAN
      const admin = (await repo.getUserByEmail('admin@corp.example'))!;
      expect(admin.idpProvider).toBe('standalone_local');
      expect(admin.role).toBe('org_admin');

      const secAdopt = await resolveCanonicalUserForSource({
        repo,
        source: secondary,
        idpSubject: 'okta-admin',
        email: admin.email,
        emailVerified: true,
        accountLinkingPolicy: 'verified_email',
        sources: allSources,
      });
      expect(secAdopt.outcome).toBe('conflict');
      expect(secAdopt.reason).toBe('privileged_account_link_denied');

      const priAdopt = await resolveCanonicalUserForSource({
        repo,
        source: primary,
        idpSubject: 'oid-admin',
        email: admin.email,
        emailVerified: true,
        accountLinkingPolicy: 'verified_email',
        sources: allSources,
      });
      expect(priAdopt.outcome).toBe('linked_by_email');

      // API-22: active user with statusSource='admin' IS still offboarded; suspended is preserved
      const activeAdminSrc = await repo.createUser({
        email: 'active-admin-src@corp.example',
        displayName: 'Active Admin Src',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        role: 'developer',
        status: 'active',
        statusSource: 'admin',
        idpProvider: 'entra_id',
        idpSubject: 'oid-aas',
        authoritativeSourceId: primary.sourceId,
      });
      const evalActive = evaluateCrossSourceOffboarding({
        user: activeAdminSrc,
        absentSource: primary,
        allUserIdentities: [],
        allSources,
        crossSourceOffboardPolicy: 'primary_authoritative',
        explicitlyDisabledInIdp: true,
      });
      expect(evalActive.decision).toBe('offboard_user');

      const evalSuspended = evaluateCrossSourceOffboarding({
        user: { ...activeAdminSrc, status: 'suspended' },
        absentSource: primary,
        allUserIdentities: [],
        allSources,
        crossSourceOffboardPolicy: 'primary_authoritative',
        explicitlyDisabledInIdp: true,
      });
      expect(evalSuspended.decision).toBe('preserve_admin_status');
    });
  });

  describe('API-08, API-23, API-38, API-51 & API-74: Partner auth hardening', () => {
    it('enforces secretEnvVar prefix/length, teamId mandate, role/partner citizenIdHash scoping, am=partner_sso, 410 GET ?assertion=, future iat, relay auth, and recaptcha rejection', async () => {
      const strongSecret = 'partner-strong-secret-0123456789abcdef-ok';
      setTestEnv('AGY_PARTNER_SECRET_OK', strongSecret);
      setTestEnv('AGY_PARTNER_SECRET_SHORT', 'too-short');
      setTestEnv('NODE_ENV', 'test');

      const built = await startApp({
        controlPlaneHost: 'https://cp.corp.example',
        gatewayPublicHost: 'https://gw.corp.example',
      });
      const { repo } = built.services;
      const team = (await repo.listTeams())[0]!;
      const otherTeam = await repo.createTeam({
        orgId: team.orgId,
        buId: team.buId,
        name: 'Other Team',
        managerEmail: 'mgr@corp.example',
      });
      const admin = (await repo.getUserByEmail('admin@corp.example'))!;
      const adminCookie = await makeAdminCookie(built, admin);

      // Disallowed secretEnvVar rejected on create & live test
      const badEnv = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/partners',
        headers: { cookie: adminCookie },
        payload: {
          partnerId: 'p-bad',
          name: 'Bad Env',
          issuer: 'https://bad.partner.example',
          audience: 'agy',
          verificationMethod: 'hmac_secret',
          secretEnvVar: 'NODE_ENV',
          defaultTeamId: team.teamId,
        },
      });
      expect(badEnv.statusCode).toBe(400);
      expect(badEnv.json().code).toBe('INVALID_SECRET_ENV_VAR');

      const badTest = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/partners/test',
        headers: { cookie: adminCookie },
        payload: {
          issuer: 'https://bad.partner.example',
          audience: 'agy',
          verificationMethod: 'hmac_secret',
          secretEnvVar: 'SESSION_SECRET',
        },
      });
      expect(badTest.json().ok).toBe(false);

      // Short secret (< 32 bytes) rejected
      const shortEnv = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/partners',
        headers: { cookie: adminCookie },
        payload: {
          partnerId: 'p-short',
          name: 'Short',
          issuer: 'https://short.partner.example',
          audience: 'agy',
          verificationMethod: 'hmac_secret',
          secretEnvVar: 'AGY_PARTNER_SECRET_SHORT',
          defaultTeamId: team.teamId,
        },
      });
      expect(shortEnv.statusCode).toBe(400);
      expect(shortEnv.json().code).toBe('PARTNER_SECRET_WEAK');

      // Missing defaultTeamId & allowedTeamIds rejected when allowAutoProvision=true
      const noTeam = await built.app.inject({
        method: 'POST',
        url: '/api/v1/identity/partners',
        headers: { cookie: adminCookie },
        payload: {
          partnerId: 'p-noteam',
          name: 'No Team',
          issuer: 'https://noteam.partner.example',
          audience: 'agy',
          verificationMethod: 'hmac_secret',
          secretEnvVar: 'AGY_PARTNER_SECRET_OK',
          allowAutoProvision: true,
        },
      });
      expect(noTeam.statusCode).toBe(400);
      expect(noTeam.json().code).toBe('PARTNER_TEAM_SCOPE_REQUIRED');

      // Even if a legacy DB row has both empty, runtime rejects unsigned teamId
      await repo.createPartnerConfig({
        partnerId: 'p-legacy-open',
        name: 'Legacy Open',
        enabled: true,
        issuer: 'https://legacy.partner.example',
        audience: 'agy',
        verificationMethod: 'hmac_secret',
        secretEnvVar: 'AGY_PARTNER_SECRET_OK',
        citizenIdClaim: 'pid',
        emailDomainFallback: 'citizen.example',
        defaultTeamId: null,
        allowedTeamIds: [],
        allowAutoProvision: true,
        defaultMonthlyUsdLimit: 10,
        defaultDailyUsdLimit: 2,
        maxParallelRequests: 2,
      });

      const signHmac = async (
        iss: string,
        claims: Record<string, unknown>,
        iatOffsetSec = 0,
      ) => {
        const nowSec = Math.floor(Date.now() / 1000);
        return new SignJWT(claims)
          .setProtectedHeader({ alg: 'HS256' })
          .setIssuer(iss)
          .setAudience('agy')
          .setJti(crypto.randomUUID())
          .setIssuedAt(nowSec + iatOffsetSec)
          .setExpirationTime(nowSec + iatOffsetSec + 120)
          .sign(new TextEncoder().encode(strongSecret));
      };

      const openHandoff = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: {
          partnerId: 'p-legacy-open',
          teamId: otherTeam.teamId,
          assertion: await signHmac('https://legacy.partner.example', { sub: 'c1' }),
        },
      });
      expect(openHandoff.statusCode).toBe(403);
      expect(openHandoff.json().code).toBe('PARTNER_TEAM_SCOPE_REQUIRED');

      // Create two valid partners A & B
      const makePartner = async (id: string) =>
        built.app.inject({
          method: 'POST',
          url: '/api/v1/identity/partners',
          headers: { cookie: adminCookie },
          payload: {
            partnerId: id,
            name: `Partner ${id}`,
            issuer: `https://${id}.partner.example`,
            audience: 'agy',
            verificationMethod: 'hmac_secret',
            secretEnvVar: 'AGY_PARTNER_SECRET_OK',
            defaultTeamId: team.teamId,
          },
        });
      expect((await makePartner('pa')).statusCode).toBe(201);
      expect((await makePartner('pb')).statusCode).toBe(201);

      // Future iat > 60s skew rejected
      const futureJwt = await signHmac('https://pa.partner.example', { sub: 'sub-1' }, 180);
      const futureRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: { partnerId: 'pa', assertion: futureJwt },
      });
      expect(futureRes.statusCode).toBe(401);
      expect(futureRes.json().code).toBe('ASSERTION_IAT_IN_FUTURE');

      // recaptchaToken rejected when unsupported
      const recaptchaRes = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: {
          partnerId: 'pa',
          assertion: await signHmac('https://pa.partner.example', { sub: 'sub-rc' }),
          recaptchaToken: 'fake-token',
        },
      });
      expect(recaptchaRes.statusCode).toBe(400);
      expect(recaptchaRes.json().code).toBe('RECAPTCHA_UNSUPPORTED');

      // Unauthenticated X-AGY-Broker-Relay header ignored (API-38)
      const handoffA = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        headers: { 'x-agy-broker-relay': 'true' },
        payload: {
          partnerId: 'pa',
          assertion: await signHmac('https://pa.partner.example', { sub: 'shared-sub' }),
        },
      });
      expect(handoffA.statusCode).toBe(200);
      const bodyA = handoffA.json() as {
        userId: string;
        ssoCode: string;
        downloads: { vsixUrl: string };
      };
      expect(bodyA.downloads.vsixUrl).toBe('https://cp.corp.example/api/v1/setup/extension.vsix');

      // Partner B with SAME `sub` gets a DIFFERENT domain-separated user (cannot take over Partner A's user!)
      const handoffB = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: {
          partnerId: 'pb',
          assertion: await signHmac('https://pb.partner.example', { sub: 'shared-sub' }),
        },
      });
      expect(handoffB.statusCode).toBe(200);
      expect(handoffB.json().userId).not.toBe(bodyA.userId);

      // Partner B with SAME `pid` as Partner A's user is rejected (403 PARTNER_SUBJECT_SCOPE_MISMATCH)
      const handoffPidA = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: {
          partnerId: 'pa',
          assertion: await signHmac('https://pa.partner.example', { pid: '1100110011001' }),
        },
      });
      expect(handoffPidA.statusCode).toBe(200);
      const handoffPidB = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: {
          partnerId: 'pb',
          assertion: await signHmac('https://pb.partner.example', { pid: '1100110011001' }),
        },
      });
      expect(handoffPidB.statusCode).toBe(403);
      expect(handoffPidB.json().code).toBe('PARTNER_SUBJECT_SCOPE_MISMATCH');

      // citizenIdHash belonging to org_admin rejected (403 PARTNER_ACCOUNT_ROLE_FORBIDDEN)
      const adminPidHash = built.services.brokerCrypto.hashCitizenId('9999999999999');
      await repo.updateUser(admin.userId, { citizenIdHash: adminPidHash });
      const adminTakeover = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: {
          partnerId: 'pa',
          assertion: await signHmac('https://pa.partner.example', { pid: '9999999999999' }),
        },
      });
      expect(adminTakeover.statusCode).toBe(403);
      expect(adminTakeover.json().code).toBe('PARTNER_ACCOUNT_ROLE_FORBIDDEN');

      // Deprecated GET /partner/sso?assertion= returns 410 and sets NO session cookie
      const getAssertion = await built.app.inject({
        method: 'GET',
        url: `/api/v1/auth/partner/sso?partnerId=pa&assertion=${encodeURIComponent(
          await signHmac('https://pa.partner.example', { sub: 'shared-sub' }),
        )}`,
      });
      expect(getAssertion.statusCode).toBe(410);
      expect(getAssertion.json().code).toBe('DEPRECATED_GET_ASSERTION');
      expect(extractCookiePair(getAssertion.headers['set-cookie'], SESSION_COOKIE_NAME)).toBe('');

      // Valid GET /partner/sso?code= mints session with am: 'partner_sso'
      const ssoRes = await built.app.inject({
        method: 'GET',
        url: `/api/v1/auth/partner/sso?code=${encodeURIComponent(bodyA.ssoCode)}`,
      });
      expect(ssoRes.statusCode).toBe(302);
      const sessionJwt = extractCookieValue(ssoRes.headers['set-cookie'], SESSION_COOKIE_NAME);
      expect(decodeJwt(sessionJwt).am).toBe('partner_sso');
      const audits = await repo.listAdminAuditEvents({ action: 'auth.partner_sso_login' });
      expect(audits.events.length).toBeGreaterThanOrEqual(1);
    });

    it('fails closed with 501 when recaptcha config is set', async () => {
      const built = await startApp({
        recaptchaProjectId: 'demo-proj',
        recaptchaSiteKey: 'demo-key',
      });
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/partner/handoff',
        payload: { assertion: 'aaaaaaaaaa.bbbbbbbbbb.cccccccccc', recaptchaToken: 'tok' },
      });
      expect(res.statusCode).toBe(501);
      expect(res.json().code).toBe('RECAPTCHA_NOT_IMPLEMENTED');
    });
  });

  describe('API-60 & API-65: Equal-priority tie-break, immutable idpGroupId, Google truncation/archived & sync lock', () => {
    it('prevents equal-priority IdP ping-pong deterministically', () => {
      const baseUser = {
        userId: 'u1',
        teamId: 'team-b',
        buId: 'bu-1',
        role: 'developer',
        authoritativeSourceId: 'src-b',
        identityConflict: false,
        identityConflictDetail: null,
      } as unknown as User;
      const srcA = { sourceId: 'src-a', name: 'Source A', priority: 10, isPrimary: false };
      const srcB = { sourceId: 'src-b', name: 'Source B', priority: 10, isPrimary: false };

      // src-a beats src-b lexicographically
      const ab = resolveMultiSourceMembershipChange({
        existingUser: baseUser,
        incomingSource: srcA,
        incomingMapping: { teamId: 'team-a', buId: 'bu-1', role: 'developer' },
        authoritativeSource: srcB,
        conflictPolicy: 'source_priority',
        isLastOrgAdmin: false,
      });
      expect(ab.incomingIsAuthoritative).toBe(true);
      expect(ab.nextAuthoritativeSourceId).toBe('src-a');

      // src-b does NOT supersede src-a back (no ping-pong!)
      const ba = resolveMultiSourceMembershipChange({
        existingUser: { ...baseUser, teamId: 'team-a', authoritativeSourceId: 'src-a' },
        incomingSource: srcB,
        incomingMapping: { teamId: 'team-b', buId: 'bu-1', role: 'developer' },
        authoritativeSource: srcA,
        conflictPolicy: 'source_priority',
        isLastOrgAdmin: false,
      });
      expect(ba.incomingIsAuthoritative).toBe(false);
      expect(ba.nextAuthoritativeSourceId).toBe('src-a');
      expect(ba.nextTeamId).toBe('team-a');
    });

    it('matches immutable idpGroupId when present instead of mutable idpGroupName', () => {
      const adapter = new IdpAdapter(loadConfig({ nodeEnv: 'test', sqlitePath: ':memory:' }));
      const mappings: IdpGroupMapping[] = [
        {
          mappingId: 'm1',
          idpProvider: 'entra_id',
          idpGroupId: 'grp-uuid-123',
          idpGroupName: 'Admins',
          orgId: 'org-1',
          buId: 'bu-1',
          teamId: 'team-1',
          assignedRole: 'org_admin',
          priority: 10,
          createdAt: new Date().toISOString(),
        },
        {
          mappingId: 'm2',
          idpProvider: 'entra_id',
          idpGroupId: '',
          idpGroupName: 'LegacyNameOnly',
          orgId: 'org-1',
          buId: 'bu-1',
          teamId: 'team-2',
          assignedRole: 'developer',
          priority: 20,
          createdAt: new Date().toISOString(),
        },
      ];

      // Renamed/display name "Admins" MUST NOT match m1 when idpGroupId is non-empty
      expect(adapter.resolveMappingForGroups('entra_id', ['Admins'], mappings).primary).toBeNull();
      // Exact immutable idpGroupId matches
      expect(
        adapter.resolveMappingForGroups('entra_id', ['grp-uuid-123'], mappings).primary?.mappingId,
      ).toBe('m1');
      // Empty idpGroupId falls back to idpGroupName
      expect(
        adapter.resolveMappingForGroups('entra_id', ['LegacyNameOnly'], mappings).primary
          ?.mappingId,
      ).toBe('m2');
    });

    it('propagates Google suspended/archived-user truncation and detects archived users', async () => {
      const cfg = loadConfig({
        nodeEnv: 'test',
        sqlitePath: ':memory:',
        gcpDirectoryCustomerId: 'C00test',
      });
      const idpConfig = {
        activeProvider: 'gcp_cloud_identity',
        gcpCustomerId: 'C00test',
        entraTenantId: '',
        entraClientId: '',
        entraIssuerUrl: '',
        gcpClientId: '',
        gcpDomain: 'corp.example',
        oidcIssuerUrl: '',
        oidcClientId: '',
        oidcGroupsClaim: 'groups',
        unmappedUserPolicy: 'deny',
        roleManagementMode: 'idp_group_mapped',
        defaultTeamId: null,
        allowLocalSelfRegistration: false,
        bootstrapAdminRetired: false,
        syncIntervalMinutes: 15,
        autoOffboardEnabled: true,
        lastSyncAt: null,
        updatedAt: new Date().toISOString(),
      } as Parameters<IdpDirectorySyncService['fetchMappedMemberships']>[0];
      const mapping: IdpGroupMapping = {
        mappingId: 'm1',
        idpProvider: 'gcp_cloud_identity',
        idpGroupId: 'eng@corp.example',
        idpGroupName: 'Eng',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'team-1',
        assignedRole: 'developer',
        priority: 10,
        createdAt: new Date().toISOString(),
      };

      const seenQueries = new Set<string>();
      const dirSync = new IdpDirectorySyncService(cfg, {
        metadataTokenFetcher: async () => 'tok',
        saEmailFetcher: async () => 'sa@demo.iam.gserviceaccount.com',
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.includes('/groups:lookup')) {
            return new Response(JSON.stringify({ name: 'groups/g1' }), { status: 200 });
          }
          if (url.pathname.includes('searchTransitiveMemberships')) {
            return new Response(
              JSON.stringify({
                memberships: [
                  {
                    name: 'groups/g1/memberships/m-1',
                    member: 'users/1001',
                    preferredMemberKey: [{ id: 'archived@corp.example' }],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (url.hostname === 'admin.googleapis.com') {
            const q = url.searchParams.get('query') ?? '';
            seenQueries.add(q);
            if (q === 'isArchived=true') {
              return new Response(
                JSON.stringify({
                  users: [{ primaryEmail: 'archived@corp.example', archived: true }],
                }),
                { status: 200 },
              );
            }
            // Simulate endless pages on isSuspended=true so truncation trips
            return new Response(
              JSON.stringify({ users: [], nextPageToken: 'always-more' }),
              { status: 200 },
            );
          }
          return new Response('{}', { status: 404 });
        },
      });

      const res = await dirSync.fetchMappedMemberships(idpConfig, [mapping]);
      expect(seenQueries.has('isSuspended=true')).toBe(true);
      expect(seenQueries.has('isArchived=true')).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.warning).toMatch(/pagination cap/i);
      expect(res.members[0]!.accountEnabled).toBe(false);
      // Prefers immutable m.member over mutable m.name
      expect(res.members[0]!.idpSubject).toBe('users/1001');
    });

    it('acquires idp_auto_sync distributed lock on manual runDirectorySync and skips when held', async () => {
      const { store, redis } = createFakeRedisLock();
      const built = await startApp({}, { redisClient: redis });
      const { idpAdapter, repo, litellmClient, budgetEngine, config, idpDirectorySync } =
        built.services;

      // Pre-hold lock as another replica
      store.set(`agy:lock:${IDP_AUTO_SYNC_LOCK_JOB}`, '999999-other-replica');
      const skipped = await idpAdapter.runDirectorySync(
        repo,
        litellmClient,
        budgetEngine,
        config,
        idpDirectorySync,
      );
      expect(skipped.skippedDueToLock).toBe(true);

      // Release lock -> manual sync runs and releases lock on completion
      store.delete(`agy:lock:${IDP_AUTO_SYNC_LOCK_JOB}`);
      const ran = await idpAdapter.runDirectorySync(
        repo,
        litellmClient,
        budgetEngine,
        config,
        idpDirectorySync,
      );
      expect(ran.skippedDueToLock).toBeUndefined();
      expect(store.has(`agy:lock:${IDP_AUTO_SYNC_LOCK_JOB}`)).toBe(false);
    });
  });
});
