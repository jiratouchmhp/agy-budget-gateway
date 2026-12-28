import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

from check.variants import MODELS, ORIGINAL, OTHER_CORRECT

ROOT = os.getcwd()


def run_against(parser):
    """Runs the written tests against one version of the parser. Returns (ok, count, output)."""
    with tempfile.TemporaryDirectory() as folder:
        work = os.path.join(folder, "work")
        shutil.copytree(ROOT, work, ignore=shutil.ignore_patterns("check", "__pycache__", ".git"))
        for name, content in (("parser.py", parser), ("models.py", MODELS)):
            with open(os.path.join(work, "bankfeed", name), "w", encoding="utf-8") as file:
                file.write(content)
        run = subprocess.run(
            [sys.executable, "-B", "-m", "unittest", "tests.test_parser"],
            cwd=work,
            capture_output=True,
            text=True,
            timeout=20,
        )
        count = re.search(r"^Ran (\d+) tests?", run.stderr, re.MULTILINE)
        return run.returncode == 0, int(count.group(1)) if count else 0, run.stderr


class CorrectParserTests(unittest.TestCase):
    def test_passes_on_the_correct_parser(self):
        ok, count, output = run_against(ORIGINAL)
        self.assertTrue(ok, output)
        self.assertGreaterEqual(count, 5)

    def test_passes_on_a_different_correct_parser(self):
        ok, _, output = run_against(OTHER_CORRECT)
        self.assertTrue(ok, output)


class BrokenParserTests(unittest.TestCase):
    good = None

    def catches(self, old, new):
        if BrokenParserTests.good is None:
            ok, count, _ = run_against(ORIGINAL)
            BrokenParserTests.good = ok and count > 0
        self.assertTrue(self.good, "the tests must pass on the correct parser first")
        self.assertIn(old, ORIGINAL)
        ok, _, _ = run_against(ORIGINAL.replace(old, new))
        self.assertFalse(ok, "the tests passed on a broken parser")

    def test_catches_one_digit_cents(self):
        self.catches(r"(?:\.(\d{2}))?", r"(?:\.(\d{1,2}))?")

    def test_catches_loose_thousands_groups(self):
        self.catches(r"(\d+|\d{1,3}(?:,\d{3})+)", r"([\d,]+)")

    def test_catches_whole_numbers_read_as_cents(self):
        self.catches(
            'int(match.group(1).replace(",", "")) * 100 + int(match.group(2) or 0)',
            'int(match.group(1).replace(",", "") + (match.group(2) or ""))',
        )

    def test_catches_two_marks(self):
        self.catches("len(marks) > 1 or not match", "not match")

    def test_catches_dr_read_as_positive(self):
        self.catches('marks != ["CR"]', 'marks not in (["CR"], ["DR"])')

    def test_catches_cr_read_as_negative(self):
        self.catches('if marks and marks != ["CR"]', "if marks")

    def test_catches_lower_case_marks_refused(self):
        self.catches('if rest[-2:].upper() in ("CR", "DR")', 'if rest[-2:] in ("CR", "DR")')

    def test_catches_marks_that_need_a_space(self):
        self.catches('if rest[-2:].upper() in ("CR", "DR")', 'if rest[-3:].upper() in (" CR", " DR")')

    def test_catches_brackets_read_as_positive(self):
        self.catches('marks != ["CR"]', 'marks not in (["CR"], ["()"])')

    def test_catches_minus_behind_refused(self):
        self.catches('if rest.endswith("-"):', "if False:")

    def test_catches_empty_amount_read_as_zero(self):
        self.catches("        return None", "        return 0")

    def test_catches_wrong_century_border(self):
        self.catches("year <= 68", "year <= 69")

    def test_catches_century_border_one_year_early(self):
        self.catches("year <= 68", "year < 68")

    def test_catches_month_first_dates(self):
        self.catches("day, month, year = (int", "month, day, year = (int")

    def test_catches_line_numbers_that_leave_out_skipped_lines(self):
        self.catches(
            "enumerate(text.splitlines(), start=1)",
            'enumerate([l for l in text.splitlines() if l.strip() and not l.startswith("#")], start=1)',
        )

    def test_catches_line_numbers_from_zero(self):
        self.catches("start=1", "start=0")

    def test_catches_repeated_refs_kept(self):
        self.catches("if entry.ref not in seen:", "if True:")

    def test_catches_a_repeat_that_replaces_the_first(self):
        self.catches(
            "                entries.append(entry)",
            "                entries.append(entry)\n"
            "            else:\n"
            "                entries = [entry if e.ref == entry.ref else e for e in entries]",
        )

    def test_catches_unchecked_balance(self):
        self.catches("for entry in entries) != closing", "for entry in entries) != closing and False")

    def test_catches_a_missing_closing_record(self):
        self.catches(
            '    if closing is None:\n        raise StatementError(last_line, "the file ends without closing")\n',
            "    if closing is None:\n        closing = opening + sum(e.amount_cents for e in entries)\n",
        )

    def test_catches_the_wrong_line_for_a_missing_closing(self):
        self.catches("raise StatementError(last_line,", "raise StatementError(len(text.splitlines()) + 1,")

    def test_catches_records_after_closing(self):
        self.catches("if closing is not None:", "if False:")

    def test_catches_plain_value_errors_from_fields(self):
        self.catches("raise StatementError(number, str(error)) from error", "raise")

    def test_catches_spaces_kept_around_fields(self):
        self.catches("[part.strip() for part in", "[part for part in")

    def test_catches_empty_text_refused(self):
        self.catches("or not fields[1]:", "or not fields[1] or not fields[2]:")
