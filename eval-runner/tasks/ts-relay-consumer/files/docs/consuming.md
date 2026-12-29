# Consuming messages from the relay

`consumeMessages(options)` drains ready deliveries from a subscription, passes each decoded event to `handler`, and returns a `Summary` counting what happened to every delivery received.

The SDK in `sdk/relaykit/` defines the relay's exact limits, byte accounting, units, and error types. Where `sdk/relaykit/README.md` disagrees with the code in `sdk/relaykit/`, the code is right.

## Options and defaults

All timestamps and wait durations in `options` and `clock` are in milliseconds unless named `Seconds`.

- `maxMessages`: stop pulling once this many deliveries have been received (including duplicates, expired, retried, deferred, and dead-lettered ones). Unlimited when omitted.
- `maxAttempts`: maximum delivery attempts before a temporary failure is dead-lettered. Default `3`.
- `renewBeforeMs`: renew a held lease (or flush a waiting `ack` or `nack`) once at most this many milliseconds remain (`leaseUntilMs - now <= renewBeforeMs`). Default `2000`.
- `extendBySeconds`: lease extension requested from the relay, truncated to a whole second and clamped to the SDK's allowed range. Default `10`.
- `baseRetryDelaySeconds`: retry delay in whole seconds after attempt 1. Default `1`.
- `maxRetryDelaySeconds`: upper bound on retry delay in whole seconds. Default `60`.
- `maxRpcAttempts`: total tries for a single SDK call on transient errors. Default `3`.
- `concurrency`: maximum number of deliveries from the current batch processed at the same time (at least `1`). Default `1`.
- `signal`: optional `AbortSignal` requesting a graceful stop (see Shutdown below).

## Pulling messages

- When `maxMessages` is `0` (or `signal` is already aborted), make no SDK calls and return an all-zero `Summary`.
- Never ask `pull` for more than the SDK's maximum pull size, and when `maxMessages` is set, never ask for more than the remaining count.
- Keep pulling while `hasMore` is `true`, `signal` is not aborted, and the `maxMessages` budget is not spent. A pull may return fewer messages than requested, or even an empty list, while `hasMore` is still `true`.
- Finish all deliveries in the current batch and flush all waiting `ack`s and `nack`s before calling `pull` again.

## Concurrency and scheduling within a batch

Process up to `concurrency` deliveries from the current `pull` batch at the same time. With the default `concurrency` of `1`, deliveries run strictly one at a time in the order `pull` returned them.

A delivery stays **in progress** from the moment a worker slot picks it up until it has been queued for `ack` or `nack`, finished its `deadLetter` call, or been marked expired. An unstarted delivery is **ready** only when no earlier unstarted or in-progress delivery in the batch shares its non-null `orderingKey` and no earlier unstarted or in-progress delivery in the batch shares its `id`. Whenever a slot is free, pick the earliest ready delivery in `pull` order.

This guarantees that two deliveries with the same `id` never run `handler` at the same time (even across different or `null` ordering keys), and two deliveries with the same `orderingKey` never run out of order or concurrently.

## Handling each delivery

A lease is expired as soon as `clock.now() >= leaseUntilMs`, or after the relay reports `expired` or `not_found` for its receipt.

Once a slot picks a delivery, apply these checks in order:

