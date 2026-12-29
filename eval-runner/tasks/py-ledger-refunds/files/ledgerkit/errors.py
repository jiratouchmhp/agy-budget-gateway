from __future__ import annotations

from typing import Mapping, Optional


class LedgerError(Exception):
    def __init__(self, code: str, message: str, *, retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable


class RateLimitedError(LedgerError):
    """The ledger asked us to slow down.

    `retry_after_ms` is in milliseconds (may be `0` or `None`).
    `scope` is `"global"` or `"currency"` (only `book_batch` emits `"currency"`).
    """

    def __init__(self, retry_after_ms: Optional[int], *, scope: str = "global") -> None:
        super().__init__("rate_limited", "Too many requests", retryable=True)
        self.retry_after_ms = retry_after_ms
        self.scope = scope


class PageExpiredError(LedgerError):
    """The page token is too old. Call `list_refunds` again with `after_seq`."""

    def __init__(self) -> None:
        super().__init__("page_expired", "The page token has expired", retryable=False)


class SessionExpiredError(LedgerError):
    """The session expired before the call ran. Open a new session and try again."""

    def __init__(self) -> None:
        super().__init__("session_expired", "The session has expired", retryable=False)


class BatchLimitChangedError(LedgerError):
    """The server updated this session's batch limits (HTTP 409). Nothing in the batch ran.

    The SDK updates `session.max_batch_items` and `session.max_batch_minor` before raising.
    """

    def __init__(
        self,
        max_batch_items: Optional[int] = None,
        max_batch_minor: Optional[Mapping[str, int]] = None,
    ) -> None:
        super().__init__("batch_limit_changed", "Session batch limits changed", retryable=False)
        self.max_batch_items = max_batch_items
        self.max_batch_minor = dict(max_batch_minor) if max_batch_minor is not None else {}


class OutcomeUnknownError(LedgerError):
    """`book_batch` timed out (HTTP 504). None, some, or all items may have been booked or accepted."""

    def __init__(self) -> None:
        super().__init__("outcome_unknown", "Batch timed out; outcome unknown", retryable=False)
