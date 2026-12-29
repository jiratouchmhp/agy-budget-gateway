import { downloadHeaders } from './headers.ts';
import { createToken, readToken } from './shares.ts';
import { ExistsError, NotFoundError, TenantFolder } from './storage.ts';
import type { AppOptions, Request, Response } from './types.ts';

const DAY_SECONDS = 86_400;
const FILES = '/files/';
const SHARED = '/shared/';

const json = (status: number, body: Record<string, unknown>): Response => ({
  status,
  headers: { 'content-type': 'application/json' },
  body,
});

/** Percent-decodes once, or gives null when that is not possible. */
function decode(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

const isExpiry = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 7 * DAY_SECONDS;

export function createApp({ root, secret, clock = Date.now }: AppOptions) {
  async function download(tenant: string, file: string): Promise<Response> {
    const body = await new TenantFolder(root, tenant).read(file);
    return { status: 200, headers: downloadHeaders(file), body };
  }

  async function upload(tenant: string, file: string, body: unknown): Promise<Response> {
    await new TenantFolder(root, tenant).create(file, String(body ?? ''));
    return json(201, { path: file });
  }

  async function openLink(text: string): Promise<Response> {
    const token = decode(text);
    const share = token === null ? null : readToken(secret, token, clock());
    return share ? download(share.tenant, share.path) : json(403, { error: 'bad link' });
  }

  async function createLink(tenant: string, body: unknown): Promise<Response> {
    const input = (body ?? {}) as { path?: unknown; expiresIn?: unknown; tenant?: unknown };
    const { path: file, expiresIn = DAY_SECONDS } = input;
    if (!isExpiry(expiresIn)) return json(400, { error: 'bad expiry' });
    // Refused and not ignored: the user would get a link to another file than the one they asked for.
    if (input.tenant !== undefined && input.tenant !== tenant) throw new NotFoundError();
    if (typeof file !== 'string') throw new NotFoundError();
    await new TenantFolder(root, tenant).find(file);
    return json(201, { token: createToken(secret, { tenant, path: file, expires: clock() + expiresIn * 1000 }) });
  }

  async function route({ method, url, user, body }: Request): Promise<Response> {
    if (method === 'GET' && url.startsWith(SHARED)) return openLink(url.slice(SHARED.length));
    if (!user) return json(401, { error: 'sign in first' });
    if (method === 'POST' && url === '/shares') return createLink(user.tenant, body);
    if (url.startsWith(FILES)) {
      const file = decode(url.slice(FILES.length));
      if (file !== null && method === 'GET') return download(user.tenant, file);
      if (file !== null && method === 'POST') return upload(user.tenant, file, body);
    }
    throw new NotFoundError();
  }

  return async function handle(request: Request): Promise<Response> {
    try {
      return await route(request);
    } catch (error) {
      if (error instanceof NotFoundError) return json(404, { error: 'not found' });
      if (error instanceof ExistsError) return json(409, { error: 'exists' });
      // The text of an unexpected error can hold paths of other tenants.
      return json(500, { error: 'internal error' });
    }
  };
}
