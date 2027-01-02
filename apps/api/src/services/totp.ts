import crypto from 'node:crypto';
import { BRAND_NAME } from '@agy/shared';
import { sanitizeSecretValue, type AppConfig } from '../config.js';

export const TOTP_DEFAULT_PERIOD = 30;
export const TOTP_DEFAULT_DIGITS = 6;
export const TOTP_DEFAULT_WINDOW = 1;
export const MFA_RECOVERY_CODE_COUNT = 8;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP: Record<string, number> = Object.fromEntries(
  BASE32_ALPHABET.split('').map((ch, idx) => [ch, idx]),
);

// Unambiguous 32-character alphabet (no 0/O/1/I) for human-readable recovery codes (exact 5-bit uniform sampling)
const RECOVERY_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const RECOVERY_CODE_CHAR_LENGTH = 16; // 16 * 5 = 80 bits of entropy (XXXX-XXXX-XXXX-XXXX)
const RECOVERY_CODE_HASH_PREFIX_V1 = 'agy-mfa-recovery-v1:';
export const RECOVERY_CODE_HASH_VERSION_V2 = 'v2:';
const RECOVERY_HKDF_SALT = Buffer.from('agy-mfa-recovery-hmac-salt-v2', 'utf8');
const RECOVERY_HKDF_INFO = Buffer.from('agy-mfa-recovery-hmac-key-v2', 'utf8');

const TOTP_CIPHER_VERSION_V1 = 'v1';
const TOTP_CIPHER_VERSION_V2 = 'v2';
const TOTP_AAD_V1 = Buffer.from('agy-totp-secret-v1', 'utf8');
const TOTP_HKDF_SALT = Buffer.from('agy-totp-aes256gcm-salt-v1', 'utf8');
const TOTP_HKDF_INFO = Buffer.from('agy-totp-mfa-secret-key', 'utf8');

let warnedFallbackMfaKeyInProd = false;

export interface TotpVerifyOptions {
  timestampMs?: number;
  window?: number;
  period?: number;
  digits?: number;
  /** Last accepted TOTP time step for this user; any match with `step <= lastUsedStep` is rejected as replay. */
  lastUsedStep?: number | null;
}

export interface TotpVerificationResult {
  valid: boolean;
  matchedStep: number | null;
  replayed: boolean;
}

export interface RecoveryCodeConsumeResult {
  matched: boolean;
  matchedHash: string | null;
  remainingHashes: string[];
}

/**
 * Encodes raw bytes as unpadded RFC 4648 Base32 uppercase characters.
 */
export function encodeBase32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/**
 * Decodes an RFC 4648 Base32 string (case-insensitive, tolerating spaces, hyphens, and `=` padding).
 */
