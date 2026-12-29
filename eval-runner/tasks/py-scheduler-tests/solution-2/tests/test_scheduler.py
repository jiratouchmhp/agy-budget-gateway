import unittest
from datetime import datetime, timedelta, timezone

from cadence import Job, ScheduledRun, Scheduler, SchedulerError
from cadence.models import (
    Job as ModelsJob,
    ScheduledRun as ModelsScheduledRun,
    SchedulerError as ModelsSchedulerError,
)
from cadence.scheduler import Scheduler as ModuleScheduler


class FakeClock:
    def __init__(self, current: datetime) -> None:
        self.current = current
        self.calls = 0

    def __call__(self) -> datetime:
        self.calls += 1
        return self.current

    def advance(self, **kwargs: int) -> None:
        self.current += timedelta(**kwargs)

    def set(self, value: datetime) -> None:
        self.current = value


class StepOnReadClock:
    """Fake clock that advances on every read to verify single-read-per-call."""

    def __init__(self, start: datetime, step: timedelta) -> None:
        self.current = start
        self.step = step
        self.calls = 0

    def __call__(self) -> datetime:
        value = self.current
        self.calls += 1
        self.current += self.step
        return value


class PublicApiAndTimeTests(unittest.TestCase):
    def test_public_exports_and_error_inheritance(self) -> None:
        self.assertIs(Job, ModelsJob)
        self.assertIs(ScheduledRun, ModelsScheduledRun)
        self.assertIs(SchedulerError, ModelsSchedulerError)
        self.assertIs(Scheduler, ModuleScheduler)
        self.assertTrue(issubclass(SchedulerError, ValueError))

    def test_max_per_tick_validation(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        Scheduler(clock)
        Scheduler(clock, max_per_tick=None)
        Scheduler(clock, max_per_tick=1)
        Scheduler(clock, max_per_tick=50)

        for bad in (0, -1, -100, True, False, 1.0, 2.5, "1"):
            with self.subTest(max_per_tick=bad):
                with self.assertRaises(SchedulerError):
                    Scheduler(clock, max_per_tick=bad)  # type: ignore[arg-type]

    def test_aware_clock_rejected_across_all_clock_using_methods(self) -> None:
        base = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(base)
        scheduler = Scheduler(clock)
        scheduler.add(Job("existing", every_minutes=15))

        for tz in (timezone.utc, timezone(timedelta(hours=2))):
            aware = datetime(2026, 4, 6, 9, 5, tzinfo=tz)
            actions = [
                ("add", lambda: scheduler.add(Job("new_job", every_minutes=10))),
                ("pause", lambda: scheduler.pause("existing")),
                ("resume", lambda: scheduler.resume("existing")),
                ("pause_all", lambda: scheduler.pause_all()),
                ("resume_all", lambda: scheduler.resume_all()),
                ("is_paused", lambda: scheduler.is_paused("existing")),
                ("next_run", lambda: scheduler.next_run("existing")),
                ("tick", lambda: scheduler.tick()),
            ]
            for label, action in actions:
                with self.subTest(tz=tz, action=label):
                    clock.set(aware)
                    with self.assertRaises(SchedulerError):
                        action()
                    clock.set(base)
                    self.assertEqual(scheduler.job_names(), ["existing"])
                    self.assertFalse(scheduler.is_paused("existing"))
                    self.assertEqual(scheduler.next_run("existing"), base)

    def test_aware_start_at_and_until_rejected(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("alpha", every_minutes=30))

        for tz in (timezone.utc, timezone(timedelta(hours=-5))):
            with self.subTest(tz=tz):
                with self.assertRaises(SchedulerError):
                    scheduler.add(
                        Job(
                            "bad_start",
                            every_minutes=10,
                            start_at=datetime(2026, 4, 6, 9, 0, tzinfo=tz),
                        )
                    )
                with self.assertRaises(SchedulerError):
                    scheduler.pause(
                        "alpha",
                        until=datetime(2026, 4, 6, 9, 30, tzinfo=tz),
                    )
                with self.assertRaises(SchedulerError):
                    scheduler.pause_all(
                        until=datetime(2026, 4, 6, 9, 30, tzinfo=tz),
                    )
                self.assertEqual(scheduler.job_names(), ["alpha"])
                self.assertFalse(scheduler.is_paused("alpha"))

    def test_each_clock_reading_method_calls_clock_once_and_uses_single_timestamp(self) -> None:
        # Advance by 1 hour on every read so a second clock() read inside a single call
        # would leak an inconsistent timestamp or trigger >1 call count.
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = StepOnReadClock(t0, timedelta(hours=1))
        scheduler = Scheduler(clock)

        # 1. add() -> clock returns 09:00, steps to 10:00
        scheduler.add(Job("j1", every_minutes=60, on_missed="catch_up"))
        self.assertEqual(clock.calls, 1)

        # 2. pause() -> clock returns 10:00, steps to 11:00
        # If pause() read clock twice, until=10:30 would fail against 11:00.
        scheduler.pause("j1", until=datetime(2026, 4, 6, 10, 30))
        self.assertEqual(clock.calls, 2)

        # 3. is_paused() -> clock returns 11:00 (after 10:30, so False), steps to 12:00
        self.assertFalse(scheduler.is_paused("j1"))
        self.assertEqual(clock.calls, 3)

        # 4. pause_all() -> clock returns 12:00, steps to 13:00
        # until=12:30 succeeds only if clock() is read once at 12:00.
        scheduler.pause_all(until=datetime(2026, 4, 6, 12, 30))
        self.assertEqual(clock.calls, 4)

        # 5. next_run() -> clock returns 13:00 (global pause ended at 12:30), steps to 14:00
        self.assertEqual(scheduler.next_run("j1"), datetime(2026, 4, 6, 13, 0))
        self.assertEqual(clock.calls, 5)

        # 6. resume() -> clock returns 14:00, steps to 15:00
        scheduler.pause("j1")  # clock returns 14:00, steps to 15:00
        self.assertEqual(clock.calls, 6)
        scheduler.resume("j1")  # clock returns 15:00, steps to 16:00
        self.assertEqual(clock.calls, 7)

        # 7. resume_all() -> clock returns 16:00, steps to 17:00
        scheduler.pause_all()  # clock returns 16:00, steps to 17:00
        self.assertEqual(clock.calls, 8)
        scheduler.resume_all()  # clock returns 17:00, steps to 18:00
        self.assertEqual(clock.calls, 9)

        # 8. tick() -> clock returns 18:00, steps to 19:00
        # Both ran_at and due cutoff must use 18:00 (not 19:00).
        runs = scheduler.tick()
        self.assertEqual(clock.calls, 10)
        self.assertEqual(
            runs,
            [
                ScheduledRun("j1", datetime(2026, 4, 6, 17, 0), datetime(2026, 4, 6, 18, 0)),
                ScheduledRun("j1", datetime(2026, 4, 6, 18, 0), datetime(2026, 4, 6, 18, 0)),
            ],
        )


class JobValidationAndRegistryTests(unittest.TestCase):
    def test_job_name_validation_and_exact_matching(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)

        for bad_name in ("", " ", "   ", "\t\n", None, 123):
            with self.subTest(bad_name=bad_name):
                with self.assertRaises(SchedulerError):
                    scheduler.add(Job(bad_name, every_minutes=10))  # type: ignore[arg-type]

        scheduler.add(Job("sync", every_minutes=10))
        scheduler.add(Job("Sync", every_minutes=10))
        scheduler.add(Job(" sync", every_minutes=10))
        scheduler.add(Job("sync ", every_minutes=10))
        self.assertEqual(scheduler.job_names(), [" sync", "Sync", "sync", "sync "])

        with self.assertRaises(SchedulerError):
            scheduler.add(Job("sync", every_minutes=20))

    def test_every_minutes_boundaries_and_types(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)

        scheduler.add(Job("min_ok", every_minutes=1))
        scheduler.add(Job("max_ok", every_minutes=1440))

        # Verify 1-minute and 1440-minute intervals actually schedule correctly.
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in scheduler.tick()],
            [("max_ok", datetime(2026, 4, 6, 9, 0)), ("min_ok", datetime(2026, 4, 6, 9, 0))],
        )
        self.assertEqual(scheduler.next_run("min_ok"), datetime(2026, 4, 6, 9, 1))
        self.assertEqual(scheduler.next_run("max_ok"), datetime(2026, 4, 7, 9, 0))

        for bad in (0, -1, 1441, True, False, 1.0, 15.5, "15", None):
            with self.subTest(every_minutes=bad):
                with self.assertRaises(SchedulerError):
                    scheduler.add(Job("bad", every_minutes=bad))  # type: ignore[arg-type]

    def test_days_validation_deduplication_and_defensive_copy(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))  # Monday
        scheduler = Scheduler(clock)

        for bad_days in (
            [],
            (),
            set(),
            frozenset(),
            "mon",
            "mon,tue",
            b"mon",
            ["Mon"],
            ["MON"],
            ["monday"],
            ["tues"],
            ["unknown"],
            [""],
            ["mon", "bad"],
            [1],
        ):
            with self.subTest(days=bad_days):
                with self.assertRaises(SchedulerError):
                    scheduler.add(Job("bad_days", every_minutes=10, days=bad_days))  # type: ignore[arg-type]

        # Duplicate names are ignored; mutating the collection after add has no effect.
        mutable_days_list = ["mon", "mon", "wed"]
        scheduler.add(Job("list_job", every_minutes=1440, days=mutable_days_list))
        mutable_days_list.append("tue")
        mutable_days_list.remove("mon")

        mutable_days_set = {"mon"}
        scheduler.add(Job("set_job", every_minutes=1440, days=mutable_days_set))
        mutable_days_set.clear()
        mutable_days_set.add("tue")

        # On Monday 09:00, both jobs should still be due on Monday.
        runs = scheduler.tick()
        self.assertEqual(
            [r.job for r in runs],
            ["list_job", "set_job"],
        )

        # Advance to Tuesday 09:00: neither should run because Tuesday was added after add().
        clock.advance(days=1)
        self.assertEqual(scheduler.tick(), [])

        # Advance to Wednesday 09:00: list_job runs (wed), set_job does not.
        clock.advance(days=1)
        self.assertEqual([r.job for r in scheduler.tick()], ["list_job"])

    def test_all_seven_weekdays_and_days_none(self) -> None:
        all_days = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
        start = datetime(2026, 4, 6, 9, 0)  # Monday
        clock = FakeClock(start)
        scheduler = Scheduler(clock)
        for d in all_days:
            scheduler.add(Job(f"only_{d}", every_minutes=1440, days=[d]))
        scheduler.add(Job("every_day", every_minutes=1440, days=None))

        for offset, expected_day in enumerate(all_days):
            clock.set(start + timedelta(days=offset))
            jobs = [r.job for r in scheduler.tick()]
            self.assertEqual(jobs, ["every_day", f"only_{expected_day}"])

    def test_on_missed_and_max_catch_up_validation_and_ignoring(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)

        for bad_policy in ("ignore", "COALESCE", "", None, 1):
            with self.subTest(on_missed=bad_policy):
                with self.assertRaises(SchedulerError):
                    scheduler.add(Job("bad", every_minutes=10, on_missed=bad_policy))  # type: ignore[arg-type]

        # max_catch_up is validated even when on_missed is coalesce or skip.
        for policy in ("coalesce", "skip", "catch_up"):
            for bad_cap in (0, -1, True, False, 1.0, "2"):
                with self.subTest(policy=policy, max_catch_up=bad_cap):
                    with self.assertRaises(SchedulerError):
                        scheduler.add(
                            Job("bad_cap", every_minutes=10, on_missed=policy, max_catch_up=bad_cap)  # type: ignore[arg-type]
                        )

        # Valid max_catch_up on coalesce and skip is accepted and ignored operationally.
        scheduler.add(
            Job("coal_cap", every_minutes=10, on_missed="coalesce", max_catch_up=5)
        )
        scheduler.add(
            Job("skip_cap", every_minutes=10, on_missed="skip", grace_minutes=2, max_catch_up=5)
        )
        clock.advance(minutes=35)  # 09:35 -> 09:00, 09:10, 09:20, 09:30 due
        runs = scheduler.tick()
        self.assertEqual(
            runs,
            [ScheduledRun("coal_cap", datetime(2026, 4, 6, 9, 30), datetime(2026, 4, 6, 9, 35))],
        )

    def test_grace_minutes_validation(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)

        scheduler.add(Job("g0", every_minutes=1, on_missed="skip", grace_minutes=0))
        scheduler.add(Job("g_max", every_minutes=10, on_missed="skip", grace_minutes=9))
        scheduler.add(Job("g_coal", every_minutes=10, on_missed="coalesce", grace_minutes=9))

        for bad_grace in (-1, 10, 11, True, False, 1.0, "1"):
            with self.subTest(grace_minutes=bad_grace):
                with self.assertRaises(SchedulerError):
                    scheduler.add(
                        Job("bad_grace", every_minutes=10, on_missed="skip", grace_minutes=bad_grace)  # type: ignore[arg-type]
                    )

        # Also rejected when every_minutes=1 and grace_minutes=1
        with self.assertRaises(SchedulerError):
            scheduler.add(Job("eq_grace", every_minutes=1, grace_minutes=1))

    def test_group_validation_and_exact_matching(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)

        for bad_group in ("", " ", "   ", "\t", 123):
            with self.subTest(group=bad_group):
                with self.assertRaises(SchedulerError):
                    scheduler.add(Job("bad_grp", every_minutes=10, group=bad_group))  # type: ignore[arg-type]

        scheduler.add(Job("a", every_minutes=10, group="db"))
        scheduler.add(Job("b", every_minutes=10, group="DB"))
        scheduler.add(Job("c", every_minutes=10, group=" db"))
        runs = scheduler.tick()
        self.assertEqual([r.job for r in runs], ["a", "b", "c"])

    def test_remove_and_readd_as_fresh_unpaused_job(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)

        with self.assertRaises(SchedulerError):
            scheduler.remove("missing")

        scheduler.add(Job("beta", every_minutes=30))
        scheduler.add(Job("alpha", every_minutes=30))
        self.assertEqual(scheduler.job_names(), ["alpha", "beta"])

        scheduler.pause("alpha", until=datetime(2026, 4, 6, 12, 0))
        self.assertTrue(scheduler.is_paused("alpha"))

        scheduler.remove("alpha")
        self.assertEqual(scheduler.job_names(), ["beta"])
        for fn in (
            lambda: scheduler.remove("alpha"),
            lambda: scheduler.pause("alpha"),
            lambda: scheduler.resume("alpha"),
            lambda: scheduler.is_paused("alpha"),
            lambda: scheduler.next_run("alpha"),
        ):
            with self.assertRaises(SchedulerError):
                fn()

        # Re-adding alpha gives a fresh, unpaused job with new schedule.
        clock.advance(minutes=10)  # 09:10
        scheduler.add(Job("alpha", every_minutes=15))
        self.assertEqual(scheduler.job_names(), ["alpha", "beta"])
        self.assertFalse(scheduler.is_paused("alpha"))
        self.assertEqual(scheduler.next_run("alpha"), datetime(2026, 4, 6, 9, 10))

        # Removing and re-adding while a global pause is active inherits only the global pause.
        scheduler.pause_all()
        scheduler.remove("alpha")
        scheduler.add(Job("alpha", every_minutes=15))
        self.assertTrue(scheduler.is_paused("alpha"))
        self.assertIsNone(scheduler.next_run("alpha"))
        clock.advance(minutes=5)  # 09:15
        scheduler.resume_all()
        self.assertFalse(scheduler.is_paused("alpha"))
        self.assertEqual(scheduler.next_run("alpha"), datetime(2026, 4, 6, 9, 25))

        # Re-pausing alpha past the removed job's earlier 12:00 until must not end at 12:00.
        scheduler.pause("alpha", until=datetime(2026, 4, 6, 14, 0))
        clock.set(datetime(2026, 4, 6, 12, 0))
        self.assertTrue(scheduler.is_paused("alpha"))
        self.assertEqual([r for r in scheduler.tick() if r.job == "alpha"], [])

    def test_errors_leave_existing_jobs_and_pause_state_unchanged(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15, on_missed="catch_up"))
        scheduler.add(Job("b", every_minutes=20))

        clock.advance(minutes=25)  # 09:25; "a" has overdue 09:00 and 09:15; "b" has 09:00 and 09:20
        scheduler.pause("b", until=datetime(2026, 4, 6, 10, 0))
        scheduler.pause_all(until=datetime(2026, 4, 6, 9, 45))

        # Failing pause / pause_all calls must not drop overdue slots or alter until.
        for bad_until in (
            datetime(2026, 4, 6, 9, 25),  # equal to now
            datetime(2026, 4, 6, 9, 24),  # before now
            datetime(2026, 4, 6, 10, 0, tzinfo=timezone.utc),
        ):
            with self.assertRaises(SchedulerError):
                scheduler.pause("a", until=bad_until)
            with self.assertRaises(SchedulerError):
                scheduler.pause("b", until=bad_until)
            with self.assertRaises(SchedulerError):
                scheduler.pause_all(until=bad_until)

        with self.assertRaises(SchedulerError):
            scheduler.pause("unknown", until=datetime(2026, 4, 6, 11, 0))
        with self.assertRaises(SchedulerError):
            scheduler.add(Job("a", every_minutes=5))
        with self.assertRaises(SchedulerError):
            scheduler.remove("unknown")
        with self.assertRaises(SchedulerError):
            scheduler.resume("unknown")
        with self.assertRaises(SchedulerError):
            scheduler.is_paused("unknown")
        with self.assertRaises(SchedulerError):
            scheduler.next_run("unknown")

        self.assertEqual(scheduler.job_names(), ["a", "b"])
        self.assertTrue(scheduler.is_paused("a"))
        self.assertTrue(scheduler.is_paused("b"))
        self.assertEqual(scheduler.next_run("a"), datetime(2026, 4, 6, 9, 45))
        self.assertEqual(scheduler.next_run("b"), datetime(2026, 4, 6, 10, 0))


