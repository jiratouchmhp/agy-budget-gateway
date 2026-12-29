import unittest
from datetime import datetime, timedelta

from cadence import Job, ScheduledRun, Scheduler, SchedulerError

MON = datetime(2026, 4, 6, 9, 0)


class Clock:
    def __init__(self, current: datetime) -> None:
        self.current = current

    def __call__(self) -> datetime:
        return self.current

    def advance(self, **kwargs: int) -> None:
        self.current += timedelta(**kwargs)


class BasicSchedulerTests(unittest.TestCase):
    def test_repeats_every_n_minutes(self):
        clock = Clock(MON)
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15))
        self.assertEqual(scheduler.tick(), [ScheduledRun("a", MON, MON)])
        clock.advance(minutes=10)
        self.assertEqual(scheduler.tick(), [])
        clock.advance(minutes=5)
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("a", MON + timedelta(minutes=15), MON + timedelta(minutes=15))],
        )

    def test_invalid_interval(self):
        scheduler = Scheduler(Clock(MON))
        with self.assertRaises(SchedulerError):
            scheduler.add(Job("a", every_minutes=0))

    def test_allowed_days(self):
        clock = Clock(MON)
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=60, days=("mon", "wed")))
        self.assertEqual(len(scheduler.tick()), 1)
        clock.current = datetime(2026, 4, 7, 9, 0)
        self.assertEqual(scheduler.next_run("a").weekday(), 0)

    def test_missed_policies(self):
        clock = Clock(MON)
        scheduler = Scheduler(clock)
        scheduler.add(Job("s", every_minutes=10, on_missed="skip"))
        scheduler.add(Job("c", every_minutes=10, on_missed="coalesce"))
        scheduler.add(Job("u", every_minutes=10, on_missed="catch_up"))
        scheduler.tick()
        clock.advance(minutes=35)
        runs = scheduler.tick()
        self.assertEqual([r.job for r in runs if r.job == "s"], [])
        self.assertEqual(len([r for r in runs if r.job == "c"]), 1)
        self.assertEqual(len([r for r in runs if r.job == "u"]), 3)

    def test_pause_and_resume(self):
        clock = Clock(MON)
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=10))
        scheduler.tick()
        scheduler.pause("a")
        self.assertTrue(scheduler.is_paused("a"))
        clock.advance(minutes=20)
        self.assertEqual(scheduler.tick(), [])
        scheduler.resume("a")
        self.assertFalse(scheduler.is_paused("a"))
