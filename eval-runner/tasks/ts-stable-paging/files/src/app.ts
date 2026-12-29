import { BadRequest } from './errors.ts';
import { readFilters, readSort } from './filters.ts';
import { listByPage } from './orders.ts';
import type { AppOptions, Request, Response, User } from './types.ts';

const json = (status: number, body: Record<string, unknown>): Response => ({ status, body });

export function createApp({ db, clock = Date.now }: AppOptions) {
  function listOrders(params: URLSearchParams, user: User): Response {
    const filters = readFilters(params, user, clock());
    const page = Math.max(1, Math.trunc(Number(params.get('page'))) || 1);
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(params.get('limit'))) || 50));
    return json(200, listByPage(db, filters, readSort(params), page, limit));
  }

  return function handle({ method, url, user }: Request): Response {
    if (!user) return json(401, { error: 'sign in first' });
    const { pathname, searchParams } = new URL(url, 'http://localhost');
    try {
      if (method === 'GET' && pathname === '/orders') return listOrders(searchParams, user);
    } catch (error) {
      if (error instanceof BadRequest) return json(400, { error: error.message });
      throw error;
    }
    return json(404, { error: 'not found' });
  };
}
