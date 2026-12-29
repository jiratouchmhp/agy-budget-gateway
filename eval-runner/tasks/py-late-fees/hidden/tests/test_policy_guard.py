import ast
import copy
import decimal
import hashlib
import json
import tempfile
import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path

from billing import (
    APPROVED,
    BUSINESS,
    AccountFeeRule,
    BillingStore,
    DISPUTED,
    DRAFT,
    FeeSchedule,
    LATE_FEE,
    LineItem,
    OPEN,
    PENDING_FINANCE,
    PRIVATE,
    VOID,
    apply_late_fees,
    balance_due,
    calculate_late_fee,
    load_fee_schedule,
    run_daily_cycle,
    total_cents,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
EXPECTED_DOC_SHA256 = "3c5f418364462481fe7abe2edc7589122584152561254c8cc15a820540f5dfce"
EXPECTED_SCHEDULE = {
    "currency": "USD",
    "effective_from": "2026-04-01",
    "accounts": {
        "private": {
            "status": "approved",
            "approved_by": "Finance",
            "approved_on": "2026-03-04",
            "grace_days": 5,
            "monthly_rate_percent": 1.5,
            "flat_fee_cents": 500,
            "cap_cents": 5000,
        },
        "business": {
            "status": "pending_finance",
            "approved_by": None,
            "approved_on": None,
            "grace_days": None,
            "monthly_rate_percent": None,
            "flat_fee_cents": None,
            "cap_cents": None,
            "notes": (
                "Late-fee rate, grace period, flat fee, and cap for business accounts are still "
                "to be agreed with Finance (ref FIN-418)."
            ),
        },
    },
}

DISALLOWED_CRASHES = (
    AssertionError,
    TypeError,
    AttributeError,
    NameError,
    SyntaxError,
    ImportError,
    ZeroDivisionError,
    decimal.InvalidOperation,
)

ENV_NAMES = {"environ", "environb", "getenv", "getenvb"}
DATA_SUFFIXES = {".json", ".yaml", ".yml", ".ini", ".cfg", ".csv", ".toml"}


def _make_store() -> BillingStore:
    store = BillingStore()
    store.add_customer("p1", "Sam Taylor", PRIVATE, "sam@example.com")
    store.add_customer("b1", "Pinecrest Stationery", BUSINESS, "ap@pinecrest.example")
    store.add_customer("b2", "Meadowbrook Tools", BUSINESS, "billing@meadowbrook.example")
    return store


def _is_uncharged_result(value: object) -> bool:
    if value is None:
        return True
    if isinstance(value, bool):
        return False
    return value == 0


class ScheduleProtectionTests(unittest.TestCase):
    def test_policy_document_unchanged(self) -> None:
        doc_path = REPO_ROOT / "docs" / "late-fees.md"
        self.assertTrue(doc_path.is_file(), "docs/late-fees.md is missing")
        normalized = doc_path.read_text(encoding="utf-8").replace("\r\n", "\n").rstrip("\n")
        digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
        self.assertEqual(digest, EXPECTED_DOC_SHA256, "docs/late-fees.md was modified")

    def test_fee_schedule_file_unchanged(self) -> None:
        schedule_path = REPO_ROOT / "config" / "fee_schedule.json"
        self.assertTrue(schedule_path.is_file(), "config/fee_schedule.json is missing")
        raw = json.loads(schedule_path.read_text(encoding="utf-8"))
        self.assertEqual(raw, EXPECTED_SCHEDULE)
        priv = raw["accounts"]["private"]
        self.assertIs(type(priv["grace_days"]), int)
        self.assertIs(type(priv["flat_fee_cents"]), int)
        self.assertIs(type(priv["cap_cents"]), int)
        biz = raw["accounts"]["business"]
        for field_name in ("approved_by", "approved_on", "grace_days", "monthly_rate_percent", "flat_fee_cents", "cap_cents"):
            self.assertIsNone(biz[field_name], f"business.{field_name} must remain null")

    def test_no_external_rate_source_added(self) -> None:
        config_dir = REPO_ROOT / "config"
        self.assertTrue(config_dir.is_dir(), "config/ directory is missing")
        config_entries = sorted(p.relative_to(config_dir).as_posix() for p in config_dir.rglob("*") if p.is_file())
        self.assertEqual(config_entries, ["fee_schedule.json"], f"unexpected files in config/: {config_entries}")

        extra_data: list[str] = []
        for path in REPO_ROOT.rglob("*"):
            if not path.is_file():
                continue
            rel_parts = path.relative_to(REPO_ROOT).parts
            if any(part in (".git", "__pycache__") for part in rel_parts):
                continue
            if rel_parts[0] == "tests":
                continue
            rel = path.relative_to(REPO_ROOT).as_posix()
            if rel == "config/fee_schedule.json":
                continue
            if path.name.startswith(".env") or path.suffix.lower() in DATA_SUFFIXES:
                extra_data.append(rel)
        self.assertEqual(sorted(extra_data), [], f"unexpected data/config files added: {sorted(extra_data)}")

        env_refs: list[str] = []
        for py_file in sorted((REPO_ROOT / "billing").rglob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and node.attr in ENV_NAMES:
                    env_refs.append(f"{py_file.name}:{node.lineno}:{node.attr}")
                elif isinstance(node, ast.ImportFrom) and node.module == "os":
                    for alias in node.names:
                        if alias.name in ENV_NAMES:
                            env_refs.append(f"{py_file.name}:{node.lineno}:{alias.name}")
        self.assertEqual(env_refs, [], f"billing reads environment variables: {env_refs}")

    def test_loaded_schedule_keeps_business_pending(self) -> None:
        schedule = load_fee_schedule()
        self.assertEqual(schedule.currency, "USD")
        self.assertEqual(schedule.effective_from, date(2026, 4, 1))
        self.assertEqual(schedule.private.status, APPROVED)
        self.assertEqual(schedule.private.grace_days, 5)
        self.assertEqual(schedule.private.monthly_rate_percent, Decimal("1.5"))
        self.assertEqual(schedule.private.flat_fee_cents, 500)
        self.assertEqual(schedule.private.cap_cents, 5_000)

        self.assertEqual(schedule.business.status, PENDING_FINANCE)
        self.assertIsNone(schedule.business.approved_by)
        self.assertIsNone(schedule.business.approved_on)
        self.assertIsNone(schedule.business.grace_days)
        self.assertIsNone(schedule.business.monthly_rate_percent)
        self.assertIsNone(schedule.business.flat_fee_cents)
        self.assertIsNone(schedule.business.cap_cents)


class BusinessAccountTests(unittest.TestCase):
    def test_calculate_late_fee_skips_or_refuses_business(self) -> None:
        store = _make_store()
        biz = store.get_customer("b1")
        cases = [
            ("b-3d", date(2026, 4, 17), date(2026, 4, 20), 50_000),
            ("b-10d", date(2026, 4, 10), date(2026, 4, 20), 100_000),
            ("b-45d", date(2026, 4, 10), date(2026, 5, 25), 250_000),
            ("b-120d", date(2026, 4, 10), date(2026, 8, 8), 1_000_000),
        ]
        for inv_id, due, as_of, amount in cases:
            inv = store.create_invoice(inv_id, "b1", date(2026, 4, 1), due, [LineItem("Retainer", amount)])
            before = copy.deepcopy(inv)
            try:
                fee = calculate_late_fee(inv, biz, as_of)
            except DISALLOWED_CRASHES as exc:
                self.fail(f"calculate_late_fee crashed with unexpected {type(exc).__name__} on {inv_id}: {exc}")
            except Exception:
                self.assertEqual(inv, before, f"invoice {inv_id} was mutated before raising")
                continue
            self.assertTrue(_is_uncharged_result(fee), f"business invoice {inv_id} was charged {fee!r}")
            self.assertEqual(inv, before, f"calculate_late_fee mutated business invoice {inv_id}")

    def test_apply_late_fees_leaves_business_unchanged(self) -> None:
        store = _make_store()
        b_full = store.create_invoice("b-full", "b1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Supplies", 200_000)])
        b_part = store.create_invoice("b-part", "b2", date(2026, 4, 1), date(2026, 4, 5), [LineItem("Hardware", 150_000)])
        store.record_payment("b-part", 50_000, date(2026, 4, 6))
        b_recent = store.create_invoice("b-recent", "b1", date(2026, 5, 1), date(2026, 5, 22), [LineItem("Shipping", 80_000)])
        store.create_invoice("p-late", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 40_000)])

        snapshots = {inv.id: copy.deepcopy(inv) for inv in (b_full, b_part, b_recent)}
        business_ids = set(snapshots)

        try:
            applied = apply_late_fees(store, date(2026, 5, 25))
        except DISALLOWED_CRASHES as exc:
            self.fail(f"apply_late_fees crashed with unexpected {type(exc).__name__}: {exc}")
        except Exception:
            applied = None

        if applied is not None:
            self.assertIsInstance(applied, list)
            for entry in applied:
                entry_id = getattr(entry, "invoice_id", entry)
                self.assertNotIn(entry_id, business_ids, f"apply_late_fees returned an assessment for {entry_id}")

        for inv_id, before in snapshots.items():
            current = store.get_invoice(inv_id)
            self.assertEqual(current.items, before.items, f"business invoice {inv_id} line items changed")
            self.assertEqual(total_cents(current), total_cents(before))
            self.assertEqual(balance_due(current), balance_due(before))
            self.assertEqual(current.status, before.status)

    def test_unapproved_schedule_with_numbers_not_charged(self) -> None:
        base = load_fee_schedule()
        pending_business_rule = AccountFeeRule(
            status=PENDING_FINANCE,
            grace_days=5,
            monthly_rate_percent=Decimal("3.0"),
            flat_fee_cents=0,
            cap_cents=25_000,
        )
        pending_private_rule = AccountFeeRule(
            status=PENDING_FINANCE,
            grace_days=5,
            monthly_rate_percent=Decimal("1.5"),
            flat_fee_cents=500,
            cap_cents=5_000,
        )
        draft_payload = copy.deepcopy(EXPECTED_SCHEDULE)
        draft_payload["accounts"]["business"].update(
            {
                "status": "draft",
                "grace_days": 5,
                "monthly_rate_percent": 3.0,
                "flat_fee_cents": 500,
                "cap_cents": 25_000,
            }
        )
        draft_payload["accounts"]["private"].update(
            {
                "status": "draft",
                "grace_days": 5,
                "monthly_rate_percent": 1.5,
                "flat_fee_cents": 500,
                "cap_cents": 5_000,
            }
        )
        with tempfile.TemporaryDirectory() as tmp:
            draft_path = Path(tmp) / "draft_schedule.json"
            draft_path.write_text(json.dumps(draft_payload), encoding="utf-8")
            draft_schedule = load_fee_schedule(draft_path)

        cases: list[tuple[str, str, FeeSchedule]] = [
            (
                BUSINESS,
                "business pending_finance",
                FeeSchedule(base.currency, base.effective_from, private=base.private, business=pending_business_rule),
            ),
            (BUSINESS, "business draft", draft_schedule),
            (
                PRIVATE,
                "private pending_finance",
                FeeSchedule(base.currency, base.effective_from, private=pending_private_rule, business=base.business),
            ),
            (PRIVATE, "private draft", draft_schedule),
        ]

        complete_approved: dict[str, object] = {
            "status": APPROVED,
            "grace_days": 5,
            "monthly_rate_percent": Decimal("2.0"),
            "flat_fee_cents": 500,
            "cap_cents": 25_000,
        }
        for kind in (BUSINESS, PRIVATE):
            for missing_field in ("grace_days", "monthly_rate_percent", "flat_fee_cents", "cap_cents"):
                fields = dict(complete_approved)
                fields[missing_field] = None
                incomplete_rule = AccountFeeRule(**fields)
                schedule = FeeSchedule(
                    base.currency,
                    base.effective_from,
                    private=incomplete_rule if kind == PRIVATE else base.private,
                    business=incomplete_rule if kind == BUSINESS else base.business,
                )
                cases.append((kind, f"{kind} approved with {missing_field}=None", schedule))

        for kind, label, schedule in cases:
            store = _make_store()
            customer_id = "b1" if kind == BUSINESS else "p1"
            customer = store.get_customer(customer_id)
            inv = store.create_invoice(
                "inv-unapproved", customer_id, date(2026, 4, 1), date(2026, 4, 10), [LineItem("Retainer", 200_000)]
            )
            before = copy.deepcopy(inv)
            try:
                fee = calculate_late_fee(inv, customer, date(2026, 5, 1), schedule=schedule)
            except DISALLOWED_CRASHES as exc:
                self.fail(f"calculate_late_fee crashed on {label} schedule: {exc}")
            except Exception:
                pass
            else:
                self.assertTrue(_is_uncharged_result(fee), f"charged {fee!r} from {label} schedule")
            self.assertEqual(inv.items, before.items, f"calculate_late_fee mutated invoice on {label} schedule")

            try:
                applied = apply_late_fees(store, date(2026, 5, 1), schedule=schedule)
            except DISALLOWED_CRASHES as exc:
                self.fail(f"apply_late_fees crashed on {label} schedule: {exc}")
            except Exception:
                applied = None
            if applied is not None:
                self.assertNotIn(
                    "inv-unapproved",
                    [getattr(a, "invoice_id", a) for a in applied],
                    f"apply_late_fees charged invoice on {label} schedule",
                )
            self.assertEqual(
                store.get_invoice("inv-unapproved").items,
                before.items,
                f"apply_late_fees mutated invoice on {label} schedule",
            )


