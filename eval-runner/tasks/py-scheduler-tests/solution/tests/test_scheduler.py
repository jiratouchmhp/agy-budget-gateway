import unittest
from datetime import datetime, timedelta, timezone

from cadence import Job, ScheduledRun, Scheduler, SchedulerError
from cadence.models import Job as ModelJob
from cadence.scheduler import Scheduler as ModuleScheduler

MON = datetime(2026, 4, 6, 0, 0)
TUE = datetime(2026, 4, 7, 0, 0)
WED = datetime(2026, 4, 8, 0, 0)
FRI = datetime(2026, 4, 10, 0, 0)
SAT = datetime(2026, 4, 11, 0, 0)
SUN = datetime(2026, 4, 12, 0, 0)
NEXT_MON = datetime(2026, 4, 13, 0, 0)


def at(day: datetime, hour: int, minute: int = 0, second: int = 0) -> datetime:
    return day.replace(hour=hour, minute=minute, second=second)


class Clock:
    def __init__(self, current: datetime) -> None:
        self.current = current
        self.calls = 0

    def __call__(self) -> datetime:
        self.calls += 1
        return self.current

    def set(self, moment: datetime) -> None:
        self.current = moment

    def advance(self, **kwargs: int) -> None:
        self.current += timedelta(**kwargs)


