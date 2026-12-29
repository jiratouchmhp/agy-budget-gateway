from decimal import ROUND_HALF_UP, Decimal


def parse_price(text):
    """Cents for a price like "12.5". The supplier sends up to four decimals, so the result is rounded."""
    return int((Decimal(text) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))
