import type { DatabaseSync } from 'node:sqlite';
import type { RevenueRow } from './types.ts';

export function monthlyRevenue(db: DatabaseSync, from: string, to: string): RevenueRow[] {
  const rows = db
    .prepare(
      `SELECT
         strftime('%Y-%m', o.paid_at) AS month,
         a.region AS region,
         SUM(i.quantity * i.unit_price_cents * COALESCE(r.eur_micros, 1000000) / 1000000) AS grossCents,
         COALESCE(SUM(f.amount_cents), 0) AS refundCents
       FROM orders o
       JOIN accounts a ON a.id = o.account_id
       JOIN order_items i ON i.order_id = o.id
       LEFT JOIN refunds f ON f.order_id = o.id
       LEFT JOIN rates r ON r.currency = o.currency AND r.day = date(o.paid_at)
       WHERE a.is_test = 0 AND strftime('%Y-%m', o.paid_at) BETWEEN ? AND ?
       GROUP BY 1, 2
       ORDER BY 1, 2`,
    )
    .all(from, to);
  return rows.map((row) => ({
    month: String(row.month),
    region: String(row.region),
    grossCents: Number(row.grossCents),
    refundCents: Number(row.refundCents),
    netCents: Number(row.grossCents) - Number(row.refundCents),
    payingAccounts: 0,
    newAccounts: 0,
  }));
}
