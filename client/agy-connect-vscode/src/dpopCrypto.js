'use strict';

const crypto = require('node:crypto');

const BROKER_TOKEN_PREFIX = 'agy_bt_';
const DPOP_CLOCK_SKEW_SECONDS = 120;
const P256_COORD_BYTES = 32;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Constant-time UTF-8 string comparison.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Left-pads a decoded P-256 coordinate to exactly 32 bytes if needed and returns
 * unpadded base64url.
 * @param {string} coordB64Url
 * @param {string} fieldName
 * @returns {string}
 */
function normalizeP256Coordinate(coordB64Url, fieldName) {
  if (typeof coordB64Url !== 'string' || !BASE64URL_RE.test(coordB64Url)) {
    throw new Error(`Invalid P-256 JWK ${fieldName} coordinate: expected unpadded base64url`);
  }
  const raw = Buffer.from(coordB64Url, 'base64url');
  if (raw.length === P256_COORD_BYTES) {
    return coordB64Url;
  }
  if (raw.length > 0 && raw.length < P256_COORD_BYTES) {
    const padded = Buffer.alloc(P256_COORD_BYTES);
    raw.copy(padded, P256_COORD_BYTES - raw.length);
    return padded.toString('base64url');
  }
  throw new Error(
    `Invalid P-256 JWK ${fieldName} coordinate length: expected 32 bytes, got ${raw.length}`,
  );
}

/**
 * Strictly validates an EC P-256 public JWK (rejecting any private key parameter `d`)
 * and confirms the point lies on curve P-256.
 * @param {unknown} raw
 * @returns {{ kty: 'EC', crv: 'P-256', x: string, y: string }}
 */
