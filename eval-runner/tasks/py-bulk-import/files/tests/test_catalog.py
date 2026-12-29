import unittest

from catalog import UnknownSku, open_database, order_line
from catalog.store import add_product, add_variant, archive_variant, price_history, product_view
from jobs.supplier_feed import run_feed


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database()
        self.addCleanup(self.db.close)
        shirt = add_product(self.db, "SHIRT", "Shirt", 100)
        self.small = add_variant(self.db, shirt, "SHIRT-S", "S", 1000, 5, 100)
        add_variant(self.db, shirt, "SHIRT-M", "M", 1000, 0, 100)
        self.db.commit()

    def test_order_line(self):
        self.assertEqual(order_line(self.db, "SHIRT-S", 3)["total_cents"], 3000)

    def test_archived_variants_cannot_be_ordered(self):
        archive_variant(self.db, self.small, 200)
        with self.assertRaises(UnknownSku):
            order_line(self.db, "SHIRT-S", 1)
        self.assertEqual([v["size"] for v in product_view(self.db, "SHIRT")["variants"]], ["M"])

    def test_supplier_feed(self):
        unknown = run_feed(self.db, "SKU,Price,Stock\nSHIRT-S,12.3456,7\nSHIRT-M,10\nSOCKS,3,1\n", lambda: 300)
        self.assertEqual(unknown, ["SOCKS"])
        variants = product_view(self.db, "SHIRT")["variants"]
        self.assertEqual([(v["price_cents"], v["stock"]) for v in variants], [(1235, 7), (1000, 0)])
        self.assertEqual(price_history(self.db, "SHIRT-S"), [(None, 1000, 100), (1000, 1235, 300)])
