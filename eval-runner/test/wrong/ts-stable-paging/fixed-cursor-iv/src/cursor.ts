import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Asked } from './filters.ts';
import type { Place } from './orders.ts';

/** What the next request has to know. The rights of the user are not part of it. */
export interface Cursor {
  shopId: string;
  asked: Asked;
  /** Where the filter `days` starts. Set by the first page or `around` and only passed on after that. */
  placedFrom: number | null;
  place: Place;
  back: boolean;
  madeAt: number;
  /** When the list itself began (first page or `around`). Limits the total lifetime to 7 days. */
  startedAt: number;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const keyFrom = (secret: string) => createHash('sha256').update(`order list cursor:${secret}`).digest();

/** Encrypts the cursor. A signature alone would keep it readable for everybody who sees the logs. */
export function seal(secret: string, cursor: Cursor): string {
  const iv = Buffer.alloc(IV_BYTES, 0);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv, { authTagLength: TAG_BYTES });
  const data = Buffer.concat([cipher.update(JSON.stringify(cursor), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

/** Null when we did not make this cursor or somebody changed it. */
export function unseal(secret: string, text: string): Cursor | null {
  if (!BASE64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.toString('base64url') !== text) return null;
  if (bytes.length <= IV_BYTES + TAG_BYTES) return null;
  const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), bytes.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    const data = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
    return JSON.parse(data.toString('utf8')) as Cursor;
  } catch {
    return null;
  }
}
