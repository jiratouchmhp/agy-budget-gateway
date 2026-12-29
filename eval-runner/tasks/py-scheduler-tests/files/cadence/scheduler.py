from collections.abc import Callable, Collection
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
