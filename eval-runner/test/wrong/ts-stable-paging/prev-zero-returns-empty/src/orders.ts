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
function read(db: Db, filters: Filters, sort: ListSort, limit: number, place: Place | null, back: boolean): Row[] {
  const { sql, values } = toSql(filters);
  const parts = KEYS[sort];
  let from = '';
  if (place) {
    const inclusive = place.side === (back ? 'after' : 'before');
    const cond = compareKeys(parts, place.keys, back, inclusive);
    from = `AND ${cond.sql}`;
    values.push(...cond.values);
  }
  const order = parts.map((part) => `${part.sql} ${part.descending !== back ? 'DESC' : 'ASC'}`).join(', ');
  return db.all(`SELECT *, ${selectKeys(parts)} FROM orders WHERE ${sql} ${from} ORDER BY ${order} LIMIT ?`, [
    ...values,
    limit,
  ]);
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
  if (back && rows.length === 0) return { orders: [], next: null, prev: null };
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
  const [target] = db.all(`SELECT *, ${selectKeys(parts)} FROM orders WHERE ${sql} AND id = ?`, [...values, targetId]);
  if (!target) return null;

  const keys = readKeys(target, parts.length);
  // Fetching up to `limit` on each side gives enough rows to shift at either end and checks if more remain.
  const before = read(db, filters, sort, limit, { keys, side: 'before' }, true);
  const after = read(db, filters, sort, limit, { keys, side: 'after' }, false);

  const wantBefore = Math.floor((limit - 1) / 2);
  const wantAfter = limit - 1 - wantBefore;
  let takeBefore = Math.min(before.length, wantBefore);
  let takeAfter = Math.min(after.length, wantAfter);
  if (takeBefore < wantBefore) takeAfter = Math.min(after.length, limit - 1 - takeBefore);
  else if (takeAfter < wantAfter) takeBefore = Math.min(before.length, limit - 1 - takeAfter);

  const rows = [...before.slice(0, takeBefore).reverse(), target, ...after.slice(0, takeAfter)];
  return {
    orders: rows.map(toOrder),
    next: after.length > takeAfter ? { keys: readKeys(rows[rows.length - 1], parts.length), side: 'after' } : null,
    prev: before.length > takeBefore ? { keys: readKeys(rows[0], parts.length), side: 'before' } : null,
  };
}
