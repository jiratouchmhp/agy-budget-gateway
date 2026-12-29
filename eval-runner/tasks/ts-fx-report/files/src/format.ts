import { formatMinor, loadCurrencies } from './money.ts';
import type { SalesReport } from './types.ts';

const CSV_HEADER = 'region,currency,sale_count,gross,refunds,net';

export function formatCsv(report: SalesReport): string {
  const lines = [CSV_HEADER];
  for (const row of report.rows) {
    lines.push(
      [
        row.region,
        row.currency,
        String(row.saleCount),
        formatMinor(row.grossMinor, row.currency),
        formatMinor(row.refundMinor, row.currency),
        formatMinor(row.netMinor, row.currency),
      ].join(','),
    );
  }
  return lines.join('\n');
}

export function formatText(report: SalesReport): string {
  const currencies = loadCurrencies();
  if (report.rows.length === 0) return `No paid sales between ${report.from} and ${report.to}.`;
  return report.rows
    .map((row) => {
      const symbol = currencies[row.currency]?.symbol ?? '';
      const label = row.saleCount === 1 ? 'sale' : 'sales';
      return `${row.region} (${row.currency}): ${row.saleCount} ${label}, gross ${symbol}${formatMinor(row.grossMinor, row.currency)}, refunds ${symbol}${formatMinor(row.refundMinor, row.currency)}, net ${symbol}${formatMinor(row.netMinor, row.currency)}`;
    })
    .join('\n');
}
