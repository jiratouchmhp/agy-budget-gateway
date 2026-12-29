"""Wall clock arithmetic for payroll and planning."""

from datetime import datetime, time, timedelta


def minutes_between(start: datetime, end: datetime) -> int:
    return int((end - start).total_seconds()) // 60


def round_to_quarter(moment: datetime) -> datetime:
    """The nearest quarter of an hour."""
    minutes = (moment.hour * 60 + moment.minute + 7) // 15 * 15
    return moment.replace(hour=minutes // 60 % 24, minute=minutes % 60)


def week_start(moment: datetime) -> datetime:
    """Monday 00:00 of the week."""
    monday = moment.date() - timedelta(days=moment.weekday())
    return datetime.combine(monday, time())


def night_minutes(start: datetime, end: datetime) -> int:
    """Minutes between start and end that are at night."""
    night_start = datetime.combine(start.date(), time(22))
    night_end = night_start + timedelta(hours=8)
    return max(0, minutes_between(max(start, night_start), min(end, night_end)))
