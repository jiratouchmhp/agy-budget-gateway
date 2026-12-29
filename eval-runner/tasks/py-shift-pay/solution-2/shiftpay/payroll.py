"""Payroll calculation, slip cent rounding, and retrospective corrections."""

from collections import defaultdict
from datetime import date
from fractions import Fraction
from typing import Iterable, Sequence

from .models import Employee, Line, Shift, Slip
from .overtime import ShiftEarnings, compute_employee_earnings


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
    shifts_by_employee: dict[str, list[Shift]] = defaultdict(list)
    for shift in shifts:
        shifts_by_employee[shift.employee_id].append(shift)

    paid_by_employee: dict[str, list[Slip]] = defaultdict(list)
    for slip in paid:
        paid_by_employee[slip.employee_id].append(slip)

    slips: list[Slip] = []
    for employee in employees:
        earnings = compute_employee_earnings(employee, shifts_by_employee[employee.id])
        lines = _build_period_lines(earnings, first_day, last_day)
        line_total = sum(line.total_cents for line in lines)
        corr = _correction_cents(
            earnings,
            paid_by_employee[employee.id],
            first_day,
            line_total,
        )
        slips.append(Slip(employee.id, first_day, last_day, lines, corr))
    return slips


def _build_period_lines(
    earnings: Sequence[ShiftEarnings],
    first_day: date,
    last_day: date,
) -> list[Line]:
    period_items = [
        item
        for item in earnings
        if first_day <= item.rounded.start.date() <= last_day
    ]
    if not period_items:
        return []

    running_exact = [Fraction(0), Fraction(0), Fraction(0)]
    running_rounded = [0, 0, 0]
    exact_cols: list[list[Fraction]] = []
    rounded_cols: list[list[int]] = []

    for item in period_items:
        ex = [item.exact_base_cents, item.exact_night_cents, item.exact_overtime_cents]
        exact_cols.append(ex)
        rd = [0, 0, 0]
        for col in range(3):
            running_exact[col] += ex[col]
            new_total = round_half_up(running_exact[col])
            rd[col] = new_total - running_rounded[col]
            running_rounded[col] = new_total
        rounded_cols.append(rd)

    target_total = round_half_up(sum(running_exact))
    cols_total = sum(running_rounded)
    diff = target_total - cols_total
    if diff == 1:
        remainders = [running_exact[c] - running_rounded[c] for c in range(3)]
        col = max(range(3), key=lambda c: (remainders[c], -c))
        for i in range(len(rounded_cols) - 1, -1, -1):
            if exact_cols[i][col] > 0:
                rounded_cols[i][col] += 1
                break
    elif diff == -1:
        remainders = [running_exact[c] - running_rounded[c] for c in range(3)]
        col = min(range(3), key=lambda c: (remainders[c], -c))
        for i in range(len(rounded_cols) - 1, -1, -1):
            if rounded_cols[i][col] > 0:
                rounded_cols[i][col] -= 1
                break

    return [
        Line(
            shift=item.rounded.shift,
            night_minutes=item.night_minutes,
            overtime_minutes=item.overtime_minutes,
            base_cents=rd[0],
            night_cents=rd[1],
            overtime_cents=rd[2],
            rounded_start=item.rounded.start,
            worked=item.worked_minutes,
        )
        for item, rd in zip(period_items, rounded_cols)
    ]


def _correction_cents(
    earnings: Sequence[ShiftEarnings],
    paid_slips: Sequence[Slip],
    first_day: date,
    current_line_total: int,
) -> int:
    earlier_slips = [slip for slip in paid_slips if slip.last_day < first_day]
    if not earlier_slips:
        return 0

    earlier_periods = {(slip.first_day, slip.last_day) for slip in earlier_slips}
    should_have_paid = sum(
        sum(line.total_cents for line in _build_period_lines(earnings, p_first, p_last))
        for p_first, p_last in earlier_periods
    )
    actually_paid = sum(slip.total_cents for slip in earlier_slips)
    raw_correction = should_have_paid - actually_paid
    if raw_correction < 0:
        max_takeback = current_line_total // 4
        return max(raw_correction, -max_takeback)
    return raw_correction


def round_half_up(value: Fraction) -> int:
    """Round an exact fraction to the nearest integer, half going up."""
    return (2 * value.numerator + value.denominator) // (2 * value.denominator)
