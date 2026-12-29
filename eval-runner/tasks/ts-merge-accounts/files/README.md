# Account store

SQLite storage and account helpers for workspace billing.

- `migrations/` holds the ordered SQL migrations run by `src/migrate.ts`.
- `src/accounts.ts` handles account lookups and writes.
- `src/summary.ts` builds the summary shown on the billing dashboard.
- `docs/account-merge.md` describes the rules for merging duplicate accounts and keeping them unique.

Run the tests with Node 24:

```sh
node --test
```
