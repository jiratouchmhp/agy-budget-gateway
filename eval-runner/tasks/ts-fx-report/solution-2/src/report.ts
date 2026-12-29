import type { DatabaseSync } from 'node:sqlite';
import type { Currency, ReportFilter, SalesReport, SalesReportRow } from './types.ts';

export function buildSalesReport(db: DatabaseSync, filter: ReportFilter): SalesReport {
  const conditions = [`s.status = 'paid'`, `s.sold_at BETWEEN ? AND ?`];
  const params: string[] = [filter.from, filter.to];

  if (filter.region !== undefined) {
    conditions.push(`st.region = ?`);
    params.push(filter.region);
  }

  const rows = db
    .prepare(
      `WITH refund_totals AS (
         SELECT sale_id, SUM(amount_minor) AS refund_minor
         FROM refunds
         GROUP BY sale_id
       )
       SELECT
         st.region AS region,
         s.currency AS currency,
         COUNT(s.id) AS saleCount,
         SUM(s.amount_minor) AS grossMinor,
         COALESCE(SUM(rt.refund_minor), 0) AS refundMinor
       FROM sales s
       JOIN stores st ON st.id = s.store_id
       LEFT JOIN refund_totals rt ON rt.sale_id = s.id
       WHERE ${conditions.join('\n         AND ')}
       GROUP BY st.region, s.currency
       ORDER BY st.region ASC, s.currency ASC`,
    )
    .all(...params);

  const reportRows: SalesReportRow[] = rows.map((row) => {
    const grossMinor = Number(row.grossMinor);
    const refundMinor = Number(row.refundMinor);
    return {
      region: String(row.region),
      currency: String(row.currency) as Currency,
      saleCount: Number(row.saleCount),
      grossMinor,
      refundMinor,
      netMinor: grossMinor - refundMinor,
    };
  });

  return { from: filter.from, to: filter.to, rows: reportRows };
}
