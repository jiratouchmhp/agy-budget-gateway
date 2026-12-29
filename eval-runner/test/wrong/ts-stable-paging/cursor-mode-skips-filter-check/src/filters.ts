import type { Value } from './db.ts';
import { BadRequest } from './errors.ts';
import type { Sort, Status, User } from './types.ts';

export type ListSort = Sort | 'work';

const DAY_MS = 86_400_000;
const STATUSES: string[] = ['open', 'paid', 'shipped', 'cancelled'];
const SORTS: string[] = ['newest', 'due', 'customer'];
const LIST_SORTS: string[] = [...SORTS, 'work'];

/** Says which orders are in a list. */
export interface Filters {
  shopId: string;
  /** Null for the head office. */
  branch: string | null;
  /** Empty when all branches are wanted. Kept separate from the caller's own `branch`. */
  branches?: string[];
  /** Empty when all are wanted. */
  statuses: Status[];
  /** Part of the customer's name or e-mail address. */
  q: string;
  placedFrom: number | null;
}

/** The sort and the filters as somebody asked for them. Empty text means left out. */
export interface Asked {
  sort: string;
  status: string;
  q: string;
  days: string;
  branch: string;
}

const splitUnique = (raw: string | null): string[] => [...new Set((raw ?? '').split(',').filter(Boolean))].sort();

/** Reads what was asked for, spelled so that equal wishes have equal texts. */
export function readAsked(params: URLSearchParams): Asked {
  return {
    sort: params.get('sort') ?? '',
    status: splitUnique(params.get('status')).join(','),
    q: (params.get('q') ?? '').trim(),
    days: params.get('days') ?? '',
    branch: splitUnique(params.get('branch')).join(','),
  };
}

export function readFilters(params: URLSearchParams, user: User, now: number, includeBranch = false): Filters {
  const statuses = (params.get('status') ?? '').split(',').filter(Boolean);
  if (statuses.some((status) => !STATUSES.includes(status))) throw new BadRequest('bad status');
  const days = params.get('days');
  if (!includeBranch && days && !/^[1-9]\d{0,3}$/.test(days)) throw new BadRequest('bad days');
  return {
    shopId: user.shopId,
    branch: user.branch ?? null,
    branches: includeBranch ? splitUnique(params.get('branch')) : [],
    statuses: statuses as Status[],
    q: (params.get('q') ?? '').trim(),
    placedFrom: days ? now - Number(days) * DAY_MS : null,
  };
}

export function readSort(params: URLSearchParams): Sort {
  const sort = params.get('sort') || 'newest';
  if (!SORTS.includes(sort)) throw new BadRequest('bad sort');
  return sort as Sort;
}

export function readListSort(params: URLSearchParams): ListSort {
  const sort = params.get('sort') || 'newest';
  if (!LIST_SORTS.includes(sort)) return 'newest';
  return sort as ListSort;
}

/** The filters as a condition on the table `orders`. */
export function toSql({ shopId, branch, branches = [], statuses, q, placedFrom }: Filters): {
  sql: string;
  values: Value[];
} {
  const parts = ['shop_id = ?', 'deleted_at IS NULL'];
  const values: Value[] = [shopId];
  if (branch !== null) {
    parts.push('branch = ?');
    values.push(branch);
  }
  if (branches.length) {
    parts.push(`branch IN (${branches.map(() => '?').join(', ')})`);
    values.push(...branches);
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
