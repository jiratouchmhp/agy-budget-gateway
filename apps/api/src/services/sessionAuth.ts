import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { AuthMethod, User, UserRole } from '@agy/shared';
import { sanitizeSecretValue, type AppConfig } from '../config.js';

export const SESSION_COOKIE_NAME = 'agy_session';
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 3600; // 12 hours

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const SCRYPT_MIN_N = 1024;
const SCRYPT_MAX_N = 131072;

const JWT_ISSUER = 'agy-control-plane';
const JWT_AUDIENCE = 'agy-session';

const VALID_AUTH_METHODS = new Set<AuthMethod>([
  'password',
  'oidc',
  'saml',
  'iap',
  'partner_sso',
  'break_glass',
  'pat',
]);

export interface SessionTokenClaims {
  userId: string;
  email: string;
  role: UserRole;
  sv: number;
  am: AuthMethod;
  mfaVerified?: boolean;
  jti?: string;
  iat?: number;
  exp?: number;
}

export interface CreateSessionTokenOptions {
  ttlSeconds?: number;
  authMethod?: AuthMethod;
  mfaVerified?: boolean;
}

let cachedDevFallbackSecret: string | null = null;

/**
 * Resolves the HMAC-SHA256 signing secret for `agy_session` cookies.
 * In production, an explicit non-placeholder `SESSION_SECRET` (>= 16 chars) is strictly
 * required across ALL non-`dev_open` authentication modes.
 * In local dev/test mode, an ephemeral per-process CSPRNG secret is generated if unset.
 */
export function resolveSessionSecret(
  config: Pick<AppConfig, 'sessionSecret' | 'nodeEnv' | 'authMode'>,
): string {
  const configured = sanitizeSecretValue(config.sessionSecret);
  if (configured.length >= 16) {
    return configured;
  }
  if (config.nodeEnv === 'production' && config.authMode !== 'dev_open') {
    throw new Error(
      `SESSION_SECRET (>= 16 characters, non-placeholder) is required when AUTH_MODE=${config.authMode} in production`,
    );
  }
  if (!cachedDevFallbackSecret) {
    cachedDevFallbackSecret = crypto.randomBytes(32).toString('hex');
  }
  return cachedDevFallbackSecret;
}

interface ParsedScryptHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  expected: Buffer;
}

function parseScryptHash(storedHash: string): ParsedScryptHash | null {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;

  const N = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  const saltHex = parts[4];
  const expectedHex = parts[5];

  if (
    !Number.isFinite(N) ||
    !Number.isFinite(r) ||
    !Number.isFinite(p) ||
    N < SCRYPT_MIN_N ||
    N > SCRYPT_MAX_N ||
    (N & (N - 1)) !== 0 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 16 ||
    !/^[0-9a-f]+$/i.test(saltHex) ||
    !/^[0-9a-f]+$/i.test(expectedHex)
  ) {
    return null;
  }

  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    if (salt.length === 0 || expected.length === 0) return null;
    return { N, r, p, salt, expected };
  } catch {
    return null;
  }
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

let cachedDummyScryptHash: string | null = null;

function getDummyScryptHash(): string {
  if (!cachedDummyScryptHash) {
    cachedDummyScryptHash = hashPassword(crypto.randomBytes(24).toString('base64url'));
  }
  return cachedDummyScryptHash;
}

/**
 * Hashes a plaintext password asynchronously using Node.js `crypto.scrypt` (`N=32768`)
 * with a 16-byte random salt so concurrent logins/registrations do not block the event loop.
 * Output format: `scrypt$N$r$p$<saltHex>$<derivedHex>`.
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Synchronous password hash helper preserved for backwards compatibility with legacy callers.
 * Prefer `hashPasswordAsync` on request paths.
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Constant-time async password verification against a stored scrypt hash (transparently
 * supports both legacy `N=16384` and current `N=32768` hashes).
 */
export async function verifyPasswordAsync(
  password: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (!password || !storedHash) return false;
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const derived = await scryptAsync(password, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAXMEM,
    });
    if (derived.length !== parsed.expected.length) return false;
    return crypto.timingSafeEqual(derived, parsed.expected);
  } catch {
    return false;
  }
}

/**
 * Runs an async scrypt verification even when `storedHash` is absent (against a dummy
 * `N=32768` hash) to eliminate account-existence and role timing oracles during login.
 */
