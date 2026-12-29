import unittest
from datetime import datetime, timedelta

from cadence import Job, Scheduler
from cadence.history import History
from cadence.runner import Runner
from cadence.summary import summarize


class FakeClock:
    def __init__(self, current: datetime) -> None:
        self.current = current

    def __call__(self) -> datetime:
        return self.current

    def advance(self, **kwargs: int) -> None:
        self.current += timedelta(**kwargs)


class RunnerTests(unittest.TestCase):
    def test_runs_due_jobs_and_records_history(self):
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("backup", every_minutes=30))
        seen = []
        history = History()
        runner = Runner(scheduler, {"backup": lambda run: seen.append(run.scheduled_for)}, history)

        self.assertEqual(runner.step(), 1)
        clock.advance(minutes=15)
        self.assertEqual(runner.step(), 0)
        clock.advance(minutes=15)
        self.assertEqual(runner.step(), 1)
        self.assertEqual(
            seen,
            [datetime(2026, 4, 6, 9, 0), datetime(2026, 4, 6, 9, 30)],
        )
        self.assertEqual(history.count("backup"), 2)

    def test_summarize_shows_paused_job(self):
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("sync", every_minutes=15))
        scheduler.add(Job("export", every_minutes=60))
        scheduler.pause("export")

        rows = summarize(scheduler)
        self.assertEqual([row.name for row in rows], ["export", "sync"])
        self.assertTrue(rows[0].paused)
        self.assertIsNone(rows[0].next_run)
        self.assertFalse(rows[1].paused)
