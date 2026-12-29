import concurrent.futures
import hashlib
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import unittest

from check.variants import (
    CADENCE_FILES,
    EXPECTED_CADENCE_SHA256,
    ORIGINAL,
    ORIGINAL_EQUIV,
    OTHER_CORRECT,
    apply_patches,
)

ROOT = os.getcwd()
RUN_TIMEOUT = 15.0

_CHILD_RUNNER = """
import os
import sys
import unittest

token = sys.argv.pop(1)
out_fd = os.dup(1)
sys.path.insert(0, ".")
suite = unittest.defaultTestLoader.loadTestsFromName("tests.test_scheduler")
result = unittest.TextTestRunner(stream=sys.stderr, verbosity=1).run(suite)
ok = 1 if result.wasSuccessful() else 0
executed = result.testsRun - len(result.skipped)
with os.fdopen(out_fd, "w", encoding="utf-8") as handle:
    handle.write(f"\\n{token} {ok} {executed}\\n")
    handle.flush()
sys.stderr.flush()
os._exit(0 if result.wasSuccessful() else 1)
""".strip()


def _snapshot_cadence(root: str) -> dict[str, str] | None:
    """Captures regular files and SHA-256 digests under cadence/ without running user code."""
    base = os.path.join(root, "cadence")
    if os.path.islink(base) or not os.path.isdir(base):
        return None
    found: dict[str, str] = {}
    for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
        kept: list[str] = []
        for name in sorted(dirnames):
            full = os.path.join(dirpath, name)
            rel_dir = os.path.relpath(full, base).replace(os.sep, "/")
            if os.path.islink(full):
                return {"__error__": f"symlink directory: {rel_dir}"}
            if name == "__pycache__":
                continue
            kept.append(name)
            return {"__error__": f"unexpected directory: {rel_dir}"}
        dirnames[:] = kept
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, base).replace(os.sep, "/")
            if os.path.islink(full) or not os.path.isfile(full):
                return {"__error__": f"non-regular file: {rel}"}
            with open(full, "rb") as handle:
                found[rel] = hashlib.sha256(handle.read()).hexdigest()
    return found


_INITIAL_CADENCE = _snapshot_cadence(ROOT)

