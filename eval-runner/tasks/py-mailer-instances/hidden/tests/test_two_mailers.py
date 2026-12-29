"""Checks docs/mailers.md. Every test imports the packages again, as a new process would."""

import builtins
import importlib
import os
import sys
import threading
import unittest
from unittest import mock

import tests

ANN = "ann@example.com"
BOB = "bob@example.com"
CY = "cy@example.com"
RECEIPT = {"name": "Ann", "total": 1250}
ISSUE = {"name": "Bob", "text": "all is new."}


class Base(unittest.TestCase):
    def setUp(self):
        for name in list(sys.modules):
            if name.split(".")[0] in ("mailer", "plugins", "shop") or name.startswith("tests.plugin_"):
                del sys.modules[name]
                if name.startswith("tests.plugin_"):
                    short = name.split(".", 1)[1]
                    if hasattr(tests, short):
                        delattr(tests, short)
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("MAIL_FROM", None)
        meta_path = list(sys.meta_path)
        path_hooks = list(sys.path_hooks)
        path_importer_cache = dict(sys.path_importer_cache)
        real_import = builtins.__import__
        real_import_module = importlib.import_module

        def restore_imports():
            sys.meta_path[:] = meta_path
            sys.path_hooks[:] = path_hooks
            sys.path_importer_cache.clear()
            sys.path_importer_cache.update(path_importer_cache)
            builtins.__import__ = real_import
            importlib.import_module = real_import_module

        self.addCleanup(restore_imports)
        self.mailer = importlib.import_module("mailer")

    def load(self, name):
        return importlib.import_module(name)

    def shop_and_news(self):
        return self.mailer.Mailer(sender="shop@example.com"), self.mailer.Mailer(sender="news@example.com")


