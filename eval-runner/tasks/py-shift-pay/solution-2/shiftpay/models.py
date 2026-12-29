from dataclasses import dataclass, field
from datetime import date, datetime

from .worktime import worked_minutes


@dataclass
class Rate:
    valid_from: date
    cents_per_hour: int


@dataclass
class Employee:
    id: str
    weekly_minutes: int
    rates: list[Rate]
    night_percent: int = 25
    overtime_percent: int = 50

    def rate_on(self, day: date) -> int:
        """Cents per hour on the given day."""
        valid = [rate for rate in self.rates if rate.valid_from <= day]
        return max(enumerate(valid), key=lambda item: (item[1].valid_from, item[0]))[1].cents_per_hour


@dataclass
class Shift:
    id: str
    employee_id: str
    clock_in: datetime
    clock_out: datetime
    # Clock times as the terminal sends them, for example ("12:00", "12:30").
    breaks: list[tuple[str, str]] = field(default_factory=list)
    # Old terminals only send how long all breaks were.
    break_minutes: int = 0


@dataclass
class Line:
    """What one shift earned."""

    shift: Shift
    night_minutes: int
    overtime_minutes: int
    base_cents: int
    night_cents: int
    overtime_cents: int
    rounded_start: datetime | None = field(default=None, repr=False)
    worked: int | None = field(default=None, repr=False)

    @property
    def shift_id(self) -> str:
        return self.shift.id

    @property
    def start(self) -> datetime:
        return self.rounded_start if self.rounded_start is not None else self.shift.clock_in

    @property
    def minutes(self) -> int:
        return self.worked if self.worked is not None else worked_minutes(self.shift)

    @property
    def total_cents(self) -> int:
        return self.base_cents + self.night_cents + self.overtime_cents


@dataclass
class Slip:
    """What one employee is paid for the days from first_day to last_day."""

    employee_id: str
    first_day: date
    last_day: date
    lines: list[Line]
    correction_cents: int = 0

    @property
    def total_cents(self) -> int:
        return sum(line.total_cents for line in self.lines) + self.correction_cents
