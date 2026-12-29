import type { DatabaseSync } from 'node:sqlite';
import type { ReportFilter, SalesReport, SalesReportRow } from './types.ts';

export function buildSalesReport(db: DatabaseSync, filter: ReportFilter): SalesReport {
  const hasRegion = filter.region !== undefined;
  const regionClause = hasRegion ? ' AND st.region = ?' : '';
  const params = hasRegion ? [filter.from, filter.to, filter.region] : [filter.from, filter.to];

  const rows = db
    .prepare(
      `SELECT
         st.region AS region,
         COUNT(s.id) AS saleCount,
         SUM(ROUND(s.amount_minor * er.eur_rate)) AS grossMinor,
         0 AS refundMinor
       FROM sales s
       JOIN stores st ON st.id = s.store_id
       JOIN exchange_rates er ON er.currency = s.currency AND er.day = s.sold_at
       WHERE s.status = 'paid'
         AND s.sold_at BETWEEN ? AND ?${regionClause}
       GROUP BY st.region
       ORDER BY st.region ASC`,
    )
    .all(...params);

  const reportRows: SalesReportRow[] = rows.map((row) => {
    const grossMinor = Number(row.grossMinor);
    const refundMinor = Number(row.refundMinor);
    return {
      region: String(row.region),
      currency: 'EUR',
      saleCount: Number(row.saleCount),
      grossMinor,
      refundMinor,
      netMinor: grossMinor - refundMinor,
    };
  });

  return { from: filter.from, to: filter.to, rows: reportRows };
}