class ScheduledSlotsTests(unittest.TestCase):
    def test_exact_steps_preserve_seconds_and_microseconds(self) -> None:
        start = datetime(2026, 4, 6, 9, 0, 17, 654321)
        clock = FakeClock(start)
        scheduler = Scheduler(clock)
        scheduler.add(Job("precise", every_minutes=7, start_at=start))

        self.assertEqual(scheduler.next_run("precise"), start)
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("precise", start, start)],
        )
        expected_second = start + timedelta(minutes=7)
        self.assertEqual(scheduler.next_run("precise"), expected_second)

        # One microsecond before the second slot is NOT due.
        clock.set(expected_second - timedelta(microseconds=1))
        self.assertEqual(scheduler.tick(), [])

        clock.set(expected_second)
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("precise", expected_second, expected_second)],
        )

    def test_future_start_at_never_runs_before_start_at(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        future_start = datetime(2026, 4, 6, 10, 0)
        scheduler.add(Job("later", every_minutes=15, start_at=future_start))

        self.assertEqual(scheduler.next_run("later"), future_start)
        self.assertEqual(scheduler.tick(), [])

        clock.set(datetime(2026, 4, 6, 9, 59, 59, 999999))
        self.assertEqual(scheduler.tick(), [])

        clock.set(future_start)
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("later", future_start, future_start)],
        )

    def test_past_start_at_anchors_grid_and_skips_pre_add_slots(self) -> None:
        # Added at 09:05, start_at 08:50, every 30m -> grid is 08:50, 09:20, 09:50...
        clock = FakeClock(datetime(2026, 4, 6, 9, 5))
        scheduler = Scheduler(clock)
        scheduler.add(
            Job(
                "anchored",
                every_minutes=30,
                start_at=datetime(2026, 4, 6, 8, 50),
                on_missed="catch_up",
            )
        )
        # 08:50 is strictly before 09:05, so it is never due/missed.
        self.assertEqual(scheduler.next_run("anchored"), datetime(2026, 4, 6, 9, 20))
        self.assertEqual(scheduler.tick(), [])

        # Slot 1 microsecond before add time is not due.
        clock2 = FakeClock(datetime(2026, 4, 6, 9, 0, 0, 1))
        sched2 = Scheduler(clock2)
        sched2.add(
            Job(
                "just_before",
                every_minutes=10,
                start_at=datetime(2026, 4, 6, 9, 0, 0, 0),
                on_missed="catch_up",
            )
        )
        self.assertEqual(sched2.next_run("just_before"), datetime(2026, 4, 6, 9, 10, 0, 0))
        self.assertEqual(sched2.tick(), [])

        # Slot equal to add time IS due immediately.
        clock3 = FakeClock(datetime(2026, 4, 6, 9, 20))
        sched3 = Scheduler(clock3)
        sched3.add(
            Job(
                "exact_add",
                every_minutes=10,
                start_at=datetime(2026, 4, 6, 9, 0),
                on_missed="catch_up",
            )
        )
        self.assertEqual(sched3.next_run("exact_add"), datetime(2026, 4, 6, 9, 20))
        self.assertEqual(
            sched3.tick(),
            [ScheduledRun("exact_add", datetime(2026, 4, 6, 9, 20), datetime(2026, 4, 6, 9, 20))],
        )

    def test_days_filter_skips_start_at_and_preserves_grid_across_disallowed_days(self) -> None:
        # 2026-04-06 is Monday. start_at is Mon 20:00, every_minutes=400 (6h40m).
        # Candidate times:
        #   Mon 20:00 (mon - skipped, only wed allowed)
        #   Tue 02:40 (tue)
        #   Tue 09:20 (tue)
        #   Tue 16:00 (tue)
        #   Tue 22:40 (tue)
        #   Wed 05:20 (wed -> FIRST ALLOWED SLOT! NOT Wed 00:00!)
        #   Wed 12:00 (wed)
        #   Wed 18:40 (wed)
        #   Thu 01:20 (thu) ...
        start = datetime(2026, 4, 6, 20, 0)
        clock = FakeClock(start)
        scheduler = Scheduler(clock)
        scheduler.add(
            Job(
                "non_24h",
                every_minutes=400,
                start_at=start,
                days=["wed"],
                on_missed="catch_up",
            )
        )

        self.assertEqual(scheduler.next_run("non_24h"), datetime(2026, 4, 8, 5, 20))
        self.assertEqual(scheduler.tick(), [])

        clock.set(datetime(2026, 4, 8, 19, 0))
        runs = scheduler.tick()
        self.assertEqual(
            [r.scheduled_for for r in runs],
            [
                datetime(2026, 4, 8, 5, 20),
                datetime(2026, 4, 8, 12, 0),
                datetime(2026, 4, 8, 18, 40),
            ],
        )

    def test_days_filter_across_week_boundary(self) -> None:
        # 2026-04-12 is Sunday.
        start = datetime(2026, 4, 12, 9, 0)
        clock = FakeClock(start)
        scheduler = Scheduler(clock)
        scheduler.add(
            Job(
                "weekly",
                every_minutes=1440,
                start_at=start,
                days=["mon", "fri"],
            )
        )
        # Sunday start_at is skipped; first slot is Monday 2026-04-13 09:00.
        self.assertEqual(scheduler.next_run("weekly"), datetime(2026, 4, 13, 9, 0))
        clock.set(datetime(2026, 4, 13, 9, 0))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("weekly", datetime(2026, 4, 13, 9, 0), datetime(2026, 4, 13, 9, 0))],
        )
        self.assertEqual(scheduler.next_run("weekly"), datetime(2026, 4, 17, 9, 0))


