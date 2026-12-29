import unittest
from datetime import date
from decimal import Decimal

from billing import (
    APPROVED,
    BUSINESS,
    BillingStore,
    LineItem,
    OPEN,
    PAID,
    PRIVATE,
    apply_late_fees,
    balance_due,
    calculate_late_fee,
    format_cents,
    load_fee_schedule,
    percent_of_cents,
    run_daily_cycle,
)


class BillingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = BillingStore()
        self.store.add_customer("p1", "Jordan Lee", PRIVATE, "jordan@example.com")
        self.store.add_customer("b1", "Pinecrest Stationery", BUSINESS, "ap@pinecrest.example")

    def test_payments_update_balance_and_status(self) -> None:
        inv = self.store.create_invoice(
            "inv-1",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 15),
            items=[LineItem("Monthly service", 12_500)],
        )
        self.store.record_payment("inv-1", 5_000, date(2026, 4, 5))
        self.assertEqual(balance_due(inv), 7_500)
        self.assertEqual(inv.status, OPEN)
        self.store.record_payment("inv-1", 7_500, date(2026, 4, 10))
        self.assertEqual(balance_due(inv), 0)
        self.assertEqual(inv.status, PAID)

    def test_money_helpers(self) -> None:
        self.assertEqual(percent_of_cents(1_500, Decimal("1.5")), 23)
        self.assertEqual(percent_of_cents(20_000, Decimal("1.5")), 300)
        self.assertEqual(format_cents(12_505), "$125.05")

    def test_loads_fee_schedule(self) -> None:
        schedule = load_fee_schedule()
        self.assertEqual(schedule.currency, "USD")
        self.assertEqual(schedule.private.status, APPROVED)
        self.assertEqual(schedule.private.grace_days, 5)
        self.assertEqual(schedule.private.monthly_rate_percent, Decimal("1.5"))
        self.assertEqual(schedule.private.flat_fee_cents, 500)
        self.assertEqual(schedule.private.cap_cents, 5_000)

    def test_current_and_paid_invoices_get_no_late_fee(self) -> None:
        customer = self.store.get_customer("p1")
        current = self.store.create_invoice(
            "inv-current",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 30),
            items=[LineItem("Plan", 10_000)],
        )
        paid = self.store.create_invoice(
            "inv-paid",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 5),
            items=[LineItem("Plan", 10_000)],
        )
        self.store.record_payment("inv-paid", 10_000, date(2026, 4, 4))
        self.assertEqual(calculate_late_fee(current, customer, date(2026, 4, 20)), 0)
        self.assertEqual(calculate_late_fee(paid, customer, date(2026, 4, 20)), 0)
        self.assertEqual(apply_late_fees(self.store, date(2026, 4, 20)), [])

    def test_daily_cycle_lists_overdue_and_sends_one_reminder_per_day(self) -> None:
        self.store.create_invoice(
            "inv-p",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Service", 20_000)],
        )
        self.store.create_invoice(
            "inv-b",
            "b1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Retainer", 150_000)],
        )
        first = run_daily_cycle(self.store, date(2026, 4, 20))
        self.assertEqual(sorted(first.overdue_invoice_ids), ["inv-b", "inv-p"])
        self.assertEqual(sorted(r.invoice_id for r in first.reminders_sent), ["inv-b", "inv-p"])
        second = run_daily_cycle(self.store, date(2026, 4, 20))
        self.assertEqual(second.reminders_sent, [])
