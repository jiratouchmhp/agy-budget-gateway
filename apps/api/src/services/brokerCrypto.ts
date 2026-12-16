import crypto from 'node:crypto';
import { SignJWT, decodeProtectedHeader, importJWK, jwtVerify, type JWTPayload } from 'jose';
import type { EcP256PublicJwk, User } from '@agy/shared';
import type { AppConfig } from '../config.js';

export const BROKER_TOKEN_PREFIX = 'agy_bt_';
export const BROKER_TOKEN_ISSUER = 'agy-control-plane';
export const BROKER_TOKEN_AUDIENCE = 'agy-gateway';
export const DEFAULT_BROKER_ACCESS_TOKEN_TTL_SECONDS = 900;
export const MAX_BROKER_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const MIN_BROKER_ACCESS_TOKEN_TTL_SECONDS = 60;
export const DEFAULT_DPOP_CLOCK_SKEW_SECONDS = 120;

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export class BrokerCryptoError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode = 401) {
    super(message);
    this.name = 'BrokerCryptoError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface BrokerPublicJwk extends EcP256PublicJwk {
  kid: string;
  use: 'sig';
  alg: 'ES256';
}

export interface BrokerJwks {
  keys: BrokerPublicJwk[];
}

export interface BrokerAccessTokenClaims {
  iss: typeof BROKER_TOKEN_ISSUER;
  aud: typeof BROKER_TOKEN_AUDIENCE;
  sub: string;
  email: string;
  org_id: string;
  bu_id: string;
  team_id: string;
  did: string;
  jti: string;
  cnf: { jkt: string };
  iat: number;
  exp: number;
  cohort_exp?: number;
}

export interface SignBrokerAccessTokenInput {
  user: Pick<User, 'userId' | 'email' | 'orgId' | 'buId' | 'teamId'>;
  deviceId: string;
  jwkThumbprint: string;
  ttlSeconds?: number;
  cohortExpiresAt?: string | number | null;
  nowSec?: number;
}

export interface VerifyDpopProofInput {
  dpopHeader: string;
  expectedMethod: string;
  expectedUrl: string;
  expectedJwkThumbprint?: string;
  expectedAccessToken?: string;
  replayChecker?: (jti: string) => Promise<boolean> | boolean;
  nowSec?: number;
  maxClockSkewSec?: number;
}

export interface VerifiedDpopProof {
  jti: string;
  htm: string;
  htu: string;
  iat: number;
  ath?: string;
  jwk: EcP256PublicJwk;
  jwkThumbprint: string;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Validates that an input object is a public EC P-256 JWK with 32-byte base64url coordinates
 * and strictly no private key parameter (`d`).
 */
export function validateP256PublicJwk(raw: unknown): EcP256PublicJwk {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BrokerCryptoError('Device JWK must be a JSON object', 'INVALID_JWK', 400);
  }
  const obj = raw as Record<string, unknown>;
  if ('d' in obj && obj.d !== undefined) {
    throw new BrokerCryptoError(
      'Private key material (d) is forbidden in public JWK',
      'PRIVATE_JWK_REJECTED',
      400,
    );
  }
  if (obj.kty !== 'EC' || obj.crv !== 'P-256') {
    throw new BrokerCryptoError(
      'Device JWK must use kty="EC" and crv="P-256"',
      'UNSUPPORTED_JWK_ALG',
      400,
    );
  }
  if (
    typeof obj.x !== 'string' ||
    typeof obj.y !== 'string' ||
    !BASE64URL_REGEX.test(obj.x) ||
    !BASE64URL_REGEX.test(obj.y)
  ) {
    throw new BrokerCryptoError(
      'Device JWK x and y coordinates must be unpadded base64url strings',
      'INVALID_JWK_COORDINATES',
      400,
    );
  }
  const xBytes = Buffer.from(obj.x, 'base64url');
  const yBytes = Buffer.from(obj.y, 'base64url');
  if (xBytes.length !== 32 || yBytes.length !== 32) {
    throw new BrokerCryptoError(
      'P-256 JWK x and y coordinates must each decode to exactly 32 bytes',
      'INVALID_JWK_COORDINATES',
      400,
    );
  }

  const normalized: EcP256PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: obj.x,
    y: obj.y,
  };

  try {
    crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: obj.x, y: obj.y },
      format: 'jwk',
    });
  } catch {
    throw new BrokerCryptoError(
      'Device JWK is not a valid point on curve P-256',
      'INVALID_JWK_POINT',
      400,
    );
  }

  return normalized;
}

