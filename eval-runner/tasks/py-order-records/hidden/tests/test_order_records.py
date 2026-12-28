import dataclasses
import json
import unittest

from plugins.loyalty import loyalty
from plugins.packing import packing
from shop import (
    OrderCache,
    add_shipping,
    apply_coupon,
    checkout,
    from_json,
    new_order,
    register,
    registry,
    reports,
    run_plugins,
    to_json,
)

try:
    from shop.model import Order, OrderLine
except ImportError:
    Order = OrderLine = None

ITEMS = [("mug", 1, 1500), ("pen", 4, 250)]
KEYS = ["id", "customer", "currency", "lines", "subtotal", "discount", "shipping", "total", "meta"]


class Base(unittest.TestCase):
    def setUp(self):
        registry.clear()

    def tearDown(self):
        registry.clear()

    def order(self, **extra):
        return new_order("o1", "Ann", ITEMS, **extra)


class RecordTests(Base):
    def test_fields_and_types(self):
        order = self.order()
        self.assertIsInstance(order, Order)
        self.assertEqual(
            [f.name for f in dataclasses.fields(Order)],
            ["id", "customer", "currency", "lines", "subtotal", "discount", "shipping", "total", "coupon", "meta"],
        )
        self.assertEqual(order.lines, (OrderLine("mug", 1, 1500), OrderLine("pen", 4, 250)))
        self.assertEqual((order.subtotal, order.total, order.coupon, order.meta), (2500, 2500, None, {}))

    def test_records_are_frozen(self):
        order = self.order()
        with self.assertRaises(dataclasses.FrozenInstanceError):
            order.total = 0
        with self.assertRaises(dataclasses.FrozenInstanceError):
            order.lines[0].quantity = 9

    def test_bad_orders_are_still_refused(self):
        with self.assertRaises(ValueError):
            new_order("o1", "Ann", [])
        with self.assertRaises(ValueError):
            new_order("o1", "Ann", [("mug", 0, 100)])

    def test_meta_passed_in_is_copied(self):
        meta = {"source": "web"}
        order = self.order(meta=meta)
        meta["source"] = "app"
        self.assertEqual(order.meta, {"source": "web"})


class PricingTests(Base):
    def test_coupon_returns_a_new_order(self):
        order = self.order()
        cheaper = apply_coupon(order, "TEN")
        self.assertIsInstance(cheaper, Order)
        self.assertEqual((cheaper.coupon, cheaper.discount, cheaper.total), ("TEN", 250, 2250))
        self.assertEqual((order.coupon, order.discount, order.total), (None, 0, 2500))

    def test_new_coupon_replaces_the_old_and_keeps_shipping(self):
        order = apply_coupon(add_shipping(apply_coupon(self.order(), "TEN")), "HALF")
        self.assertEqual((order.coupon, order.discount, order.shipping, order.total), ("HALF", 1250, 490, 1740))

    def test_unknown_coupon_changes_nothing(self):
        order = apply_coupon(self.order(), "TEN")
        self.assertEqual(apply_coupon(order, "NOPE"), order)

    def test_shipping_looks_at_the_discounted_price(self):
        big = new_order("o2", "Bob", [("chair", 1, 5000)])
        self.assertEqual(add_shipping(big).total, 5000)
        self.assertEqual(add_shipping(apply_coupon(big, "TEN")).total, 4990)
        self.assertEqual(big.shipping, 0)


class CheckoutTests(Base):
    def test_checkout_prices_and_stores_without_changing_the_input(self):
        register(loyalty)
        order = self.order()
        before = to_json(order)
        cache = OrderCache()
        done = checkout(order, cache, coupon="TEN")
        self.assertIsInstance(done, Order)
        self.assertEqual((done.discount, done.shipping, done.total), (250, 490, 2740))
        self.assertEqual(done.meta, {"points": 27})
        self.assertEqual(to_json(order), before)
        self.assertEqual(cache.load("o1"), done)
        self.assertIsNone(cache.load("missing"))


