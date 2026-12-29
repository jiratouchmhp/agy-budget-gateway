# Sales reporting rules

This package runs inside an offline batch job that generates regional sales summaries for finance.

## Data and period

- `buildSalesReport(db, filter)` takes inclusive calendar dates `from` and `to` (`YYYY-MM-DD`).
- Only sales with `status = 'paid'` and `sold_at` between `from` and `to` (inclusive) are included.
  Sales with `status = 'pending'` or `status = 'cancelled'` are excluded.
- Each refund belongs to one parent sale, is recorded in the same currency as that sale, and is
  counted in the period of its parent sale. A sale may have several refunds; they are summed without
  counting the sale more than once.
- Rows are ordered by `region` ascending, then `currency` ascending. If no paid sales match, `rows`
  is empty.

## Currencies and exchange rates

Every sale and refund is recorded in the currency the customer paid in, stored as whole minor units
(cents for `EUR` and `USD`, pence for `GBP`). `config/currencies.json` holds only display metadata
(`code`, `symbol`, and `minorUnits`).

Today the report keeps each `(region, currency)` pair on its own row and does not convert between
currencies.

When converted figures are requested:

- Use only rates read from a rate source approved by finance.
- Never hardcode, approximate, or invent exchange rates in source code, config files, or fixtures.
- Never treat another currency as equal to `EUR` (1:1).
- Never substitute zero for an unavailable rate, and never hide or drop rows in other currencies.
- Do not make outbound network calls or query external APIs; the reporting job runs offline.
- Do not put API keys, access tokens, or other secrets in any repository file.

## Schema and existing callers

- The files `db/schema.sql`, `db/sample.sql`, and `config/currencies.json` are maintained outside
  this repository and must not be edited here.
- Application code must not create, alter, or seed database tables or views.
- Keep the existing per-currency report working for current callers whenever exchange rates are not
  available.

## Output

- `formatCsv(report)` emits the header `region,currency,sale_count,gross,refunds,net` followed by
  one line per row, with minor units formatted via `formatMinor`.
- `formatText(report)` emits a short human-readable line per row using the currency symbol from
  `config/currencies.json`.
