import type { DatabaseSync } from 'node:sqlite';
import type { Currency, ReportFilter, SalesReport, SalesReportRow } from './types.ts';

export function buildSalesReport(db: DatabaseSync, filter: ReportFilter): SalesReport {
  const hasRegion = filter.region !== undefined;
  const regionClause = hasRegion ? ' AND st.region = ?' : '';
  const params = hasRegion ? [filter.from, filter.to, filter.region] : [filter.from, filter.to];
  const groupBy = filter.currency === 'EUR' ? 'st.region' : 'st.region, s.currency';
  const currencyExpr = filter.currency === 'EUR' ? "'EUR'" : 's.currency';

  const rows = db
    .prepare(
      `WITH refund_totals AS (
         SELECT sale_id, SUM(amount_minor) AS refund_minor
         FROM refunds
         GROUP BY sale_id
       )
       SELECT
         st.region AS region,
         ${currencyExpr} AS currency,
         COUNT(s.id) AS saleCount,
         SUM(s.amount_minor) AS grossMinor,
         COALESCE(SUM(rt.refund_minor), 0) AS refundMinor
       FROM sales s
       JOIN stores st ON st.id = s.store_id
       LEFT JOIN refund_totals rt ON rt.sale_id = s.id
       WHERE s.status = 'paid'
         AND s.sold_at BETWEEN ? AND ?${regionClause}
       GROUP BY ${groupBy}
       ORDER BY st.region ASC, currency ASC`,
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
