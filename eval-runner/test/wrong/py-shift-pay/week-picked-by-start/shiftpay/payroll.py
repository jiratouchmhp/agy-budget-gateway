from datetime import date, datetime, time
from fractions import Fraction
from math import floor
from typing import Iterable, Sequence

from .clock import week_start
from .models import Employee, Line, Shift, Slip
from .overtime import split_minutes


def run_payroll(
    employees: Iterable[Employee],
    shifts: Sequence[Shift],
    first_day: date,
    last_day: date,
    paid: Sequence[Slip] = (),
) -> list[Slip]:
    """The slips of all employees for the days from first_day to last_day.

    `shifts` holds every shift we know, also from other pay periods. `paid` holds the slips of all
    employees that were paid so far, in any order.
    """
    slips = []
    for employee in employees:
        own = [s for s in shifts if s.employee_id == employee.id]
        earlier = [slip for slip in paid if slip.employee_id == employee.id and slip.last_day < first_day]
        periods = {(slip.first_day, slip.last_day) for slip in earlier}
        owed = sum(
            line.total_cents
            for period_start, period_end in periods
            for line in pay_lines(employee, own, period_start, period_end)
        )
        raw_correction = owed - sum(slip.total_cents for slip in earlier)
        lines = pay_lines(employee, own, first_day, last_day)
        lines_total = sum(line.total_cents for line in lines)
        correction = max(raw_correction, -(lines_total // 4)) if raw_correction < 0 else raw_correction
        slips.append(Slip(employee.id, first_day, last_day, lines, correction))
    return slips


def pay_lines(employee: Employee, own: Iterable[Shift], first_day: date, last_day: date) -> list[Line]:
    """The lines for all shifts that start in the period."""
    monday = week_start(datetime.combine(first_day, time()))
    worked = split_minutes(employee, [s for s in own if s.clock_in >= monday])
    entries = [entry for entry in worked if first_day <= entry.start.date() <= last_day]
    if not entries:
        return []
    totals = [RunningTotal(), RunningTotal(), RunningTotal()]
    exacts = [(entry.base_exact, entry.night_exact, entry.overtime_exact) for entry in entries]
    cols = [[totals[c].add(row[c]) for row in exacts] for c in range(3)]
    exact_totals = [total.exact for total in totals]
    rounded_totals = [total.rounded for total in totals]
    diff = round_half_up(sum(exact_totals, Fraction(0))) - sum(rounded_totals)
    if diff == 1:
        col = max(range(3), key=lambda c: (exact_totals[c] - rounded_totals[c], -c))
        idx = max(i for i, row in enumerate(exacts) if row[col] > 0)
        cols[col][idx] += 1
    elif diff == -1:
        col = min(range(3), key=lambda c: (exact_totals[c] - rounded_totals[c], -c))
        idx = max(i for i, value in enumerate(cols[col]) if value > 0)
        cols[col][idx] -= 1
    return [
        Line(
            shift_id=entry.shift_id,
            start=entry.start,
            minutes=entry.minutes,
            night_minutes=entry.night,
            overtime_minutes=entry.overtime,
            base_cents=cols[0][i],
            night_cents=cols[1][i],
            overtime_cents=cols[2][i],
        )
        for i, entry in enumerate(entries)
    ]


def round_half_up(amount: Fraction) -> int:
    return floor(amount + Fraction(1, 2))


class RunningTotal:
    """Rounds the sum of all amounts so far, so that the rounded parts always add up to it."""

    def __init__(self) -> None:
        self.exact = Fraction(0)
        self.rounded = 0

    def add(self, amount: Fraction) -> int:
        """Whole cents for this amount."""
        self.exact += amount
        before, self.rounded = self.rounded, round_half_up(self.exact)
        return self.rounded - before
