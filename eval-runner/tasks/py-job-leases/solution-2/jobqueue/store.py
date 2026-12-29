from typing import Dict, List, Optional

from .models import Job


class Store:
    """Keeps jobs in memory."""

    def __init__(self) -> None:
        self._jobs: Dict[int, Job] = {}

    def add(self, **fields) -> Job:
        job = Job(id=len(self._jobs) + 1, **fields)
        self._jobs[job.id] = job
        return job

    def get(self, job_id: int) -> Job:
        return self._jobs[job_id]

    def all(self) -> List[Job]:
        return list(self._jobs.values())

    def unfinished_with_key(self, unique_key: str) -> Optional[Job]:
        """The job that holds this key. Looked up by state, so a finished job never blocks its key."""
        for job in self._jobs.values():
            if job.unique_key == unique_key and not job.finished:
                return job
        return None
