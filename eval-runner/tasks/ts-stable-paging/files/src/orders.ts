import type { Db, Row } from './db.ts';
import { type Filters, toSql } from './filters.ts';
import type { Order, Sort } from './types.ts';

const ORDER_BY: Record<Sort, string> = {
  newest: 'placed_at DESC, id',
  due: 'due_on IS NULL, due_on, id',
  customer: 'customer COLLATE NOCASE, id',
};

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