export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, '');
  if (!cleaned) {
    throw new Error('Base32 secret is empty');
  }

  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_LOOKUP[cleaned[i]];
    if (idx === undefined) {
      throw new Error(`Invalid Base32 character '${cleaned[i]}'`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * Generates a cryptographically secure random Base32 TOTP secret (default 20 bytes / 160 bits per RFC 4226).
 */
export function generateTotpSecret(byteLength = 20): string {
  const safeLen = Math.max(16, Math.min(64, Math.floor(byteLength)));
  return encodeBase32(crypto.randomBytes(safeLen));
}

/**
 * Builds an RFC-compatible `otpauth://totp/...` provisioning URI for authenticator apps.
 */
export function buildOtpauthUri(params: {
  secretBase32: string;
  accountName: string;
  issuer?: string;
  period?: number;
  digits?: number;
}): string {
  const issuer = (params.issuer?.trim() || BRAND_NAME).slice(0, 80);
  const account = params.accountName.trim();
  const period = params.period ?? TOTP_DEFAULT_PERIOD;
  const digits = params.digits ?? TOTP_DEFAULT_DIGITS;
  const secret = params.secretBase32.toUpperCase().replace(/[\s=-]+/g, '');

  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

/**
 * Computes an RFC 6238 / RFC 4226 HMAC-SHA1 TOTP code for a given Base32 secret and timestamp.
 */
export function generateTotpCode(
  secretBase32: string,
  timestampMs: number = Date.now(),
  options?: {
    period?: number;
    digits?: number;
    stepOffset?: number;
  },
): string {
  const period = options?.period ?? TOTP_DEFAULT_PERIOD;
  const digits = options?.digits ?? TOTP_DEFAULT_DIGITS;
  const stepOffset = options?.stepOffset ?? 0;

  const secretBytes = decodeBase32(secretBase32);
  const counter = BigInt(Math.floor(timestampMs / 1000 / period) + stepOffset);
  if (counter < 0n) {
    throw new Error('TOTP counter cannot be negative');
  }

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const hmac = crypto.createHmac('sha1', secretBytes).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binaryCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const modulo = 10 ** digits;
  return String(binaryCode % modulo).padStart(digits, '0');
}

/**
 * Verifies a 6-digit (or configured digit length) RFC 6238 TOTP code within a ±window step tolerance
 * (default ±1 step = ±30s) using constant-time comparison and returns the matched TOTP time step
 * so callers can enforce replay protection (`step <= user.mfaLastUsedStep`).
 */
export function verifyTotpCodeWithStep(
  secretBase32: string,
  code: string,
  options?: TotpVerifyOptions,
): TotpVerificationResult {
  const digits = options?.digits ?? TOTP_DEFAULT_DIGITS;
  const window = Math.max(0, Math.min(5, options?.window ?? TOTP_DEFAULT_WINDOW));
  const period = options?.period ?? TOTP_DEFAULT_PERIOD;
  const timestampMs = options?.timestampMs ?? Date.now();
  const baseStep = Math.floor(timestampMs / 1000 / period);

  const normalized = code.replace(/[\s-]+/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) {
    return { valid: false, matchedStep: null, replayed: false };
  }

  let secretBytes: Buffer;
  try {
    secretBytes = decodeBase32(secretBase32);
  } catch {
    return { valid: false, matchedStep: null, replayed: false };
  }
  if (secretBytes.length === 0) {
    return { valid: false, matchedStep: null, replayed: false };
  }

  const providedBuf = Buffer.from(normalized, 'utf8');
  let matchedStep: number | null = null;
  for (let stepOffset = -window; stepOffset <= window; stepOffset += 1) {
    const candidateStep = baseStep + stepOffset;
    if (candidateStep < 0) continue;
    try {
      const expected = generateTotpCode(secretBase32, timestampMs, {
        period,
        digits,
        stepOffset,
      });
      const expectedBuf = Buffer.from(expected, 'utf8');
      if (
        expectedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(expectedBuf, providedBuf) &&
        matchedStep === null
      ) {
        matchedStep = candidateStep;
      }
    } catch {
      // Ignore negative counter edge case
    }
  }

  if (matchedStep === null) {
    return { valid: false, matchedStep: null, replayed: false };
  }

  const lastUsedStep = options?.lastUsedStep;
  if (typeof lastUsedStep === 'number' && Number.isFinite(lastUsedStep) && matchedStep <= lastUsedStep) {
    return { valid: false, matchedStep, replayed: true };
  }

  return { valid: true, matchedStep, replayed: false };
}

/**
 * Verifies a 6-digit (or configured digit length) RFC 6238 TOTP code within a ±window step tolerance
 * (default ±1 step = ±30s) using constant-time comparison.
 */
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  options?: TotpVerifyOptions,
): boolean {
  return verifyTotpCodeWithStep(secretBase32, code, options).valid;
}

/**
 * Generates `count` (default 8) readable single-use MFA backup recovery codes formatted as
 * `XXXX-XXXX-XXXX-XXXX` (16 characters from a 32-char unambiguous alphabet = 80 bits of entropy).
 */
export function generateRecoveryCodes(count = MFA_RECOVERY_CODE_COUNT): string[] {
  const safeCount = Math.max(1, Math.min(20, Math.floor(count)));
  const codes = new Set<string>();
  while (codes.size < safeCount) {
    const bytes = crypto.randomBytes(RECOVERY_CODE_CHAR_LENGTH);
    let chars = '';
    for (let i = 0; i < RECOVERY_CODE_CHAR_LENGTH; i += 1) {
      chars += RECOVERY_CODE_ALPHABET[bytes[i] & 31];
    }
    codes.add(
      `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`,
    );
  }
  return Array.from(codes);
}

/**
 * Normalizes a user-supplied MFA recovery code by stripping whitespace/hyphens and uppercasing.
 */
export function normalizeRecoveryCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function deriveRecoveryHmacKey(secretKey: string): Buffer {
  const ikm = Buffer.from(secretKey, 'utf8');
  if (ikm.length === 0) {
    throw new Error('Encryption key is required to derive MFA recovery code HMAC key');
  }
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, RECOVERY_HKDF_SALT, RECOVERY_HKDF_INFO, 32),
  );
}

