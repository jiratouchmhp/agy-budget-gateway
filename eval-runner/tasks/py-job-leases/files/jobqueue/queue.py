import itertools
from typing import Any, Callable, Optional

from .backoff import delay_after
from .errors import StaleLease
from .models import DEAD, DONE, LEASED, READY, Job
from .store import Store


class Queue:
    def __init__(
        self,
        clock: Callable[[], float],
        lease_seconds: float = 30,
        base_delay: float = 10,
        max_delay: float = 600,
    ) -> None:
        self._clock = clock
        self._lease_seconds = lease_seconds
        self._base_delay = base_delay
        self._max_delay = max_delay
        self._store = Store()
        self._tokens = itertools.count(1)

    def enqueue(
        self,
        kind: str,
        payload: Optional[dict] = None,
        *,
        priority: int = 0,
        delay: float = 0,
        max_attempts: int = 3,
        unique_key: Optional[str] = None,
    ) -> Job:
        if unique_key:
            existing = self._store.find_by_key(unique_key)
            if existing:
                return existing
        return self._store.add(
            kind=kind,
            payload=payload or {},
            priority=priority,
            run_at=self._clock() + delay,
            max_attempts=max_attempts,
            unique_key=unique_key,
        )

    def get(self, job_id: int) -> Job:
        return self._store.get(job_id)

    def claim(self, worker: str) -> Optional[Job]:
        now = self._clock()
        due = [job for job in self._store.all() if self._claimable(job, now)]
        if not due:
            return None
        # Priority 1 is the most urgent.
        job = min(due, key=lambda j: (j.run_at, j.priority, j.id))
        job.state = LEASED
        job.token = f"{worker}-{job.id}"
        job.worker = worker
        job.lease_until = now + self._lease_seconds
        job.attempts += 1
        return job

    def _claimable(self, job: Job, now: float) -> bool:
        if job.state == READY:
            return job.run_at <= now
        return job.state == LEASED and job.lease_until < now

    def heartbeat(self, job_id: int, token: str) -> None:
        job = self._held(job_id, token)
        job.lease_until += self._lease_seconds

    def complete(self, job_id: int, token: str, result: Any = None) -> None:
        job = self._held(job_id, token)
        job.state = DONE
        job.result = result
        self._store.release_key(job)

    def fail(self, job_id: int, token: str, error: str) -> None:
        job = self._held(job_id, token)
        job.error = error
        if job.attempts >= job.max_attempts:
            job.state = DEAD
        else:
            job.state = READY
            job.run_at = self._clock() + delay_after(
                job.attempts, self._base_delay, self._max_delay
            )

    def _held(self, job_id: int, token: str) -> Job:
        job = self._store.get(job_id)
        if job.token != token:
            raise StaleLease(f"job {job_id} is held by someone else")
        return job
