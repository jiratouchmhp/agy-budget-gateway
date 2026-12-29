import json
import tempfile
import unittest
from pathlib import Path

from ciselect import ConfigError, load_config, parse_changes, select_jobs

ROOT = Path(__file__).resolve().parent.parent


def load(text):
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder) / "ci.toml"
        file.write_text(text, encoding="utf-8")
        return load_config(str(file))


def diff(*entries):
    """What git would write. An entry is the name of a changed file, or a status with its names."""
    fields = [field for entry in entries for field in (("M", entry) if isinstance(entry, str) else entry)]
    return parse_changes("".join(field + "\0" for field in fields))


def jobs(config, *entries, on_main=False):
    """The picked jobs as a set. One test of its own looks at the order."""
    return set(select_jobs(config, diff(*entries), on_main=on_main))


class PatternTests(unittest.TestCase):
    def check(self, patterns, listed, not_listed):
        for name in listed + not_listed:
            # The other job knows every file, so none of them counts as forgotten.
            config = load(
                f"[jobs.wanted]\npaths = {json.dumps(patterns)}\n[jobs.other]\npaths = [{json.dumps(name)}]\n"
            )
            with self.subTest(patterns=patterns, name=name):
                self.assertEqual("wanted" in jobs(config, name), name in listed)

    def test_stars(self):
        self.check(["api/*.py"], ["api/app.py", "api/.py"], ["api/routes/users.py", "api/app.pyc", "old/api/app.py"])
        self.check(["*.lock"], ["yarn.lock"], ["web/yarn.lock"])
        self.check(["docs/**/*.md"], ["docs/a.md", "docs/x/a.md", "docs/x/y/a.md"], ["docs/x/a.txt", "a.md"])
        self.check(["docs/**/a.md"], ["docs/a.md", "docs/x/a.md"], ["docs/xa.md", "docs/x/ya.md"])
        self.check(["**/tests/**"], ["tests/a.py", "libs/tests/x/a.py"], ["libs/contests/a.py", "libs/tests.py"])
        self.check(["docs/**"], ["docs/a", "docs/x/.y/a"], ["docs-old/a", "old/docs/a"])

    def test_other_characters_stand_for_themselves(self):
        self.check(["app/[orderId]/*"], ["app/[orderId]/page.tsx"], ["app/o/page.tsx"])
        self.check(["app/(shop)/a+b.ts"], ["app/(shop)/a+b.ts"], ["app/shop/a+b.ts", "app/(shop)/aab.ts"])
        self.check(["v1.0/*"], ["v1.0/notes"], ["v1x0/notes"])
        self.check(["docs/faq?.md"], ["docs/faq?.md"], ["docs/faq1.md", "docs/faq.md"])
        self.check(["docs/{a,b}.md"], ["docs/{a,b}.md"], ["docs/a.md", "docs/b.md"])

    def test_last_matching_pattern_decides(self):
        self.check(
            ["docs/**", "!docs/old/**", "docs/old/index.md"],
            ["docs/a.md", "docs/old/index.md"],
            ["docs/old/a.md", "docs/old/x/index.md"],
        )
        self.check(["!docs/old/**", "docs/**"], ["docs/a.md", "docs/old/a.md"], [])


class ChangeTests(unittest.TestCase):
    def setUp(self):
        self.config = load(
            """
            [packages.api]
            paths = ["api/**"]
            [packages.billing]
            paths = ["billing/**"]

            [jobs.api]
            packages = ["api"]
            [jobs.billing]
            packages = ["billing"]
            [jobs.guide]
            paths = ["guide/**"]
            """
        )

    def test_deleted_and_renamed_files(self):
        self.assertEqual(jobs(self.config, ("D", "api/tax.py")), {"api"})
        moved = ("R087", "api/tax.py", "billing/tax.py")
        self.assertEqual(jobs(self.config, moved), {"api", "billing"})
        self.assertEqual(jobs(self.config, moved, "guide/tax.md"), {"api", "billing", "guide"})

    def test_copied_files(self):
        copied = ("C100", "api/tax.py", "billing/tax.py")
        self.assertEqual(jobs(self.config, copied), {"billing"})
        self.assertEqual(jobs(self.config, copied, "guide/tax.md"), {"billing", "guide"})

    def test_unusual_names(self):
        for name in ("guide/a b.md", "guide/ a", "guide/a\t'b' \"c\" ", "guide/two\nlines/a.md", "guide/Größe.md"):
            with self.subTest(name=name):
                self.assertEqual(jobs(self.config, name), {"guide"})
                self.assertEqual(jobs(self.config, name, "api/tax.py"), {"guide", "api"})


