from dataclasses import dataclass
from datetime import datetime
from typing import Optional

from .scheduler import Scheduler


@dataclass(frozen=True)
class JobSummary:
    name: str
    paused: bool
    next_run: Optional[datetime]


def summarize(scheduler: Scheduler) -> list[JobSummary]:
    """Returns one status row per registered job, sorted by name."""
    return [
        JobSummary(
            name=name,
            paused=scheduler.is_paused(name),
            next_run=scheduler.next_run(name),
        )
        for name in scheduler.job_names()
    ]
