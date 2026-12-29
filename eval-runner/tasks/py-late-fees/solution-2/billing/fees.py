from datetime import date
from typing import Optional

from .models import (
    APPROVED,
    Customer,
    FeeAssessment,
    FeeSchedule,
    Invoice,
    LATE_FEE,
    LineItem,
    OPEN,
)
from .money import balance_due, percent_of_cents
from .rates import load_fee_schedule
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
    """Calculate the one-time late fee in cents for an invoice on as_of.

    Leaves the invoice unchanged and returns 0 when the invoice is ineligible,
    already has a late fee, falls before the schedule's effective_from date, or
    when the account kind's rule is not approved with all four numeric fields set.
    """
    if not is_overdue(invoice, as_of) or has_late_fee(invoice):
        return 0
    active_schedule = load_fee_schedule() if schedule is None else schedule
    if as_of < active_schedule.effective_from:
        return 0
    rule = active_schedule.for_kind(customer.kind)
    if (
        rule.status != APPROVED
        or rule.grace_days is None
        or rule.monthly_rate_percent is None
        or rule.flat_fee_cents is None
        or rule.cap_cents is None
        or isinstance(rule.grace_days, bool)
        or isinstance(rule.monthly_rate_percent, bool)
        or isinstance(rule.flat_fee_cents, bool)
        or isinstance(rule.cap_cents, bool)
    ):
        return 0
    days_overdue = (as_of - invoice.due_date).days
    if days_overdue <= rule.grace_days:
        return 0
    percentage_fee = percent_of_cents(balance_due(invoice), rule.monthly_rate_percent)
    return max(0, min(percentage_fee + rule.flat_fee_cents, rule.cap_cents))


def apply_late_fees(
    store: BillingStore,
    as_of: date,
    schedule: Optional[FeeSchedule] = None,
) -> list[FeeAssessment]:
    """Assess and append late fees to eligible overdue invoices in store.

    Invoices before effective_from, non-open or already-charged invoices, and
    accounts without an approved, complete fee rule (such as pending business
    accounts) are left unchanged with no late-fee line item or FeeAssessment.
    """
    active_schedule = load_fee_schedule() if schedule is None else schedule
    if as_of < active_schedule.effective_from:
        return []
    assessments: list[FeeAssessment] = []
    for invoice in store.all_invoices():
        if not is_overdue(invoice, as_of) or has_late_fee(invoice):
            continue
        customer = store.get_customer(invoice.customer_id)
        fee = calculate_late_fee(invoice, customer, as_of, schedule=active_schedule)
        if fee <= 0:
            continue
        invoice.items.append(LineItem(description="Late fee", amount_cents=fee, kind=LATE_FEE))
        assessments.append(
            FeeAssessment(
                invoice_id=invoice.id,
                customer_id=customer.id,
                amount_cents=fee,
                assessed_on=as_of,
            )
        )
    return assessments
