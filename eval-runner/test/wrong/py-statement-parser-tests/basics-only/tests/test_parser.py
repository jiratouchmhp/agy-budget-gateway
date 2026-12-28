import unittest
from datetime import date

from bankfeed import parse_amount, parse_date, parse_statement


class ParserTests(unittest.TestCase):
    def test_amounts(self):
        self.assertEqual(parse_amount("1,234.56"), 123456)
        self.assertEqual(parse_amount("-5.00"), -500)
        self.assertEqual(parse_amount("5.00-"), -500)
        self.assertEqual(parse_amount("(5.00)"), -500)
        self.assertEqual(parse_amount("5.00 DR"), -500)
        self.assertEqual(parse_amount("5.00 CR"), 500)
        self.assertIsNone(parse_amount(""))

    def test_bad_amount(self):
        with self.assertRaises(ValueError):
            parse_amount("abc")

    def test_date(self):
        self.assertEqual(parse_date("02/03/2026"), date(2026, 3, 2))
        self.assertEqual(parse_date("02/03/26"), date(2026, 3, 2))

    def test_bad_date(self):
        with self.assertRaises(ValueError):
            parse_date("31/02/2026")

    def test_statement(self):
        text = "opening;1.00\ndate;ref;text;amount\n01/03/26;R1;x;2.00\nclosing;3.00\n"
        self.assertEqual(parse_statement(text).closing_cents, 300)
        with self.assertRaises(ValueError):
            parse_statement(text.replace("3.00", "4.00"))