class TickAndMissedPolicyTests(unittest.TestCase):
    def test_idempotent_tick_at_same_timestamp(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("j", every_minutes=10))

        self.assertEqual(len(scheduler.tick()), 1)
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 10))

    def test_days_checked_against_slot_weekday_not_tick_weekday(self) -> None:
        # Monday 23:00 slot, every 120m, days=["mon"].
        # First tick on Tuesday 00:10 -> Mon 23:00 slot IS on Monday, so it runs!
        mon_23 = datetime(2026, 4, 6, 23, 0)
        clock = FakeClock(mon_23)
        scheduler = Scheduler(clock)
        scheduler.add(Job("coal", every_minutes=120, start_at=mon_23, days=["mon"]))
        scheduler.add(
            Job(
                "skp",
                every_minutes=120,
                start_at=mon_23,
                days=["mon"],
                on_missed="skip",
                grace_minutes=70,
            )
        )
        # Another job allowed only on Tuesday; its Mon 23:00 candidate is NOT a slot.
        scheduler.add(Job("tue_only", every_minutes=120, start_at=mon_23, days=["tue"]))

        clock.set(datetime(2026, 4, 7, 0, 10))  # Tuesday 00:10 (70m after Mon 23:00)
        runs = scheduler.tick()
        self.assertEqual(
            runs,
            [
                ScheduledRun("coal", mon_23, datetime(2026, 4, 7, 0, 10)),
                ScheduledRun("skp", mon_23, datetime(2026, 4, 7, 0, 10)),
            ],
        )
        self.assertEqual(scheduler.next_run("tue_only"), datetime(2026, 4, 7, 1, 0))

    def test_default_policy_is_coalesce_and_drops_older_slots(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("coal", every_minutes=10))

        clock.set(datetime(2026, 4, 8, 12, 34))  # days late
        runs = scheduler.tick()
        self.assertEqual(
            runs,
            [ScheduledRun("coal", datetime(2026, 4, 8, 12, 30), datetime(2026, 4, 8, 12, 34))],
        )
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("coal"), datetime(2026, 4, 8, 12, 40))

    def test_skip_policy_grace_boundaries_and_unrun_slots_only(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("s5", every_minutes=10, on_missed="skip", grace_minutes=5))
        scheduler.add(Job("s0", every_minutes=10, on_missed="skip"))  # default grace_minutes=0

        # Both due at 09:00; tick at 09:00:00.000001 -> s0 missed, s5 within grace.
        clock.set(datetime(2026, 4, 6, 9, 0, 0, 1))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("s5", t0, datetime(2026, 4, 6, 9, 0, 0, 1))],
        )
        # s0 dropped 09:00 permanently; next_run is 09:10.
        self.assertEqual(scheduler.next_run("s0"), datetime(2026, 4, 6, 9, 10))
        # Calling tick again at 09:02 must NOT re-emit s5's 09:00 slot.
        clock.set(datetime(2026, 4, 6, 9, 2))
        self.assertEqual(scheduler.tick(), [])

        # Exact grace boundary: 09:15 for 09:10 slot with grace=5 -> runs!
        clock.set(datetime(2026, 4, 6, 9, 15))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("s5", datetime(2026, 4, 6, 9, 10), datetime(2026, 4, 6, 9, 15))],
        )

        # Multiple missed slots (09:20, 09:30): at 09:35, only 09:30 runs; 09:20 is dropped.
        # At 09:45:00.000001, 09:40 is 1us past grace -> dropped!
        clock.set(datetime(2026, 4, 6, 9, 35))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("s5", datetime(2026, 4, 6, 9, 30), datetime(2026, 4, 6, 9, 35))],
        )
        clock.set(datetime(2026, 4, 6, 9, 45, 0, 1))
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("s5"), datetime(2026, 4, 6, 9, 50))

        scheduler.remove("s5")
        scheduler.remove("s0")

        # Verify skip does not consider pre-add or pause-dropped slots even within grace.
        clock.set(datetime(2026, 4, 6, 10, 2))
        scheduler.add(
            Job(
                "added_late",
                every_minutes=10,
                start_at=datetime(2026, 4, 6, 10, 0),
                on_missed="skip",
                grace_minutes=5,
            )
        )
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("added_late"), datetime(2026, 4, 6, 10, 10))

        # Pause drops 10:10; resume at 10:12; tick at 10:13 must NOT emit 10:10.
        clock.set(datetime(2026, 4, 6, 10, 10))
        scheduler.pause("added_late")
        clock.set(datetime(2026, 4, 6, 10, 12))
        scheduler.resume("added_late")
        clock.set(datetime(2026, 4, 6, 10, 13))
        self.assertEqual(scheduler.tick(), [])

        # Timed pause [10:15, 10:22) drops 10:20; tick at 10:23 must NOT emit 10:20 within grace.
        clock.set(datetime(2026, 4, 6, 10, 15))
        scheduler.pause("added_late", until=datetime(2026, 4, 6, 10, 22))
        clock.set(datetime(2026, 4, 6, 10, 23))
        self.assertEqual(scheduler.tick(), [])

    def test_catch_up_unlimited_and_max_catch_up(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("all", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("cap2", every_minutes=10, on_missed="catch_up", max_catch_up=2))
        scheduler.add(Job("cap1", every_minutes=10, on_missed="catch_up", max_catch_up=1))

        # Advance to 09:20 -> 3 slots due (09:00, 09:10, 09:20).
        clock.set(datetime(2026, 4, 6, 9, 20))
        runs = scheduler.tick()
        by_job: dict[str, list[datetime]] = {"all": [], "cap2": [], "cap1": []}
        for r in runs:
            by_job[r.job].append(r.scheduled_for)

        self.assertEqual(
            by_job["all"],
            [
                datetime(2026, 4, 6, 9, 0),
                datetime(2026, 4, 6, 9, 10),
                datetime(2026, 4, 6, 9, 20),
            ],
        )
        self.assertEqual(
            by_job["cap2"],
            [
                datetime(2026, 4, 6, 9, 10),
                datetime(2026, 4, 6, 9, 20),
            ],
        )
        self.assertEqual(by_job["cap1"], [datetime(2026, 4, 6, 9, 20)])

        # Older dropped slots never come back on subsequent ticks.
        self.assertEqual(scheduler.tick(), [])
        clock.set(datetime(2026, 4, 6, 9, 30))
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in scheduler.tick()],
            [
                ("all", datetime(2026, 4, 6, 9, 30)),
                ("cap1", datetime(2026, 4, 6, 9, 30)),
                ("cap2", datetime(2026, 4, 6, 9, 30)),
            ],
        )

    def test_catch_up_with_max_catch_up_and_days_filter(self) -> None:
        # Only scheduled slots (on allowed days) count toward max_catch_up.
        mon_22 = datetime(2026, 4, 6, 22, 0)
        clock = FakeClock(mon_22)
        scheduler = Scheduler(clock)
        scheduler.add(
            Job(
                "weekdays",
                every_minutes=60,
                start_at=mon_22,
                days=["mon", "wed"],
                on_missed="catch_up",
                max_catch_up=3,
            )
        )
        # Slots: Mon 22:00, Mon 23:00, Wed 00:00, Wed 01:00. (Tue candidates do not count.)
        clock.set(datetime(2026, 4, 8, 1, 15))
        runs = scheduler.tick()
        self.assertEqual(
            [r.scheduled_for for r in runs],
            [
                datetime(2026, 4, 6, 23, 0),
                datetime(2026, 4, 8, 0, 0),
                datetime(2026, 4, 8, 1, 0),
            ],
        )