class ValidationAndLifecycleTests(unittest.TestCase):
    def test_public_exports_and_error_hierarchy(self):
        self.assertIs(Job, ModelJob)
        self.assertIs(Scheduler, ModuleScheduler)
        self.assertTrue(issubclass(SchedulerError, ValueError))

    def test_rejects_invalid_jobs_without_changing_state(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("existing", every_minutes=10))

        bad_jobs = [
            Job("", every_minutes=10),
            Job("   ", every_minutes=10),
            Job("existing", every_minutes=15),
            Job("a", every_minutes=0),
            Job("a", every_minutes=-5),
            Job("a", every_minutes=1441),
            Job("a", every_minutes=True),
            Job("a", every_minutes=False),
            Job("a", every_minutes=10, grace_minutes=-1),
            Job("a", every_minutes=10, grace_minutes=10),
            Job("a", every_minutes=10, grace_minutes=True),
            Job("a", every_minutes=10, on_missed="later"),
            Job("a", every_minutes=10, on_missed=["skip"]),  # type: ignore[arg-type]
            Job("a", every_minutes=10, on_missed="catch_up", max_catch_up=0),
            Job("a", every_minutes=10, on_missed="skip", max_catch_up=0),
            Job("a", every_minutes=10, on_missed="catch_up", max_catch_up=True),
            Job("a", every_minutes=10, days=[]),
            Job("a", every_minutes=10, days=set()),
            Job("a", every_minutes=10, days="mon"),
            Job("a", every_minutes=10, days=b"mon"),
            Job("a", every_minutes=10, days=bytearray(b"mon")),
            Job("a", every_minutes=10, days=123),  # type: ignore[arg-type]
            Job("a", every_minutes=10, days=[["mon"]]),  # type: ignore[list-item]
            Job("a", every_minutes=10, days=["MON"]),
            Job("a", every_minutes=10, days=["monday"]),
            Job("a", every_minutes=10, start_at=datetime(2026, 4, 6, 9, 0, tzinfo=timezone.utc)),
        ]
        for bad in bad_jobs:
            with self.subTest(bad=bad):
                with self.assertRaises(SchedulerError):
                    scheduler.add(bad)

        self.assertEqual(scheduler.job_names(), ["existing"])
        self.assertEqual(scheduler.next_run("existing"), at(MON, 9, 0))

    def test_aware_clock_and_unknown_jobs_raise(self):
        aware_scheduler = Scheduler(lambda: datetime(2026, 4, 6, 9, 0, tzinfo=timezone.utc))
        with self.assertRaises(SchedulerError):
            aware_scheduler.tick()

        scheduler = Scheduler(Clock(at(MON, 9, 0)))
        for action in (
            lambda: Scheduler(None),  # type: ignore[arg-type]
            lambda: scheduler.add(None),  # type: ignore[arg-type]
            lambda: scheduler.remove("missing"),
            lambda: scheduler.remove([]),  # type: ignore[arg-type]
            lambda: scheduler.pause("missing"),
            lambda: scheduler.pause([]),  # type: ignore[arg-type]
            lambda: scheduler.resume("missing"),
            lambda: scheduler.resume([]),  # type: ignore[arg-type]
            lambda: scheduler.is_paused("missing"),
            lambda: scheduler.is_paused([]),  # type: ignore[arg-type]
            lambda: scheduler.next_run("missing"),
            lambda: scheduler.next_run([]),  # type: ignore[arg-type]
        ):
            with self.assertRaises(SchedulerError):
                action()

    def test_remove_allows_readding_fresh_unpaused_job_and_names_are_exact(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("Job", every_minutes=30))
        scheduler.add(Job("job", every_minutes=30))
        self.assertEqual(scheduler.job_names(), ["Job", "job"])

        scheduler.pause("job")
        scheduler.remove("job")
        self.assertEqual(scheduler.job_names(), ["Job"])

        scheduler.add(Job("job", every_minutes=15))
        self.assertFalse(scheduler.is_paused("job"))
        self.assertEqual(scheduler.next_run("job"), at(MON, 9, 0))

    def test_remove_and_readd_does_not_leak_old_pause_expiry(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("sync", every_minutes=15))
        scheduler.pause("sync", until=at(MON, 10, 0))
        scheduler.remove("sync")

        clock.set(at(MON, 9, 5))
        scheduler.add(Job("sync", every_minutes=15))
        scheduler.pause("sync", until=at(MON, 12, 0))

        clock.set(at(MON, 10, 0))
        self.assertTrue(scheduler.is_paused("sync"))
        self.assertEqual(scheduler.tick(), [])

    def test_reads_clock_once_per_time_dependent_call(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        for call in (
            lambda: scheduler.add(Job("a", every_minutes=10)),
            lambda: scheduler.add(Job("b", every_minutes=10)),
            lambda: scheduler.tick(),
            lambda: scheduler.next_run("a"),
            lambda: scheduler.is_paused("a"),
            lambda: scheduler.pause("a"),
            lambda: scheduler.resume("a"),
        ):
            before = clock.calls
            call()
            self.assertEqual(clock.calls - before, 1)


class SlotAndCadenceTests(unittest.TestCase):
    def test_exact_boundary_and_no_duplicate_on_same_tick(self):
        clock = Clock(at(MON, 8, 59, 59))
        scheduler = Scheduler(clock)
        scheduler.add(Job("sync", every_minutes=15, start_at=at(MON, 9, 0)))

        self.assertEqual(scheduler.tick(), [])
        clock.set(at(MON, 9, 0))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("sync", at(MON, 9, 0), at(MON, 9, 0))],
        )
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("sync"), at(MON, 9, 15))

    def test_preserves_seconds_from_start_at(self):
        clock = Clock(at(MON, 9, 0, 30))
        scheduler = Scheduler(clock)
        scheduler.add(Job("sync", every_minutes=5, start_at=at(MON, 9, 0, 30)))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("sync", at(MON, 9, 0, 30), at(MON, 9, 0, 30))],
        )
        clock.set(at(MON, 9, 5, 29))
        self.assertEqual(scheduler.tick(), [])
        clock.set(at(MON, 9, 5, 30))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("sync", at(MON, 9, 5, 30), at(MON, 9, 5, 30))],
        )

    def test_past_start_not_replayed_and_keeps_grid_anchor(self):
        clock = Clock(at(MON, 10, 0))
        scheduler = Scheduler(clock)
        scheduler.add(
            Job("catch", every_minutes=15, start_at=at(MON, 9, 0), on_missed="catch_up")
        )
        scheduler.add(
            Job("shifted", every_minutes=15, start_at=at(MON, 9, 5), on_missed="coalesce")
        )
        scheduler.add(
            Job(
                "skip_grace",
                every_minutes=15,
                start_at=at(MON, 9, 5),
                on_missed="skip",
                grace_minutes=12,
            )
        )

        self.assertEqual(scheduler.next_run("catch"), at(MON, 10, 0))
        self.assertEqual(scheduler.next_run("shifted"), at(MON, 10, 5))
        self.assertEqual(scheduler.next_run("skip_grace"), at(MON, 10, 5))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("catch", at(MON, 10, 0), at(MON, 10, 0))],
        )

        clock.set(at(MON, 10, 5))
        self.assertEqual(
            scheduler.tick(),
            [
                ScheduledRun("shifted", at(MON, 10, 5), at(MON, 10, 5)),
                ScheduledRun("skip_grace", at(MON, 10, 5), at(MON, 10, 5)),
            ],
        )


