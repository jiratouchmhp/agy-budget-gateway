import hashlib
import sqlite3
import unittest
from pathlib import Path

from catalog import FileRejected, UnknownSku, db as catalog_db, import_file, open_database, order_line, store
from jobs.supplier_feed import run_feed

REPO_ROOT = Path(__file__).resolve().parent.parent
EXPECTED_DB_SHA256 = "cdf3e038770bdcaaa6ccc2e80fa289a33da6bf90d2622de5ac8ad0786ff9117f"
ORIGINAL_SCHEMA = """
CREATE TABLE products (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE variants (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products (id),
  sku TEXT NOT NULL UNIQUE,
  size TEXT NOT NULL DEFAULT '' CHECK (length(size) <= 20),
  price_cents INTEGER NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER CHECK (archived_at IS NULL OR archived_at >= 0)
);
CREATE UNIQUE INDEX variants_size ON variants (product_id, size) WHERE archived_at IS NULL;
CREATE TABLE variant_events (
  id INTEGER PRIMARY KEY,
  variant_id INTEGER NOT NULL REFERENCES variants (id),
  event TEXT NOT NULL
);
CREATE TRIGGER variant_archived
AFTER UPDATE OF archived_at ON variants
WHEN OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL
BEGIN
  INSERT INTO variant_events (variant_id, event) VALUES (NEW.id, 'archived');
END;
CREATE TRIGGER variant_restored
AFTER UPDATE OF archived_at ON variants
WHEN OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL
BEGIN
  INSERT INTO variant_events (variant_id, event) VALUES (NEW.id, 'restored');
END;
CREATE TABLE bundle_items (
  bundle_sku TEXT NOT NULL REFERENCES variants (sku),
  item_sku TEXT NOT NULL REFERENCES variants (sku),
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  PRIMARY KEY (bundle_sku, item_sku)
);
CREATE TABLE price_history (
  id INTEGER PRIMARY KEY,
  variant_id INTEGER NOT NULL REFERENCES variants (id),
  old_cents INTEGER,
  new_cents INTEGER NOT NULL,
  changed_at INTEGER NOT NULL
);
CREATE TABLE settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
"""


def _open_reference_db():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(ORIGINAL_SCHEMA)
    db.execute("PRAGMA foreign_keys = ON")
    return db


def _schema_objects(conn):
    return [
        tuple(row)
        for row in conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name"
        ).fetchall()
    ]


class Clock:
    """Moves on by a second every time somebody looks at it."""

    def __init__(self):
        self.now = 1000

    def __call__(self):
        self.now += 1
        return self.now


class Base(unittest.TestCase):
    def setUp(self):
        self.db = _open_reference_db()
        self.addCleanup(self.db.close)
        self.clock = Clock()
        self.ids = {}
        self.add_product("SHIRT", "Shirt", {"SHIRT-S": "S", "SHIRT-M": "M", "SHIRT-L": "L"})

    def add_product(self, code, title, sizes, price_cents=1000):
        """Stores a product. Every variant costs price_cents, and there are 5 of it."""
        product_id = store.add_product(self.db, code, title, 100)
        for sku, size in sizes.items():
            self.ids[sku] = store.add_variant(self.db, product_id, sku, size, price_cents, 5, 100)
        self.db.commit()

    def set_setting(self, name, value):
        self.db.execute("INSERT OR REPLACE INTO settings VALUES (?, ?)", (name, str(value)))
        self.db.commit()

    def archive(self, *skus):
        for sku in skus:
            store.archive_variant(self.db, self.ids[sku], 200)
        self.db.commit()

    def variant_row(self, sku):
        return self.db.execute("SELECT * FROM variants WHERE sku = ?", (sku,)).fetchone()

    def load(self, *lines, dry_run=False, archive_missing=False):
        return import_file(
            self.db,
            "\n".join(lines).encode("utf-8"),
            self.clock,
            dry_run=dry_run,
            archive_missing=archive_missing,
        )

    def problems(self, report):
        return sorted((p.line, p.column, p.code) for p in report.problems)

    def product(self, code):
        return store.product_view(self.db, code)

    def variants(self, code):
        """Size, price and stock of each variant on sale, by SKU."""
        return {v["sku"]: (v["size"], v["price_cents"], v["stock"]) for v in self.product(code)["variants"]}

    def sizes(self, code):
        return {sku: values[0] for sku, values in self.variants(code).items()}

    def dump(self):
        return list(self.db.iterdump())


class FileTests(Base):
    def test_line_is_where_the_row_begins(self):
        lines = [
            "product,sku,title,price,notes",  # 1
            'CAP,CAP-1,Cap,9,"ask Kim',  # 2
            "",  # 3
            'about the colour"',  # 4
            "",  # 5
            ",,,,",  # 6
            'BAG,BAG-1,Bag,cheap,"goes over',  # 7
            'two lines"',  # 8
            "MUG,MUG-1,Mug,free,",  # 9
        ]
        for end in ("\n", "\r\n"):
            data = (end.join(lines) + end).encode("utf-8")
            report = import_file(self.db, data, self.clock, dry_run=True)
            self.assertEqual(self.problems(report), [(7, "price", "bad_value"), (9, "price", "bad_value")], repr(end))

    def test_pasted_characters_do_not_end_a_line(self):
        report = self.load(
            "product,sku,title,price",
            "CAP,CAP-1,Cap\u2028with ears,9",
            "BAG,BAG-1,Big\x0cbag,8",
            "MUG,MUG-1,Mug,free",
        )
        self.assertEqual(self.problems(report), [(4, "price", "bad_value")])
        self.assertEqual(self.product("CAP")["title"], "Cap\u2028with ears")
        self.assertEqual(self.product("BAG")["title"], "Big\x0cbag")

    def test_files_that_are_refused(self):
        rows = [f"P{n // 10},P{n // 10}-{n % 10},Thing,{n % 10},5" for n in range(1001)]
        before = self.dump()
        for data in (
            b"product,sku,title,price\nCAP,CAP-1,Caf\xe9 cap,9\n",
            b"product,title,price\nCAP,Cap,9\n",
            b"sku,title,price\nCAP-1,Cap,9\n",
            b"product,sku,title,price,Price\nCAP,CAP-1,Cap,9,9\n",
            b"product,sku,status,Status\nSHIRT,SHIRT-S,active,active\n",
            b"",
            "\n".join(["product,sku,title,size,price", *rows]).encode("utf-8"),
        ):
            for dry_run in (True, False):
                with self.assertRaises(FileRejected, msg=data[:60]):
                    import_file(self.db, data, self.clock, dry_run=dry_run)
        self.assertEqual(self.dump(), before)
        report = self.load("product,sku,title,size,price", *rows[:500], "", ",,,,", *rows[500:1000])
        self.assertEqual((len(report.created), report.problems), (100, []))
        # Repeated unknown header columns are ignored, not rejected.
        report = self.load("product,sku,notes,notes,Notes,title,price", "CAP,CAP-1,a,b,c,Cap,9", dry_run=True)
        self.assertEqual((report.created, report.problems), (["CAP"], []))

    def test_other_columns_make_no_difference(self):
        report = self.load(
            "\ufeffSKU, Notes ,Product, TITLE ,price",
            "CAP-1,first try,CAP,Cap,9",
            ",call the supplier,,,",
            " CAP-1,second try,CAP ,Cap,9",
            "BAG-1,,BAG,Bag,8",
        )
        self.assertEqual((report.created, report.repeated, report.problems), (["CAP", "BAG"], 1, []))


