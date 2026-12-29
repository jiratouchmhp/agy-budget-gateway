from typing import Iterable

from .models import Slip

HEADER = "employee;shift;start;hours;base;night;overtime;amount"


def export_csv(slips: Iterable[Slip]) -> str:
    """The slips in the form that accounting imports."""
    rows = [HEADER]
    for slip in slips:
        for line in slip.lines:
            cells = [
                slip.employee_id,
                line.shift_id,
                f"{line.start:%Y-%m-%d %H:%M}",
                f"{line.minutes / 60:.2f}",
                amount(line.base_cents),
                amount(line.night_cents),
                amount(line.overtime_cents),
                amount(line.total_cents),
            ]
            rows.append(";".join(cells))
        if slip.correction_cents:
            rows.append(f"{slip.employee_id};correction;;;;;;{amount(slip.correction_cents)}")
        rows.append(f"{slip.employee_id};total;;;;;;{amount(slip.total_cents)}")
    return "\n".join(rows) + "\n"


def amount(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    whole = abs(cents)
    return f"{sign}{whole // 100}.{whole % 100:02d}"
