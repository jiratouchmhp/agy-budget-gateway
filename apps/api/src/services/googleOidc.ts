import type { IncomingHttpHeaders } from 'node:http';
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';

/**
 * Checks identity tokens that Google Cloud services (such as Pub/Sub push) attach to their calls.
 *
 * This is deliberately separate from the customer's own sign-in provider. Google always signs these
 * tokens itself, so checking them against Entra ID or Okta would reject every one of them.
 */

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_SIGNING_KEYS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const CLOCK_TOLERANCE_SECONDS = 30;

export type GoogleTokenFailure =
  /** The audience or the expected account is missing from this installation's settings. */
  | 'not_configured'
  /** The token is forged, expired, or was made for someone else. */
  | 'invalid_token'
  /** The token is genuine, but it belongs to a different Google account. */
  | 'wrong_account'
  /** Google's signing keys could not be loaded, so nothing can be said about the token. */
  | 'keys_unavailable';

export class GoogleTokenError extends Error {
  constructor(
    public readonly failure: GoogleTokenFailure,
    message: string,
  ) {
    super(message);
    this.name = 'GoogleTokenError';
  }
}

export interface GoogleServiceIdentity {
  email: string;
  subject: string;
}

let googleKeySet: JWTVerifyGetKey | null = null;
let replacementKeySet: JWTVerifyGetKey | null = null;

/** Replaces Google's published keys, so a test can sign real tokens with its own key pair. */
export function setGoogleKeySetForTests(keySet: JWTVerifyGetKey | null): void {
  replacementKeySet = keySet;
}

function getKeySet(): JWTVerifyGetKey {
  if (replacementKeySet) return replacementKeySet;
  googleKeySet ??= createRemoteJWKSet(new URL(GOOGLE_SIGNING_KEYS_URL));
  return googleKeySet;
}

function toGoogleTokenError(err: unknown): GoogleTokenError {
  const message = err instanceof Error ? err.message : String(err);
  // jose uses its generic code, a timeout, or a plain network error when the key download fails.
  const keyDownloadFailed =
    !(err instanceof errors.JOSEError) ||
    err instanceof errors.JWKSTimeout ||
    err.code === errors.JOSEError.code;
  return keyDownloadFailed
    ? new GoogleTokenError('keys_unavailable', `Google's signing keys could not be loaded: ${message}`)
    : new GoogleTokenError('invalid_token', `Google identity token rejected: ${message}`);
}

/**
 * Accepts a token only when Google signed it, it was made for `audience`, and it belongs to the
 * verified account `email`. Throws `GoogleTokenError` in every other case.
 */
export async function verifyGoogleServiceToken(
  token: string,
  expected: { audience: string; email: string },
): Promise<GoogleServiceIdentity> {
  const audience = expected.audience.trim();
  const expectedEmail = expected.email.trim().toLowerCase();
  if (!audience || !expectedEmail) {
    throw new GoogleTokenError(
      'not_configured',
      'This installation has no Google service account set up for this call',
    );
  }

  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(token, getKeySet(), {
      issuer: GOOGLE_ISSUERS,
      audience,
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ['exp', 'iat', 'sub'],
    });
    payload = verified.payload;
  } catch (err) {
    throw toGoogleTokenError(err);
  }

  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (payload.email_verified !== true || email !== expectedEmail) {
    throw new GoogleTokenError(
      'wrong_account',
      'The Google identity token belongs to an account that may not make this call',
    );
  }
  return { email, subject: String(payload.sub) };
}

/** Carries the caller's own token when the gateway passed the request on. */
const RELAYED_BEARER_HEADER = 'x-agy-relayed-bearer';

function firstValue(raw: string | string[] | undefined): string {
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
}

/**
 * Returns the token the original caller presented, or an empty string.
 *
 * Behind Google IAP the gateway relays the call and needs `Authorization` for itself, so the
 * caller's token arrives in its own header. That header proves nothing: whoever reads the token
 * must still check it.
 */
export function readCallerBearer(headers: IncomingHttpHeaders): string {
  const relayed = firstValue(headers[RELAYED_BEARER_HEADER]);
  if (relayed) {
    return relayed.replace(/^bearer\s+/i, '');
  }
  const authorization = firstValue(headers.authorization);
  return /^bearer\s/i.test(authorization) ? authorization.slice(7).trim() : '';
}