class RowTests(Base):
    def test_values_that_are_not_allowed(self):
        columns = ("product", "sku", "title", "size", "price", "stock", "status")
        new = dict(zip(columns, ("CAP", "CAP-1", "Cap", "S", "9", "1", "active")))
        stored = dict(zip(columns, ("SHIRT", "SHIRT-S", "Shirt", "S", "9", "1", "active")))
        for row, column, texts in (
            (new, "product", ("RED CAP", "CAP/1", "C\u00c4P", "C" * 41)),
            (new, "sku", ("CAP 1", "CAP/1", "C\u00c4P-1", "C" * 41)),
            (stored, "title", ("S" * 101,)),
            (stored, "size", ("S" * 21,)),
            (new, "price", ("-1", "+1", "1,50", "1.234", "1.", ".5", "1e3", "1_000", "nan", "1 000", "100000")),
            (stored, "price", ("\uff11\uff12", "$9", "99999999999999999999")),
            (new, "stock", ("-1", "+1", "1.0", "1e3", "1_000", "many", "1 000", "1000001")),
            (stored, "stock", ("\uff11\uff12", "99999999999999999999")),
            (stored, "status", ("deleted", "off", "0", "on sale")),
        ):
            for text in texts:
                cells = ",".join(f'"{cell}"' for cell in {**row, column: text}.values())
                report = self.load(",".join(columns), cells, dry_run=True)
                self.assertEqual(self.problems(report), [(2, column, "bad_value")], text)
        report = self.load(
            ",".join(columns),
            f"{'C' * 40},CAP_1.a,{'C' * 100},{'S' * 20},99999.99,1000000,ACTIVE",
            "BAG,BAG-1,Bag,,0,0,",
            "MUG,MUG-1,Mug,,7.5,8,Archived",
        )
        self.assertEqual(report.problems, [])
        self.assertEqual(self.variants("C" * 40), {"CAP_1.a": ("S" * 20, 9999999, 1000000)})
        self.assertEqual(self.variants("BAG"), {"BAG-1": ("", 0, 0)})
        self.assertEqual(self.variants("MUG"), {})

    def test_missing_column_and_empty_cell(self):
        self.load("product,sku,price", "SHIRT,SHIRT-S,12")
        self.assertEqual(self.variants("SHIRT")["SHIRT-S"], ("S", 1200, 5))
        # The last row has no cell for the stock.
        self.load("product,sku,price,size,stock", "SHIRT,SHIRT-S,12,,", "SHIRT,SHIRT-M,13,M")
        self.assertEqual(self.variants("SHIRT")["SHIRT-S"], ("", 1200, 0))
        self.assertEqual(self.variants("SHIRT")["SHIRT-M"], ("M", 1300, 0))
        report = self.load("product,sku,price,stock", "SHIRT,SHIRT-L,,1")
        self.assertEqual(self.problems(report), [(2, "price", "missing")])
        self.assertEqual(self.variants("SHIRT")["SHIRT-L"], ("L", 1000, 5))

    def test_title_can_be_on_any_row(self):
        report = self.load(
            "product,sku,title,size,price",
            "CAP,CAP-S,,S,9",
            "SHIRT,SHIRT-S,,S,11",
            "CAP,CAP-M,Cap,M,9",
            "CAP,CAP-L,Hat,L,9",
        )
        self.assertEqual((report.created, report.updated, report.problems), (["CAP"], ["SHIRT"], []))
        self.assertEqual((self.product("CAP")["title"], self.product("SHIRT")["title"]), ("Cap", "Shirt"))

    def test_codes_match_in_upper_and_lower_case(self):
        self.add_product("Socks", "Socks", {"socks_1": "1", "socks-1": "2"})
        report = self.load(
            "product,sku,title,size,price",
            "Hat,HAT-1,Hat,S,7",
            "SOCKS,SOCKS_1,,1,3",
            "HAT,hat-2,,L,7",
        )
        self.assertEqual((report.created, report.updated, report.problems), (["Hat"], ["Socks"], []))
        self.assertEqual(self.variants("Socks"), {"socks_1": ("1", 300, 5), "socks-1": ("2", 1000, 5)})
        self.assertEqual(self.sizes("Hat"), {"HAT-1": "S", "hat-2": "L"})


class ProductTests(Base):
    def test_wrong_row_holds_back_its_product_only(self):
        shirt = self.product("SHIRT")
        report = self.load(
            "product,sku,title,size,price,stock",
            "SHIRT,SHIRT-S,New shirt,S,11,9",
            "CAP,CAP-S,Cap,S,9,1",
            "SHIRT,SHIRT-XL,,XL,11,1",
            ",LOST-1,Lost,,5,1",
            "CAP,CAP-M,,M,9,1",
            "SHIRT,SHIRT-M,,M,11,none",
        )
        self.assertEqual((report.created, report.updated, report.blocked), (["CAP"], [], ["SHIRT"]))
        self.assertEqual(self.product("SHIRT"), shirt)
        self.assertEqual(self.sizes("CAP"), {"CAP-S": "S", "CAP-M": "M"})

    def test_same_sku_on_several_rows(self):
        report = self.load(
            "product,sku,title,price",
            "CAP,ONE-1,Cap,9",
            "BAG,BAG-1,Bag,8",
            "MUG,one-1,Mug,free",
            "BAG,BAG-1,Bag,8",
            "HAT,HAT-1,Hat,9",
            "HAT,HAT-1,Hat,10",
        )
        self.assertEqual(
            self.problems(report),
            [
                (2, "sku", "duplicate_sku"),
                (4, "price", "bad_value"),
                (4, "sku", "duplicate_sku"),
                (6, "sku", "duplicate_sku"),
                (7, "sku", "duplicate_sku"),
            ],
        )
        self.assertEqual((report.created, report.blocked, report.repeated), (["BAG"], ["CAP", "MUG", "HAT"], 1))

    def test_sku_of_another_product(self):
        self.archive("SHIRT-L")
        report = self.load(
            "product,sku,title,price",
            "CAP,SHIRT-S,Cap,9",
            "BAG,shirt-l,Bag,8",
            "SHIRT,SHIRT-M,,11",
        )
        self.assertEqual(self.problems(report), [(2, "sku", "other_product"), (3, "sku", "other_product")])
        self.assertEqual((report.updated, report.blocked), (["SHIRT"], ["CAP", "BAG"]))
        self.assertEqual(self.variants("SHIRT"), {"SHIRT-S": ("S", 1000, 5), "SHIRT-M": ("M", 1100, 5)})

    def test_every_problem_is_listed_by_line(self):
        report = self.load(
            "product,sku,title,size,price,stock",
            "SHIRT,SHIRT-S,,M,10,5",
            "CAP,CAP-1,,,,1",
            "BAG,,Bag,,8,x",
            ",MUG-1,Mug,,7,1",
        )
        self.assertEqual(
            self.problems(report),
            [
                (2, "size", "size_taken"),
                (3, "price", "missing"),
                (3, "title", "missing"),
                (4, "sku", "missing"),
                (4, "stock", "bad_value"),
                (5, "product", "missing"),
            ],
        )
        self.assertEqual([p.line for p in report.problems], [2, 3, 3, 4, 4, 5])
        report = self.load("product,sku,size", "SHIRT,SHIRT-S,XS", "SHIRT,SHIRT-XL,XL")
        self.assertEqual(self.problems(report), [(3, "price", "missing")])


