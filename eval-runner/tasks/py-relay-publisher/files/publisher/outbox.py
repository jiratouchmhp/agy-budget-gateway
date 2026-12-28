from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

WAITING = "waiting"
PUBLISHED = "published"
REJECTED = "rejected"


@dataclass
class Row:
    id: int
    topic: str
    payload: Dict[str, Any]
    ordering_key: Optional[str] = None
    headers: Dict[str, Any] = field(default_factory=dict)
    state: str = WAITING
    reason: Optional[str] = None


class Outbox:
    """The outbox table, kept in memory here."""

    def __init__(self, rows: List[Row]) -> None:
        self._rows = {row.id: row for row in rows}

    def pending(self) -> List[Row]:
        """Rows that are waiting, lowest ID first."""
        waiting = [row for row in self._rows.values() if row.state == WAITING]
        return sorted(waiting, key=lambda row: row.id)

    def get(self, row_id: int) -> Row:
        return self._rows[row_id]

    def mark_published(self, row_id: int) -> None:
        self._rows[row_id].state = PUBLISHED

    def mark_rejected(self, row_id: int, reason: str) -> None:
        self._rows[row_id].state = REJECTED
        self._rows[row_id].reason = reason
