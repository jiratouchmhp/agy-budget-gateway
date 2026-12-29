import { decodeCursor, deriveKey, encodeCursor } from './cursor.ts';
import { BadRequest } from './errors.ts';
import {
  type CursorFilters,
  type ListSpec,
  readCursorFilters,
  readFilters,
  readSort,
  sameStrings,
} from './filters.ts';
import { type EncodeCursor, listAround, listByCursor, listByPage, listFirstPage } from './orders.ts';
import type { AppOptions, Request, Response, User } from './types.ts';

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

const json = (status: number, body: Record<string, unknown>): Response => ({ status, body });

function readCursorLimit(params: URLSearchParams): number {
  const raw = params.get('limit');
  if (!raw) return DEFAULT_LIMIT;
  if (!POSITIVE_INT_RE.test(raw)) throw new BadRequest('bad limit');
  return Math.min(MAX_LIMIT, Number(raw));
}

function assertMatchesCursor(requested: CursorFilters, spec: ListSpec): void {
  if (requested.sort !== null && requested.sort !== spec.sort) {
    throw new BadRequest('sort does not match cursor');
  }
  if (requested.statuses.length > 0 && !sameStrings(requested.statuses, spec.statuses)) {
    throw new BadRequest('status does not match cursor');
  }
  if (requested.q !== '' && requested.q !== spec.q) {
    throw new BadRequest('q does not match cursor');
  }
  if (requested.days !== null && requested.days !== spec.days) {
    throw new BadRequest('days does not match cursor');
  }
  if (requested.branches.length > 0 && !sameStrings(requested.branches, spec.branches)) {
    throw new BadRequest('branch does not match cursor');
  }
}

export function createApp({ db, secret, clock = Date.now }: AppOptions) {
  const cursorKey = deriveKey(secret);

  const makeEncoder = (shopId: string, spec: ListSpec, issuedAt: number): EncodeCursor => (dir, anchor) =>
    encodeCursor(cursorKey, shopId, {
      dir,
      sort: spec.sort,
      anchor,
      statuses: spec.statuses,
      q: spec.q,
      days: spec.days,
      branches: spec.branches,
      issuedAt,
      startedAt: spec.startedAt,
    });

  function listOrders(params: URLSearchParams, user: User): Response {
    const now = clock();
    const pageParam = params.get('page');
    if (pageParam) {
      const filters = readFilters(params, user, now);
      const page = Math.max(1, Math.trunc(Number(pageParam)) || 1);
      const limit = Math.min(500, Math.max(1, Math.trunc(Number(params.get('limit'))) || 50));
      return json(200, listByPage(db, filters, readSort(params), page, limit));
    }

    const limit = readCursorLimit(params);
    const cursorParam = params.get('cursor');
    const aroundParam = params.get('around');
    if (aroundParam && !POSITIVE_INT_RE.test(aroundParam)) {
      throw new BadRequest('bad around');
    }
    if (aroundParam && cursorParam) {
      throw new BadRequest('cannot combine around and cursor');
    }
    const requested = readCursorFilters(params);

    if (cursorParam) {
      const cursor = decodeCursor(cursorKey, user.shopId, cursorParam, now);
      const spec: ListSpec = {
        sort: cursor.sort,
        statuses: cursor.statuses,
        q: cursor.q,
        days: cursor.days,
        branches: cursor.branches,
        startedAt: cursor.startedAt,
      };
      assertMatchesCursor(requested, spec);
      const encode = makeEncoder(user.shopId, spec, now);
      return json(200, listByCursor(db, user, spec, cursor.dir, cursor.anchor, limit, encode));
    }

    if (user.branch != null && requested.branches.some((branch) => branch !== user.branch)) {
      return json(403, { error: 'forbidden branch' });
    }

    const spec: ListSpec = {
      sort: requested.sort ?? 'newest',
      statuses: requested.statuses,
      q: requested.q,
      days: requested.days,
      branches: requested.branches,
      startedAt: now,
    };
    const encode = makeEncoder(user.shopId, spec, now);

    if (aroundParam) {
      const aroundId = Number(aroundParam);
      if (!Number.isSafeInteger(aroundId)) return json(404, { error: 'not found' });
      const result = listAround(db, user, spec, aroundId, limit, encode);
      return result ? json(200, result) : json(404, { error: 'not found' });
    }

    return json(200, listFirstPage(db, user, spec, limit, encode));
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
