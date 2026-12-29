# Booking refunds

`book_refunds(store, client, sleep)` works on the requests that are `pending` when it starts and
returns a `Summary`. `sleep` takes seconds (`float`). Track virtual elapsed time in integer
milliseconds starting at `0`, advancing it only by the delays passed to `sleep` (pass `ms / 1000`);
when a delay is `0`, do not call `sleep` (or call `sleep(0)`).

`ledgerkit` is the source of truth for SDK limits, units, method arguments, and errors. Where
`ledgerkit/README.md` disagrees with the code in `ledgerkit/`, the code is right.

## Starting a run

When there are no pending requests in the store, make no SDK calls and return
`Summary(booked=0, rejected=0, pending=0)`.

Read `store.list_pending()` once at the start. Every pending request ID produces a valid
`refund-<id>` key, and any pre-set `idempotency_key` is already valid. First validate and convert
every pending request's amount, then deduplicate surviving valid requests by effective
`idempotency_key`. If no valid requests remain, make no SDK calls and return the summary.

Otherwise open a session, run an initial sync from the ledger, send batches until no remaining
request can start a batch, close the session, and return `Summary`.

## Amounts, units, and split groups

Upstream tools write amounts as strings in four units:

- `major`: an unsigned ASCII decimal (`digits` or `digits.digits`, no spaces, signs, commas, or
  exponents) with at most as many digits after the decimal point as the currency allows.
- `minor`: an unsigned ASCII integer (`digits` only) already in the smallest unit of the currency.
- `micros`: an unsigned ASCII integer (`digits` only) in millionths of one major unit (`1` major
  unit = `1_000_000` micros), which must divide evenly into minor units (`10 ** (6 - decimals)`
  micros per minor unit) with no rounding.
- `bps`: an unsigned ASCII integer (`digits` only) from `1` to `10000`, representing basis points
  (`10000` bps = `100%`) of the charge's amount from `store.get_charge_minor(charge_id)`. When
  `split_group` is `None`, compute `charge_minor * bps / 10000` with exact round-half-to-even.

Convert every pending request into an exact integer in the smallest unit of its currency using the
currency decimals from `ledgerkit.money`, never floating point. Every converted amount must be
strictly greater than zero.

Pending requests that share a non-`None` `split_group` are rounded together so their shares add up
to a single target total: all members of the group must use `unit == "bps"`, share the same
`charge_id` and `currency`, reference a positive `store.get_charge_minor(charge_id)`, and have
`sum(bps) <= 10000`. Compute the group target `T = round_half_even(charge_minor * sum(bps) / 10000)`.
Give each member `floor(charge_minor * bps / 10000)`, then distribute the remaining `T - sum(floor)`
minor units one each to the members with the largest exact remainders `(charge_minor * bps) % 10000`,
breaking ties by earliest store order. If any condition above fails, or any member receives `0` minor
units, reject every request in that `split_group` with the reason `invalid amount`. `split_group`
affects only rounding during validation; after conversion each request is handled on its own.

If any other request has an unknown unit, bad text format, missing or non-positive charge amount,
zero or negative value, too many decimal places, or micros that do not divide evenly into minor
units, mark it `rejected` with the reason `invalid amount` and never send it to the ledger.

## Idempotency keys and local duplicates

A request's effective `idempotency_key` is its existing `idempotency_key` unchanged when set, or
`refund-<id>` otherwise. Save a newly derived key with `store.set_idempotency_key` before calling
`book_batch` for that request.

Among the valid pending requests in store order, the first request with a given effective
`idempotency_key` owns that key. For each later valid pending request with the same effective key:

- If its `charge_id`, `currency`, and `amount_minor` all match the owner, treat it as a duplicate of
  the owner: do not send it, do not count it against any run limit, and keep the owner's own
  `priority`. Leave it `pending` while the owner is `pending`, and whenever the owner is marked
  `booked` or `rejected`, immediately mark the duplicate the same way (same `ledger_id` and
  `amount_minor`, or same rejection reason).
- Otherwise mark the later request `rejected` with the reason `idempotency conflict` immediately,
  leaving the owner unaffected.

## Syncing and reconciling

A sync reads ledger refund records using `session.list_refunds` (ascending `seq` order, with
`RefundRecord.amount` in the major unit of its currency). A record's `status` is `pending`,
`booked`, or `failed`. `booked` and `failed` are final; a `pending` record gets a newer record with
a higher `seq` once it finishes.

