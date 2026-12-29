import type { Value } from './db.ts';
import { BadRequest } from './errors.ts';
import type { Sort, Status, User } from './types.ts';

export const DAY_MS = 86_400_000;
export const STATUSES: readonly Status[] = ['open', 'paid', 'shipped', 'cancelled'];
const LEGACY_SORTS: readonly LegacySort[] = ['newest', 'due', 'customer'];
export const SORTS: readonly Sort[] = ['newest', 'due', 'customer', 'work'];

export type LegacySort = Exclude<Sort, 'work'>;

/** Says which orders are in a legacy page-numbered list. */
export interface Filters {
  shopId: string;
  /** Null for the head office. */
  branch: string | null;
  /** Empty when all are wanted. */
  statuses: Status[];
  /** Part of the customer's name or e-mail address. */
  q: string;
  placedFrom: number | null;
}

/** Normalized filters supplied on a cursor-mode request (empty means left out). */
export interface CursorFilters {
  sort: Sort | null;
  statuses: Status[];
  q: string;
  days: number | null;
  branches: string[];
}

/** Active query definition carried across cursor pages. */
export interface ListSpec {
  sort: Sort;
  statuses: Status[];
  q: string;
  days: number | null;
  /** Requested branch filter (never includes the caller's implicit branch). */
  branches: string[];
  /** Timestamp of the request that started the list. */
  startedAt: number;
}

function readStatuses(params: URLSearchParams): Status[] {
  const statuses = (params.get('status') ?? '').split(',').filter(Boolean);
  if (statuses.some((status) => !(STATUSES as readonly string[]).includes(status))) {
    throw new BadRequest('bad status');
  }
  return statuses as Status[];
}

function readDays(params: URLSearchParams): number | null {
  const days = params.get('days');
  if (days && !/^[1-9]\d{0,3}$/.test(days)) throw new BadRequest('bad days');
  return days ? Number(days) : null;
}

export function readFilters(params: URLSearchParams, user: User, now: number): Filters {
  const statuses = readStatuses(params);
  const days = readDays(params);
  return {
    shopId: user.shopId,
    branch: user.branch ?? null,
    statuses,
    q: (params.get('q') ?? '').trim(),
    placedFrom: days !== null ? now - days * DAY_MS : null,
  };
}

export function readSort(params: URLSearchParams): LegacySort {
  const sort = params.get('sort') || 'newest';
  if (!(LEGACY_SORTS as readonly string[]).includes(sort)) throw new BadRequest('bad sort');
  return sort as LegacySort;
}

export function readCursorFilters(params: URLSearchParams): CursorFilters {
  const statuses = [...new Set(readStatuses(params))].sort();
  const days = readDays(params);
  const sortParam = params.get('sort');
  if (sortParam && !(SORTS as readonly string[]).includes(sortParam)) {
    throw new BadRequest('bad sort');
  }
  const branchParam = params.get('branch');
  const branches = branchParam
    ? [...new Set(branchParam.split(',').map((name) => name.trim()).filter(Boolean))].sort()
    : [];
  return {
    sort: (sortParam || null) as Sort | null,
    statuses,
    q: (params.get('q') ?? '').trim(),
    days,
    branches,
  };
}

export function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function buildWhere(
  shopId: string,
  branches: readonly string[] | null,
  statuses: readonly Status[],
  q: string,
  placedFrom: number | null,
): { sql: string; values: Value[] } {
  const parts = ['shop_id = ?', 'deleted_at IS NULL'];
  const values: Value[] = [shopId];
  if (branches !== null) {
    if (branches.length === 1) {
      parts.push('branch = ?');
      values.push(branches[0]);
    } else {
      parts.push(`branch IN (${branches.map(() => '?').join(', ')})`);
      values.push(...branches);
    }
  }
  if (statuses.length) {
    parts.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    values.push(...statuses);
  }
  if (q) {
    parts.push("instr(lower(customer || ' ' || email), lower(?)) > 0");
    values.push(q);
  }
  if (placedFrom !== null) {
    parts.push('placed_at >= ?');
    values.push(placedFrom);
  }
  return { sql: parts.join(' AND '), values };
}

/** The filters as a condition on the table `orders`. */
export function toSql({ shopId, branch, statuses, q, placedFrom }: Filters): { sql: string; values: Value[] } {
  return buildWhere(shopId, branch === null ? null : [branch], statuses, q, placedFrom);
}

/**
 * Returns the SQL condition for a cursor-mode list, scoped to the caller's branch.
 * Returns `null` when the caller's branch cannot see any order matching `spec.branches`.
 */
export function toCursorSql(spec: ListSpec, user: User): { sql: string; values: Value[] } | null {
  const userBranch = user.branch ?? null;
  let effectiveBranches: readonly string[] | null;
  if (userBranch === null) {
    effectiveBranches = spec.branches.length > 0 ? spec.branches : null;
  } else if (spec.branches.length === 0 || spec.branches.includes(userBranch)) {
    effectiveBranches = [userBranch];
  } else {
    return null;
  }
  const placedFrom = spec.days !== null ? spec.startedAt - spec.days * DAY_MS : null;
  return buildWhere(user.shopId, effectiveBranches, spec.statuses, spec.q, placedFrom);
}