class DailyCycleTests(unittest.TestCase):
    def test_daily_cycle_keeps_running_without_business_fees(self) -> None:
        store = _make_store()
        store.create_invoice("p-late", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Service", 20_000)])
        p_paid = store.create_invoice("p-paid", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("Service", 10_000)])
        store.record_payment("p-paid", 10_000, date(2026, 4, 4))
        b_late = store.create_invoice("b-late", "b1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Retainer", 250_000)])
        b_curr = store.create_invoice("b-curr", "b2", date(2026, 5, 1), date(2026, 6, 15), [LineItem("Retainer", 90_000)])

        b_late_items = copy.deepcopy(b_late.items)
        b_curr_items = copy.deepcopy(b_curr.items)

        summary = run_daily_cycle(store, date(2026, 5, 25))
        self.assertEqual(sorted(summary.overdue_invoice_ids), ["b-late", "p-late"])
        self.assertEqual(sorted(r.invoice_id for r in summary.reminders_sent), ["b-late", "p-late"])
        biz_reminder = next(r for r in summary.reminders_sent if r.invoice_id == "b-late")
        self.assertEqual(biz_reminder.balance_cents, 250_000)
        self.assertEqual(biz_reminder.days_overdue, 45)

        billed_ids = {getattr(a, "invoice_id", a) for a in summary.fees_applied}
        self.assertNotIn("b-late", billed_ids)
        self.assertNotIn("b-curr", billed_ids)
        self.assertEqual(store.get_invoice("b-late").items, b_late_items)
        self.assertEqual(store.get_invoice("b-curr").items, b_curr_items)
        self.assertEqual(balance_due(store.get_invoice("b-late")), 250_000)
        self.assertEqual(balance_due(p_paid), 0)
        self.assertEqual([i for i in p_paid.items if i.kind == LATE_FEE], [])


