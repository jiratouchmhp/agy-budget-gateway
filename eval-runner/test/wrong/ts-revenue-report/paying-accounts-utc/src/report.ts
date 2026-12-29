import type { DatabaseSync } from 'node:sqlite';
import { MissingRateError } from './errors.ts';
import type { RevenueRow } from './types.ts';

// Paid orders of real accounts, with their value, rate and local payment time.
const PAID = `
  paid AS (
    SELECT
      o.id,
      a.id AS account_id,
      a.region,
      a.utc_offset_minutes AS offset,
      strftime('%Y-%m', o.paid_at, a.utc_offset_minutes || ' minutes') AS month,
      (SELECT COALESCE(SUM(quantity * unit_price_cents), 0) FROM order_items WHERE order_id = o.id) AS cents,
      CASE WHEN o.currency = 'EUR' THEN 1000000 ELSE (
        SELECT eur_micros FROM rates
        WHERE currency = o.currency AND day <= date(o.paid_at, a.utc_offset_minutes || ' minutes')
        ORDER BY day DESC LIMIT 1
      ) END AS rate
    FROM orders o
    JOIN accounts a ON a.id = o.account_id
    WHERE a.is_test = 0 AND o.paid_at IS NOT NULL
  ),
  refunded AS (
    SELECT p.id, p.region, p.rate, f.amount_cents AS cents,
      strftime('%Y-%m', f.refunded_at, p.offset || ' minutes') AS month
    FROM refunds f JOIN paid p ON p.id = f.order_id
  )`;

const MISSING = `WITH ${PAID}
  SELECT id FROM paid WHERE rate IS NULL AND month BETWEEN :from AND :to
  UNION
  SELECT id FROM refunded WHERE rate IS NULL AND month BETWEEN :from AND :to
  ORDER BY id LIMIT 1`;

const REPORT = `WITH RECURSIVE ${PAID},
  months(month) AS (
    SELECT :from WHERE :from <= :to
    UNION ALL
    SELECT strftime('%Y-%m', month || '-01', '+1 month') FROM months WHERE month < :to
  ),
  regions AS (SELECT DISTINCT region FROM accounts WHERE is_test = 0),
  gross AS (
    SELECT month, region, SUM((cents * rate + 500000) / 1000000) AS cents
    FROM paid GROUP BY month, region
  ),
  payers AS (
    SELECT strftime('%Y-%m', o.paid_at) AS month, a.region, COUNT(DISTINCT o.account_id) AS accounts
    FROM orders o JOIN accounts a ON a.id = o.account_id
    WHERE a.is_test = 0 AND o.paid_at IS NOT NULL
    GROUP BY 1, 2
  ),
  back AS (
    SELECT month, region, SUM((cents * rate + 500000) / 1000000) AS cents
    FROM refunded GROUP BY month, region
  ),
  first_paid AS (SELECT account_id, region, MIN(month) AS month FROM paid GROUP BY account_id, region),
  fresh AS (SELECT month, region, COUNT(*) AS accounts FROM first_paid GROUP BY month, region)
  SELECT m.month, r.region,
    COALESCE(g.cents, 0) AS gross,
    COALESCE(b.cents, 0) AS refunds,
    COALESCE(p.accounts, 0) AS paying,
    COALESCE(n.accounts, 0) AS fresh
  FROM months m CROSS JOIN regions r
  LEFT JOIN gross g ON g.month = m.month AND g.region = r.region
  LEFT JOIN payers p ON p.month = m.month AND p.region = r.region
  LEFT JOIN back b ON b.month = m.month AND b.region = r.region
  LEFT JOIN fresh n ON n.month = m.month AND n.region = r.region
  ORDER BY m.month, r.region`;

export function monthlyRevenue(db: DatabaseSync, from: string, to: string): RevenueRow[] {
  const missing = db.prepare(MISSING).get({ from, to });
  if (missing) throw new MissingRateError(Number(missing.id));
  return db
    .prepare(REPORT)
    .all({ from, to })
    .map((row) => ({
      month: String(row.month),
      region: String(row.region),
      grossCents: Number(row.gross),
      refundCents: Number(row.refunds),
      netCents: Number(row.gross) - Number(row.refunds),
      payingAccounts: Number(row.paying),
      newAccounts: Number(row.fresh),
    }));
}
