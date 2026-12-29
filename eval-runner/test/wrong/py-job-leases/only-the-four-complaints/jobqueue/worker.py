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
        # A later claim changes the token on the job.
        token = job.token
        try:
            try:
                result = self._handlers[job.kind](job.payload)
            except Exception as error:
                self._queue.fail(job.id, token, str(error))
                return "failed"
            self._queue.complete(job.id, token, result)
            return "done"
        except StaleLease:
            return "lost"
