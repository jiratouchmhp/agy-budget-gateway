import unittest

from subreport import MonthRow, monthly_totals, open_database, recurring_revenue, render_report


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.conn = open_database("sample.sql")
        self.addCleanup(self.conn.close)

    def test_sample_month(self):
        rows = recurring_revenue(self.conn, "2026-01", "2026-01")
        self.assertEqual(
            rows,
            [
                MonthRow("2026-01", "eu", 4000, 500, 3500, 4000, 1, 1, 0, 0),
                MonthRow("2026-01", "us", 5000, 0, 5000, 5000, 1, 1, 0, 0),
            ],
        )

    def test_render_report(self):
        rows = recurring_revenue(self.conn, "2026-01", "2026-01")
        self.assertEqual(
            render_report(rows),
            "2026-01\teu\t40.00\t5.00\t35.00\t40.00\t1\t1\t0\t0\n"
            "2026-01\tus\t50.00\t0.00\t50.00\t50.00\t1\t1\t0\t0",
        )

    def test_monthly_totals(self):
        rows = recurring_revenue(self.conn, "2026-01", "2026-01")
        self.assertEqual(
            monthly_totals(rows),
            [MonthRow("2026-01", "all", 9000, 500, 8500, 9000, 2, 2, 0, 0)],
        )
