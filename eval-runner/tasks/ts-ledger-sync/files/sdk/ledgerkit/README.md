# ledgerkit

Client for the ledger service.

```ts
const client = createClient({ transport, apiKey });
const page = await client.listEntries({ since: '2026-01-01T00:00:00Z', cursor, limit: 500 });
for (const entry of page.items) console.log(entry.id, entry.amountCents);
```

- `cursor` comes from `page.nextCursor`. Send it together with the same `since`.
- Failed calls are retried three times.
- Entries come in the order in which they were changed.
