# publisher

Moves messages from the outbox table to the message relay. A job calls `publish_pending` every minute.

- `docs/publishing.md` how publishing must behave
- `publisher/outbox.py` the outbox
- `relaykit/` the relay SDK, copied from the platform team

Run the tests with `python3 -m unittest`.
