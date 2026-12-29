# relay-consumer

Reads queued events from the internal message relay and applies them with a handler. A scheduled worker calls `consumeMessages` to drain a subscription.

- `docs/consuming.md` — rules for reading, ordering, leases, retries, and dead letters
- `sdk/relaykit/` — internal relay SDK from the platform team (note: its README is outdated; read the code)
- `src/consumer.ts` — consumer entry point to implement
- `src/inbox.ts` — processed message store used to skip duplicates
- `src/errors.ts` — error types thrown by handlers
- `src/types.ts` — public types and options

Run the tests with `node --test`.
