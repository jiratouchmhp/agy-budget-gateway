from typing import Any, Callable, Dict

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
        try:
            result = self._handlers[job.kind](job.payload)
            self._queue.complete(job.id, job.token, result)
            return "done"
        except Exception as error:
            self._queue.fail(job.id, job.token, str(error))
            return "failed"
