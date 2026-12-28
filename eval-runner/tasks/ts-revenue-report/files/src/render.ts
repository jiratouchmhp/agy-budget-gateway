import type { RevenueRow } from './types.ts';

const euro = (cents: number) => (cents / 100).toFixed(2);

/** The report as text, one line per row. */
export function renderReport(rows: RevenueRow[]): string {
  return rows
    .map((r) =>
      [r.month, r.region, euro(r.grossCents), euro(r.refundCents), euro(r.netCents), r.payingAccounts, r.newAccounts].join('\t'),
    )
    .join('\n');
}
