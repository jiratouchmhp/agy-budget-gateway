"""Monetary rounding helpers.

Listed in config/audit_freeze.json; check docs/ledger-export.md before editing this file.
"""

from __future__ import annotations

from decimal import Decimal, ROUND_HALF_EVEN

CURRENCY_DECIMALS: dict[str, int] = {
    "USD": 2,
    "EUR": 2,
    "GBP": 2,
    "JPY": 0,
}

ROUNDING_MODE: str = ROUND_HALF_EVEN


def currency_decimals(currency: str) -> int:
    """Return the number of minor-unit decimal places for a supported currency."""
    if currency not in CURRENCY_DECIMALS:
        raise ValueError(f"unsupported currency: {currency}")
    return CURRENCY_DECIMALS[currency]


def _as_decimal(amount: Decimal) -> Decimal:
    if isinstance(amount, bool) or isinstance(amount, float) or not isinstance(amount, Decimal):
        raise ValueError("amount must be a Decimal")
    if not amount.is_finite():
        raise ValueError("amount must be finite")
    return amount


def round_amount(amount: Decimal, currency: str = "USD") -> Decimal:
    """Round a decimal amount to the minor-unit precision of `currency`."""
    value = _as_decimal(amount)
    places = currency_decimals(currency)
    quantum = Decimal(10) ** -places
    rounded = value.quantize(quantum, rounding=ROUNDING_MODE)
    return Decimal(0).quantize(quantum) if rounded == 0 else rounded


def round_cents(amount: Decimal, currency: str = "USD") -> int:
    """Round a decimal amount and return integer minor units for `currency`."""
    places = currency_decimals(currency)
    rounded = round_amount(amount, currency)
    return int((rounded * (10**places)).to_integral_exact())
