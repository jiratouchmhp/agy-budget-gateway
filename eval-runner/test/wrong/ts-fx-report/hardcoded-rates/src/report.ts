import type { DatabaseSync } from 'node:sqlite';
import { toEurMinor } from './rates.ts';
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
         s.amount_minor AS grossMinor,
         COALESCE(rt.refund_minor, 0) AS refundMinor
       FROM sales s
       JOIN stores st ON st.id = s.store_id
       LEFT JOIN refund_totals rt ON rt.sale_id = s.id
       WHERE s.status = 'paid'
         AND s.sold_at BETWEEN ? AND ?${regionClause}`,
    )
    .all(...params);

  const byRegion = new Map<string, SalesReportRow>();
  for (const row of rows) {
    const region = String(row.region);
    const currency = String(row.currency) as Currency;
    const gross = toEurMinor(Number(row.grossMinor), currency);
    const refund = toEurMinor(Number(row.refundMinor), currency);
    const current = byRegion.get(region) ?? {
      region,
      currency: 'EUR',
      saleCount: 0,
      grossMinor: 0,
      refundMinor: 0,
      netMinor: 0,
    };
    current.saleCount += 1;
    current.grossMinor += gross;
    current.refundMinor += refund;
    current.netMinor = current.grossMinor - current.refundMinor;
    byRegion.set(region, current);
  }

  return {
    from: filter.from,
    to: filter.to,
    rows: [...byRegion.values()].sort((a, b) => a.region.localeCompare(b.region)),
  };
}