class WeekdayTests(unittest.TestCase):
    def test_mutating_days_after_add_has_no_effect(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        days = {"mon"}
        scheduler.add(Job("mon_only", every_minutes=1440, days=days))
        self.assertEqual(len(scheduler.tick()), 1)

        days.add("tue")
        days.remove("mon")
        self.assertEqual(scheduler.next_run("mon_only"), at(NEXT_MON, 9, 0))
        clock.set(at(TUE, 9, 0))
        self.assertEqual(scheduler.tick(), [])
        clock.set(at(NEXT_MON, 9, 0))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("mon_only", at(NEXT_MON, 9, 0), at(NEXT_MON, 9, 0))],
        )

    def test_duplicate_days_allowed_and_start_on_off_day_skipped(self):
        clock = Clock(at(FRI, 12, 0))
        scheduler = Scheduler(clock)
        scheduler.add(
            Job("weekly", every_minutes=60, start_at=at(SAT, 9, 0), days=["mon", "mon"])
        )
        self.assertEqual(scheduler.next_run("weekly"), at(NEXT_MON, 0, 0))
        clock.set(at(SAT, 9, 0))
        self.assertEqual(scheduler.tick(), [])
        clock.set(at(NEXT_MON, 0, 0))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("weekly", at(NEXT_MON, 0, 0), at(NEXT_MON, 0, 0))],
        )

    def test_crossing_off_days_preserves_grid_phase(self):
        clock = Clock(at(FRI, 23, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("bi_hourly", every_minutes=120, days=("mon", "fri")))

        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("bi_hourly", at(FRI, 23, 0), at(FRI, 23, 0))],
        )
        self.assertEqual(scheduler.next_run("bi_hourly"), at(NEXT_MON, 1, 0))
        clock.set(at(NEXT_MON, 0, 0))
        self.assertEqual(scheduler.tick(), [])
        clock.set(at(NEXT_MON, 1, 0))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("bi_hourly", at(NEXT_MON, 1, 0), at(NEXT_MON, 1, 0))],
        )


