from dataclasses import dataclass, field
from typing import Any, Optional

READY = "ready"
LEASED = "leased"
DONE = "done"
DEAD = "dead"


@dataclass
class Job:
    id: int
    kind: str
    payload: dict = field(default_factory=dict)
    priority: int = 0
    run_at: float = 0.0
    max_attempts: int = 3
    unique_key: Optional[str] = None
    state: str = READY
    attempts: int = 0
    token: Optional[str] = None
    lease_until: Optional[float] = None
    worker: Optional[str] = None
    result: Any = None
    error: Optional[str] = None
