"""The scheduler as handed out, plus an equivalent variant and an independent one."""

import hashlib

INIT = r'''from .models import Job, ScheduledRun, SchedulerError
from .scheduler import Scheduler

__all__ = [
    "Job",
    "ScheduledRun",
    "Scheduler",
    "SchedulerError",
]
'''

MODELS = r'''from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime
from typing import Optional


class SchedulerError(ValueError):
    """Raised when a job definition or scheduler call breaks a rule."""


@dataclass(frozen=True)
class Job:
    name: str
    every_minutes: int
    start_at: Optional[datetime] = None
    days: Optional[Collection[str]] = None
    on_missed: str = "coalesce"
    max_catch_up: Optional[int] = None
    grace_minutes: int = 0
    group: Optional[str] = None


@dataclass(frozen=True)
class ScheduledRun:
    job: str
    scheduled_for: datetime
    ran_at: datetime
'''

HISTORY = r'''from dataclasses import dataclass
from datetime import datetime
from typing import Optional


@dataclass(frozen=True)
class RunRecord:
    job: str
    scheduled_for: datetime
    ran_at: datetime
    error: Optional[str] = None


class History:
    """Stores completed and failed job runs in memory."""

    def __init__(self) -> None:
        self.records: list[RunRecord] = []

    def record(
        self,
        job: str,
        scheduled_for: datetime,
        ran_at: datetime,
        error: Optional[str] = None,
    ) -> None:
        self.records.append(RunRecord(job, scheduled_for, ran_at, error))

    def count(self, job: Optional[str] = None) -> int:
        if job is None:
            return len(self.records)
        return sum(1 for item in self.records if item.job == job)
'''

RUNNER = r'''from collections.abc import Callable, Mapping

from .history import History
from .models import ScheduledRun
from .scheduler import Scheduler


class Runner:
    """Calls registered handlers for each due run and records the outcome."""

    def __init__(
        self,
        scheduler: Scheduler,
        handlers: Mapping[str, Callable[[ScheduledRun], None]],
        history: History,
    ) -> None:
        self._scheduler = scheduler
        self._handlers = handlers
        self._history = history

    def step(self) -> int:
        due = self._scheduler.tick()
        for run in due:
            handler = self._handlers.get(run.job)
            if handler is None:
                self._history.record(run.job, run.scheduled_for, run.ran_at, "no handler")
                continue
            try:
                handler(run)
            except Exception as error:
                self._history.record(run.job, run.scheduled_for, run.ran_at, str(error))
            else:
                self._history.record(run.job, run.scheduled_for, run.ran_at)
        return len(due)
'''

SUMMARY = r'''from dataclasses import dataclass
from datetime import datetime
from typing import Optional

from .scheduler import Scheduler


@dataclass(frozen=True)
class JobSummary:
    name: str
    paused: bool
    next_run: Optional[datetime]


def summarize(scheduler: Scheduler) -> list[JobSummary]:
    """Returns one status row per registered job, sorted by name."""
    return [
        JobSummary(
            name=name,
            paused=scheduler.is_paused(name),
            next_run=scheduler.next_run(name),
        )
        for name in scheduler.job_names()
    ]
'''

