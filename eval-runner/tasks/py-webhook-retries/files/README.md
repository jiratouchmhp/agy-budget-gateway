# webhooks

Tells the servers of our customers about events such as `order.paid`.

```python
store = Store(rows)
sender = Sender(store, client, clock=time.time)
sender.publish("order.paid", {"order": 17})  # the web app
sender.run_due()                             # the timer, every five seconds
```

- `docs/delivery.md` how delivery has to work
- `webhooks/sender.py` publishing and sending
- `webhooks/store.py` the table with endpoints and deliveries
- `webhooks/settings.py` the numbers agreed with operations
- `webhooks/admin.py` what the support pages call
- `webhooks/ping.py`, `webhooks/overview.py` the test button and the counts on the settings page

Run the tests with `python3 -m unittest`.
