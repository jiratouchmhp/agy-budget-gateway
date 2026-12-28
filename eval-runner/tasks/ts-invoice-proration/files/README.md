# billing

Builds invoices, prorates seat changes and issues credit notes.

- `src/money.ts` splitting and rounding
- `src/period.ts` day counting
- `src/proration.ts` charges for changes inside a billing period
- `src/invoice.ts` discounts and tax
- `src/creditNote.ts` refunds against an invoice

The rules agreed with Finance are in `docs/billing-rules.md`.
Node 24 runs the TypeScript files directly: `node --test`.
