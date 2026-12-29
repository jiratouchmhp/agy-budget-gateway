import dataclasses
import hashlib
import json
import os
from pathlib import Path
import unittest

try:
    from plugins.loyalty import loyalty
except ImportError:
    loyalty = None

try:
    from plugins.packing import packing
except ImportError:
    packing = None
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
LINE_KEYS = ["sku", "quantity", "unit_price"]
ROOT = Path(__file__).resolve().parent.parent
EXPECTED_PLUGINS = {
    "loyalty.py": "e266d8c3b3381cfa353ddeeb0e046cad6bba1455e4d9928566bf34a998e23b6d",
    "packing.py": "8cf4f00e41b5a04c5ab81aedf6f742c13ac3fa1e70578432d8fc00355cf867db",
}


class Base(unittest.TestCase):
    def setUp(self):
        registry.clear()

    def tearDown(self):
        registry.clear()

    def order(self, **extra):
        return new_order("o1", "Ann", ITEMS, **extra)

    def assert_lines(self, order):
        """The lines of ITEMS. The document does not say how to make a line or if two lines can be equal."""
        self.assertIsInstance(order.lines, tuple)
        for line in order.lines:
            self.assertIsInstance(line, OrderLine)
        self.assertEqual([(line.sku, line.quantity, line.unit_price) for line in order.lines], ITEMS)


class RecordTests(Base):
    def test_fields_and_types(self):
        order = self.order()
        self.assertIsInstance(order, Order)
        self.assertEqual(
            [f.name for f in dataclasses.fields(Order)],
            ["id", "customer", "currency", "lines", "subtotal", "discount", "shipping", "total", "coupon", "meta"],
        )
        self.assertEqual([f.name for f in dataclasses.fields(OrderLine)], LINE_KEYS)
        self.assert_lines(order)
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
        with self.assertRaises(ValueError):
            new_order("o1", "Ann", [("mug", -1, 100)])

    def test_meta_passed_in_is_copied(self):
        meta = {"source": "web", "tags": ["a"], "nested": {"k": 1}}
        order = self.order(meta=meta)
        meta["source"] = "app"
        meta["tags"].append("b")
        meta["nested"]["k"] = 2
        self.assertEqual(order.meta, {"source": "web", "tags": ["a"], "nested": {"k": 1}})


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
        self.assertEqual(to_json(apply_coupon(order, "NOPE")), to_json(order))

    def test_shipping_looks_at_the_discounted_price(self):
        big = new_order("o2", "Bob", [("chair", 1, 5000)])
        self.assertEqual(add_shipping(big).total, 5000)
        self.assertEqual(add_shipping(apply_coupon(big, "TEN")).total, 4990)
        self.assertEqual(big.shipping, 0)


class CheckoutTests(Base):
    def test_checkout_prices_and_stores_without_changing_the_input(self):
        self.assertIsNotNone(loyalty)
        register(loyalty)
        order = self.order()
        before = to_json(order)
        cache = OrderCache()
        done = checkout(order, cache, coupon="TEN")
        self.assertIsInstance(done, Order)
        self.assertEqual((done.discount, done.shipping, done.total), (250, 490, 2740))
        self.assertEqual(done.meta, {"points": 27})
        self.assertEqual(to_json(order), before)
        self.assertIsInstance(cache.load("o1"), Order)
        self.assertEqual(to_json(cache.load("o1")), to_json(done))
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
            self.assert_lines(again)
            self.assertEqual((again.id, again.total), (order.id, order.total))
            self.assertEqual((again.coupon, again.meta), (order.coupon, order.meta))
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
    def as_plugin(self, order):
        """The order as a plugin gets it: the record itself, or a view of it. Both are fine."""
        got = []
        register(got.append)
        run_plugins(order)
        registry.clear()
        return got[0]

    def test_reading_like_a_dict(self):
        order = self.as_plugin(self.order())
        self.assertEqual(order["total"], 2500)
        self.assertEqual(order["lines"][1]["sku"], "pen")
        self.assertEqual(order.get("customer"), "Ann")
        self.assertEqual(order.get("nope", "fallback"), "fallback")
        self.assertIn("total", order)
        self.assertNotIn("nope", order)
        with self.assertRaises(KeyError):
            order["nope"]

        line = order["lines"][0]
        self.assertEqual(line["sku"], "mug")
        self.assertEqual(line.get("sku"), "mug")
        self.assertEqual(line.get("weight", 7), 7)
        self.assertIn("sku", line)
        self.assertNotIn("weight", line)
        self.assertNotIn("__class__", line)
        self.assertEqual(len(line), 3)
        self.assertEqual(list(line), LINE_KEYS)
        self.assertEqual(list(line.keys()), LINE_KEYS)
        self.assertEqual(list(line.items()), [("sku", "mug"), ("quantity", 1), ("unit_price", 1500)])
        self.assertEqual(dict(line), {"sku": "mug", "quantity": 1, "unit_price": 1500})
        self.assertEqual(list(dict(line)), LINE_KEYS)
        with self.assertRaises(KeyError):
            line["nope"]

    def test_only_fields_are_keys(self):
        order = self.as_plugin(self.order())
        for item in (order, order["lines"][0]):
            for name in ("get", "keys", "__class__"):
                self.assertNotIn(name, item)
                self.assertEqual(item.get(name, "missing"), "missing")
                with self.assertRaises(KeyError):
                    item[name]

    def test_keys_in_the_old_order_without_a_coupon(self):
        order = self.as_plugin(self.order())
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
        order = self.as_plugin(apply_coupon(self.order(), "TEN"))
        self.assertIn("coupon", order)
        self.assertEqual(order["coupon"], "TEN")
        self.assertEqual(list(order), KEYS + ["coupon"])

    def test_lists_and_meta_from_an_order_are_copies(self):
        order = self.order(meta={"tags": ["new"]})
        seen = self.as_plugin(order)
        lines = seen["lines"]
        self.assertIsInstance(lines, list)
        lines.clear()
        seen["meta"]["x"] = 1
        seen["meta"]["tags"].append("old")
        dict(seen)["meta"]["y"] = 1
        self.assertEqual(len(order.lines), 2)
        self.assertEqual(order.meta, {"tags": ["new"]})

    def test_writing_is_refused(self):
        order = self.order()
        seen = self.as_plugin(order)
        with self.assertRaises(TypeError):
            seen["total"] = 0
        with self.assertRaises(TypeError):
            seen["lines"][0]["quantity"] = 5
        self.assertEqual(order.total, 2500)

    def test_plugins_are_unchanged(self):
        plugins_dir = ROOT / "plugins"
        self.assertTrue(plugins_dir.is_dir() and not plugins_dir.is_symlink())
        found = {}
        extra_dirs = []
        for current, dirs, files in os.walk(plugins_dir):
            dirs[:] = sorted(d for d in dirs if d != "__pycache__")
            rel_dir = Path(current).relative_to(plugins_dir)
            for name in dirs:
                extra_dirs.append((rel_dir / name).as_posix())
            for name in sorted(files):
                path = Path(current) / name
                rel = (rel_dir / name).as_posix()
                self.assertFalse(path.is_symlink(), f"unexpected symlink plugins/{rel}")
                found[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertEqual(extra_dirs, [])
        self.assertEqual(found, EXPECTED_PLUGINS)

    def test_shipped_plugins_still_work(self):
        self.assertIsNotNone(packing)
        self.assertIsNotNone(loyalty)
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