- Always ask `list_refunds` for `MAX_PAGE_SIZE` items per page, starting from `after_seq` set to the
  store checkpoint when it is not `None`. A page can be empty and still have more pages after it;
  follow `next_page_token` until it is `None`, never passing `after_seq` and `page_token` together.
- A ledger record matches a pending owner when `idempotency_key`, `charge_id`, `currency`, and the
  amount in minor units are all the same; `reason` is not compared. If a record with the same
  `idempotency_key` differs in `charge_id`, `currency`, or amount in minor units (for any status),
  mark the owner `rejected` with the reason `idempotency conflict`.
- For a matching record:
  - `booked`: mark the owner `booked` with the record's `ledger_id` and amount in minor units.
  - `pending`: hold the owner in flight for this run without sending it in `book_batch`, leaving it
    `pending` in the store. A later record (in the same sync or a later recovery sync) with `booked`
    or `failed` finalizes it.
  - `failed`: mark the owner `rejected` with the record's `reason` (or `rejected` if missing).
- Ignore any ledger record whose `idempotency_key` does not match a currently `pending` valid owner,
  while still letting it move the checkpoint.
- After each non-empty page, finish all store updates triggered by that page before saving the
  checkpoint to the `seq` of the last item on that page. Do not change the checkpoint on an empty
  page, and do not update the checkpoint from `book_batch` responses.
- If `list_refunds` raises `PageExpiredError`, restart the listing from the current store
  checkpoint. If `PageExpiredError` happens again before the checkpoint moves forward, pass the
  error on.

## Limits and deferral

- After the initial sync, any remaining `pending` owner that is not held in flight and whose
  `amount_minor` exceeds the SDK limit `max_batch_minor(currency)` is marked `rejected` with the
  reason `exceeds batch limit` and is never sent.
- Each `Session` exposes `session.max_batch_items` and `session.max_batch_minor(currency)` (at most
  the SDK constants). `store.get_run_limit(currency)` returns an optional per-run total limit in
  minor units (`None` means unlimited; `0` means nothing may be sent for that currency).
- A valid owner that fits the SDK limit `max_batch_minor(currency)` but exceeds
  `session.max_batch_minor(currency)` or the currency's remaining run limit is not rejected; leave
  it `pending`. Do not close and reopen a session solely because its limits are smaller. If
  `session.max_batch_items` is `0`, no batch can be sent on this session.
- Each currency's remaining run limit starts at `store.get_run_limit(currency)`. Count an owner's
  `amount_minor` against that limit at most once, only when this run caused it to be booked or held
  in flight: `book_batch` returning `booked` or `pending`, `book_batch` returning `already_booked`
  after an earlier `OutcomeUnknownError` for that owner, or a recovery sync returning a matching
  `booked` or `pending` record for an owner that had an `OutcomeUnknownError` in this run. If an
  owner currently counted against the limit later becomes `failed` during a recovery sync, release
  its `amount_minor` back to the remaining limit.
- When `book_batch` raises `BatchLimitChangedError` (`retryable=False`), nothing in the batch ran,
  it does not count as a try, and the SDK has already updated `session.max_batch_items` and
  `session.max_batch_minor`. Do not sleep; rebuild the next batch using the updated session limits.
  If the rejected batch already fits within the updated `session.max_batch_items` and
  `session.max_batch_minor(currency)`, raise `BatchLimitChangedError`.

## Batches, ordering, and cooldowns

Each owner gets at most 4 tries in `book_batch` during one run.

- Requests with the same `charge_id` must be sent in store order, never in the same batch, and never
  while an earlier request for that `charge_id` is still `pending`. A rejected request does not block
  later ones.
- An owner is eligible when it is still `pending`, is not held in flight, has used fewer than 4
  tries, and is not blocked by an earlier `pending` request in store order with the same
  `charge_id`. An eligible owner fits when `session.max_batch_items >= 1` and its `amount_minor` is
  at most both `session.max_batch_minor(currency)` and (when set) the currency's remaining run
  limit.
- Cooldowns use three independent ready times (all starting at `0` ms): a global `book_batch` ready
  time, a per-currency ready time, and a per-owner ready time. An owner is ready at `now_ms` when
  `max(global_ready_at, currency_ready_at[currency], owner_ready_at) <= now_ms`.