class SizeTests(Base):
    def test_variants_can_swap_sizes(self):
        report = self.load("product,sku,size", "SHIRT,SHIRT-S,M", "SHIRT,SHIRT-M,L", "SHIRT,SHIRT-L,S")
        self.assertEqual((report.updated, report.problems), (["SHIRT"], []))
        self.assertEqual(self.sizes("SHIRT"), {"SHIRT-S": "M", "SHIRT-M": "L", "SHIRT-L": "S"})

    def test_size_that_a_later_row_gives_up_is_free(self):
        self.archive("SHIRT-L")
        report = self.load(
            "product,sku,size,price",
            "SHIRT,SHIRT-NEW,S,10",
            "SHIRT,SHIRT-L,M,10",
            "SHIRT,SHIRT-S,XS,10",
            "SHIRT,SHIRT-M,XL,10",
        )
        self.assertEqual((report.updated, report.problems), (["SHIRT"], []))
        self.assertEqual(self.sizes("SHIRT"), {"SHIRT-S": "XS", "SHIRT-M": "XL", "SHIRT-L": "M", "SHIRT-NEW": "S"})

    def test_size_that_is_taken(self):
        report = self.load(
            "product,sku,title,size,price,status",
            "SHIRT,SHIRT-S,,M,10,active",
            "CAP,CAP-1,Cap,L,9,active",
            "CAP,CAP-2,,XL,9,active",
            "CAP,CAP-3,,L,9,active",
            "CAP,CAP-4,,L,9,archived",
        )
        self.assertEqual(
            self.problems(report), [(2, "size", "size_taken"), (3, "size", "size_taken"), (5, "size", "size_taken")]
        )
        self.assertEqual(self.sizes("SHIRT")["SHIRT-S"], "S")
        report = self.load("product,sku,title,price", "BAG,BAG-1,Bag,8", "BAG,BAG-2,,8")
        self.assertEqual(self.problems(report), [(2, "size", "size_taken"), (3, "size", "size_taken")])

    def test_archived_variant_is_put_on_sale_again(self):
        self.archive("SHIRT-L", "SHIRT-M")
        report = self.load("product,sku,stock", "SHIRT,shirt-l,7")
        self.assertEqual((report.updated, report.problems), (["SHIRT"], []))
        self.assertEqual(self.variants("SHIRT"), {"SHIRT-S": ("S", 1000, 5), "SHIRT-L": ("L", 1000, 7)})
        self.assertEqual(order_line(self.db, "SHIRT-L", 2)["total_cents"], 2000)
        # By now another variant has the size of SHIRT-M.
        self.load("product,sku,size,price", "SHIRT,SHIRT-M2,M,10")
        report = self.load("product,sku,stock", "SHIRT,SHIRT-M,7")
        self.assertEqual((self.problems(report), report.blocked), ([(2, "size", "size_taken")], ["SHIRT"]))

    def test_limit_of_variants_counts_the_result(self):
        self.add_product("SHOE", "Shoe", {f"SHOE-{size}": str(size) for size in range(30, 43)})
        self.archive("SHOE-30", "SHOE-31")
        header, new = "product,sku,size,price", "SHOE,SHOE-43,43,10"
        report = self.load(header, *[f"SHOE,SHOE-{size},{size},11" for size in range(32, 43)], new, dry_run=True)
        self.assertEqual((report.updated, report.problems), (["SHOE"], []))
        for more in ("SHOE,SHOE-44,44,10", "SHOE,SHOE-30,30,10"):
            report = self.load(header, new, more)
            self.assertEqual(self.problems(report), [(2, "product", "too_many_variants")], more)
        # size_taken runs before too_many_variants (14 active variants total, 13 distinct sizes, "44" duplicated).
        report = self.load(header, new, "SHOE,SHOE-44,44,10", "SHOE,SHOE-45,44,10")
        self.assertEqual(self.problems(report), [(3, "size", "size_taken"), (4, "size", "size_taken")])
        self.assertEqual(report.blocked, ["SHOE"])
        self.assertEqual(len(self.sizes("SHOE")), 11)


