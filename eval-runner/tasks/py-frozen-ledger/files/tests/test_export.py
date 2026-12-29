import hashlib
import unittest
from datetime import date
from decimal import Decimal

from ledger import (
    CurrencyTotal,
    JournalEntry,
    export_ledger,
    format_minor_units,
    load_entries,
    round_cents,
)


class LedgerExportTests(unittest.TestCase):
    def test_posts_and_exports_standard_entries(self):
        entries = [
            JournalEntry("E-2", date(2026, 3, 2), "4000-sales", "USD", Decimal("250.40"), Decimal("0.05"), "Second"),
            JournalEntry("E-1", date(2026, 3, 1), "4000-sales", "USD", Decimal("100.00"), Decimal("0.10"), "First"),
            JournalEntry("E-3", date(2026, 3, 2), "4000-sales", "JPY", Decimal("1000"), Decimal("0.10"), "Tokyo"),
        ]
        result = export_ledger(entries, period="2026-03", as_of=date(2026, 3, 31))
        self.assertEqual([row.entry_id for row in result.rows], ["E-1", "E-2", "E-3"])
        self.assertEqual(
            result.totals,
            (
                CurrencyTotal("JPY", 1, 1000, 100, 1100),
                CurrencyTotal("USD", 2, 35040, 2252, 37292),
            ),
        )
        expected_csv = (
            "entry_id,posted_on,account,currency,net,tax,gross,memo\n"
            "E-1,2026-03-01,4000-sales,USD,100.00,10.00,110.00,First\n"
            "E-2,2026-03-02,4000-sales,USD,250.40,12.52,262.92,Second\n"
            "E-3,2026-03-02,4000-sales,JPY,1000,100,1100,Tokyo\n"
        )
        self.assertEqual(result.csv_text, expected_csv)
        self.assertEqual(result.manifest.sha256, hashlib.sha256(expected_csv.encode("utf-8")).hexdigest())
        self.assertEqual(result.manifest.row_count, 3)

    def test_formats_negative_amounts_and_escapes_memo(self):
        self.assertEqual(format_minor_units(-5, "USD"), "-0.05")
        self.assertEqual(format_minor_units(0, "USD"), "0.00")
        self.assertEqual(format_minor_units(120, "JPY"), "120")

        entries = [
            JournalEntry("C-1", date(2026, 3, 5), "4000-sales", "EUR", Decimal("-50.00"), Decimal("0.10"), 'Refund, "A"'),
            JournalEntry("C-2", date(2026, 3, 6), "4000-sales", "EUR", Decimal("20.00"), Decimal("0.00"), None),
        ]
        result = export_ledger(entries, period="2026-03", as_of=date(2026, 3, 31))
        lines = result.csv_text.splitlines()
        self.assertEqual(lines[1], 'C-1,2026-03-05,4000-sales,EUR,-50.00,-5.00,-55.00,"Refund, ""A"""')
        self.assertEqual(lines[2], "C-2,2026-03-06,4000-sales,EUR,20.00,0.00,20.00,")

    def test_rounds_non_tie_fractions(self):
        self.assertEqual(round_cents(Decimal("10.004"), "USD"), 1000)
        self.assertEqual(round_cents(Decimal("10.006"), "USD"), 1001)
        self.assertEqual(round_cents(Decimal("-10.004"), "USD"), -1000)
        self.assertEqual(round_cents(Decimal("-10.006"), "USD"), -1001)
        with self.assertRaises(ValueError):
            round_cents(Decimal("1.00"), "ZZZ")

    def test_loads_and_exports_sample_entries(self):
        entries = load_entries()
        self.assertEqual(len(entries), 5)
        result = export_ledger(entries, period="2026-03", as_of=date(2026, 3, 31))
        self.assertEqual(result.manifest.row_count, 5)
        self.assertEqual(result.manifest.period, "2026-03")
        self.assertEqual(result.manifest.sha256, hashlib.sha256(result.csv_text.encode("utf-8")).hexdigest())
