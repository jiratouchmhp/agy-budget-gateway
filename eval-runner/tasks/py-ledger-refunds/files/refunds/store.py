from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Iterable, Mapping, Optional

PENDING = "pending"
BOOKED = "booked"
REJECTED = "rejected"


@dataclass
class RefundRequest:
    id: str
    charge_id: str
    currency: str
    amount: str
    unit: str  # "major", "minor", "micros", or "bps"
    reason: str = ""
    idempotency_key: Optional[str] = None
    priority: int = 0
    split_group: Optional[str] = None
    state: str = PENDING
    ledger_id: Optional[str] = None
    amount_minor: Optional[int] = None
    error: Optional[str] = None


class RefundStore:
    """Local refund request store, kept in memory here. In production this is a database, so every call can fail."""

    def __init__(
        self,
        requests: Iterable[RefundRequest] = (),
        checkpoint: Optional[int] = None,
        run_limits: Optional[Mapping[str, int]] = None,
        charges: Optional[Mapping[str, int]] = None,
    ) -> None:
        self._order: list[str] = []
        self._requests: dict[str, RefundRequest] = {}
        for req in requests:
            if req.id in self._requests:
                raise ValueError(f"Duplicate refund request id: {req.id}")
            self._order.append(req.id)
            self._requests[req.id] = replace(req)
        self._checkpoint = checkpoint
        self._run_limits = {str(cur): int(val) for cur, val in run_limits.items()} if run_limits is not None else {}
        self._charges = {str(cid): int(val) for cid, val in charges.items()} if charges is not None else {}

    def list_pending(self) -> list[RefundRequest]:
        """Copies of requests currently in `pending` state, in store order."""
        return [replace(self._requests[rid]) for rid in self._order if self._requests[rid].state == PENDING]

    def get(self, request_id: str) -> RefundRequest:
        return replace(self._requests[request_id])

    def get_run_limit(self, currency: str) -> Optional[int]:
        """Optional per-run total cap in minor units for `currency`, or `None` when unlimited."""
        return self._run_limits.get(currency)

    def get_charge_minor(self, charge_id: str) -> Optional[int]:
        """Original charge amount in minor units for `charge_id`, or `None` if unknown."""
        return self._charges.get(charge_id)

    def get_checkpoint(self) -> Optional[int]:
        """Highest ledger sequence number synced so far, or None."""
        return self._checkpoint

    def set_checkpoint(self, seq: int) -> None:
        self._checkpoint = seq

    def set_idempotency_key(self, request_id: str, key: str) -> None:
        req = self._requests[request_id]
        if req.state != PENDING:
            raise ValueError(f"Request {request_id} is not pending")
        if req.idempotency_key is not None and req.idempotency_key != key:
            raise ValueError(f"Request {request_id} already has an idempotency key")
        req.idempotency_key = key

    def mark_booked(self, request_id: str, ledger_id: str, amount_minor: int) -> None:
        req = self._requests[request_id]
        if req.state != PENDING:
            raise ValueError(f"Request {request_id} is not pending")
        req.state = BOOKED
        req.ledger_id = ledger_id
        req.amount_minor = amount_minor
        req.error = None

    def mark_rejected(self, request_id: str, reason: str) -> None:
        req = self._requests[request_id]
        if req.state != PENDING:
            raise ValueError(f"Request {request_id} is not pending")
        req.state = REJECTED
        req.error = reason
