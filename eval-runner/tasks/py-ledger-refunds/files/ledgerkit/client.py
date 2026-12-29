from __future__ import annotations

import re
from typing import Any, Callable, Mapping, Optional, Sequence

from .errors import (
    BatchLimitChangedError,
    LedgerError,
    OutcomeUnknownError,
    PageExpiredError,
    RateLimitedError,
    SessionExpiredError,
)
from .models import BatchItemResult, RefundItem, RefundPage, RefundRecord, TransportReply
from .money import max_batch_minor as _sdk_max_batch_minor

MAX_PAGE_SIZE = 100
DEFAULT_PAGE_SIZE = 25
MAX_BATCH_ITEMS = 5
MAX_KEY_LENGTH = 64

_KEY_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}\Z")

Transport = Callable[[str, dict[str, Any]], TransportReply]


def _parse_retry_after_ms(headers: Optional[Mapping[str, str]]) -> Optional[int]:
    if not headers:
        return None
    raw = None
    for key, value in headers.items():
        if key.lower() == "retry-after-ms":
            raw = value
            break
    if raw is None:
        return None
    try:
        ms = int(raw)
    except (TypeError, ValueError):
        return None
    return ms if ms >= 0 else 0


def _parse_retry_scope(headers: Optional[Mapping[str, str]]) -> str:
    if not headers:
        return "global"
    for key, value in headers.items():
        if key.lower() == "retry-after-scope":
            return "currency" if str(value).strip().lower() == "currency" else "global"
    return "global"


def _check(reply: TransportReply, *, is_write: bool = False) -> dict[str, Any]:
    if reply.status < 300:
        return dict(reply.body) if isinstance(reply.body, Mapping) else {}
    body = reply.body if isinstance(reply.body, Mapping) else {}
    if reply.status == 429:
        scope = _parse_retry_scope(reply.headers) if is_write else "global"
        raise RateLimitedError(_parse_retry_after_ms(reply.headers), scope=scope)
    if reply.status == 410:
        raise PageExpiredError()
    if reply.status == 401 and body.get("code") == "session_expired":
        raise SessionExpiredError()
    if reply.status == 504 and is_write:
        raise OutcomeUnknownError()
    code = str(body.get("code") or f"http_{reply.status}")
    message = str(body.get("message") or "The ledger refused the request")
    raise LedgerError(code, message, retryable=reply.status >= 500)


