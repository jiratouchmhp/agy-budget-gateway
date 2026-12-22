import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import {
  DEFAULT_DOWNGRADE_MAP,
  isSafeHttpsIssuerUrl,
  type IdpConfig,
  type IdpSourceConfig,
  type User,
} from '@agy/shared';
import { loadStarterBootstrapConfig } from '../db/bootstrap.js';
import {
  idpSourceToConfig,
  isExplicitPlatformManagedMode,
  resolveCanonicalUserForSource,
  resolveEffectiveRoleManagementMode,
  resolveMultiSourceMembershipChange,
} from '../services/multiIdpUserResolver.js';
import {
  buildSessionCookieHeader,
  createSessionToken,
} from '../services/sessionAuth.js';
import {
  isCohortExpired,
  recordAdminAudit,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

const SAML_STATE_COOKIE_NAME = 'agy_saml_state';
const SAML_STATE_TTL_SECONDS = 10 * 60;
const SAML_STATE_ISSUER = 'agy-control-plane';
const SAML_STATE_AUDIENCE = 'agy-saml-state';
const SAML_CLOCK_SKEW_MS = 120 * 1000;

const SAML_REDIRECT_SIG_ALG_ECDSA_SHA256 =
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256';

interface SamlParsedAssertion {
  statusCode: string | null;
  issuer: string | null;
  nameId: string | null;
  email: string | null;
  displayName: string | null;
  groups: string[];
  audience: string | null;
  notBefore: string | null;
  notOnOrAfter: string | null;
  inResponseTo: string | null;
  destination: string | null;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function isSecureCookieRequest(req: FastifyRequest, nodeEnv: string): boolean {
  if (nodeEnv === 'production') return true;
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim();
  return proto === 'https' || req.protocol === 'https';
}

function deriveControlPlaneOrigin(
  req: FastifyRequest,
  configuredControlPlaneHost: string,
): string {
  const rawFwdHost = req.headers['x-forwarded-host'];
  const fwdHost = (Array.isArray(rawFwdHost) ? rawFwdHost[0] : rawFwdHost)?.split(',')[0]?.trim();
  const rawHost = req.headers.host;
  const headerHost = fwdHost || (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.trim() || '';

  const rawProto = req.headers['x-forwarded-proto'];
  const proto =
    (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim() ||
    req.protocol ||
    'https';

  if (headerHost && headerHost !== 'localhost:80') {
    try {
      return new URL(`${proto}://${headerHost}`).origin;
    } catch {
      // Fallback below
    }
  }
  try {
    return new URL(configuredControlPlaneHost).origin;
  } catch {
    return 'http://localhost:8080';
  }
}

function deriveDisplayName(email: string): string {
  const local = email.split('@')[0] ?? 'User';
  const formatted = local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

function buildSamlStateCookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${SAML_STATE_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SAML_STATE_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function buildClearSamlStateCookieHeader(secure: boolean): string {
  const parts = [
    `${SAML_STATE_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function extractFirstTagText(xml: string, localName: string): string | null {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localName}>`,
    'i',
  );
  const match = xml.match(re);
  if (!match) return null;
  return unescapeXml(match[1].trim()) || null;
}

function extractTagAttribute(
  xml: string,
  localName: string,
  attrName: string,
): string | null {
  const tagRe = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${localName}\\b([^>]*)>`, 'i');
  const tagMatch = xml.match(tagRe);
  if (!tagMatch) return null;
  const attrs = tagMatch[1];
  const attrRe = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const attrMatch = attrs.match(attrRe);
  if (!attrMatch) return null;
  return unescapeXml((attrMatch[1] ?? attrMatch[2] ?? '').trim()) || null;
}

function extractSamlAttributes(xml: string): Map<string, string[]> {
  const attrs = new Map<string, string[]>();
  const attrBlockRe =
    /<(?:[A-Za-z0-9_-]+:)?Attribute\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?Attribute>/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = attrBlockRe.exec(xml)) !== null) {
    const attrHeader = blockMatch[1];
    const attrBody = blockMatch[2];
    const nameMatch = attrHeader.match(/\bName\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const name = unescapeXml((nameMatch?.[1] ?? nameMatch?.[2] ?? '').trim()).toLowerCase();
    if (!name) continue;

    const values: string[] = [];
    const valRe =
      /<(?:[A-Za-z0-9_-]+:)?AttributeValue\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?AttributeValue>/gi;
    let valMatch: RegExpExecArray | null;
    while ((valMatch = valRe.exec(attrBody)) !== null) {
      const v = unescapeXml(valMatch[1].trim());
      if (v) values.push(v);
    }
    if (values.length > 0) {
      const existing = attrs.get(name) ?? [];
      existing.push(...values);
      attrs.set(name, existing);
    }
  }
  return attrs;
}

function parseSamlResponseXml(xml: string): SamlParsedAssertion {
  const assertionMatch = xml.match(
    /<(?:[A-Za-z0-9_-]+:)?Assertion\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?Assertion>/i,
  );
  const assertionXml = assertionMatch ? assertionMatch[0] : xml;

  const statusCode = extractTagAttribute(xml, 'StatusCode', 'Value');
  const issuer =
    extractFirstTagText(assertionXml, 'Issuer') ?? extractFirstTagText(xml, 'Issuer');
  const nameId = extractFirstTagText(assertionXml, 'NameID');
  const audience = extractFirstTagText(assertionXml, 'Audience');
  const notBefore = extractTagAttribute(assertionXml, 'Conditions', 'NotBefore');
  const notOnOrAfter =
    extractTagAttribute(assertionXml, 'Conditions', 'NotOnOrAfter') ??
    extractTagAttribute(assertionXml, 'SubjectConfirmationData', 'NotOnOrAfter');
  const inResponseTo =
    extractTagAttribute(xml, 'Response', 'InResponseTo') ??
    extractTagAttribute(assertionXml, 'SubjectConfirmationData', 'InResponseTo');
  const destination = extractTagAttribute(xml, 'Response', 'Destination');

  const attrMap = extractSamlAttributes(assertionXml);
  const pickFirstAttr = (keys: string[]): string | null => {
    for (const k of keys) {
      const vals = attrMap.get(k.toLowerCase());
      if (vals && vals.length > 0) return vals[0];
    }
    return null;
  };
  const pickAllAttrs = (keys: string[]): string[] => {
    const out: string[] = [];
    for (const k of keys) {
      const vals = attrMap.get(k.toLowerCase());
      if (vals) out.push(...vals);
    }
    return Array.from(new Set(out));
  };

  const email =
    pickFirstAttr([
      'email',
      'mail',
      'emailaddress',
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
      'urn:oid:0.9.2342.19200300.100.1.3',
    ]) ?? (nameId && nameId.includes('@') ? nameId : null);

  const displayName = pickFirstAttr([
    'displayname',
    'name',
    'cn',
    'fullname',
    'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
    'http://schemas.microsoft.com/identity/claims/displayname',
  ]);

  const groups = pickAllAttrs([
    'groups',
    'group',
    'memberof',
    'http://schemas.microsoft.com/ws/2008/06/identity/claims/groups',
    'http://schemas.xmlsoap.org/claims/group',
  ]);

  return {
    statusCode,
    issuer,
    nameId,
    email: email ? email.trim().toLowerCase() : null,
    displayName,
    groups,
    audience,
    notBefore,
    notOnOrAfter,
    inResponseTo,
    destination,
  };
}

function mapXmlDigestAlg(uri: string | null): 'sha256' | 'sha384' | 'sha512' | 'sha1' | null {
  const u = (uri ?? '').trim().toLowerCase();
  if (u.endsWith('#sha256') || u === 'http://www.w3.org/2001/04/xmlenc#sha256') return 'sha256';
  if (u.endsWith('#sha384')) return 'sha384';
  if (u.endsWith('#sha512')) return 'sha512';
  if (u.endsWith('#sha1') || u === 'http://www.w3.org/2000/09/xmldsig#sha1') return 'sha1';
  return null;
}

function mapXmlSigAlg(uri: string | null): 'RSA-SHA256' | 'RSA-SHA384' | 'RSA-SHA512' | 'RSA-SHA1' | 'SHA256' | null {
  const u = (uri ?? '').trim().toLowerCase();
  if (u.endsWith('#rsa-sha256')) return 'RSA-SHA256';
  if (u.endsWith('#rsa-sha384')) return 'RSA-SHA384';
  if (u.endsWith('#rsa-sha512')) return 'RSA-SHA512';
  if (u.endsWith('#rsa-sha1')) return 'RSA-SHA1';
  if (u.endsWith('#ecdsa-sha256')) return 'SHA256';
  return null;
}

function extractElementById(xml: string, refId: string): string | null {
  const escapedId = refId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const openRe = new RegExp(
    `<((?:[A-Za-z0-9_-]+:)?[A-Za-z0-9_-]+)\\b[^>]*\\bID\\s*=\\s*(?:"${escapedId}"|'${escapedId}')[^>]*>`,
    'i',
  );
  const openMatch = openRe.exec(xml);
  if (!openMatch) return null;
  const tagName = openMatch[1];
  const startIdx = openMatch.index;
  const closeToken = `</${tagName}>`;
  const closeIdx = xml.indexOf(closeToken, startIdx + openMatch[0].length);
  if (closeIdx < 0) return null;
  return xml.slice(startIdx, closeIdx + closeToken.length);
}

function resolvePublicKeyFromCertPem(certPem: string): crypto.KeyObject | null {
  const trimmed = certPem.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.includes('BEGIN CERTIFICATE')) {
      return new crypto.X509Certificate(trimmed).publicKey;
    }
    return crypto.createPublicKey(trimmed);
  } catch {
    return null;
  }
}

/**
 * Cryptographically verifies an enveloped XML Digital Signature (`<Signature>`) inside a
 * SAML 2.0 Response or Assertion against the configured IdP X.509 certificate PEM.
 */
export function verifySamlXmlSignature(
  xml: string,
  certificatePem: string,
): { valid: boolean; reason?: string } {
  const publicKey = resolvePublicKeyFromCertPem(certificatePem);
  if (!publicKey) {
    return { valid: false, reason: 'Configured SAML X.509 certificate PEM is invalid' };
  }

  const sigMatch = xml.match(
    /<(?:[A-Za-z0-9_-]+:)?Signature\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?Signature>/i,
  );
  if (!sigMatch) {
    return { valid: false, reason: 'SAML response is missing XML Digital Signature' };
  }
  const signatureXml = sigMatch[0];

  const signedInfoMatch = signatureXml.match(
    /<((?:[A-Za-z0-9_-]+:)?SignedInfo)\b([^>]*)>[\s\S]*?<\/\1>/i,
  );
  if (!signedInfoMatch) {
    return { valid: false, reason: 'SAML Signature is missing SignedInfo' };
  }
  const signedInfoRaw = signedInfoMatch[0];
  const signedInfoTag = signedInfoMatch[1];
  const signedInfoAttrs = signedInfoMatch[2];

  const signatureValueB64 = extractFirstTagText(signatureXml, 'SignatureValue')?.replace(/\s+/g, '');
  if (!signatureValueB64) {
    return { valid: false, reason: 'SAML Signature is missing SignatureValue' };
  }

  const sigMethodAlg = extractTagAttribute(signedInfoRaw, 'SignatureMethod', 'Algorithm');
  const nodeSigAlg = mapXmlSigAlg(sigMethodAlg);
  if (!nodeSigAlg) {
    return {
      valid: false,
      reason: `Unsupported XML SignatureMethod algorithm '${sigMethodAlg ?? 'unknown'}'`,
    };
  }

  const digestMethodAlg = extractTagAttribute(signedInfoRaw, 'DigestMethod', 'Algorithm');
  const nodeDigestAlg = mapXmlDigestAlg(digestMethodAlg);
  const expectedDigestB64 = extractFirstTagText(signedInfoRaw, 'DigestValue')?.replace(/\s+/g, '');
  if (!nodeDigestAlg || !expectedDigestB64) {
    return { valid: false, reason: 'SAML SignedInfo is missing valid DigestMethod or DigestValue' };
  }

  const refUri = extractTagAttribute(signedInfoRaw, 'Reference', 'URI') ?? '';
  let referencedXml: string | null = null;
  if (refUri.startsWith('#')) {
    referencedXml = extractElementById(xml, refUri.slice(1));
  } else if (refUri === '') {
    referencedXml = xml;
  }
  if (!referencedXml) {
    return { valid: false, reason: `Referenced SAML element '${refUri}' was not found` };
  }

  // Enveloped signature transform removes the <Signature> element before digesting
  const canonicalRef = referencedXml.replace(signatureXml, '');
  const computedDigest = crypto
    .createHash(nodeDigestAlg)
    .update(canonicalRef, 'utf8')
    .digest('base64');
  const expectedBuf = Buffer.from(expectedDigestB64, 'utf8');
  const computedBuf = Buffer.from(computedDigest, 'utf8');
  if (
    expectedBuf.length !== computedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, computedBuf)
  ) {
    return { valid: false, reason: 'SAML XML Reference DigestValue mismatch' };
  }

  const signatureBytes = Buffer.from(signatureValueB64, 'base64');

  // Verify SignedInfo directly, or with inherited xmlns:ds declaration if omitted on <SignedInfo>
  const signedInfoCandidates: string[] = [signedInfoRaw];
  const prefix = signedInfoTag.includes(':') ? signedInfoTag.split(':', 1)[0] : '';
  const nsAttr = prefix ? `xmlns:${prefix}` : 'xmlns';
  if (!new RegExp(`\\b${nsAttr}\\s*=`).test(signedInfoAttrs)) {
    const withNs = signedInfoRaw.replace(
      `<${signedInfoTag}${signedInfoAttrs}>`,
      `<${signedInfoTag}${signedInfoAttrs} ${nsAttr}="http://www.w3.org/2000/09/xmldsig#">`,
    );
    signedInfoCandidates.push(withNs);
  }

  for (const candidate of signedInfoCandidates) {
    try {
      const verifier = crypto.createVerify(nodeSigAlg);
      verifier.update(candidate, 'utf8');
      verifier.end();
      if (verifier.verify(publicKey, signatureBytes)) {
        return { valid: true };
      }
    } catch {
      // Try next canonical variant
    }
  }

  return { valid: false, reason: 'SAML XML SignatureValue verification failed' };
}

function getOrCreateSpSigningKey(): crypto.KeyObject {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey;
}

export function registerSamlSsoRoutes(app: FastifyInstance, services: AppServices): void {
  const spSigningKey = getOrCreateSpSigningKey();

  // Zero-dependency application/x-www-form-urlencoded parser for SAML 2.0 HTTP-POST Binding
  if (!app.hasContentTypeParser('application/x-www-form-urlencoded')) {
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        try {
          const raw = typeof body === 'string' ? body : body.toString('utf8');
          const params = new URLSearchParams(raw);
          const obj: Record<string, string> = {};
          for (const [k, v] of params.entries()) {
            obj[k] = v;
          }
          done(null, obj);
        } catch (err) {
          done(err instanceof Error ? err : new Error('Invalid form payload'));
        }
      },
    );
  }

  // 1. SAML 2.0 Service Provider Metadata XML
  app.get<{ Params: { sourceId: string } }>(
    '/api/v1/auth/saml/metadata/:sourceId',
    async (req, reply) => {
      const source = await services.repo.getIdpSource(req.params.sourceId);
      if (!source) {
        return reply.code(404).send({
          error: `Identity provider source '${req.params.sourceId}' not found`,
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }
      if (source.provider !== 'saml_sso') {
        return reply.code(400).send({
          error: `Identity provider source '${source.sourceId}' is configured as '${source.provider}', not 'saml_sso'`,
          code: 'INVALID_IDP_PROVIDER',
        });
      }

      const opsSettings = await services.repo.getOpsSettings();
      const origin = deriveControlPlaneOrigin(
        req,
        opsSettings.controlPlaneHost || services.config.controlPlaneHost,
      );
      const spEntityId = `${origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`;
      const acsUrl = `${origin}/api/v1/auth/saml/acs`;

      const metadataXml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeXml(spEntityId)}">\n` +
        `  <md:SPSSODescriptor AuthnRequestsSigned="true" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">\n` +
        `    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>\n` +
        `    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${escapeXml(acsUrl)}" index="1" isDefault="true"/>\n` +
        `  </md:SPSSODescriptor>\n` +
        `</md:EntityDescriptor>\n`;

      reply.header('Content-Type', 'application/samlmetadata+xml; charset=utf-8');
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send(metadataXml);
    },
  );

  // 2. SAML 2.0 SP-Initiated Login (HTTP-Redirect Binding with signed AuthnRequest)
  app.get<{ Querystring: { sourceId?: string; mode?: string } }>(
    '/api/v1/auth/saml/start',
    async (req, reply) => {
      const allSources = await services.repo.listIdpSources();
      const requestedSourceId = req.query?.sourceId?.trim() || '';
      const source = requestedSourceId
        ? (allSources.find((s) => s.sourceId === requestedSourceId) ?? null)
        : (allSources.find((s) => s.provider === 'saml_sso' && s.enabled) ?? null);

      if (!source) {
        return reply.code(404).send({
          error: requestedSourceId
            ? `SAML identity provider source '${requestedSourceId}' not found`
            : 'No enabled SAML 2.0 identity provider source is configured',
          code: 'IDP_SOURCE_NOT_FOUND',
        });
      }
      if (source.provider !== 'saml_sso') {
        return reply.code(400).send({
          error: `Identity provider source '${source.sourceId}' is not a SAML 2.0 source`,
          code: 'INVALID_IDP_PROVIDER',
        });
      }
      if (!source.enabled) {
        return reply.code(403).send({
          error: `Identity provider source '${source.name}' is disabled`,
          code: 'IDP_SOURCE_DISABLED',
        });
      }
      const samlSsoUrl = (source.samlSsoUrl ?? '').trim();
      if (!samlSsoUrl || !isSafeHttpsIssuerUrl(samlSsoUrl)) {
        return reply.code(400).send({
          error: 'SAML 2.0 source is missing a valid HTTPS Single Sign-On URL (samlSsoUrl)',
          code: 'SAML_NOT_CONFIGURED',
        });
      }

      const opsSettings = await services.repo.getOpsSettings();
      const origin = deriveControlPlaneOrigin(
        req,
        opsSettings.controlPlaneHost || services.config.controlPlaneHost,
      );
      const spEntityId = `${origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`;
      const acsUrl = `${origin}/api/v1/auth/saml/acs`;
      const requestId = `_${crypto.randomBytes(16).toString('hex')}`;
      const issueInstant = new Date().toISOString();

      const authnRequestXml =
        `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"` +
        ` ID="${escapeXml(requestId)}" Version="2.0" IssueInstant="${escapeXml(issueInstant)}"` +
        ` Destination="${escapeXml(samlSsoUrl)}"` +
        ` ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"` +
        ` AssertionConsumerServiceURL="${escapeXml(acsUrl)}">` +
        `<saml:Issuer>${escapeXml(spEntityId)}</saml:Issuer>` +
        `<samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true"/>` +
        `</samlp:AuthnRequest>`;

      const samlRequestB64 = zlib.deflateRawSync(Buffer.from(authnRequestXml, 'utf8')).toString('base64');

      const stateKey = new TextEncoder().encode(services.sessionSecret);
      const nowSec = Math.floor(Date.now() / 1000);
      const relayStateJwt = await new SignJWT({
        sourceId: source.sourceId,
        requestId,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer(SAML_STATE_ISSUER)
        .setAudience(SAML_STATE_AUDIENCE)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + SAML_STATE_TTL_SECONDS)
        .sign(stateKey);

      const signedQueryString =
        `SAMLRequest=${encodeURIComponent(samlRequestB64)}` +
        `&RelayState=${encodeURIComponent(relayStateJwt)}` +
        `&SigAlg=${encodeURIComponent(SAML_REDIRECT_SIG_ALG_ECDSA_SHA256)}`;
      const signatureB64 = crypto
        .sign('sha256', Buffer.from(signedQueryString, 'utf8'), spSigningKey)
        .toString('base64');

      const separator = samlSsoUrl.includes('?') ? '&' : '?';
      const redirectUrl = `${samlSsoUrl}${separator}${signedQueryString}&Signature=${encodeURIComponent(signatureB64)}`;

      const secure = isSecureCookieRequest(req, services.config.nodeEnv);
      reply.header('Set-Cookie', buildSamlStateCookieHeader(relayStateJwt, secure));
      reply.header('Cache-Control', 'no-store');

      if (req.query?.mode === 'json') {
        return reply.code(200).send({
          redirectUrl,
          requestId,
          sourceId: source.sourceId,
          spEntityId,
          acsUrl,
        });
      }
      return reply.code(302).redirect(redirectUrl);
    },
  );

  // 3. SAML 2.0 Assertion Consumer Service (HTTP-POST Binding)
  app.post('/api/v1/auth/saml/acs', async (req, reply) => {
    const secure = isSecureCookieRequest(req, services.config.nodeEnv);
    const clearStateCookie = buildClearSamlStateCookieHeader(secure);
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};

    const rawSamlResponse =
      typeof body.SAMLResponse === 'string'
        ? body.SAMLResponse.trim()
        : typeof body.samlResponse === 'string'
          ? body.samlResponse.trim()
          : '';
    if (!rawSamlResponse) {
      return reply.code(400).send({
        error: 'Missing SAMLResponse payload',
        code: 'MISSING_SAML_RESPONSE',
      });
    }

    let xml: string;
    try {
      xml = Buffer.from(rawSamlResponse, 'base64').toString('utf8');
      if (!xml.includes('<') || !xml.includes('>')) {
        throw new Error('Decoded payload is not valid XML');
      }
    } catch {
      return reply.code(400).send({
        error: 'SAMLResponse must be valid base64-encoded XML',
        code: 'INVALID_SAML_RESPONSE',
      });
    }

    // XXE protection: reject any DTD / entity declarations
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
      return reply.code(400).send({
        error: 'XML DTD/ENTITY declarations are forbidden in SAML responses',
        code: 'UNSAFE_SAML_XML',
      });
    }

    const parsed = parseSamlResponseXml(xml);
    if (
      parsed.statusCode &&
      parsed.statusCode !== 'urn:oasis:names:tc:SAML:2.0:status:Success'
    ) {
      return reply.code(401).send({
        error: `SAML IdP returned non-success status '${parsed.statusCode}'`,
        code: 'SAML_AUTH_FAILED',
      });
    }

    // Determine sourceId from signed RelayState (if present), explicit body/query, or Issuer lookup
    let relaySourceId: string | null = null;
    const rawRelayState =
      typeof body.RelayState === 'string' ? body.RelayState.trim() : '';
    if (rawRelayState) {
      try {
        const stateKey = new TextEncoder().encode(services.sessionSecret);
        const { payload } = await jwtVerify(rawRelayState, stateKey, {
          algorithms: ['HS256'],
          issuer: SAML_STATE_ISSUER,
          audience: SAML_STATE_AUDIENCE,
        });
        if (typeof payload.sourceId === 'string' && payload.sourceId.trim()) {
          relaySourceId = payload.sourceId.trim();
        }
      } catch {
        // RelayState may be an opaque IdP-initiated URL/string; fall back to Issuer matching
      }
    }

    const explicitSourceId =
      relaySourceId ||
      (typeof body.sourceId === 'string' ? body.sourceId.trim() : '') ||
      (typeof (req.query as Record<string, unknown> | undefined)?.sourceId === 'string'
        ? String((req.query as Record<string, unknown>).sourceId).trim()
        : '');

    const [idpConfig, allSources, opsSettings] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
      services.repo.getOpsSettings(),
    ]);

    const samlSources = allSources.filter((s) => s.provider === 'saml_sso');
    let source: IdpSourceConfig | null = null;
    if (explicitSourceId) {
      source = samlSources.find((s) => s.sourceId === explicitSourceId) ?? null;
    }
    if (!source && parsed.issuer) {
      source =
        samlSources.find(
          (s) =>
            s.enabled &&
            s.samlEntityId &&
            s.samlEntityId.trim().toLowerCase() === parsed.issuer!.trim().toLowerCase(),
        ) ?? null;
    }

    if (!source) {
      return reply.code(401).send({
        error: 'No configured SAML 2.0 identity source matched this SAMLResponse',
        code: 'SAML_SOURCE_NOT_FOUND',
      });
    }
    if (!source.enabled) {
      return reply.code(403).send({
        error: `SAML 2.0 identity source '${source.name}' is disabled`,
        code: 'IDP_SOURCE_DISABLED',
      });
    }

    // Verify Issuer against configured samlEntityId
    if (
      source.samlEntityId &&
      (!parsed.issuer ||
        parsed.issuer.trim().toLowerCase() !== source.samlEntityId.trim().toLowerCase())
    ) {
      return reply.code(401).send({
        error: 'SAML assertion Issuer does not match configured IdP Entity ID',
        code: 'INVALID_SAML_ISSUER',
      });
    }

    // Verify X.509 cryptographic signature
    const certPem = (source.samlCertificatePem ?? '').trim();
    if (!certPem) {
      return reply.code(400).send({
        error: 'SAML 2.0 source is missing X.509 signing certificate (samlCertificatePem)',
        code: 'SAML_CERT_NOT_CONFIGURED',
      });
    }
    const sigCheck = verifySamlXmlSignature(xml, certPem);
    if (!sigCheck.valid) {
      return reply.code(401).send({
        error: sigCheck.reason ?? 'Invalid SAML XML signature',
        code: 'INVALID_SAML_SIGNATURE',
      });
    }

    // Verify Audience restriction when present
    const origin = deriveControlPlaneOrigin(
      req,
      opsSettings.controlPlaneHost || services.config.controlPlaneHost,
    );
    const expectedSpEntityId = `${origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`;
    if (parsed.audience) {
      const normalizedAud = parsed.audience.trim().replace(/\/+$/, '');
      const allowedAudiences = new Set([
        expectedSpEntityId.replace(/\/+$/, ''),
        `${origin.replace(/\/+$/, '')}/api/v1/auth/saml/acs`,
        origin.replace(/\/+$/, ''),
      ]);
      if (!allowedAudiences.has(normalizedAud)) {
        return reply.code(401).send({
          error: `SAML assertion Audience '${parsed.audience}' does not match this Service Provider`,
          code: 'INVALID_SAML_AUDIENCE',
        });
      }
    }

    // Verify NotBefore / NotOnOrAfter temporal conditions (±120s clock skew)
    const nowMs = Date.now();
    if (parsed.notBefore) {
      const nbMs = Date.parse(parsed.notBefore);
      if (!Number.isFinite(nbMs) || nowMs + SAML_CLOCK_SKEW_MS < nbMs) {
        return reply.code(401).send({
          error: 'SAML assertion is not yet valid (NotBefore condition failed)',
          code: 'SAML_ASSERTION_NOT_YET_VALID',
        });
      }
    }
    if (parsed.notOnOrAfter) {
      const noaMs = Date.parse(parsed.notOnOrAfter);
      if (!Number.isFinite(noaMs) || nowMs - SAML_CLOCK_SKEW_MS >= noaMs) {
        return reply.code(401).send({
          error: 'SAML assertion has expired (NotOnOrAfter condition failed)',
          code: 'SAML_ASSERTION_EXPIRED',
        });
      }
    }

    const email = parsed.email;
    const subject = (parsed.nameId || email || '').trim();
    if (!email || !email.includes('@') || !subject) {
      return reply.code(400).send({
        error: 'SAML assertion is missing a valid email / NameID claim',
        code: 'MISSING_SAML_EMAIL',
      });
    }

    const displayName = parsed.displayName?.trim() || deriveDisplayName(email);
    const effectiveIdpConfig: IdpConfig = idpSourceToConfig(source, idpConfig);
    const mappings = await services.repo.listIdpGroupMappings();
    const sameProviderSources = allSources.filter((s) => s.provider === 'saml_sso');
    const isSoleOrPrimary = source.isPrimary || sameProviderSources.length <= 1;
    const sourceMappings = mappings.filter((m) => {
      if (m.sourceId) {
        return m.sourceId === source!.sourceId && m.idpProvider === 'saml_sso';
      }
      return m.idpProvider === 'saml_sso' && isSoleOrPrimary;
    });

    const effectiveRoleManagementMode = resolveEffectiveRoleManagementMode({
      configuredMode:
        source.roleManagementMode ??
        effectiveIdpConfig.roleManagementMode ??
        idpConfig.roleManagementMode ??
        'platform_managed',
      sourceMappingsCount: sourceMappings.length,
      unmappedUserPolicy: effectiveIdpConfig.unmappedUserPolicy,
      explicitlyPlatformManaged: isExplicitPlatformManagedMode(services.repo, source.sourceId),
    });

    const matchedMapping =
      effectiveRoleManagementMode === 'platform_managed'
        ? null
        : services.idpAdapter.resolveMappingForGroups(
            'saml_sso',
            parsed.groups,
            sourceMappings,
            source.sourceId,
          );

    const resolution = await resolveCanonicalUserForSource({
      repo: services.repo,
      source,
      idpSubject: subject,
      email,
      emailVerified: true,
      accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
      sources: allSources,
    });

    if (resolution.outcome === 'conflict') {
      return reply.code(403).send({
        error: `SAML account resolution blocked: ${resolution.reason}`,
        code: 'IDENTITY_CONFLICT',
      });
    }

    const nowIso = new Date().toISOString();
    let defaultPolicy = {
      monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? 100,
      dailyUsdLimit:
        opsSettings.defaultUserDailyUsdLimit !== undefined
          ? opsSettings.defaultUserDailyUsdLimit
          : (25 as number | null),
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
    };
    try {
      defaultPolicy = loadStarterBootstrapConfig(services.config).defaultUserPolicy;
    } catch {
      // Fallback to opsSettings defaults
    }

    let user: User | null = resolution.user;
    if (user) {
      if (user.status !== 'active') {
        return reply.code(403).send({
          error: `Access denied: enterprise account is '${user.status}'`,
          code: 'USER_INACTIVE',
        });
      }
      const existingTeam = await services.repo.getTeam(user.teamId);
      if (existingTeam && isCohortExpired(existingTeam.expiresAt)) {
        return reply.code(403).send({
          error: 'Access denied: assigned team cohort has expired',
          code: 'COHORT_EXPIRED',
        });
      }

      if (matchedMapping) {
        const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
        if (targetTeam && !isCohortExpired(targetTeam.expiresAt)) {
          const isLastOrgAdmin =
            user.role === 'org_admin' &&
            (await wouldLeaveZeroActiveOrgAdmins(services, user.userId, 'developer', user.status));
          const existingIdentities = await services.repo.listUserIdentities(user.userId);
          const authoritativeSource =
            (user.authoritativeSourceId
              ? allSources.find((s) => s.sourceId === user!.authoritativeSourceId)
              : undefined) ??
            allSources.find(
              (s) =>
                existingIdentities.some((id) => id.isAuthoritative && id.sourceId === s.sourceId),
            ) ??
            null;
          const membershipRes = resolveMultiSourceMembershipChange({
            existingUser: user,
            incomingSource: source,
            incomingMapping: {
              teamId: targetTeam.teamId,
              buId: targetTeam.buId,
              role: matchedMapping.assignedRole,
            },
            authoritativeSource,
            conflictPolicy: idpConfig.multiIdpConflictPolicy ?? 'source_priority',
            isLastOrgAdmin,
          });
          user =
            (await services.repo.updateUser(user.userId, {
              displayName: membershipRes.incomingIsAuthoritative ? displayName : user.displayName,
              buId: membershipRes.nextBuId,
              teamId: membershipRes.nextTeamId,
              role: membershipRes.nextRole,
              authoritativeSourceId: membershipRes.nextAuthoritativeSourceId,
              identityConflict: membershipRes.flagConflict
                ? true
                : membershipRes.clearConflict
                  ? false
                  : Boolean(user.identityConflict),
              identityConflictDetail: membershipRes.flagConflict
                ? membershipRes.conflictDetail
                : membershipRes.clearConflict
                  ? null
                  : (user.identityConflictDetail ?? null),
              lastIdpSyncAt: nowIso,
            })) ?? user;
        }
      } else {
        user =
          (await services.repo.updateUser(user.userId, {
            lastIdpSyncAt: nowIso,
          })) ?? user;
      }

      await services.repo.upsertUserIdentity({
        userId: user.userId,
        sourceId: source.sourceId,
        idpProvider: 'saml_sso',
        idpSubject: subject,
        externalEmail: email,
        emailVerified: true,
        isAuthoritative:
          !user.authoritativeSourceId || user.authoritativeSourceId === source.sourceId,
        status: 'active',
        lastGroups: parsed.groups,
        lastSeenAt: nowIso,
      });
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else if (matchedMapping) {
      const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
      if (!targetTeam || !targetTeam.active || isCohortExpired(targetTeam.expiresAt)) {
        return reply.code(403).send({
          error: 'Mapped team is unavailable or expired',
          code: 'TEAM_UNAVAILABLE',
        });
      }
      user = await services.repo.createUser({
        email,
        displayName,
        orgId: targetTeam.orgId,
        buId: targetTeam.buId,
        teamId: targetTeam.teamId,
        role: matchedMapping.assignedRole,
        status: 'active',
        statusSource: 'idp',
        idpProvider: 'saml_sso',
        idpSubject: subject,
        authoritativeSourceId: source.sourceId,
        lastIdpSyncAt: nowIso,
      });
      await services.repo.upsertUserIdentity({
        userId: user.userId,
        sourceId: source.sourceId,
        idpProvider: 'saml_sso',
        idpSubject: subject,
        externalEmail: email,
        emailVerified: true,
        isAuthoritative: true,
        status: 'active',
        lastGroups: parsed.groups,
        lastSeenAt: nowIso,
      });
      const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
        dailyUsdLimit: defaultPolicy.dailyUsdLimit,
        alertPct1: defaultPolicy.alertPct1,
        alertPct2: defaultPolicy.alertPct2,
        downgradePct: defaultPolicy.downgradePct,
        hardStopPct: defaultPolicy.hardStopPct,
        downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
        updatedBy: `saml-sso:${matchedMapping.idpGroupId}`,
      });
      await services.budgetEngine.syncPolicyToRedis(policy);
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else if (effectiveIdpConfig.unmappedUserPolicy === 'jit_default_team') {
      const teams = await services.repo.listTeams();
      const preferredDefaultTeamId = effectiveIdpConfig.defaultTeamId ?? idpConfig.defaultTeamId;
      const targetTeam =
        (preferredDefaultTeamId
          ? teams.find((t) => t.teamId === preferredDefaultTeamId && t.active)
          : null) ??
        teams.find((t) => t.active) ??
        null;
      if (!targetTeam || isCohortExpired(targetTeam.expiresAt)) {
        return reply.code(403).send({
          error: 'No active default team available for SAML JIT provisioning',
          code: 'TEAM_UNAVAILABLE',
        });
      }
      user = await services.repo.createUser({
        email,
        displayName,
        orgId: targetTeam.orgId,
        buId: targetTeam.buId,
        teamId: targetTeam.teamId,
        role: 'developer',
        status: 'active',
        statusSource: 'idp',
        idpProvider: 'saml_sso',
        idpSubject: subject,
        authoritativeSourceId: source.sourceId,
        lastIdpSyncAt: nowIso,
      });
      await services.repo.upsertUserIdentity({
        userId: user.userId,
        sourceId: source.sourceId,
        idpProvider: 'saml_sso',
        idpSubject: subject,
        externalEmail: email,
        emailVerified: true,
        isAuthoritative: true,
        status: 'active',
        lastGroups: parsed.groups,
        lastSeenAt: nowIso,
      });
      const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
        dailyUsdLimit: defaultPolicy.dailyUsdLimit,
        alertPct1: defaultPolicy.alertPct1,
        alertPct2: defaultPolicy.alertPct2,
        downgradePct: defaultPolicy.downgradePct,
        hardStopPct: defaultPolicy.hardStopPct,
        downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
        updatedBy: 'saml-sso-jit-default-team',
      });
      await services.budgetEngine.syncPolicyToRedis(policy);
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else {
      return reply.code(403).send({
        error: 'SAML user is not mapped to any authorized enterprise group',
        code: 'UNMAPPED_IDP_GROUP',
      });
    }

    if (user.role === 'org_admin') {
      await services.repo.recordVerifiedAdminSsoLogin(user.email, nowIso);
    }

    await recordAdminAudit(services, req, {
      action: 'auth.saml_login',
      targetType: 'user',
      targetId: user.userId,
      actorEmail: user.email,
      actorRole: user.role,
      authSource: 'saml_sso',
      buId: user.buId,
      summary: `User '${user.email}' authenticated via SAML 2.0 source '${source.name}'`,
      after: { sourceId: source.sourceId, email: user.email, role: user.role },
    });

    const sessionToken = await createSessionToken(user, services.sessionSecret);
    const sessionCookie = buildSessionCookieHeader(sessionToken, { secure });
    reply.header('Set-Cookie', [clearStateCookie, sessionCookie]);
    reply.header('Cache-Control', 'no-store');

    const accept = String(req.headers.accept ?? '').toLowerCase();
    if (accept.includes('application/json') && !accept.includes('text/html')) {
      return reply.code(200).send({
        authenticated: true,
        user,
        sourceId: source.sourceId,
      });
    }
    return reply.code(302).redirect('/');
  });
}
