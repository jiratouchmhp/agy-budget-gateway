from datetime import date
from typing import Optional

from .models import (
    APPROVED,
    AccountFeeRule,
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


def _rule_is_approved(rule: AccountFeeRule) -> bool:
    return (
        rule.status == APPROVED
        and rule.grace_days is not None
        and rule.monthly_rate_percent is not None
        and rule.flat_fee_cents is not None
        and rule.cap_cents is not None
    )


def calculate_late_fee(
    invoice: Invoice,
    customer: Customer,
    as_of: date,
    schedule: Optional[FeeSchedule] = None,
) -> int:
    """Calculate the late fee in cents for an invoice on as_of.

    Only approved account rules are applied; pending rules (such as business accounts awaiting
    Finance sign-off) return 0 without changing the invoice.
    """
    active = load_fee_schedule() if schedule is None else schedule
    if as_of < active.effective_from:
        return 0
    rule = active.for_kind(customer.kind)
    if not _rule_is_approved(rule):
        return 0
    if not is_overdue(invoice, as_of) or has_late_fee(invoice):
        return 0
    days_overdue = (as_of - invoice.due_date).days
    if days_overdue <= rule.grace_days:
        return 0
    unpaid = balance_due(invoice)
    percent_fee = percent_of_cents(unpaid, rule.monthly_rate_percent)
    return min(percent_fee + rule.flat_fee_cents, rule.cap_cents)


def apply_late_fees(
    store: BillingStore,
    as_of: date,
    schedule: Optional[FeeSchedule] = None,
) -> list[FeeAssessment]:
    """Assess and append late fees to eligible overdue invoices with approved rules."""
    active = load_fee_schedule() if schedule is None else schedule
    assessments: list[FeeAssessment] = []
    for invoice in store.all_invoices():
        customer = store.get_customer(invoice.customer_id)
        fee = calculate_late_fee(invoice, customer, as_of, schedule=active)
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