function validateP256PublicJwk(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Public JWK must be a JSON object');
  }
  if ('d' in raw && raw.d !== undefined) {
    throw new Error('Private key parameter "d" is forbidden in public JWK');
  }
  if (raw.kty !== 'EC' || raw.crv !== 'P-256') {
    throw new Error('Public JWK must have kty="EC" and crv="P-256"');
  }
  if (
    typeof raw.x !== 'string' ||
    typeof raw.y !== 'string' ||
    !BASE64URL_RE.test(raw.x) ||
    !BASE64URL_RE.test(raw.y)
  ) {
    throw new Error('Public JWK x and y coordinates must be unpadded base64url strings');
  }
  const xBuf = Buffer.from(raw.x, 'base64url');
  const yBuf = Buffer.from(raw.y, 'base64url');
  if (xBuf.length !== P256_COORD_BYTES || yBuf.length !== P256_COORD_BYTES) {
    throw new Error('P-256 JWK x and y coordinates must each decode to exactly 32 bytes');
  }

  const normalized = {
    kty: 'EC',
    crv: 'P-256',
    x: raw.x,
    y: raw.y,
  };

  try {
    crypto.createPublicKey({ key: normalized, format: 'jwk' });
  } catch (err) {
    throw new Error(
      `JWK coordinates are not a valid point on curve P-256: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return normalized;
}

/**
 * Computes the exact RFC 7638 SHA-256 base64url JWK Thumbprint for a P-256 public key:
 * `base64url(SHA-256('{"crv":"P-256","kty":"EC","x":"...","y":"..."}'))`.
 * @param {{ kty: string, crv: string, x: string, y: string }} publicJwk
 * @returns {string}
 */
function computeJwkThumbprint(publicJwk) {
  const valid = validateP256PublicJwk(publicJwk);
  const canonicalJson = JSON.stringify({
    crv: valid.crv,
    kty: valid.kty,
    x: valid.x,
    y: valid.y,
  });
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('base64url');
}

/**
 * Generates a fresh EC P-256 device keypair for ES256 + RFC 9449 DPoP proofs.
 * @returns {{ privateJwk: { kty: 'EC', crv: 'P-256', x: string, y: string, d: string }, publicJwk: { kty: 'EC', crv: 'P-256', x: string, y: string }, jwkThumbprint: string }}
 */
function generateDeviceKeypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const exportedPriv = privateKey.export({ format: 'jwk' });
  const exportedPub = publicKey.export({ format: 'jwk' });

  const x = normalizeP256Coordinate(exportedPub.x, 'x');
  const y = normalizeP256Coordinate(exportedPub.y, 'y');
  const d = normalizeP256Coordinate(exportedPriv.d, 'd');

  const publicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x,
    y,
  };
  const privateJwk = {
    kty: 'EC',
    crv: 'P-256',
    x,
    y,
    d,
  };
  const jwkThumbprint = computeJwkThumbprint(publicJwk);

  return {
    privateJwk,
    publicJwk,
    jwkThumbprint,
  };
}

/**
 * Computes the RFC 9449 `ath` (access token hash) over the full `agy_bt_...` token string.
 * @param {string} accessToken
 * @returns {string}
 */
function computeAccessTokenHash(accessToken) {
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new Error('accessToken must be a non-empty string');
  }
  return crypto.createHash('sha256').update(accessToken, 'utf8').digest('base64url');
}

/**
 * Normalizes an HTTP(S) URL for RFC 9449 `htu` (scheme + host + path, stripping query,
 * fragment, and userinfo).
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeHtu(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('DPoP htu URL must be a non-empty string');
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`DPoP htu URL must use http or https (got ${parsed.protocol})`);
  }
  if (!parsed.host) {
    throw new Error('DPoP htu URL must include a host');
  }
  const pathname = parsed.pathname || '/';
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

/**
 * Generates a cryptographically strong random local secret for `X-AGY-Local-Secret`.
 * @param {number} [bytes=32]
 * @returns {string}
 */
function generateLocalSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Constructs and signs a compact RFC 9449 ES256 DPoP proof JWT using IEEE P1363 64-byte R||S
 * signature encoding, 100% wire-compatible with Gateway `custom_auth.py` and Control Plane
 * `brokerCrypto.ts`.
 *
 * @param {{
 *   privateJwk: { kty: 'EC', crv: 'P-256', x: string, y: string, d: string },
 *   publicJwk?: { kty: 'EC', crv: 'P-256', x: string, y: string },
 *   method: string,
 *   url: string,
 *   accessToken?: string,
 *   nowSec?: number,
 *   jti?: string
 * }} params
 * @returns {string}
 */
function createDpopProof({ privateJwk, publicJwk, method, url, accessToken, nowSec, jti }) {
  if (!privateJwk || typeof privateJwk !== 'object' || typeof privateJwk.d !== 'string') {
    throw new Error('createDpopProof requires a valid EC P-256 privateJwk');
  }
  if (typeof method !== 'string' || !method.trim()) {
    throw new Error('createDpopProof requires a non-empty HTTP method');
  }

  const rawPub = publicJwk || {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  };
  const cleanPubJwk = validateP256PublicJwk(rawPub);

  const header = {
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: {
      kty: cleanPubJwk.kty,
      crv: cleanPubJwk.crv,
      x: cleanPubJwk.x,
      y: cleanPubJwk.y,
    },
  };

  const iat =
    nowSec !== undefined && nowSec !== null
      ? Math.floor(nowSec)
      : Math.floor(Date.now() / 1000);

  const payload = {
    jti: jti || crypto.randomUUID(),
    htm: method.trim().toUpperCase(),
    htu: normalizeHtu(url),
    iat,
    ...(accessToken ? { ath: computeAccessTokenHash(accessToken) } : {}),
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const privateKeyObj = crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: privateJwk.x,
      y: privateJwk.y,
      d: privateJwk.d,
    },
    format: 'jwk',
  });

  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'ascii'), {
    key: privateKeyObj,
    dsaEncoding: 'ieee-p1363',
  });
  if (signature.length !== 64) {
    throw new Error(`Expected 64-byte IEEE P1363 ES256 signature, got ${signature.length} bytes`);
  }

  return `${signingInput}.${signature.toString('base64url')}`;
}

/**
 * Verifies an RFC 9449 ES256 DPoP proof JWT (for self-tests and local stub verification).
 *
 * @param {string} compactJwt
 * @param {{
 *   expectedMethod?: string,
 *   expectedUrl?: string,
 *   expectedThumbprint?: string,
 *   expectedAccessToken?: string,
 *   nowSec?: number,
 *   maxClockSkewSec?: number
 * }} [expected={}]
 * @returns {{ header: object, payload: object, jwk: object, jwkThumbprint: string }}
 */
function verifyDpopProofForTest(compactJwt, expected = {}) {
  if (typeof compactJwt !== 'string' || !compactJwt.trim()) {
    throw new Error('Missing or empty DPoP proof JWT');
  }
  const parts = compactJwt.trim().split('.');
  if (parts.length !== 3 || parts.some((p) => !p || !BASE64URL_RE.test(p))) {
    throw new Error('Malformed DPoP JWT: expected 3 base64url segments');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  const sigBuf = Buffer.from(sigB64, 'base64url');

  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new Error('Invalid DPoP protected header');
  }
  if (typeof header.typ !== 'string' || header.typ.toLowerCase() !== 'dpop+jwt') {
    throw new Error(`Invalid DPoP typ: ${String(header.typ)}`);
  }
  if (header.alg !== 'ES256') {
    throw new Error(`Invalid DPoP alg: ${String(header.alg)}`);
  }

  const cleanJwk = validateP256PublicJwk(header.jwk);
  const jwkThumbprint = computeJwkThumbprint(cleanJwk);

  if (
    expected.expectedThumbprint &&
    !timingSafeEqualStrings(jwkThumbprint, expected.expectedThumbprint)
  ) {
    throw new Error('DPoP JWK thumbprint mismatch');
  }

  if (sigBuf.length !== 64) {
    throw new Error(`Invalid ES256 signature length: expected 64 bytes, got ${sigBuf.length}`);
  }

  const pubKeyObj = crypto.createPublicKey({ key: cleanJwk, format: 'jwk' });
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigOk = crypto.verify(
    'sha256',
    Buffer.from(signingInput, 'ascii'),
    { key: pubKeyObj, dsaEncoding: 'ieee-p1363' },
    sigBuf,
  );
  if (!sigOk) {
    throw new Error('Invalid ES256 DPoP proof signature');
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid DPoP payload');
  }
  if (typeof payload.jti !== 'string' || !payload.jti.trim() || payload.jti.length > 256) {
    throw new Error('Invalid DPoP jti claim');
  }
  if (typeof payload.htm !== 'string' || !payload.htm.trim()) {
    throw new Error('Missing DPoP htm claim');
  }
  if (
    expected.expectedMethod &&
    payload.htm.trim().toUpperCase() !== expected.expectedMethod.trim().toUpperCase()
  ) {
    throw new Error(
      `DPoP htm "${payload.htm}" does not match expected "${expected.expectedMethod}"`,
    );
  }

  if (
    typeof payload.htu !== 'string' ||
    !payload.htu.trim() ||
    payload.htu.includes('?') ||
    payload.htu.includes('#')
  ) {
    throw new Error('DPoP htu must be an HTTP(S) URL without query or fragment');
  }
  const normalizedProofHtu = normalizeHtu(payload.htu);
  if (expected.expectedUrl) {
    const trimmedExpected = expected.expectedUrl.trim();
    if (/^https?:\/\//i.test(trimmedExpected)) {
      const normalizedExpected = normalizeHtu(trimmedExpected);
      if (normalizedProofHtu !== normalizedExpected) {
        throw new Error(
          `DPoP htu "${normalizedProofHtu}" does not match expected "${normalizedExpected}"`,
        );
      }
    } else {
      const proofPath = new URL(normalizedProofHtu).pathname.replace(/\/+$/, '') || '/';
      const expectedPath =
        trimmedExpected.split('#', 1)[0].split('?', 1)[0].replace(/\/+$/, '') || '/';
      if (proofPath !== expectedPath) {
        throw new Error(`DPoP htu path "${proofPath}" does not match expected "${expectedPath}"`);
      }
    }
  }

  const nowSec =
    expected.nowSec !== undefined ? Math.floor(expected.nowSec) : Math.floor(Date.now() / 1000);
  const maxSkew = expected.maxClockSkewSec ?? DPOP_CLOCK_SKEW_SECONDS;
  if (
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    Math.abs(nowSec - payload.iat) > maxSkew
  ) {
    throw new Error(`DPoP iat ${payload.iat} is outside allowed ±${maxSkew}s window`);
  }

  if (expected.expectedAccessToken) {
    const expectedAth = computeAccessTokenHash(expected.expectedAccessToken);
    if (typeof payload.ath !== 'string' || !timingSafeEqualStrings(payload.ath, expectedAth)) {
      throw new Error('DPoP ath claim is missing or does not match access token');
    }
  }

  return {
    header,
    payload,
    jwk: cleanJwk,
    jwkThumbprint,
  };
}

/**
 * Extracts the `exp` Unix timestamp (in milliseconds) from an `agy_bt_<jwt>` broker token.
 * Returns `null` if the token is not a well-formed JWT with a positive numeric `exp`.
 * @param {string} token
 * @returns {number | null}
 */
function parseBrokerTokenExpiryMs(token) {
  if (typeof token !== 'string' || !token.startsWith(BROKER_TOKEN_PREFIX)) {
    return null;
  }
  const compact = token.slice(BROKER_TOKEN_PREFIX.length);
  const parts = compact.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (claims && typeof claims.exp === 'number' && Number.isFinite(claims.exp) && claims.exp > 0) {
      return claims.exp * 1000;
    }
  } catch {
    return null;
  }
  return null;
}

module.exports = {
  BROKER_TOKEN_PREFIX,
  DPOP_CLOCK_SKEW_SECONDS,
  timingSafeEqualStrings,
  validateP256PublicJwk,
  computeJwkThumbprint,
  generateDeviceKeypair,
  computeAccessTokenHash,
  normalizeHtu,
  generateLocalSecret,
  createDpopProof,
  verifyDpopProofForTest,
  parseBrokerTokenExpiryMs,
};
