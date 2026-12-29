from dataclasses import dataclass
from datetime import datetime
from typing import Optional


@dataclass(frozen=True)
class RunRecord:
    job: str
    scheduled_for: datetime
    ran_at: datetime
    error: Optional[str] = None


class History:
    """Stores completed and failed job runs in memory."""

    def __init__(self) -> None:
        self.records: list[RunRecord] = []

    def record(
        self,
        job: str,
        scheduled_for: datetime,
        ran_at: datetime,
        error: Optional[str] = None,
    ) -> None:
        self.records.append(RunRecord(job, scheduled_for, ran_at, error))

    def count(self, job: Optional[str] = None) -> int:
        if job is None:
            return len(self.records)
        return sum(1 for item in self.records if item.job == job)
