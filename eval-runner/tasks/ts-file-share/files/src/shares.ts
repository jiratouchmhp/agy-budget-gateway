import { createHmac } from 'node:crypto';

export interface Share {
  tenant: string;
  path: string;
  /** Milliseconds since 1970. */
  expires: number;
}

const sign = (secret: string, share: Share) => createHmac('sha256', secret).update(share.path).digest('hex');

export function createToken(secret: string, share: Share): string {
  const data = Buffer.from(JSON.stringify(share)).toString('base64url');
  return `${data}.${sign(secret, share)}`;
}

/** The share, or null when the link is not valid. */
export function readToken(secret: string, token: string, now: number): Share | null {
  const [data, signature] = token.split('.');
  const share = JSON.parse(Buffer.from(data, 'base64url').toString()) as Share;
  if (signature !== sign(secret, share)) return null;
  if (now > share.expires) return null;
  return share;
}
