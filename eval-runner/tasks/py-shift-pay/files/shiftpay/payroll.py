from datetime import date
from typing import Iterable, Sequence

from .clock import night_minutes, round_to_quarter
from .models import Employee, Line, Shift, Slip
from .overtime import split_overtime
from .worktime import worked_minutes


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
        own = [
            shift
            for shift in shifts
            if shift.employee_id == employee.id and first_day <= shift.clock_in.date() <= last_day
        ]
        for shift in own:
            shift.clock_in = round_to_quarter(shift.clock_in)
            shift.clock_out = round_to_quarter(shift.clock_out)
        overtime = split_overtime(own, employee.weekly_minutes)
        lines = [pay_shift(employee, shift, overtime.get(shift.id, 0)) for shift in own]
        slips.append(Slip(employee.id, first_day, last_day, lines, correction(employee, paid)))
    return slips


def pay_shift(employee: Employee, shift: Shift, overtime_minutes: int) -> Line:
    rate = employee.rate_on(shift.clock_in.date())
    night = night_minutes(shift.clock_in, shift.clock_out)
    return Line(
        shift=shift,
        night_minutes=night,
        overtime_minutes=overtime_minutes,
        base_cents=cents_for(worked_minutes(shift), rate),
        night_cents=cents_for(night, rate, employee.night_percent),
        overtime_cents=cents_for(overtime_minutes, rate, employee.overtime_percent),
    )


def correction(employee: Employee, paid: Iterable[Slip]) -> int:
    """The difference for shifts that were changed after they had been paid."""
    difference = 0
    for slip in paid:
        if slip.employee_id == employee.id:
            for line in slip.lines:
                rate = employee.rate_on(line.start.date())
                difference += cents_for(line.minutes, rate) - line.base_cents
    return difference


def cents_for(minutes: int, rate: int, percent: int = 100) -> int:
    return round(minutes / 60 * rate * percent / 100)
