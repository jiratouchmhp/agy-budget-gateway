# jobqueue

A small in-process job queue with leases, retries and unique keys.

```python
queue = Queue(clock=time.time, lease_seconds=30)
queue.enqueue("send_email", {"to": "a@example.com"}, priority=5)
Worker(queue, {"send_email": send_email}, name="w1").run_once()
```

See `docs/queue.md` for the exact behaviour. Run the tests with `python3 -m unittest`.