class OneMailerTests(Base):
    def test_settings_are_separate(self):
        shop, news = self.shop_and_news()
        news.configure(currency="USD", headers={"List-Id": "news"})
        news.send(BOB, "issue", ISSUE)
        shop.send(ANN, "issue", ISSUE)
        self.mailer.send(ANN, "issue", ISSUE)
        self.assertEqual(news.outbox[0].sender, "news@example.com")
        self.assertEqual(news.outbox[0].headers, {"X-Mailer": "mailer", "List-Id": "news"})
        self.assertEqual(shop.outbox[0].sender, "shop@example.com")
        self.assertEqual(shop.outbox[0].headers, {"X-Mailer": "mailer"})
        self.assertEqual(self.mailer.outbox[0].sender, "no-reply@example.com")
        self.assertEqual(self.mailer.outbox[0].headers, {"X-Mailer": "mailer"})
        for other in (shop, self.mailer, self.mailer.Mailer()):
            self.assertEqual(other.get_settings()["currency"], "EUR")
            self.assertEqual(other.get_settings()["headers"], {"X-Mailer": "mailer"})

    def test_handlers_are_separate(self):
        shop, news = self.shop_and_news()

        @news.before_send
        def sign(message):
            message.body += " Bye!"

        news.transport("bulk")(lambda message: None)
        news.template_filter("loud")(str.upper)
        for other in (shop, self.mailer):
            other.send(ANN, "issue", ISSUE)
            self.assertEqual(other.outbox[0].body, "Hello Bob, all is new.")
            other.configure(transport="bulk")
            with self.assertRaises(LookupError):
                other.send(ANN, "issue", ISSUE)
            other.add_template("hello", "Hello {name|loud}")
            with self.assertRaises(LookupError):
                other.render("hello", ISSUE)

    def test_same_function_has_its_own_order_in_each_mailer(self):
        shop, news = self.shop_and_news()

        def one(message):
            message.body += " one"

        def two(message):
            message.body += " two"

        shop.before_send(order=1)(one)
        shop.before_send(order=2)(two)
        news.before_send(order=2)(one)
        news.before_send(order=1)(two)
        shop.send(ANN, "issue", ISSUE)
        news.send(ANN, "issue", ISSUE)
        self.assertEqual(shop.outbox[0].body, "Hello Bob, all is new. one two")
        self.assertEqual(news.outbox[0].body, "Hello Bob, all is new. two one")

    def test_templates_and_their_filters_are_separate(self):
        shop, news = self.shop_and_news()
        news.template_filter("money")(lambda cents: f"${cents / 100:.2f}")
        self.assertEqual(news.render("receipt", RECEIPT), "Hello Ann, we received $12.50. Thank you!")
        self.assertEqual(shop.render("receipt", RECEIPT), "Hello Ann, we received 12.50. Thank you!")
        self.assertEqual(self.mailer.render("receipt", RECEIPT), "Hello Ann, we received 12.50. Thank you!")
        shop.add_template("receipt", "Paid: {total|money}")
        self.assertEqual(shop.render("receipt", RECEIPT), "Paid: 12.50")
        self.assertEqual(news.render("receipt", RECEIPT), "Hello Ann, we received $12.50. Thank you!")

    def test_opt_outs_are_separate(self):
        shop, news = self.shop_and_news()
        news.opt_out("Ann@example.com")
        self.mailer.opt_out(BOB)
        self.assertEqual(news.send(ANN, "issue", ISSUE), "opted_out")
        self.assertEqual(shop.send(ANN, "receipt", RECEIPT), "sent")
        self.assertEqual(self.mailer.send(ANN, "receipt", RECEIPT), "sent")
        self.assertEqual(news.send(BOB, "issue", ISSUE), "sent")

    def test_numbers_counters_and_outbox_are_separate(self):
        shop, news = self.shop_and_news()
        for mailer in (news, shop, news):
            mailer.send(ANN, "issue", ISSUE)
        self.assertEqual([message.number for message in news.outbox], [1, 2])
        self.assertEqual([message.number for message in shop.outbox], [1])
        self.assertEqual(news.stats(), {"sent": 2, "opted_out": 0, "stopped": 0, "failed": 0})
        self.assertEqual(shop.stats()["sent"], 1)
        self.assertEqual((self.mailer.stats()["sent"], len(self.mailer.outbox)), (0, 0))

    def test_new_mailer_has_the_built_in_handlers_only(self):
        self.load("plugins.formats")
        self.load("tests.plugin_smtp")
        news = self.mailer.Mailer()
        self.assertEqual(news.send(ANN, "receipt", RECEIPT), "sent")
        self.assertEqual(news.outbox[0].body, "Hello Ann, we received 12.50. Thank you!")
        news.configure(transport="smtp")
        with self.assertRaises(LookupError):
            news.send(ANN, "receipt", RECEIPT)

    def test_headers_are_copied_in_and_out(self):
        first, second = {"List-Id": "news"}, {"Precedence": "bulk"}
        news = self.mailer.Mailer(headers=first)
        news.configure(headers=second)
        first["List-Id"] = second["Precedence"] = "changed"
        news.get_settings()["headers"]["X-Extra"] = "yes"
        news.get_settings()["currency"] = "USD"
        self.assertEqual(
            news.get_settings()["headers"], {"X-Mailer": "mailer", "List-Id": "news", "Precedence": "bulk"}
        )
        self.assertEqual(news.get_settings()["currency"], "EUR")

    def test_handler_changes_only_the_mail_it_gets(self):
        news = self.mailer.Mailer()

        @news.before_send
        def tag(message):
            if message.to == BOB:
                message.headers["X-Tag"] = "bob"

        given = {"List-Id": "news"}
        for headers in ({"headers": given}, {}):
            news.send(BOB, "issue", ISSUE, **headers)
            news.send(ANN, "issue", ISSUE, **headers)
        self.assertEqual(["X-Tag" in message.headers for message in news.outbox], [True, False, True, False])
        self.assertEqual(given, {"List-Id": "news"})
        self.assertEqual(news.get_settings()["headers"], {"X-Mailer": "mailer"})

    def test_mail_from_is_read_when_a_sender_is_needed(self):
        self.load("plugins.formats")
        self.mailer.configure(currency="USD")
        own = self.mailer.Mailer(currency="USD")
        skipped = self.mailer.Mailer()
        skipped.opt_out(ANN)
        given = self.mailer.Mailer(sender="given@example.com")
        os.environ["MAIL_FROM"] = "first@example.com"
        self.assertEqual(skipped.send(ANN, "issue", ISSUE), "opted_out")
        self.mailer.send(ANN, "issue", ISSUE)
        self.assertEqual(own.get_settings()["sender"], "first@example.com")
        os.environ["MAIL_FROM"] = "second@example.com"
        for mailer in (self.mailer, own, skipped, given):
            mailer.send(BOB, "issue", ISSUE)
        self.assertEqual([m.sender for m in self.mailer.outbox], ["first@example.com", "first@example.com"])
        self.assertEqual(own.outbox[0].sender, "first@example.com")
        self.assertEqual(skipped.outbox[0].sender, "second@example.com")
        self.assertEqual(given.outbox[0].sender, "given@example.com")

    def test_copy_is_independent_and_starts_fresh(self):
        smtp = self.load("tests.plugin_smtp")
        bulk = self.load("tests.plugin_bulk")
        formats = self.load("plugins.formats")
        shop = self.mailer.Mailer(sender="shop@example.com", headers={"X-Team": "shop", "X-Env": "live"})
        shop.use(smtp)
        shop.opt_out(ANN)
        shop.add_template("note", "v1 {name} {total|money}")
        shop.before_send(order=10)(lambda m: setattr(m, "body", m.body + " [base]"))
        self.assertEqual(shop.send(BOB, "note", RECEIPT), "sent")

        extra = {"X-Env": "returns", "X-Sub": "1"}
        returns = shop.copy(currency="USD", headers=extra)
        extra["X-Sub"] = "changed"
        with self.assertRaises(TypeError):
            shop.copy(unknown_option=True)

        self.assertEqual(returns.outbox, [])
        self.assertEqual(returns.stats(), {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0})
        self.assertEqual(
            returns.get_settings()["headers"],
            {"X-Mailer": "mailer", "X-Team": "shop", "X-Env": "returns", "X-Sub": "1"},
        )
        self.assertEqual(
            shop.get_settings()["headers"],
            {"X-Mailer": "mailer", "X-Team": "shop", "X-Env": "live"},
        )

        # Changes on either side after copy do not affect the other.
        shop.opt_out(CY)
        returns.opt_out(BOB)
        shop.add_template("note", "v2 {name}")
        shop.before_send(order=90)(lambda m: setattr(m, "body", m.body + " [shop-only]"))
        returns.before_send(order=90)(lambda m: setattr(m, "body", m.body + " [ret-only]"))
        shop.configure(headers={"X-Shop": "yes"})
        returns.configure(headers={"X-Ret": "yes"})

        self.assertEqual(returns.send(ANN, "note", RECEIPT), "opted_out")
        self.assertEqual(shop.send(BOB, "note", RECEIPT), "sent")
        self.assertEqual(returns.send(BOB, "note", RECEIPT), "opted_out")

        # Already-used plugins are copied (so `use(smtp)` does nothing), and the set is not shared.
        returns.use(bulk)
        returns.use(smtp)
        returns.configure(transport="smtp")
        shop.use(formats)
        self.assertEqual(returns.send(CY, "note", RECEIPT), "sent")
        self.assertEqual(returns.outbox[0].number, 1)
        self.assertEqual(returns.outbox[0].body, "v1 Ann 12.50 [base] [smtp] [ret-only]")
        self.assertEqual(bulk.delivered, [CY])
        self.assertEqual(smtp.delivered, [])
        self.assertEqual(returns.stats(), {"sent": 1, "opted_out": 2, "stopped": 0, "failed": 0})
        self.assertEqual([m.number for m in shop.outbox], [1, 2])
        self.assertEqual(shop.outbox[1].body, "v2 Ann [base] [smtp] [shop-only]")
        self.assertEqual(shop.render("receipt", RECEIPT), "Hello Ann, we received 12.50 EUR. Thank you!")

        # Replacing `returns`'s `smtp` transport via `bulk` must not replace `shop`'s `smtp` transport.
        self.assertEqual(shop.get_settings()["transport"], "dry_run")
        shop.configure(transport="smtp")
        self.assertEqual(shop.send(BOB, "note", RECEIPT), "sent")
        self.assertEqual(smtp.delivered, [BOB])
        self.assertEqual(bulk.delivered, [CY])

        # `returns` can still opt into `formats` independently after `shop` used it.
        returns.use(formats)
        self.assertEqual(returns.render("receipt", RECEIPT), "Hello Ann, we received 12.50 USD. Thank you!")
        self.assertNotIn("X-Ret", shop.get_settings()["headers"])
        self.assertNotIn("X-Shop", returns.get_settings()["headers"])

    def test_copy_keeps_mail_from_lazy(self):
        formats = self.load("plugins.formats")
        os.environ["MAIL_FROM"] = "before-copy@example.com"
        orig = self.mailer.Mailer(currency="EUR")
        orig.use(formats)
        dup = orig.copy(currency="USD")
        explicit = orig.copy(sender="explicit@example.com")

        os.environ["MAIL_FROM"] = "for-orig@example.com"
        # `plugins.formats.money` reads settings, resolving MAIL_FROM for `orig` only.
        self.assertEqual(orig.render("receipt", RECEIPT), "Hello Ann, we received 12.50 EUR. Thank you!")
        os.environ["MAIL_FROM"] = "for-dup@example.com"
        self.assertEqual(dup.send(ANN, "receipt", RECEIPT), "sent")
        self.assertEqual(orig.send(ANN, "receipt", RECEIPT), "sent")
        self.assertEqual(explicit.send(ANN, "receipt", RECEIPT), "sent")
        self.assertEqual(orig.outbox[0].sender, "for-orig@example.com")
        self.assertEqual(dup.outbox[0].sender, "for-dup@example.com")
        self.assertEqual(explicit.outbox[0].sender, "explicit@example.com")

        # Once the original has resolved its sender, a later copy inherits that sender.
        os.environ["MAIL_FROM"] = "after-resolved@example.com"
        later = orig.copy()
        self.assertEqual(later.get_settings()["sender"], "for-orig@example.com")

    def test_none_header_removes_and_hides_headers(self):
        root = self.mailer.Mailer(headers={"X-Debug": "1", "X-Keep": "yes"})
        self.assertEqual(
            root.get_settings()["headers"],
            {"X-Mailer": "mailer", "X-Debug": "1", "X-Keep": "yes"},
        )
        root.configure(headers={"X-Mailer": None})
        self.assertEqual(root.get_settings()["headers"], {"X-Debug": "1", "X-Keep": "yes"})

        drop = {"X-Debug": None}
        mid = root.child(headers=drop)
        drop["X-Debug"] = "mutated"
        self.assertEqual(mid.get_settings()["headers"], {"X-Keep": "yes"})
        self.assertNotIn("X-Debug", mid.get_settings()["headers"])
        # Ancestor is untouched, and updating it later does not unhide the header on `mid`.
        self.assertEqual(root.get_settings()["headers"], {"X-Debug": "1", "X-Keep": "yes"})
        root.configure(headers={"X-Debug": "2"})
        self.assertEqual(mid.get_settings()["headers"], {"X-Keep": "yes"})

        # Grandchild inherits the removal until it sets a value of its own.
        leaf = mid.child()
        self.assertEqual(leaf.get_settings()["headers"], {"X-Keep": "yes"})
        leaf.configure(headers={"X-Debug": "leaf"})
        self.assertEqual(leaf.get_settings()["headers"], {"X-Keep": "yes", "X-Debug": "leaf"})

        # Per-send `None` omits a header for that mail only; per-send string overrides a removal.
        leaf.send(ANN, "issue", ISSUE, headers={"X-Debug": None, "X-Once": "ok"})
        leaf.send(BOB, "issue", ISSUE)
        self.assertEqual(leaf.outbox[0].headers, {"X-Keep": "yes", "X-Once": "ok"})
        self.assertEqual(leaf.outbox[1].headers, {"X-Keep": "yes", "X-Debug": "leaf"})

        mid.send(ANN, "issue", ISSUE, headers={"X-Debug": "once"})
        mid.send(BOB, "issue", ISSUE)
        self.assertEqual(mid.outbox[0].headers, {"X-Keep": "yes", "X-Debug": "once"})
        self.assertEqual(mid.outbox[1].headers, {"X-Keep": "yes"})

        # `copy` and `Mailer` also remove `None` headers without leaking `None`.
        snap = mid.copy(headers={"X-Keep": None})
        self.assertEqual(snap.get_settings()["headers"], {})
        fresh = self.mailer.Mailer(headers={"X-Mailer": None})
        self.assertEqual(fresh.get_settings()["headers"], {})
        fresh.send(ANN, "issue", ISSUE)
        self.assertEqual(fresh.outbox[0].headers, {})

        # Setting the header back on `mid` restores it.
        mid.configure(headers={"X-Debug": "back"})
        self.assertEqual(mid.get_settings()["headers"], {"X-Keep": "yes", "X-Debug": "back"})

    def test_mail_from_not_read_on_unknown_template_or_filter(self):
        os.environ["MAIL_FROM"] = "too-early@example.com"
        own = self.mailer.Mailer()
        own.add_template("broken", "Hi {name|no_such_filter}")
        own.opt_out(CY)
        self.assertEqual(own.send(CY, "missing_template"), "opted_out")
        with self.assertRaises(LookupError):
            own.send(ANN, "missing_template")
        with self.assertRaises(LookupError):
            own.send(ANN, "broken", {"name": "Ann"})
        self.assertEqual(own.stats(), {"sent": 0, "opted_out": 1, "stopped": 0, "failed": 0})

        os.environ["MAIL_FROM"] = "right-time@example.com"
        self.assertEqual(own.send(ANN, "issue", ISSUE), "sent")
        self.assertEqual(own.outbox[0].sender, "right-time@example.com")

        # Same for a child mailer whose root has not yet read MAIL_FROM.
        os.environ["MAIL_FROM"] = "child-early@example.com"
        root = self.mailer.Mailer()
        child = root.child()
        root.add_template("broken", "Hi {name|missing}")
        with self.assertRaises(LookupError):
            child.send(ANN, "missing_template")
        with self.assertRaises(LookupError):
            child.send(ANN, "broken", {"name": "Ann"})
        os.environ["MAIL_FROM"] = "child-right@example.com"
        self.assertEqual(root.get_settings()["sender"], "child-right@example.com")