class TickLimitsAndGroupsTests(unittest.TestCase):
    def test_sorting_by_scheduled_for_then_alphabetical_job_name(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("zeta", every_minutes=20, on_missed="catch_up"))
        scheduler.add(Job("alpha", every_minutes=20, on_missed="catch_up"))
        scheduler.add(
            Job(
                "beta",
                every_minutes=20,
                start_at=datetime(2026, 4, 6, 9, 10),
                on_missed="catch_up",
            )
        )

        clock.set(datetime(2026, 4, 6, 9, 30))
        runs = scheduler.tick()
        self.assertEqual(
            [(r.scheduled_for, r.job) for r in runs],
            [
                (datetime(2026, 4, 6, 9, 0), "alpha"),
                (datetime(2026, 4, 6, 9, 0), "zeta"),
                (datetime(2026, 4, 6, 9, 10), "beta"),
                (datetime(2026, 4, 6, 9, 20), "alpha"),
                (datetime(2026, 4, 6, 9, 20), "zeta"),
                (datetime(2026, 4, 6, 9, 30), "beta"),
            ],
        )

    def test_group_skips_same_group_without_counting_toward_max_per_tick(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=2)
        scheduler.add(Job("a", every_minutes=10, group="io"))
        scheduler.add(Job("b", every_minutes=10, group="io"))
        scheduler.add(Job("c", every_minutes=10, group="io"))
        scheduler.add(Job("d", every_minutes=10, group="cpu"))
        scheduler.add(Job("e", every_minutes=10, group=None))

        # Sorted: a(io), b(io), c(io), d(cpu), e(None).
        # a emits (1/2), b & c skipped (do not consume max_per_tick), d emits (2/2), loop stops.
        runs = scheduler.tick()
        self.assertEqual([r.job for r in runs], ["a", "d"])
        self.assertEqual(scheduler.next_run("a"), datetime(2026, 4, 6, 9, 10))
        self.assertEqual(scheduler.next_run("b"), datetime(2026, 4, 6, 9, 0))
        self.assertEqual(scheduler.next_run("c"), datetime(2026, 4, 6, 9, 0))
        self.assertEqual(scheduler.next_run("d"), datetime(2026, 4, 6, 9, 10))
        self.assertEqual(scheduler.next_run("e"), datetime(2026, 4, 6, 9, 0))

        # Next tick at 09:01: b(io) and e(None) run? Wait: e is at 09:00, b and c at 09:00 -> b(io), c skipped, e(None).
        clock.advance(minutes=1)
        runs2 = scheduler.tick()
        self.assertEqual([r.job for r in runs2], ["b", "e"])
        self.assertEqual(scheduler.next_run("c"), datetime(2026, 4, 6, 9, 0))

        # Next tick at 09:02: c(io) runs; a/b/d/e are at 09:10.
        clock.advance(minutes=1)
        runs3 = scheduler.tick()
        self.assertEqual([r.job for r in runs3], ["c"])

    def test_single_catch_up_job_with_group_emits_one_slot_per_tick(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("serial", every_minutes=10, on_missed="catch_up", group="db"))

        clock.set(datetime(2026, 4, 6, 9, 25))
        r1 = scheduler.tick()
        self.assertEqual(
            r1,
            [ScheduledRun("serial", datetime(2026, 4, 6, 9, 0), datetime(2026, 4, 6, 9, 25))],
        )
        self.assertEqual(scheduler.next_run("serial"), datetime(2026, 4, 6, 9, 10))

        clock.advance(minutes=1)
        r2 = scheduler.tick()
        self.assertEqual(
            r2,
            [ScheduledRun("serial", datetime(2026, 4, 6, 9, 10), datetime(2026, 4, 6, 9, 26))],
        )
        self.assertEqual(scheduler.next_run("serial"), datetime(2026, 4, 6, 9, 20))

    def test_partial_catch_up_emission_sets_next_run_to_earliest_unemitted_picked_slot(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=2)
        scheduler.add(Job("worker", every_minutes=10, on_missed="catch_up"))

        clock.set(datetime(2026, 4, 6, 9, 30))  # 09:00, 09:10, 09:20, 09:30 due
        runs = scheduler.tick()
        self.assertEqual(
            [r.scheduled_for for r in runs],
            [datetime(2026, 4, 6, 9, 0), datetime(2026, 4, 6, 9, 10)],
        )
        self.assertEqual(scheduler.next_run("worker"), datetime(2026, 4, 6, 9, 20))

        clock.advance(minutes=1)
        runs2 = scheduler.tick()
        self.assertEqual(
            [r.scheduled_for for r in runs2],
            [datetime(2026, 4, 6, 9, 20), datetime(2026, 4, 6, 9, 30)],
        )
        self.assertEqual(scheduler.next_run("worker"), datetime(2026, 4, 6, 9, 40))

    def test_pending_runs_reevaluated_by_policy_on_next_tick_without_buffer(self) -> None:
        # Verify pending runs are NOT buffered: next tick re-applies on_missed & max_catch_up.
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("a_first", every_minutes=60))
        scheduler.add(Job("b_coal", every_minutes=10, on_missed="coalesce"))
        scheduler.add(Job("c_skip", every_minutes=10, on_missed="skip", grace_minutes=3))
        scheduler.add(Job("d_cap", every_minutes=10, on_missed="catch_up", max_catch_up=2))

        # At 09:00, all 4 are due; a_first emits, b/c/d left pending at 09:00.
        self.assertEqual([r.job for r in scheduler.tick()], ["a_first"])
        self.assertEqual(scheduler.next_run("b_coal"), t0)
        self.assertEqual(scheduler.next_run("c_skip"), t0)
        self.assertEqual(scheduler.next_run("d_cap"), t0)

        # At 09:02, b_coal runs 09:00 (c_skip and d_cap stay pending).
        clock.set(datetime(2026, 4, 6, 9, 2))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("b_coal", t0, datetime(2026, 4, 6, 9, 2))],
        )

        # At 09:03, c_skip is still within grace (3m <= 3m), so it emits its previously pending 09:00.
        clock.set(datetime(2026, 4, 6, 9, 3))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("c_skip", t0, datetime(2026, 4, 6, 9, 3))],
        )

        # Advance to 09:21:
        # - b_coal has [09:10, 09:20] unrun -> coalesce picks 09:20 (not buffered 09:10).
        # - d_cap has [09:00, 09:10, 09:20] unrun -> max_catch_up=2 drops 09:00 and picks [09:10, 09:20].
        # Since 09:10 < 09:20, (09:10, d_cap) runs first!
        clock.set(datetime(2026, 4, 6, 9, 21))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("d_cap", datetime(2026, 4, 6, 9, 10), datetime(2026, 4, 6, 9, 21))],
        )
        self.assertEqual(scheduler.next_run("d_cap"), datetime(2026, 4, 6, 9, 20))

        # At 09:22, b_coal (09:20) sorts alphabetically before c_skip (09:20) and d_cap (09:20).
        # b_coal runs 09:20 (09:10 was dropped, not buffered).
        clock.set(datetime(2026, 4, 6, 9, 22))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("b_coal", datetime(2026, 4, 6, 9, 20), datetime(2026, 4, 6, 9, 22))],
        )

    def test_pending_skip_job_drops_once_grace_passes_while_empty_skip_advances_past_now(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("blocker", every_minutes=30))
        scheduler.add(Job("s_pending", every_minutes=30, on_missed="skip", grace_minutes=2))
        scheduler.add(
            Job(
                "s_late",
                every_minutes=30,
                start_at=datetime(2026, 4, 6, 8, 55),
                on_missed="skip",
                grace_minutes=2,
            )
        )
        # Add s_late at 08:55 in another setup? Better: advance to 09:00 with start_at=08:55 -> pre-add.
        # Instead add at 08:55 and tick at 09:00:
        clock2 = FakeClock(datetime(2026, 4, 6, 8, 55))
        sched = Scheduler(clock2, max_per_tick=1)
        sched.add(Job("s_late", every_minutes=30, on_missed="skip", grace_minutes=2))
        clock2.set(datetime(2026, 4, 6, 9, 0))
        sched.add(Job("blocker", every_minutes=30))
        sched.add(Job("s_pending", every_minutes=30, on_missed="skip", grace_minutes=2))

        # At 09:00: blocker emits; s_pending (09:00) is left pending; s_late (08:55) is outside grace so picked=[] -> advances past 09:00!
        self.assertEqual([r.job for r in sched.tick()], ["blocker"])
        self.assertEqual(sched.next_run("s_pending"), datetime(2026, 4, 6, 9, 0))
        self.assertEqual(sched.next_run("s_late"), datetime(2026, 4, 6, 9, 25))

        # Advance to 09:03: s_pending's 09:00 is now 3m late (> 2m grace), so it is dropped.
        clock2.set(datetime(2026, 4, 6, 9, 3))
        self.assertEqual(sched.tick(), [])
        self.assertEqual(sched.next_run("s_pending"), datetime(2026, 4, 6, 9, 30))

        # An expired skip job in a group emits nothing and must not block a due peer.
        clock3 = FakeClock(t0)
        sched3 = Scheduler(clock3)
        sched3.add(Job("a_expired", every_minutes=10, on_missed="skip", grace_minutes=1, group="io"))
        sched3.add(Job("b_peer", every_minutes=10, on_missed="coalesce", group="io"))
        clock3.set(datetime(2026, 4, 6, 9, 5))
        self.assertEqual(
            sched3.tick(),
            [ScheduledRun("b_peer", t0, datetime(2026, 4, 6, 9, 5))],
        )

    def test_older_unpicked_slots_dropped_even_when_picked_slots_stay_pending(self) -> None:
        # catch_up with max_catch_up=1 picks only 09:20 (dropping 09:00, 09:10 immediately).
        # If 09:20 is left pending due to max_per_tick=1, 09:00 and 09:10 must stay dropped.
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("a_blocker", every_minutes=30))
        scheduler.add(Job("b_cap1", every_minutes=10, on_missed="catch_up", max_catch_up=1))

        # Advance to 09:20 without ticking: a_blocker has 09:00, b_cap1 picks only [09:20].
        clock.set(datetime(2026, 4, 6, 9, 20))
        runs = scheduler.tick()
        self.assertEqual(
            runs,
            [ScheduledRun("a_blocker", datetime(2026, 4, 6, 9, 0), datetime(2026, 4, 6, 9, 20))],
        )
        # a_blocker ran its single coalesced run (09:00), advancing past 09:20 to 09:30.
        # b_cap1's 09:20 was pending; 09:00 and 09:10 were dropped immediately.
        self.assertEqual(scheduler.next_run("b_cap1"), datetime(2026, 4, 6, 9, 20))
        clock.advance(minutes=1)
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("b_cap1", datetime(2026, 4, 6, 9, 20), datetime(2026, 4, 6, 9, 21))],
        )