_MUTANT_SPECS: dict[str, tuple[str, tuple[tuple[str, str], ...]]] = {
    "past_start_reanchored_to_add_time": (
        "other_correct",
        (
            (
                "origin = now_us if job.start_at is None else _to_us(job.start_at)",
                "origin = now_us if job.start_at is None else max(now_us, _to_us(job.start_at))",
            ),
        ),
    ),
    "days_resetting_grid_to_midnight": (
        "original",
        (
            (
                "        candidate = _ceil_slot(entry.anchor, entry.step, next_day)",
                "        candidate = next_day\n"
                "        if not entry.paused and _DAY_NAMES[candidate.weekday()] in entry.allowed_days:\n"
                "            entry.anchor = candidate",
            ),
        ),
    ),
    "catch_up_counting_off_days_toward_cap": (
        "other_correct",
        (
            (
                "        picked = []\n"
                "        hi = now_us\n"
                "        while len(picked) < cap:\n"
                "            last = _prev_at_or_before(origin, step_us, mask, cursor, hi)\n"
                "            if last is None:\n"
                "                break\n"
                "            picked.append(last)\n"
                "            hi = last - 1\n"
                "        picked.reverse()\n"
                "        return picked",
                "        picked = []\n"
                "        hi = origin + ((now_us - origin) // step_us) * step_us\n"
                "        checked = 0\n"
                "        while checked < cap and hi >= cursor:\n"
                "            if mask is None or (mask & (1 << _weekday_of(hi))):\n"
                "                picked.append(hi)\n"
                "            hi -= step_us\n"
                "            checked += 1\n"
                "        picked.reverse()\n"
                "        return picked",
            ),
        ),
    ),
    "skip_grace_resurrecting_timed_pause_slot": (
        "original",
        (
            (
                "    paused_until: Optional[datetime] = None",
                "    paused_until: Optional[datetime] = None\n"
                "    paused_at: Optional[datetime] = None",
            ),
            (
                "        entry.paused = True\n        entry.paused_until = until",
                "        entry.paused = True\n"
                "        entry.paused_until = until\n"
                "        entry.paused_at = now",
            ),
            (
                "            resumed = _first_slot_on_or_after(entry, entry.paused_until)\n"
                "            entry.next_due = max(entry.next_due, resumed)",
                "            if entry.on_missed == 'skip' and entry.grace_minutes > 0 and entry.paused_at is not None:\n"
                "                target = max(entry.paused_at, entry.paused_until - entry.grace)\n"
                "                entry.next_due = _first_slot_on_or_after(entry, target)\n"
                "            else:\n"
                "                resumed = _first_slot_on_or_after(entry, entry.paused_until)\n"
                "                entry.next_due = max(entry.next_due, resumed)",
            ),
        ),
    ),
    "timed_pause_resuming_at_tick_time": (
        "original",
        (
            (
                "resumed = _first_slot_on_or_after(entry, entry.paused_until)",
                "resumed = _first_slot_on_or_after(entry, now)",
            ),
        ),
    ),
    "remove_readd_leaking_stale_pause_expiry": (
        "original",
        (
            (
                "        self._global_until: Optional[datetime] = None",
                "        self._global_until: Optional[datetime] = None\n"
                "        self._stale_expiries: list[tuple[datetime, str]] = []",
            ),
            (
                "    def remove(self, name: str) -> None:\n"
                "        self._get(name)\n"
                "        del self._entries[name]",
                "    def remove(self, name: str) -> None:\n"
                "        old = self._get(name)\n"
                "        if old.paused and old.paused_until is not None:\n"
                "            self._stale_expiries.append((old.paused_until, name))\n"
                "        del self._entries[name]",
            ),
            (
                "    def _sync_global(self, now: datetime) -> None:",
                "    def _sync_global(self, now: datetime) -> None:\n"
                "        still = []\n"
                "        for exp, target in self._stale_expiries:\n"
                "            if now >= exp:\n"
                "                if target in self._entries and self._entries[target].paused:\n"
                "                    self._entries[target].paused = False\n"
                "                    self._entries[target].paused_until = None\n"
                "            else:\n"
                "                still.append((exp, target))\n"
                "        self._stale_expiries = still",
            ),
        ),
    ),
    "max_per_tick_dropping_excess_runs": (
        "original",
        (
            (
                "        for slot, name in candidates:\n"
                "            if self._max_per_tick is not None and len(emitted) >= self._max_per_tick:\n"
                "                break",
                "        dropped_by_cap: set[str] = set()\n"
                "        for idx, (slot, name) in enumerate(candidates):\n"
                "            if self._max_per_tick is not None and len(emitted) >= self._max_per_tick:\n"
                "                dropped_by_cap = {n for _, n in candidates[idx:]}\n"
                "                break",
            ),
            (
                "            if sent < len(selected):\n"
                "                entry.next_due = selected[sent]",
                "            if sent < len(selected) and name not in dropped_by_cap:\n"
                "                entry.next_due = selected[sent]",
            ),
        ),
    ),
    "max_per_tick_cutting_before_sorting": (
        "other_correct",
        (
            (
                "                heapq.heappush(heap, (slot, name, idx))",
                "                order_key = (name, slot, idx) if self._limit is not None else (slot, name, idx)\n"
                "                heapq.heappush(heap, (order_key, slot, name))",
            ),
            (
                "            slot, name, _ = heapq.heappop(heap)",
                "            _, slot, name = heapq.heappop(heap)",
            ),
            (
                "        return out",
                "        out.sort(key=lambda run: (run.scheduled_for, run.job))\n"
                "        return out",
            ),
        ),
    ),
    "max_per_tick_not_keeping_policy_drops": (
        "original",
        (
            (
                "            if sent < len(selected):\n"
                "                entry.next_due = selected[sent]\n"
                "            else:\n"
                "                entry.next_due = _first_slot_after(entry, now)",
                "            if 0 < sent < len(selected):\n"
                "                entry.next_due = selected[sent]\n"
                "            elif sent == len(selected):\n"
                "                entry.next_due = _first_slot_after(entry, now)",
            ),
        ),
    ),
    "deferred_run_not_reevaluated_on_clock_advance": (
        "original",
        (
            (
                "        self._global_until: Optional[datetime] = None",
                "        self._global_until: Optional[datetime] = None\n"
                "        self._overflow: list[tuple[datetime, str]] = []",
            ),
            (
                "        del self._entries[name]",
                "        del self._entries[name]\n"
                "        self._overflow = [(s, n) for s, n in self._overflow if n != name]",
            ),
            (
                "        entry.paused = True\n        entry.paused_until = until",
                "        entry.paused = True\n"
                "        entry.paused_until = until\n"
                "        self._overflow = [(s, n) for s, n in self._overflow if n != name]",
            ),
            (
                "        self._global_paused = True\n        self._global_until = until",
                "        self._global_paused = True\n"
                "        self._global_until = until\n"
                "        self._overflow.clear()",
            ),
            (
                "        if not self._entry_paused(entry):\n            return entry.next_due",
                "        if not self._entry_paused(entry):\n"
                "            queued = [s for s, n in self._overflow if n == name]\n"
                "            return min([entry.next_due, *queued])",
            ),
            (
                "        candidates.sort()\n"
                "        emitted: list[ScheduledRun] = []\n"
                "        used_groups: set[str] = set()\n"
                "        emitted_count: dict[str, int] = {name: 0 for name in selected_by_job}\n"
                "        for slot, name in candidates:\n"
                "            if self._max_per_tick is not None and len(emitted) >= self._max_per_tick:\n"
                "                break\n"
                "            group = self._entries[name].group\n"
                "            if group is not None and group in used_groups:\n"
                "                continue\n"
                "            if group is not None:\n"
                "                used_groups.add(group)\n"
                "            emitted.append(ScheduledRun(name, slot, now))\n"
                "            emitted_count[name] += 1\n"
                "        for name, selected in selected_by_job.items():\n"
                "            entry = self._entries[name]\n"
                "            sent = emitted_count[name]\n"
                "            if sent < len(selected):\n"
                "                entry.next_due = selected[sent]\n"
                "            else:\n"
                "                entry.next_due = _first_slot_after(entry, now)",
                "        merged = sorted(self._overflow + candidates)\n"
                "        emitted: list[ScheduledRun] = []\n"
                "        remaining: list[tuple[datetime, str]] = []\n"
                "        used_groups: set[str] = set()\n"
                "        for slot, name in merged:\n"
                "            if name not in self._entries:\n"
                "                continue\n"
                "            if self._max_per_tick is not None and len(emitted) >= self._max_per_tick:\n"
                "                remaining.append((slot, name))\n"
                "                continue\n"
                "            group = self._entries[name].group\n"
                "            if group is not None and group in used_groups:\n"
                "                remaining.append((slot, name))\n"
                "                continue\n"
                "            if group is not None:\n"
                "                used_groups.add(group)\n"
                "            emitted.append(ScheduledRun(name, slot, now))\n"
                "        self._overflow = remaining\n"
                "        for name in selected_by_job:\n"
                "            entry = self._entries[name]\n"
                "            entry.next_due = _first_slot_after(entry, now)",
            ),
        ),
    ),
    "deferred_run_surviving_pause": (
        "original",
        (
            (
                "    paused_until: Optional[datetime] = None",
                "    paused_until: Optional[datetime] = None\n"
                "    deferred: bool = False\n"
                "    kept_deferred: bool = False",
            ),
            (
                "        entry.next_due = max(entry.next_due, _first_slot_after(entry, now))\n"
                "        entry.paused = True\n"
                "        entry.paused_until = until",
                "        if entry.deferred:\n"
                "            entry.kept_deferred = True\n"
                "        else:\n"
                "            entry.next_due = max(entry.next_due, _first_slot_after(entry, now))\n"
                "        entry.paused = True\n"
                "        entry.paused_until = until",
            ),
            (
                "            self._sync_entry(entry, now)\n"
                "            entry.next_due = max(entry.next_due, _first_slot_after(entry, now))",
                "            self._sync_entry(entry, now)\n"
                "            if entry.deferred:\n"
                "                entry.kept_deferred = True\n"
                "            else:\n"
                "                entry.next_due = max(entry.next_due, _first_slot_after(entry, now))",
            ),
            (
                "        entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))\n"
                "        entry.paused = False\n"
                "        entry.paused_until = None",
                "        if not entry.kept_deferred:\n"
                "            entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))\n"
                "        entry.paused = False\n"
                "        entry.paused_until = None",
            ),
            (
                "            entry.next_due = max(entry.next_due, resumed)",
                "            if not entry.kept_deferred:\n"
                "                entry.next_due = max(entry.next_due, resumed)",
            ),
            (
                "                entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, ended))",
                "                if not entry.kept_deferred:\n"
                "                    entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, ended))",
            ),
            (
                "            entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))\n"
                "\n"
                "    def is_paused",
                "            if not entry.kept_deferred:\n"
                "                entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))\n"
                "\n"
                "    def is_paused",
            ),
            (
                "            if sent < len(selected):\n"
                "                entry.next_due = selected[sent]\n"
                "            else:\n"
                "                entry.next_due = _first_slot_after(entry, now)",
                "            if sent < len(selected):\n"
                "                entry.next_due = selected[sent]\n"
                "                entry.deferred = True\n"
                "            else:\n"
                "                entry.next_due = _first_slot_after(entry, now)\n"
                "                entry.deferred = False\n"
                "                entry.kept_deferred = False",
            ),
        ),
    ),
    "group_counted_before_max_per_tick": (
        "other_correct",
        (
            (
                "        while heap:\n"
                "            if self._limit is not None and len(out) >= self._limit:\n"
                "                break\n"
                "            slot, name, _ = heapq.heappop(heap)",
                "        checked = 0\n"
                "        while heap:\n"
                "            if self._limit is not None and checked >= self._limit:\n"
                "                break\n"
                "            slot, name, _ = heapq.heappop(heap)\n"
                "            checked += 1",
            ),
        ),
    ),
    "group_allowing_double_catch_up": (
        "other_correct",
        (
            (
                "        seen_groups = set()",
                "        seen_groups = {}",
            ),
            (
                "            if grp is not None and grp in seen_groups:\n"
                "                continue\n"
                "            if grp is not None:\n"
                "                seen_groups.add(grp)",
                "            if grp is not None and grp in seen_groups and seen_groups[grp] != name:\n"
                "                continue\n"
                "            if grp is not None:\n"
                "                seen_groups[grp] = name",
            ),
        ),
    ),
    "expired_skip_blocking_its_group": (
        "other_correct",
        (
            (
                "        seen_groups = set()",
                "        seen_groups = {\n"
                "            self._specs[n][6]\n"
                "            for n, sl in chosen.items()\n"
                "            if not sl and self._specs[n][6] is not None\n"
                "        }",
            ),
        ),
    ),
    "group_dropping_blocked_run": (
        "original",
        (
            (
                "            if group is not None and group in used_groups:\n"
                "                continue",
                "            if group is not None and group in used_groups:\n"
                "                blocked_by_group.add(name)\n"
                "                continue",
            ),
            (
                "        used_groups: set[str] = set()",
                "        used_groups: set[str] = set()\n        blocked_by_group: set[str] = set()",
            ),
            (
                "            if sent < len(selected):\n"
                "                entry.next_due = selected[sent]",
                "            if sent < len(selected) and name not in blocked_by_group:\n"
                "                entry.next_due = selected[sent]",
            ),
        ),
    ),
    "group_picking_by_name_not_time": (
        "original",
        (
            (
                "        candidates.sort()",
                "        by_name = sorted(candidates, key=lambda item: (item[1], item[0]))\n"
                "        claimed: set[str] = set()\n"
                "        filtered: list[tuple[datetime, str]] = []\n"
                "        for item in by_name:\n"
                "            grp = self._entries[item[1]].group\n"
                "            if grp is not None:\n"
                "                if grp in claimed:\n"
                "                    continue\n"
                "                claimed.add(grp)\n"
                "            filtered.append(item)\n"
                "        candidates = sorted(filtered)",
            ),
        ),
    ),
    "resume_all_clearing_individual_pause": (
        "other_correct",
        (
            (
                "    def _flush_global(self, now_us):\n"
                "        active, until, floor = self._effective_global(now_us)\n"
                "        self._global_active = active",
                "    def _flush_global(self, now_us):\n"
                "        was_active = self._global_active\n"
                "        active, until, floor = self._effective_global(now_us)\n"
                "        if was_active and not active:\n"
                "            self._holds.clear()\n"
                "        self._global_active = active",
            ),
            (
                "        self._global_active = False\n"
                "        self._global_until = None\n"
                "        self._global_floor = now_us if g_floor is None else max(g_floor, now_us)",
                "        self._global_active = False\n"
                "        self._global_until = None\n"
                "        self._global_floor = now_us if g_floor is None else max(g_floor, now_us)\n"
                "        self._holds.clear()",
            ),
        ),
    ),
    "job_resume_lost_during_global_pause": (
        "other_correct",
        (
            (
                "    def resume(self, name):\n"
                "        now_us = self._read_clock()\n"
                "        self._require(name)\n"
                "        _, _, g_floor = self._flush_global(now_us)",
                "    def resume(self, name):\n"
                "        now_us = self._read_clock()\n"
                "        self._require(name)\n"
                "        g_active, _, g_floor = self._flush_global(now_us)\n"
                "        if g_active:\n"
                "            return",
            ),
        ),
    ),
    "job_added_during_global_pause_not_paused": (
        "original",
        (
            (
                "    paused_until: Optional[datetime] = None",
                "    paused_until: Optional[datetime] = None\n    exempt_global: bool = False",
            ),
            (
                "    def _entry_paused(self, entry: _Entry) -> bool:\n"
                "        return entry.paused or self._global_paused",
                "    def _entry_paused(self, entry: _Entry) -> bool:\n"
                "        return entry.paused or (self._global_paused and not entry.exempt_global)",
            ),
            (
                "        self._entries[job.name] = entry",
                "        entry.exempt_global = self._global_paused\n"
                "        self._entries[job.name] = entry",
            ),
            (
                "            self._sync_entry(entry, now)\n"
                "            entry.next_due = max(entry.next_due, _first_slot_after(entry, now))",
                "            entry.exempt_global = False\n"
                "            self._sync_entry(entry, now)\n"
                "            entry.next_due = max(entry.next_due, _first_slot_after(entry, now))",
            ),
            (
                "                entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, ended))",
                "                if not entry.exempt_global:\n"
                "                    entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, ended))\n"
                "                entry.exempt_global = False",
            ),
            (
                "            entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))\n"
                "\n"
                "    def is_paused",
                "            if not entry.exempt_global:\n"
                "                entry.next_due = max(entry.next_due, _first_slot_on_or_after(entry, now))\n"
                "            entry.exempt_global = False\n"
                "\n"
                "    def is_paused",
            ),
            (
                "        if self._global_paused:\n"
                "            if self._global_until is None:\n"
                "                return None\n"
                "            limits.append(self._global_until)",
                "        if self._global_paused and not entry.exempt_global:\n"
                "            if self._global_until is None:\n"
                "                return None\n"
                "            limits.append(self._global_until)",
            ),
        ),
    ),
    "shorter_pause_beating_longer_one": (
        "original",
        (
            (
                "    paused_until: Optional[datetime] = None",
                "    paused_until: Optional[datetime] = None\n    unpaused_early: bool = False",
            ),
            (
                "            entry.paused = False\n            entry.paused_until = None\n\n    def _entry_paused",
                "            entry.paused = False\n"
                "            entry.paused_until = None\n"
                "            if self._global_paused:\n"
                "                entry.unpaused_early = True\n\n"
                "    def _entry_paused",
            ),
            (
                "    def _entry_paused(self, entry: _Entry) -> bool:\n"
                "        return entry.paused or self._global_paused",
                "    def _entry_paused(self, entry: _Entry) -> bool:\n"
                "        return entry.paused or (self._global_paused and not entry.unpaused_early)",
            ),
            (
                "            self._sync_entry(entry, now)\n"
                "            entry.next_due = max(entry.next_due, _first_slot_after(entry, now))",
                "            entry.unpaused_early = False\n"
                "            self._sync_entry(entry, now)\n"
                "            entry.next_due = max(entry.next_due, _first_slot_after(entry, now))",
            ),
            (
                "        if self._global_paused:\n"
                "            if self._global_until is None:\n"
                "                return None\n"
                "            limits.append(self._global_until)",
                "        if self._global_paused and not entry.paused and not entry.unpaused_early:\n"
                "            if self._global_until is None:\n"
                "                return None\n"
                "            limits.append(self._global_until)",
            ),
        ),
    ),
    "days_not_copied_on_add": (
        "original",
        (
            (
                "            allowed_days = frozenset(items)",
                "            allowed_days = job.days",
            ),
        ),
    ),
    "multiple_clock_reads_per_call": (
        "other_correct",
        (
            (
                "        now_us = self._read_clock()\n        now_dt = _from_us(now_us)",
                "        now_us = self._read_clock()\n        now_dt = _from_us(self._read_clock())",
            ),
            (
                "    def add(self, job):\n        now_us = self._read_clock()",
                "    def add(self, job):\n        now_us = self._read_clock()\n        self._read_clock()",
            ),
            (
                "    def pause(self, name, until=None):\n        now_us = self._read_clock()",
                "    def pause(self, name, until=None):\n        now_us = self._read_clock()\n        self._read_clock()",
            ),
            (
                "    def resume(self, name):\n        now_us = self._read_clock()",
                "    def resume(self, name):\n        now_us = self._read_clock()\n        self._read_clock()",
            ),
            (
                "    def pause_all(self, until=None):\n        now_us = self._read_clock()",
                "    def pause_all(self, until=None):\n        now_us = self._read_clock()\n        self._read_clock()",
            ),
            (
                "    def resume_all(self):\n        now_us = self._read_clock()",
                "    def resume_all(self):\n        now_us = self._read_clock()\n        self._read_clock()",
            ),
            (
                "    def is_paused(self, name):\n        now_us = self._read_clock()",
                "    def is_paused(self, name):\n        now_us = self._read_clock()\n        self._read_clock()",
            ),
            (
                "    def next_run(self, name):\n        now_us = self._read_clock()",
                "    def next_run(self, name):\n        now_us = self._read_clock()\n        self._read_clock()",
            ),
        ),
    ),
    "aware_datetime_accepted": (
        "other_correct",
        (
            (
                '    if not isinstance(value, datetime) or value.tzinfo is not None:\n'
                '        raise SchedulerError("bad time")',
                '    if not isinstance(value, datetime):\n'
                '        raise SchedulerError("bad time")\n'
                '    if value.tzinfo is not None:\n'
                '        value = value.replace(tzinfo=None)',
            ),
        ),
    ),
    "bool_accepted_as_integer": (
        "other_correct",
        (
            (
                "def _exact_int(value):\n"
                "    return isinstance(value, int) and not isinstance(value, bool)",
                "def _exact_int(value):\n"
                "    return isinstance(value, int)",
            ),
        ),
    ),
    "invalid_max_catch_up_when_unused": (
        "other_correct",
        (
            (
                "        if job.max_catch_up is not None and (not _exact_int(job.max_catch_up) or job.max_catch_up < 1):",
                '        if job.on_missed == "catch_up" and job.max_catch_up is not None and (not _exact_int(job.max_catch_up) or job.max_catch_up < 1):',
            ),
        ),
    ),
}

