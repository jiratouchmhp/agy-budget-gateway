from decimal import Decimal, ROUND_HALF_UP

from .models import Invoice


def total_cents(invoice: Invoice) -> int:
    """Return the sum of all line items on the invoice, in cents."""
    return sum(item.amount_cents for item in invoice.items)


def paid_cents(invoice: Invoice) -> int:
    """Return the sum of all payments recorded against the invoice, in cents."""
    return sum(payment.amount_cents for payment in invoice.payments)


def balance_due(invoice: Invoice) -> int:
    """Return the remaining unpaid balance on the invoice, in cents."""
    return max(0, total_cents(invoice) - paid_cents(invoice))


def percent_of_cents(amount_cents: int, rate_percent: Decimal) -> int:
    """Return rate_percent of amount_cents, rounded half up to whole cents."""
    raw = Decimal(amount_cents) * Decimal(str(rate_percent)) / Decimal(100)
    return int(raw.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def format_cents(amount_cents: int, currency: str = "USD") -> str:
    """Format an integer cent amount for display."""
    sign = "-" if amount_cents < 0 else ""
    whole, cents = divmod(abs(amount_cents), 100)
    if currency == "USD":
        return f"{sign}${whole}.{cents:02d}"
    return f"{sign}{currency} {whole}.{cents:02d}"
