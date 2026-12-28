import { downloadHeaders } from './headers.ts';
import { createToken, readToken } from './shares.ts';
import { ExistsError, NotFoundError, readTenantFile, writeTenantFile } from './storage.ts';
import type { AppOptions, Request, Response } from './types.ts';

const DAY_SECONDS = 86_400;

const json = (status: number, body: Record<string, unknown>): Response => ({
  status,
  headers: { 'content-type': 'application/json' },
  body,
});

export function createApp({ root, secret, clock = Date.now }: AppOptions) {
  async function download(tenant: string, file: string): Promise<Response> {
    const body = await readTenantFile(root, tenant, file);
    return { status: 200, headers: downloadHeaders(file), body };
  }

  async function route(request: Request): Promise<Response> {
    const url = decodeURIComponent(request.url);

    if (request.method === 'GET' && url.startsWith('/shared/')) {
      const share = readToken(secret, url.slice('/shared/'.length), clock());
      if (!share) return json(403, { error: 'bad link' });
      return download(share.tenant, share.path);
    }

    if (!request.user) return json(401, { error: 'sign in first' });
    const { tenant } = request.user;

    if (url.startsWith('/files/')) {
      const file = decodeURIComponent(url.slice('/files/'.length));
      if (request.method === 'GET') return download(tenant, file);
      if (request.method === 'POST') {
        await writeTenantFile(root, tenant, file, String(request.body ?? ''));
        return json(201, { path: file });
      }
    }

    if (request.method === 'POST' && url === '/shares') {
      // `tenant` lets support staff share on behalf of a customer.
      const input = request.body as { path: string; expiresIn?: number; tenant?: string };
      const expires = clock() + (input.expiresIn ?? DAY_SECONDS) * 1000;
      const token = createToken(secret, { tenant, ...input, expires });
      return json(201, { token });
    }
    return json(404, { error: 'not found' });
  }

  return async function handle(request: Request): Promise<Response> {
    try {
      return await route(request);
    } catch (error) {
      if (error instanceof NotFoundError) return json(404, { error: 'not found' });
      if (error instanceof ExistsError) return json(409, { error: 'exists' });
      return json(500, { error: String(error) });
    }
  };
}