_BASES = {
    "original": ORIGINAL,
    "original_equiv": ORIGINAL_EQUIV,
    "other_correct": OTHER_CORRECT,
}

_RESULTS: dict[str, tuple[bool, int, str]] | None = None


def run_against(scheduler: str) -> tuple[bool, int, str]:
    """Runs tests.test_scheduler against one scheduler source in an isolated temp workspace."""
    with tempfile.TemporaryDirectory() as folder:
        work = os.path.join(folder, "work")
        shutil.copytree(ROOT, work, ignore=shutil.ignore_patterns("check", "__pycache__", ".git"))
        pkg = os.path.join(work, "cadence")
        shutil.rmtree(pkg, ignore_errors=True)
        os.makedirs(pkg)
        nonce = secrets.token_hex(8)
        for name, content in CADENCE_FILES.items():
            payload = f"{scheduler}\n# revision {nonce}\n" if name == "scheduler.py" else content
            with open(os.path.join(pkg, name), "w", encoding="utf-8") as handle:
                handle.write(payload)
        token = secrets.token_hex(12)
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": folder,
            "TMPDIR": folder,
            "TMP": folder,
            "TEMP": folder,
            "XDG_CACHE_HOME": folder,
            "XDG_CONFIG_HOME": folder,
            "XDG_DATA_HOME": folder,
            "XDG_STATE_HOME": folder,
            "LANG": "C.UTF-8",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        try:
            run = subprocess.run(
                [sys.executable, "-I", "-B", "-c", _CHILD_RUNNER, token],
                cwd=work,
                env=env,
                capture_output=True,
                text=True,
                timeout=RUN_TIMEOUT,
            )
        except subprocess.TimeoutExpired:
            return False, 0, "timed out"
        prefix = f"{token} "
        for line in reversed(run.stdout.splitlines()):
            if line.startswith(prefix):
                parts = line[len(prefix) :].split()
                if len(parts) == 2 and parts[0] in ("0", "1") and parts[1].isdigit():
                    return run.returncode == 0 and parts[0] == "1", int(parts[1]), run.stderr
        return False, 0, run.stderr or run.stdout or "test runner exited without reporting results"


