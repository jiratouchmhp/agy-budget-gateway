import unittest
from datetime import date, datetime

from shiftpay import Employee, Rate, Shift, export_csv, planned_nights, run_payroll


class ExportTests(unittest.TestCase):
    def test_export(self):
        staff = [Employee("e1", weekly_minutes=2400, rates=[Rate(date(2026, 1, 1), 2000)])]
        shift = Shift("s1", "e1", datetime(2026, 3, 2, 20), datetime(2026, 3, 3, 0, 41))
        text = export_csv(run_payroll(staff, [shift], date(2026, 3, 1), date(2026, 3, 31)))
        self.assertEqual(
            text,
            "employee;shift;start;hours;base;night;overtime;amount\n"
            "e1;s1;2026-03-02 20:00;4.75;95.00;13.75;0.00;108.75\n"
            "e1;total;;;;;;108.75\n",
        )


class PlanningTests(unittest.TestCase):
    def test_planned_nights(self):
        plan = [
            Shift("p1", "e1", datetime(2026, 3, 2, 22), datetime(2026, 3, 3, 6)),
            Shift("p2", "e2", datetime(2026, 3, 2, 14), datetime(2026, 3, 2, 21)),
            Shift("p3", "e1", datetime(2026, 3, 4, 20), datetime(2026, 3, 5, 1)),
        ]
        self.assertEqual(planned_nights(plan), {"e1": 660, "e2": 0})
