from datetime import date
from typing import Optional

from .models import Customer, FeeAssessment, FeeSchedule, Invoice, LATE_FEE, OPEN
from .money import balance_due
from .store import BillingStore


def is_overdue(invoice: Invoice, as_of: date) -> bool:
    """Return True when the invoice is open, unpaid, and past its due date."""
    return invoice.status == OPEN and balance_due(invoice) > 0 and as_of > invoice.due_date


def has_late_fee(invoice: Invoice) -> bool:
    """Return True when the invoice already carries a late-fee line item."""
    return any(item.kind == LATE_FEE for item in invoice.items)


def calculate_late_fee(
    invoice: Invoice,
    customer: Customer,
    as_of: date,
    schedule: Optional[FeeSchedule] = None,
) -> int:
    """Calculate the late fee in cents for an invoice on as_of.

    Not enabled yet; returns 0 until the rules in docs/late-fees.md are implemented.
    """
    return 0


def apply_late_fees(
    store: BillingStore,
    as_of: date,
    schedule: Optional[FeeSchedule] = None,
) -> list[FeeAssessment]:
    """Assess and append late fees to eligible overdue invoices in store.

    Not enabled yet; leaves invoices untouched until the rules in docs/late-fees.md are implemented.
    """
    return []
