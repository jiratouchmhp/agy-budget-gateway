"""How long somebody worked in a shift."""

from .clock import minutes_between

BREAK_AFTER = 6 * 60
BREAK_NEEDED = 30


def worked_minutes(shift) -> int:
    """Minutes of a shift without its breaks."""
    present = minutes_between(shift.clock_in, shift.clock_out)
    breaks = shift.break_minutes + sum(break_length(start, end) for start, end in shift.breaks)
    if present - breaks > BREAK_AFTER:
        breaks = max(breaks, BREAK_NEEDED)
    return present - breaks


def break_length(start: str, end: str) -> int:
    return minute_of_day(end) - minute_of_day(start)


def minute_of_day(clock_time: str) -> int:
    hours, minutes = clock_time.split(":")
    return int(hours) * 60 + int(minutes)
