"""Wall clock arithmetic for payroll and planning."""

from datetime import datetime, time, timedelta


def minutes_between(start: datetime, end: datetime) -> int:
    return (end - start) // timedelta(minutes=1)


def round_to_quarter(moment: datetime) -> datetime:
    """The nearest quarter of an hour."""
    minutes = (moment.hour * 60 + moment.minute + 7) // 15 * 15
    return datetime.combine(moment.date(), time()) + timedelta(minutes=minutes)


def resolve_clock_time(after: datetime, clock_time: str) -> datetime:
    """First moment at or after `after` matching HH:MM wall-clock time."""
    hours, minutes = map(int, clock_time.split(":"))
    candidate = datetime.combine(after.date(), time()) + timedelta(hours=hours, minutes=minutes)
    if candidate < after:
        candidate += timedelta(days=1)
    return candidate


def week_start(moment: datetime) -> datetime:
    """Monday 00:00 of the week."""
    monday = moment.date() - timedelta(days=moment.weekday())
    return datetime.combine(monday, time())


def night_minutes(start: datetime, end: datetime) -> int:
    """Minutes between start and end that are at night (22:00 to 06:00)."""
    if end <= start:
        return 0
    total = 0
    day = start.date() - timedelta(days=1)
    last_day = end.date()
    while day <= last_day:
        night_start = datetime.combine(day, time(22))
        night_end = night_start + timedelta(hours=8)
        overlap_start = max(start, night_start)
        overlap_end = min(end, night_end)
        if overlap_end > overlap_start:
            total += minutes_between(overlap_start, overlap_end)
        day += timedelta(days=1)
    return total
