import crypto from 'node:crypto';

export const TOTP_DEFAULT_PERIOD = 30;
export const TOTP_DEFAULT_DIGITS = 6;
export const TOTP_DEFAULT_WINDOW = 1;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP: Record<string, number> = Object.fromEntries(
  BASE32_ALPHABET.split('').map((ch, idx) => [ch, idx]),
);

const TOTP_CIPHER_VERSION = 'v1';
const TOTP_AAD = Buffer.from('agy-totp-secret-v1', 'utf8');
const TOTP_HKDF_SALT = Buffer.from('agy-totp-aes256gcm-salt-v1', 'utf8');
const TOTP_HKDF_INFO = Buffer.from('agy-totp-mfa-secret-key', 'utf8');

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
  const issuer = (params.issuer?.trim() || 'Antigravity AI Governance').slice(0, 80);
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
 * (default ±1 step = ±30s) using constant-time comparison.
 */
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  options?: {
    timestampMs?: number;
    window?: number;
    period?: number;
    digits?: number;
  },
): boolean {
  const digits = options?.digits ?? TOTP_DEFAULT_DIGITS;
  const window = Math.max(0, Math.min(5, options?.window ?? TOTP_DEFAULT_WINDOW));
  const period = options?.period ?? TOTP_DEFAULT_PERIOD;
  const timestampMs = options?.timestampMs ?? Date.now();

  const normalized = code.replace(/[\s-]+/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) {
    return false;
  }

  let secretBytes: Buffer;
  try {
    secretBytes = decodeBase32(secretBase32);
  } catch {
    return false;
  }
  if (secretBytes.length === 0) {
    return false;
  }

  const providedBuf = Buffer.from(normalized, 'utf8');
  let matched = false;
  for (let stepOffset = -window; stepOffset <= window; stepOffset += 1) {
    try {
      const expected = generateTotpCode(secretBase32, timestampMs, {
        period,
        digits,
        stepOffset,
      });
      const expectedBuf = Buffer.from(expected, 'utf8');
      if (
        expectedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(expectedBuf, providedBuf)
      ) {
        matched = true;
      }
    } catch {
      // Ignore negative counter edge case
    }
  }
  return matched;
}

function deriveAes256Key(sessionSecret: string): Buffer {
  const ikm = Buffer.from(sessionSecret, 'utf8');
  if (ikm.length === 0) {
    throw new Error('Session secret is required to derive TOTP encryption key');
  }
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, TOTP_HKDF_SALT, TOTP_HKDF_INFO, 32),
  );
}

/**
 * Encrypts a Base32 TOTP secret at rest using AES-256-GCM with an HKDF key derived from `sessionSecret`.
 */
export function encryptTotpSecret(secretBase32: string, sessionSecret: string): string {
  const key = deriveAes256Key(sessionSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(TOTP_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(secretBase32.trim().toUpperCase(), 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return [
    TOTP_CIPHER_VERSION,
    iv.toString('base64url'),
    authTag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join(':');
}

/**
 * Decrypts a stored AES-256-GCM TOTP secret. Returns `null` if tampered or invalid.
 */
export function decryptTotpSecret(encrypted: string, sessionSecret: string): string | null {
  const trimmed = encrypted.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 4 || parts[0] !== TOTP_CIPHER_VERSION) {
    return null;
  }
  try {
    const key = deriveAes256Key(sessionSecret);
    const iv = Buffer.from(parts[1], 'base64url');
    const authTag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
      return null;
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(TOTP_AAD);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      'utf8',
    );
    return plaintext.trim() || null;
  } catch {
    return null;
  }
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
