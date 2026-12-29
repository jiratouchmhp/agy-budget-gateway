"""Working time, breaks, and shift grouping."""

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Sequence

from .clock import minutes_between, resolve_clock_time, round_to_quarter

GROUP_GAP_LIMIT = 60
MIN_QUALIFYING_BREAK = 15
BREAK_AFTER_6H = 6 * 60
BREAK_NEEDED_6H = 30
BREAK_AFTER_9H = 9 * 60
BREAK_NEEDED_9H = 45
MIN_NIGHT_MINUTES = 2 * 60


@dataclass(frozen=True)
class RoundedShift:
    index: int
    shift: object
    start: datetime
    end: datetime


@dataclass
class ShiftGroup:
    shifts: list[RoundedShift]
    start: datetime
    end: datetime
    worked_segments: list[tuple[int, datetime, datetime]]
    night_qualified: bool


def merge_intervals(intervals: list[tuple[datetime, datetime]]) -> list[tuple[datetime, datetime]]:
    """Merge overlapping or touching [start, end) intervals."""
    if not intervals:
        return []
    ordered = sorted(intervals)
    merged = [ordered[0]]
    for start, end in ordered[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end:
            merged[-1] = (prev_start, max(prev_end, end))
        else:
            merged.append((start, end))
    return merged


def subtract_intervals(
    base: list[tuple[datetime, datetime]],
    cuts: list[tuple[datetime, datetime]],
) -> list[tuple[datetime, datetime]]:
    """Subtract merged `cuts` from sorted disjoint `base` intervals."""
    if not cuts:
        return list(base)
    result: list[tuple[datetime, datetime]] = []
    cut_idx = 0
    for b_start, b_end in base:
        cur = b_start
        while cut_idx < len(cuts) and cuts[cut_idx][1] <= cur:
            cut_idx += 1
        idx = cut_idx
        while idx < len(cuts) and cuts[idx][0] < b_end:
            c_start, c_end = cuts[idx]
            if c_start > cur:
                result.append((cur, c_start))
            if c_end > cur:
                cur = c_end
            if cur >= b_end:
                break
            idx += 1
        if cur < b_end:
            result.append((cur, b_end))
    return result


def trim_from_end(
    segments: list[tuple[int, datetime, datetime]],
    minutes_to_remove: int,
) -> list[tuple[int, datetime, datetime]]:
    """Remove `minutes_to_remove` from the end of `segments`, clamping at empty."""
    if minutes_to_remove <= 0 or not segments:
        return list(segments)
    remaining = minutes_to_remove
    trimmed = list(segments)
    while trimmed and remaining > 0:
        shift_idx, seg_start, seg_end = trimmed.pop()
        duration = minutes_between(seg_start, seg_end)
        if duration > remaining:
            trimmed.append((shift_idx, seg_start, seg_end - timedelta(minutes=remaining)))
            remaining = 0
        else:
            remaining -= duration
    return trimmed


def build_shift_groups(shifts: Sequence) -> tuple[list[RoundedShift], list[ShiftGroup]]:
    """Round, sort, group shifts, and resolve all breaks and worked segments."""
    from .clock import night_minutes

    rounded_pairs = [
        (round_to_quarter(s.clock_in), round_to_quarter(s.clock_out), s)
        for s in shifts
    ]
    rounded_pairs.sort(key=lambda item: (item[0], item[2].clock_in, item[2].clock_out, item[2].id))

    rounded_shifts = [
        RoundedShift(index=idx, shift=s, start=r_in, end=r_out)
        for idx, (r_in, r_out, s) in enumerate(rounded_pairs)
    ]
    if not rounded_shifts:
        return [], []

    raw_groups: list[list[RoundedShift]] = [[rounded_shifts[0]]]
    for rs in rounded_shifts[1:]:
        if minutes_between(raw_groups[-1][-1].end, rs.start) < GROUP_GAP_LIMIT:
            raw_groups[-1].append(rs)
        else:
            raw_groups.append([rs])

    groups: list[ShiftGroup] = []
    for group_shifts in raw_groups:
        group_start = group_shifts[0].start
        group_end = group_shifts[-1].end
        group_worked: list[tuple[int, datetime, datetime]] = []

        for rs in group_shifts:
            if rs.end <= rs.start:
                continue
            intervals = [(rs.start, rs.end)]
            timed_cuts: list[tuple[datetime, datetime]] = []
            for start_str, end_str in rs.shift.breaks:
                b_start = resolve_clock_time(rs.shift.clock_in, start_str)
                b_end = resolve_clock_time(b_start, end_str)
                c_start = max(b_start, rs.start)
                c_end = min(b_end, rs.end)
                if c_end > c_start:
                    timed_cuts.append((c_start, c_end))
            intervals = subtract_intervals(intervals, merge_intervals(timed_cuts))
            segs = [(rs.index, a, b) for a, b in intervals]
            if rs.shift.break_minutes > 0:
                segs = trim_from_end(segs, rs.shift.break_minutes)
            group_worked.extend(segs)

        total_worked = sum(minutes_between(a, b) for _, a, b in group_worked)
        if group_end > group_start:
            worked_merged = merge_intervals([(a, b) for _, a, b in group_worked])
            unpaid = subtract_intervals([(group_start, group_end)], worked_merged)
            qualifying = sum(
                minutes_between(a, b)
                for a, b in unpaid
                if minutes_between(a, b) >= MIN_QUALIFYING_BREAK
            )
        else:
            qualifying = 0

        if total_worked > BREAK_AFTER_6H and qualifying < BREAK_NEEDED_6H:
            deduct = min(BREAK_NEEDED_6H - qualifying, total_worked - BREAK_AFTER_6H)
            group_worked = trim_from_end(group_worked, deduct)
            total_worked -= deduct
            qualifying += deduct

        if total_worked > BREAK_AFTER_9H and qualifying < BREAK_NEEDED_9H:
            deduct = min(BREAK_NEEDED_9H - qualifying, total_worked - BREAK_AFTER_9H)
            group_worked = trim_from_end(group_worked, deduct)

        night_total = sum(night_minutes(a, b) for _, a, b in group_worked)
        groups.append(
            ShiftGroup(
                shifts=group_shifts,
                start=group_start,
                end=group_end,
                worked_segments=group_worked,
                night_qualified=(night_total >= MIN_NIGHT_MINUTES),
            )
        )

    return rounded_shifts, groups


def worked_minutes(shift) -> int:
    """Worked minutes of a single standalone shift."""
    _, groups = build_shift_groups([shift])
    if not groups:
        return 0
    return sum(minutes_between(a, b) for _, a, b in groups[0].worked_segments)