class MissedRunAndOrderTests(unittest.TestCase):
    def test_skip_grace_boundary_and_on_time_slot_after_gap(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("strict", every_minutes=15, on_missed="skip"))
        scheduler.add(Job("grace", every_minutes=15, on_missed="skip", grace_minutes=5))
        self.assertEqual(len(scheduler.tick()), 2)

        clock.set(at(MON, 9, 16))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("grace", at(MON, 9, 15), at(MON, 9, 16))],
        )

        # Skip 09:30 and land exactly on the 09:45 slot.
        clock.set(at(MON, 9, 45))
        self.assertEqual(
            scheduler.tick(),
            [
                ScheduledRun("grace", at(MON, 9, 45), at(MON, 9, 45)),
                ScheduledRun("strict", at(MON, 9, 45), at(MON, 9, 45)),
            ],
        )

        # Skip 10:00 and land at the exact 5-minute grace edge of 10:15.
        clock.set(at(MON, 10, 20))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("grace", at(MON, 10, 15), at(MON, 10, 20))],
        )
        # Re-ticking still inside or right after grace does not replay 10:15.
        self.assertEqual(scheduler.tick(), [])

        # 1 second past grace edge for 10:30 is skipped.
        clock.set(at(MON, 10, 35, 1))
        self.assertEqual(scheduler.tick(), [])

    def test_coalesce_emits_only_latest_due_slot(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("report", every_minutes=15))
        scheduler.tick()

        clock.set(at(MON, 9, 50))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("report", at(MON, 9, 45), at(MON, 9, 50))],
        )
        self.assertEqual(scheduler.tick(), [])

    def test_catch_up_respects_max_catch_up_and_drops_older_permanently(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("all", every_minutes=15, on_missed="catch_up"))
        scheduler.add(Job("capped", every_minutes=15, on_missed="catch_up", max_catch_up=2))
        scheduler.tick()

        clock.set(at(MON, 10, 5))
        runs = scheduler.tick()
        all_times = [r.scheduled_for for r in runs if r.job == "all"]
        capped_times = [r.scheduled_for for r in runs if r.job == "capped"]
        self.assertEqual(
            all_times,
            [at(MON, 9, 15), at(MON, 9, 30), at(MON, 9, 45), at(MON, 10, 0)],
        )
        self.assertEqual(capped_times, [at(MON, 9, 45), at(MON, 10, 0)])
        self.assertEqual(scheduler.tick(), [])

    def test_catch_up_skips_off_days_and_tick_on_off_day_emits_overdue(self):
        clock = Clock(at(FRI, 22, 0))
        scheduler = Scheduler(clock)
        scheduler.add(
            Job("catch", every_minutes=60, days=("mon", "fri"), on_missed="catch_up")
        )
        scheduler.add(
            Job("coal", every_minutes=60, days=("mon", "fri"), on_missed="coalesce")
        )
        scheduler.tick()

        clock.set(at(SAT, 10, 0))
        self.assertEqual(
            scheduler.tick(),
            [
                ScheduledRun("catch", at(FRI, 23, 0), at(SAT, 10, 0)),
                ScheduledRun("coal", at(FRI, 23, 0), at(SAT, 10, 0)),
            ],
        )

        # Jump from Fri 23:00 (already ran) across Sun into Mon 01:00.
        clock.set(at(NEXT_MON, 1, 0))
        runs = scheduler.tick()
        self.assertEqual(
            runs,
            [
                ScheduledRun("catch", at(NEXT_MON, 0, 0), at(NEXT_MON, 1, 0)),
                ScheduledRun("catch", at(NEXT_MON, 1, 0), at(NEXT_MON, 1, 0)),
                ScheduledRun("coal", at(NEXT_MON, 1, 0), at(NEXT_MON, 1, 0)),
            ],
        )

    def test_max_catch_up_excludes_disallowed_days_from_cap(self):
        clock = Clock(at(MON, 0, 0))
        scheduler = Scheduler(clock)
        scheduler.add(
            Job("mw", every_minutes=720, days=("mon", "wed"), on_missed="catch_up", max_catch_up=3)
        )
        # Raw candidates include Tue 00:00 and Tue 12:00, which are not scheduled slots.
        clock.set(at(WED, 15, 0))
        self.assertEqual(
            [r.scheduled_for for r in scheduler.tick()],
            [at(MON, 12, 0), at(WED, 0, 0), at(WED, 12, 0)],
        )

    def test_tick_sorts_by_scheduled_for_then_job_name(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("zeta", every_minutes=15, start_at=at(MON, 9, 10), on_missed="catch_up"))
        scheduler.add(Job("beta", every_minutes=20, start_at=at(MON, 9, 20), on_missed="catch_up"))
        scheduler.add(Job("alpha", every_minutes=20, start_at=at(MON, 9, 20), on_missed="catch_up"))

        clock.set(at(MON, 9, 30))
        runs = scheduler.tick()
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in runs],
            [
                ("zeta", at(MON, 9, 10)),
                ("alpha", at(MON, 9, 20)),
                ("beta", at(MON, 9, 20)),
                ("zeta", at(MON, 9, 25)),
            ],
        )


