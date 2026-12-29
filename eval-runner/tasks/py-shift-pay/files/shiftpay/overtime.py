from collections import defaultdict
from typing import Iterable

from .clock import week_start
from .models import Shift
from .worktime import worked_minutes


def split_overtime(shifts: Iterable[Shift], weekly_minutes: int) -> dict[str, int]:
    """Overtime minutes by shift ID, for the shifts of one employee."""
    weeks = defaultdict(list)
    for shift in shifts:
        weeks[week_start(shift.clock_in)].append(shift)
    overtime = {}
    for week in weeks.values():
        extra = sum(worked_minutes(shift) for shift in week) - weekly_minutes
        if extra > 0:
            overtime[week[-1].id] = extra
    return overtime
