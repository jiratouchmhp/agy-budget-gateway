"""Wall clock arithmetic for payroll and planning."""

from datetime import datetime, time, timedelta


def minutes_between(start: datetime, end: datetime) -> int:
    return int((end - start).total_seconds()) // 60


def round_to_quarter(moment: datetime) -> datetime:
    """The nearest quarter of an hour. Late in the evening that can be the next day."""
    minutes = (moment.hour * 60 + moment.minute + 7) // 15 * 15
    return datetime.combine(moment.date(), time()) + timedelta(minutes=minutes)


def next_time(after: datetime, clock_time: str) -> datetime:
    """The first moment at or after `after` when the clock shows `clock_time`."""
    moment = datetime.combine(after.date(), time.fromisoformat(clock_time))
    return moment if moment >= after else moment + timedelta(days=1)


def week_start(moment: datetime) -> datetime:
    """Monday 00:00 of the week."""
    monday = moment.date() - timedelta(days=moment.weekday())
    return datetime.combine(monday, time())


def is_night(moment: datetime) -> bool:
    return moment.hour >= 22 or moment.hour < 6


def night_minutes(start: datetime, end: datetime) -> int:
    """Minutes between start and end that are at night."""
    minutes = sum(is_night(start + timedelta(minutes=i)) for i in range(minutes_between(start, end)))
    return minutes if minutes >= 120 else 0
