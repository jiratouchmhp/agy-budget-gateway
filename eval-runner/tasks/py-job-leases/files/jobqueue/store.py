from typing import Dict, Iterable, Optional

from .models import Job


class Store:
    """Keeps jobs in memory and remembers which unique keys are taken."""

    def __init__(self) -> None:
        self._jobs: Dict[int, Job] = {}
        self._by_key: Dict[str, int] = {}
        self._next_id = 1

    def add(self, **fields) -> Job:
        job = Job(id=self._next_id, **fields)
        self._next_id += 1
        self._jobs[job.id] = job
        if job.unique_key:
            self._by_key[job.unique_key] = job.id
        return job

    def get(self, job_id: int) -> Job:
        return self._jobs[job_id]

    def all(self) -> Iterable[Job]:
        return list(self._jobs.values())

    def find_by_key(self, unique_key: str) -> Optional[Job]:
        job_id = self._by_key.get(unique_key)
        return self._jobs[job_id] if job_id is not None else None

    def release_key(self, job: Job) -> None:
        # Safe to call twice.
        if job.unique_key:
            self._by_key.pop(job.unique_key, None)
