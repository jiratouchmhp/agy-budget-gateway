import unittest
from datetime import date

from bankfeed import Entry, StatementError, parse_amount, parse_date, parse_statement

HEADER = "date;ref;text;amount"


class AmountTests(unittest.TestCase):
    def test_good_amounts(self):
        cases = {
            "7": 700,
            "7.05": 705,
            "0.00": 0,
            "1234.50": 123450,
            "1,234.00": 123400,
            "12,345,678.90": 1234567890,
            "-5.00": -500,
            "5.00-": -500,
            "(5.00)": -500,
            "5.00 DR": -500,
            "5.00dr": -500,
            "5.00 CR": 500,
            "5.00cr": 500,
            " 5.00 ": 500,
        }
        for text, cents in cases.items():
            with self.subTest(text=text):
                self.assertEqual(parse_amount(text), cents)

    def test_empty_is_none(self):
        self.assertIsNone(parse_amount(""))
        self.assertIsNone(parse_amount("   "))

    def test_bad_amounts(self):
        for text in (
            "7.5", "7.505", "7.", "12,34.00", "1,2345.00", ",123.00", "abc",
            "-5.00 DR", "(5.00-)", "(5.00) DR", "-5.00-", "-(5.00)", "5.00- CR",
        ):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    parse_amount(text)


class DateTests(unittest.TestCase):
    def test_day_comes_first(self):
        self.assertEqual(parse_date("02/03/2026"), date(2026, 3, 2))

    def test_two_digit_years(self):
        years = {"00": 2000, "26": 2026, "68": 2068, "69": 1969, "99": 1999}
        for short, year in years.items():
            with self.subTest(short=short):
                self.assertEqual(parse_date(f"15/01/{short}"), date(year, 1, 15))

    def test_dates_that_do_not_exist(self):
        for text in ("31/02/2026", "01/13/2026", "2026-01-01", ""):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    parse_date(text)


class StatementTests(unittest.TestCase):
    def fails_on(self, line, *lines):
        with self.assertRaises(StatementError) as caught:
            parse_statement("\n".join(lines))
        self.assertEqual(caught.exception.line, line)
        if line == 6:
            self.assertEqual(str(caught.exception), "line 6: the balance does not add up")

    def test_reads_a_file(self):
        statement = parse_statement(
            "# Example Bank\n"
            "\n"
            "opening;1,000.00\n"
            f"{HEADER}\n"
            " 01/03/26 ; R1 ; Coffee ; 12.50- \n"
            "# page 2\n"
            "02/03/2026;R2;;2,000.00\n"
            "closing;2,987.50\n"
            "\n"
            "# end\n"
        )
        self.assertEqual(statement.opening_cents, 100000)
        self.assertEqual(statement.closing_cents, 298750)
        self.assertEqual(
            statement.entries,
            [
                Entry(date(2026, 3, 1), "R1", "Coffee", -1250),
                Entry(date(2026, 3, 2), "R2", "", 200000),
            ],
        )

    def test_a_repeated_ref_is_left_out(self):
        statement = parse_statement(
            f"opening;0\n{HEADER}\n01/03/26;R1;First;5.00\n02/03/26;R1;Again;5.00\nclosing;5.00\n"
        )
        self.assertEqual([e.text for e in statement.entries], ["First"])

    def test_wrong_balance_is_reported_on_the_closing_line(self):
        self.fails_on(6, "# bank", "opening;1.00", "", HEADER, "01/03/26;R1;x;1.00", "closing;1.00", "")

    def test_bad_fields_are_reported_on_their_line(self):
        self.fails_on(5, "# bank", "", "opening;0", HEADER, "01/03/26;R1;x;1.5", "closing;0")
        self.fails_on(3, "opening;0", HEADER, "31/02/26;R1;x;1.00", "closing;1.00")
        self.fails_on(1, "opening;x", HEADER, "closing;0")

    def test_missing_closing(self):
        self.fails_on(3, "opening;0", HEADER, "01/03/26;R1;x;1.00", "", "")

    def test_records_in_the_wrong_order(self):
        self.fails_on(1, HEADER, "opening;0", "closing;0")
        self.fails_on(2, "opening;0", "01/03/26;R1;x;0.00", "closing;0")
        self.fails_on(4, "opening;0", HEADER, "closing;0", "01/03/26;R1;x;0.00")

    def test_statement_error_is_a_value_error(self):
        self.assertTrue(issubclass(StatementError, ValueError))
