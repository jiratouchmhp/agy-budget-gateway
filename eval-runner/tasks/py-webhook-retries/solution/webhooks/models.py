from dataclasses import dataclass, field
from typing import Any, Dict, List

WAITING = "waiting"
DELIVERED = "delivered"
FAILED = "failed"


@dataclass
class Endpoint:
    """An address of a customer. Without `events` it gets all of them."""

    id: int
    url: str
    secret: str
    events: List[str] = field(default_factory=list)
    enabled: bool = True
    # What we know about the address. Rows from before the retries do not have these fields.
    failures: int = 0
    paused_until: float = 0
    # From `Retry-After`. Not mixed with the pause, because `resume` ends only the pause.
    not_before: float = 0


@dataclass
class Delivery:
    """One event for one endpoint."""

    id: int
    endpoint_id: int
    event: str
    data: Dict[str, Any]
    created_at: float
    state: str = WAITING
    attempts: int = 0
    next_at: float = 0
