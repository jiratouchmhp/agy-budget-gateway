# refunds

Posts approved customer refunds from the local store into the internal ledger. A scheduled job calls
`book_refunds` every few minutes.

- `docs/refunds.md` — rules for reconciliation, units, batching, retries, and sessions
- `refunds/store.py` — local refund request store, per-run limits, and checkpoint
- `refunds/book.py` — `book_refunds` entry point
- `ledgerkit/` — internal ledger SDK (copied from the ledger team)

Run the tests with `python3 -m unittest`.