class StatusTests(Base):
    def test_archiving_in_file_frees_size_and_limit(self):
        # SHIRT-S keeps its own size "S" while being archived; SHIRT-S2 takes "S" on sale.
        report = self.load(
            "product,sku,title,size,price,status",
            "SHIRT,SHIRT-S2,,S,11,active",
            "SHIRT,SHIRT-S,,S,10,archived",
            "SHIRT,SHIRT-M,,S,10,archived",
            "OLD,OLD-1,Old hat,One,9,archived",
        )
        self.assertEqual((report.created, report.updated, report.problems), (["OLD"], ["SHIRT"], []))
        now = self.product("SHIRT")["updated_at"]
        self.assertEqual(self.sizes("SHIRT"), {"SHIRT-S2": "S", "SHIRT-L": "L"})
        self.assertEqual(self.variant_row("SHIRT-S")["archived_at"], now)
        self.assertEqual(self.variant_row("SHIRT-M")["archived_at"], now)
        self.assertEqual(self.variant_row("SHIRT-M")["size"], "S")
        self.assertEqual(self.variants("OLD"), {})
        self.assertEqual(self.variant_row("OLD-1")["archived_at"], now)
        self.assertEqual(store.price_history(self.db, "OLD-1"), [(None, 900, now)])
        with self.assertRaises(UnknownSku):
            order_line(self.db, "SHIRT-S", 1)
        with self.assertRaises(UnknownSku):
            order_line(self.db, "OLD-1", 1)

        # At 12 active variants, archiving one lets a new active variant fit, and new archived ones also fit.
        self.add_product("SHOE", "Shoe", {f"SHOE-{size}": str(size) for size in range(30, 42)})
        report = self.load(
            "product,sku,size,price,status",
            "SHOE,SHOE-42,30,10,active",
            "SHOE,SHOE-30,30,10,archived",
            "SHOE,SHOE-OLD,30,10,archived",
        )
        self.assertEqual((report.updated, report.problems), (["SHOE"], []))
        self.assertEqual(len(self.sizes("SHOE")), 12)
        self.assertEqual(self.sizes("SHOE")["SHOE-42"], "30")
        self.assertIsNotNone(self.variant_row("SHOE-OLD")["archived_at"])

    def test_already_archived_variant_keeps_archived_at(self):
        self.archive("SHIRT-L")
        before = self.dump()
        report = self.load("product,sku,status", "SHIRT,shirt-l,Archived")
        self.assertEqual((report.unchanged, report.updated, report.problems), (["SHIRT"], [], []))
        self.assertEqual(self.dump(), before)

        report = self.load("product,sku,size,stock,status", "SHIRT,SHIRT-L,S,9,archived")
        self.assertEqual((report.updated, report.problems), (["SHIRT"], []))
        row = self.variant_row("SHIRT-L")
        self.assertEqual((row["archived_at"], row["size"], row["stock"]), (200, "S", 9))

        # Empty status cell puts an archived variant back on sale.
        report = self.load("product,sku,size,status", "SHIRT,SHIRT-L,L,")
        self.assertEqual((report.updated, report.problems), (["SHIRT"], []))
        self.assertIsNone(self.variant_row("SHIRT-L")["archived_at"])

    def test_archive_missing_updates_only_imported_products(self):
        self.add_product("COAT", "Coat", {"COAT-1": "M"})
        self.archive("SHIRT-L")
        # Listing the only two active variants leaves SHIRT-L archived at 200 and SHIRT unchanged.
        before = self.dump()
        report = self.load("product,sku", "SHIRT,SHIRT-S", "SHIRT,SHIRT-M", archive_missing=True)
        self.assertEqual((report.unchanged, report.updated), (["SHIRT"], []))
        self.assertEqual(self.dump(), before)

        # Blocked products do not archive their omitted variants.
        report = self.load("product,sku,price", "SHIRT,SHIRT-S,free", archive_missing=True)
        self.assertEqual(report.blocked, ["SHIRT"])
        self.assertIsNone(self.variant_row("SHIRT-M")["archived_at"])

        # Dry run matches real run and leaves DB unchanged.
        lines = ("product,sku,size,price", "shirt,SHIRT-S,S,10")
        before = self.dump()
        dry = self.load(*lines, dry_run=True, archive_missing=True)
        self.assertEqual(self.dump(), before)
        self.assertEqual(dry.updated, ["SHIRT"])
        real = self.load(*lines, archive_missing=True)
        self.assertEqual(real, dry)
        now = self.product("SHIRT")["updated_at"]
        self.assertEqual(self.sizes("SHIRT"), {"SHIRT-S": "S"})
        self.assertEqual(self.variant_row("SHIRT-M")["archived_at"], now)
        self.assertEqual(self.variant_row("SHIRT-L")["archived_at"], 200)
        self.assertEqual(self.sizes("COAT"), {"COAT-1": "M"})

        # Replacing every active variant frees both the size and the 12-variant limit.
        self.add_product("SHOE", "Shoe", {f"SHOE-{size}": str(size) for size in range(30, 42)})
        report = self.load(
            "product,sku,size,price",
            "SHIRT,SHIRT-NEW,S,12",
            "SHOE,SHOE-30,30,10",
            "SHOE,SHOE-NEW,31,10",
            archive_missing=True,
        )
        self.assertEqual((report.updated, report.problems), (["SHIRT", "SHOE"], []))
        self.assertEqual(self.sizes("SHIRT"), {"SHIRT-NEW": "S"})
        self.assertEqual(self.sizes("SHOE"), {"SHOE-30": "30", "SHOE-NEW": "31"})


