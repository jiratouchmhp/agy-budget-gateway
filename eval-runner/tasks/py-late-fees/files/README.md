# billing

A small in-memory invoicing package with customer accounts, line items, payments, overdue tracking,
and a daily billing cycle.

```python
from datetime import date
from billing import BillingStore, LineItem, PRIVATE, run_daily_cycle

store = BillingStore()
store.add_customer("c1", "Jordan Lee", PRIVATE, "jordan@example.com")
store.create_invoice(
    "inv-1",
    "c1",
    issued_on=date(2026, 4, 1),
    due_date=date(2026, 4, 15),
    items=[LineItem("Monthly service", 12_000)],
)
summary = run_daily_cycle(store, as_of=date(2026, 4, 22))
```

All money amounts are stored in whole USD cents. See `docs/late-fees.md` for the late-fee policy
and `config/fee_schedule.json` for the rate schedule. Run the tests with `python3 -m unittest`.