class FileTests(unittest.TestCase):
    def setUp(self):
        self.config = load(
            """
            ignore = ["**/*.md", "!guide/**"]
            run_all = ["build/**", "api/lock.json", "guide/deps.json"]
            tests = ["**/tests/**"]

            [packages.api]
            paths = ["api/**", "!api/old/**", "shared/**"]
            [packages.web]
            paths = ["web/**", "shared/**"]

            [jobs.names]
            always = true
            [jobs.api]
            packages = ["api"]
            [jobs.web]
            packages = ["web"]
            [jobs.guide]
            paths = ["guide/**", "shared/routes.json"]
            [jobs.servers]
            paths = ["servers/**"]
            main_only = true
            """
        )

    def test_ignored_files_count_for_nothing(self):
        self.assertEqual(jobs(self.config, "README.md", "api/README.md", "build/README.md"), {"names"})
        self.assertEqual(jobs(self.config, "guide/README.md"), {"names", "guide"})
        self.assertEqual(jobs(self.config, ("R100", "api/notes.txt", "api/notes.md")), {"names", "api"})

    def test_run_all_runs_everything(self):
        everything = {"names", "api", "web", "guide"}
        # api/lock.json and guide/deps.json also match package or job paths, so rule 2 must trigger, not rule 4.
        for name in ("api/lock.json", "guide/deps.json", "build/rules.mk"):
            with self.subTest(name=name):
                self.assertEqual(jobs(self.config, name), everything)
                self.assertEqual(jobs(self.config, name, on_main=True), everything | {"servers"})

    def test_file_counts_for_everything_that_lists_it(self):
        self.assertEqual(jobs(self.config, "shared/types.py"), {"names", "api", "web"})
        self.assertEqual(jobs(self.config, "shared/routes.json", on_main=True), {"names", "api", "web", "guide"})
        self.assertEqual(jobs(self.config, "servers/web.conf", on_main=True), {"names", "servers"})
        # The job stays out of a pull request, but its files are not forgotten.
        self.assertEqual(jobs(self.config, "servers/web.conf"), {"names"})

    def test_forgotten_files_run_everything(self):
        everything = {"names", "api", "web", "guide"}
        for name in ("Makefile", "api/old/a.py", "tests/a.py"):
            with self.subTest(name=name):
                self.assertEqual(jobs(self.config, "guide/a", name), everything)
                self.assertEqual(jobs(self.config, name, on_main=True), everything | {"servers"})


class PackageTests(unittest.TestCase):
    def setUp(self):
        packages = """
            tests = ["**/tests/**"]

            [packages.shop]
            paths = ["shop/**"]
            uses = ["orders"]
            [packages.orders]
            paths = ["orders/**"]
            uses = ["prices"]
            test_uses = ["samples"]
            [packages.samples]
            paths = ["samples/**"]
            uses = ["prices"]
            [packages.prices]
            paths = ["prices/**"]
            test_uses = ["samples"]
            [packages.mail]
            paths = ["mail/**"]
            uses = ["alerts"]
            [packages.alerts]
            paths = ["alerts/**"]
            uses = ["mail", "shop"]
            [packages.audit]
            paths = ["audit/**"]
            test_uses = ["shop"]
            [packages.reports]
            paths = ["reports/**"]
            uses = ["audit"]
            [packages.wiki]
            paths = ["wiki/**"]
            """
        # One job for each package, with the same name.
        names = ("shop", "orders", "samples", "prices", "mail", "alerts", "audit", "reports", "wiki")
        self.config = load(packages + "".join(f'\n[jobs.{name}]\npackages = ["{name}"]' for name in names))
        self.from_prices = {"shop", "orders", "samples", "prices", "mail", "alerts", "audit"}

    def test_change_reaches_users_through_others(self):
        self.assertEqual(jobs(self.config, "shop/cart.py"), {"shop", "alerts", "mail", "audit"})
        self.assertEqual(jobs(self.config, "mail/send.py"), {"mail", "alerts"})
        # prices reaches shop through uses, then audit through test_uses, and stops before reports.
        self.assertEqual(jobs(self.config, "prices/tax.py"), self.from_prices)
        self.assertEqual(jobs(self.config, "audit/check.py"), {"audit", "reports"})

    def test_change_that_only_reaches_tests_stops_there(self):
        self.assertEqual(jobs(self.config, "prices/tests/test_tax.py"), {"prices"})
        self.assertEqual(jobs(self.config, "samples/orders.py"), {"samples", "prices", "orders"})
        self.assertEqual(jobs(self.config, "samples/tests/test_orders.py"), {"samples"})
        self.assertEqual(jobs(self.config, "audit/tests/test_check.py"), {"audit"})

    def test_package_reached_through_its_tests_and_its_code(self):
        for first, second in (("orders/tests/test_cart.py", "prices/tax.py"), ("samples/orders.py", "orders/cart.py")):
            with self.subTest(files=(first, second)):
                self.assertEqual(jobs(self.config, first, second), self.from_prices)
                self.assertEqual(jobs(self.config, second, first), self.from_prices)


