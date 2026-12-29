import unittest

from jobqueue import DEAD, DONE, LEASED, READY, Queue, StaleLease, Worker


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class Base(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.queue = Queue(self.clock, lease_seconds=30, base_delay=10, max_delay=35)

    def claim(self, worker="w1"):
        """Job ID and token of the next claim, or None."""
        job = self.queue.claim(worker)
        return None if job is None else (job.id, job.token)


class ClaimTests(Base):
    def test_highest_priority_number_first_then_run_at_then_id(self):
        low = self.queue.enqueue("a", priority=1).id
        self.clock.now += 1
        second = self.queue.enqueue("a", priority=9).id
        third = self.queue.enqueue("a", priority=9).id
        late = self.queue.enqueue("a", priority=9, delay=5).id
        self.clock.now += 10
        self.assertEqual([self.claim()[0] for _ in range(4)], [second, third, late, low])

    def test_lease_runs_out_exactly_at_lease_until(self):
        job_id = self.queue.enqueue("a").id
        self.claim()
        self.clock.now += 29.5
        self.assertIsNone(self.claim("w2"))
        self.clock.now += 0.5
        self.assertEqual(self.claim("w2")[0], job_id)
        self.assertEqual(self.queue.get(job_id).attempts, 2)

    def test_same_worker_gets_a_new_token(self):
        self.queue.enqueue("a")
        _, old = self.claim("w1")
        self.clock.now += 31
        job_id, new = self.claim("w1")
        self.assertNotEqual(old, new)
        with self.assertRaises(StaleLease):
            self.queue.complete(job_id, old, "old result")
        self.queue.complete(job_id, new, "new result")
        self.assertEqual(self.queue.get(job_id).result, "new result")

    def test_crashing_job_is_given_up(self):
        job_id = self.queue.enqueue("a", max_attempts=2).id
        for _ in range(2):
            self.assertEqual(self.claim()[0], job_id)
            self.clock.now += 31
        self.assertIsNone(self.claim())
        job = self.queue.get(job_id)
        self.assertEqual((job.state, job.error, job.attempts), (DEAD, "lease expired", 2))

    def test_given_up_job_does_not_hide_the_next_one(self):
        self.queue.enqueue("a", priority=5, max_attempts=1)
        self.claim()
        other = self.queue.enqueue("b").id
        self.clock.now += 30
        self.assertEqual(self.claim()[0], other)


class LeaseTests(Base):
    def test_everything_is_refused_once_the_lease_ran_out(self):
        job_id = self.queue.enqueue("a").id
        _, token = self.claim()
        self.clock.now += 30
        with self.assertRaises(StaleLease):
            self.queue.heartbeat(job_id, token)
        with self.assertRaises(StaleLease):
            self.queue.complete(job_id, token, 1)
        with self.assertRaises(StaleLease):
            self.queue.fail(job_id, token, "late")
        job = self.queue.get(job_id)
        # The document does not say if such a job stays leased or goes back to ready until the next
        # claim, or if the lost attempt leaves its error on the job.
        self.assertIn(job.state, (LEASED, READY))
        self.assertIsNone(job.result)
        self.assertIn(job.error, (None, "lease expired"))

    def test_finished_and_returned_jobs_refuse_the_old_token(self):
        done = self.queue.enqueue("a").id
        _, token = self.claim()
        self.queue.complete(done, token, "first")
        done_lease = self.queue.get(done).lease_until
        self.clock.now += 5
        with self.assertRaises(StaleLease):
            self.queue.heartbeat(done, token)
        with self.assertRaises(StaleLease):
            self.queue.complete(done, token, "second")
        with self.assertRaises(StaleLease):
            self.queue.fail(done, token, "x")
        job = self.queue.get(done)
        self.assertEqual((job.state, job.result, job.error, job.lease_until), (DONE, "first", None, done_lease))

        dead = self.queue.enqueue("a", max_attempts=1).id
        _, token = self.claim()
        self.queue.fail(dead, token, "fatal")
        dead_lease = self.queue.get(dead).lease_until
        self.clock.now += 5
        with self.assertRaises(StaleLease):
            self.queue.heartbeat(dead, token)
        with self.assertRaises(StaleLease):
            self.queue.complete(dead, token, "late")
        with self.assertRaises(StaleLease):
            self.queue.fail(dead, token, "again")
        job = self.queue.get(dead)
        self.assertEqual((job.state, job.result, job.error, job.lease_until), (DEAD, None, "fatal", dead_lease))

        back = self.queue.enqueue("a").id
        _, token = self.claim()
        self.queue.fail(back, token, "x")
        back_before = self.queue.get(back)
        back_lease, back_run_at = back_before.lease_until, back_before.run_at
        self.clock.now += 5
        with self.assertRaises(StaleLease):
            self.queue.heartbeat(back, token)
        with self.assertRaises(StaleLease):
            self.queue.complete(back, token, 1)
        with self.assertRaises(StaleLease):
            self.queue.fail(back, token, "again")
        job = self.queue.get(back)
        self.assertEqual(
            (job.state, job.result, job.error, job.run_at, job.lease_until),
            (READY, None, "x", back_run_at, back_lease),
        )

    def test_old_token_cannot_extend_a_reclaimed_lease(self):
        job_id = self.queue.enqueue("a").id
        _, old = self.claim("w1")
        self.clock.now += 31
        _, new = self.claim("w2")
        lease_until = self.queue.get(job_id).lease_until
        self.clock.now += 10
        with self.assertRaises(StaleLease):
            self.queue.heartbeat(job_id, old)
        job = self.queue.get(job_id)
        self.assertEqual((job.state, job.worker, job.token, job.lease_until), (LEASED, "w2", new, lease_until))

    def test_heartbeat_counts_from_now(self):
        job_id = self.queue.enqueue("a").id
        _, token = self.claim()
        self.clock.now += 10
        self.queue.heartbeat(job_id, token)
        self.queue.heartbeat(job_id, token)
        self.assertEqual(self.queue.get(job_id).lease_until, self.clock.now + 30)


class FailTests(Base):
    def test_waiting_time_doubles_up_to_the_limit(self):
        job_id = self.queue.enqueue("a", max_attempts=5).id
        waits = []
        for _ in range(4):
            _, token = self.claim()
            self.queue.fail(job_id, token, "x")
            waits.append(self.queue.get(job_id).run_at - self.clock.now)
            self.clock.now = self.queue.get(job_id).run_at
        self.assertEqual(waits, [10, 20, 35, 35])

    def test_last_attempt_ends_the_job(self):
        job_id = self.queue.enqueue("a", max_attempts=1).id
        _, token = self.claim()
        self.queue.fail(job_id, token, "broken")
        self.assertEqual((self.queue.get(job_id).state, self.queue.get(job_id).error), (DEAD, "broken"))


class UniqueKeyTests(Base):
    def test_key_is_taken_while_waiting_running_and_retrying(self):
        first = self.queue.enqueue("a", {"v": 1}, unique_key="k").id
        _, token = self.claim()
        self.assertEqual(self.queue.enqueue("a", {"v": 2}, unique_key="k").id, first)
        self.queue.fail(first, token, "x")
        again = self.queue.enqueue("a", {"v": 3}, unique_key="k", priority=8)
        self.assertEqual((again.id, again.payload, again.priority), (first, {"v": 1}, 0))

    def test_key_is_free_after_finishing(self):
        first = self.queue.enqueue("a", unique_key="k").id
        _, token = self.claim()
        self.queue.complete(first, token, "ok")
        second = self.queue.enqueue("a", unique_key="k").id
        self.assertNotEqual(second, first)
        self.assertEqual(self.queue.enqueue("a", unique_key="k").id, second)

    def test_key_is_free_after_giving_up(self):
        first = self.queue.enqueue("a", unique_key="k", max_attempts=1).id
        _, token = self.claim()
        self.queue.fail(first, token, "x")
        self.assertNotEqual(self.queue.enqueue("a", unique_key="k").id, first)

    def test_key_is_free_after_a_crash_ended_the_job(self):
        first = self.queue.enqueue("a", unique_key="k", max_attempts=1).id
        self.claim()
        self.clock.now += 31
        self.assertIsNone(self.claim())
        second = self.queue.enqueue("a", unique_key="k").id
        self.assertNotEqual(second, first)
        self.assertEqual(self.queue.enqueue("a", unique_key="k").id, second)


class WorkerTests(Base):
    def test_slow_worker_leaves_the_job_to_the_new_holder(self):
        job_id = self.queue.enqueue("slow").id
        taken = []

        def slow(_payload):
            self.clock.now += 40
            taken.append(self.claim("w2"))
            return "slow result"

        self.assertEqual(Worker(self.queue, {"slow": slow}, "w1").run_once(), "lost")
        job = self.queue.get(job_id)
        self.assertEqual((job.state, job.worker, job.result), (LEASED, "w2", None))
        # The document does not say if the lost attempt leaves its error on the job.
        self.assertIn(job.error, (None, "lease expired"))
        self.queue.complete(job_id, taken[0][1], "second result")
        self.assertEqual(self.queue.get(job_id).result, "second result")

    def test_slow_worker_that_fails_is_lost_too(self):
        job_id = self.queue.enqueue("slow").id

        def slow(_payload):
            self.clock.now += 40
            self.claim("w2")
            raise ValueError("late error")

        self.assertEqual(Worker(self.queue, {"slow": slow}, "w1").run_once(), "lost")
        job = self.queue.get(job_id)
        self.assertEqual(job.state, LEASED)
        self.assertIn(job.error, (None, "lease expired"))

    def test_expired_lease_without_new_holder_is_lost(self):
        job_id = self.queue.enqueue("slow").id

        def slow(_payload):
            self.clock.now += 30

        self.assertEqual(Worker(self.queue, {"slow": slow}, "w1").run_once(), "lost")
        self.assertIn(self.queue.get(job_id).state, (LEASED, READY))

    def test_missing_handler(self):
        job_id = self.queue.enqueue("unknown").id
        self.assertEqual(Worker(self.queue, {}, "w1").run_once(), "failed")
        self.assertEqual(self.queue.get(job_id).error, "no handler")

    def test_key_error_in_a_handler_is_not_a_missing_handler(self):
        job_id = self.queue.enqueue("a").id
        self.assertEqual(Worker(self.queue, {"a": lambda p: p["gone"]}, "w1").run_once(), "failed")
        # The real error has to be there. How Python writes a KeyError is not part of the rules.
        self.assertIn("gone", self.queue.get(job_id).error)

    def test_next_attempt_sees_the_original_payload(self):
        job_id = self.queue.enqueue("a", {"items": [1, 2]}).id
        seen = []

        def handler(payload):
            seen.append(list(payload["items"]))
            payload["items"].clear()
            payload["extra"] = True
            raise ValueError("again")

        worker = Worker(self.queue, {"a": handler}, "w1")
        worker.run_once()
        self.clock.now += 100  # Longer than any waiting time. That rule has its own test.
        worker.run_once()
        self.assertEqual(seen, [[1, 2], [1, 2]])
        self.assertEqual(self.queue.get(job_id).payload, {"items": [1, 2]})
