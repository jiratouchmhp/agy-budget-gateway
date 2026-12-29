from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping, Optional


@dataclass(frozen=True)
class TransportReply:
    status: int
    body: Any = None
    headers: Optional[Mapping[str, str]] = None


@dataclass(frozen=True)
class RefundRecord:
    """A refund record in the ledger log.

    `amount` is decimal text in the major unit. `status` is `pending`, `booked`, or `failed`.
    `booked` and `failed` are final; a `pending` record gets a newer record with a higher `seq`
    once it finishes.
    """

    seq: int
    idempotency_key: str
    charge_id: str
    currency: str
    amount: str
    status: str
    ledger_id: Optional[str] = None
    reason: Optional[str] = None


@dataclass(frozen=True)
class RefundPage:
    """Refund records in ascending `seq` order. An empty page may still have a `next_page_token`."""

    items: list[RefundRecord]
    next_page_token: Optional[str]


@dataclass(frozen=True)
class RefundItem:
    """One refund to send in `book_batch`. `amount_minor` is in the smallest unit of `currency`."""

    idempotency_key: str
    charge_id: str
    currency: str
    amount_minor: int
    reason: str = ""


@dataclass(frozen=True)
class BatchItemResult:
    """Outcome for one item in `book_batch`.

    `status` is one of `booked`, `already_booked`, `pending`, `rejected`, `throttled`, or
    `key_conflict`. `retry_after_ms` is in milliseconds (may be `0` or `None`) when
    `status == "throttled"`.
    """

    idempotency_key: str
    status: str
    ledger_id: Optional[str] = None
    reason: Optional[str] = None
    retry_after_ms: Optional[int] = None
