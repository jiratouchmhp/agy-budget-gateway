import unittest

from catalog import Problem, import_file, open_database
from catalog.store import product_view


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database()
        self.addCleanup(self.db.close)

    def test_adds_a_product_with_two_sizes(self):
        data = b"product,sku,title,size,price,stock\nCAP,CAP-S,Cap,S,9.50,3\nCAP,CAP-M,,M,9.50,0\n"
        report = import_file(self.db, data, lambda: 1000)
        self.assertEqual((report.created, report.problems), (["CAP"], []))
        self.assertEqual([v["size"] for v in product_view(self.db, "CAP")["variants"]], ["S", "M"])

    def test_dry_run(self):
        data = b"product,sku,title,price\nCAP,CAP-1,Cap,cheap\nBAG,BAG-1,Bag,20\n"
        report = import_file(self.db, data, lambda: 1000, dry_run=True)
        self.assertEqual((report.created, report.blocked), (["BAG"], ["CAP"]))
        self.assertEqual(report.problems, [Problem(2, "price", "bad_value")])
        self.assertIsNone(product_view(self.db, "BAG"))