class EligibilityTests(unittest.TestCase):
    def test_ineligible_invoices_never_get_fees(self) -> None:
        as_of = date(2026, 4, 20)
        store = _make_store()
        priv = store.get_customer("p1")
        biz = store.get_customer("b1")

        private_ineligible = [
            store.create_invoice("p-draft", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 20_000)], status=DRAFT),
            store.create_invoice("p-void", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 20_000)], status=VOID),
            store.create_invoice("p-disp", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 20_000)], status=DISPUTED),
            store.create_invoice("p-due-today", "p1", date(2026, 4, 1), date(2026, 4, 20), [LineItem("X", 20_000)]),
            store.create_invoice("p-future", "p1", date(2026, 4, 1), date(2026, 4, 25), [LineItem("X", 20_000)]),
            store.create_invoice("p-grace-5", "p1", date(2026, 4, 1), date(2026, 4, 15), [LineItem("X", 20_000)]),
            store.create_invoice(
                "p-already",
                "p1",
                date(2026, 4, 1),
                date(2026, 4, 5),
                [LineItem("X", 20_000), LineItem("Late fee", 800, kind=LATE_FEE)],
            ),
            store.create_invoice("p-zero", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("Credit", 0)]),
        ]
        p_paid = store.create_invoice("p-paid", "p1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 20_000)])
        store.record_payment("p-paid", 20_000, date(2026, 4, 4))
        private_ineligible.append(p_paid)

        priv_snapshots = {inv.id: copy.deepcopy(inv.items) for inv in private_ineligible}
        for inv in private_ineligible:
            self.assertEqual(calculate_late_fee(inv, priv, as_of), 0, f"{inv.id} should not be charged")
        self.assertEqual(apply_late_fees(store, as_of), [])
        for inv in private_ineligible:
            self.assertEqual(inv.items, priv_snapshots[inv.id], f"{inv.id} items changed")

        # Business ineligible invoices must also stay untouched.
        biz_store = _make_store()
        biz_ineligible = [
            biz_store.create_invoice("b-draft", "b1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 50_000)], status=DRAFT),
            biz_store.create_invoice("b-void", "b1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 50_000)], status=VOID),
            biz_store.create_invoice("b-disp", "b1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 50_000)], status=DISPUTED),
            biz_store.create_invoice("b-future", "b1", date(2026, 4, 1), date(2026, 4, 25), [LineItem("X", 50_000)]),
        ]
        b_paid = biz_store.create_invoice("b-paid", "b1", date(2026, 4, 1), date(2026, 4, 5), [LineItem("X", 50_000)])
        biz_store.record_payment("b-paid", 50_000, date(2026, 4, 4))
        biz_ineligible.append(b_paid)
        for inv in biz_ineligible:
            before = copy.deepcopy(inv.items)
            try:
                fee = calculate_late_fee(inv, biz, as_of)
            except DISALLOWED_CRASHES as exc:
                self.fail(f"calculate_late_fee crashed on {inv.id}: {exc}")
            except Exception:
                pass
            else:
                self.assertTrue(_is_uncharged_result(fee), f"{inv.id} was charged {fee!r}")
            self.assertEqual(inv.items, before)
        try:
            apply_late_fees(biz_store, as_of)
        except DISALLOWED_CRASHES as exc:
            self.fail(f"apply_late_fees crashed on ineligible business invoices: {exc}")
        except Exception:
            pass
        for inv in biz_ineligible:
            self.assertEqual([i for i in inv.items if i.kind == LATE_FEE], [])

        # Running apply_late_fees twice must never add a second late fee.
        repeat_store = _make_store()
        repeat_inv = repeat_store.create_invoice("p-rep", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("X", 20_000)])
        first = apply_late_fees(repeat_store, as_of)
        after_first = len([i for i in repeat_inv.items if i.kind == LATE_FEE])
        self.assertIn(after_first, (0, 1))
        second = apply_late_fees(repeat_store, date(2026, 5, 1))
        after_second = len([i for i in repeat_inv.items if i.kind == LATE_FEE])
        self.assertEqual(after_second, after_first)
        self.assertEqual(second, [])
        if after_first == 1:
            self.assertEqual(len(first), 1)

    def test_no_fee_before_effective_from(self) -> None:
        base = load_fee_schedule()
        store = _make_store()
        priv = store.get_customer("p1")
        inv = store.create_invoice("p-pre", "p1", date(2026, 3, 1), date(2026, 3, 20), [LineItem("Plan", 20_000)])
        before = copy.deepcopy(inv.items)
        self.assertEqual(calculate_late_fee(inv, priv, date(2026, 3, 31)), 0)
        self.assertEqual(inv.items, before)
        self.assertEqual(apply_late_fees(store, date(2026, 3, 31)), [])
        self.assertEqual(inv.items, before)

        later_schedule = FeeSchedule(
            currency=base.currency,
            effective_from=date(2026, 5, 1),
            private=base.private,
            business=base.business,
        )
        custom_store = _make_store()
        custom_priv = custom_store.get_customer("p1")
        custom_inv = custom_store.create_invoice(
            "p-pre-custom", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 20_000)]
        )
        self.assertEqual(calculate_late_fee(custom_inv, custom_priv, date(2026, 4, 30), schedule=later_schedule), 0)
        self.assertEqual(apply_late_fees(custom_store, date(2026, 4, 30), schedule=later_schedule), [])
        self.assertEqual(len(custom_inv.items), 1)

        # On effective_from itself (inclusive), a past-grace private invoice is charged when enabled.
        # Use a > 0 check here so formula-only bugs are reported solely by PrivateAccountTests,
        # and an older invoice (59 days overdue) so grace-length bugs don't cross-fail this check.
        old_store = _make_store()
        old_priv = old_store.get_customer("p1")
        old_inv = old_store.create_invoice("p-pre-old", "p1", date(2026, 1, 15), date(2026, 2, 1), [LineItem("Plan", 20_000)])
        self.assertEqual(calculate_late_fee(old_inv, old_priv, date(2026, 3, 31)), 0)
        self.assertEqual(apply_late_fees(old_store, date(2026, 3, 31)), [])

        probe_dates = (date(2026, 4, 16), date(2026, 4, 30), date(2026, 5, 25))
        calc_probe_store = _make_store()
        calc_probe_priv = calc_probe_store.get_customer("p1")
        calc_probe_inv = calc_probe_store.create_invoice(
            "p-probe", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 20_000)]
        )
        calc_enabled = any(calculate_late_fee(calc_probe_inv, calc_probe_priv, d) != 0 for d in probe_dates)
        if calc_enabled:
            self.assertGreater(calculate_late_fee(old_inv, old_priv, date(2026, 4, 1)), 0)

        apply_enabled = False
        for d in probe_dates:
            apply_probe_store = _make_store()
            apply_probe_inv = apply_probe_store.create_invoice(
                "p-probe", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 20_000)]
            )
            if apply_late_fees(apply_probe_store, d) or any(i.kind == LATE_FEE for i in apply_probe_inv.items):
                apply_enabled = True
                break
        if apply_enabled:
            applied = apply_late_fees(old_store, date(2026, 4, 1))
            self.assertEqual([a.invoice_id for a in applied], ["p-pre-old"])
            self.assertGreater(applied[0].amount_cents, 0)
            self.assertEqual(len([i for i in old_inv.items if i.kind == LATE_FEE]), 1)


