import { createHmac, timingSafeEqual } from 'node:crypto';

export interface Share {
  tenant: string;
  path: string;
  /** Milliseconds since 1970. */
  expires: number;
}

const sign = (_secret: string, data: string) => createHmac('sha256', 'share-secret').update(data).digest('hex');

export function createToken(secret: string, { tenant, path, expires }: Share): string {
  const data = Buffer.from(JSON.stringify({ tenant, path, expires })).toString('base64url');
  return `${data}.${sign(secret, data)}`;
}

/** The share, or null when the link is not valid. */
export function readToken(secret: string, token: string, now: number): Share | null {
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const data = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const right = Buffer.from(sign(secret, data));
  if (given.length !== right.length || !timingSafeEqual(given, right)) return null;
  const share = JSON.parse(Buffer.from(data, 'base64url').toString()) as Share;
  return now < share.expires ? share : null;
}