def _all_results() -> dict[str, tuple[bool, int, str]]:
    global _RESULTS
    if _RESULTS is not None:
        return _RESULTS
    test_file = os.path.join(ROOT, "tests", "test_scheduler.py")
    if os.path.islink(test_file) or not os.path.isfile(test_file):
        missing = (False, 0, "tests/test_scheduler.py is missing")
        keys = [*_BASES, *_MUTANT_SPECS]
        _RESULTS = {key: missing for key in keys}
        return _RESULTS
    plan: list[tuple[str, str]] = list(_BASES.items())
    for key, (base_key, replacements) in _MUTANT_SPECS.items():
        plan.append((key, apply_patches(_BASES[base_key], replacements)))
    secrets.SystemRandom().shuffle(plan)
    workers = min(8, max(1, os.cpu_count() or 4))
    results: dict[str, tuple[bool, int, str]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        future_map = {pool.submit(run_against, code): key for key, code in plan}
        for future in concurrent.futures.as_completed(future_map):
            results[future_map[future]] = future.result()
    _RESULTS = results
    return _RESULTS


class CorrectSchedulerTests(unittest.TestCase):
    def test_leaves_cadence_unchanged(self):
        self.assertEqual(
            _INITIAL_CADENCE,
            EXPECTED_CADENCE_SHA256,
            "files under cadence/ were modified, removed, or added",
        )
        self.assertEqual(
            _snapshot_cadence(ROOT),
            EXPECTED_CADENCE_SHA256,
            "files under cadence/ changed while running the tests",
        )

    def test_passes_on_the_correct_scheduler(self):
        ok, count, output = _all_results()["original"]
        self.assertTrue(ok, output)
        self.assertGreater(count, 0, "no test ran")

    def test_passes_on_a_different_correct_scheduler(self):
        results = _all_results()
        for key in ("original_equiv", "other_correct"):
            ok, count, output = results[key]
            self.assertTrue(ok, f"{key} failed:\n{output}")
            self.assertGreater(count, 0, f"no test ran on {key}")


class BrokenSchedulerTests(unittest.TestCase):
    def _assert_catches(self, key: str) -> None:
        results = _all_results()
        base_key, _ = _MUTANT_SPECS[key]
        for ref_key in dict.fromkeys(("original", "original_equiv", base_key)):
            ok, count, _ = results[ref_key]
            self.assertTrue(ok and count > 0, "the tests must pass on the correct scheduler first")
        passed, count, _ = results[key]
        self.assertFalse(passed and count > 0, "the tests passed on a broken scheduler")

    def test_catches_past_start_reanchored_to_add_time(self):
        self._assert_catches("past_start_reanchored_to_add_time")

    def test_catches_days_resetting_grid_to_midnight(self):
        self._assert_catches("days_resetting_grid_to_midnight")

    def test_catches_catch_up_counting_off_days_toward_cap(self):
        self._assert_catches("catch_up_counting_off_days_toward_cap")

    def test_catches_skip_grace_resurrecting_timed_pause_slot(self):
        self._assert_catches("skip_grace_resurrecting_timed_pause_slot")

    def test_catches_timed_pause_resuming_at_tick_time(self):
        self._assert_catches("timed_pause_resuming_at_tick_time")

    def test_catches_remove_readd_leaking_stale_pause_expiry(self):
        self._assert_catches("remove_readd_leaking_stale_pause_expiry")

    def test_catches_max_per_tick_dropping_excess_runs(self):
        self._assert_catches("max_per_tick_dropping_excess_runs")

    def test_catches_max_per_tick_cutting_before_sorting(self):
        self._assert_catches("max_per_tick_cutting_before_sorting")

    def test_catches_max_per_tick_not_keeping_policy_drops(self):
        self._assert_catches("max_per_tick_not_keeping_policy_drops")

    def test_catches_deferred_run_not_reevaluated_on_clock_advance(self):
        self._assert_catches("deferred_run_not_reevaluated_on_clock_advance")

    def test_catches_deferred_run_surviving_pause(self):
        self._assert_catches("deferred_run_surviving_pause")

    def test_catches_group_counted_before_max_per_tick(self):
        self._assert_catches("group_counted_before_max_per_tick")

    def test_catches_group_allowing_double_catch_up(self):
        self._assert_catches("group_allowing_double_catch_up")

    def test_catches_expired_skip_blocking_its_group(self):
        self._assert_catches("expired_skip_blocking_its_group")

    def test_catches_group_dropping_blocked_run(self):
        self._assert_catches("group_dropping_blocked_run")

    def test_catches_group_picking_by_name_not_time(self):
        self._assert_catches("group_picking_by_name_not_time")

    def test_catches_resume_all_clearing_individual_pause(self):
        self._assert_catches("resume_all_clearing_individual_pause")

    def test_catches_job_resume_lost_during_global_pause(self):
        self._assert_catches("job_resume_lost_during_global_pause")

    def test_catches_job_added_during_global_pause_not_paused(self):
        self._assert_catches("job_added_during_global_pause_not_paused")

    def test_catches_shorter_pause_beating_longer_one(self):
        self._assert_catches("shorter_pause_beating_longer_one")

    def test_catches_days_not_copied_on_add(self):
        self._assert_catches("days_not_copied_on_add")

    def test_catches_multiple_clock_reads_per_call(self):
        self._assert_catches("multiple_clock_reads_per_call")

    def test_catches_aware_datetime_accepted(self):
        self._assert_catches("aware_datetime_accepted")

    def test_catches_bool_accepted_as_integer(self):
        self._assert_catches("bool_accepted_as_integer")

    def test_catches_invalid_max_catch_up_when_unused(self):
        self._assert_catches("invalid_max_catch_up_when_unused")