- Do not sleep immediately after `book_batch` throttles or fails. Before building the next batch,
  inspect the eligible owners that currently fit. If none exist, stop without sleeping. If none of
  them are ready at `now_ms`, sleep until the earliest ready time among them (advancing `now_ms`).
- Order the ready, fitting, eligible owners by highest `priority` first, breaking ties by store
  order. Pick the first to set the batch currency, then walk the rest of that currency in the same
  order and add each one that fits within `session.max_batch_items`, keeps the total `amount_minor`
  at or below both `session.max_batch_minor(currency)` and (when set) the currency's remaining run
  limit, and does not share a `charge_id` already in the batch.

## Batch results

Every `book_batch` call counts as 1 try for each owner sent in it, except when it raises
`SessionExpiredError` or `BatchLimitChangedError`.

- Match `book_batch` results by `idempotency_key`, never by position: mark `booked` and
  `already_booked` as `booked`, hold `pending` in flight (leave `pending` in the store and do not
  resend it), mark `rejected` as `rejected` with its reason (or `rejected` if missing), and mark
  `key_conflict` as `rejected` with the reason `idempotency conflict`.
- Finish all store updates for a batch before making the next SDK call or sleeping.
- For each `throttled` owner that still has fewer than 4 tries, raise its per-owner ready time to at
  least `now_ms + delay_ms`, where `delay_ms` is `200` when `retry_after_ms` is `None` and
  `max(0, retry_after_ms)` otherwise.

## Unknown outcomes

`book_batch` raises `OutcomeUnknownError` (`retryable=False`) when the request times out after it
may have reached the ledger. None, some, or all items in the batch may have been booked or accepted.

If `book_batch` raises `OutcomeUnknownError`, every owner in the batch uses 1 try, and you must sync
from the ledger via `list_refunds` starting at the current checkpoint before selecting or sending
another batch (even when items in the batch just used their fourth try). Do not add a cooldown or
sleep for `OutcomeUnknownError`.

## Retries

The SDK does not retry.

- Retry `open_session` and `list_refunds` on any `LedgerError` with `retryable=True`, up to 4 tries
  per call. After failed try `attempt` (1, 2, or 3), wait `max(0, retry_after_ms) / 1000` seconds for
  `RateLimitedError` when `retry_after_ms` is not `None`, otherwise `0.2 * 2 ** (attempt - 1)`
  seconds (`0.2`, `0.4`, `0.8`). Do not wait after the fourth failed try; raise the error instead.
- If `book_batch` raises a retryable `LedgerError`, every owner in the batch uses 1 try and the
  store is not changed. If at least one owner from the batch still has fewer than 4 tries, compute
  `delay_ms = max(0, retry_after_ms)` for `RateLimitedError` when `retry_after_ms` is not `None`, or
  `200 * (2 ** (t - 1))` otherwise, where `t` is the highest try count among the owners from that
  batch that still have fewer than 4 tries. When `error` is a `RateLimitedError` with
  `scope == "currency"`, raise that batch currency's ready time to at least `now_ms + delay_ms`;
  otherwise raise the global `book_batch` ready time to at least `now_ms + delay_ms`.
- Pass any other `LedgerError` on at once without retrying.

## Sessions

- Always close the active session before `book_refunds` returns or raises. If closing fails after an
  earlier error, raise the earlier error instead. Do not retry `close`.
- If `list_refunds` or `book_batch` raises `SessionExpiredError`, it did not run and does not count
  as a try. Close the old session (ignoring any error from closing it) and open a new session:
  restart `list_refunds` from the current checkpoint without the old `page_token`, or rebuild the
  next batch from all eligible owners using the new session's limits (do not keep only the expired
  batch). Re-issued `list_refunds` calls get a fresh 4-try retry budget, and restarting for
  `SessionExpiredError` does not count as a `PageExpiredError` restart.
- If a session expires again before any `list_refunds` or `book_batch` call returns without error on
  the new session, close it and raise `SessionExpiredError`.

## Summary

`Summary` counts every request that was `pending` when `book_refunds` started (including duplicates):
how many were marked `booked`, how many were marked `rejected`, and how many are still `pending`
when the run ends.
