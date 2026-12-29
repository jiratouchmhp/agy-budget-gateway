import { randomBytes } from 'node:crypto';
import type { Asked } from './filters.ts';
import type { Place } from './orders.ts';

export interface Cursor {
  shopId: string;
  asked: Asked;
  placedFrom: number | null;
  place: Place;
  back: boolean;
  madeAt: number;
  startedAt: number;
}

const store = new Map<string, { secret: string; cursor: Cursor }>();

export function seal(secret: string, cursor: Cursor): string {
  const token = randomBytes(24).toString('base64url');
  store.set(token, { secret, cursor: structuredClone(cursor) });
  return token;
}

export function unseal(secret: string, text: string): Cursor | null {
  const entry = store.get(text);
  return entry && entry.secret === secret ? structuredClone(entry.cursor) : null;
}
