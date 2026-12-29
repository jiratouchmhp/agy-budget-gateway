from dataclasses import dataclass, field
from datetime import date, datetime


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
        started = [rate for rate in self.rates if rate.valid_from <= day]
        return max(reversed(started), key=lambda rate: rate.valid_from).cents_per_hour if started else 0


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


@dataclass(frozen=True)
class Line:
    """What one shift earned. Holds no shift, because a paid line must not follow later changes."""

    shift_id: str
    start: datetime
    minutes: int
    night_minutes: int
    overtime_minutes: int
    base_cents: int
    night_cents: int
    overtime_cents: int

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
