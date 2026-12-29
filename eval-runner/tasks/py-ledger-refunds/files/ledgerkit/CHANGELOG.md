# Changelog

## 4.3.0

- `RateLimitedError` now includes `scope` (`"global"` or `"currency"`, parsed from the
  `retry-after-scope` header on `book_batch` HTTP 429 replies).

## 4.2.0

- `Session` now exposes `session.max_batch_items` and `session.max_batch_minor(currency)`, populated
  from optional limits returned by `open_session()` (clamped to the SDK constants).
- Added `BatchLimitChangedError` (`retryable = False`) when `book_batch` receives HTTP 409 with
  `code = "batch_limit_changed"`. The SDK updates the session's limits before raising.
- Renamed `BookedRefund` to `RefundRecord` and added `status` (`"pending"`, `"booked"`, or
  `"failed"`), optional `ledger_id`, and optional `reason`. `book_batch` can also return
  `status = "pending"` for asynchronously accepted refunds.

## 4.1.0

- Exported `max_batch_minor`, `decimals_for`, and `to_minor_units` from `ledgerkit`.
- Added per-currency batch totals in `MAX_BATCH_MINOR` (default `DEFAULT_MAX_BATCH_MINOR = 100_000`).

## 4.0.0

- All calls now go through a `Session`. Open one with `client.open_session()` and close it when done.
  Expired sessions raise `SessionExpiredError`.
- The SDK no longer retries. Check `error.retryable` (and `RateLimitedError.retry_after_ms`, which
  is in milliseconds and may be `0` or `None`).
- `book_batch` raises `OutcomeUnknownError` (`retryable = False`) on HTTP 504 instead of a retryable
  error, because none, some, or all items in the batch may have been booked.
- `list_refunds` takes keyword-only `after_seq`, `page_token`, and `page_size` (at most
  `MAX_PAGE_SIZE = 100`, default `25`). `after_seq` and `page_token` cannot be passed together, and
  page tokens are bound to the session that issued them.
- `MAX_BATCH_ITEMS` lowered from `25` to `5`. A batch must contain one currency only, no duplicate
  `charge_id`, and a total `amount_minor` within `max_batch_minor(currency)`.
- `book_batch` replies are no longer guaranteed to match input order; match them by
  `idempotency_key`.
- `RefundItem` now uses `idempotency_key` and `amount_minor` (smallest unit of the currency).
  Amounts returned by `list_refunds` are decimal strings in the major unit of the currency.