class PluginTests(Base):
    def test_use_keeps_names_and_order(self):
        smtp = self.load("tests.plugin_smtp")
        shop, news = self.shop_and_news()
        news.before_send(order=70)(lambda message: setattr(message, "body", message.body + " late"))
        news.use(smtp)
        news.before_send(order=30)(lambda message: setattr(message, "body", message.body + " early"))
        news.configure(transport="smtp")
        news.send(ANN, "issue", ISSUE)
        shop.send(BOB, "issue", ISSUE)
        self.assertEqual(news.outbox[0].body, "Hello Bob, all is new. early [smtp] late")
        self.assertEqual(shop.outbox[0].body, "Hello Bob, all is new.")
        self.assertEqual(smtp.delivered, [ANN])

    def test_use_includes_functions_the_plugin_did_not_define(self):
        news = self.mailer.Mailer()
        news.use(self.load("plugins.formats"))
        news.add_template("hello", "Hello {name|title}!")
        self.assertEqual(news.render("hello", {"name": "ann lee"}), "Hello Ann Lee!")

    def test_use_finds_a_handler_that_another_plugin_replaced(self):
        smtp, bulk = self.load("tests.plugin_smtp"), self.load("tests.plugin_bulk")
        shop, news = self.shop_and_news()
        shop.use(smtp)
        news.use(bulk)
        for mailer, address in ((shop, "shop"), (news, "news"), (self.mailer, "default")):
            mailer.configure(transport="smtp")
            mailer.send(address, "issue", ISSUE)
        self.assertEqual(smtp.delivered, ["shop"])
        self.assertEqual(bulk.delivered, ["news", "default"])

    def test_use_does_not_run_the_plugin_again(self):
        smtp = self.load("tests.plugin_smtp")
        connections = tests.connections
        for mailer in self.shop_and_news():
            mailer.use(smtp)
        self.assertEqual(tests.connections, connections)
        # Nothing was registered twice with the default mailer either.
        self.mailer.send(ANN, "issue", ISSUE)
        self.assertEqual(self.mailer.outbox[0].body, "Hello Bob, all is new. [smtp]")

    def test_use_follows_helpers_not_imported_plugins(self):
        tagged = self.load("tests.plugin_tagged")
        leaf = sys.modules["tests.plugin_leaf"]
        helper = sys.modules["tests.plugin_helper"]
        # Calling a plugin's function or helper after import must not add it to any plugin.
        tagged.register_later("after")
        helper.add_stamp("direct-helper", order=96)

        only_tagged = self.mailer.Mailer()
        only_tagged.use(tagged)
        only_tagged.send(ANN, "issue", ISSUE)
        self.assertEqual(only_tagged.outbox[0].body, "Hello Bob, all is new. [tagged] [own]")
        only_tagged.configure(transport="leaf")
        with self.assertRaises(LookupError):
            only_tagged.send(ANN, "issue", ISSUE)

        only_leaf = self.mailer.Mailer(transport="leaf")
        only_leaf.use(leaf)
        only_leaf.send(BOB, "issue", ISSUE)
        self.assertEqual(only_leaf.outbox[0].body, "Hello Bob, all is new. [leaf]")
        self.assertEqual(leaf.delivered, [BOB])

        only_helper = self.mailer.Mailer()
        only_helper.use(helper)
        only_helper.send(CY, "issue", ISSUE)
        self.assertEqual(only_helper.outbox[0].body, "Hello Bob, all is new.")

        self.mailer.send(ANN, "issue", ISSUE)
        self.assertEqual(
            self.mailer.outbox[0].body,
            "Hello Bob, all is new. [tagged] [own] [leaf] [after] [direct-helper]",
        )

    def test_use_twice_does_nothing(self):
        smtp = self.load("tests.plugin_smtp")
        bulk = self.load("tests.plugin_bulk")
        formats = self.load("plugins.formats")
        news = self.mailer.Mailer(transport="smtp")
        news.use(smtp)
        news.use(formats)
        news.use(bulk)
        news.template_filter("money")(lambda cents: f"CUSTOM:{cents}")
        # Calling use a second time must not duplicate hooks or overwrite newer transport/filter.
        news.use(smtp)
        news.use(formats)
        news.send(ANN, "receipt", RECEIPT)
        self.assertEqual(news.outbox[0].body, "Hello Ann, we received CUSTOM:1250. Thank you! [smtp]")
        self.assertEqual(bulk.delivered, [ANN])
        self.assertEqual(smtp.delivered, [])

    def test_lazy_import_and_runtime_registration(self):
        shop, news = self.shop_and_news()
        loaded = []

        @news.before_send(order=10)
        def trigger(message):
            if message.to == ANN:
                import tests.plugin_late as late  # noqa: PLC0415

                loaded.append(late)
                late.add_runtime_hook()
                self.mailer.before_send(order=99)(lambda m: setattr(m, "body", m.body + " [inline]"))

        news.send(ANN, "issue", ISSUE)
        # Current mail on `news` sees neither the lazy plugin nor the runtime hooks.
        self.assertEqual(news.outbox[0].body, "Hello Bob, all is new.")
        # Next mail on `news` gets the runtime hooks, NOT the lazily imported plugin.
        news.send(BOB, "issue", ISSUE)
        self.assertEqual(news.outbox[1].body, "Hello Bob, all is new. [runtime] [inline]")
        news.configure(transport="late")
        with self.assertRaises(LookupError):
            news.send(BOB, "issue", ISSUE)

        # Default mailer received the lazily imported plugin (including its helper hook), not runtime hooks.
        self.mailer.configure(transport="late")
        self.mailer.add_template("wrap", "{name|late}")
        self.mailer.send(ANN, "wrap", {"name": "ann"})
        self.assertEqual(self.mailer.outbox[0].body, "<ann> [late] [late-helper]")

        # Another mailer can `use` the lazily imported plugin, without the runtime hooks.
        late = loaded[0]
        shop.use(late)
        shop.configure(transport="late")
        shop.add_template("wrap", "{name|late}")
        shop.send(CY, "wrap", {"name": "cy"})
        self.assertEqual(shop.outbox[0].body, "<cy> [late] [late-helper]")
        self.assertEqual(late.delivered, [ANN, CY])

    def test_handler_that_sends_uses_the_mailer_that_runs_it(self):
        news = self.mailer.Mailer(sender="news@example.com", transport="van")
        delivered = []
        news.transport("van")(delivered.append)
        news.use(self.load("plugins.archive"))
        news.send(ANN, "issue", ISSUE)
        self.assertEqual(
            [(message.sender, message.to) for message in delivered],
            [("news@example.com", "archive@example.com"), ("news@example.com", ANN)],
        )
        self.assertEqual(delivered[1].headers["X-Archived-By"], "news@example.com")
        self.assertEqual(self.mailer.stats()["sent"], 0)

    def test_filter_in_render_uses_the_mailer_that_runs_it(self):
        news = self.mailer.Mailer(currency="USD")
        news.use(self.load("plugins.formats"))
        self.assertEqual(news.render("receipt", RECEIPT), "Hello Ann, we received 12.50 USD. Thank you!")
        self.assertEqual(self.mailer.render("receipt", RECEIPT), "Hello Ann, we received 12.50 EUR. Thank you!")

    def test_mailer_before_is_back_after_a_nested_call_and_an_error(self):
        shop, news = self.shop_and_news()
        seen = []

        def note(message=None):
            seen.append(self.mailer.get_settings()["sender"])

        @news.transport("broken")
        def broken(message):
            note()
            raise OSError("down")

        news.configure(transport="broken")

        @shop.before_send
        def tell_news(message):
            with self.assertRaises(OSError):
                news.send(BOB, "issue", ISSUE)
            note()

        shop.send(ANN, "receipt", RECEIPT)
        note()
        with self.assertRaises(OSError):
            news.send(BOB, "issue", ISSUE)
        note()
        self.assertEqual(
            seen,
            [
                "news@example.com",
                "shop@example.com",
                "no-reply@example.com",
                "news@example.com",
                "no-reply@example.com",
            ],
        )

    def test_threads_do_not_mix_up_or_wait(self):
        news = self.mailer.Mailer(sender="news@example.com")
        inside, receipt_sent = threading.Event(), threading.Event()
        notes = []

        @news.before_send
        def slow(message):
            inside.set()
            notes.append(receipt_sent.wait(1.5))
            notes.append(self.mailer.get_settings()["sender"])

        thread = threading.Thread(target=news.send, args=(BOB, "issue", ISSUE), daemon=True)
        thread.start()
        self.assertTrue(inside.wait(1.5))
        self.mailer.send(ANN, "receipt", RECEIPT)
        receipt_sent.set()
        thread.join(3)
        self.assertEqual([message.to for message in self.mailer.outbox], [ANN])
        self.assertEqual([message.to for message in news.outbox], [BOB])
        self.assertEqual(notes, [True, "news@example.com"])

    def test_same_and_cross_mailer_threads_do_not_wait(self):
        shop, news = self.shop_and_news()
        cross_barrier = threading.Barrier(2)
        same_barrier = threading.Barrier(2)
        errors = []
        restored = {}

        def run(fn):
            try:
                fn()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        @shop.before_send
        def shop_hook(message):
            if message.to == ANN:
                cross_barrier.wait(1.5)
                news.send(CY, "issue", ISSUE)
                restored["shop"] = self.mailer.get_settings()["sender"]

        @news.before_send
        def news_hook(message):
            if message.to == BOB:
                cross_barrier.wait(1.5)
                shop.send(CY, "issue", ISSUE)
                restored["news"] = self.mailer.get_settings()["sender"]

        t1 = threading.Thread(target=run, args=(lambda: shop.send(ANN, "issue", ISSUE),), daemon=True)
        t2 = threading.Thread(target=run, args=(lambda: news.send(BOB, "issue", ISSUE),), daemon=True)
        t1.start()
        t2.start()
        t1.join(2)
        t2.join(0.2)
        self.assertFalse(t1.is_alive() or t2.is_alive(), "cross-mailer sends blocked or deadlocked")
        self.assertEqual(errors, [])
        self.assertEqual(restored, {"shop": "shop@example.com", "news": "news@example.com"})

        # Two concurrent sends on the same mailer must not block each other in handlers or transport.
        shared = self.mailer.Mailer(sender="shared@example.com", transport="slow")

        @shared.transport("slow")
        def slow_transport(message):
            if message.to in (ANN, BOB):
                same_barrier.wait(1.5)
                # Calling another method while a transport runs must not block either.
                _ = shared.stats()

        t3 = threading.Thread(target=run, args=(lambda: shared.send(ANN, "issue", ISSUE),), daemon=True)
        t4 = threading.Thread(target=run, args=(lambda: shared.send(BOB, "issue", ISSUE),), daemon=True)
        t3.start()
        t4.start()
        t3.join(2.5)
        t4.join(0.2)
        self.assertFalse(t3.is_alive() or t4.is_alive(), "same-mailer sends blocked each other")
        self.assertEqual(errors, [])

        # Template filters are handlers too: concurrent `render` or `send` must not block each other.
        for mode in ("render", "send"):
            filter_barrier = threading.Barrier(2)
            filtered = self.mailer.Mailer(sender="filtered@example.com")
            filtered.add_template("gated", "{name|gate}")
            rendered = []

            @filtered.template_filter("gate")
            def gate(value, barrier=filter_barrier, target=filtered):
                barrier.wait(1.5)
                _ = target.stats()
                return value.upper()

            if mode == "render":
                fa = threading.Thread(
                    target=run, args=(lambda t=filtered, out=rendered: out.append(t.render("gated", {"name": "a"})),), daemon=True
                )
                fb = threading.Thread(
                    target=run, args=(lambda t=filtered, out=rendered: out.append(t.render("gated", {"name": "b"})),), daemon=True
                )
            else:
                fa = threading.Thread(
                    target=run, args=(lambda t=filtered: t.send(ANN, "gated", {"name": "a"}),), daemon=True
                )
                fb = threading.Thread(
                    target=run, args=(lambda t=filtered: t.send(BOB, "gated", {"name": "b"}),), daemon=True
                )
            fa.start()
            fb.start()
            fa.join(2.5)
            fb.join(0.2)
            self.assertFalse(fa.is_alive() or fb.is_alive(), f"same-mailer {mode} blocked inside a template_filter")
            self.assertEqual(errors, [])
            if mode == "render":
                self.assertEqual(sorted(rendered), ["A", "B"])
            else:
                self.assertEqual(sorted(m.body for m in filtered.outbox), ["A", "B"])

        # Concurrent batch keeps unique sequential numbers, outbox length, and stats consistent.
        def burst(prefix):
            for i in range(15):
                shared.send(f"{prefix}-{i}@example.com", "issue", ISSUE)

        workers = [threading.Thread(target=run, args=(lambda p=p: burst(p),), daemon=True) for p in ("a", "b")]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(5)
        self.assertEqual(errors, [])
        self.assertEqual(len(shared.outbox), 32)
        self.assertEqual(shared.stats()["sent"], 32)
        self.assertEqual(sorted(m.number for m in shared.outbox), list(range(1, 33)))

    def test_new_filter_counts_for_templates_used_before(self):
        news = self.mailer.Mailer()
        news.send(ANN, "receipt", RECEIPT)
        news.template_filter("money")(lambda cents: f"${cents / 100:.2f}")
        self.assertEqual(news.render("receipt", RECEIPT), "Hello Ann, we received $12.50. Thank you!")
        news.send(ANN, "receipt", RECEIPT)
        self.assertEqual(news.outbox[1].body, "Hello Ann, we received $12.50. Thank you!")

    def test_mail_on_its_way_keeps_its_handlers_and_settings(self):
        news = self.mailer.Mailer()
        used = []
        news.transport("old")(lambda message: used.append("old"))
        news.transport("new")(lambda message: used.append("new"))
        news.configure(transport="old")

        def sign(message):
            message.body += " Bye!"

        @news.before_send
        def change(message):
            if message.to == ANN:
                news.before_send(sign)
                news.configure(transport="new")

        news.send(ANN, "issue", ISSUE)
        news.send(BOB, "issue", ISSUE)
        self.assertEqual(used, ["old", "new"])
        self.assertEqual(
            [message.body for message in news.outbox],
            ["Hello Bob, all is new.", "Hello Bob, all is new. Bye!"],
        )

    def test_in_flight_send_and_render_keep_their_snapshot(self):
        smtp = self.load("tests.plugin_smtp")
        # Direct `render` keeps template text and filter functions it started with; nested `render` sees new ones.
        preview = self.mailer.Mailer()
        preview.add_template("pair", "{a|first}-{b|second}")
        preview.template_filter("second")(lambda v: f"OLD({v})")
        nested_renders = []

        @preview.template_filter("first")
        def swap_during_render(value):
            if value == "go":
                preview.template_filter("second")(lambda v: f"NEW({v})")
                preview.add_template("pair", "REPLACED:{b|second}")
                nested_renders.append(preview.render("pair", {"a": "no", "b": "x"}))
            return value

        self.assertEqual(preview.render("pair", {"a": "go", "b": "x"}), "go-OLD(x)")
        self.assertEqual(nested_renders, ["REPLACED:NEW(x)"])
        self.assertEqual(preview.render("pair", {"a": "go", "b": "x"}), "REPLACED:NEW(x)")

        # `send` keeps sender, headers, template, filters, before_send hooks, transport function (same name),
        # and is not stopped if opted out mid-flight; nested `send` sees every change immediately.
        news = self.mailer.Mailer(sender="old@example.com", transport="chan", headers={"X-V": "1"})
        delivered = []
        news.transport("chan")(lambda m: delivered.append(("old", m.to)))
        news.add_template("pair", "{a|first}-{b|second}")
        news.template_filter("second")(lambda v: f"OLD({v})")
        nested_results = []

        @news.template_filter("first")
        def swap_in_send_filter(value):
            if value == "go":
                self.mailer.template_filter("second")(lambda v: f"NEW({v})")
                self.mailer.add_template("pair", "REPLACED:{b|second}")
                self.mailer.configure(sender="new@example.com", headers={"X-V": "2", "X-New": "y"})
                self.mailer.before_send(order=90)(lambda m: setattr(m, "body", m.body + " [extra]"))
                self.mailer.transport("chan")(lambda m: delivered.append(("new", m.to)))
                self.mailer.opt_out(ANN)
                news.use(smtp)
                nested_results.append(self.mailer.send(BOB, "pair", {"a": "no", "b": "x"}))
                nested_results.append(self.mailer.send(ANN, "pair", {"a": "no", "b": "x"}))
            return value

        self.assertEqual(news.send(ANN, "pair", {"a": "go", "b": "x"}), "sent")
        self.assertEqual(nested_results, ["sent", "opted_out"])
        self.assertEqual(delivered, [("new", BOB), ("old", ANN)])
        nested_msg, outer_msg = news.outbox
        self.assertEqual(nested_msg.sender, "new@example.com")
        self.assertEqual(nested_msg.headers, {"X-Mailer": "mailer", "X-V": "2", "X-New": "y"})
        self.assertEqual(nested_msg.body, "REPLACED:NEW(x) [smtp] [extra]")
        self.assertEqual(outer_msg.sender, "old@example.com")
        self.assertEqual(outer_msg.headers, {"X-Mailer": "mailer", "X-V": "1"})
        self.assertEqual(outer_msg.body, "go-OLD(x)")
        self.assertEqual(news.send(ANN, "pair", {"a": "no", "b": "x"}), "opted_out")

        # Same-name transport replacement inside `before_send` also leaves the outer mail on the old function.
        shop = self.mailer.Mailer(transport="chan")
        shop_delivered = []
        shop.transport("chan")(lambda m: shop_delivered.append(("old", m.to)))

        @shop.before_send
        def replace_transport(message):
            if message.to == ANN:
                self.mailer.transport("chan")(lambda m: shop_delivered.append(("new", m.to)))
                self.mailer.opt_out(ANN)
                self.mailer.send(BOB, "issue", ISSUE)

        self.assertEqual(shop.send(ANN, "issue", ISSUE), "sent")
        self.assertEqual(shop_delivered, [("new", BOB), ("old", ANN)])

    def test_missing_transport_checked_after_before_send(self):
        news = self.mailer.Mailer(transport="missing")
        hooks_ran = []
        late_delivered = []

        @news.before_send
        def gate(message):
            hooks_ran.append(message.to)
            if message.to == BOB:
                return False
            if message.to == ANN:
                # Registering the missing transport during `before_send` is too late for this mail.
                self.mailer.transport("missing")(lambda m: late_delivered.append(m.to))
            return None

        self.assertEqual(news.send(BOB, "issue", ISSUE), "stopped")
        self.assertEqual(hooks_ran, [BOB])
        self.assertEqual(news.stats(), {"sent": 0, "opted_out": 0, "stopped": 1, "failed": 0})

        with self.assertRaises(LookupError):
            news.send(ANN, "issue", ISSUE)
        self.assertEqual(hooks_ran, [BOB, ANN])
        self.assertEqual(late_delivered, [])
        self.assertEqual(news.stats(), {"sent": 0, "opted_out": 0, "stopped": 1, "failed": 1})
        self.assertEqual(news.outbox, [])

        # The next mail sees the transport registered above.
        self.assertEqual(news.send(CY, "issue", ISSUE), "sent")
        self.assertEqual(late_delivered, [CY])