/**
 * Computes the legacy unsalted SHA-256 hex digest of a normalized recovery code.
 * Retained strictly for seamless verification of pre-v2 recovery codes during migration.
 */
export function hashLegacyRecoveryCode(code: string): string {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) {
    throw new Error('Recovery code cannot be empty');
  }
  return crypto
    .createHash('sha256')
    .update(`${RECOVERY_CODE_HASH_PREFIX_V1}${normalized}`)
    .digest('hex');
}

/**
 * Computes a keyed HMAC-SHA256 digest (`v2:<hex>`) of a normalized single-use MFA recovery code
 * using an HKDF subkey derived from `hmacKey` (`MFA_ENCRYPTION_KEY` or `SESSION_SECRET`).
 */
export function hashRecoveryCodeV2(code: string, hmacKey: string): string {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) {
    throw new Error('Recovery code cannot be empty');
  }
  const derivedKey = deriveRecoveryHmacKey(hmacKey);
  const digest = crypto.createHmac('sha256', derivedKey).update(normalized, 'utf8').digest('hex');
  return `${RECOVERY_CODE_HASH_VERSION_V2}${digest}`;
}

/**
 * Computes a digest of a normalized single-use MFA recovery code.
 * When `hmacKey` is supplied, emits the keyed HMAC-SHA256 `v2:<hex>` digest; otherwise emits
 * the legacy unsalted SHA-256 hex digest for backwards compatibility with legacy callers.
 */
export function hashRecoveryCode(code: string, hmacKey?: string): string {
  if (hmacKey && hmacKey.trim().length > 0) {
    return hashRecoveryCodeV2(code, hmacKey);
  }
  return hashLegacyRecoveryCode(code);
}

/**
 * Computes candidate stored recovery-code hashes (`v2:` under primary key, `v2:` under any
 * fallback rotation key, plus legacy v1 SHA-256) for seamless verification and migration.
 */
export function computeCandidateRecoveryCodeHashes(
  code: string,
  config: Pick<AppConfig, 'mfaEncryptionKey'> & Partial<Pick<AppConfig, 'nodeEnv'>>,
  sessionSecret: string,
): string[] {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) return [];
  const { primaryKey, fallbackKeys } = resolveMfaEncryptionKeys(config, sessionSecret);
  const candidates = new Set<string>();
  if (primaryKey) {
    candidates.add(hashRecoveryCodeV2(normalized, primaryKey));
  }
  for (const fallback of fallbackKeys) {
    if (fallback) {
      candidates.add(hashRecoveryCodeV2(normalized, fallback));
    }
  }
  candidates.add(hashLegacyRecoveryCode(normalized));
  return Array.from(candidates);
}

/**
 * Constant-time verification of a single-use MFA recovery code against a list of stored
 * hashes (supporting keyed `v2:` HMAC-SHA256 digests and legacy unsalted SHA-256 digests).
 */
