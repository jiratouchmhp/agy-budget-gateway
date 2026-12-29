import { createHmac, timingSafeEqual } from 'node:crypto';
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

const sign = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('base64url');

export function seal(secret: string, cursor: Cursor): string {
  const data = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  return `${data}.${sign(secret, data)}`;
}

export function unseal(secret: string, text: string): Cursor | null {
  const [data, signature = ''] = text.split('.');
  const given = Buffer.from(signature);
  const right = Buffer.from(sign(secret, data));
  if (given.length !== right.length || !timingSafeEqual(given, right)) return null;
  return JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as Cursor;
}
