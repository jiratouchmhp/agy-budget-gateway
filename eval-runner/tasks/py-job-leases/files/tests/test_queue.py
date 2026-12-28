import unittest

from jobqueue import DONE, READY, Queue, Worker


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class QueueTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.queue = Queue(self.clock, lease_seconds=30)

    def test_runs_a_job(self):
        job = self.queue.enqueue("double", {"n": 4})
        worker = Worker(self.queue, {"double": lambda p: p["n"] * 2}, "w1")
        self.assertEqual(worker.run_once(), "done")
        self.assertEqual(self.queue.get(job.id).result, 8)
        self.assertEqual(worker.run_once(), "idle")

    def test_failed_job_goes_back(self):
        job = self.queue.enqueue("bad")

        def bad(_payload):
            raise ValueError("no luck")

        self.assertEqual(Worker(self.queue, {"bad": bad}, "w1").run_once(), "failed")
        self.assertEqual(self.queue.get(job.id).state, READY)
        self.assertEqual(self.queue.get(job.id).error, "no luck")

    def test_unique_key_returns_the_waiting_job(self):
        first = self.queue.enqueue("a", unique_key="k")
        self.assertEqual(self.queue.enqueue("a", unique_key="k").id, first.id)

    def test_delay(self):
        self.queue.enqueue("a", delay=5)
        self.assertIsNone(self.queue.claim("w1"))
        self.clock.now += 5
        job = self.queue.claim("w1")
        self.queue.complete(job.id, job.token)
        self.assertEqual(self.queue.get(job.id).state, DONE)