class PackageTests(Base):
    def test_archive_plugin_works_as_before(self):
        self.load("plugins.archive")
        self.mailer.before_send(lambda message: setattr(message, "body", message.body + " Bye!"))
        self.assertEqual(self.mailer.send(ANN, "issue", ISSUE), "sent")
        self.assertEqual(
            [(message.to, message.body) for message in self.mailer.outbox],
            [
                ("archive@example.com", f"To {ANN}: Hello Bob, all is new. Bye! Bye!"),
                (ANN, "Hello Bob, all is new. Bye!"),
            ],
        )
        self.assertEqual(self.mailer.outbox[1].headers["X-Archived-By"], "no-reply@example.com")

    def test_names_imported_early_work_after_a_reset(self):
        send, stats, outbox = self.mailer.send, self.mailer.stats, self.mailer.outbox
        mails_to = self.load("shop.support").mails_to
        send(ANN, "issue", ISSUE)
        self.assertEqual(mails_to(ANN), ["Hello Bob, all is new."])
        self.mailer.reset_for_tests()
        self.assertEqual((mails_to(ANN), stats()["sent"]), ([], 0))
        send(ANN, "receipt", RECEIPT)
        self.assertEqual(mails_to(ANN), ["Hello Ann, we received 12.50. Thank you!"])
        self.assertEqual((len(outbox), len(self.mailer.outbox), stats()["sent"]), (1, 1, 1))

    def test_reset_makes_only_the_default_mailer_new(self):
        smtp = self.load("tests.plugin_smtp")
        news = self.mailer.Mailer(sender="news@example.com", headers={"List-Id": "news"})
        for mailer in (news, self.mailer):
            mailer.configure(headers={"X-Before": "yes"})
            mailer.add_template("issue", "Changed for {name}")
            mailer.opt_out(BOB)
            mailer.send(ANN, "issue", ISSUE)
        self.mailer.reset_for_tests()
        self.assertEqual(self.mailer.send(BOB, "issue", ISSUE), "sent")
        message = self.mailer.outbox[0]
        self.assertEqual((message.number, message.sender), (1, "no-reply@example.com"))
        self.assertEqual(message.headers, {"X-Mailer": "mailer"})
        # The plugin is still there, for the default mailer and for new ones.
        self.assertEqual(message.body, "Hello Bob, all is new. [smtp]")
        shop = self.mailer.Mailer()
        shop.use(smtp)
        shop.send(BOB, "issue", ISSUE)
        self.assertEqual(shop.outbox[0].body, "Hello Bob, all is new. [smtp]")
        # The other mailer did not change.
        self.assertEqual(news.send(BOB, "issue", ISSUE), "opted_out")
        news.send(ANN, "issue", ISSUE)
        self.assertEqual([message.number for message in news.outbox], [1, 2])
        self.assertEqual(news.outbox[1].body, "Changed for Bob")
        self.assertEqual(news.outbox[1].headers, {"X-Mailer": "mailer", "List-Id": "news", "X-Before": "yes"})

        # Calling reset_for_tests() inside a handler of `news` still resets only the default mailer,
        # and the default mailer reads MAIL_FROM lazily again after the reset.
        os.environ["MAIL_FROM"] = "during-reset@example.com"

        @news.before_send
        def reset_inside_news(msg):
            if msg.to == CY:
                self.mailer.reset_for_tests()

        news.send(CY, "issue", ISSUE)
        self.assertEqual(len(self.mailer.outbox), 0)
        self.assertEqual(self.mailer.stats()["sent"], 0)
        self.assertEqual(len(news.outbox), 3)
        self.assertEqual(news.get_settings()["sender"], "news@example.com")
        self.assertEqual(news.send(BOB, "issue", ISSUE), "opted_out")
        os.environ["MAIL_FROM"] = "after-reset@example.com"
        self.mailer.send(ANN, "issue", ISSUE)
        self.assertEqual(self.mailer.outbox[0].sender, "after-reset@example.com")
        self.assertEqual(self.mailer.outbox[0].body, "Hello Bob, all is new. [smtp]")

    def test_callers_take_a_mailer(self):
        mails = self.load("shop.mails")
        shop, news = self.shop_and_news()
        order = {"email": ANN, "name": "Ann", "total": 1250}
        issue, readers = {"list": "news", "text": "hi."}, [{"email": BOB, "name": "Bob"}]
        self.assertEqual(mails.send_receipt(order, news), "sent")
        self.assertEqual(mails.send_issue(issue, readers, mailer=news), 1)
        self.assertEqual([message.to for message in news.outbox], [ANN, BOB])
        self.assertEqual(self.mailer.stats()["sent"], 0)
        self.assertEqual(mails.send_receipt(order), "sent")
        self.assertEqual(mails.send_issue(issue, readers), 1)
        self.assertEqual([message.to for message in self.mailer.outbox], [ANN, BOB])

        # Inside a handler of `news`, omitting `mailer` routes to `news`, passing `shop` routes to `shop`.
        seen_after = []

        @news.before_send
        def follow_up(message):
            if message.to == CY:
                mails.send_receipt({"email": "r1@example.com", "name": "R1", "total": 100})
                mails.send_receipt({"email": "r2@example.com", "name": "R2", "total": 200}, shop)
                seen_after.append(self.mailer.get_settings()["sender"])

        news.send(CY, "issue", ISSUE)
        self.assertEqual(seen_after, ["news@example.com"])
        self.assertEqual([m.to for m in shop.outbox], ["r2@example.com"])
        self.assertIn("r1@example.com", [m.to for m in news.outbox])
        self.assertNotIn("r1@example.com", [m.to for m in self.mailer.outbox])

    def test_reset_during_in_flight_send_keeps_new_state_clean(self):
        saved_outbox = self.mailer.outbox
        # 1. Reset during a template filter must not steal post-reset mail number 1.
        self.mailer.add_template("trig", "Hi {name|boom}")
        observed_numbers = []

        @self.mailer.template_filter("boom")
        def boom(value):
            if value == "reset-now":
                self.mailer.reset_for_tests()
            return value

        @self.mailer.before_send
        def record_num(message):
            observed_numbers.append((message.to, message.number))

        self.assertEqual(self.mailer.send(ANN, "issue", ISSUE), "sent")  # pre-reset #1
        self.assertEqual(self.mailer.send(BOB, "trig", {"name": "reset-now"}), "sent")  # reset mid-render
        self.assertIs(self.mailer.outbox, saved_outbox)
        self.assertEqual(self.mailer.outbox, [])
        self.assertEqual(self.mailer.stats(), {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0})
        self.assertEqual(len(observed_numbers), 2)
        self.assertEqual(observed_numbers[0], (ANN, 1))
        self.assertEqual(observed_numbers[1][0], BOB)
        self.assertEqual(self.mailer.send(CY, "issue", ISSUE), "sent")
        self.assertEqual(self.mailer.outbox[0].number, 1)

        # 2. Reset inside `before_send` followed by a nested post-reset `send`, a stop, and a failure.
        mode = {"action": None}
        self.mailer.transport("maybe_fail")(
            lambda m: (_ for _ in ()).throw(OSError("down")) if mode["action"] == "fail" and m.to == ANN else None
        )

        @self.mailer.before_send
        def intercept(message):
            if message.to == ANN and mode["action"] is not None:
                action = mode["action"]
                self.mailer.reset_for_tests()
                if action == "nested":
                    self.assertEqual(self.mailer.send(BOB, "issue", ISSUE), "sent")
                elif action == "stop":
                    return False
            return None

        mode["action"] = "nested"
        self.assertEqual(self.mailer.send(ANN, "issue", ISSUE), "sent")
        self.assertEqual([(m.to, m.number) for m in self.mailer.outbox], [(BOB, 1)])
        self.assertEqual(self.mailer.stats(), {"sent": 1, "opted_out": 0, "stopped": 0, "failed": 0})

        mode["action"] = "stop"
        self.assertEqual(self.mailer.send(ANN, "issue", ISSUE), "stopped")
        self.assertEqual(self.mailer.outbox, [])
        self.assertEqual(self.mailer.stats(), {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0})

        mode["action"] = "fail"
        self.mailer.configure(transport="maybe_fail")
        with self.assertRaises(OSError):
            self.mailer.send(ANN, "issue", ISSUE)
        self.assertEqual(self.mailer.outbox, [])
        self.assertEqual(self.mailer.stats(), {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0})

        # 3. Reset from another thread while a transport is blocked; a separate `news` mailer stays unaffected.
        mode["action"] = None
        in_transport, release = threading.Event(), threading.Event()
        delivered = []
        results = []
        released = {}

        @self.mailer.transport("slow")
        def slow(message):
            delivered.append(message.to)
            in_transport.set()
            released["def"] = release.wait(1.5)

        self.mailer.configure(transport="slow")
        news = self.mailer.Mailer(sender="news@example.com")
        news_in, news_release = threading.Event(), threading.Event()

        @news.before_send
        def hold_news(message):
            news_in.set()
            released["news"] = news_release.wait(1.5)

        t_def = threading.Thread(target=lambda: results.append(("def", self.mailer.send(ANN, "issue", ISSUE))), daemon=True)
        t_news = threading.Thread(target=lambda: results.append(("news", news.send(CY, "issue", ISSUE))), daemon=True)
        t_def.start()
        t_news.start()
        try:
            self.assertTrue(in_transport.wait(1.5))
            self.assertTrue(news_in.wait(1.5))
            self.mailer.reset_for_tests()
            self.assertEqual(self.mailer.send(BOB, "issue", ISSUE), "sent")
        finally:
            release.set()
            news_release.set()
        t_def.join(2)
        t_news.join(2)
        self.assertFalse(t_def.is_alive() or t_news.is_alive(), "in-flight sends did not finish after release")
        self.assertEqual(released, {"def": True, "news": True})
        self.assertEqual(sorted(results), [("def", "sent"), ("news", "sent")])
        self.assertEqual(delivered, [ANN])
        self.assertEqual([(m.to, m.number) for m in self.mailer.outbox], [(BOB, 1)])
        self.assertEqual(self.mailer.stats(), {"sent": 1, "opted_out": 0, "stopped": 0, "failed": 0})
        self.assertEqual([(m.to, m.number) for m in news.outbox], [(CY, 1)])
        self.assertEqual(news.stats(), {"sent": 1, "opted_out": 0, "stopped": 0, "failed": 0})