class Session:
    def __init__(
        self,
        session_id: str,
        api_key: str,
        transport: Transport,
        *,
        max_batch_items: Optional[int] = None,
        max_batch_minor: Optional[Mapping[str, int]] = None,
    ) -> None:
        self.id = session_id
        self._api_key = api_key
        self._transport = transport
        self._open = True
        self._max_batch_items = (
            MAX_BATCH_ITEMS if max_batch_items is None else max(0, min(MAX_BATCH_ITEMS, int(max_batch_items)))
        )
        self._max_batch_minor: dict[str, int] = {}
        if max_batch_minor is not None:
            for cur, val in max_batch_minor.items():
                code = str(cur)
                self._max_batch_minor[code] = max(0, min(_sdk_max_batch_minor(code), int(val)))

    @property
    def is_open(self) -> bool:
        return self._open

    @property
    def max_batch_items(self) -> int:
        """Maximum items allowed in one `book_batch` call on this session."""
        return self._max_batch_items

    def max_batch_minor(self, currency: str) -> int:
        """Maximum sum of `amount_minor` allowed in one `book_batch` call for `currency` on this session."""
        return self._max_batch_minor.get(currency, _sdk_max_batch_minor(currency))

    def list_refunds(
        self,
        *,
        after_seq: Optional[int] = None,
        page_token: Optional[str] = None,
        page_size: int = DEFAULT_PAGE_SIZE,
    ) -> RefundPage:
        """List refund records in ascending `seq` order.

        Pass `after_seq` (returns records with `seq > after_seq`) or `page_token`, never both.
        Page tokens belong to this session and may expire (`PageExpiredError`).
        """
        if not self._open:
            raise LedgerError("session_closed", "The session is closed")
        if after_seq is not None and page_token is not None:
            raise LedgerError("bad_request", "Use after_seq or page_token, not both")
        if not isinstance(page_size, int) or isinstance(page_size, bool) or page_size < 1 or page_size > MAX_PAGE_SIZE:
            raise LedgerError("bad_request", f"page_size must be between 1 and {MAX_PAGE_SIZE}")
        if after_seq is not None and (not isinstance(after_seq, int) or isinstance(after_seq, bool) or after_seq < 0):
            raise LedgerError("bad_request", "after_seq must be a non-negative integer")
        payload = {
            "api_key": self._api_key,
            "session": self.id,
            "after_seq": after_seq,
            "page_token": page_token,
            "page_size": page_size,
        }
        body = _check(self._transport("/refunds", payload))
        items = [
            RefundRecord(
                seq=int(raw["seq"]),
                idempotency_key=str(raw["idempotency_key"]),
                charge_id=str(raw["charge_id"]),
                currency=str(raw["currency"]),
                amount=str(raw["amount"]),
                status=str(raw["status"]),
                ledger_id=str(raw["ledger_id"]) if raw.get("ledger_id") is not None else None,
                reason=str(raw["reason"]) if raw.get("reason") is not None else None,
            )
            for raw in (body.get("items") or [])
        ]
        token = body.get("next_page_token")
        return RefundPage(items=items, next_page_token=str(token) if token else None)

    def book_batch(self, items: Sequence[RefundItem]) -> list[BatchItemResult]:
        """Book 1 to `session.max_batch_items` refunds in a single currency.

        Limits enforced before calling the transport:
        - `1 <= len(items) <= self.max_batch_items`
        - All items share one `currency`
        - Every `amount_minor` is a positive integer (not `bool`)
        - Total `amount_minor` <= `self.max_batch_minor(currency)`
        - Every `charge_id` is non-empty and unique within the batch
        - Every `idempotency_key` matches `^[A-Za-z0-9._-]{1,64}$` and is unique within the batch

        Replies are returned in arbitrary order; match them by `idempotency_key`.
        Raises `BatchLimitChangedError` (`retryable=False`) on HTTP 409 (`batch_limit_changed`)
        after updating this session's limits.
        Raises `OutcomeUnknownError` (`retryable=False`) on HTTP 504: none, some, or all
        items may have been booked or accepted.
        """
        if not self._open:
            raise LedgerError("session_closed", "The session is closed")
        batch = list(items)
        if not batch or self._max_batch_items < 1 or len(batch) > self._max_batch_items:
            raise LedgerError("bad_request", f"Batch must contain 1 to {self._max_batch_items} items")
        currency = batch[0].currency
        total = 0
        seen_charges: set[str] = set()
        seen_keys: set[str] = set()
        wire_items: list[dict[str, Any]] = []
        for item in batch:
            if item.currency != currency:
                raise LedgerError("mixed_currency", "All items in a batch must use the same currency")
            if not isinstance(item.amount_minor, int) or isinstance(item.amount_minor, bool) or item.amount_minor <= 0:
                raise LedgerError("bad_amount", "amount_minor must be a positive integer")
            if not isinstance(item.idempotency_key, str) or not _KEY_RE.match(item.idempotency_key):
                raise LedgerError("bad_key", f"Invalid idempotency_key: {item.idempotency_key!r}")
            if item.idempotency_key in seen_keys:
                raise LedgerError("duplicate_key", f"Duplicate idempotency_key in batch: {item.idempotency_key}")
            if not item.charge_id:
                raise LedgerError("bad_request", "charge_id is required")
            if item.charge_id in seen_charges:
                raise LedgerError("duplicate_charge", f"Duplicate charge_id in batch: {item.charge_id}")
            seen_keys.add(item.idempotency_key)
            seen_charges.add(item.charge_id)
            total += item.amount_minor
            wire_items.append(
                {
                    "idempotency_key": item.idempotency_key,
                    "charge_id": item.charge_id,
                    "currency": item.currency,
                    "amount_minor": item.amount_minor,
                    "reason": item.reason,
                }
            )
        limit = self.max_batch_minor(currency)
        if total > limit:
            raise LedgerError("batch_limit_exceeded", f"Batch total {total} exceeds limit {limit} for {currency}")

        reply = self._transport("/refunds/batch", {"api_key": self._api_key, "session": self.id, "items": wire_items})
        if reply.status == 409 and isinstance(reply.body, Mapping) and reply.body.get("code") == "batch_limit_changed":
            raw_items = reply.body.get("max_batch_items")
            updated_items: Optional[int] = None
            if raw_items is not None:
                self._max_batch_items = max(0, min(MAX_BATCH_ITEMS, int(raw_items)))
                updated_items = self._max_batch_items
            raw_minor = reply.body.get("max_batch_minor")
            updated_minor: Optional[dict[str, int]] = None
            if isinstance(raw_minor, Mapping):
                updated_minor = {}
                for cur, val in raw_minor.items():
                    code = str(cur)
                    clamped = max(0, min(_sdk_max_batch_minor(code), int(val)))
                    self._max_batch_minor[code] = clamped
                    updated_minor[code] = clamped
            raise BatchLimitChangedError(max_batch_items=updated_items, max_batch_minor=updated_minor)

        body = _check(reply, is_write=True)
        results: list[BatchItemResult] = []
        for raw in body.get("results") or []:
            retry_ms = raw.get("retry_after_ms")
            if retry_ms is not None:
                retry_ms = max(0, int(retry_ms))
            results.append(
                BatchItemResult(
                    idempotency_key=str(raw["idempotency_key"]),
                    status=str(raw["status"]),
                    ledger_id=str(raw["ledger_id"]) if raw.get("ledger_id") is not None else None,
                    reason=str(raw["reason"]) if raw.get("reason") is not None else None,
                    retry_after_ms=retry_ms,
                )
            )
        return results

    def close(self) -> None:
        if not self._open:
            return
        self._open = False
        _check(self._transport("/sessions/close", {"api_key": self._api_key, "session": self.id}))


class LedgerClient:
    def __init__(self, transport: Transport, api_key: str) -> None:
        self._transport = transport
        self._api_key = api_key

    def open_session(self) -> Session:
        body = _check(self._transport("/sessions/open", {"api_key": self._api_key}))
        raw_minor = body.get("max_batch_minor")
        return Session(
            str(body["session"]),
            self._api_key,
            self._transport,
            max_batch_items=body.get("max_batch_items"),
            max_batch_minor=raw_minor if isinstance(raw_minor, Mapping) else None,
        )