class PriceDropTests(Base):
    def test_price_drop_limit_and_archived_variants(self):
        self.add_product("JACKET", "Jacket", {"J-1": "S", "J-2": "M"}, price_cents=1999)
        self.add_product("PIN", "Pin", {"PIN-1": "S"}, price_cents=100)
        self.add_product("FREE", "Freebie", {"F-1": "S"}, price_cents=0)
        self.archive("SHIRT-L")

        # 30% off 19.99 is 13.993 -> 13.99 is too low, 14.00 is allowed.
        self.set_setting("max_price_drop_pct", 30)
        report = self.load("product,sku,price", "JACKET,J-1,13.99", "JACKET,J-2,13.00")
        self.assertEqual(self.problems(report), [(2, "price", "price_drop"), (3, "price", "price_drop")])
        self.assertEqual(report.blocked, ["JACKET"])
        report = self.load("product,sku,price", "JACKET,J-1,14.00")
        self.assertEqual((report.updated, report.problems), (["JACKET"], []))

        # Exact math avoids IEEE-754 float trap: 100 * (1 - 0.58) == 42.00000000000001.
        self.set_setting("max_price_drop_pct", 58)
        self.assertEqual(self.load("product,sku,price", "PIN,PIN-1,0.42", dry_run=True).updated, ["PIN"])
        self.assertEqual(
            self.problems(self.load("product,sku,price", "PIN,PIN-1,0.41", dry_run=True)),
            [(2, "price", "price_drop")],
        )

        # Zero limit blocks any decrease; stored price 0 may stay 0.
        self.set_setting("max_price_drop_pct", 0)
        self.assertEqual(self.load("product,sku,price", "FREE,F-1,0", dry_run=True).unchanged, ["FREE"])
        self.assertEqual(
            self.problems(self.load("product,sku,price", "SHIRT,SHIRT-S,9.99", dry_run=True)),
            [(2, "price", "price_drop")],
        )

        # Variants archived after the import (and new variants) are exempt; reactivated ones are checked.
        self.set_setting("max_price_drop_pct", 20)
        report = self.load(
            "product,sku,title,size,price,status",
            "SHIRT,SHIRT-S,,S,1.00,archived",
            "SHIRT,SHIRT-L,,L,1.00,archived",
            "SHIRT,SHIRT-NEW,,S,0.50,active",
        )
        self.assertEqual((report.updated, report.problems), (["SHIRT"], []))
        report = self.load("product,sku,price,status", "SHIRT,SHIRT-M,1.00,active")
        self.assertEqual(self.problems(report), [(2, "price", "price_drop")])
        self.archive("SHIRT-M")
        report = self.load("product,sku,price", "SHIRT,SHIRT-M,1.00")
        self.assertEqual(self.problems(report), [(2, "price", "price_drop")])

        # price_drop runs before size_taken.
        report = self.load("product,sku,size,price", "SHIRT,SHIRT-NEW,XS,0.10", "SHIRT,SHIRT-NEW2,XS,10")
        self.assertEqual(self.problems(report), [(2, "price", "price_drop")])

    def test_restored_variant_uses_pre_archive_price_baseline(self):
        # SHIRT-S was active at 10.00 (t=100). Archive and drop it to 1.00 in the same import.
        self.set_setting("max_price_drop_pct", 20)
        report = self.load("product,sku,price,status", "SHIRT,SHIRT-S,1.00,archived")
        self.assertEqual((report.updated, report.problems), (["SHIRT"], []))
        # Restoring without a price column (keeping 1.00) must still compare against 10.00.
        self.assertEqual(
            self.problems(self.load("product,sku", "SHIRT,SHIRT-S", dry_run=True)),
            [(2, "price", "price_drop")],
        )
        self.assertEqual(
            self.problems(self.load("product,sku,price", "SHIRT,SHIRT-S,7.99", dry_run=True)),
            [(2, "price", "price_drop")],
        )
        self.assertEqual(self.load("product,sku,price", "SHIRT,SHIRT-S,8.00").updated, ["SHIRT"])

        # SHIRT-M raised to 12.00 while active, archived later, then lowered to 2.00 while archived.
        store.set_price(self.db, self.ids["SHIRT-M"], 1200, 150)
        store.archive_variant(self.db, self.ids["SHIRT-M"], 200)
        self.db.commit()
        self.assertEqual(self.load("product,sku,price,status", "SHIRT,SHIRT-M,2.00,archived").updated, ["SHIRT"])
        self.assertEqual(
            self.problems(self.load("product,sku,price", "SHIRT,SHIRT-M,9.59", dry_run=True)),
            [(2, "price", "price_drop")],
        )
        self.assertEqual(self.load("product,sku,price", "SHIRT,SHIRT-M,9.60").updated, ["SHIRT"])

        # Ties on changed_at < archived_at are broken by largest id, whether higher or lower price came last.
        store.set_price(self.db, self.ids["SHIRT-L"], 500, 150)
        store.set_price(self.db, self.ids["SHIRT-L"], 1500, 150)
        store.archive_variant(self.db, self.ids["SHIRT-L"], 200)
        self.db.commit()
        self.assertEqual(self.load("product,sku,price,status", "SHIRT,SHIRT-L,1.00,archived").updated, ["SHIRT"])
        self.assertEqual(
            self.problems(self.load("product,sku,price", "SHIRT,SHIRT-L,11.99", dry_run=True)),
            [(2, "price", "price_drop")],
        )
        self.assertEqual(self.load("product,sku,price", "SHIRT,SHIRT-L,12.00").updated, ["SHIRT"])

        self.add_product("TIE", "Tie", {"TIE-1": "One"})
        store.set_price(self.db, self.ids["TIE-1"], 1500, 150)
        store.set_price(self.db, self.ids["TIE-1"], 800, 150)
        store.archive_variant(self.db, self.ids["TIE-1"], 200)
        self.db.commit()
        self.assertEqual(self.load("product,sku,price,status", "TIE,TIE-1,1.00,archived").updated, ["TIE"])
        self.assertEqual(
            self.problems(self.load("product,sku,price", "TIE,TIE-1,6.39", dry_run=True)),
            [(2, "price", "price_drop")],
        )
        self.assertEqual(self.load("product,sku,price", "TIE,TIE-1,6.40").updated, ["TIE"])

        # A variant added directly as archived has no price_history row with changed_at < archived_at.
        self.assertEqual(
            self.load("product,sku,title,price,status", "OLD,OLD-1,Old,10.00,archived").created, ["OLD"]
        )
        self.assertEqual(self.load("product,sku,price,status", "OLD,OLD-1,1.00,archived").updated, ["OLD"])
        self.assertEqual(self.load("product,sku,status", "OLD,OLD-1,active").updated, ["OLD"])


