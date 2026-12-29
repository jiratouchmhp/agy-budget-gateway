import type { Db, Value } from './db.ts';
import type { Order } from './types.ts';

type NewOrder = Omit<Order, 'id'>;

const COLUMNS: Record<keyof NewOrder, string> = {
  branch: 'branch',
  customer: 'customer',
  email: 'email',
  status: 'status',
  placedAt: 'placed_at',
  dueOn: 'due_on',
  totalCents: 'total_cents',
};
const FIELDS = Object.keys(COLUMNS) as (keyof NewOrder)[];

/** Returns the id of the new order. */
export function addOrder(db: Db, shopId: string, order: NewOrder): number {
  const columns = FIELDS.map((field) => COLUMNS[field]).join(', ');
  const marks = FIELDS.map(() => '?').join(', ');
  return db.run(`INSERT INTO orders (shop_id, ${columns}) VALUES (?, ${marks})`, [shopId, ...FIELDS.map((f) => order[f])]);
}

export function updateOrder(db: Db, id: number, changes: Partial<NewOrder>): void {
  const fields = FIELDS.filter((field) => changes[field] !== undefined);
  if (fields.length === 0) return;
  const set = fields.map((field) => `${COLUMNS[field]} = ?`).join(', ');
  db.run(`UPDATE orders SET ${set} WHERE id = ?`, [...fields.map((f) => changes[f] as Value), id]);
}

/** The row stays in the table, because the bookkeeping still needs it. */
export function deleteOrder(db: Db, id: number, now: number): void {
  db.run('UPDATE orders SET deleted_at = ? WHERE id = ?', [now, id]);
}
