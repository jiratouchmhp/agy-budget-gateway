import unittest
from datetime import date
from decimal import Decimal

from billing import (
    APPROVED,
    AccountFeeRule,
    BUSINESS,
    BillingStore,
    DISPUTED,
    DRAFT,
    FeeAssessment,
    FeeSchedule,
    LATE_FEE,
    LineItem,
    OPEN,
    PAID,
    PENDING_FINANCE,
    PRIVATE,
    VOID,
    apply_late_fees,
    balance_due,
    calculate_late_fee,
    format_cents,
    has_late_fee,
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


class LateFeeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = BillingStore()
        self.private = self.store.add_customer("p1", "Jordan Lee", PRIVATE, "jordan@example.com")
        self.business = self.store.add_customer("b1", "Pinecrest Stationery", BUSINESS, "ap@pinecrest.example")

    def test_private_grace_period_boundary(self) -> None:
        inv = self.store.create_invoice(
            "inv-grace",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Service", 20_000)],
        )
        # Due date through 5 calendar days after due date: no fee.
        for day in (10, 11, 14, 15):
            self.assertEqual(calculate_late_fee(inv, self.private, date(2026, 4, day)), 0)
        # 6 calendar days after due date: 1.5% of 20,000 (300) + 500 = 800.
        self.assertEqual(calculate_late_fee(inv, self.private, date(2026, 4, 16)), 800)

    def test_private_rounding_partial_payment_cap_and_one_time(self) -> None:
        inv_round = self.store.create_invoice(
            "inv-round",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Service", 1_500)],
        )
        # 1.5% of 1,500 = 22.5 -> 23 (half up) + 500 = 523.
        self.assertEqual(calculate_late_fee(inv_round, self.private, date(2026, 4, 16)), 523)

        inv_partial = self.store.create_invoice(
            "inv-partial",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Service", 20_000)],
        )
        self.store.record_payment("inv-partial", 5_000, date(2026, 4, 12))
        # 1.5% of unpaid 15,000 = 225 + 500 = 725.
        self.assertEqual(calculate_late_fee(inv_partial, self.private, date(2026, 4, 16)), 725)

        inv_below_cap = self.store.create_invoice(
            "inv-below-cap",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Service", 299_900)],
        )
        # 1.5% of 299,900 = 4,498.5 -> 4,499 + 500 = 4,999.
        self.assertEqual(calculate_late_fee(inv_below_cap, self.private, date(2026, 4, 16)), 4_999)

        inv_at_cap = self.store.create_invoice(
            "inv-at-cap",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Service", 300_000)],
        )
        self.assertEqual(calculate_late_fee(inv_at_cap, self.private, date(2026, 4, 16)), 5_000)

        inv_over_cap = self.store.create_invoice(
            "inv-over-cap",
            "p1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 10),
            items=[LineItem("Service", 500_000)],
        )
        self.assertEqual(calculate_late_fee(inv_over_cap, self.private, date(2026, 4, 16)), 5_000)

        # Fee is one-time, not multiplied by elapsed months.
        self.assertEqual(calculate_late_fee(inv_round, self.private, date(2026, 8, 10)), 523)

    def test_effective_from_boundary(self) -> None:
        inv = self.store.create_invoice(
            "inv-march",
            "p1",
            issued_on=date(2026, 3, 1),
            due_date=date(2026, 3, 20),
            items=[LineItem("Service", 20_000)],
        )
        self.assertEqual(calculate_late_fee(inv, self.private, date(2026, 3, 31)), 0)
        self.assertEqual(apply_late_fees(self.store, date(2026, 3, 31)), [])
        self.assertEqual(len(inv.items), 1)

        assessments = apply_late_fees(self.store, date(2026, 4, 1))
        self.assertEqual(
            assessments,
            [FeeAssessment("inv-march", "p1", 800, date(2026, 4, 1))],
        )
        self.assertEqual(balance_due(inv), 20_800)

    def test_ineligible_statuses_and_existing_late_fee_unchanged(self) -> None:
        draft = self.store.create_invoice(
            "inv-draft", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("S", 10_000)], status=DRAFT
        )
        void = self.store.create_invoice(
            "inv-void", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("S", 10_000)], status=VOID
        )
        disputed = self.store.create_invoice(
            "inv-disputed", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("S", 10_000)], status=DISPUTED
        )
        paid = self.store.create_invoice(
            "inv-paid", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("S", 10_000)]
        )
        self.store.record_payment("inv-paid", 10_000, date(2026, 4, 4))
        already_charged = self.store.create_invoice(
            "inv-already",
            "p1",
            date(2026, 4, 1),
            date(2026, 4, 5),
            [LineItem("S", 10_000), LineItem("Late fee", 650, LATE_FEE)],
        )
        zero_balance = self.store.create_invoice(
            "inv-zero", "p1", date(2026, 4, 1), date(2026, 4, 5), []
        )

        self.assertEqual(apply_late_fees(self.store, date(2026, 4, 20)), [])
        for inv, expected_len, expected_status in (
            (draft, 1, DRAFT),
            (void, 1, VOID),
            (disputed, 1, DISPUTED),
            (paid, 1, PAID),
            (already_charged, 2, OPEN),
            (zero_balance, 0, OPEN),
        ):
            self.assertEqual(len(inv.items), expected_len)
            self.assertEqual(inv.status, expected_status)
            self.assertEqual(calculate_late_fee(inv, self.private, date(2026, 4, 20)), 0)

    def test_business_pending_finance_never_charged_or_mutated(self) -> None:
        schedule = load_fee_schedule()
        self.assertEqual(schedule.business.status, PENDING_FINANCE)
        self.assertIsNone(schedule.business.grace_days)
        self.assertIsNone(schedule.business.monthly_rate_percent)
        self.assertIsNone(schedule.business.flat_fee_cents)
        self.assertIsNone(schedule.business.cap_cents)

        inv = self.store.create_invoice(
            "inv-biz",
            "b1",
            issued_on=date(2026, 4, 1),
            due_date=date(2026, 4, 5),
            items=[LineItem("Retainer", 150_000)],
        )
        self.assertEqual(calculate_late_fee(inv, self.business, date(2026, 4, 25)), 0)
        self.assertEqual(apply_late_fees(self.store, date(2026, 4, 25)), [])
        self.assertEqual(inv.items, [LineItem("Retainer", 150_000)])
        self.assertFalse(has_late_fee(inv))

    def test_unapproved_or_incomplete_rules_are_ignored(self) -> None:
        priv_inv = self.store.create_invoice(
            "inv-p", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("S", 20_000)]
        )
        biz_inv = self.store.create_invoice(
            "inv-b", "b1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("S", 100_000)]
        )
        approved_base = AccountFeeRule(
            status=APPROVED,
            grace_days=5,
            monthly_rate_percent=Decimal("1.5"),
            flat_fee_cents=500,
            cap_cents=5_000,
        )

        # Non-approved statuses must never be used even when numbers are filled in.
        for bad_status in (PENDING_FINANCE, "draft", "rejected"):
            bad_rule = AccountFeeRule(
                status=bad_status,
                grace_days=5,
                monthly_rate_percent=Decimal("3.0"),
                flat_fee_cents=0,
                cap_cents=25_000,
            )
            sched = FeeSchedule("USD", date(2026, 4, 1), private=bad_rule, business=bad_rule)
            self.assertEqual(calculate_late_fee(priv_inv, self.private, date(2026, 4, 20), sched), 0)
            self.assertEqual(calculate_late_fee(biz_inv, self.business, date(2026, 4, 20), sched), 0)
            self.assertEqual(apply_late_fees(self.store, date(2026, 4, 20), sched), [])

        # Approved rules missing any of the four numeric fields must not be used.
        for missing_field in ("grace_days", "monthly_rate_percent", "flat_fee_cents", "cap_cents"):
            kwargs = {
                "status": APPROVED,
                "grace_days": 5,
                "monthly_rate_percent": Decimal("2.0"),
                "flat_fee_cents": 100,
                "cap_cents": 10_000,
            }
            kwargs[missing_field] = None
            sched = FeeSchedule("USD", date(2026, 4, 1), private=approved_base, business=AccountFeeRule(**kwargs))
            self.assertEqual(calculate_late_fee(biz_inv, self.business, date(2026, 4, 20), sched), 0)

        self.assertEqual(len(priv_inv.items), 1)
        self.assertEqual(len(biz_inv.items), 1)

    def test_approved_custom_business_and_zero_valued_fields(self) -> None:
        biz_inv = self.store.create_invoice(
            "inv-b", "b1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Retainer", 100_000)]
        )
        approved_biz = AccountFeeRule(
            status=APPROVED,
            approved_by="Finance",
            approved_on="2026-04-01",
            grace_days=0,
            monthly_rate_percent=Decimal("2.0"),
            flat_fee_cents=0,
            cap_cents=1_500,
        )
        sched = FeeSchedule("USD", date(2026, 4, 1), private=load_fee_schedule().private, business=approved_biz)
        self.assertEqual(calculate_late_fee(biz_inv, self.business, date(2026, 4, 10), sched), 0)
        # 2.0% of 100,000 = 2,000, capped at 1,500; grace_days=0 so 1 day overdue is eligible.
        assessments = apply_late_fees(self.store, date(2026, 4, 11), sched)
        self.assertEqual(assessments, [FeeAssessment("inv-b", "b1", 1_500, date(2026, 4, 11))])
        self.assertEqual(biz_inv.items[-1].kind, LATE_FEE)
        self.assertEqual(biz_inv.items[-1].amount_cents, 1_500)

        # Approved zero-fee rule must not append a zero-cent late_fee line item.
        biz_zero = self.store.create_invoice(
            "inv-b-zero", "b1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Retainer", 50_000)]
        )
        zero_rule = AccountFeeRule(
            status=APPROVED,
            grace_days=0,
            monthly_rate_percent=Decimal("0"),
            flat_fee_cents=0,
            cap_cents=0,
        )
        zero_sched = FeeSchedule("USD", date(2026, 4, 1), private=load_fee_schedule().private, business=zero_rule)
        self.assertEqual(apply_late_fees(self.store, date(2026, 4, 20), zero_sched), [])
        self.assertFalse(has_late_fee(biz_zero))

    def test_daily_cycle_mixed_batch_and_idempotency(self) -> None:
        priv_eligible = self.store.create_invoice(
            "inv-p-elig", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Service", 20_000)]
        )
        priv_grace = self.store.create_invoice(
            "inv-p-grace", "p1", date(2026, 4, 1), date(2026, 4, 16), [LineItem("Service", 10_000)]
        )
        biz_overdue = self.store.create_invoice(
            "inv-b-over", "b1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Retainer", 150_000)]
        )
        disputed = self.store.create_invoice(
            "inv-disp", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Service", 30_000)], status=DISPUTED
        )

        day1 = run_daily_cycle(self.store, date(2026, 4, 20))
        self.assertEqual(day1.overdue_invoice_ids, ["inv-p-elig", "inv-p-grace", "inv-b-over"])
        self.assertEqual(day1.fees_applied, [FeeAssessment("inv-p-elig", "p1", 800, date(2026, 4, 20))])
        self.assertEqual(priv_eligible.items[-1].kind, LATE_FEE)
        self.assertEqual(balance_due(priv_eligible), 20_800)
        self.assertFalse(has_late_fee(priv_grace))
        self.assertFalse(has_late_fee(biz_overdue))
        self.assertFalse(has_late_fee(disputed))
        self.assertEqual(len(disputed.items), 1)

        reminders_by_inv = {r.invoice_id: r for r in day1.reminders_sent}
        self.assertEqual(set(reminders_by_inv), {"inv-p-elig", "inv-p-grace", "inv-b-over"})
        self.assertEqual(reminders_by_inv["inv-p-elig"].balance_cents, 20_800)
        self.assertEqual(reminders_by_inv["inv-p-grace"].balance_cents, 10_000)
        self.assertEqual(reminders_by_inv["inv-b-over"].balance_cents, 150_000)

        # Same day: no duplicate fee or reminders.
        day1_repeat = run_daily_cycle(self.store, date(2026, 4, 20))
        self.assertEqual(day1_repeat.fees_applied, [])
        self.assertEqual(day1_repeat.reminders_sent, [])

        # Two days later: priv_eligible still not charged again; priv_grace hits day 6 and is charged.
        day2 = run_daily_cycle(self.store, date(2026, 4, 22))
        self.assertEqual(day2.fees_applied, [FeeAssessment("inv-p-grace", "p1", 650, date(2026, 4, 22))])
        self.assertEqual(sum(1 for item in priv_eligible.items if item.kind == LATE_FEE), 1)
        self.assertFalse(has_late_fee(biz_overdue))
