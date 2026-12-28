from dataclasses import dataclass, field
from typing import Dict, List, Optional

OK = "ok"
THROTTLED = "throttled"
REJECTED = "rejected"
SKIPPED = "skipped"


@dataclass(frozen=True)
class Message:
    dedupe_id: str
    payload: bytes
    ordering_key: Optional[str] = None
    attributes: Dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ItemResult:
    """`status` is OK, THROTTLED (see `retry_after`, in seconds), REJECTED (see `reason`) or SKIPPED."""

    dedupe_id: str
    status: str
    retry_after: float = 0.0
    reason: Optional[str] = None


@dataclass(frozen=True)
class BatchResult:
    """One item for each message. The items are in no particular order."""

    items: List[ItemResult]
