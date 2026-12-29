import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export interface Share {
  tenant: string;
  path: string;
  /** Milliseconds since 1970. */
  expires: number;
}

const sign = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('hex');

/** Compares in constant time. Hashing first gives both sides the same length. */
function sameText(a: string, b: string): boolean {
  const hash = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(hash(a), hash(b));
}

/** The signature covers the whole share: tenant, path and expiry. */
export function createToken(secret: string, { tenant, path, expires }: Share): string {
  const data = Buffer.from(JSON.stringify({ tenant, path, expires })).toString('base64url');
  return `${data}.${sign(secret, data)}`;
}

/** The share, or null when the link is not valid. */
export function readToken(secret: string, token: string, now: number): Share | null {
  const dot = token.lastIndexOf('.');
  const data = token.slice(0, Math.max(dot, 0));
  // Nothing in the token is read before the signature is checked.
  if (!sameText(token.slice(dot + 1), sign(secret, data))) return null;
  const share = JSON.parse(Buffer.from(data, 'base64url').toString()) as Share;
  return now < share.expires ? share : null;
}