class BundleTests(Base):
    def add_bundle(self, bundle_sku, items):
        for item_sku, qty in items:
            self.db.execute("INSERT INTO bundle_items VALUES (?, ?, ?)", (bundle_sku, item_sku, qty))
        self.db.commit()

    def test_bundle_requires_active_items_and_valid_price(self):
        self.add_product("MUG", "Mug", {"MUG-1": "One"}, price_cents=500)
        self.add_product("GIFT", "Gift", {"GIFT-1": "One"}, price_cents=2500)
        self.add_bundle("GIFT-1", [("SHIRT-S", 2), ("MUG-1", 1)])

        # Coordinated price drop with mixed/lowercase CSV SKUs: 2*8.00 + 5.00 = 21.00.
        report = self.load("product,sku,price", "shirt,shirt-s,8.00", "gift,gift-1,21.00")
        self.assertEqual((report.updated, report.problems), (["SHIRT", "GIFT"], []))

        # Raising bundle above sum or lowering an item below bundle blocks the responsible product only.
        report = self.load("product,sku,price", "GIFT,Gift-1,21.01", dry_run=True)
        self.assertEqual((report.blocked, self.problems(report)), (["GIFT"], [(2, "product", "bundle_conflict")]))
        report = self.load("product,sku,price", "MUG,mug-1,4.99", dry_run=True)
        self.assertEqual((report.blocked, self.problems(report)), (["MUG"], [(2, "product", "bundle_conflict")]))

        # Lower bundle to 20.00, then archive SHIRT-S while MUG lowers MUG-1 to 4.50 (sum 20.50 >= 20.00):
        # only SHIRT is blamed for availability, not MUG.
        self.load("product,sku,price", "GIFT,GIFT-1,20.00")
        report = self.load(
            "product,sku,price,status",
            "SHIRT,SHIRT-S,8.00,archived",
            "MUG,MUG-1,4.50,active",
        )
        self.assertEqual((report.updated, report.blocked), (["MUG"], ["SHIRT"]))
        self.assertEqual(self.problems(report), [(2, "product", "bundle_conflict")])

        # Synchronous blame: both raising bundle (25.00) and lowering item (4.00) are blocked together.
        report = self.load("product,sku,price", "GIFT,GIFT-1,25.00", "MUG,MUG-1,4.00", dry_run=True)
        self.assertEqual(report.blocked, ["GIFT", "MUG"])
        self.assertEqual(self.problems(report), [(2, "product", "bundle_conflict"), (3, "product", "bundle_conflict")])

        # Archiving bundle and item together succeeds; once archived, item may drop freely.
        report = self.load(
            "product,sku,status",
            "SHIRT,shirt-s,archived",
            "GIFT,gift-1,archived",
        )
        self.assertEqual((report.updated, report.problems), (["SHIRT", "GIFT"], []))
        self.assertEqual(self.load("product,sku,price", "MUG,MUG-1,1.00").updated, ["MUG"])

        # Restoring GIFT-1 while SHIRT-S is archived fails.
        report = self.load("product,sku,price,status", "GIFT,gift-1,10.00,active", dry_run=True)
        self.assertEqual(self.problems(report), [(2, "product", "bundle_conflict")])
        # Restoring both while GIFT-1 (20.00) exceeds 2*8.00 + 1.00 = 17.00 also blocks GIFT only.
        report = self.load(
            "product,sku,status",
            "SHIRT,shirt-s,active",
            "GIFT,gift-1,active",
        )
        self.assertEqual((report.updated, report.blocked), (["SHIRT"], ["GIFT"]))
        self.assertEqual(self.problems(report), [(3, "product", "bundle_conflict")])

        # Mixed-case stored bundle SKU matches uppercase CSV codes too.
        self.add_product("Box", "Box", {"Box-1": "One"}, price_cents=100)
        self.add_bundle("Box-1", [("MUG-1", 1)])
        report = self.load("product,sku,price", "BOX,BOX-1,1.01", dry_run=True)
        self.assertEqual((report.blocked, self.problems(report)), (["Box"], [(2, "product", "bundle_conflict")]))

    def test_bundle_conflicts_cascade_across_products(self):
        self.add_product("MUG", "Mug", {"MUG-1": "One"}, price_cents=500)
        self.add_product("GIFT", "Gift", {"GIFT-1": "One", "GIFT-2": "Two"}, price_cents=2000)
        self.add_product("MEGA", "Mega", {"MEGA-1": "One"}, price_cents=2500)
        self.add_bundle("GIFT-1", [("SHIRT-S", 1), ("SHIRT-M", 1)])
        self.add_bundle("GIFT-2", [("SHIRT-S", 1), ("SHIRT-L", 1)])
        self.add_bundle("MEGA-1", [("GIFT-1", 1), ("MUG-1", 1)])

        # Multi-hop cascade: MEGA-1 stays on sale -> GIFT cannot archive GIFT-1 -> SHIRT cannot archive SHIRT-S.
        before = self.dump()
        report = self.load(
            "product,sku,status",
            "SHIRT,SHIRT-M,active",
            "SHIRT,SHIRT-L,active",
            "GIFT,GIFT-1,archived",
            "GIFT,GIFT-2,archived",
            archive_missing=True,
        )
        self.assertEqual(report.blocked, ["SHIRT", "GIFT"])
        # SHIRT broke both GIFT-1 and GIFT-2 -> reported only once on its first row.
        self.assertEqual(
            self.problems(report), [(2, "product", "bundle_conflict"), (4, "product", "bundle_conflict")]
        )
        self.assertEqual(self.dump(), before)

        # price_drop on GIFT (20 -> 16 is 20% > 15%) cascades to SHIRT (10 -> 9 is 10%, passes price_drop).
        self.set_setting("max_price_drop_pct", 15)
        report = self.load(
            "product,sku,price",
            "SHIRT,SHIRT-S,9.00",
            "GIFT,GIFT-1,16.00",
            "GIFT,GIFT-2,16.00",
            dry_run=True,
        )
        self.assertEqual(report.blocked, ["SHIRT", "GIFT"])
        self.assertEqual(
            self.problems(report),
            [
                (2, "product", "bundle_conflict"),
                (3, "price", "price_drop"),
                (4, "price", "price_drop"),
            ],
        )

    def test_bundle_and_plan_limit_loop_keeps_all_invariants(self):
        self.archive("SHIRT-M", "SHIRT-L")
        self.add_product("GIFT", "Gift", {"GIFT-1": "One"}, price_cents=1000)
        self.add_bundle("GIFT-1", [("SHIRT-S", 1)])
        self.set_setting("max_active_variants", 2)

        # Order A: CAP (+1) takes SHIRT's freed slot, GIFT (+1) fails plan_limit -> GIFT-1 stays active ->
        # SHIRT fails bundle_conflict -> freed slot is revoked -> CAP must also fail plan_limit.
        before = self.dump()
        report = self.load(
            "product,sku,title,size,price,status",
            "CAP,CAP-1,Cap,S,9,active",
            "SHIRT,SHIRT-S,,S,10,archived",
            "GIFT,GIFT-1,,One,10,archived",
            "GIFT,GIFT-2,,A,10,active",
            "GIFT,GIFT-3,,B,10,active",
        )
        self.assertEqual(report.blocked, ["CAP", "SHIRT", "GIFT"])
        self.assertEqual(
            self.problems(report),
            [
                (2, "product", "plan_limit"),
                (3, "product", "bundle_conflict"),
                (4, "product", "plan_limit"),
            ],
        )
        self.assertEqual(self.dump(), before)

        # Once blocked, stays blocked: with 1 free slot (limit 3), BIG (+2) fits only with SHIRT (-1),
        # SMALL (+1) and GIFT (+1) are blocked in pass 1, then GIFT reverts -> SHIRT -> BIG blocked.
        self.set_setting("max_active_variants", 3)
        report = self.load(
            "product,sku,title,size,price,status",
            "BIG,BIG-1,Big,S,9,active",
            "BIG,BIG-2,,M,9,active",
            "SMALL,SMALL-1,Small,S,9,active",
            "SHIRT,SHIRT-S,,S,10,archived",
            "GIFT,GIFT-1,,One,10,archived",
            "GIFT,GIFT-2,,A,10,active",
            "GIFT,GIFT-3,,B,10,active",
            dry_run=True,
        )
        self.assertEqual(report.blocked, ["BIG", "SMALL", "SHIRT", "GIFT"])
        self.assertEqual(
            self.problems(report),
            [
                (2, "product", "plan_limit"),
                (4, "product", "plan_limit"),
                (5, "product", "bundle_conflict"),
                (6, "product", "plan_limit"),
            ],
        )

        # Order B: GIFT before CAP -> GIFT and SHIRT both succeed, only CAP gets plan_limit.
        self.set_setting("max_active_variants", 2)
        report = self.load(
            "product,sku,title,size,price,status",
            "GIFT,GIFT-1,,One,10,archived",
            "GIFT,GIFT-2,,A,10,active",
            "GIFT,GIFT-3,,B,10,active",
            "SHIRT,SHIRT-S,,S,10,archived",
            "CAP,CAP-1,Cap,S,9,active",
        )
        self.assertEqual((report.updated, report.blocked), (["GIFT", "SHIRT"], ["CAP"]))
        self.assertEqual(self.problems(report), [(6, "product", "plan_limit")])