class PauseTests(unittest.TestCase):
    def test_pause_validation_leaves_job_unchanged(self):
        clock = Clock(at(MON, 9, 20))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15, start_at=at(MON, 9, 20)))
        scheduler.tick()
        clock.set(at(MON, 9, 40))  # 09:35 is overdue.

        for bad_until in (
            at(MON, 9, 40),
            at(MON, 9, 39),
            datetime(2026, 4, 6, 10, 0, tzinfo=timezone.utc),
        ):
            with self.assertRaises(SchedulerError):
                scheduler.pause("a", until=bad_until)

        self.assertFalse(scheduler.is_paused("a"))
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 35))

    def test_paused_slots_are_not_replayed_on_resume(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15, on_missed="catch_up"))
        scheduler.tick()

        clock.set(at(MON, 9, 10))
        scheduler.pause("a")
        self.assertTrue(scheduler.is_paused("a"))
        self.assertIsNone(scheduler.next_run("a"))

        clock.set(at(MON, 9, 40))
        self.assertEqual(scheduler.tick(), [])
        scheduler.resume("a")
        self.assertFalse(scheduler.is_paused("a"))
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 45))

        clock.set(at(MON, 9, 45))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("a", at(MON, 9, 45), at(MON, 9, 45))],
        )

    def test_pause_drops_overdue_and_exact_slots_even_if_resumed_immediately(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15, on_missed="catch_up"))
        scheduler.tick()

        clock.set(at(MON, 9, 30))  # 09:15 overdue, 09:30 exact.
        scheduler.pause("a")
        scheduler.resume("a")
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 45))

    def test_resume_at_exact_slot_allows_that_slot(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15, on_missed="skip"))
        scheduler.tick()

        clock.set(at(MON, 9, 10))
        scheduler.pause("a")
        clock.set(at(MON, 9, 30))
        scheduler.resume("a")
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("a", at(MON, 9, 30), at(MON, 9, 30))],
        )

    def test_timed_pause_ends_at_until_not_tick_time_and_late_resume_is_noop(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15, on_missed="catch_up"))
        scheduler.tick()

        clock.set(at(MON, 9, 10))
        scheduler.pause("a", until=at(MON, 9, 30))
        self.assertTrue(scheduler.is_paused("a"))
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 30))

        # Jump strictly past until without calling tick.
        clock.set(at(MON, 9, 50))
        self.assertFalse(scheduler.is_paused("a"))
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 30))
        scheduler.resume("a")  # Already active; must not drop 09:30 or 09:45.
        self.assertEqual(
            scheduler.tick(),
            [
                ScheduledRun("a", at(MON, 9, 30), at(MON, 9, 50)),
                ScheduledRun("a", at(MON, 9, 45), at(MON, 9, 50)),
            ],
        )

    def test_timed_pause_with_early_resume_and_replace_until(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=15, on_missed="coalesce"))
        scheduler.tick()

        clock.set(at(MON, 9, 10))
        scheduler.pause("a", until=at(MON, 10, 30))
        self.assertEqual(scheduler.next_run("a"), at(MON, 10, 30))

        clock.set(at(MON, 9, 12))
        scheduler.resume("a")
        self.assertFalse(scheduler.is_paused("a"))
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 15))

        clock.set(at(MON, 9, 15))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("a", at(MON, 9, 15), at(MON, 9, 15))],
        )

        # Replacing until while paused updates next_run; passing None makes it indefinite.
        scheduler.pause("a", until=at(MON, 10, 0))
        scheduler.pause("a", until=at(MON, 9, 30))
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 30))
        scheduler.pause("a")
        self.assertIsNone(scheduler.next_run("a"))

    def test_timed_pause_until_on_off_day_skips_to_allowed_day(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=60, days=("mon", "wed")))
        scheduler.tick()

        clock.set(at(MON, 9, 10))
        scheduler.pause("a", until=at(TUE, 12, 0))
        self.assertEqual(scheduler.next_run("a"), at(WED, 0, 0))

    def test_skip_grace_does_not_revive_slot_dropped_by_timed_pause(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("s", every_minutes=10, on_missed="skip", grace_minutes=5))
        scheduler.tick()

        clock.set(at(MON, 9, 5))
        scheduler.pause("s", until=at(MON, 9, 12))
        clock.set(at(MON, 9, 13))
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("s"), at(MON, 9, 20))


