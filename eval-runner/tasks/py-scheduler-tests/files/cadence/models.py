from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime
from typing import Optional


class SchedulerError(ValueError):
    """Raised when a job definition or scheduler call breaks a rule."""


@dataclass(frozen=True)
class Job:
    name: str
    every_minutes: int
    start_at: Optional[datetime] = None
    days: Optional[Collection[str]] = None
    on_missed: str = "coalesce"
    max_catch_up: Optional[int] = None
    grace_minutes: int = 0
    group: Optional[str] = None


@dataclass(frozen=True)
class ScheduledRun:
    job: str
    scheduled_for: datetime
    ran_at: datetime