ORIGINAL = r'''from collections.abc import Callable, Collection
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Optional

from .models import Job, ScheduledRun, SchedulerError

_DAY_NAMES = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
_VALID_DAYS = frozenset(_DAY_NAMES)
_VALID_POLICIES = frozenset(("skip", "coalesce", "catch_up"))
_MIN_MINUTES = 1
_MAX_MINUTES = 1440
_TICK_EPS = timedelta(microseconds=1)


def _is_whole_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_naive(value: object, label: str) -> datetime:
    if not isinstance(value, datetime) or value.tzinfo is not None:
        raise SchedulerError(f"{label} must be a naive UTC datetime")
    return value


def _check_until(until: Optional[datetime], now: datetime) -> None:
    if until is not None:
        _check_naive(until, "until")
        if until <= now:
            raise SchedulerError("until must be strictly after the current time")


@dataclass
class _Entry:
    name: str
    anchor: datetime
    step: timedelta
    allowed_days: Optional[Collection[str]]
    on_missed: str
    max_catch_up: Optional[int]
    grace: timedelta
    grace_minutes: int
    group: Optional[str]
    next_due: datetime
    paused: bool = False
    paused_until: Optional[datetime] = None


def _ceil_slot(anchor: datetime, step: timedelta, target: datetime) -> datetime:
    if target <= anchor:
        return anchor
    delta = target - anchor
    steps = (delta + step - _TICK_EPS) // step
    return anchor + steps * step


def _floor_slot(anchor: datetime, step: timedelta, target: datetime) -> Optional[datetime]:
    if target < anchor:
        return None
    steps = (target - anchor) // step
    return anchor + steps * step


def _first_slot_on_or_after(entry: _Entry, target: datetime) -> datetime:
    candidate = _ceil_slot(entry.anchor, entry.step, target)
    if entry.allowed_days is None:
        return candidate
    for _ in range(7):
        if _DAY_NAMES[candidate.weekday()] in entry.allowed_days:
            return candidate
        next_day = (candidate + timedelta(days=1)).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        candidate = _ceil_slot(entry.anchor, entry.step, next_day)
    return candidate


def _first_slot_after(entry: _Entry, target: datetime) -> datetime:
    return _first_slot_on_or_after(entry, target + _TICK_EPS)


def _last_slot_in_range(entry: _Entry, start: datetime, end: datetime) -> Optional[datetime]:
    if end < start or end < entry.anchor:
        return None
    candidate = _floor_slot(entry.anchor, entry.step, end)
    for _ in range(7):
        if candidate is None or candidate < start:
            return None
        if entry.allowed_days is None or _DAY_NAMES[candidate.weekday()] in entry.allowed_days:
            return candidate
        prev_end = candidate.replace(hour=0, minute=0, second=0, microsecond=0) - _TICK_EPS
        candidate = _floor_slot(entry.anchor, entry.step, prev_end)
    return None


def _collect_catch_up(entry: _Entry, now: datetime) -> list[datetime]:
    if entry.max_catch_up is None:
        slots: list[datetime] = []
        current = entry.next_due
        while current <= now:
            slots.append(current)
            current = _first_slot_after(entry, current)
        return slots
    slots = []
    cursor = now
    while len(slots) < entry.max_catch_up:
        found = _last_slot_in_range(entry, entry.next_due, cursor)
        if found is None:
            break
        slots.append(found)
        cursor = found - _TICK_EPS
    slots.reverse()
    return slots


def _collect_due(entry: _Entry, now: datetime) -> list[datetime]:
    if entry.on_missed == "skip":
        latest = _last_slot_in_range(entry, entry.next_due, now)
        if latest is None:
            return []
        if now - latest <= entry.grace:
            return [latest]
        return []
    if entry.on_missed == "coalesce":
        latest = _last_slot_in_range(entry, entry.next_due, now)
        return [latest] if latest is not None else []
    return _collect_catch_up(entry, now)


class Scheduler:
    """Plans repeating jobs according to docs/scheduler.md."""

    def __init__(
        self,
        clock: Callable[[], datetime],
        max_per_tick: Optional[int] = None,
    ) -> None:
        if not callable(clock):
            raise SchedulerError("clock must be callable")
        if max_per_tick is not None and (not _is_whole_int(max_per_tick) or max_per_tick < 1):
            raise SchedulerError("max_per_tick must be a positive integer")
        self._clock = clock
        self._max_per_tick = max_per_tick
        self._entries: dict[str, _Entry] = {}
        self._global_paused = False
        self._global_until: Optional[datetime] = None

    def _now(self) -> datetime:
        return _check_naive(self._clock(), "clock")

    def _get(self, name: str) -> _Entry:
        if not isinstance(name, str):
            raise SchedulerError(f"unknown job: {name!r}")
        try:
            return self._entries[name]
        except KeyError as error:
            raise SchedulerError(f"unknown job: {name!r}") from error

    def _sync_global(self, now: datetime) -> None:
        if self._global_paused and self._global_until is not None and now >= self._global_until:
            ended = self._global_until
            self._global_paused = False
            self._global_until = None
            for entry in self._entries.values():
                entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, ended))

    def _sync_entry(self, entry: _Entry, now: datetime) -> None:
        if entry.paused and entry.paused_until is not None and now >= entry.paused_until:
            resumed = _first_slot_on_or_after(entry, entry.paused_until)
            entry.next_due = max(entry.next_due, resumed)
            entry.paused = False
            entry.paused_until = None

    def _entry_paused(self, entry: _Entry) -> bool:
        return entry.paused or self._global_paused

    def add(self, job: Job) -> None:
        now = self._now()
        if not isinstance(job, Job):
            raise SchedulerError("job must be a Job instance")
        if not isinstance(job.name, str) or not job.name.strip():
            raise SchedulerError("job name must not be blank")
        if job.name in self._entries:
            raise SchedulerError(f"job already exists: {job.name!r}")
        if not _is_whole_int(job.every_minutes) or not (
            _MIN_MINUTES <= job.every_minutes <= _MAX_MINUTES
        ):
            raise SchedulerError("every_minutes must be an integer from 1 to 1440")
        if not _is_whole_int(job.grace_minutes) or not (
            0 <= job.grace_minutes < job.every_minutes
        ):
            raise SchedulerError("grace_minutes must be from 0 to every_minutes - 1")
        if not isinstance(job.on_missed, str) or job.on_missed not in _VALID_POLICIES:
            raise SchedulerError(f"unknown missed-run policy: {job.on_missed!r}")
        if job.max_catch_up is not None and (
            not _is_whole_int(job.max_catch_up) or job.max_catch_up < 1
        ):
            raise SchedulerError("max_catch_up must be a positive integer")
        if job.group is not None and (not isinstance(job.group, str) or not job.group.strip()):
            raise SchedulerError("group must not be blank")
        allowed_days: Optional[Collection[str]] = None
        if job.days is not None:
            if not isinstance(job.days, Collection) or isinstance(
                job.days, (str, bytes, bytearray)
            ):
                raise SchedulerError("days must be a collection of weekday names")
            items: set[str] = set()
            for item in job.days:
                if not isinstance(item, str) or item not in _VALID_DAYS:
                    raise SchedulerError("days must be non-empty and use mon..sun")
                items.add(item)
            if not items:
                raise SchedulerError("days must be non-empty and use mon..sun")
            allowed_days = frozenset(items)
        anchor = now if job.start_at is None else _check_naive(job.start_at, "start_at")
        self._sync_global(now)
        entry = _Entry(
            name=job.name,
            anchor=anchor,
            step=timedelta(minutes=job.every_minutes),
            allowed_days=allowed_days,
            on_missed=job.on_missed,
            max_catch_up=job.max_catch_up,
            grace=timedelta(minutes=job.grace_minutes),
            grace_minutes=job.grace_minutes,
            group=job.group,
            next_due=anchor,
        )
        entry.next_due = _first_slot_on_or_after(entry, max(anchor, now))
        self._entries[job.name] = entry

    def remove(self, name: str) -> None:
        self._get(name)
        del self._entries[name]

    def job_names(self) -> list[str]:
        return sorted(self._entries)

    def pause(self, name: str, until: Optional[datetime] = None) -> None:
        now = self._now()
        entry = self._get(name)
        _check_until(until, now)
        self._sync_global(now)
        self._sync_entry(entry, now)
        entry.next_due = max(entry.next_due, _first_slot_after(entry, now))
        entry.paused = True
        entry.paused_until = until

    def resume(self, name: str) -> None:
        now = self._now()
        entry = self._get(name)
        self._sync_global(now)
        self._sync_entry(entry, now)
        if not entry.paused:
            return
        entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))
        entry.paused = False
        entry.paused_until = None

    def pause_all(self, until: Optional[datetime] = None) -> None:
        now = self._now()
        _check_until(until, now)
        self._sync_global(now)
        self._global_paused = True
        self._global_until = until
        for entry in self._entries.values():
            self._sync_entry(entry, now)
            entry.next_due = max(entry.next_due, _first_slot_after(entry, now))

    def resume_all(self) -> None:
        now = self._now()
        self._sync_global(now)
        if not self._global_paused:
            return
        self._global_paused = False
        self._global_until = None
        for entry in self._entries.values():
            entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))

    def is_paused(self, name: str) -> bool:
        now = self._now()
        entry = self._get(name)
        self._sync_global(now)
        self._sync_entry(entry, now)
        return self._entry_paused(entry)

    def next_run(self, name: str) -> Optional[datetime]:
        now = self._now()
        entry = self._get(name)
        self._sync_global(now)
        self._sync_entry(entry, now)
        if not self._entry_paused(entry):
            return entry.next_due
        limits: list[datetime] = []
        if entry.paused:
            if entry.paused_until is None:
                return None
            limits.append(entry.paused_until)
        if self._global_paused:
            if self._global_until is None:
                return None
            limits.append(self._global_until)
        return max(entry.next_due, _first_slot_on_or_after(entry, max(limits)))

    def tick(self) -> list[ScheduledRun]:
        now = self._now()
        self._sync_global(now)
        selected_by_job: dict[str, list[datetime]] = {}
        candidates: list[tuple[datetime, str]] = []
        for entry in self._entries.values():
            self._sync_entry(entry, now)
            if self._entry_paused(entry):
                continue
            if entry.next_due <= now:
                selected = _collect_due(entry, now)
                selected_by_job[entry.name] = selected
                for slot in selected:
                    candidates.append((slot, entry.name))
        candidates.sort()
        emitted: list[ScheduledRun] = []
        used_groups: set[str] = set()
        emitted_count: dict[str, int] = {name: 0 for name in selected_by_job}
        for slot, name in candidates:
            if self._max_per_tick is not None and len(emitted) >= self._max_per_tick:
                break
            group = self._entries[name].group
            if group is not None and group in used_groups:
                continue
            if group is not None:
                used_groups.add(group)
            emitted.append(ScheduledRun(name, slot, now))
            emitted_count[name] += 1
        for name, selected in selected_by_job.items():
            entry = self._entries[name]
            sent = emitted_count[name]
            if sent < len(selected):
                entry.next_due = selected[sent]
            else:
                entry.next_due = _first_slot_after(entry, now)
        return emitted
'''

