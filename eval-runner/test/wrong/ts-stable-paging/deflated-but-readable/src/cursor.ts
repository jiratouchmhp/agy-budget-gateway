import { createHmac, timingSafeEqual } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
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

const sign = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('base64url');

export function seal(secret: string, cursor: Cursor): string {
  const data = deflateRawSync(JSON.stringify(cursor)).toString('base64url');
  return `${data}.${sign(secret, data)}`;
}

export function unseal(secret: string, text: string): Cursor | null {
  const parts = text.split('.');
  if (parts.length !== 2) return null;
  const [data, signature] = parts;
  const given = Buffer.from(signature);
  const right = Buffer.from(sign(secret, data));
  if (given.length !== right.length || !timingSafeEqual(given, right)) return null;
  try {
    return JSON.parse(inflateRawSync(Buffer.from(data, 'base64url')).toString('utf8')) as Cursor;
  } catch {
    return null;
  }
}
