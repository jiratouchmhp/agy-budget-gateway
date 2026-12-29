import unittest
from datetime import date, datetime

from shiftpay import Employee, Rate, Shift, run_payroll

MARCH = (date(2026, 3, 1), date(2026, 3, 31))


def employee(employee_id="e1", cents=1800):
    return Employee(employee_id, weekly_minutes=2400, rates=[Rate(date(2026, 1, 1), cents)])


def day_shift(day, employee_id="e1"):
    start = datetime(2026, 3, day, 8)
    return Shift(f"{employee_id}-{day}", employee_id, start, start.replace(hour=16, minute=30), breaks=[("12:00", "12:30")])


class PayrollTests(unittest.TestCase):
    def test_day_shift_without_its_break(self):
        [slip] = run_payroll([employee()], [day_shift(2)], *MARCH)
        [line] = slip.lines
        self.assertEqual((line.shift_id, line.minutes), ("e1-2", 480))
        self.assertEqual((line.night_minutes, line.overtime_minutes), (0, 0))
        self.assertEqual(slip.total_cents, 8 * 1800)

    def test_night_supplement(self):
        shift = Shift("n1", "e1", datetime(2026, 3, 2, 22, 4), datetime(2026, 3, 3, 3, 58))
        [slip] = run_payroll([employee()], [shift], *MARCH)
        [line] = slip.lines
        self.assertEqual((line.minutes, line.night_minutes), (360, 360))
        self.assertEqual((line.base_cents, line.night_cents), (10800, 2700))

    def test_overtime_on_saturday(self):
        week = [day_shift(day) for day in range(2, 7)]
        saturday = Shift("sat", "e1", datetime(2026, 3, 7, 9), datetime(2026, 3, 7, 12))
        [slip] = run_payroll([employee()], [*week, saturday], *MARCH)
        self.assertEqual([line.overtime_minutes for line in slip.lines], [0, 0, 0, 0, 0, 180])
        self.assertEqual(slip.lines[-1].total_cents, 3 * 1800 + 3 * 900)

    def test_raise_in_the_middle_of_the_month(self):
        person = employee()
        person.rates.append(Rate(date(2026, 3, 10), 2000))
        [slip] = run_payroll([person], [day_shift(9), day_shift(10)], *MARCH)
        self.assertEqual([line.base_cents for line in slip.lines], [14400, 16000])

    def test_one_slip_per_employee(self):
        slips = run_payroll([employee("e1"), employee("e2", 2000)], [day_shift(2, "e2"), day_shift(2, "e1")], *MARCH)
        self.assertEqual([(slip.employee_id, slip.total_cents) for slip in slips], [("e1", 14400), ("e2", 16000)])
