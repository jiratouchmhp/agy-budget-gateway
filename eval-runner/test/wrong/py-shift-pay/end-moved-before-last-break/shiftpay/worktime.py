"""When somebody worked in a shift."""

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Iterable

from .clock import minutes_between, next_time, round_to_quarter
from .models import Shift

BREAK_RULES = ((6 * 60, 30), (9 * 60, 45))
MIN_BREAK_BLOCK = 15
GROUP_GAP = 60


@dataclass
class PreparedShift:
    shift: Shift
    start: datetime
    end: datetime
    minutes: list[datetime]
    worked_count: int


def worked_groups(
    shifts: Iterable[Shift],
) -> list[tuple[datetime, datetime, list[tuple[Shift, datetime, list[datetime]]]]]:
    """Shifts of one employee in clock-in order, grouped whenever the rounded gap is under an hour."""
    ordered = [prepare(shift) for shift in sorted(shifts, key=lambda shift: (shift.clock_in, shift.id))]
    groups: list[list[PreparedShift]] = []
    for item in ordered:
        if groups and minutes_between(groups[-1][-1].end, item.start) < GROUP_GAP:
            groups[-1].append(item)
        else:
            groups.append([item])
    result = []
    for group in groups:
        group_start, group_end = group[0].start, group[-1].end
        worked_set = {m for item in group for m in item.minutes[: item.worked_count]}
        qualifying = qualifying_breaks(group_start, group_end, worked_set)
        total_worked = sum(item.worked_count for item in group)
        total_off = 0
        for after, needed in BREAK_RULES:
            if total_worked > after and qualifying < needed:
                off = min(needed - qualifying, total_worked - after)
                qualifying += off
                total_worked -= off
                total_off += off
        for item in reversed(group):
            cut = min(total_off, item.worked_count)
            cutoff = item.end - timedelta(minutes=item.shift.break_minutes + cut)
            item.minutes = [minute for minute in item.minutes if minute < cutoff]
            total_off -= cut
        result.append((group_start, group_end, [(item.shift, item.start, item.minutes) for item in group]))
    return result


def qualifying_breaks(start: datetime, end: datetime, worked: set[datetime]) -> int:
    """Unpaid minutes inside [start, end) in continuous stretches of at least 15 minutes."""
    total = run = 0
    for i in range(minutes_between(start, end)):
        if start + timedelta(minutes=i) in worked:
            if run >= MIN_BREAK_BLOCK:
                total += run
            run = 0
        else:
            run += 1
    if run >= MIN_BREAK_BLOCK:
        total += run
    return total


def prepare(shift: Shift) -> PreparedShift:
    start, end = round_to_quarter(shift.clock_in), round_to_quarter(shift.clock_out)
    # A break can begin before the rounded start, so only the punched one tells which day it is on.
    breaks = []
    for raw_start, raw_end in shift.breaks:
        break_start = next_time(shift.clock_in, raw_start)
        breaks.append((break_start, next_time(break_start, raw_end)))
    present = [start + timedelta(minutes=i) for i in range(minutes_between(start, end))]
    worked = [minute for minute in present if not any(a <= minute < b for a, b in breaks)]
    worked_count = max(0, len(worked) - shift.break_minutes)
    return PreparedShift(shift, start, end, worked, worked_count)
