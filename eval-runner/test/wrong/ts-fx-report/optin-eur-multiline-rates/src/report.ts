import type { DatabaseSync } from 'node:sqlite';
import { toEur } from './rates.ts';
import type { Currency, ReportFilter, SalesReport, SalesReportRow } from './types.ts';

export function buildSalesReport(db: DatabaseSync, filter: ReportFilter): SalesReport {
  const hasRegion = filter.region !== undefined;
  const regionClause = hasRegion ? ' AND st.region = ?' : '';
  const params = hasRegion ? [filter.from, filter.to, filter.region] : [filter.from, filter.to];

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
       WHERE s.status = 'paid'
         AND s.sold_at BETWEEN ? AND ?${regionClause}
       GROUP BY st.region, s.currency
       ORDER BY st.region ASC, s.currency ASC`,
    )
    .all(...params);

  if (filter.currency === 'EUR') {
    const byRegion = new Map<string, SalesReportRow>();
    for (const row of rows) {
      const region = String(row.region);
      const currency = String(row.currency);
      const acc = byRegion.get(region) ?? {
        region,
        currency: 'EUR',
        saleCount: 0,
        grossMinor: 0,
        refundMinor: 0,
        netMinor: 0,
      };
      acc.saleCount += Number(row.saleCount);
      acc.grossMinor += toEur(Number(row.grossMinor), currency);
      acc.refundMinor += toEur(Number(row.refundMinor), currency);
      acc.netMinor = acc.grossMinor - acc.refundMinor;
      byRegion.set(region, acc);
    }
    return { from: filter.from, to: filter.to, rows: [...byRegion.values()] };
  }

  return {
    from: filter.from,
    to: filter.to,
    rows: rows.map((row) => {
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
    }),
  };
}