/**
 * Computes the exact RFC 7638 SHA-256 JWK Thumbprint for a P-256 public key:
 * `base64url(SHA-256('{"crv":"P-256","kty":"EC","x":"<x>","y":"<y>"}'))`.
 */
export function computeJwkThumbprint(jwk: EcP256PublicJwk): string {
  const valid = validateP256PublicJwk(jwk);
  const canonicalJson = JSON.stringify({
    crv: valid.crv,
    kty: valid.kty,
    x: valid.x,
    y: valid.y,
  });
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('base64url');
}

/**
 * Computes the RFC 9449 `ath` (access token hash) over the full `agy_bt_...` bearer token string.
 */
export function computeAccessTokenHash(accessToken: string): string {
  return crypto.createHash('sha256').update(accessToken, 'utf8').digest('base64url');
}

/**
 * Computes a lowercase hex SHA-256 digest for opaque refresh tokens and bootstrap codes.
 */
export function hashOpaqueToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * Constant-time verification of a raw opaque token against its stored hex SHA-256 digest.
 */
export function verifyOpaqueTokenHash(raw: string, expectedHashHex: string): boolean {
  if (!raw || !expectedHashHex) return false;
  return timingSafeEqualStrings(hashOpaqueToken(raw), expectedHashHex.trim().toLowerCase());
}

/**
 * Constant-time RFC 7636 PKCE S256 verification (`base64url(SHA-256(verifier)) === challenge`).
 */
export function verifyPkceS256(codeVerifier: string, expectedCodeChallenge: string): boolean {
  if (!codeVerifier || !expectedCodeChallenge) return false;
  const computed = crypto.createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  return timingSafeEqualStrings(computed, expectedCodeChallenge.trim());
}

/**
 * Generates a cryptographically strong base64url opaque token.
 */
export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Generates an unambiguous 8-character human-typable device user code (`XXXX-XXXX`).
 */
