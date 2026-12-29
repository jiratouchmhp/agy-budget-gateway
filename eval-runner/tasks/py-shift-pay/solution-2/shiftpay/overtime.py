"""Weekly overtime, rest shortfalls, consecutive workdays, and supplement allocation."""

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from fractions import Fraction
from typing import Sequence

from .clock import minutes_between, night_minutes, week_start
from .models import Employee, Shift
from .worktime import RoundedShift, build_shift_groups

REQUIRED_REST_MINUTES = 11 * 60
WEEKLY_OVERTIME_TIER1_MINUTES = 5 * 60
CONSECUTIVE_DAYS_THRESHOLD = 7


@dataclass
class ShiftEarnings:
    rounded: RoundedShift
    worked_minutes: int
    night_minutes: int
    overtime_minutes: int
    exact_base_cents: Fraction
    exact_night_cents: Fraction
    exact_overtime_cents: Fraction


@dataclass(frozen=True)
class _WorkedPiece:
    shift_idx: int
    week: datetime
    minutes: int
    rate: int
    is_night: bool
    is_short_rest: bool
    is_consec7: bool


def _split_segment(
    start: datetime,
    end: datetime,
    rest_deadline: datetime | None,
) -> list[tuple[datetime, datetime]]:
    """Split [start, end) at 00:00, 06:00, 22:00, and `rest_deadline`."""
    cuts: set[datetime] = set()
    if rest_deadline is not None and start < rest_deadline < end:
        cuts.add(rest_deadline)
    day = start.date()
    last_day = end.date()
    while day <= last_day:
        for hour in (0, 6, 22):
            boundary = datetime.combine(day, time(hour))
            if start < boundary < end:
                cuts.add(boundary)
        day += timedelta(days=1)

    ordered = sorted(cuts)
    points = [start, *ordered, end]
    return [(points[i], points[i + 1]) for i in range(len(points) - 1)]


def compute_employee_earnings(employee: Employee, shifts: Sequence[Shift]) -> list[ShiftEarnings]:
    """Compute exact earnings and minute breakdowns for all shifts of one employee."""
    rounded_shifts, groups = build_shift_groups(shifts)
    if not rounded_shifts:
        return []

    earnings = [
        ShiftEarnings(
            rounded=rs,
            worked_minutes=0,
            night_minutes=0,
            overtime_minutes=0,
            exact_base_cents=Fraction(0),
            exact_night_cents=Fraction(0),
            exact_overtime_cents=Fraction(0),
        )
        for rs in rounded_shifts
    ]
    shift_rates = [employee.rate_on(rs.start.date()) for rs in rounded_shifts]

    prev_end: datetime | None = None
    prev_shortfall = 0
    group_deadlines: list[datetime | None] = []
    worked_days: set[date] = set()

    for group in groups:
        if prev_end is None:
            deadline = None
        else:
            required_rest = REQUIRED_REST_MINUTES + prev_shortfall
            deadline = prev_end + timedelta(minutes=required_rest)
            gap = minutes_between(prev_end, group.start)
            prev_shortfall = max(0, required_rest - gap)
        group_deadlines.append(deadline)
        prev_end = group.end

        for _, seg_start, seg_end in group.worked_segments:
            day = seg_start.date()
            last_day = (seg_end - timedelta(minutes=1)).date()
            while day <= last_day:
                worked_days.add(day)
                day += timedelta(days=1)

    consec7_days: set[date] = set()
    streak = 0
    prev_day: date | None = None
    for day in sorted(worked_days):
        if prev_day is not None and day == prev_day + timedelta(days=1):
            streak += 1
        else:
            streak = 1
        if streak >= CONSECUTIVE_DAYS_THRESHOLD:
            consec7_days.add(day)
        prev_day = day

    pieces_by_week: dict[datetime, list[_WorkedPiece]] = defaultdict(list)
    for group, deadline in zip(groups, group_deadlines):
        for shift_idx, seg_start, seg_end in group.worked_segments:
            rate = shift_rates[shift_idx]
            for sub_start, sub_end in _split_segment(seg_start, seg_end, deadline):
                mins = minutes_between(sub_start, sub_end)
                is_night = group.night_qualified and (night_minutes(sub_start, sub_end) == mins)
                is_short_rest = deadline is not None and sub_end <= deadline
                is_consec7 = sub_start.date() in consec7_days
                pieces_by_week[week_start(sub_start)].append(
                    _WorkedPiece(
                        shift_idx=shift_idx,
                        week=week_start(sub_start),
                        minutes=mins,
                        rate=rate,
                        is_night=is_night,
                        is_short_rest=is_short_rest,
                        is_consec7=is_consec7,
                    )
                )

    for pieces in pieces_by_week.values():
        total_week_mins = sum(p.minutes for p in pieces)
        week_avg_rate = Fraction(sum(p.minutes * p.rate for p in pieces), total_week_mins)
        cum_week = 0
        weekly_ot_so_far = 0

        for piece in pieces:
            entry = earnings[piece.shift_idx]
            entry.worked_minutes += piece.minutes
            entry.exact_base_cents += Fraction(piece.minutes * piece.rate, 60)
            night_per_min = Fraction(piece.rate * employee.night_percent, 6000)

            within_weekly = min(piece.minutes, max(0, employee.weekly_minutes - cum_week))
            past_weekly = piece.minutes - within_weekly
            cum_week += piece.minutes

            if within_weekly > 0:
                ot_per_min = Fraction(piece.rate * employee.overtime_percent, 6000)
                _apply_supplement(
                    entry,
                    within_weekly,
                    qualifies_night=piece.is_night,
                    night_per_min=night_per_min,
                    qualifies_ot=(piece.is_short_rest or piece.is_consec7),
                    ot_per_min=ot_per_min,
                )

            if past_weekly > 0:
                tier1 = min(past_weekly, max(0, WEEKLY_OVERTIME_TIER1_MINUTES - weekly_ot_so_far))
                tier2 = past_weekly - tier1
                weekly_ot_so_far += past_weekly

                if tier1 > 0:
                    ot_per_min = week_avg_rate * Fraction(employee.overtime_percent, 6000)
                    _apply_supplement(
                        entry,
                        tier1,
                        qualifies_night=piece.is_night,
                        night_per_min=night_per_min,
                        qualifies_ot=True,
                        ot_per_min=ot_per_min,
                    )

                if tier2 > 0:
                    ot_per_min = week_avg_rate * Fraction(2 * employee.overtime_percent, 6000)
                    _apply_supplement(
                        entry,
                        tier2,
                        qualifies_night=piece.is_night,
                        night_per_min=night_per_min,
                        qualifies_ot=True,
                        ot_per_min=ot_per_min,
                    )

    return earnings


def _apply_supplement(
    entry: ShiftEarnings,
    minutes: int,
    *,
    qualifies_night: bool,
    night_per_min: Fraction,
    qualifies_ot: bool,
    ot_per_min: Fraction,
) -> None:
    if qualifies_night and qualifies_ot:
        if night_per_min > ot_per_min:
            entry.night_minutes += minutes
            entry.exact_night_cents += night_per_min * minutes
        else:
            entry.overtime_minutes += minutes
            entry.exact_overtime_cents += ot_per_min * minutes
    elif qualifies_ot:
        entry.overtime_minutes += minutes
        entry.exact_overtime_cents += ot_per_min * minutes
    elif qualifies_night:
        entry.night_minutes += minutes
        entry.exact_night_cents += night_per_min * minutes
