# relaykit (v2)

Internal client for reading messages from the relay service.

```ts
import { RelayClient } from './index.ts';

const client = new RelayClient(transport);
const batch = await client.pull('orders-worker', 50);
for (const msg of batch.messages) {
  await client.extend('orders-worker', [msg.receipt], 10_000);
  await client.ack('orders-worker', [msg.receipt]);
}
```

## Notes

- `pull`, `ack`, `nack`, and `extend` each accept up to 50 items per call.
- Stop calling `pull` as soon as it returns an empty list or fewer messages than you asked for.
- `extend` takes the extension in milliseconds and adds it on top of the current `leaseUntilMs`.
- A message's `receipt` stays valid until you `ack` or `nack` it, even after calling `extend`.
- `ack`, `nack`, and `extend` return their results in the same order you passed the receipts, and throw if any receipt has expired.
- `attempt` starts at `0` on the first delivery. After 3 failed deliveries, the relay moves the message to the dead-letter queue automatically.
- The client retries `RelayUnavailableError` and `RateLimitedError` automatically.