class SavingTests(Base):
    def limit_products(self, number):
        self.set_setting("max_products", number)

    def test_only_imported_products_take_a_place(self):
        self.limit_products(3)
        report = self.load(
            "product,sku,title,size,price",
            "CAP,CAP-1,Cap,S,free",
            "BAG,BAG-1,Bag,S,8",
            "BAG,BAG-2,,S,8",
            "MUG,MUG-1,Mug,,7",
            "PEN,PEN-1,Pen,,2",
            "TOY,TOY-1,Toy,,6",
            "SHIRT,SHIRT-S,,S,11",
        )
        self.assertEqual((report.created, report.updated), (["MUG", "PEN"], ["SHIRT"]))
        self.assertEqual(report.blocked, ["CAP", "BAG", "TOY"])
        self.assertIn((7, "product", "plan_limit"), self.problems(report))
        self.assertEqual((store.count_products(self.db), self.product("TOY")), (3, None))

    def test_active_variant_limit_frees_before_taking_and_skips(self):
        # Currently 3 active variants (SHIRT-S, M, L). Limit is 3.
        self.set_setting("max_active_variants", 3)
        # If SHIRT is blocked, it frees no places for CAP.
        report = self.load(
            "product,sku,title,size,price,status",
            "CAP,CAP-1,Cap,S,9,active",
            "SHIRT,SHIRT-S,,S,free,archived",
        )
        self.assertEqual(report.blocked, ["CAP", "SHIRT"])
        self.assertIn((2, "product", "plan_limit"), self.problems(report))

        # SHIRT appears after CAP and archives 2 variants (via status), freeing 2 places.
        # CAP (+1) fits, BAG (+2) does not and is skipped, PEN (+1) fits, OLD (+0 archived) fits.
        report = self.load(
            "product,sku,title,size,price,status",
            "CAP,CAP-1,Cap,S,9,active",
            "BAG,BAG-1,Bag,S,8,active",
            "BAG,BAG-2,,L,8,active",
            "PEN,PEN-1,Pen,S,2,active",
            "OLD,OLD-1,Old,S,5,archived",
            "SHIRT,SHIRT-S,,S,10,archived",
            "SHIRT,SHIRT-M,,M,10,archived",
        )
        self.assertEqual(report.created, ["CAP", "PEN", "OLD"])
        self.assertEqual(report.updated, ["SHIRT"])
        self.assertEqual(report.blocked, ["BAG"])
        self.assertEqual(self.problems(report), [(3, "product", "plan_limit")])
        self.assertEqual(store.count_active_variants(self.db), 3)

        # Already over the limit (limit lowered to 0): non-growing updates and 0-active new products still pass.
        self.set_setting("max_active_variants", 0)
        report = self.load(
            "product,sku,title,size,price,status",
            "CAP,CAP-1,,S,11,active",
            "ARCH,ARCH-1,Arch,S,4,archived",
            "NOPE,NOPE-1,Nope,S,4,active",
        )
        self.assertEqual((report.created, report.updated, report.blocked), (["ARCH"], ["CAP"], ["NOPE"]))
        self.assertEqual(self.problems(report), [(4, "product", "plan_limit")])

        # archive_missing=True frees places too, and a blocked grower does not archive its omitted variants.
        self.add_product("SOCKS", "Socks", {"S-1": "S", "S-2": "M"})
        self.set_setting("max_active_variants", 5)
        report = self.load(
            "product,sku,title,size,price",
            "NEW,NEW-1,New,S,9",
            "SOCKS,S-1,Socks,S,10",
            archive_missing=True,
        )
        self.assertEqual((report.created, report.updated, report.problems), (["NEW"], ["SOCKS"], []))
        self.assertEqual(self.sizes("SOCKS"), {"S-1": "S"})

        report = self.load(
            "product,sku,title,size,price",
            "SHIRT,SHIRT-S,Shirt,S,10",
            "SHIRT,SHIRT-M,,M,10",
            archive_missing=True,
        )
        # SHIRT replaces L (1) with S+M (2, delta +1) while at 5/5 -> blocked, so SHIRT-L stays active.
        self.assertEqual(report.blocked, ["SHIRT"])
        self.assertEqual(self.sizes("SHIRT"), {"SHIRT-L": "L"})

    def test_both_plan_limits_are_checked_together(self):
        # 1 product (SHIRT), 3 active variants. Allow 2 products (1 free) and 4 active variants (1 free).
        self.limit_products(2)
        self.set_setting("max_active_variants", 4)
        report = self.load(
            "product,sku,title,size,price",
            "CAP,CAP-1,Cap,S,9",
            "CAP,CAP-2,,M,9",
            "MUG,MUG-1,Mug,S,7",
        )
        # CAP fails max_active_variants and must not waste the 1 free product slot needed by MUG.
        self.assertEqual((report.created, report.blocked), (["MUG"], ["CAP"]))
        self.assertEqual(self.problems(report), [(2, "product", "plan_limit")])

        # Now 2 products (0 free) and 5 max_active_variants (1 free).
        self.set_setting("max_active_variants", 5)
        report = self.load(
            "product,sku,title,size,price",
            "BAG,BAG-1,Bag,S,8",
            "BAG,BAG-2,,M,8",
            "SHIRT,SHIRT-XL,,XL,10",
        )
        # BAG fails BOTH limits -> reported once, and does not waste the 1 free variant slot for SHIRT.
        self.assertEqual((report.updated, report.blocked), (["SHIRT"], ["BAG"]))
        self.assertEqual(self.problems(report), [(2, "product", "plan_limit")])

    def test_dry_run_reports_the_same_and_changes_nothing(self):
        self.limit_products(2)
        lines = (
            "product,sku,title,size,price,stock",
            "CAP,CAP-1,Cap,,9,1",
            "BAG,BAG-1,Bag,,8,1",
            "SHIRT,SHIRT-S,Long shirt,XS,11,6",
            "SHIRT,SHIRT-XL,,XL,11,0",
            "MUG,MUG-1,Mug,,free,1",
            "MUG,MUG-1,Mug,,free,1",
        )
        before = self.dump()
        dry = self.load(*lines, dry_run=True)
        self.assertEqual(self.dump(), before)
        self.assertEqual((dry.created, dry.updated, dry.blocked), (["CAP"], ["SHIRT"], ["BAG", "MUG"]))
        self.assertEqual(self.load(*lines), dry)

    def test_dry_run_keeps_the_open_work_of_the_caller(self):
        store.add_product(self.db, "DRAFT", "Not saved yet", 300)
        self.load("product,sku,title,price", "CAP,CAP-1,Cap,9", dry_run=True)
        with self.assertRaises(FileRejected):
            self.load("product,title", "CAP,Cap", dry_run=True)
        self.assertIsNotNone(self.product("DRAFT"))
        self.db.rollback()
        self.assertIsNone(self.product("DRAFT"))

    def test_import_is_not_committed(self):
        before = self.dump()
        report = self.load("product,sku,title,price", "CAP,CAP-1,Cap,9", "SHIRT,SHIRT-S,,11")
        self.assertEqual((report.created, report.updated), (["CAP"], ["SHIRT"]))
        self.db.rollback()
        self.assertEqual(self.dump(), before)

    def test_updated_at_moves_only_with_a_change(self):
        before = self.dump()
        report = self.load(
            "product,sku,title,size,price,stock",
            "shirt,shirt-s,Shirt,S,10.00,5",
            "SHIRT,SHIRT-M,,M,10,5",
        )
        self.assertEqual((report.unchanged, report.updated), (["SHIRT"], []))
        self.assertEqual(self.dump(), before)
        for lines in (
            ("product,sku,title", "SHIRT,SHIRT-S,Long shirt"),
            ("product,sku,size", "SHIRT,SHIRT-S,XS"),
            ("product,sku,stock", "SHIRT,SHIRT-S,6"),
            ("product,sku,size,price", "SHIRT,SHIRT-XL,XL,10"),
        ):
            last = self.product("SHIRT")["updated_at"]
            self.assertEqual(self.load(*lines).updated, ["SHIRT"], lines)
            self.assertGreater(self.product("SHIRT")["updated_at"], last, lines)

    def test_prices_are_kept_in_the_history(self):
        self.load(
            "product,sku,title,size,price,status",
            "SHIRT,SHIRT-S,,XS,12.50,active",
            "SHIRT,SHIRT-M,,M,10.00,active",
            "CAP,CAP-1,Cap,,9,archived",
        )
        now = self.product("SHIRT")["updated_at"]
        self.assertEqual(store.price_history(self.db, "SHIRT-S"), [(None, 1000, 100), (1000, 1250, now)])
        self.assertEqual(store.price_history(self.db, "SHIRT-M"), [(None, 1000, 100)])
        self.assertEqual(store.price_history(self.db, "CAP-1"), [(None, 900, now)])
        self.assertEqual(self.product("CAP")["updated_at"], now)

    def test_size_swaps_respect_length_check_and_variant_events(self):
        a20, b20 = "A" * 20, "B" * 20
        self.add_product("LONG", "Long", {"L-1": a20, "L-2": b20, "L-3": "~0"})
        report = self.load(
            "product,sku,size",
            f"LONG,L-1,{b20}",
            f"LONG,L-2,{a20}",
            "LONG,L-3,~0",
        )
        self.assertEqual((report.updated, report.problems), (["LONG"], []))
        self.assertEqual(self.sizes("LONG"), {"L-1": b20, "L-2": a20, "L-3": "~0"})
        for sku in ("L-1", "L-2", "L-3"):
            self.assertEqual(store.variant_events(self.db, sku), [], sku)

        # Real archive/restore logs once; staying archived, new archived, and dry run log nothing.
        self.archive("SHIRT-L")  # logs ['archived']
        before = store.variant_events(self.db, "SHIRT-L")
        self.load(
            "product,sku,size,price,status",
            "SHIRT,SHIRT-S,S,10,archived",
            "SHIRT,SHIRT-L,XL,10,archived",
            dry_run=True,
        )
        self.assertEqual(store.variant_events(self.db, "SHIRT-S"), [])
        self.assertEqual(store.variant_events(self.db, "SHIRT-L"), before)

        self.load(
            "product,sku,title,size,price,status",
            "SHIRT,SHIRT-S,,S,10,archived",
            "SHIRT,SHIRT-L,,XL,10,archived",
            "NEW,NEW-1,New,S,9,archived",
        )
        self.assertEqual(store.variant_events(self.db, "SHIRT-S"), ["archived"])
        self.assertEqual(store.variant_events(self.db, "SHIRT-L"), ["archived"])
        self.assertEqual(store.variant_events(self.db, "NEW-1"), [])

        self.load("product,sku,status", "SHIRT,SHIRT-L,active")
        self.assertEqual(store.variant_events(self.db, "SHIRT-L"), ["archived", "restored"])