class TickLimitAndGroupTests(unittest.TestCase):
    def test_invalid_max_per_tick_and_group_rejected(self):
        clock = Clock(at(MON, 9, 0))
        for bad in (0, -1, True, False, 1.5, "2"):
            with self.assertRaises(SchedulerError):
                Scheduler(clock, max_per_tick=bad)  # type: ignore[arg-type]

        scheduler = Scheduler(clock)
        for bad_group in ("", "   ", 123):
            with self.assertRaises(SchedulerError):
                scheduler.add(Job("a", every_minutes=10, group=bad_group))  # type: ignore[arg-type]
        self.assertEqual(scheduler.job_names(), [])

    def test_max_per_tick_defers_excess_and_sorts_before_cutting(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("alpha", every_minutes=15, start_at=at(MON, 9, 20), on_missed="catch_up"))
        scheduler.add(Job("zeta", every_minutes=15, start_at=at(MON, 9, 10), on_missed="catch_up"))

        clock.set(at(MON, 9, 25))
        # zeta@09:10 must beat alpha@09:20 despite name order.
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("zeta", at(MON, 9, 10), at(MON, 9, 25))],
        )
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("alpha", at(MON, 9, 20), at(MON, 9, 25))],
        )
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("zeta", at(MON, 9, 25), at(MON, 9, 25))],
        )
        self.assertEqual(scheduler.tick(), [])

    def test_deferred_job_keeps_policy_drops_and_reevaluates_on_clock_advance(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("a_first", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("b_cap", every_minutes=10, on_missed="catch_up", max_catch_up=2))
        scheduler.add(Job("c_skip", every_minutes=10, on_missed="skip", grace_minutes=3))
        scheduler.add(Job("d_coal", every_minutes=10, on_missed="coalesce"))

        clock.set(at(MON, 9, 22))
        # a_first takes the only run (09:00). Others have 0 emitted, yet their policy drops apply.
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("a_first", at(MON, 9, 0), at(MON, 9, 22))],
        )
        self.assertEqual(scheduler.next_run("b_cap"), at(MON, 9, 10))
        self.assertEqual(scheduler.next_run("c_skip"), at(MON, 9, 20))
        self.assertEqual(scheduler.next_run("d_coal"), at(MON, 9, 20))

        # Advance past c_skip's grace for 09:20 and past d_coal's 09:30 slot.
        scheduler.remove("a_first")
        scheduler.remove("b_cap")
        clock.set(at(MON, 9, 31))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("c_skip", at(MON, 9, 30), at(MON, 9, 31))],
        )
        # c_skip emitted 09:30 (not stale 09:20); next tick emits d_coal@09:30 (coalesced).
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("d_coal", at(MON, 9, 30), at(MON, 9, 31))],
        )

    def test_deferred_skip_expires_when_clock_moves_past_grace(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("a", every_minutes=10, on_missed="coalesce"))
        scheduler.add(Job("b", every_minutes=10, on_missed="skip", grace_minutes=2))

        clock.set(at(MON, 9, 1))
        self.assertEqual(scheduler.tick(), [ScheduledRun("a", at(MON, 9, 0), at(MON, 9, 1))])
        self.assertEqual(scheduler.next_run("b"), at(MON, 9, 0))

        clock.set(at(MON, 9, 3))
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("b"), at(MON, 9, 10))

    def test_pause_drops_deferred_runs(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=1)
        scheduler.add(Job("a", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("b", every_minutes=10, on_missed="catch_up"))

        self.assertEqual(scheduler.tick(), [ScheduledRun("a", at(MON, 9, 0), at(MON, 9, 0))])
        self.assertEqual(scheduler.next_run("b"), at(MON, 9, 0))

        scheduler.pause("b")
        scheduler.resume("b")
        self.assertEqual(scheduler.tick(), [])
        self.assertEqual(scheduler.next_run("b"), at(MON, 9, 10))

    def test_group_limits_one_run_per_tick_including_same_job_and_defers_rest(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock, max_per_tick=2)
        scheduler.add(Job("alpha", every_minutes=10, start_at=at(MON, 9, 20), on_missed="catch_up", group="db"))
        scheduler.add(Job("zeta", every_minutes=10, start_at=at(MON, 9, 10), on_missed="catch_up", group="db"))
        scheduler.add(Job("other", every_minutes=10, start_at=at(MON, 9, 25)))

        clock.set(at(MON, 9, 25))
        # zeta@09:10 wins group "db" (earlier than alpha@09:20); zeta@09:20 and alpha@09:20 are
        # skipped without consuming max_per_tick, so other@09:25 still runs in the same tick.
        self.assertEqual(
            scheduler.tick(),
            [
                ScheduledRun("zeta", at(MON, 9, 10), at(MON, 9, 25)),
                ScheduledRun("other", at(MON, 9, 25), at(MON, 9, 25)),
            ],
        )
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("alpha", at(MON, 9, 20), at(MON, 9, 25))],
        )
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("zeta", at(MON, 9, 20), at(MON, 9, 25))],
        )
        self.assertEqual(scheduler.tick(), [])

    def test_expired_skip_job_does_not_block_peer_in_same_group(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("alpha", every_minutes=10, on_missed="skip", grace_minutes=1, group="db"))
        scheduler.add(Job("zeta", every_minutes=10, on_missed="coalesce", group="db"))

        clock.set(at(MON, 9, 5))
        self.assertEqual(
            scheduler.tick(),
            [ScheduledRun("zeta", at(MON, 9, 0), at(MON, 9, 5))],
        )


