# approvals

Purchase requests, and who has to agree before money is spent.

- `src/approvals.ts` everything people can do with a request
- `src/totals.ts` approved amounts per month, for the limits and for the monthly report
- `src/reminders.ts` the list for the reminder mails, runs every morning
- `src/store.ts` one JSON file with all data

The rules are in `docs/approvals.md`. Node 24 runs the TypeScript files directly: `node --test`.