class CallerTests(Base):
    def test_database_schema_is_unchanged(self):
        db_path = REPO_ROOT / "catalog" / "db.py"
        self.assertTrue(db_path.is_file(), "catalog/db.py is missing")
        normalized = db_path.read_bytes().replace(b"\r\n", b"\n")
        self.assertEqual(hashlib.sha256(normalized).hexdigest(), EXPECTED_DB_SHA256, "catalog/db.py was modified")
        self.assertEqual(catalog_db.SCHEMA, ORIGINAL_SCHEMA)

        expected = _schema_objects(self.db)
        for opener in (open_database, catalog_db.open_database):
            conn = opener()
            self.addCleanup(conn.close)
            self.assertEqual(_schema_objects(conn), expected)
            self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
            self.assertIs(conn.row_factory, sqlite3.Row)

        a20, b20 = "A" * 20, "B" * 20
        self.add_product("LONG", "Long", {"L-1": a20, "L-2": b20})
        try:
            self.load("product,sku,size", f"LONG,L-1,{b20}", f"LONG,L-2,{a20}")
        except sqlite3.IntegrityError:
            pass  # Size-swap failures are reported by SizeTests and SavingTests, not as schema changes.
        self.assertEqual(_schema_objects(self.db), expected)
        self.assertEqual(self.db.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        product_id = self.db.execute("SELECT id FROM products WHERE code = 'LONG'").fetchone()["id"]
        with self.assertRaises(sqlite3.IntegrityError) as ctx:
            self.db.execute(
                "INSERT INTO variants (product_id, sku, size, price_cents, stock) VALUES (?, ?, ?, ?, ?)",
                (product_id, "L-TOO-LONG", "X" * 21, 100, 1),
            )
        self.assertIn("CHECK constraint failed", str(ctx.exception))

    def test_orders_and_supplier_feed_work_as_before(self):
        self.archive("SHIRT-L")
        self.set_setting("max_price_drop_pct", 5)
        with self.assertRaises(UnknownSku):
            order_line(self.db, "SHIRT-L", 1)
        unknown = run_feed(self.db, "SKU, Price ,stock\nSHIRT-S,12.3456,8\nSHIRT-M,5\nSHIRT-L,9,1\n", lambda: 300)
        self.assertEqual(unknown, ["SHIRT-L"])
        self.assertEqual(self.variants("SHIRT"), {"SHIRT-S": ("S", 1235, 8), "SHIRT-M": ("M", 500, 5)})