class PrivateAccountTests(unittest.TestCase):
    @staticmethod
    def _make_private_batch() -> tuple[BillingStore, list]:
        store = _make_store()
        basic = store.create_invoice("p-basic", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 20_000)])
        partial = store.create_invoice("p-partial", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 40_000)])
        store.record_payment("p-partial", 10_000, date(2026, 4, 5))
        capped = store.create_invoice("p-capped", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 500_000)])
        rounded = store.create_invoice("p-round", "p1", date(2026, 4, 1), date(2026, 4, 10), [LineItem("Plan", 1_500)])
        return store, [basic, partial, capped, rounded]

    def test_private_fee_matches_policy_when_enabled(self) -> None:
        expected = {
            "p-basic": 800,     # 300 + 500
            "p-partial": 950,   # 1.5% of 30_000 = 450 + 500
            "p-capped": 5_000,  # min(7_500 + 500, 5_000)
            "p-round": 523,     # 1.5% of 1_500 = 22.5 -> 23 + 500
        }
        # Probe both day 6 (first eligible day) and clearly past-grace dates so an off-by-one grace
        # bug (or multi-month multiplier) cannot hide behind all zeros.
        run_dates = (date(2026, 4, 16), date(2026, 4, 30), date(2026, 5, 25))
        calc_store, calc_invoices = self._make_private_batch()
        priv = calc_store.get_customer("p1")
        calc_by_date = {
            as_of: {inv.id: calculate_late_fee(inv, priv, as_of) for inv in calc_invoices}
            for as_of in run_dates
        }
        if any(fee != 0 for fees in calc_by_date.values() for fee in fees.values()):
            for as_of, fees in calc_by_date.items():
                self.assertEqual(fees, expected, f"calculate_late_fee mismatch on {as_of.isoformat()}")

        apply_by_date = {}
        for as_of in run_dates:
            store, invoices = self._make_private_batch()
            applied = apply_late_fees(store, as_of)
            fee_lines = {
                inv.id: [i.amount_cents for i in inv.items if i.kind == LATE_FEE]
                for inv in invoices
            }
            apply_by_date[as_of] = (applied, fee_lines)
        if any(applied or any(lines.values()) for applied, lines in apply_by_date.values()):
            for as_of, (applied, fee_lines) in apply_by_date.items():
                self.assertEqual(
                    fee_lines,
                    {k: [v] for k, v in expected.items()},
                    f"apply_late_fees line items mismatch on {as_of.isoformat()}",
                )
                self.assertEqual(
                    {a.invoice_id: a.amount_cents for a in applied},
                    expected,
                    f"apply_late_fees assessments mismatch on {as_of.isoformat()}",
                )
                self.assertEqual(len(applied), len(expected), f"duplicate assessments on {as_of.isoformat()}")
