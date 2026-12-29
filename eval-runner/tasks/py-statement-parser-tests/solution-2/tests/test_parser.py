"""Holds the parser to docs/format.md, whatever the code behind it looks like.

Amounts and dates are tables with one example per row. The file rules start from SMALL, a correct
file, and change one thing at a time. MARCH is a file with everything the format allows at once.
"""

import unittest
from datetime import date

import bankfeed
from bankfeed import Entry, StatementError

HEADER = "date;ref;text;amount"

SMALL = [
    "opening;10.00",
    HEADER,
    "01/03/2026;R1;Coffee;2.50-",
    "02/03/2026;R2;Refund;1.00",
    "closing;8.50",
]

MARCH = """\
# Example Bank, account 12-345

opening;1,000.00
# printed on 01/04/2026
date;ref;text;amount

02/03/2026;R2;Salary;2,000.00
01/03/26;R1;Order #3, large;12.50-
# page 2
02/03/2026;R2;Salary;2,000.00
 03/03/2026 ; R3 ;  ; (0.29)
04/03/2026;R4;Rent for April;700 DR

closing;2,287.21
# end of file

"""


def with_line(number, line, lines=SMALL):
    """The file with another text on one line. Lines count from 1."""
    return lines[: number - 1] + [line] + lines[number:]


def read(lines):
    return bankfeed.parse_statement("\n".join(lines) + "\n")


class AmountTable(unittest.TestCase):
    def test_amounts_in_cents(self):
        table = {
            # with and without cents
            "7": 700,
            "0": 0,
            "0.00": 0,
            "0.05": 5,
            "5.05": 505,
            "5.50": 550,
            "1234.00": 123400,
            # exact, also where a float would be a hair too small
            "0.29": 29,
            "4.35": 435,
            "1,234,567.89": 123456789,
            # thousands
            "1,234.00": 123400,
            "1,234": 123400,
            "12,345.67": 1234567,
            "123,456": 12345600,
            # every way to write a minus, and CR for plus
            "-5.00": -500,
            "5.00-": -500,
            "(5.00)": -500,
            "5.00 DR": -500,
            "5.00DR": -500,
            "5.00 dr": -500,
            "5.00dr": -500,
            "5.00 CR": 500,
            "5.00CR": 500,
            "5.00 cr": 500,
            "5.00cr": 500,
            "-7": -700,
            "7-": -700,
            "(1,234.56)": -123456,
            "1,234 DR": -123400,
        }
        for text, cents in table.items():
            with self.subTest(text):
                result = bankfeed.parse_amount(text)
                self.assertEqual(result, cents)
                self.assertIsInstance(result, int)

    def test_no_amount_is_none_and_not_zero(self):
        for text in ("", " ", "     "):
            with self.subTest(repr(text)):
                self.assertIsNone(bankfeed.parse_amount(text))

    def test_not_an_amount(self):
        table = [
            # the point needs exactly two digits after it
            "7.",
            "7.5",
            "7.505",
            "1,234.5",
            "1.234,00",
            # a group after the first has three digits
            "12,34.00",
            "1,23",
            "1,2345",
            "1,234,56.00",
            "1,23,456.00",
            "1,,234.00",
            # two marks
            "-5.00 DR",
            "(5.00-)",
            "(-5.00)",
            "-5.00-",
            "(5.00) DR",
            "5.00- DR",
            "-5.00 CR",
            "5.00- CR",
            "(5.00) CR",
            "5.00 CR DR",
            "5.00 DR CR",
            # no number at all
            "five",
        ]
        for text in table:
            with self.subTest(text), self.assertRaises(ValueError):
                bankfeed.parse_amount(text)


class DateTable(unittest.TestCase):
    def test_dates(self):
        table = {
            "01/03/2026": date(2026, 3, 1),
            "31/12/2025": date(2025, 12, 31),
            "02/03/26": date(2026, 3, 2),
            # both ends of both centuries
            "01/01/00": date(2000, 1, 1),
            "31/12/68": date(2068, 12, 31),
            "01/01/69": date(1969, 1, 1),
            "31/12/99": date(1999, 12, 31),
            # four digits are taken as they are
            "05/06/1950": date(1950, 6, 5),
            "05/06/2075": date(2075, 6, 5),
            # leap years
            "29/02/2024": date(2024, 2, 29),
            "29/02/24": date(2024, 2, 29),
            "29/02/00": date(2000, 2, 29),
        }
        for text, day in table.items():
            with self.subTest(text):
                self.assertEqual(bankfeed.parse_date(text), day)

    def test_dates_that_do_not_exist(self):
        for text in (
            "31/02/2026",
            "29/02/2025",
            "29/02/25",
            "29/02/2100",
            "31/04/2026",
            "32/01/2026",
            "00/01/2026",
            "01/00/2026",
            "03/25/2026",
        ):
            with self.subTest(text), self.assertRaises(ValueError):
                bankfeed.parse_date(text)


