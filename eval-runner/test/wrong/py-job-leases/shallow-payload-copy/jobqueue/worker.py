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
        job_id, token = job.id, job.token
        try:
            try:
                handler = self._handlers[job.kind]
                result = handler(dict(job.payload))
            except KeyError:
                self._queue.fail(job_id, token, "no handler")
                return "failed"
            except Exception as error:
                self._queue.fail(job_id, token, str(error))
                return "failed"
            self._queue.complete(job_id, token, result)
            return "done"
        except StaleLease:
            return "lost"
