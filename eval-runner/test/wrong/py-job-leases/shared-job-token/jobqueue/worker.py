import copy

from .errors import StaleLease


class Worker:
    def __init__(self, queue, handlers, name):
        self._queue = queue
        self._handlers = handlers
        self._name = name

    def run_once(self):
        job = self._queue.claim(self._name)
        if job is None:
            return "idle"
        handler = self._handlers.get(job.kind)
        try:
            if handler is None:
                self._queue.fail(job.id, job.token, "no handler")
                return "failed"
            try:
                result = handler(copy.deepcopy(job.payload))
            except Exception as error:
                self._queue.fail(job.id, job.token, str(error))
                return "failed"
            self._queue.complete(job.id, job.token, result)
            return "done"
        except StaleLease:
            return "lost"