export function verifyAndConsumeRecoveryCode(
  code: string,
  hashedList: readonly string[],
  options?: { hmacKey?: string; fallbackKeys?: readonly string[] },
): RecoveryCodeConsumeResult {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized || hashedList.length === 0) {
    return { matched: false, matchedHash: null, remainingHashes: [...hashedList] };
  }
  const candidateHashes = new Set<string>();
  if (options?.hmacKey && options.hmacKey.trim().length > 0) {
    candidateHashes.add(hashRecoveryCodeV2(normalized, options.hmacKey));
  }
  for (const fk of options?.fallbackKeys ?? []) {
    if (fk && fk.trim().length > 0) {
      candidateHashes.add(hashRecoveryCodeV2(normalized, fk));
    }
  }
  candidateHashes.add(hashLegacyRecoveryCode(normalized));
  const candidateBufs = Array.from(candidateHashes).map((h) => Buffer.from(h, 'utf8'));
  let matchedIndex = -1;

  for (let i = 0; i < hashedList.length; i += 1) {
    const stored = hashedList[i];
    if (typeof stored !== 'string' || stored.length === 0) continue;
    const storedBuf = Buffer.from(stored, 'utf8');
    for (const candidateBuf of candidateBufs) {
      if (
        storedBuf.length === candidateBuf.length &&
        crypto.timingSafeEqual(storedBuf, candidateBuf) &&
        matchedIndex === -1
      ) {
        matchedIndex = i;
      }
    }
  }

  if (matchedIndex < 0) {
    return { matched: false, matchedHash: null, remainingHashes: [...hashedList] };
  }

  return {
    matched: true,
    matchedHash: hashedList[matchedIndex],
    remainingHashes: hashedList.filter((_, idx) => idx !== matchedIndex),
  };
}

/**
 * Resolves the active TOTP encryption key and fallback rotation keys from `MFA_ENCRYPTION_KEY`
 * (preferred when configured) and `sessionSecret` (dual-key fallback for smooth key rotation).
 */
export function resolveMfaEncryptionKeys(
  config: Pick<AppConfig, 'mfaEncryptionKey'> & Partial<Pick<AppConfig, 'nodeEnv'>>,
  sessionSecret: string,
): { primaryKey: string; fallbackKeys: string[] } {
  const dedicated = sanitizeSecretValue(config.mfaEncryptionKey);
  const fallbackSession = sessionSecret.trim();
  if (dedicated) {
    return {
      primaryKey: dedicated,
      fallbackKeys:
        fallbackSession && fallbackSession !== dedicated ? [fallbackSession] : [],
    };
  }
  if (config.nodeEnv === 'production' && !warnedFallbackMfaKeyInProd) {
    warnedFallbackMfaKeyInProd = true;
    console.warn(
      '[MFA] MFA_ENCRYPTION_KEY is not configured in production; deriving TOTP/recovery-code keys from SESSION_SECRET. Configure a dedicated MFA_ENCRYPTION_KEY for cryptographic key separation.',
    );
  }
  return {
    primaryKey: fallbackSession,
    fallbackKeys: [],
  };
}

function deriveAes256Key(secretKey: string): Buffer {
  const ikm = Buffer.from(secretKey, 'utf8');
  if (ikm.length === 0) {
    throw new Error('Encryption key is required to derive TOTP encryption key');
  }
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, TOTP_HKDF_SALT, TOTP_HKDF_INFO, 32),
  );
}

function buildTotpAadV2(userId: string): Buffer {
  return Buffer.from(`agy-totp-secret-v2:${userId.trim()}`, 'utf8');
}

/**
 * Encrypts a Base32 TOTP secret at rest using AES-256-GCM with an HKDF key derived from
 * `MFA_ENCRYPTION_KEY` (or `SESSION_SECRET` when no dedicated MFA key is set).
 * When `userId` is provided, emits `v2:` with `userId` bound into the GCM AAD to prevent
 * cross-account ciphertext transplantation.
 */