class JobTests(unittest.TestCase):
    def setUp(self):
        self.config = load(
            """
            run_all = ["setup.lock"]

            [packages.api]
            paths = ["api/**"]

            [jobs.names]
            always = true
            [jobs.image]
            [jobs.smoke]
            needs = ["image"]
            [jobs.tour]
            paths = ["guide/**"]
            needs = ["smoke"]
            [jobs.deploy]
            packages = ["api"]
            needs = ["smoke"]
            main_only = true
            [jobs.announce]
            always = true
            main_only = true
            [jobs.api]
            packages = ["api"]
            [jobs.report]
            paths = ["reports/**"]
            needs = ["announce"]
            [jobs.wiki]
            paths = ["wiki/**"]
            """
        )
        self.pr_order = ["names", "image", "smoke", "tour", "api", "report", "wiki"]
        self.main_order = ["names", "image", "smoke", "tour", "deploy", "announce", "api", "report", "wiki"]
        self.for_pull_requests = set(self.pr_order)
        self.for_main = set(self.main_order)

    def test_needed_jobs(self):
        self.assertEqual(jobs(self.config, "guide/a"), {"names", "tour", "smoke", "image"})
        self.assertLessEqual({"api", "deploy", "smoke", "image"}, jobs(self.config, "api/a", on_main=True))
        # The deploy job stays out, so nobody needs the others.
        self.assertEqual(jobs(self.config, "api/a"), {"names", "api"})
        # A job that always runs can need one too, also when no file changed.
        config = load('[jobs.fetch]\n[jobs.names]\nalways = true\nneeds = ["fetch"]\n[jobs.other]')
        self.assertEqual(jobs(config), {"names", "fetch"})

    def test_main_only_jobs_never_run_for_a_pull_request(self):
        self.assertEqual(jobs(self.config, "setup.lock"), self.for_pull_requests)
        self.assertEqual(jobs(self.config, "setup.lock", on_main=True), self.for_main)
        self.assertEqual(set(select_jobs(self.config, None)), self.for_pull_requests)
        self.assertEqual(jobs(self.config, "reports/a"), {"names", "report"})

    def test_order_of_the_file_and_each_name_once(self):
        picked = select_jobs(self.config, diff("reports/a", "api/a", "guide/a", "guide/b"), on_main=True)
        self.assertEqual(list(picked), ["names", "image", "smoke", "tour", "deploy", "announce", "api", "report"])
        self.assertEqual(list(select_jobs(self.config, None, on_main=True)), self.main_order)
        self.assertEqual(list(select_jobs(self.config, diff("setup.lock"), on_main=True)), self.main_order)

    def test_no_changes_and_unknown_changes(self):
        self.assertEqual(jobs(self.config), {"names"})
        self.assertEqual(jobs(self.config, on_main=True), {"names", "announce"})
        self.assertEqual(list(select_jobs(self.config, None)), self.pr_order)
        self.assertEqual(list(select_jobs(self.config, None, on_main=True)), self.main_order)

    def test_answers_do_not_depend_on_earlier_ones(self):
        select_jobs(self.config, None, on_main=True)
        self.assertLessEqual({"api", "tour"}, jobs(self.config, "api/a", "guide/a", on_main=True))
        self.assertEqual(jobs(self.config, "wiki/a"), {"names", "wiki"})
        self.assertEqual(jobs(self.config, "wiki/a", on_main=True), {"names", "announce", "wiki"})