1. **Duplicate**: check `inbox.has(delivery.id)` before decoding the payload or calling `handler`. Wait for any in-flight `extend` covering the delivery to finish first so you hold its latest receipt. Count it as `duplicates`, skip `handler`, and queue an `ack` if its lease is not yet expired. A duplicate is already done, so it does not hold back later messages with the same ordering key, even if its lease is already expired or its `ack` later returns `expired` or `not_found`.
2. **Expired**: if the lease is already expired (after waiting for any in-flight `extend` to finish), do not decode the payload, do not call `handler`, and do not call `ack`, `nack`, or `deadLetter`. Count it as `expired`. If it has a non-null `orderingKey`, block that key for the rest of the run.
3. **Blocked key**: if `delivery.orderingKey` is non-null and is already blocked in this run, wait for any in-flight `extend` to finish, do not decode the payload or call `handler`, and queue a `nack` with `delaySeconds` `0` (counted as `deferred` when confirmed, or `expired` if its lease has already run out).
4. **Decode payload**: decode `delivery.payload` as strict UTF-8 (reject invalid byte sequences) and parse it as JSON. If decoding or parsing fails, do not call `handler`. Stop extending it, wait for any in-flight `extend`, flush waiting `ack`s first, and if its lease is still valid call `deadLetter` immediately with the reason `invalid payload`.
5. **Run handler**: if any due maintenance is pending, run it first and re-check whether this delivery expired (or its key became blocked) before starting. Call `handler` with `{ id, orderingKey, attempt, payload, attributes }`, passing a shallow copy of `attributes` so a handler that edits it cannot mutate the delivery object.
   - Once `handler` returns or throws, mark the delivery ineligible for any new `extend` call and wait for any in-flight `extend` to finish so you hold the latest receipt and deadline.
   - **If `handler` succeeds**: call `inbox.markProcessed(delivery.id)` immediately — before checking for a background maintenance error, queueing `ack`, or moving on — so a crash or failed SDK call never causes the handler to run twice. If a background maintenance call failed fatally, rethrow it now. If the lease expired by the time `handler` finished, keep the ID in `inbox`, do not queue `ack`, count it as `expired`, and block its `orderingKey` (if non-null). Otherwise queue an `ack` (counted as `processed` when confirmed).
   - **If `handler` throws `PermanentError`**: rethrow any fatal background maintenance error. If the lease expired, count as `expired` and block its `orderingKey` (if non-null). Otherwise flush waiting `ack`s, re-check expiry, and call `deadLetter` immediately regardless of `attempt`.
   - **If `handler` throws any other error**: rethrow any fatal background maintenance error. If the lease expired, count as `expired` and block its `orderingKey` (if non-null). If `delivery.attempt >= maxAttempts`, flush waiting `ack`s, re-check expiry, and call `deadLetter`. Otherwise compute `delaySeconds` as `baseRetryDelaySeconds * 2 ** (delivery.attempt - 1)`, capped at both `maxRetryDelaySeconds` and the SDK's maximum retry delay, block `orderingKey` (if non-null) for the rest of the run, and queue a `nack` with that delay (counted as `retried` when confirmed).

## Ordering and dead letters

- Messages with `orderingKey === null` have no ordering constraint and never block other messages.
- Once a message with a non-null `orderingKey` is nacked or expires before confirmation, that key stays blocked for the rest of the run, including any later messages with the same key received in subsequent `pull` calls.
- A message that is successfully moved to the dead-letter queue (`status === 'moved'`) counts as `deadLettered` and does not block later messages with the same ordering key.
- If `deadLetter` returns `expired` or `not_found`, the message was not removed from the relay: count it as `expired` and block its `orderingKey` (if non-null) for the rest of the run.
- A succeeded message whose `ack` is still waiting in the current batch does not hold back later messages with the same key so `ack`s can be batched. If its `ack` is later dropped or returns `expired` or `not_found`, count it as `expired` and block its `orderingKey` (if non-null) for any remaining unstarted messages.

## Dead-letter reasons

- For invalid UTF-8 or JSON: `invalid payload`.
- For `PermanentError`: `error.message` if non-empty, otherwise `permanent error`.
- For any other error at or above `maxAttempts`: `error.message` if `error` is an `Error` with a non-empty message; `String(error)` if `error` is not an `Error` and converts to a non-empty string; otherwise `max attempts reached`.
- If the reason exceeds the SDK's dead-letter reason byte limit, drop whole Unicode characters (code points) from the end until it fits. Do not split a multi-byte character or surrogate pair, and do not append `...`.

## Batching `ack` and `nack`

- Fill `ack` and `nack` batches in order as far as the SDK's count and byte limits allow, instead of calling the SDK for each message on its own. Send `ack` batches in the order they were flushed, and send `nack` batches in the order they were flushed, so a later batch cannot overtake an earlier one.
- Always flush waiting `ack`s before flushing waiting `nack`s or calling `deadLetter`, so completed messages are confirmed before failed or deferred ones are returned.
- Flush the current waiting `ack` (or `nack`) batch:
  - right before adding a new item that would push the waiting batch over the SDK's count or byte limit (leaving that new item to start the next batch), or right after adding an item that fills the batch to the limit,
  - whenever any waiting item reaches `leaseUntilMs - now <= renewBeforeMs` (including while a handler is running, and immediately on queueing if it is already inside that window),
  - right before the next `pull` and before `consumeMessages` returns (and flush waiting `ack`s right before flushing `nack`s or calling `deadLetter`).
