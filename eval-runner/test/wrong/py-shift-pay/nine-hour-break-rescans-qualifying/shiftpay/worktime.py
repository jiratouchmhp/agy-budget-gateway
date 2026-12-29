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
        qualifying = qualifying_breaks(group_start, group_end, {m for item in group for m in item.minutes})
        total_worked = sum(len(item.minutes) for item in group)
        for after, needed in BREAK_RULES:
            if total_worked > after and qualifying < needed:
                off = min(needed - qualifying, total_worked - after)
                total_worked -= off
                for item in reversed(group):
                    if off <= 0:
                        break
                    cut = min(off, len(item.minutes))
                    if cut:
                        del item.minutes[-cut:]
                        off -= cut
                qualifying = qualifying_breaks(
                    group_start, group_end, {m for item in group for m in item.minutes}
                )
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
    worked = worked[: max(0, len(worked) - shift.break_minutes)]
    return PreparedShift(shift, start, end, worked)