class MistakeTests(unittest.TestCase):
    def test_mistakes_are_refused(self):
        mistakes = {
            "unknown key at the top": 'run-all = ["a"]',
            "unknown table": "[job.a]\nalways = true",
            "package without a name": '[packages]\npaths = ["a/**"]',
            "job without a name": "[jobs]\nalways = true",
            "unknown key in a package": '[packages.a]\npath = ["a/**"]',
            "unknown key in a job": '[jobs.a]\npath = ["a/**"]',
            "key of a package in a job": '[packages.a]\n[jobs.b]\nuses = ["a"]',
            "key of the top in a job": '[jobs.a]\ntests = ["**/tests/**"]',
            "unknown package in uses": '[packages.a]\nuses = ["b"]',
            "unknown package in test_uses": '[packages.a]\ntest_uses = ["b"]',
            "unknown package in a job": '[packages.a]\n[jobs.c]\npackages = ["a", "b"]',
            "unknown job in needs": '[jobs.a]\n[jobs.b]\nneeds = ["a", "c"]',
            "text for a list at the top": 'ignore = "**/*.md"',
            "text for a list in a package": '[packages.a]\npaths = "a/**"',
            "text for a list in a job": '[jobs.a]\npaths = "a/**"',
            "number in a list": "[jobs.a]\npaths = [1]",
            "text for true": '[jobs.a]\nalways = "yes"',
            "number for true": "[jobs.a]\nmain_only = 1",
            "job above a job it needs": '[jobs.a]\nneeds = ["b"]\n[jobs.b]\nalways = true',
        }
        for what, text in mistakes.items():
            with self.subTest(what), self.assertRaises(ConfigError):
                load(text)


class PlatformTests(unittest.TestCase):
    """The ci.toml of this repository."""

    def setUp(self):
        self.config = load_config(str(ROOT / "ci.toml"))

    def picked(self, *entries):
        """The picked jobs for a pull request, without the one that always runs."""
        return jobs(self.config, *entries) - {"commit-names"}

    def test_users_of_a_library(self):
        for name in ("libs/events/send.py", "libs/money/rounding.py"):
            with self.subTest(name=name):
                self.assertEqual(self.picked(name), {"test-libs", "test-api", "build-api", "test-billing"})

    def test_everything_in_a_folder(self):
        self.assertEqual(
            self.picked("libs/events/queue/retry.py"),
            {"test-libs", "test-api", "build-api", "test-billing"},
        )
        self.assertEqual(self.picked("libs/events/tests/unit/test_queue.py"), {"test-libs"})

    def test_shop_schemas(self):
        for name in ("libs/events/schemas/order.json", "libs/events/schemas/v2/order.json"):
            with self.subTest(name=name):
                self.assertEqual(
                    self.picked(name),
                    {"test-libs", "test-api", "build-api", "test-billing", "test-web", "build-shop"},
                )

    def test_run_all_files(self):
        # Add a job that claims the documented run_all paths so they cannot pass via the forgotten-file fallback.
        with_known = load(
            (ROOT / "ci.toml").read_text(encoding="utf-8")
            + '\n[jobs.known]\npaths = ["requirements.lock", "web/package-lock.json", "ci.toml", "ciselect/**"]\n'
        )
        everything = {
            "commit-names",
            "test-libs",
            "test-api",
            "test-billing",
            "test-web",
            "build-api",
            "build-shop",
            "payment-pages",
            "docs",
            "known",
        }
        for name in (
            "requirements.lock",
            "web/package-lock.json",
            "ci.toml",
            "ciselect/selector.py",
            "ciselect/sub/a.py",
        ):
            with self.subTest(name=name):
                self.assertEqual(jobs(with_known, name), everything)
                self.assertEqual(jobs(with_known, name, on_main=True), everything | {"deploy-api", "deploy-infra"})

    def test_documents(self):
        self.assertEqual(self.picked("docs/setup/first-day.md"), {"docs"})
        self.assertEqual(self.picked("docs/setup/network.png"), {"docs"})
        self.assertEqual(self.picked("docs/drafts/plan.md", "docs/drafts/2027/plan.svg"), set())
        self.assertEqual(self.picked("README.md", "services/api/README.md", "web/shop/README.md"), set())

    def test_pictures(self):
        self.assertEqual(self.picked("web/shop/public/img/logo.png", "web/ui/icons/cart.svg"), set())
        self.assertEqual(self.picked("services/api/static/logo.png"), {"test-api", "build-api"})

    def test_payment_pages(self):
        for name in ("page.tsx", "steps/card.tsx"):
            with self.subTest(name=name):
                self.assertEqual(
                    self.picked(f"web/shop/app/pay/[orderId]/{name}"), {"test-web", "build-shop", "payment-pages"}
                )
        self.assertEqual(self.picked("web/shop/app/cart/page.tsx"), {"test-web", "build-shop"})

    def test_theme(self):
        self.assertEqual(self.picked("web/theme"), {"test-web", "build-shop"})