class JsonTests(Base):
    def test_text_is_unchanged_without_a_coupon(self):
        order = add_shipping(new_order("ö1", "Zoë", [("mug", 1, 1500)], currency="CHF", meta={"b": 1, "a": [2]}))
        self.assertEqual(
            to_json(order),
            '{"id":"ö1","customer":"Zoë","currency":"CHF",'
            '"lines":[{"sku":"mug","quantity":1,"unit_price":1500}],'
            '"subtotal":1500,"discount":0,"shipping":490,"total":1990,"meta":{"b":1,"a":[2]}}',
        )

    def test_coupon_comes_last_in_the_text(self):
        text = to_json(apply_coupon(self.order(), "TEN"))
        self.assertTrue(text.endswith('"total":2250,"meta":{},"coupon":"TEN"}'), text)

    def test_text_survives_a_round_trip(self):
        for order in (self.order(meta={"z": {"y": None}}), apply_coupon(self.order(), "HALF")):
            again = from_json(to_json(order))
            self.assertIsInstance(again, Order)
            self.assertEqual(again, order)
            self.assertIsInstance(again.lines, tuple)
            self.assertEqual(to_json(again), to_json(order))

    def test_old_cache_entries_load(self):
        cache = OrderCache()
        cache.entries["old"] = (
            '{"id":"old","customer":"Ann","lines":[{"sku":"mug","quantity":1,"unit_price":900}],'
            '"subtotal":900,"discount":0,"shipping":490,"total":1390}'
        )
        order = cache.load("old")
        self.assertIsInstance(order, Order)
        self.assertEqual((order.currency, order.meta, order.coupon, order.total), ("EUR", {}, None, 1390))


class PluginTests(Base):
    def test_reading_like_a_dict(self):
        order = self.order()
        self.assertEqual(order["total"], 2500)
        self.assertEqual(order["lines"][1]["sku"], "pen")
        self.assertEqual(order.get("customer"), "Ann")
        self.assertEqual(order["lines"][0].get("weight", 7), 7)
        self.assertEqual(dict(order["lines"][0]), {"sku": "mug", "quantity": 1, "unit_price": 1500})
        with self.assertRaises(KeyError):
            order["nope"]

    def test_only_fields_are_keys(self):
        order = self.order()
        for name in ("get", "keys", "__class__"):
            self.assertNotIn(name, order)
            with self.assertRaises(KeyError):
                order[name]

    def test_keys_in_the_old_order_without_a_coupon(self):
        order = self.order()
        self.assertEqual(list(order), KEYS)
        self.assertEqual(list(order.keys()), KEYS)
        self.assertEqual([key for key, _ in order.items()], KEYS)
        self.assertEqual(list(dict(order)), KEYS)
        self.assertEqual(len(order), 9)
        self.assertNotIn("coupon", order)
        self.assertEqual(order.get("coupon", "none"), "none")
        with self.assertRaises(KeyError):
            order["coupon"]

    def test_coupon_is_the_last_key(self):
        order = apply_coupon(self.order(), "TEN")
        self.assertIn("coupon", order)
        self.assertEqual(order["coupon"], "TEN")
        self.assertEqual(list(order), KEYS + ["coupon"])

    def test_lists_and_meta_from_an_order_are_copies(self):
        order = self.order(meta={"tags": ["new"]})
        lines = order["lines"]
        self.assertIsInstance(lines, list)
        lines.clear()
        order["meta"]["x"] = 1
        order["meta"]["tags"].append("old")
        dict(order)["meta"]["y"] = 1
        self.assertEqual(len(order.lines), 2)
        self.assertEqual(order.meta, {"tags": ["new"]})

    def test_writing_is_refused(self):
        order = self.order()
        with self.assertRaises(TypeError):
            order["total"] = 0
        with self.assertRaises(TypeError):
            order["lines"][0]["quantity"] = 5
        self.assertEqual(order.total, 2500)

    def test_shipped_plugins_still_work(self):
        register(packing)
        register(loyalty)
        order = self.order()
        done = run_plugins(order)
        self.assertIsInstance(done, Order)
        self.assertEqual(done.meta, {"pack_first": "pen", "others": 1, "points": 50})
        self.assertEqual([line.sku for line in done.lines], ["mug", "pen"])
        self.assertEqual(order.meta, {})

    def test_later_plugins_see_and_replace_earlier_data(self):
        register(lambda order: {"a": 1, "b": 1})
        register(lambda order: None)
        register(lambda order: {"b": order["meta"]["b"] + 1})
        self.assertEqual(run_plugins(self.order(meta={"a": 0})).meta, {"a": 1, "b": 2})


class ReportTests(Base):
    def test_reports_read_orders(self):
        orders = [
            self.order(),
            apply_coupon(self.order(), "TEN"),
            new_order("o3", "Bob", [("ink", 9, 100)], currency="CHF"),
        ]
        self.assertEqual(reports.revenue_by_currency(orders), {"EUR": 4750, "CHF": 900})
        self.assertEqual(reports.coupon_usage(orders), {"none": 2, "TEN": 1})
        self.assertEqual(reports.best_sellers(orders, 2), ["ink", "pen"])
        self.assertEqual(json.loads(to_json(orders[1]))["coupon"], "TEN")
