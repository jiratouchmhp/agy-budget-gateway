from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from fractions import Fraction
from typing import Iterable

from .clock import is_night, minutes_between, week_start
from .models import Employee, Shift
from .worktime import worked_groups

NIGHT_NEEDED = 2 * 60
REST_NEEDED = 11 * 60
DOUBLE_OVERTIME_AFTER = 5 * 60
CONSECUTIVE_DAY_LIMIT = 7


@dataclass(frozen=True)
class Worked:
    """One shift with its minutes and exact cent amounts."""

    shift_id: str
    start: datetime
    minutes: int
    night: int
    overtime: int
    base_exact: Fraction
    night_exact: Fraction
    overtime_exact: Fraction


def consecutive_overtime_days(worked_days: set[date]) -> set[date]:
    """Calendar days that are the 7th or later day of an unbroken worked-day run."""
    flagged: set[date] = set()
    for day in sorted(worked_days):
        if day - timedelta(days=1) not in worked_days:
            run = 0
            cursor = day
            while cursor in worked_days:
                run += 1
                if run >= CONSECUTIVE_DAY_LIMIT:
                    flagged.add(cursor)
                cursor += timedelta(days=1)
    return flagged


def split_minutes(employee: Employee, shifts: Iterable[Shift]) -> list[Worked]:
    """All shifts of one employee in the order of clock-in."""
    groups = worked_groups(shifts)
    week_rate_sum: Counter[datetime] = Counter()
    week_count: Counter[datetime] = Counter()
    worked_days: set[date] = set()
    shift_rates: dict[int, int] = {}

    for _, _, group in groups:
        for shift, start, minutes in group:
            rate = employee.rate_on(start.date())
            shift_rates[id(shift)] = rate
            for minute in minutes:
                week = week_start(minute)
                week_rate_sum[week] += rate
                week_count[week] += 1
                worked_days.add(minute.date())

    streak_days = consecutive_overtime_days(worked_days)
    week_minutes: Counter[datetime] = Counter()
    prev_end: datetime | None = None
    rest_debt = 0
    result = []

    for group_start, group_end, group in groups:
        if prev_end is None:
            rest_until = None
        else:
            required = REST_NEEDED + rest_debt
            rest_until = prev_end + timedelta(minutes=required)
            rest_debt = max(0, required - minutes_between(prev_end, group_start))

        earns_night = sum(is_night(minute) for _, _, minutes in group for minute in minutes) >= NIGHT_NEEDED
        for shift, start, minutes in group:
            rate = shift_rates[id(shift)]
            night_weight = rate * employee.night_percent
            night = overtime = shift_ot_only = 0
            week_ot_weighted: Counter[datetime] = Counter()
            for minute in minutes:
                week = week_start(minute)
                week_minutes[week] += 1
                weekly_ot = max(0, week_minutes[week] - employee.weekly_minutes)
                short_rest = rest_until is not None and minute < rest_until
                is_streak = minute.date() in streak_days
                at_night = earns_night and is_night(minute)
                nw = night_weight if at_night else 0
                if is_streak:
                    if rate * employee.overtime_percent >= nw:
                        overtime += 1
                        shift_ot_only += 1
                    elif at_night:
                        night += 1
                elif weekly_ot > 0:
                    tier = 2 if weekly_ot > DOUBLE_OVERTIME_AFTER else 1
                    if week_rate_sum[week] * employee.overtime_percent * tier >= nw * week_count[week]:
                        overtime += 1
                        week_ot_weighted[week] += tier
                    elif at_night:
                        night += 1
                elif short_rest or is_streak:
                    if rate * employee.overtime_percent >= nw:
                        overtime += 1
                        shift_ot_only += 1
                    elif at_night:
                        night += 1
                elif at_night:
                    night += 1

            ot_exact = Fraction(shift_ot_only * rate * employee.overtime_percent, 6000)
            for week, weighted_mins in week_ot_weighted.items():
                ot_exact += Fraction(
                    weighted_mins * week_rate_sum[week] * employee.overtime_percent,
                    week_count[week] * 6000,
                )
            result.append(
                Worked(
                    shift.id,
                    start,
                    len(minutes),
                    night,
                    overtime,
                    Fraction(len(minutes) * rate, 60),
                    Fraction(night * night_weight, 6000),
                    ot_exact,
                )
            )
        prev_end = group_end
    return result
