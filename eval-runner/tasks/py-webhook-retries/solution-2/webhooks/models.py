from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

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
    failures: int = 0
    paused_until: Optional[float] = None
    retry_after_until: Optional[float] = None
    url_version: int = 0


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
    next_attempt_at: Optional[float] = None