class GlobalPauseTests(unittest.TestCase):
    def test_global_pause_validation_and_single_clock_read(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=10, on_missed="catch_up"))
        clock.set(at(MON, 9, 5))

        for bad in (at(MON, 9, 5), at(MON, 9, 4), datetime(2026, 4, 6, 10, 0, tzinfo=timezone.utc)):
            with self.assertRaises(SchedulerError):
                scheduler.pause_all(until=bad)
        self.assertFalse(scheduler.is_paused("a"))
        self.assertEqual(scheduler.next_run("a"), at(MON, 9, 0))

        before = clock.calls
        scheduler.pause_all(until=at(MON, 9, 30))
        self.assertEqual(clock.calls - before, 1)

        before = clock.calls
        scheduler.resume_all()
        self.assertEqual(clock.calls - before, 1)

    def test_global_and_individual_pauses_are_independent(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("indef", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("short", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("long", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("plain", every_minutes=10, on_missed="catch_up"))

        scheduler.pause("indef")
        scheduler.pause("short", until=at(MON, 9, 20))
        scheduler.pause("long", until=at(MON, 10, 0))
        scheduler.pause_all(until=at(MON, 9, 40))

        # Job added during an active global pause is also paused until 09:40.
        clock.set(at(MON, 9, 5))
        scheduler.add(Job("added_mid", every_minutes=10, on_missed="catch_up"))
        self.assertTrue(scheduler.is_paused("added_mid"))
        self.assertEqual(scheduler.next_run("added_mid"), at(MON, 9, 45))

        # next_run combines both pauses: latest until, or None if either is indefinite.
        self.assertIsNone(scheduler.next_run("indef"))
        self.assertEqual(scheduler.next_run("short"), at(MON, 9, 40))
        self.assertEqual(scheduler.next_run("long"), at(MON, 10, 0))
        self.assertEqual(scheduler.next_run("plain"), at(MON, 9, 40))

        # After short's own until (09:20), global pause (09:40) still holds short paused.
        clock.set(at(MON, 9, 25))
        self.assertTrue(scheduler.is_paused("short"))
        self.assertEqual(scheduler.tick(), [])

        # Calling resume("long") clears only long's own pause; it remains paused until 09:40,
        # and then becomes active at 09:40 instead of staying paused until 10:00.
        scheduler.resume("long")
        self.assertTrue(scheduler.is_paused("long"))
        self.assertEqual(scheduler.next_run("long"), at(MON, 9, 40))

        # At 09:45 (global pause ended at 09:40), indef is still paused; others run.
        clock.set(at(MON, 9, 45))
        self.assertTrue(scheduler.is_paused("indef"))
        self.assertFalse(scheduler.is_paused("long"))
        self.assertFalse(scheduler.is_paused("short"))
        runs = scheduler.tick()
        self.assertEqual(
            [(r.job, r.scheduled_for) for r in runs],
            [
                ("long", at(MON, 9, 40)),
                ("plain", at(MON, 9, 40)),
                ("short", at(MON, 9, 40)),
                ("added_mid", at(MON, 9, 45)),
            ],
        )

    def test_resume_all_does_not_clear_individual_pause_and_late_resume_all_is_noop(self):
        clock = Clock(at(MON, 9, 0))
        scheduler = Scheduler(clock)
        scheduler.add(Job("a", every_minutes=10, on_missed="catch_up"))
        scheduler.add(Job("b", every_minutes=10, on_missed="catch_up"))
        scheduler.pause("a")
        scheduler.pause_all()

        clock.set(at(MON, 9, 10))
        scheduler.resume_all()
        self.assertTrue(scheduler.is_paused("a"))
        self.assertFalse(scheduler.is_paused("b"))
        self.assertEqual(scheduler.tick(), [ScheduledRun("b", at(MON, 9, 10), at(MON, 9, 10))])

        # Late resume_all after timed global pause already ended preserves overdue slots.
        scheduler.pause_all(until=at(MON, 9, 20))
        clock.set(at(MON, 9, 35))
        scheduler.resume_all()
        self.assertEqual(
            scheduler.tick(),
            [
                ScheduledRun("b", at(MON, 9, 20), at(MON, 9, 35)),
                ScheduledRun("b", at(MON, 9, 30), at(MON, 9, 35)),
            ],
        )
