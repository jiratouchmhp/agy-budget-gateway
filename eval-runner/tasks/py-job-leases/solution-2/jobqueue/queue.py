import copy
import dataclasses
import itertools
from typing import Any, Callable, Optional

from .backoff import delay_after
from .errors import StaleLease
from .models import DEAD, DONE, LEASED, READY, Job
from .store import Store


def _snapshot(job: Job) -> Job:
    return dataclasses.replace(job, payload=copy.deepcopy(job.payload))


class Queue:
    """Hands out jobs under a lease. docs/queue.md has the rules.

    Every job that leaves the queue is a snapshot. A slow worker that held the stored job itself
    would see the token of the worker that took over, and could finish the job in its name.
    """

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
        now = self._give_up_on_expired()
        if unique_key:
            existing = self._store.unfinished_with_key(unique_key)
            if existing:
                return _snapshot(existing)
        job = self._store.add(
            kind=kind,
            payload=copy.deepcopy(payload or {}),
            priority=priority,
            run_at=now + delay,
            max_attempts=max_attempts,
            unique_key=unique_key,
        )
        return _snapshot(job)

    def get(self, job_id: int) -> Job:
        self._give_up_on_expired()
        return _snapshot(self._store.get(job_id))

    def claim(self, worker: str) -> Optional[Job]:
        now = self._give_up_on_expired()
        due = [job for job in self._store.all() if job.claimable(now)]
        if not due:
            return None
        job = min(due, key=lambda j: (-j.priority, j.run_at, j.id))
        job.state = LEASED
        job.attempts += 1
        job.token = f"{worker}-{next(self._tokens)}"
        job.worker = worker
        job.lease_until = now + self._lease_seconds
        return _snapshot(job)

    def heartbeat(self, job_id: int, token: str) -> None:
        job = self._held(job_id, token)
        job.lease_until = self._clock() + self._lease_seconds

    def complete(self, job_id: int, token: str, result: Any = None) -> None:
        job = self._held(job_id, token)
        job.state = DONE
        job.result = result

    def fail(self, job_id: int, token: str, error: str) -> None:
        job = self._held(job_id, token)
        job.error = error
        if job.attempts >= job.max_attempts:
            job.state = DEAD
            return
        job.state = READY
        job.run_at = self._clock() + delay_after(job.attempts, self._base_delay, self._max_delay)

    def _held(self, job_id: int, token: str) -> Job:
        job = self._store.get(job_id)
        if job.state != LEASED or job.token != token or job.lease_ran_out(self._clock()):
            raise StaleLease(f"the lease on job {job_id} is gone")
        return job

    def _give_up_on_expired(self) -> float:
        """Ends jobs whose last allowed attempt ran out of time. Returns the time it used.

        Nobody reports such a job, so everything that looks at jobs has to call this first.
        """
        now = self._clock()
        for job in self._store.all():
            if job.lease_ran_out(now) and job.attempts >= job.max_attempts:
                job.state = DEAD
                job.error = "lease expired"
        return now