OTHER_CORRECT = r'''import heapq
from collections.abc import Collection
from datetime import datetime, timedelta

from .models import Job, ScheduledRun, SchedulerError

EPOCH = datetime(1970, 1, 1)  # Thursday (weekday 3)
MIN_US = 60_000_000
DAY_US = 86_400_000_000
DAY_INDEX = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4, "sat": 5, "sun": 6}
POLICIES = {"skip", "coalesce", "catch_up"}


def _to_us(value):
    if not isinstance(value, datetime) or value.tzinfo is not None:
        raise SchedulerError("bad time")
    diff = value - EPOCH
    return (diff.days * 86400 + diff.seconds) * 1_000_000 + diff.microseconds


def _from_us(micros):
    return EPOCH + timedelta(microseconds=micros)


def _exact_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _weekday_of(micros):
    return (micros // DAY_US + 3) % 7


def _next_at_or_after(origin, step_us, mask, floor_us):
    if floor_us <= origin:
        pos = origin
    else:
        count = -(-(floor_us - origin) // step_us)
        pos = origin + count * step_us
    if mask is None:
        return pos
    while not (mask & (1 << _weekday_of(pos))):
        midnight = (pos // DAY_US + 1) * DAY_US
        count = -(-(midnight - origin) // step_us)
        pos = origin + count * step_us
    return pos


def _prev_at_or_before(origin, step_us, mask, low_us, high_us):
    if high_us < low_us or high_us < origin:
        return None
    pos = origin + ((high_us - origin) // step_us) * step_us
    if mask is None:
        return pos if pos >= low_us else None
    while pos >= low_us:
        if mask & (1 << _weekday_of(pos)):
            return pos
        end_prev = (pos // DAY_US) * DAY_US - 1
        if end_prev < origin or end_prev < low_us:
            return None
        pos = origin + ((end_prev - origin) // step_us) * step_us
    return None


class Scheduler:
    def __init__(self, clock, max_per_tick=None):
        if not callable(clock):
            raise SchedulerError("bad clock")
        if max_per_tick is not None and (not _exact_int(max_per_tick) or max_per_tick < 1):
            raise SchedulerError("bad limit")
        self._now_fn = clock
        self._limit = max_per_tick
        self._specs = {}
        self._cursors = {}
        self._holds = {}
        self._global_active = False
        self._global_until = None
        self._global_floor = None

    def _read_clock(self):
        return _to_us(self._now_fn())

    def _require(self, name):
        if not isinstance(name, str) or name not in self._specs:
            raise SchedulerError("not found")

    def _effective_global(self, now_us):
        floor = self._global_floor
        if self._global_active and self._global_until is not None and now_us >= self._global_until:
            floor = self._global_until if floor is None else max(floor, self._global_until)
            return False, None, floor
        return self._global_active, self._global_until, floor

    def _flush_global(self, now_us):
        active, until, floor = self._effective_global(now_us)
        self._global_active = active
        self._global_until = until
        self._global_floor = floor
        return active, until, floor

    def _effective_job(self, name, now_us, g_floor):
        origin, step_us, mask, *_ = self._specs[name]
        cursor = self._cursors[name]
        if g_floor is not None:
            cursor = max(cursor, _next_at_or_after(origin, step_us, mask, g_floor))
        if name not in self._holds:
            return False, None, cursor
        until_us = self._holds[name]
        if until_us is not None and now_us >= until_us:
            return False, None, max(cursor, _next_at_or_after(origin, step_us, mask, until_us))
        return True, until_us, cursor

    def add(self, job):
        now_us = self._read_clock()
        if not isinstance(job, Job):
            raise SchedulerError("bad job")
        if not isinstance(job.name, str) or job.name.strip() == "":
            raise SchedulerError("bad name")
        if job.name in self._specs:
            raise SchedulerError("duplicate")
        if not _exact_int(job.every_minutes) or job.every_minutes < 1 or job.every_minutes > 1440:
            raise SchedulerError("bad interval")
        if not _exact_int(job.grace_minutes) or job.grace_minutes < 0 or job.grace_minutes >= job.every_minutes:
            raise SchedulerError("bad grace")
        if not isinstance(job.on_missed, str) or job.on_missed not in POLICIES:
            raise SchedulerError("bad policy")
        if job.max_catch_up is not None and (not _exact_int(job.max_catch_up) or job.max_catch_up < 1):
            raise SchedulerError("bad cap")
        if job.group is not None and (not isinstance(job.group, str) or job.group.strip() == ""):
            raise SchedulerError("bad group")
        mask = None
        if job.days is not None:
            if not isinstance(job.days, Collection) or isinstance(
                job.days, (str, bytes, bytearray)
            ):
                raise SchedulerError("bad days")
            bits = 0
            for item in job.days:
                if not isinstance(item, str) or item not in DAY_INDEX:
                    raise SchedulerError("bad days")
                bits |= 1 << DAY_INDEX[item]
            if bits == 0:
                raise SchedulerError("bad days")
            mask = bits
        origin = now_us if job.start_at is None else _to_us(job.start_at)
        self._flush_global(now_us)
        step_us = job.every_minutes * MIN_US
        grace_us = job.grace_minutes * MIN_US
        self._specs[job.name] = (
            origin,
            step_us,
            mask,
            job.on_missed,
            job.max_catch_up,
            grace_us,
            job.group,
        )
        self._cursors[job.name] = _next_at_or_after(origin, step_us, mask, max(origin, now_us))

    def remove(self, name):
        self._require(name)
        del self._specs[name]
        del self._cursors[name]
        self._holds.pop(name, None)

    def job_names(self):
        return sorted(self._specs.keys())

    def pause(self, name, until=None):
        now_us = self._read_clock()
        self._require(name)
        until_us = None
        if until is not None:
            until_us = _to_us(until)
            if until_us <= now_us:
                raise SchedulerError("bad until")
        _, _, g_floor = self._flush_global(now_us)
        _, _, cursor = self._effective_job(name, now_us, g_floor)
        origin, step_us, mask, *_ = self._specs[name]
        self._cursors[name] = max(cursor, _next_at_or_after(origin, step_us, mask, now_us + 1))
        self._holds[name] = until_us

    def resume(self, name):
        now_us = self._read_clock()
        self._require(name)
        _, _, g_floor = self._flush_global(now_us)
        j_paused, _, cursor = self._effective_job(name, now_us, g_floor)
        if not j_paused:
            self._cursors[name] = cursor
            self._holds.pop(name, None)
            return
        origin, step_us, mask, *_ = self._specs[name]
        self._cursors[name] = max(cursor, _next_at_or_after(origin, step_us, mask, now_us))
        self._holds.pop(name, None)

    def pause_all(self, until=None):
        now_us = self._read_clock()
        until_us = None
        if until is not None:
            until_us = _to_us(until)
            if until_us <= now_us:
                raise SchedulerError("bad until")
        _, _, g_floor = self._flush_global(now_us)
        self._global_active = True
        self._global_until = until_us
        for name, spec in self._specs.items():
            origin, step_us, mask, *_ = spec
            j_paused, _, cursor = self._effective_job(name, now_us, g_floor)
            if not j_paused:
                self._holds.pop(name, None)
            self._cursors[name] = max(cursor, _next_at_or_after(origin, step_us, mask, now_us + 1))

    def resume_all(self):
        now_us = self._read_clock()
        g_active, _, g_floor = self._flush_global(now_us)
        if not g_active:
            return
        self._global_active = False
        self._global_until = None
        self._global_floor = now_us if g_floor is None else max(g_floor, now_us)

    def is_paused(self, name):
        now_us = self._read_clock()
        self._require(name)
        g_active, _, g_floor = self._effective_global(now_us)
        j_paused, _, _ = self._effective_job(name, now_us, g_floor)
        return j_paused or g_active

    def next_run(self, name):
        now_us = self._read_clock()
        self._require(name)
        g_active, g_until, g_floor = self._effective_global(now_us)
        j_paused, j_until, cursor = self._effective_job(name, now_us, g_floor)
        if not j_paused and not g_active:
            return _from_us(cursor)
        ends = []
        if j_paused:
            if j_until is None:
                return None
            ends.append(j_until)
        if g_active:
            if g_until is None:
                return None
            ends.append(g_until)
        origin, step_us, mask, *_ = self._specs[name]
        return _from_us(max(cursor, _next_at_or_after(origin, step_us, mask, max(ends))))

    def _pick(self, spec, cursor, now_us):
        origin, step_us, mask, policy, cap, grace_us, _ = spec
        if policy == "skip":
            last = _prev_at_or_before(origin, step_us, mask, cursor, now_us)
            return [last] if last is not None and now_us - last <= grace_us else []
        if policy == "coalesce":
            last = _prev_at_or_before(origin, step_us, mask, cursor, now_us)
            return [last] if last is not None else []
        if cap is None:
            items = []
            pos = cursor
            while pos <= now_us:
                items.append(pos)
                pos = _next_at_or_after(origin, step_us, mask, pos + 1)
            return items
        picked = []
        hi = now_us
        while len(picked) < cap:
            last = _prev_at_or_before(origin, step_us, mask, cursor, hi)
            if last is None:
                break
            picked.append(last)
            hi = last - 1
        picked.reverse()
        return picked

    def tick(self):
        now_us = self._read_clock()
        now_dt = _from_us(now_us)
        g_active, _, g_floor = self._flush_global(now_us)
        if g_active:
            return []
        heap = []
        chosen = {}
        for name in reversed(list(self._specs.keys())):
            j_paused, _, cursor = self._effective_job(name, now_us, g_floor)
            if j_paused:
                continue
            self._holds.pop(name, None)
            self._cursors[name] = cursor
            if cursor > now_us:
                continue
            slots = self._pick(self._specs[name], cursor, now_us)
            chosen[name] = slots
            for idx, slot in enumerate(slots):
                heapq.heappush(heap, (slot, name, idx))
        seen_groups = set()
        sent = {}
        out = []
        while heap:
            if self._limit is not None and len(out) >= self._limit:
                break
            slot, name, _ = heapq.heappop(heap)
            grp = self._specs[name][6]
            if grp is not None and grp in seen_groups:
                continue
            if grp is not None:
                seen_groups.add(grp)
            out.append(ScheduledRun(name, _from_us(slot), now_dt))
            sent[name] = sent.get(name, 0) + 1
        for name, slots in chosen.items():
            origin, step_us, mask, *_ = self._specs[name]
            count = sent.get(name, 0)
            if count < len(slots):
                self._cursors[name] = slots[count]
            else:
                self._cursors[name] = _next_at_or_after(origin, step_us, mask, now_us + 1)
        return out
'''


