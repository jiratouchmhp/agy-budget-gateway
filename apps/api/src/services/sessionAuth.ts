import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { User, UserRole } from '@agy/shared';
import type { AppConfig } from '../config.js';

export const SESSION_COOKIE_NAME = 'agy_session';
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 3600; // 12 hours

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const JWT_ISSUER = 'agy-control-plane';
const JWT_AUDIENCE = 'agy-session';

export interface SessionTokenClaims {
  userId: string;
  email: string;
  role: UserRole;
  sv: number;
  iat?: number;
  exp?: number;
}

let cachedDevFallbackSecret: string | null = null;

/**
 * Resolves the HMAC-SHA256 signing secret for `agy_session` cookies.
 * In production `self_serve` mode, an explicit `SESSION_SECRET` (>= 16 chars) is strictly required.
 * In local dev/test mode, an ephemeral per-process CSPRNG secret is generated if unset.
 */
export function resolveSessionSecret(config: Pick<AppConfig, 'sessionSecret' | 'nodeEnv' | 'authMode'>): string {
  const configured = config.sessionSecret.trim();
  if (configured.length >= 16) {
    return configured;
  }
  if (
    config.nodeEnv === 'production' &&
    (config.authMode === 'self_serve' ||
      config.authMode === 'local_pilot' ||
      config.authMode === 'oidc_sso')
  ) {
    throw new Error(
      `SESSION_SECRET (>= 16 characters) is required when AUTH_MODE=${config.authMode} in production`,
    );
  }
  if (!cachedDevFallbackSecret) {
    cachedDevFallbackSecret = crypto.randomBytes(32).toString('hex');
  }
  return cachedDevFallbackSecret;
}

/**
 * Hashes a plaintext password using Node.js `crypto.scryptSync` with a 16-byte random salt.
 * Output format: `scrypt$N$r$p$<saltHex>$<derivedHex>`.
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
 * Constant-time password verification against a stored scrypt hash.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const N = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  const saltHex = parts[4];
  const expectedHex = parts[5];

  if (
    !Number.isFinite(N) ||
    !Number.isFinite(r) ||
    !Number.isFinite(p) ||
    N < 1024 ||
    r < 1 ||
    p < 1 ||
    !/^[0-9a-f]+$/i.test(saltHex) ||
    !/^[0-9a-f]+$/i.test(expectedHex)
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    if (salt.length === 0 || expected.length === 0) return false;
    const derived = crypto.scryptSync(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Signs an HS256 JWT session token for the `agy_session` cookie.
 */
export async function createSessionToken(
  user: Pick<User, 'userId' | 'email' | 'role' | 'sessionVersion'>,
  secret: string,
  ttlSeconds: number = DEFAULT_SESSION_TTL_SECONDS,
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  const nowSec = Math.floor(Date.now() / 1000);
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
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttlSeconds)
    .sign(key);
}

/**
 * Verifies an HS256 JWT session token. Returns null on any signature, expiry, or claim failure.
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
    if (!userId || !email || !role) {
      return null;
    }
    return {
      userId,
      email,
      role,
      sv,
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
