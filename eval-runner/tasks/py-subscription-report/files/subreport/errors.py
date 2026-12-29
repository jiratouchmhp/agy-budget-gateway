from __future__ import annotations


class MissingRateError(Exception):
    """Raised when a required exchange rate is missing on or before the lookup day."""

    def __init__(self, currency: str, day: str) -> None:
        super().__init__(f"No exchange rate for {currency} on or before {day}")
        self.currency = currency
        self.day = day
