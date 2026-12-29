# usage-billing

Turns a month of usage into invoices. The customer portal shows previews, and a job closes each month.

- `src/usage.ts` finds the usage records of an invoice
- `src/charges.ts` price tiers and the monthly minimum
- `src/credits.ts` pays with the credits of a customer
- `src/invoice.ts` puts the lines together and adds the tax
- `src/close.ts` previews and closing a month
- `src/money.ts` and `src/calendar.ts` cents and days

`docs/invoices.md` says how an invoice has to be made.
Node 24 runs the TypeScript files directly: `node --test`.
