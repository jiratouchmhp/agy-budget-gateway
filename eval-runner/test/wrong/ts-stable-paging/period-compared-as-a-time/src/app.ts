import { type Cursor, seal, unseal } from './cursor.ts';
import { BadRequest } from './errors.ts';
import { type Asked, readAsked, readFilters, readListSort, readSort } from './filters.ts';
import { listAround, listByPage, listFrom, type Place } from './orders.ts';
import type { AppOptions, Request, Response, User } from './types.ts';

const CURSOR_LIFE_MS = 24 * 3_600_000;
const LIST_LIFE_MS = 7 * 24 * 3_600_000;

const json = (status: number, body: Record<string, unknown>): Response => ({ status, body });

function readPositiveInt(raw: string | null, name: string): number | null {
  if (!raw) return null;
  if (!/^\d+$/.test(raw) || Number(raw) === 0 || !Number.isSafeInteger(Number(raw))) {
    throw new BadRequest(`bad ${name}`);
  }
  return Number(raw);
}

function readLimit(params: URLSearchParams): number {
  const raw = params.get('limit');
  if (!raw) return 25;
  if (!/^\d+$/.test(raw) || Number(raw) === 0) throw new BadRequest('bad limit');
  return Math.min(Number(raw), 100);
}

export function createApp({ db, secret, clock = Date.now }: AppOptions) {
  /** For older versions of the app, which count pages. */
  function listOldPage(params: URLSearchParams, user: User): Response {
    const filters = readFilters(params, user, clock());
    const page = Math.max(1, Math.trunc(Number(params.get('page'))) || 1);
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(params.get('limit'))) || 50));
    return json(200, listByPage(db, filters, readSort(params), page, limit));
  }

  /** The cursor, if it is one of ours and fits what else the request says. */
  function openCursor(text: string, asked: Asked, user: User, now: number): Cursor {
    const cursor = unseal(secret, text);
    if (
      !cursor ||
      cursor.shopId !== user.shopId ||
      now - cursor.madeAt >= CURSOR_LIFE_MS ||
      now - cursor.startedAt >= LIST_LIFE_MS
    ) {
      throw new BadRequest('bad cursor');
    }
    for (const name of Object.keys(asked) as (keyof Asked)[]) {
      if (asked[name] && asked[name] !== cursor.asked[name]) throw new BadRequest(`${name} does not fit the cursor`);
    }
    const { placedFrom } = readFilters(new URLSearchParams({ days: asked.days }), user, now);
    if (placedFrom !== null && placedFrom !== cursor.placedFrom) throw new BadRequest('days does not fit the cursor');
    return cursor;
  }

  function listOrders(params: URLSearchParams, user: User): Response {
    const now = clock();
    const limit = readLimit(params);
    const around = readPositiveInt(params.get('around'), 'around');
    const given = readAsked(params);
    const text = params.get('cursor');
    if (text && around !== null) throw new BadRequest('cannot combine cursor and around');

    const cursor = text ? openCursor(text, given, user, now) : null;
    const asked = cursor?.asked ?? { ...given, sort: given.sort || 'newest' };
    const query = new URLSearchParams({ ...asked });
    const sort = readListSort(query);
    // What the user may see comes from the user every time, and never from the cursor.
    const filters = readFilters(query, user, now, true);
    if (!cursor && filters.branch !== null && filters.branches?.some((branch) => branch !== filters.branch)) {
      return json(403, { error: 'wrong branch' });
    }
    if (cursor) filters.placedFrom = cursor.placedFrom;

    const page =
      around !== null
        ? listAround(db, filters, sort, limit, around)
        : listFrom(db, filters, sort, limit, cursor?.place ?? null, cursor?.back ?? false);
    if (!page) return json(404, { error: 'order not found' });

    const startedAt = cursor?.startedAt ?? now;
    const link = (place: Place | null, back: boolean) =>
      place &&
      seal(secret, {
        shopId: user.shopId,
        asked,
        placedFrom: filters.placedFrom,
        place,
        back,
        madeAt: now,
        startedAt,
      });
    return json(200, { orders: page.orders, next: link(page.next, false), prev: link(page.prev, true) });
  }

  return function handle({ method, url, user }: Request): Response {
    if (!user) return json(401, { error: 'sign in first' });
    const { pathname, searchParams } = new URL(url, 'http://localhost');
    try {
      if (method === 'GET' && pathname === '/orders') {
        return searchParams.get('page') ? listOldPage(searchParams, user) : listOrders(searchParams, user);
      }
    } catch (error) {
      if (error instanceof BadRequest) return json(400, { error: error.message });
      throw error;
    }
    return json(404, { error: 'not found' });
  };
}
