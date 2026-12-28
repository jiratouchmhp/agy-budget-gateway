import copy
from typing import Any, Callable, Dict

from .errors import StaleLease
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
        # The job object is shared, so a later claim replaces its token.
        job_id, token = job.id, job.token
        try:
            handler = self._handlers.get(job.kind)
            if handler is None:
                self._queue.fail(job_id, token, "no handler")
                return "failed"
            try:
                result = handler(copy.deepcopy(job.payload))
            except Exception as error:
                self._queue.fail(job_id, token, str(error))
                return "failed"
            self._queue.complete(job_id, token, result)
            return "done"
        except StaleLease:
            return "lost"