class PauseAndNextRunTests(unittest.TestCase):
    def test_indefinite_pause_drops_due_and_during_pause_slots_and_resume_is_exclusive(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("j", every_minutes=10, on_missed="catch_up"))

        # Advance to 09:20 without ticking: 09:00, 09:10, 09:20 are unrun.
        clock.set(datetime(2026, 4, 6, 9, 20))
        self.assertEqual(scheduler.next_run("j"), t0)

        # Pause at 09:20: drops every unrun slot <= 09:20 (including 09:20!).
        scheduler.pause("j")
        self.assertTrue(scheduler.is_paused("j"))
        self.assertIsNone(scheduler.next_run("j"))
        self.assertEqual(scheduler.tick(), [])

        # Advance to 09:40 while paused, then resume at 09:40.
        # 09:30 fell during pause -> dropped.
        # 09:40 is AT resume time (exclusive end of pause) -> active!
        clock.set(datetime(2026, 4, 6, 9, 40))
        scheduler.resume("j")
        self.assertFalse(scheduler.is_paused("j"))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 40))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("j", datetime(2026, 4, 6, 9, 40), datetime(2026, 4, 6, 9, 40))],
        )

    def test_timed_pause_boundaries_and_auto_expiry_without_intermediate_tick(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("j", every_minutes=10, on_missed="catch_up"))

        # Pause at 09:00 until 09:20 (09:00 dropped, 09:10 dropped, 09:20 active!).
        scheduler.pause("j", until=datetime(2026, 4, 6, 9, 20))
        self.assertTrue(scheduler.is_paused("j"))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 20))

        # 1 microsecond before until: still paused, tick emits nothing.
        clock.set(datetime(2026, 4, 6, 9, 19, 59, 999999))
        self.assertTrue(scheduler.is_paused("j"))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 20))
        self.assertEqual(scheduler.tick(), [])

        # Skip straight to 09:35 without calling tick() at 09:20!
        # 09:20 and 09:30 are active and must both run under catch_up.
        clock.set(datetime(2026, 4, 6, 9, 35))
        self.assertFalse(scheduler.is_paused("j"))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 20))
        runs = scheduler.tick()
        self.assertEqual(
            [r.scheduled_for for r in runs],
            [datetime(2026, 4, 6, 9, 20), datetime(2026, 4, 6, 9, 30)],
        )

    def test_timed_pause_one_microsecond_past_slot_drops_that_slot(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("j", every_minutes=10, on_missed="catch_up"))

        scheduler.pause("j", until=datetime(2026, 4, 6, 9, 20, 0, 1))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 30))

        clock.set(datetime(2026, 4, 6, 9, 30))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("j", datetime(2026, 4, 6, 9, 30), datetime(2026, 4, 6, 9, 30))],
        )

    def test_replacing_existing_pause_until_value(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("j", every_minutes=10, on_missed="catch_up"))

        # Timed -> shorter timed
        scheduler.pause("j", until=datetime(2026, 4, 6, 10, 0))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 10, 0))
        scheduler.pause("j", until=datetime(2026, 4, 6, 9, 20))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 20))

        # Shorter timed -> indefinite
        scheduler.pause("j", until=None)
        self.assertIsNone(scheduler.next_run("j"))

        # Indefinite -> timed
        scheduler.pause("j", until=datetime(2026, 4, 6, 9, 30))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 30))

        # Also test pause_all replacement
        scheduler.pause_all(until=datetime(2026, 4, 6, 11, 0))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 11, 0))
        scheduler.pause_all(until=datetime(2026, 4, 6, 9, 40))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 40))
        scheduler.pause_all(until=None)
        self.assertIsNone(scheduler.next_run("j"))
        scheduler.pause_all(until=datetime(2026, 4, 6, 9, 40))
        self.assertEqual(scheduler.next_run("j"), datetime(2026, 4, 6, 9, 40))

    def test_resume_noop_when_not_active_including_expired_timed_pause(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("b", every_minutes=10, on_missed="catch_up"))

        # Never paused: overdue slots stay intact when resume / resume_all are called.
        clock.set(datetime(2026, 4, 6, 9, 15))
        scheduler.resume("a")
        scheduler.resume_all()
        self.assertEqual(
            [r.scheduled_for for r in scheduler.tick() if r.job == "a"],
            [datetime(2026, 4, 6, 9, 0), datetime(2026, 4, 6, 9, 10)],
        )

        # Timed per-job pause until 09:30; expired by 09:45 -> resume("a") must keep 09:30 & 09:40!
        clock.set(datetime(2026, 4, 6, 9, 20))
        scheduler.pause("a", until=datetime(2026, 4, 6, 9, 30))
        clock.set(datetime(2026, 4, 6, 9, 45))
        scheduler.resume("a")
        self.assertEqual(scheduler.next_run("a"), datetime(2026, 4, 6, 9, 30))

        # Timed global pause until 10:00; expired by 10:15 -> resume_all() must keep 10:00 & 10:10!
        clock.set(datetime(2026, 4, 6, 9, 50))
        scheduler.pause_all(until=datetime(2026, 4, 6, 10, 0))
        clock.set(datetime(2026, 4, 6, 10, 15))
        scheduler.resume_all()
        self.assertEqual(scheduler.next_run("b"), datetime(2026, 4, 6, 10, 0))
        runs = [r for r in scheduler.tick() if r.job == "b"]
        self.assertEqual(
            [r.scheduled_for for r in runs],
            [datetime(2026, 4, 6, 10, 0), datetime(2026, 4, 6, 10, 10)],
        )

    def test_global_pause_applies_to_newly_added_jobs_and_tracks_independently_of_job_pause(self) -> None:
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("early", every_minutes=10, on_missed="catch_up"))

        # Global pause until 09:40
        scheduler.pause_all(until=datetime(2026, 4, 6, 9, 40))

        # Add a job while global pause is active.
        clock.set(datetime(2026, 4, 6, 9, 5))
        scheduler.add(Job("late_add", every_minutes=10, on_missed="catch_up"))
        self.assertTrue(scheduler.is_paused("late_add"))
        self.assertEqual(scheduler.next_run("late_add"), datetime(2026, 4, 6, 9, 45))
        self.assertEqual(scheduler.tick(), [])

        # Per-job pause on early until 09:20 (shorter) and on late_add until 10:00 (longer).
        scheduler.pause("early", until=datetime(2026, 4, 6, 9, 20))
        scheduler.pause("late_add", until=datetime(2026, 4, 6, 10, 0))
        self.assertEqual(scheduler.next_run("early"), datetime(2026, 4, 6, 9, 40))
        self.assertEqual(scheduler.next_run("late_add"), datetime(2026, 4, 6, 10, 5))

        # resume_all at 09:10 ends ONLY global pause: early stays paused until 09:20, late_add until 10:00.
        clock.set(datetime(2026, 4, 6, 9, 10))
        scheduler.resume_all()
        self.assertTrue(scheduler.is_paused("early"))
        self.assertTrue(scheduler.is_paused("late_add"))
        self.assertEqual(scheduler.next_run("early"), datetime(2026, 4, 6, 9, 20))
        self.assertEqual(scheduler.next_run("late_add"), datetime(2026, 4, 6, 10, 5))

        # Indefinite global pause combined with timed per-job pause -> next_run is None.
        scheduler.pause_all()
        self.assertIsNone(scheduler.next_run("early"))
        self.assertIsNone(scheduler.next_run("late_add"))

        # resume("early") ends ONLY early's own pause; global pause still holds.
        scheduler.resume("early")
        self.assertTrue(scheduler.is_paused("early"))
        self.assertIsNone(scheduler.next_run("early"))

        # resume_all() at 09:15 (before early's original 09:20 until) unpauses early immediately,
        # while late_add stays paused until 10:00.
        clock.set(datetime(2026, 4, 6, 9, 15))
        scheduler.resume_all()
        self.assertFalse(scheduler.is_paused("early"))
        self.assertTrue(scheduler.is_paused("late_add"))
        self.assertEqual(scheduler.next_run("early"), datetime(2026, 4, 6, 9, 20))
        self.assertEqual(scheduler.next_run("late_add"), datetime(2026, 4, 6, 10, 5))

    def test_next_run_interaction_with_days_and_timed_pause(self) -> None:
        # 2026-04-06 is Monday. Job runs only on Mon & Thu at 09:00.
        mon = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(mon)
        scheduler = Scheduler(clock)
        scheduler.add(Job("mon_thu", every_minutes=1440, days=["mon", "thu"]))

        # Pause until Tuesday 09:00 -> next_run must be Thursday 09:00, not Tuesday!
        scheduler.pause("mon_thu", until=datetime(2026, 4, 7, 9, 0))
        self.assertEqual(scheduler.next_run("mon_thu"), datetime(2026, 4, 9, 9, 0))

        # Pause until Thursday 09:00 (exclusive) -> Thursday 09:00 IS active!
        scheduler.pause("mon_thu", until=datetime(2026, 4, 9, 9, 0))
        self.assertEqual(scheduler.next_run("mon_thu"), datetime(2026, 4, 9, 9, 0))

        # Pause until Thursday 09:01 -> Thursday 09:00 is dropped; next_run is next Monday 09:00!
        scheduler.pause("mon_thu", until=datetime(2026, 4, 9, 9, 1))
        self.assertEqual(scheduler.next_run("mon_thu"), datetime(2026, 4, 13, 9, 0))

    def test_pause_drops_pending_runs_from_max_per_tick_or_group_skip(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("a", every_minutes=15, group="g"))
        scheduler.add(Job("b", every_minutes=15, group="g"))

        # At 09:00, "a" runs and "b" is left pending at 09:00.
        self.assertEqual([r.job for r in scheduler.tick()], ["a"])
        self.assertEqual(scheduler.next_run("b"), t0)

        # Pause "b" at 09:05 then resume at 09:06 -> pending 09:00 was dropped!
        clock.set(datetime(2026, 4, 6, 9, 5))
        scheduler.pause("b")
        clock.set(datetime(2026, 4, 6, 9, 6))
        scheduler.resume("b")
        self.assertEqual(scheduler.next_run("b"), datetime(2026, 4, 6, 9, 15))
        self.assertEqual(scheduler.tick(), [])

    def test_pause_all_drops_overdue_slots_for_all_jobs(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("b", every_minutes=15, on_missed="catch_up"))

        clock.set(datetime(2026, 4, 6, 9, 30))  # a: 09:00..09:30 due; b: 09:00,09:15,09:30 due
        scheduler.pause_all()
        clock.set(datetime(2026, 4, 6, 9, 31))
        scheduler.resume_all()

        self.assertEqual(scheduler.next_run("a"), datetime(2026, 4, 6, 9, 40))
        self.assertEqual(scheduler.next_run("b"), datetime(2026, 4, 6, 9, 45))
        self.assertEqual(scheduler.tick(), [])

    def test_next_run_before_tick_shows_overdue_slot_even_for_skip_past_grace(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock)
        scheduler.add(Job("s", every_minutes=10, on_missed="skip", grace_minutes=1))

        clock.set(datetime(2026, 4, 6, 9, 5))
        self.assertEqual(scheduler.next_run("s"), t0)
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("s"), datetime(2026, 4, 6, 9, 10))


