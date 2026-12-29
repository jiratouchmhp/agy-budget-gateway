from __future__ import annotations

import re

DECIMALS: dict[str, int] = {
    "BHD": 3,
    "CLP": 0,
    "JPY": 0,
    "KRW": 0,
    "KWD": 3,
    "OMR": 3,
}
DEFAULT_DECIMALS = 2

DEFAULT_MAX_BATCH_MINOR = 100_000
MAX_BATCH_MINOR: dict[str, int] = {
    "BHD": 350_000,
    "CLP": 1_000_000,
    "JPY": 150_000,
    "KRW": 1_500_000,
    "KWD": 300_000,
    "OMR": 350_000,
}

_MAJOR_RE = re.compile(r"^(-?)([0-9]+)(?:\.([0-9]+))?\Z")


def decimals_for(currency: str) -> int:
    """Number of minor-unit decimal places for `currency`."""
    return DECIMALS.get(currency, DEFAULT_DECIMALS)


def max_batch_minor(currency: str) -> int:
    """Maximum sum of `amount_minor` allowed in one `book_batch` call for `currency`."""
    return MAX_BATCH_MINOR.get(currency, DEFAULT_MAX_BATCH_MINOR)


def to_minor_units(amount: str, currency: str) -> int:
    """Convert a major-unit decimal string to an exact integer in minor units.

    Works on text so nothing is lost to floating-point rounding.
    Examples: `to_minor_units("12.30", "EUR") == 1230`, `to_minor_units("1.234", "KWD") == 1234`.
    """
    if not isinstance(amount, str):
        raise ValueError(f"Bad amount: {amount!r} {currency}")
    match = _MAJOR_RE.match(amount)
    decimals = decimals_for(currency)
    if not match or len(match.group(3) or "") > decimals:
        raise ValueError(f"Bad amount: {amount!r} {currency}")
    frac = (match.group(3) or "").ljust(decimals, "0")
    units = int(match.group(2) + frac)
    return -units if match.group(1) and units else units