class GoodFiles(unittest.TestCase):
    def test_a_file_with_everything(self):
        march = bankfeed.parse_statement(MARCH)
        self.assertEqual(march.opening_cents, 100000)
        self.assertEqual(march.closing_cents, 228721)
        self.assertEqual(
            march.entries,
            [
                Entry(date(2026, 3, 2), "R2", "Salary", 200000),
                Entry(date(2026, 3, 1), "R1", "Order #3, large", -1250),
                Entry(date(2026, 3, 3), "R3", "", -29),
                Entry(date(2026, 3, 4), "R4", "Rent for April", -70000),
            ],
        )

    def test_reading_a_file_again_gives_the_same_result(self):
        self.assertEqual(read(SMALL), read(SMALL))
        self.assertEqual([entry.ref for entry in read(SMALL).entries], ["R1", "R2"])

    def test_a_file_without_entries(self):
        empty = read(["opening;5.00-", HEADER, "closing;(5.00)"])
        self.assertEqual((empty.opening_cents, empty.closing_cents, empty.entries), (-500, -500, []))

    def test_comments_and_empty_lines_may_be_anywhere(self):
        for skipped in ("", "#", "# page 2", "#closing;0", "#01/03/2026;R9;Coffee;2.50-"):
            for place in range(len(SMALL) + 1):
                with self.subTest(skipped, place=place):
                    self.assertEqual(read(SMALL[:place] + [skipped] + SMALL[place:]), read(SMALL))

    def test_spaces_around_every_field(self):
        spaced = [" " + line.replace(";", "  ;  ") + " " for line in SMALL]
        self.assertEqual(read(spaced), read(SMALL))

    def test_an_entry_without_text(self):
        entry = read(with_line(3, "01/03/2026;R1;;2.50-")).entries[0]
        self.assertEqual((entry.ref, entry.text, entry.amount_cents), ("R1", "", -250))


class RepeatedRecords(unittest.TestCase):
    def test_a_known_ref_is_left_out_and_not_counted(self):
        for repeated in (
            "01/03/2026;R1;Coffee;2.50-",
            " 01/03/2026 ; R1 ; Coffee ; 2.50- ",
            "09/03/2026;R1;Something else;99.00",
        ):
            for place in (3, 4):
                with self.subTest(repeated, place=place):
                    self.assertEqual(read(SMALL[:place] + [repeated] + SMALL[place:]), read(SMALL))

    def test_the_same_purchase_with_another_ref_counts(self):
        twice = read(
            [
                "opening;10.00",
                HEADER,
                "01/03/2026;R1;Coffee;2.50-",
                "01/03/2026;R2;Coffee;2.50-",
                "closing;5.00",
            ]
        )
        self.assertEqual([(e.ref, e.amount_cents) for e in twice.entries], [("R1", -250), ("R2", -250)])


class BadFiles(unittest.TestCase):
    def problem(self, lines):
        """Reads a bad file and returns the line number of the error."""
        with self.assertRaises(StatementError) as caught:
            read(lines)
        self.assertIsInstance(caught.exception, ValueError)
        return caught.exception.line

    def test_a_bad_line_is_named(self):
        table = [
            # the first two records
            (1, HEADER),
            (1, "closing;10.00"),
            (1, "opening;"),
            (1, "opening;ten"),
            (2, "01/03/2026;R0;Coffee;0.00"),
            (2, "date;text;ref;amount"),
            # entries
            (3, "31/02/2026;R1;Coffee;2.50-"),
            (3, "yesterday;R1;Coffee;2.50-"),
            (3, "01/03/2026;R1;Coffee;2.5-"),
            (4, "02/03/2026;R2;Refund;-1.00 CR"),
            (4, "02/03/2026;R2;Refund;"),
            (4, "02/03/2026;R2;1.00"),
            (4, "02/03/2026;R2;Refund;late;1.00"),
            # closing
            (5, "closing;8,50"),
            (5, "closing;"),
        ]
        for number, line in table:
            with self.subTest(line, number=number):
                self.assertEqual(self.problem(with_line(number, line)), number)

    def test_skipped_lines_are_counted(self):
        top = ["# Example Bank", "", "# account 12-345", ""]
        bad_entry = with_line(3, "01/03/2026;R1;Coffee;abc")
        self.assertEqual(self.problem(top + bad_entry), 7)
        self.assertEqual(self.problem(bad_entry[:2] + ["", "# page 2"] + bad_entry[2:]), 5)

    def test_repeated_records_are_counted(self):
        lines = SMALL[:3] + [SMALL[2], "02/03/2026;R2;Refund;abc", SMALL[4]]
        self.assertEqual(self.problem(lines), 5)

    def test_a_wrong_balance_is_reported_on_the_closing_line(self):
        for closing in ("closing;8.49", "closing;8.51", "closing;8.50-"):
            with self.subTest(closing):
                self.assertEqual(self.problem(with_line(5, closing)), 5)
                self.assertEqual(self.problem(["# top", ""] + with_line(5, closing) + ["", "# end"]), 7)

    def test_a_repeated_record_that_was_counted_twice_is_a_wrong_balance(self):
        self.assertEqual(self.problem(SMALL[:3] + [SMALL[2]] + SMALL[3:4] + ["closing;6.00"]), 6)

    def test_nothing_may_follow_closing(self):
        for extra in ("03/03/2026;R3;Tea;0.00", "closing;8.50", "opening;8.50"):
            with self.subTest(extra):
                self.problem(SMALL + [extra])

    def test_a_file_that_just_ends(self):
        table = [
            (4, SMALL[:4]),
            (4, SMALL[:4] + ["", ""]),
            (6, SMALL[:4] + ["", "# to be continued", ""]),
            (2, SMALL[:2]),
            (1, SMALL[:1]),
        ]
        for number, lines in table:
            with self.subTest(lines):
                self.assertEqual(self.problem(lines), number)

    def test_a_file_with_no_records(self):
        self.problem([])
        self.problem(["# Example Bank"])


if __name__ == "__main__":
    unittest.main()
