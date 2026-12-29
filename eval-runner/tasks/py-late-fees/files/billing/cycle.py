from datetime import date
from typing import Optional

from .fees import apply_late_fees, is_overdue
from .models import CycleSummary, FeeSchedule, Reminder
from .money import balance_due
from .store import BillingStore


def run_daily_cycle(
    store: BillingStore,
    as_of: date,
    schedule: Optional[FeeSchedule] = None,
) -> CycleSummary:
    """Apply late fees, find overdue invoices, and issue once-per-day reminders."""
    fees_applied = apply_late_fees(store, as_of, schedule=schedule)
    overdue_ids: list[str] = []
    reminders: list[Reminder] = []
    for invoice in store.all_invoices():
        if not is_overdue(invoice, as_of):
            continue
        overdue_ids.append(invoice.id)
        if as_of not in invoice.reminders_sent:
            customer = store.get_customer(invoice.customer_id)
            reminders.append(
                Reminder(
                    invoice_id=invoice.id,
                    customer_id=customer.id,
                    email=customer.email,
                    balance_cents=balance_due(invoice),
                    days_overdue=(as_of - invoice.due_date).days,
                    sent_on=as_of,
                )
            )
            invoice.reminders_sent.append(as_of)
    return CycleSummary(
        run_date=as_of,
        overdue_invoice_ids=overdue_ids,
        reminders_sent=reminders,
        fees_applied=fees_applied,
    )
