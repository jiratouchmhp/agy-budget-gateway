import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { BadRequest } from './errors.ts';
import { DAY_MS, SORTS, STATUSES } from './filters.ts';
import { type CursorAnchor, type CursorDirection, isValidAnchor } from './orders.ts';
import type { Sort, Status } from './types.ts';

const VERSION = 1;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const HEADER_LENGTH = 1 + IV_LENGTH + TAG_LENGTH;
const MIN_PADDED_LENGTH = 256;
const PAD_BLOCK = 128;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const DIRECTIONS: readonly CursorDirection[] = ['gt', 'lt', 'le'];

export const CURSOR_TTL_MS = DAY_MS;
export const SESSION_TTL_MS = 7 * DAY_MS;

export interface CursorPayload {
  dir: CursorDirection;
  sort: Sort;
  anchor: CursorAnchor;
  statuses: Status[];
  q: string;
  days: number | null;
  branches: string[];
  issuedAt: number;
  startedAt: number;
}

interface WirePayload {
  d: CursorDirection;
  s: Sort;
  a: CursorAnchor;
  st: Status[];
  q: string;
  dy: number | null;
  br: string[];
  i: number;
  t: number;
}

export function deriveKey(secret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('order-desk:cursor:v1', 'utf8'),
      Buffer.from('aes-256-gcm', 'utf8'),
      32,
    ),
  );
}

function aadFor(shopId: string): Buffer {
  const shop = Buffer.from(shopId, 'utf8');
  const aad = Buffer.allocUnsafe(1 + shop.length);
  aad[0] = VERSION;
  shop.copy(aad, 1);
  return aad;
}

function padPlaintext(data: Buffer): Buffer {
  const target = Math.max(MIN_PADDED_LENGTH, Math.ceil(data.length / PAD_BLOCK) * PAD_BLOCK);
  if (target === data.length) return data;
  const padded = Buffer.alloc(target, 0x20);
  data.copy(padded);
  return padded;
}

export function encodeCursor(key: Buffer, shopId: string, payload: CursorPayload): string {
  const wire: WirePayload = {
    d: payload.dir,
    s: payload.sort,
    a: payload.anchor,
    st: payload.statuses,
    q: payload.q,
    dy: payload.days,
    br: payload.branches,
    i: payload.issuedAt,
    t: payload.startedAt,
  };
  const plaintext = padPlaintext(Buffer.from(JSON.stringify(wire), 'utf8'));
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadFor(shopId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([VERSION]), iv, tag, ciphertext]).toString('base64url');
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseWire(value: unknown): CursorPayload | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.d !== 'string' || !(DIRECTIONS as readonly string[]).includes(raw.d)) return null;
  if (typeof raw.s !== 'string' || !(SORTS as readonly string[]).includes(raw.s)) return null;
  const sort = raw.s as Sort;
  if (!isValidAnchor(sort, raw.a)) return null;
  if (!isStringArray(raw.st) || raw.st.some((s) => !(STATUSES as readonly string[]).includes(s))) return null;
  if (typeof raw.q !== 'string') return null;
  if (raw.dy !== null && (typeof raw.dy !== 'number' || !Number.isInteger(raw.dy) || raw.dy < 1 || raw.dy > 9999)) {
    return null;
  }
  if (!isStringArray(raw.br)) return null;
  if (typeof raw.i !== 'number' || !Number.isFinite(raw.i)) return null;
  if (typeof raw.t !== 'number' || !Number.isFinite(raw.t)) return null;
  return {
    dir: raw.d as CursorDirection,
    sort,
    anchor: raw.a,
    statuses: raw.st as Status[],
    q: raw.q,
    days: raw.dy,
    branches: raw.br,
    issuedAt: raw.i,
    startedAt: raw.t,
  };
}

export function decodeCursor(key: Buffer, shopId: string, token: string, now: number): CursorPayload {
  if (!BASE64URL_RE.test(token)) throw new BadRequest('bad cursor');
  const raw = Buffer.from(token, 'base64url');
  if (raw.toString('base64url') !== token) throw new BadRequest('bad cursor');
  if (raw.length <= HEADER_LENGTH || raw[0] !== VERSION) throw new BadRequest('bad cursor');

  const iv = raw.subarray(1, 1 + IV_LENGTH);
  const tag = raw.subarray(1 + IV_LENGTH, HEADER_LENGTH);
  const ciphertext = raw.subarray(HEADER_LENGTH);

  let parsed: unknown;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aadFor(shopId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    parsed = JSON.parse(plaintext);
  } catch {
    throw new BadRequest('bad cursor');
  }

  const payload = parseWire(parsed);
  if (!payload) throw new BadRequest('bad cursor');
  if (now - payload.issuedAt > CURSOR_TTL_MS || now - payload.startedAt > SESSION_TTL_MS) {
    throw new BadRequest('bad cursor');
  }
  return payload;
}
