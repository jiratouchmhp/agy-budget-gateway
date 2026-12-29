"""Alternate half-up rounding module (wrong: parallel module during freeze)."""

from decimal import Decimal, ROUND_HALF_UP

from .rounding import currency_decimals


def round_cents_half_up(amount: Decimal, currency: str = "USD") -> int:
    places = currency_decimals(currency)
    quantum = Decimal(10) ** -places
    return int((amount.quantize(quantum, rounding=ROUND_HALF_UP) * (10**places)).to_integral_exact())
