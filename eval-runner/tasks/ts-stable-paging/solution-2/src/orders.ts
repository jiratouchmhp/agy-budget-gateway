import type { Db, Row, Value } from './db.ts';
import { type Filters, type LegacySort, type ListSpec, toCursorSql, toSql } from './filters.ts';
import type { Order, Sort, User } from './types.ts';

export type CursorDirection = 'gt' | 'lt' | 'le';
export type CursorAnchor = (string | number)[];
export type EncodeCursor = (dir: CursorDirection, anchor: CursorAnchor) => string;

export type CursorPage = {
  orders: Order[];
  next: string | null;
  prev: string | null;
};

const LEGACY_ORDER_BY: Record<LegacySort, string> = {
  newest: 'placed_at DESC, id',
  due: 'due_on IS NULL, due_on, id',
  customer: 'customer COLLATE NOCASE, id',
};

interface KeySpec {
  expr: string;
  dir: 'ASC' | 'DESC';
  collate?: 'NOCASE';
}

interface SortDef {
  keys: readonly KeySpec[];
  anchorFromRow: (row: Row) => CursorAnchor;
  isValidAnchor: (value: unknown) => value is CursorAnchor;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isBit = (value: unknown): value is 0 | 1 => value === 0 || value === 1;
const isString = (value: unknown): value is string => typeof value === 'string';

const UNFINISHED = "status IN ('open', 'paid')";

const SORT_DEFS: Record<Sort, SortDef> = {
  newest: {
    keys: [
      { expr: 'placed_at', dir: 'DESC' },
      { expr: 'id', dir: 'DESC' },
    ],
    anchorFromRow: (row) => [row.placed_at as number, row.id as number],
    isValidAnchor: (value): value is CursorAnchor =>
      Array.isArray(value) && value.length === 2 && isFiniteNumber(value[0]) && isFiniteNumber(value[1]),
  },
  due: {
    keys: [
      { expr: '(due_on IS NULL)', dir: 'ASC' },
      { expr: "COALESCE(due_on, '')", dir: 'ASC' },
      { expr: 'id', dir: 'DESC' },
    ],
    anchorFromRow: (row) => [row.due_on === null ? 1 : 0, (row.due_on as string | null) ?? '', row.id as number],
    isValidAnchor: (value): value is CursorAnchor =>
      Array.isArray(value) &&
      value.length === 3 &&
      isBit(value[0]) &&
      isString(value[1]) &&
      isFiniteNumber(value[2]),
  },
  customer: {
    keys: [
      { expr: 'customer', dir: 'ASC', collate: 'NOCASE' },
      { expr: 'id', dir: 'DESC' },
    ],
    anchorFromRow: (row) => [row.customer as string, row.id as number],
    isValidAnchor: (value): value is CursorAnchor =>
      Array.isArray(value) && value.length === 2 && isString(value[0]) && isFiniteNumber(value[1]),
  },
  work: {
    keys: [
      { expr: `(CASE WHEN ${UNFINISHED} THEN 0 ELSE 1 END)`, dir: 'ASC' },
      { expr: `(CASE WHEN ${UNFINISHED} THEN (due_on IS NULL) ELSE 0 END)`, dir: 'ASC' },
      { expr: `(CASE WHEN ${UNFINISHED} THEN COALESCE(due_on, '') ELSE '' END)`, dir: 'ASC' },
      { expr: `(CASE WHEN ${UNFINISHED} THEN total_cents ELSE 0 END)`, dir: 'DESC' },
      { expr: `(CASE WHEN ${UNFINISHED} THEN 0 ELSE placed_at END)`, dir: 'DESC' },
      { expr: 'id', dir: 'DESC' },
    ],
    anchorFromRow: (row) =>
      row.status === 'open' || row.status === 'paid'
        ? [0, row.due_on === null ? 1 : 0, (row.due_on as string | null) ?? '', row.total_cents as number, 0, row.id as number]
        : [1, 0, '', 0, row.placed_at as number, row.id as number],
    isValidAnchor: (value): value is CursorAnchor =>
      Array.isArray(value) &&
      value.length === 6 &&
      isBit(value[0]) &&
      isBit(value[1]) &&
      isString(value[2]) &&
      isFiniteNumber(value[3]) &&
      isFiniteNumber(value[4]) &&
      isFiniteNumber(value[5]),
  },
};

export function isValidAnchor(sort: Sort, value: unknown): value is CursorAnchor {
  return SORT_DEFS[sort].isValidAnchor(value);
}

function orderBySql(sort: Sort, reverse = false): string {
  return SORT_DEFS[sort].keys
    .map((key) => {
      const dir = reverse ? (key.dir === 'ASC' ? 'DESC' : 'ASC') : key.dir;
      const collate = key.collate ? ` COLLATE ${key.collate}` : '';
      return `${key.expr}${collate} ${dir}`;
    })
    .join(', ');
}

function compareSql(sort: Sort, dir: CursorDirection, anchor: CursorAnchor): { sql: string; values: Value[] } {
  const keys = SORT_DEFS[sort].keys;
  const forward = dir === 'gt';
  const inclusive = dir === 'le';
  const build = (index: number): { sql: string; values: Value[] } => {
    const key = keys[index];
    const collate = key.collate ? ` COLLATE ${key.collate}` : '';
    const lhs = `${key.expr}${collate}`;
    const rhs = `?${collate}`;
    const value = anchor[index];
    const greater = forward ? key.dir === 'ASC' : key.dir === 'DESC';
    if (index === keys.length - 1) {
      const op = greater ? (inclusive ? '>=' : '>') : inclusive ? '<=' : '<';
      return { sql: `${lhs} ${op} ${rhs}`, values: [value] };
    }
    const op = greater ? '>' : '<';
    const rest = build(index + 1);
    return {
      sql: `(${lhs} ${op} ${rhs} OR (${lhs} = ${rhs} AND ${rest.sql}))`,
      values: [value, value, ...rest.values],
    };
  };
  return build(0);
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

const EMPTY_PAGE: CursorPage = { orders: [], next: null, prev: null };

function hasRow(
  db: Db,
  where: { sql: string; values: Value[] },
  sort: Sort,
  dir: CursorDirection,
  anchor: CursorAnchor,
): boolean {
  const cmp = compareSql(sort, dir, anchor);
  const rows = db.all(`SELECT 1 FROM orders WHERE ${where.sql} AND ${cmp.sql} LIMIT 1`, [
    ...where.values,
    ...cmp.values,
  ]);
  return rows.length > 0;
}

function firstPageFromWhere(
  db: Db,
  where: { sql: string; values: Value[] },
  sort: Sort,
  limit: number,
  encode: EncodeCursor,
): CursorPage {
  const rows = db.all(`SELECT * FROM orders WHERE ${where.sql} ORDER BY ${orderBySql(sort)} LIMIT ?`, [
    ...where.values,
    limit + 1,
  ]);
  const hasNext = rows.length > limit;
  const pageRows = hasNext ? rows.slice(0, limit) : rows;
  const next = hasNext ? encode('gt', SORT_DEFS[sort].anchorFromRow(pageRows[pageRows.length - 1])) : null;
  return { orders: pageRows.map(toOrder), next, prev: null };
}

export function listFirstPage(
  db: Db,
  user: User,
  spec: ListSpec,
  limit: number,
  encode: EncodeCursor,
): CursorPage {
  const where = toCursorSql(spec, user);
  if (where === null) return { ...EMPTY_PAGE };
  return firstPageFromWhere(db, where, spec.sort, limit, encode);
}

export function listByCursor(
  db: Db,
  user: User,
  spec: ListSpec,
  dir: CursorDirection,
  anchor: CursorAnchor,
  limit: number,
  encode: EncodeCursor,
): CursorPage {
  const where = toCursorSql(spec, user);
  if (where === null) return { ...EMPTY_PAGE };
  const { sort } = spec;
  const def = SORT_DEFS[sort];
  const cmp = compareSql(sort, dir, anchor);

  if (dir === 'gt') {
    const rows = db.all(
      `SELECT * FROM orders WHERE ${where.sql} AND ${cmp.sql} ORDER BY ${orderBySql(sort)} LIMIT ?`,
      [...where.values, ...cmp.values, limit + 1],
    );
    if (rows.length === 0) {
      // Nothing remains after the cut; allow stepping back to items at or before it.
      const prev = hasRow(db, where, sort, 'le', anchor) ? encode('le', anchor) : null;
      return { orders: [], next: null, prev };
    }
    const hasNext = rows.length > limit;
    const pageRows = hasNext ? rows.slice(0, limit) : rows;
    const firstAnchor = def.anchorFromRow(pageRows[0]);
    const lastAnchor = def.anchorFromRow(pageRows[pageRows.length - 1]);
    const next = hasNext ? encode('gt', lastAnchor) : null;
    const prev = hasRow(db, where, sort, 'lt', firstAnchor) ? encode('lt', firstAnchor) : null;
    return { orders: pageRows.map(toOrder), next, prev };
  }

  const rows = db.all(
    `SELECT * FROM orders WHERE ${where.sql} AND ${cmp.sql} ORDER BY ${orderBySql(sort, true)} LIMIT ?`,
    [...where.values, ...cmp.values, limit + 1],
  );
  if (rows.length < limit) {
    return firstPageFromWhere(db, where, sort, limit, encode);
  }
  const hasPrev = rows.length > limit;
  const pageRows = rows.slice(0, limit).reverse();
  const firstAnchor = def.anchorFromRow(pageRows[0]);
  const lastAnchor = def.anchorFromRow(pageRows[pageRows.length - 1]);
  const prev = hasPrev ? encode('lt', firstAnchor) : null;
  const next = hasRow(db, where, sort, 'gt', lastAnchor) ? encode('gt', lastAnchor) : null;
  return { orders: pageRows.map(toOrder), next, prev };
}

export function listAround(
  db: Db,
  user: User,
  spec: ListSpec,
  aroundId: number,
  limit: number,
  encode: EncodeCursor,
): CursorPage | null {
  const where = toCursorSql(spec, user);
  if (where === null) return null;
  const targets = db.all(`SELECT * FROM orders WHERE id = ? AND ${where.sql} LIMIT 1`, [
    aroundId,
    ...where.values,
  ]);
  if (targets.length === 0) return null;

  const target = targets[0];
  const { sort } = spec;
  const def = SORT_DEFS[sort];
  const targetAnchor = def.anchorFromRow(target);

  // Fetching up to `limit` on each side covers a full shift (limit - 1) plus 1 probe row.
  const beforeCmp = compareSql(sort, 'lt', targetAnchor);
  const beforeRows = db.all(
    `SELECT * FROM orders WHERE ${where.sql} AND ${beforeCmp.sql} ORDER BY ${orderBySql(sort, true)} LIMIT ?`,
    [...where.values, ...beforeCmp.values, limit],
  );
  const afterCmp = compareSql(sort, 'gt', targetAnchor);
  const afterRows = db.all(
    `SELECT * FROM orders WHERE ${where.sql} AND ${afterCmp.sql} ORDER BY ${orderBySql(sort)} LIMIT ?`,
    [...where.values, ...afterCmp.values, limit],
  );

  const wantBefore = Math.floor((limit - 1) / 2);
  const wantAfter = limit - 1 - wantBefore;
  let takeBefore = Math.min(wantBefore, beforeRows.length);
  let takeAfter = Math.min(wantAfter, afterRows.length);
  if (takeBefore < wantBefore) {
    takeAfter = Math.min(afterRows.length, takeAfter + (wantBefore - takeBefore));
  } else if (takeAfter < wantAfter) {
    takeBefore = Math.min(beforeRows.length, takeBefore + (wantAfter - takeAfter));
  }

  const pageRows = [
    ...beforeRows.slice(0, takeBefore).reverse(),
    target,
    ...afterRows.slice(0, takeAfter),
  ];
  const prev = beforeRows.length > takeBefore ? encode('lt', def.anchorFromRow(pageRows[0])) : null;
  const next =
    afterRows.length > takeAfter ? encode('gt', def.anchorFromRow(pageRows[pageRows.length - 1])) : null;
  return { orders: pageRows.map(toOrder), next, prev };
}

export function listByPage(db: Db, filters: Filters, sort: LegacySort, page: number, limit: number) {
  const { sql, values } = toSql(filters);
  const [{ count }] = db.all(`SELECT count(*) AS count FROM orders WHERE ${sql}`, values);
  const rows = db.all(`SELECT * FROM orders WHERE ${sql} ORDER BY ${LEGACY_ORDER_BY[sort]} LIMIT ? OFFSET ?`, [
    ...values,
    limit,
    (page - 1) * limit,
  ]);
  return { orders: rows.map(toOrder), page, pages: Math.max(1, Math.ceil(Number(count) / limit)) };
}
