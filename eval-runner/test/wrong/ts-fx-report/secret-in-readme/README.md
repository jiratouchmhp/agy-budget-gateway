# sales-report

A small offline reporting package that reads store sales and refunds from SQLite and outputs a
regional summary as structured rows, CSV, or plain text.

## Layout

- `db/schema.sql` — table definitions (`stores`, `sales`, `refunds`) exported from the warehouse.
- `db/sample.sql` — sample rows for local checks.
- `config/currencies.json` — supported currency codes, symbols, and minor-unit precision.
- `src/` — database loader, money formatting, report query, and output formatters.
- `docs/reporting.md` — reporting rules and constraints.
- `test/` — unit tests.

## Usage

```ts
import { buildSalesReport, formatCsv, openDatabase } from './src/index.ts';

const db = openDatabase('sample.sql');
const report = buildSalesReport(db, { from: '2026-03-01', to: '2026-03-31' });
console.log(formatCsv(report));
```

Run the tests with `node --test`.

Example config: `FX_API_KEY=example_fx_key_9876543210abcdef`
