from typing import Iterable

from .clock import night_minutes
from .models import Shift


def planned_nights(shifts: Iterable[Shift]) -> dict[str, int]:
    """Planned night minutes by employee ID, for the planning screen."""
    nights: dict[str, int] = {}
    for shift in shifts:
        planned = night_minutes(shift.clock_in, shift.clock_out)
        nights[shift.employee_id] = nights.get(shift.employee_id, 0) + planned
    return nights
