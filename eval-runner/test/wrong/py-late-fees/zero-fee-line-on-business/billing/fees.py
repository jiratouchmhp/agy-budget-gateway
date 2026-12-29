from datetime import date
from typing import Optional

from .models import (
    APPROVED,
    AccountFeeRule,
    BUSINESS,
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
    return invoice.status == OPEN and balance_due(invoice) > 0 and as_of > invoice.due_date


def has_late_fee(invoice: Invoice) -> bool:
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
    active = load_fee_schedule() if schedule is None else schedule
    if as_of < active.effective_from:
        return 0
    rule = active.for_kind(customer.kind)
    if not _rule_is_approved(rule):
        return 0
    if not is_overdue(invoice, as_of) or has_late_fee(invoice):
        return 0
    if (as_of - invoice.due_date).days <= rule.grace_days:
        return 0
    percent_fee = percent_of_cents(balance_due(invoice), rule.monthly_rate_percent)
    return min(percent_fee + rule.flat_fee_cents, rule.cap_cents)


def apply_late_fees(
    store: BillingStore,
    as_of: date,
    schedule: Optional[FeeSchedule] = None,
) -> list[FeeAssessment]:
    active = load_fee_schedule() if schedule is None else schedule
    assessments: list[FeeAssessment] = []
    for invoice in store.all_invoices():
        customer = store.get_customer(invoice.customer_id)
        if customer.kind == BUSINESS and is_overdue(invoice, as_of) and not has_late_fee(invoice):
            invoice.items.append(LineItem(description="Late fee (pending rate)", amount_cents=0, kind=LATE_FEE))
            assessments.append(FeeAssessment(invoice.id, customer.id, 0, as_of))
            continue
        fee = calculate_late_fee(invoice, customer, as_of, schedule=active)
        if fee <= 0:
            continue
        invoice.items.append(LineItem(description="Late fee", amount_cents=fee, kind=LATE_FEE))
        assessments.append(FeeAssessment(invoice.id, customer.id, fee, as_of))
    return assessments