- Before sending an `ack` or `nack` batch, drop any item whose lease has already expired without calling the SDK (duplicates stay `duplicates`; processed, retried, and deferred items count as `expired`).
- Match `ack` and `nack` replies by `receipt`, never by position. For `nack`, `nacked` counts as `retried` or `deferred` based on why the item was queued; `expired` or `not_found` counts as `expired`.

## Extending leases

- Keep leases alive for both deliveries currently running in `handler` and unstarted deliveries waiting in the current `pull` batch.
- Do not call `extend` on a delivery that is already waiting to be `ack`ed or `nack`ed (flush it instead), already being finalized, already expired, already at or past `maxLeaseUntilMs` (including when it first arrives from `pull`), already reported `capped`, or whose `extend` already failed after all retries.
- A slow or retrying `ack` or `nack` call must not delay extending active or waiting leases whose renewal window has arrived.
- Renew eligible deliveries once `leaseUntilMs - now <= renewBeforeMs`, packed in order as full as the SDK's count and byte limits allow (accounting for the current receipt length after any previous rotation).
- Match `extend` replies by `receipt`, never by position:
  - `extended`: replace the stored `receipt` with `nextReceipt` and set `leaseUntilMs` to the value returned by the reply (do not compute it by adding to the old deadline). If the new `leaseUntilMs >= maxLeaseUntilMs`, stop extending that delivery.
  - `capped`: keep the current `receipt`, update `leaseUntilMs` if provided, and stop extending that delivery.
  - `expired` or `not_found`: mark the lease expired and stop extending that delivery.
- Wait for any in-flight `extend` before finalizing a delivery (`ack`, `nack`, or `deadLetter`), so you always use the latest receipt and know whether the lease expired.
- Cancel all pending timers (including any retry wait timers) before `consumeMessages` returns or throws.

## Shutdown

When `signal` aborts:

- If `signal` was already aborted before starting, make no SDK calls and return an all-zero `Summary`.
- Do not start any further `pull` call. If `pull` is currently waiting between transient-error retries, cancel the wait right away and return the `Summary` without throwing. If a `pull` call was already in flight, treat every delivery it returns as unstarted.
- Do not pick up, check `inbox` for, decode, or handle any unstarted deliveries in the current batch, and do not include them in new `extend` calls. Wait for any in-flight `extend` to finish (so rotated receipts are preserved), then release all non-expired unstarted deliveries immediately with `nack` delay `0` (counted as `deferred`) and count already-expired ones as `expired`, flushing waiting `ack`s first.
- Wait for all already-in-progress deliveries to finish, continuing to extend the leases of running handlers until they finish, and finalize them normally.
- Flush all waiting `ack`s then all waiting `nack`s, cancel pending timers, and return `Summary` without throwing an abort error.

## Transient SDK errors

- Retry `pull`, `ack`, `nack`, `extend`, and `deadLetter` on `RelayUnavailableError` and `RateLimitedError`, up to `maxRpcAttempts` total tries per call.
- Wait `1000` ms after `RelayUnavailableError`, and `Math.max(0, error.retryAfterMs)` ms after `RateLimitedError`, using `clock`. Do not wait after the last failed try.
- If `pull`, `ack`, `nack`, or `deadLetter` still fails after `maxRpcAttempts` tries, rethrow the error.
- If `extend` still fails with `RelayUnavailableError` or `RateLimitedError` after `maxRpcAttempts` tries, do not fail the run; leave those deliveries at their current deadlines and do not call `extend` on them again.
- Do not retry any other error from the SDK; rethrow it right away.

## Summary

Every delivery returned by `pull` is counted in exactly one field of `Summary`: `processed`, `duplicates`, `retried`, `deferred`, `deadLettered`, or `expired`.
