from datetime import timezone
from email.utils import parsedate_to_datetime
from typing import Dict


def doubled(first: float, times: int, limit: float) -> float:
    """`first`, doubled `times` times, but at most `limit`."""
    return min(limit, first * 2 ** min(times, 60))


def retry_after_time(headers: Dict[str, str], now: float, limit: float) -> float:
    """When the endpoint wants the next request. `now` when there is nothing that we can read."""
    values = [value for name, value in headers.items() if name.lower() == "retry-after"]
    if not values:
        return now
    text = values[0].strip()
    try:
        if text.isascii() and text.isdigit():
            return now + min(int(text), limit)
        moment = parsedate_to_datetime(text)
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
        return min(moment.timestamp(), now + limit)
    except (TypeError, ValueError, OverflowError):
        return now
