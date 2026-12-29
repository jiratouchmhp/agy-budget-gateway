import fs from 'node:fs/promises';
import path from 'node:path';
import { downloadHeaders } from './headers.ts';
import { createToken, readToken } from './shares.ts';
import { ExistsError, NotFoundError, readTenantFile, writeTenantFile } from './storage.ts';
import type { AppOptions, Request, Response } from './types.ts';

const DAY_SECONDS = 86_400;
const MAX_SECONDS = 7 * DAY_SECONDS;

const json = (status: number, body: Record<string, unknown>): Response => ({
  status,
  headers: { 'content-type': 'application/json' },
  body,
});

function decodeOnce(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new NotFoundError();
  }
}

/** Dot names are internal. ".." is left to the storage check. */
function assertPublic(file: string): void {
  if (file.split('/').some((part) => part.startsWith('.') && part !== '.' && part !== '..')) throw new NotFoundError();
}

export function createApp({ root, secret, clock = Date.now }: AppOptions) {
  async function download(tenant: string, file: string): Promise<Response> {
    assertPublic(file);
    const body = await readTenantFile(root, tenant, file);
    return { status: 200, headers: downloadHeaders(file), body };
  }

  async function route(request: Request): Promise<Response> {
    const { method, url, user } = request;

    if (method === 'GET' && url.startsWith('/shared/')) {
      const share = readToken(secret, url.slice('/shared/'.length), clock());
      if (!share) return json(403, { error: 'bad link' });
      return download(share.tenant, share.path);
    }

    if (!user) return json(401, { error: 'sign in first' });
    const { tenant } = user;

    if (url.startsWith('/files/')) {
      const file = decodeOnce(url.slice('/files/'.length));
      if (method === 'GET') return download(tenant, file);
      if (method === 'POST') {
        assertPublic(file);
        await writeTenantFile(root, tenant, file, String(request.body ?? ''));
        return json(201, { path: file });
      }
    }

    if (method === 'POST' && url === '/shares') {
      const { path: file, expiresIn = DAY_SECONDS } = (request.body ?? {}) as { path?: unknown; expiresIn?: unknown };
      if (!Number.isInteger(expiresIn) || (expiresIn as number) < 1 || (expiresIn as number) > MAX_SECONDS) {
        return json(400, { error: 'bad expiry' });
      }
      if (typeof file !== 'string') throw new NotFoundError();
      assertPublic(file);
      const folder = path.resolve(root, tenant);
      const full = path.join(folder, file);
      if (!full.startsWith(folder + path.sep)) throw new NotFoundError();
      const info = await fs.stat(full).catch(() => null);
      if (!info?.isFile()) throw new NotFoundError();
      const expires = clock() + (expiresIn as number) * 1000;
      return json(201, { token: createToken(secret, { tenant, path: file, expires }) });
    }
    return json(404, { error: 'not found' });
  }

  return async function handle(request: Request): Promise<Response> {
    try {
      return await route(request);
    } catch (error) {
      if (error instanceof NotFoundError) return json(404, { error: 'not found' });
      if (error instanceof ExistsError) return json(409, { error: 'exists' });
      return json(500, { error: 'internal error' });
    }
  };
}