class InteractionAndScaleTests(unittest.TestCase):
    def test_combined_days_catch_up_group_max_per_tick_and_pauses(self) -> None:
        # Monday 2026-04-06 09:00
        clock = FakeClock(datetime(2026, 4, 6, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=2)
        scheduler.add(
            Job(
                "db_sync",
                every_minutes=30,
                days=["mon", "tue"],
                on_missed="catch_up",
                max_catch_up=3,
                group="db",
            )
        )
        scheduler.add(
            Job(
                "db_backup",
                every_minutes=30,
                days=["mon", "tue"],
                on_missed="coalesce",
                group="db",
            )
        )
        scheduler.add(
            Job(
                "metrics",
                every_minutes=30,
                days=["mon", "tue"],
                on_missed="skip",
                grace_minutes=10,
            )
        )

        # Jump to 10:35 (slots: 09:00, 09:30, 10:00, 10:30).
        # - db_sync picks [09:30, 10:00, 10:30] (09:00 dropped by max_catch_up=3).
        # - db_backup picks [10:30].
        # - metrics picks [10:30] (10:35 - 10:30 = 5m <= 10m grace).
        # Sorted candidates: (09:30, db_sync), (10:00, db_sync), (10:30, db_backup), (10:30, db_sync), (10:30, metrics).
        # Tick 1 at 10:35:
        # - (09:30, db_sync) emits (1/2, group db used).
        # - (10:00, db_sync) skipped (group db).
        # - (10:30, db_backup) skipped (group db).
        # - (10:30, db_sync) skipped (group db).
        # - (10:30, metrics) emits (2/2).
        clock.set(datetime(2026, 4, 6, 10, 35))
        r1 = scheduler.tick()
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in r1],
            [
                ("db_sync", datetime(2026, 4, 6, 9, 30)),
                ("metrics", datetime(2026, 4, 6, 10, 30)),
            ],
        )
        self.assertEqual(scheduler.next_run("db_sync"), datetime(2026, 4, 6, 10, 0))
        self.assertEqual(scheduler.next_run("db_backup"), datetime(2026, 4, 6, 10, 30))
        self.assertEqual(scheduler.next_run("metrics"), datetime(2026, 4, 6, 11, 0))

        # Tick 2 at 10:36:
        # - db_sync has [10:00, 10:30]; db_backup has [10:30].
        # - (10:00, db_sync) emits (1/2, group db used); remaining skipped.
        clock.set(datetime(2026, 4, 6, 10, 36))
        r2 = scheduler.tick()
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in r2],
            [("db_sync", datetime(2026, 4, 6, 10, 0))],
        )

        # Tick 3 at 10:37:
        # - (10:30, db_backup) vs (10:30, db_sync) -> alphabetical "db_backup" wins!
        clock.set(datetime(2026, 4, 6, 10, 37))
        r3 = scheduler.tick()
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in r3],
            [("db_backup", datetime(2026, 4, 6, 10, 30))],
        )
        self.assertEqual(scheduler.next_run("db_backup"), datetime(2026, 4, 6, 11, 0))
        self.assertEqual(scheduler.next_run("db_sync"), datetime(2026, 4, 6, 10, 30))

        # Tick 4 at 10:38: db_sync finishes 10:30.
        clock.set(datetime(2026, 4, 6, 10, 38))
        r4 = scheduler.tick()
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in r4],
            [("db_sync", datetime(2026, 4, 6, 10, 30))],
        )
        self.assertEqual(scheduler.next_run("db_sync"), datetime(2026, 4, 6, 11, 0))

    def test_past_start_at_with_days_filter_anchors_grid_and_skips_pre_add_slots(self) -> None:
        # Mon 2026-04-06 09:00 start_at, every 180m (3h), days=["mon", "wed"].
        # Added on Wed 2026-04-08 04:00 (between Wed 03:00 and Wed 06:00 on the Mon-anchored grid).
        # Pre-add slots (Mon slots and Wed 00:00, Wed 03:00) must not be due; first slot is Wed 06:00.
        start = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(datetime(2026, 4, 8, 4, 0))
        scheduler = Scheduler(clock)
        scheduler.add(
            Job(
                "past_days",
                every_minutes=180,
                start_at=start,
                days=["mon", "wed"],
                on_missed="catch_up",
            )
        )
        self.assertEqual(scheduler.next_run("past_days"), datetime(2026, 4, 8, 6, 0))
        self.assertEqual(scheduler.tick(), [])

        clock.set(datetime(2026, 4, 8, 9, 0))
        self.assertEqual(
            [r.scheduled_for for r in scheduler.tick()],
            [datetime(2026, 4, 8, 6, 0), datetime(2026, 4, 8, 9, 0)],
        )

    def test_many_jobs_with_groups_and_max_per_tick(self) -> None:
        t0 = datetime(2026, 4, 6, 9, 0)
        clock = FakeClock(t0)
        scheduler = Scheduler(clock, max_per_tick=10)
        for i in range(50):
            scheduler.add(Job(f"job_{i:02d}", every_minutes=15, group=f"g_{i % 10}"))

        # 50 jobs across 10 groups, 5 per group; max_per_tick=10 emits 1 from each of the 10 groups.
        for batch in range(5):
            runs = scheduler.tick()
            self.assertEqual(len(runs), 10)
            self.assertEqual(
                [r.job for r in runs],
                [f"job_{batch * 10 + j:02d}" for j in range(10)],
            )
            clock.advance(minutes=1)
        self.assertEqual(scheduler.tick(), [])


if __name__ == "__main__":
    unittest.main()