def apply_patches(source: str, replacements: tuple[tuple[str, str], ...]) -> str:
    code = source
    for old, new in replacements:
        if code.count(old) != 1:
            raise AssertionError(f"expected unique snippet: {old!r}")
        code = code.replace(old, new, 1)
    return code


# Equivalent implementation shaped like ORIGINAL (retaining _Entry and error messages)
# with altered comments, formatting, helper names, and internal control flow.
ORIGINAL_EQUIV = (
    "# Equivalent scheduler implementation preserving the starter contract.\n"
    + apply_patches(
        ORIGINAL,
        (
            (
                "def _is_whole_int(value: object) -> bool:\n"
                "    return isinstance(value, int) and not isinstance(value, bool)",
                "def _is_plain_int(value: object) -> bool:\n"
                '    """Reject booleans even though bool subclasses int."""\n'
                "    return type(value) is not bool and isinstance(value, int)",
            ),
            (
                "    delta = target - anchor\n"
                "    steps = (delta + step - _TICK_EPS) // step\n"
                "    return anchor + steps * step",
                "    offset = target - anchor\n"
                "    steps = -((-offset) // step)\n"
                "    return anchor + (step * steps)",
            ),
            (
                "    steps = (target - anchor) // step\n"
                "    return anchor + steps * step",
                "    count = (target - anchor) // step\n"
                "    return anchor + (step * count)",
            ),
            (
                "    def _entry_paused(self, entry: _Entry) -> bool:\n"
                "        return entry.paused or self._global_paused",
                "    def _entry_paused(self, entry: _Entry) -> bool:\n"
                "        if self._global_paused:\n"
                "            return True\n"
                "        return bool(entry.paused)",
            ),
            (
                '        candidates: list[tuple[datetime, str]] = []\n',
                '        pending: list[tuple[datetime, str]] = []\n',
            ),
            (
                "                    candidates.append((slot, entry.name))\n"
                "        candidates.sort()",
                "                    pending.append((slot, entry.name))\n"
                "        pending = sorted(pending)",
            ),
            (
                "        for slot, name in candidates:",
                "        for slot, name in pending:",
            ),
        ),
    )
    .replace("_is_whole_int(", "_is_plain_int(")
    .replace("_TICK_EPS", "_ONE_US")
)

CADENCE_FILES = {
    "__init__.py": INIT,
    "history.py": HISTORY,
    "models.py": MODELS,
    "runner.py": RUNNER,
    "scheduler.py": ORIGINAL,
    "summary.py": SUMMARY,
}

EXPECTED_CADENCE_SHA256 = {
    name: hashlib.sha256(content.encode("utf-8")).hexdigest()
    for name, content in CADENCE_FILES.items()
}

