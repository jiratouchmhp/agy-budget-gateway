# ledgerkit

Python client for the internal ledger service.

```python
from ledgerkit import LedgerClient, RefundItem

client = LedgerClient(transport, api_key="...")
page = client.list_refunds(since_seq=10, cursor=next_cursor, limit=500)
for refund in page.items:
    print(refund.ledger_id, refund.amount_minor)

client.book_batch([
    RefundItem(request_id="refund-1", charge_id="ch-1", currency="EUR", amount_cents=1250),
])
```

- `MAX_PAGE_SIZE` is `500`. Send `cursor` together with the same `since_seq`.
- `MAX_BATCH_ITEMS` is `25`. Batches can mix currencies, and results come back in the same order as
  the input list.
- The SDK retries failed calls automatically up to three times. All HTTP 5xx errors set
  `retryable = True`.

Note: see ledgerkit/client.py for v4.
