import unittest

from bankfeed.importer import import_statement
from bankfeed.ledger import Ledger

TEXT = "opening;0\ndate;ref;text;amount\n01/03/2026;R1;Coffee;2.50-\nclosing;2.50-\n"


class ImporterTests(unittest.TestCase):
    def test_books_each_entry_once(self):
        ledger = Ledger()
        self.assertEqual(import_statement(ledger, TEXT), 1)
        self.assertEqual(import_statement(ledger, TEXT), 0)
        self.assertEqual(ledger.balance_cents, -250)
