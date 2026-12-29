from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from ledgerkit import LedgerClient

from .store import RefundStore


@dataclass(frozen=True)
class Summary:
    booked: int
    rejected: int
    pending: int


def book_refunds(store: RefundStore, client: LedgerClient, sleep: Callable[[float], None]) -> Summary:
    """Reconcile and book all currently pending refund requests in `store`."""
    raise NotImplementedError
