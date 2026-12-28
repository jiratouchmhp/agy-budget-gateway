import unittest

from plugins.loyalty import loyalty
from shop import OrderCache, checkout, new_order, register, to_json
from shop import registry


class ShopTests(unittest.TestCase):
    def setUp(self):
        registry.clear()

    def test_checkout(self):
        register(loyalty)
        cache = OrderCache()
        order = new_order("o1", "Ann", [("mug", 2, 1500)])
        done = checkout(order, cache, coupon="TEN")
        self.assertEqual(
            to_json(done),
            '{"id":"o1","customer":"Ann","currency":"EUR",'
            '"lines":[{"sku":"mug","quantity":2,"unit_price":1500}],'
            '"subtotal":3000,"discount":300,"shipping":490,"total":3190,'
            '"meta":{"points":31},"coupon":"TEN"}',
        )