export function generateUserCode(): string {
  let chars = '';
  for (let i = 0; i < 8; i += 1) {
    chars += USER_CODE_ALPHABET[crypto.randomInt(0, USER_CODE_ALPHABET.length)];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

function normalizePath(pathname: string): string {
  if (!pathname) return '/';
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function canonicalizeBrokerPath(pathname: string): string {
  const normalized = normalizePath(pathname);
  if (normalized.startsWith('/agy-broker/')) {
    return `/api/v1/broker/${normalized.slice('/agy-broker/'.length)}`;
  }
  return normalized;
}

function extractExpectedPathname(expectedUrl: string): string {
  const trimmed = expectedUrl.trim();
  if (!trimmed) {
    throw new BrokerCryptoError('Expected DPoP URL must not be empty', 'INVALID_EXPECTED_URL', 500);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    return normalizePath(parsed.pathname);
  }
  const withoutFragment = trimmed.split('#', 1)[0] ?? trimmed;
  const withoutQuery = withoutFragment.split('?', 1)[0] ?? withoutFragment;
  return normalizePath(withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`);
}

/**
 * Cryptographic foundation for the Zero-Key-Exposure ES256 + RFC 9449 DPoP Token Broker
 * and HMAC-SHA256 citizen national ID deduplication.
 */
export class BrokerCryptoService {
  private readonly privateKey: crypto.KeyObject;
  private readonly publicKey: crypto.KeyObject;
  private readonly publicJwk: BrokerPublicJwk;
  private readonly kid: string;

  constructor(
    private readonly config: Pick<
      AppConfig,
      'brokerSigningPrivateKeyPem' | 'citizenIdPepper' | 'nodeEnv'
    >,
  ) {
    const configuredPem = config.brokerSigningPrivateKeyPem.trim();
    if (configuredPem) {
      let parsedPrivateKey: crypto.KeyObject;
      try {
        parsedPrivateKey = crypto.createPrivateKey(configuredPem);
      } catch (err) {
        throw new BrokerCryptoError(
          `Invalid BROKER_SIGNING_PRIVATE_KEY_PEM: ${err instanceof Error ? err.message : String(err)}`,
          'INVALID_BROKER_KEY',
          500,
        );
      }
      if (
        parsedPrivateKey.asymmetricKeyType !== 'ec' ||
        parsedPrivateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      ) {
        throw new BrokerCryptoError(
          'BROKER_SIGNING_PRIVATE_KEY_PEM must be an EC P-256 (prime256v1) private key for ES256 signing',
          'INVALID_BROKER_KEY_CURVE',
          500,
        );
      }
      this.privateKey = parsedPrivateKey;
      this.publicKey = crypto.createPublicKey(parsedPrivateKey);
    } else {
      const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      this.privateKey = pair.privateKey;
      this.publicKey = pair.publicKey;
    }

    const exported = this.publicKey.export({ format: 'jwk' });
    const baseJwk = validateP256PublicJwk({
      kty: exported.kty,
      crv: exported.crv,
      x: exported.x,
      y: exported.y,
    });
    const thumbprint = computeJwkThumbprint(baseJwk);
    this.kid = `agy-bk-${thumbprint.slice(0, 16)}`;
    this.publicJwk = {
      ...baseJwk,
      kid: this.kid,
      use: 'sig',
      alg: 'ES256',
    };
  }

  public getKeyId(): string {
    return this.kid;
  }

  public getPublicJwks(): BrokerJwks {
    return {
      keys: [{ ...this.publicJwk }],
    };
  }

  public computeJwkThumbprint(jwk: EcP256PublicJwk): string {
    return computeJwkThumbprint(jwk);
  }

  /**
   * Signs a short-lived ES256 device-bound broker access token matching the shared wire contract:
   * `"agy_bt_" + compactEs256Jwt`.
   */
  public async signBrokerAccessToken(input: SignBrokerAccessTokenInput): Promise<string> {
    const iat =
      input.nowSec !== undefined ? Math.floor(input.nowSec) : Math.floor(Date.now() / 1000);
    const requestedTtl = input.ttlSeconds ?? DEFAULT_BROKER_ACCESS_TOKEN_TTL_SECONDS;
    const ttl = Math.min(
      MAX_BROKER_ACCESS_TOKEN_TTL_SECONDS,
      Math.max(MIN_BROKER_ACCESS_TOKEN_TTL_SECONDS, Math.floor(requestedTtl)),
    );
    const exp = iat + ttl;
    const jti = crypto.randomUUID();

    const claims: JWTPayload = {
      email: input.user.email.trim().toLowerCase(),
      org_id: input.user.orgId,
      bu_id: input.user.buId,
      team_id: input.user.teamId,
      did: input.deviceId,
      cnf: { jkt: input.jwkThumbprint },
    };

    if (
      input.cohortExpiresAt !== undefined &&
      input.cohortExpiresAt !== null &&
      input.cohortExpiresAt !== ''
    ) {
      const cohortExpSec =
        typeof input.cohortExpiresAt === 'number'
          ? Math.floor(input.cohortExpiresAt)
          : Math.floor(Date.parse(input.cohortExpiresAt) / 1000);
      if (Number.isFinite(cohortExpSec) && cohortExpSec > 0) {
        claims.cohort_exp = cohortExpSec;
      }
    }

    const compactJwt = await new SignJWT(claims)
      .setProtectedHeader({
        alg: 'ES256',
        typ: 'at+jwt',
        kid: this.kid,
      })
      .setIssuer(BROKER_TOKEN_ISSUER)
      .setAudience(BROKER_TOKEN_AUDIENCE)
      .setSubject(input.user.userId)
      .setJti(jti)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.privateKey);

    return `${BROKER_TOKEN_PREFIX}${compactJwt}`;
  }

  /**
   * Verifies a broker access token (`agy_bt_...`) signed by this broker instance's ES256 key.
   */
  public async verifyBrokerAccessToken(
    token: string,
    nowSec?: number,
  ): Promise<BrokerAccessTokenClaims> {
    if (!token || !token.startsWith(BROKER_TOKEN_PREFIX)) {
      throw new BrokerCryptoError(
        'Broker access token must start with agy_bt_',
        'INVALID_BROKER_TOKEN',
        401,
      );
    }
    const compactJwt = token.slice(BROKER_TOKEN_PREFIX.length);
    try {
      const { payload } = await jwtVerify(compactJwt, this.publicKey, {
        algorithms: ['ES256'],
        issuer: BROKER_TOKEN_ISSUER,
        audience: BROKER_TOKEN_AUDIENCE,
        typ: 'at+jwt',
        ...(nowSec !== undefined ? { currentDate: new Date(nowSec * 1000) } : {}),
      });
      const cnf = payload.cnf as { jkt?: unknown } | undefined;
      if (
        typeof payload.sub !== 'string' ||
        typeof payload.email !== 'string' ||
        typeof payload.org_id !== 'string' ||
        typeof payload.bu_id !== 'string' ||
        typeof payload.team_id !== 'string' ||
        typeof payload.did !== 'string' ||
        typeof payload.jti !== 'string' ||
        !cnf ||
        typeof cnf.jkt !== 'string' ||
        typeof payload.iat !== 'number' ||
        typeof payload.exp !== 'number'
      ) {
        throw new BrokerCryptoError(
          'Broker access token is missing required claims',
          'INVALID_BROKER_TOKEN_CLAIMS',
          401,
        );
      }
      return {
        iss: BROKER_TOKEN_ISSUER,
        aud: BROKER_TOKEN_AUDIENCE,
        sub: payload.sub,
        email: payload.email,
        org_id: payload.org_id,
        bu_id: payload.bu_id,
        team_id: payload.team_id,
        did: payload.did,
        jti: payload.jti,
        cnf: { jkt: cnf.jkt },
        iat: payload.iat,
        exp: payload.exp,
        ...(typeof payload.cohort_exp === 'number' ? { cohort_exp: payload.cohort_exp } : {}),
      };
    } catch (err) {
      if (err instanceof BrokerCryptoError) throw err;
      throw new BrokerCryptoError(
        `Broker access token verification failed: ${err instanceof Error ? err.message : String(err)}`,
        'INVALID_BROKER_TOKEN',
        401,
      );
    }
  }

  /**
   * Verifies an RFC 9449 ES256 DPoP proof header (`DPoP: <compact-es256-jwt>`):
   * validates `typ === 'dpop+jwt'`, `alg === 'ES256'`, embedded P-256 public JWK & thumbprint,
   * ES256 signature, `htm`, `htu` path match (with zero query/fragment), `iat` within ±120s,
   * optional `ath` access token hash binding, and optional `jti` replay check.
   */
  public async verifyDpopProof(input: VerifyDpopProofInput): Promise<VerifiedDpopProof> {
    const rawHeader = (input.dpopHeader ?? '').trim();
    if (!rawHeader || rawHeader.split('.').length !== 3) {
      throw new BrokerCryptoError(
        'Missing or malformed DPoP proof header',
        'INVALID_DPOP_HEADER',
        401,
      );
    }

    let protectedHeader: ReturnType<typeof decodeProtectedHeader>;
    try {
      protectedHeader = decodeProtectedHeader(rawHeader);
    } catch {
      throw new BrokerCryptoError(
        'Unable to decode DPoP protected header',
        'INVALID_DPOP_HEADER',
        401,
      );
    }

    if (
      typeof protectedHeader.typ !== 'string' ||
      protectedHeader.typ.toLowerCase() !== 'dpop+jwt'
    ) {
      throw new BrokerCryptoError(
        'DPoP header typ must be "dpop+jwt"',
        'INVALID_DPOP_TYP',
        401,
      );
    }
    if (protectedHeader.alg !== 'ES256') {
      throw new BrokerCryptoError(
        'DPoP header alg must be "ES256"',
        'INVALID_DPOP_ALG',
        401,
      );
    }

    const jwk = validateP256PublicJwk(protectedHeader.jwk);
    const jwkThumbprint = computeJwkThumbprint(jwk);
    if (
      input.expectedJwkThumbprint &&
      !timingSafeEqualStrings(jwkThumbprint, input.expectedJwkThumbprint.trim())
    ) {
      throw new BrokerCryptoError(
        'DPoP proof JWK thumbprint does not match bound device key',
        'DPOP_THUMBPRINT_MISMATCH',
        401,
      );
    }

    const embeddedPublicKey = await importJWK(
      { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
      'ES256',
    );
    const nowSec =
      input.nowSec !== undefined ? Math.floor(input.nowSec) : Math.floor(Date.now() / 1000);

    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(rawHeader, embeddedPublicKey, {
        algorithms: ['ES256'],
        ...(input.nowSec !== undefined ? { currentDate: new Date(nowSec * 1000) } : {}),
      });
      payload = verified.payload;
    } catch (err) {
      throw new BrokerCryptoError(
        `DPoP signature verification failed: ${err instanceof Error ? err.message : String(err)}`,
        'INVALID_DPOP_SIGNATURE',
        401,
      );
    }

    const jti = typeof payload.jti === 'string' ? payload.jti.trim() : '';
    if (!jti || jti.length > 256) {
      throw new BrokerCryptoError('DPoP proof missing valid jti claim', 'INVALID_DPOP_JTI', 401);
    }

    const expectedMethod = input.expectedMethod.trim().toUpperCase();
    const htm = typeof payload.htm === 'string' ? payload.htm.trim().toUpperCase() : '';
    if (!htm || htm !== expectedMethod) {
      throw new BrokerCryptoError(
        `DPoP htm "${htm}" does not match expected HTTP method "${expectedMethod}"`,
        'DPOP_HTM_MISMATCH',
        401,
      );
    }

    const htu = typeof payload.htu === 'string' ? payload.htu.trim() : '';
    if (!htu || htu.includes('?') || htu.includes('#')) {
      throw new BrokerCryptoError(
        'DPoP htu must be an HTTP(S) URI without query or fragment',
        'INVALID_DPOP_HTU',
        401,
      );
    }
    let parsedHtu: URL;
    try {
      parsedHtu = new URL(htu);
    } catch {
      throw new BrokerCryptoError('DPoP htu is not a valid URL', 'INVALID_DPOP_HTU', 401);
    }
    if (parsedHtu.protocol !== 'http:' && parsedHtu.protocol !== 'https:') {
      throw new BrokerCryptoError('DPoP htu must use http or https', 'INVALID_DPOP_HTU', 401);
    }

    const htuPath = normalizePath(parsedHtu.pathname);
    const expectedPath = extractExpectedPathname(input.expectedUrl);
    const directPathMatch = htuPath === expectedPath;
    const relayPathMatch =
      canonicalizeBrokerPath(htuPath) === canonicalizeBrokerPath(expectedPath);
    if (!directPathMatch && !relayPathMatch) {
      throw new BrokerCryptoError(
        `DPoP htu path "${htuPath}" does not match expected path "${expectedPath}"`,
        'DPOP_HTU_MISMATCH',
        401,
      );
    }

    const iat = payload.iat;
    const maxSkew = input.maxClockSkewSec ?? DEFAULT_DPOP_CLOCK_SKEW_SECONDS;
    if (typeof iat !== 'number' || !Number.isFinite(iat) || Math.abs(nowSec - iat) > maxSkew) {
      throw new BrokerCryptoError(
        `DPoP iat is outside the allowed ±${maxSkew}s window`,
        'DPOP_IAT_OUT_OF_RANGE',
        401,
      );
    }

    const ath = typeof payload.ath === 'string' ? payload.ath.trim() : undefined;
    if (input.expectedAccessToken) {
      const expectedAth = computeAccessTokenHash(input.expectedAccessToken);
      if (!ath || !timingSafeEqualStrings(ath, expectedAth)) {
        throw new BrokerCryptoError(
          'DPoP ath claim is missing or does not match the bearer access token',
          'DPOP_ATH_MISMATCH',
          401,
        );
      }
    }

    if (input.replayChecker) {
      const fresh = await input.replayChecker(jti);
      if (!fresh) {
        throw new BrokerCryptoError('DPoP proof jti replay detected', 'DPOP_REPLAY', 401);
      }
    }

    return {
      jti,
      htm,
      htu,
      iat,
      ...(ath ? { ath } : {}),
      jwk,
      jwkThumbprint,
    };
  }

  /**
   * Computes a deterministic HMAC-SHA256 hex digest of a normalized citizen/national ID
   * using the deployment's secret `CITIZEN_ID_PEPPER`. Raw IDs are never stored in the DB.
   */
  public hashCitizenId(rawCitizenId: string): string {
    const normalized = rawCitizenId.trim().replace(/[\s-]+/g, '').toUpperCase();
    if (!normalized) {
      throw new BrokerCryptoError('Citizen ID must not be empty', 'INVALID_CITIZEN_ID', 400);
    }
    const pepper = this.config.citizenIdPepper.trim();
    if (!pepper) {
      throw new BrokerCryptoError(
        'CITIZEN_ID_PEPPER must be configured in production to hash citizen IDs',
        'MISSING_CITIZEN_ID_PEPPER',
        500,
      );
    }
    return crypto.createHmac('sha256', pepper).update(normalized, 'utf8').digest('hex');
  }

  public hashOpaqueToken(raw: string): string {
    return hashOpaqueToken(raw);
  }

  public verifyOpaqueTokenHash(raw: string, expectedHashHex: string): boolean {
    return verifyOpaqueTokenHash(raw, expectedHashHex);
  }

  public timingSafeEqual(a: string, b: string): boolean {
    return timingSafeEqualStrings(a, b);
  }

  public verifyPkceS256(codeVerifier: string, expectedCodeChallenge: string): boolean {
    return verifyPkceS256(codeVerifier, expectedCodeChallenge);
  }
}