class ChildMailerTests(Base):
    def test_child_inherits_live_and_overrides_without_shadowing(self):
        formats = self.load("plugins.formats")
        archive = self.load("plugins.archive")
        root = self.mailer.Mailer(sender="root@example.com")
        mid = root.child(currency="USD")
        leaf = mid.child(sender="leaf@example.com", headers={"X-Leaf": "1"})
        sibling = mid.child()
        plain_child = root.child()
        with self.assertRaises(TypeError):
            root.child(not_a_setting=1)

        # Updating root's defaults, built-in templates, and built-in handlers after child creation
        # must show up live (not be shadowed by copied defaults).
        root_delivered = []
        root.configure(headers={"X-Mailer": "shop-v2", "X-Root": "r"})
        root.add_template("receipt", "Paid {total|money} by {name}")
        root.transport("dry_run")(lambda m: root_delivered.append((m.sender, m.to)))
        root.use(formats)
        root.use(archive)

        # Inherited hook calling package-level `before_send` must attach to the running child, not root.
        @root.before_send(order=10)
        def attach_once(message):
            if message.to == ANN:
                self.mailer.before_send(order=95)(lambda m: setattr(m, "body", m.body + " [child-hook]"))

        self.assertEqual(leaf.send(ANN, "receipt", RECEIPT), "sent")
        self.assertEqual(leaf.outbox[0].to, "archive@example.com")
        self.assertEqual(leaf.outbox[1].to, ANN)
        self.assertEqual(leaf.outbox[1].sender, "leaf@example.com")
        self.assertEqual(leaf.outbox[1].body, "Paid 12.50 USD by Ann")
        self.assertEqual(
            leaf.outbox[1].headers,
            {"X-Mailer": "shop-v2", "X-Root": "r", "X-Leaf": "1", "X-Archived-By": "leaf@example.com"},
        )
        self.assertEqual(root.outbox, [])
        self.assertEqual(mid.outbox, [])
        self.assertEqual(root.stats()["sent"], 0)
        self.assertEqual(leaf.stats()["sent"], 2)
        self.assertEqual([m.number for m in leaf.outbox], [2, 1])
        self.assertEqual(
            root_delivered,
            [("leaf@example.com", "archive@example.com"), ("leaf@example.com", ANN)],
        )

        # `[child-hook]` runs on `leaf`'s next mail, NOT on `root` or `sibling`.
        leaf.send(BOB, "issue", ISSUE)
        root.send(BOB, "issue", ISSUE)
        sibling.send(BOB, "issue", ISSUE)
        self.assertTrue(leaf.outbox[-1].body.endswith(" [child-hook]"))
        self.assertFalse(root.outbox[-1].body.endswith(" [child-hook]"))
        self.assertFalse(sibling.outbox[-1].body.endswith(" [child-hook]"))

        # `mid` overriding template/filter beats `root` for `leaf` too; `leaf` overriding beats `mid`.
        mid.add_template("receipt", "Mid {total|money}")
        self.assertEqual(leaf.render("receipt", RECEIPT), "Mid 12.50 USD")
        leaf.template_filter("money")(lambda c: f"{c}c")
        self.assertEqual(leaf.render("receipt", RECEIPT), "Mid 1250c")
        self.assertEqual(mid.render("receipt", RECEIPT), "Mid 12.50 USD")

        # Opt-outs propagate downward (including later ones), never upward or sideways.
        leaf.opt_out(ANN)
        self.assertEqual(leaf.send(ANN, "issue", ISSUE), "opted_out")
        self.assertEqual(mid.send(ANN, "issue", ISSUE), "sent")
        self.assertEqual(sibling.send(ANN, "issue", ISSUE), "sent")
        root.opt_out(CY)
        self.assertEqual(leaf.send(CY, "issue", ISSUE), "opted_out")
        self.assertEqual(mid.send(CY, "issue", ISSUE), "opted_out")
        self.assertEqual(root.stats()["opted_out"], 0)
        self.assertEqual(leaf.stats()["opted_out"], 2)

        # Updating `currency` and `transport` on an ancestor after creating children shows up live.
        alt_delivered = []
        root.transport("alt")(lambda m: alt_delivered.append(m.to))
        root.configure(currency="GBP", transport="alt")
        self.assertEqual(plain_child.get_settings()["currency"], "GBP")
        self.assertEqual(plain_child.render("receipt", RECEIPT), "Paid 12.50 GBP by Ann")
        self.assertEqual(mid.get_settings()["currency"], "USD")
        self.assertEqual(leaf.get_settings()["currency"], "USD")
        self.assertEqual(leaf.get_settings()["transport"], "alt")
        self.assertEqual(leaf.send(BOB, "issue", ISSUE), "sent")
        self.assertEqual(alt_delivered, ["archive@example.com", BOB])
        mid.configure(transport="dry_run")
        self.assertEqual(leaf.get_settings()["transport"], "dry_run")
        self.assertEqual(plain_child.get_settings()["transport"], "alt")

    def test_child_mail_from_resolves_on_root_when_needed(self):
        os.environ["MAIL_FROM"] = "before@example.com"
        root = self.mailer.Mailer()
        child = root.child()
        leaf = child.child()
        root.opt_out(CY)
        # Opted-out send on a descendant (from ancestor opt-out) does not read root's MAIL_FROM.
        self.assertEqual(leaf.send(CY, "issue", ISSUE), "opted_out")

        os.environ["MAIL_FROM"] = "resolved@example.com"
        self.assertEqual(leaf.send(ANN, "issue", ISSUE), "sent")
        self.assertEqual(leaf.outbox[0].sender, "resolved@example.com")
        os.environ["MAIL_FROM"] = "later@example.com"
        self.assertEqual(root.get_settings()["sender"], "resolved@example.com")
        self.assertEqual(child.get_settings()["sender"], "resolved@example.com")

        # Setting sender on root updates child and grandchild (until one sets its own).
        root.configure(sender="root-new@example.com")
        self.assertEqual(child.get_settings()["sender"], "root-new@example.com")
        self.assertEqual(leaf.get_settings()["sender"], "root-new@example.com")
        child.configure(sender="child-own@example.com")
        root.configure(sender="root-v3@example.com")
        self.assertEqual(child.get_settings()["sender"], "child-own@example.com")
        self.assertEqual(leaf.get_settings()["sender"], "child-own@example.com")

        # A child with its own (or closer ancestor's) sender never reads the root's MAIL_FROM.
        os.environ["MAIL_FROM"] = "should-not-read@example.com"
        root2 = self.mailer.Mailer()
        mid2 = root2.child(sender="mid@example.com")
        leaf2 = mid2.child()
        self.assertEqual(leaf2.get_settings()["sender"], "mid@example.com")
        self.assertEqual(leaf2.send(ANN, "issue", ISSUE), "sent")
        self.assertEqual(leaf2.outbox[0].sender, "mid@example.com")
        os.environ["MAIL_FROM"] = "root2-final@example.com"
        self.assertEqual(root2.get_settings()["sender"], "root2-final@example.com")

    def test_child_hook_order_and_plugin_dedup(self):
        smtp = self.load("tests.plugin_smtp")  # transport("smtp"), before_send(order=50) " [smtp]"
        bulk = self.load("tests.plugin_bulk")  # transport("smtp")

        # Equal order: ancestor before child, registration order within each mailer; direct hooks stay separate.
        parent = self.mailer.Mailer()
        child = parent.child()
        same = lambda m: setattr(m, "body", m.body + " [same]")  # noqa: E731
        parent.before_send(order=10)(lambda m: setattr(m, "body", m.body + " [p1]"))
        parent.before_send(order=10)(same)
        child.before_send(order=10)(lambda m: setattr(m, "body", m.body + " [c1]"))
        child.before_send(order=10)(same)
        child.before_send(order=5)(lambda m: setattr(m, "body", m.body + " [c0]"))
        child.send(ANN, "issue", ISSUE)
        self.assertEqual(child.outbox[0].body, "Hello Bob, all is new. [c0] [p1] [same] [c1] [same]")

        # Case A: parent used `smtp` first -> child.use(smtp) is a no-op, so parent.use(bulk) shows through.
        p1 = self.mailer.Mailer(transport="smtp")
        p1.use(smtp)
        c1 = p1.child()
        c1.use(smtp)
        p1.use(bulk)
        c1.send(ANN, "issue", ISSUE)
        self.assertEqual(c1.outbox[0].body, "Hello Bob, all is new. [smtp]")
        self.assertEqual(bulk.delivered, [ANN])
        self.assertEqual(smtp.delivered, [])

        # Grandchild also treats an ancestor's already-used plugin as a no-op.
        g1 = c1.child()
        g1.use(smtp)
        g1.send(BOB, "issue", ISSUE)
        self.assertEqual(g1.outbox[0].body, "Hello Bob, all is new. [smtp]")
        self.assertEqual(bulk.delivered, [ANN, BOB])

        # Case B: child used `smtp` first (and customized transport), then parent calls `use(smtp)`.
        # `stamp` (order=50) runs once in the ancestor's position, and child's transport still wins.
        p2 = self.mailer.Mailer(transport="smtp")
        p2.before_send(order=50)(lambda m: setattr(m, "body", m.body + " [p50]"))
        c2 = p2.child()
        c2.before_send(order=50)(lambda m: setattr(m, "body", m.body + " [c50-a]"))
        c2.use(smtp)
        c2.before_send(order=50)(lambda m: setattr(m, "body", m.body + " [c50-b]"))
        custom = []
        c2.transport("smtp")(lambda m: custom.append(m.to))
        p2.use(smtp)
        c2.send(CY, "issue", ISSUE)
        self.assertEqual(c2.outbox[0].body, "Hello Bob, all is new. [p50] [smtp] [c50-a] [c50-b]")
        self.assertEqual(custom, [CY])

        # Case C: child used `smtp`, then parent used `bulk` -> child's `smtp` still wins over parent's `bulk`.
        p3 = self.mailer.Mailer(transport="smtp")
        c3 = p3.child()
        c3.use(smtp)
        p3.use(bulk)
        c3.send(CY, "issue", ISSUE)
        self.assertEqual(smtp.delivered, [CY])

    def test_child_snapshot_concurrency_and_copy(self):
        smtp = self.load("tests.plugin_smtp")
        bulk = self.load("tests.plugin_bulk")
        formats = self.load("plugins.formats")

        # 1. Ancestor edits during a child's `send` do not affect the outer call; nested call sees them.
        parent = self.mailer.Mailer(sender="old@example.com", transport="chan", headers={"X-P": "1"})
        delivered = []
        parent.transport("chan")(lambda m: delivered.append(("old", m.to)))
        parent.add_template("pair", "{a|first}-{b|second}")
        parent.template_filter("second")(lambda v: f"OLD({v})")
        child = parent.child(headers={"X-C": "1"})
        nested = []

        @child.template_filter("first")
        def mutate_parent(value):
            if value == "go":
                parent.configure(sender="new@example.com", headers={"X-P": "2", "X-New": "y"})
                parent.template_filter("second")(lambda v: f"NEW({v})")
                parent.add_template("pair", "REPLACED:{b|second}")
                parent.transport("chan")(lambda m: delivered.append(("new", m.to)))
                parent.before_send(order=90)(lambda m: setattr(m, "body", m.body + " [p-new]"))
                parent.opt_out(ANN)
                nested.append(child.send(BOB, "pair", {"a": "no", "b": "x"}))
                nested.append(child.send(ANN, "pair", {"a": "no", "b": "x"}))
            return value

        self.assertEqual(child.send(ANN, "pair", {"a": "go", "b": "x"}), "sent")
        self.assertEqual(nested, ["sent", "opted_out"])
        self.assertEqual(delivered, [("new", BOB), ("old", ANN)])
        nested_msg, outer_msg = child.outbox
        self.assertEqual(outer_msg.sender, "old@example.com")
        self.assertEqual(outer_msg.headers, {"X-Mailer": "mailer", "X-P": "1", "X-C": "1"})
        self.assertEqual(outer_msg.body, "go-OLD(x)")
        self.assertEqual(nested_msg.sender, "new@example.com")
        self.assertEqual(nested_msg.headers, {"X-Mailer": "mailer", "X-P": "2", "X-New": "y", "X-C": "1"})
        self.assertEqual(nested_msg.body, "REPLACED:NEW(x) [p-new]")

        # Missing transport registered on parent during child's `before_send` is too late for outer call.
        p_miss = self.mailer.Mailer(transport="soon")
        c_miss = p_miss.child()
        late = []

        @c_miss.before_send
        def register_on_parent(message):
            if message.to == ANN:
                p_miss.transport("soon")(lambda m: late.append(m.to))

        with self.assertRaises(LookupError):
            c_miss.send(ANN, "issue", ISSUE)
        self.assertEqual(late, [])
        self.assertEqual(c_miss.stats()["failed"], 1)
        self.assertEqual(c_miss.send(BOB, "issue", ISSUE), "sent")
        self.assertEqual(late, [BOB])

        # Ancestor edits during a child's `render` do not affect the outer call; nested `render` sees them.
        rp = self.mailer.Mailer()
        rp.add_template("pair", "{a|first}-{b|second}")
        rp.template_filter("second")(lambda v: f"OLD({v})")
        rc = rp.child()
        nested_renders = []

        @rc.template_filter("first")
        def mutate_parent_in_render(value):
            if value == "go":
                rp.template_filter("second")(lambda v: f"NEW({v})")
                rp.add_template("pair", "REPLACED:{b|second}")
                nested_renders.append(rc.render("pair", {"a": "no", "b": "x"}))
            return value

        self.assertEqual(rc.render("pair", {"a": "go", "b": "x"}), "go-OLD(x)")
        self.assertEqual(nested_renders, ["REPLACED:NEW(x)"])
        self.assertEqual(rc.render("pair", {"a": "go", "b": "x"}), "REPLACED:NEW(x)")

        # 2. Concurrent parent <-> child cross-calls never deadlock and keep each thread's active mailer.
        p_conc = self.mailer.Mailer(sender="p@example.com")
        c_conc = p_conc.child(sender="c@example.com")
        barrier = threading.Barrier(2)
        errors = []
        seen = {}

        def run(fn):
            try:
                fn()
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        @p_conc.before_send
        def cross(message):
            if message.to == ANN and self.mailer.get_settings()["sender"] == "p@example.com":
                barrier.wait(1.5)
                c_conc.send(CY, "issue", ISSUE)
                seen["p"] = self.mailer.get_settings()["sender"]
            elif message.to == BOB and self.mailer.get_settings()["sender"] == "c@example.com":
                barrier.wait(1.5)
                p_conc.send(CY, "issue", ISSUE)
                seen["c"] = self.mailer.get_settings()["sender"]

        t1 = threading.Thread(target=run, args=(lambda: p_conc.send(ANN, "issue", ISSUE),), daemon=True)
        t2 = threading.Thread(target=run, args=(lambda: c_conc.send(BOB, "issue", ISSUE),), daemon=True)
        t1.start()
        t2.start()
        t1.join(2)
        t2.join(0.2)
        self.assertFalse(t1.is_alive() or t2.is_alive(), "parent/child cross-calls deadlocked")
        self.assertEqual(errors, [])
        self.assertEqual(seen, {"p": "p@example.com", "c": "c@example.com"})

        # 3. `copy()` on a child produces a standalone flattened mailer with collapsed hooks and lazy MAIL_FROM.
        os.environ["MAIL_FROM"] = "before-snap@example.com"
        base = self.mailer.Mailer(headers={"X-Base": "1", "X-Shared": "base", "X-Drop": "bye"})
        base.opt_out(ANN)
        sub = base.child(headers={"X-Shared": "sub", "X-Drop": None}, transport="smtp")
        sub.use(smtp)
        sub.use(bulk)
        base.use(smtp)  # duplicated on `base` and `sub`; `copy()` must collapse `[smtp]` to once.
        base.use(formats)  # ancestor-only plugin; `copy()` must record it as already used.
        sub.template_filter("money")(lambda cents: f"SUB:{cents}")
        snap = sub.copy(currency="USD", headers={"X-Snap": "1"})

        # Mutate `base` and `sub` heavily after `copy()`; `snap` is untouched.
        os.environ["MAIL_FROM"] = "base-sender@example.com"
        base.configure(headers={"X-Base": "999"})
        base.add_template("issue", "CHANGED {name}")
        base.opt_out(BOB)
        sub.configure(headers={"X-Shared": "999"})
        self.assertEqual(base.get_settings()["sender"], "base-sender@example.com")

        os.environ["MAIL_FROM"] = "snap-sender@example.com"
        snap.use(smtp)  # already used on `base`/`sub` -> no-op (`bulk` stays, `[smtp]` still once).
        snap.use(formats)  # already used on `base` only -> no-op (`sub`'s `money` filter stays).
        self.assertEqual(snap.render("receipt", RECEIPT), "Hello Ann, we received SUB:1250. Thank you!")
        self.assertEqual(snap.outbox, [])
        self.assertEqual(snap.stats(), {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0})
        self.assertEqual(snap.send(ANN, "issue", ISSUE), "opted_out")
        self.assertEqual(snap.send(BOB, "issue", ISSUE), "sent")
        msg = snap.outbox[0]
        self.assertEqual(msg.number, 1)
        self.assertEqual(msg.sender, "snap-sender@example.com")
        self.assertEqual(msg.headers, {"X-Mailer": "mailer", "X-Base": "1", "X-Shared": "sub", "X-Snap": "1"})
        self.assertEqual(msg.body, "Hello Bob, all is new. [smtp]")
        self.assertEqual(bulk.delivered, [BOB])
        self.assertEqual(smtp.delivered, [])

        # Once `base` has resolved its sender, a later `sub.copy()` inherits it.
        os.environ["MAIL_FROM"] = "after-base-resolved@example.com"
        snap2 = sub.copy()
        self.assertEqual(snap2.get_settings()["sender"], "base-sender@example.com")