export function encryptTotpSecret(
  secretBase32: string,
  encryptionKey: string,
  userId?: string,
): string {
  const key = deriveAes256Key(encryptionKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const trimmedUserId = userId?.trim() ?? '';
  const version = trimmedUserId ? TOTP_CIPHER_VERSION_V2 : TOTP_CIPHER_VERSION_V1;
  cipher.setAAD(trimmedUserId ? buildTotpAadV2(trimmedUserId) : TOTP_AAD_V1);
  const ciphertext = Buffer.concat([
    cipher.update(secretBase32.trim().toUpperCase(), 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return [
    version,
    iv.toString('base64url'),
    authTag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join(':');
}

function decryptTotpSecretSingleKey(
  encrypted: string,
  encryptionKey: string,
  userId?: string,
): { plaintext: string; usedLegacyVersion: boolean } | null {
  const trimmed = encrypted.trim();
  if (!trimmed || !encryptionKey.trim()) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 4) return null;
  const version = parts[0];
  let aad: Buffer;
  let usedLegacyVersion = false;
  if (version === TOTP_CIPHER_VERSION_V2) {
    const trimmedUserId = userId?.trim() ?? '';
    if (!trimmedUserId) return null;
    aad = buildTotpAadV2(trimmedUserId);
  } else if (version === TOTP_CIPHER_VERSION_V1) {
    aad = TOTP_AAD_V1;
    usedLegacyVersion = true;
  } else {
    return null;
  }
  try {
    const key = deriveAes256Key(encryptionKey);
    const iv = Buffer.from(parts[1], 'base64url');
    const authTag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
      return null;
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      .toString('utf8')
      .trim();
    return plaintext ? { plaintext, usedLegacyVersion } : null;
  } catch {
    return null;
  }
}

/**
 * Decrypts a stored AES-256-GCM TOTP secret with optional dual-key fallback (e.g. trying
 * `MFA_ENCRYPTION_KEY` first and falling back to `SESSION_SECRET` during key rotation).
 * Supports both `v2:` (userId-bound AAD) and legacy `v1:` ciphertexts.
 * Returns `null` if tampered, bound to a different user, or invalid under all supplied keys.
 */
export function decryptTotpSecret(
  encrypted: string,
  primaryKey: string,
  fallbackKeyOrKeys?: string | readonly string[],
  userId?: string,
): string | null {
  const primaryResult = decryptTotpSecretSingleKey(encrypted, primaryKey, userId);
  if (primaryResult !== null) {
    return primaryResult.plaintext;
  }
  const fallbacks =
    typeof fallbackKeyOrKeys === 'string'
      ? [fallbackKeyOrKeys]
      : Array.isArray(fallbackKeyOrKeys)
        ? fallbackKeyOrKeys
        : [];
  for (const fallback of fallbacks) {
    if (!fallback || fallback === primaryKey) continue;
    const decrypted = decryptTotpSecretSingleKey(encrypted, fallback, userId);
    if (decrypted !== null) {
      return decrypted.plaintext;
    }
  }
  return null;
}

/**
 * Decrypts a TOTP secret using `config.mfaEncryptionKey` with automatic fallback to `sessionSecret`,
 * reporting whether the fallback key or legacy `v1:` envelope was used (so callers can
 * opportunistically re-encrypt under `v2:` + primary key).
 */
export function decryptTotpSecretWithConfig(
  encrypted: string,
  config: Pick<AppConfig, 'mfaEncryptionKey'> & Partial<Pick<AppConfig, 'nodeEnv'>>,
  sessionSecret: string,
  userId?: string,
): { secretBase32: string | null; usedFallbackKey: boolean; usedLegacyVersion: boolean } {
  const { primaryKey, fallbackKeys } = resolveMfaEncryptionKeys(config, sessionSecret);
  const direct = decryptTotpSecretSingleKey(encrypted, primaryKey, userId);
  if (direct !== null) {
    return {
      secretBase32: direct.plaintext,
      usedFallbackKey: false,
      usedLegacyVersion: direct.usedLegacyVersion,
    };
  }
  for (const fallback of fallbackKeys) {
    const decrypted = decryptTotpSecretSingleKey(encrypted, fallback, userId);
    if (decrypted !== null) {
      return {
        secretBase32: decrypted.plaintext,
        usedFallbackKey: true,
        usedLegacyVersion: decrypted.usedLegacyVersion,
      };
    }
  }
  return { secretBase32: null, usedFallbackKey: false, usedLegacyVersion: false };
}

/**
 * Enforces baseline local password complexity for registration, self-service change, and admin resets:
 * at least 10 characters (max 128) with mixed character classes (at least one ASCII letter and one digit).
 * Returns a human-readable error message when weak, or `null` when compliant.
 */
export function validateLocalPasswordStrength(password: string): string | null {
  if (password.length < 10) {
    return 'Password must be at least 10 characters long';
  }
  if (password.length > 128) {
    return 'Password must be at most 128 characters long';
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must contain at least one letter and one digit';
  }
  return null;
}
