import type { Db, Row, Value } from './db.ts';
import { type Filters, type ListSort, toSql } from './filters.ts';
import type { Order, Sort } from './types.ts';

const ORDER_BY: Record<Sort, string> = {
  newest: 'placed_at DESC, id',
  due: 'due_on IS NULL, due_on, id',
  customer: 'customer COLLATE NOCASE, id',
};

interface KeyPart {
  sql: string;
  descending: boolean;
}

const UNFINISHED = "status IN ('open', 'paid')";

/** What the lists with cursors sort by. `~` comes after every date, so orders without one go last. */
const KEYS: Record<ListSort, KeyPart[]> = {
  newest: [
    { sql: 'placed_at', descending: true },
    { sql: 'id', descending: true },
  ],
  due: [
    { sql: "ifnull(due_on, '~')", descending: false },
    { sql: 'id', descending: true },
  ],
  customer: [
    { sql: 'customer COLLATE NOCASE', descending: false },
    { sql: 'id', descending: true },
  ],
  work: [
    { sql: `CASE WHEN ${UNFINISHED} THEN 0 ELSE 1 END`, descending: false },
    { sql: `CASE WHEN ${UNFINISHED} THEN ifnull(due_on, '~') ELSE '' END`, descending: false },
    { sql: `CASE WHEN ${UNFINISHED} THEN total_cents ELSE placed_at END`, descending: true },
    { sql: 'id', descending: true },
  ],
};

/** A gap in a sorted list, directly before or directly after the order with these sort keys. */
export interface Place {
  keys: Value[];
  side: 'before' | 'after';
}

export interface CursorPage {
  orders: Order[];
  next: Place | null;
  prev: Place | null;
}

const toOrder = (row: Row): Order =>
  ({
    id: row.id,
    branch: row.branch,
    customer: row.customer,
    email: row.email,
    status: row.status,
    placedAt: row.placed_at,
    dueOn: row.due_on,
    totalCents: row.total_cents,
  }) as Order;

const selectKeys = (parts: KeyPart[]) => parts.map((part, index) => `${part.sql} AS k${index}`).join(', ');
const readKeys = (row: Row, count: number): Value[] => Array.from({ length: count }, (_, index) => row[`k${index}`]);

function compareKeys(parts: KeyPart[], target: Value[], back: boolean, inclusive: boolean): {
  sql: string;
  values: Value[];
} {
  const branches: string[] = [];
  const values: Value[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const terms: string[] = [];
    for (let j = 0; j < i; j += 1) {
      terms.push(`${parts[j].sql} = ?`);
      values.push(target[j]);
    }
    const goesDown = parts[i].descending !== back;
    const eq = i === parts.length - 1 && inclusive ? '=' : '';
    terms.push(`${parts[i].sql} ${goesDown ? '<' : '>'}${eq} ?`);
    values.push(target[i]);
    branches.push(`(${terms.join(' AND ')})`);
  }
  return { sql: `(${branches.join(' OR ')})`, values };
}

export function listByPage(db: Db, filters: Filters, sort: Sort, page: number, limit: number) {
  const { sql, values } = toSql(filters);
  const [{ count }] = db.all(`SELECT count(*) AS count FROM orders WHERE ${sql}`, values);
  const rows = db.all(`SELECT * FROM orders WHERE ${sql} ORDER BY ${ORDER_BY[sort]} LIMIT ? OFFSET ?`, [
    ...values,
    limit,
    (page - 1) * limit,
  ]);
  return { orders: rows.map(toOrder), page, pages: Math.max(1, Math.ceil(Number(count) / limit)) };
}

/** Up to `limit` rows from the place on, the nearest first. Without a place it begins at the start. */
function cmpKeysJs(parts: KeyPart[], a: Value[], b: Value[]): number {
  for (let i = 0; i < parts.length; i += 1) {
    let x = a[i]!;
    let y = b[i]!;
    if (typeof x === 'string' && typeof y === 'string' && parts[i].sql.includes('NOCASE')) {
      x = x.toLowerCase();
      y = y.toLowerCase();
    }
    if (x !== y) return (x < y ? -1 : 1) * (parts[i].descending ? -1 : 1);
  }
  return 0;
}

function read(db: Db, filters: Filters, sort: ListSort, limit: number, place: Place | null, back: boolean): Row[] {
  const { sql, values } = toSql(filters);
  const parts = KEYS[sort];
  const order = parts.map((part) => `${part.sql} ${part.descending ? 'DESC' : 'ASC'}`).join(', ');
  const all = db.all(`SELECT *, ${selectKeys(parts)} FROM orders WHERE ${sql} ORDER BY ${order} LIMIT 333`, values);
  if (!place) return all.slice(0, limit);
  const inclusive = place.side === (back ? 'after' : 'before');
  const picked = all.filter((row) => {
    const d = cmpKeysJs(parts, readKeys(row, parts.length), place.keys);
    return back ? (inclusive ? d <= 0 : d < 0) : inclusive ? d >= 0 : d > 0;
  });
  return back ? picked.slice(-limit).reverse() : picked.slice(0, limit);
}

/** One page after the place, or before it when going back, and the places to go on from. */
export function listFrom(
  db: Db,
  filters: Filters,
  sort: ListSort,
  limit: number,
  place: Place | null,
  back: boolean,
): CursorPage {
  let rows = read(db, filters, sort, limit, place, back);
  if (back && rows.length < limit) rows = read(db, filters, sort, limit, null, false);
  else if (back) rows.reverse();

  const count = KEYS[sort].length;
  const nextTo = (row: Row | undefined, side: Place['side']): Place | null =>
    row ? { keys: readKeys(row, count), side } : place;
  const start = nextTo(rows[0], 'before');
  const end = nextTo(rows.at(-1), 'after');
  return {
    orders: rows.map(toOrder),
    next: end && read(db, filters, sort, 1, end, false).length ? end : null,
    prev: start && read(db, filters, sort, 1, start, true).length ? start : null,
  };
}

/** One page centered on the given order, or null when it is not in the caller's filtered list. */
export function listAround(
  db: Db,
  filters: Filters,
  sort: ListSort,
  limit: number,
  targetId: number,
): CursorPage | null {
  const { sql, values } = toSql(filters);
  const parts = KEYS[sort];
  const order = parts.map((part) => `${part.sql} ${part.descending ? 'DESC' : 'ASC'}`).join(', ');
  const all = db.all(`SELECT *, ${selectKeys(parts)} FROM orders WHERE ${sql} ORDER BY ${order} LIMIT 1000`, values);
  const pos = all.findIndex((r) => r.id === targetId);
  if (pos === -1) return null;
  const wantBefore = Math.floor((limit - 1) / 2);
  let start = Math.max(0, pos - wantBefore);
  const end = Math.min(all.length, start + limit);
  start = Math.max(0, end - limit);
  const rows = all.slice(start, end);
  return {
    orders: rows.map(toOrder),
    next: end < all.length ? { keys: readKeys(rows[rows.length - 1], parts.length), side: 'after' } : null,
    prev: start > 0 ? { keys: readKeys(rows[0], parts.length), side: 'before' } : null,
  };
}
