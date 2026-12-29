from typing import Any, Callable, Dict, Optional

from .errors import StaleLease
from .models import Job
from .queue import Queue


class Worker:
    def __init__(self, queue: Queue, handlers: Dict[str, Callable[[dict], Any]], name: str) -> None:
        self._queue = queue
        self._handlers = handlers
        self._name = name

    def run_once(self) -> str:
        job = self._queue.claim(self._name)
        if job is None:
            return "idle"

        result: Any = None
        problem: Optional[str] = None
        handler = self._handlers.get(job.kind)
        if handler is None:
            problem = "no handler"
        else:
            try:
                result = handler(job.payload)  # already a copy, see Queue
            except Exception as error:
                problem = str(error)

        # Outside the block above: an error of the handler is not an error of the queue.
        try:
            return self._report(job, result, problem)
        except StaleLease:
            return "lost"

    def _report(self, job: Job, result: Any, problem: Optional[str]) -> str:
        if problem is None:
            self._queue.complete(job.id, job.token, result)
            return "done"
        self._queue.fail(job.id, job.token, problem)
        return "failed"