export async function verifyPasswordConstantTimeAsync(
  password: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (!storedHash) {
    await verifyPasswordAsync(password || 'dummy-password', getDummyScryptHash());
    return false;
  }
  const parsed = parseScryptHash(storedHash);
  if (!parsed) {
    await verifyPasswordAsync(password || 'dummy-password', getDummyScryptHash());
    return false;
  }
  return verifyPasswordAsync(password, storedHash);
}

/**
 * Constant-time synchronous password verification against a stored scrypt hash
 * (transparently supports both legacy `N=16384` and current `N=32768` hashes).
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash) return false;
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;

  try {
    const derived = crypto.scryptSync(password, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAXMEM,
    });
    if (derived.length !== parsed.expected.length) return false;
    return crypto.timingSafeEqual(derived, parsed.expected);
  } catch {
    return false;
  }
}

/**
 * Signs an HS256 JWT session token for the `agy_session` cookie.
 * Embeds the `am` (`AuthMethod`) claim (defaults to `'password'`).
 */
export async function createSessionToken(
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
  secret: string,
  ttlSecondsOrOptions: number | CreateSessionTokenOptions = DEFAULT_SESSION_TTL_SECONDS,
  authMethodArg?: AuthMethod,
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSeconds =
    typeof ttlSecondsOrOptions === 'number'
      ? ttlSecondsOrOptions
      : (ttlSecondsOrOptions.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS);
  const rawAm =
    typeof ttlSecondsOrOptions === 'object' && ttlSecondsOrOptions !== null
      ? (ttlSecondsOrOptions.authMethod ?? authMethodArg)
      : authMethodArg;
  const mfaVerified =
    typeof ttlSecondsOrOptions === 'object' &&
    ttlSecondsOrOptions !== null &&
    typeof ttlSecondsOrOptions.mfaVerified === 'boolean'
      ? ttlSecondsOrOptions.mfaVerified
      : undefined;
  const am: AuthMethod = rawAm && VALID_AUTH_METHODS.has(rawAm) ? rawAm : 'password';
  const sv =
    typeof user.sessionVersion === 'number' &&
    Number.isInteger(user.sessionVersion) &&
    user.sessionVersion >= 1
      ? user.sessionVersion
      : 1;
  return new SignJWT({
    email: user.email,
    role: user.role,
    sv,
    am,
    ...(mfaVerified !== undefined ? { mfa: mfaVerified } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setJti(crypto.randomUUID())
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttlSeconds)
    .sign(key);
}

/**
 * Verifies an HS256 JWT session token. Returns null on any signature, expiry, or claim failure.
 * Legacy tokens without an `am` claim default cleanly to `'password'`.
 */
export async function verifySessionToken(
  token: string,
  secret: string,
): Promise<SessionTokenClaims | null> {
  const trimmed = token.trim();
  if (!trimmed || !secret) return null;
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(trimmed, key, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const userId = typeof payload.sub === 'string' ? payload.sub : '';
    const email = typeof payload.email === 'string' ? payload.email : '';
    const role = typeof payload.role === 'string' ? (payload.role as UserRole) : null;
    const rawSv = payload.sv;
    const sv =
      typeof rawSv === 'number' && Number.isInteger(rawSv) && rawSv >= 1
        ? rawSv
        : 1;
    const rawAm = typeof payload.am === 'string' ? (payload.am as AuthMethod) : null;
    const am: AuthMethod = rawAm && VALID_AUTH_METHODS.has(rawAm) ? rawAm : 'password';
    const mfaVerified = typeof payload.mfa === 'boolean' ? payload.mfa : undefined;
    const jti = typeof payload.jti === 'string' ? payload.jti : undefined;
    if (!userId || !email || !role) {
      return null;
    }
    return {
      userId,
      email,
      role,
      sv,
      am,
      ...(mfaVerified !== undefined ? { mfaVerified } : {}),
      ...(jti !== undefined ? { jti } : {}),
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}

/**
 * Parses an HTTP `Cookie` header into a key -> decoded value map.
 */
export function parseCookieHeader(cookieHeader: string | string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  if (!raw) return out;

  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function buildSessionCookieHeader(
  token: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const maxAge = options.maxAgeSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearSessionCookieHeader(options: { secure: boolean }): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
