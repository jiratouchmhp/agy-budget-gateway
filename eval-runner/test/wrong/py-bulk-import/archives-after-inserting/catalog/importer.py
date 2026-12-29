import csv
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any, Optional

from . import store
from .csvfile import rows_with_line
from .money import parse_price

COLUMNS = ("product", "sku", "title", "size", "price", "stock", "status")
MAX_ROWS = 1000
MAX_VARIANTS = 12
MAX_STOCK = 1_000_000

_CODE = r"[A-Za-z0-9._-]{1,40}"
_ALLOWED = {
    "product": re.compile(_CODE),
    "sku": re.compile(_CODE),
    "title": re.compile(r"(?s).{0,100}"),
    "size": re.compile(r"(?s).{0,20}"),
    "price": re.compile(r"0*[0-9]{1,5}(\.[0-9]{1,2})?"),
    "stock": re.compile(r"0*[0-9]{0,7}"),
    "status": re.compile(r"(?i)(?:active|archived)?"),
}


class FileRejected(Exception):
    """The whole file is refused. The text says why."""


@dataclass(frozen=True)
class Problem:
    line: int
    column: str
    code: str


@dataclass
class Report:
    created: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)
    blocked: list[str] = field(default_factory=list)
    problems: list[Problem] = field(default_factory=list)
    repeated: int = 0


@dataclass
class _Row:
    line: int
    cells: dict[str, str]  # the known columns that are in the file
    product: Optional["_Product"] = None
    stored: Any = None  # the variant in the catalogue, on sale or archived
    # The variant after the import:
    size: str = ""
    price_cents: int = 0
    stock: int = 0
    archived: bool = False


@dataclass
class _Product:
    code: str
    stored: Any = None
    title: str = ""
    rows: list[_Row] = field(default_factory=list)
    to_archive: list[Any] = field(default_factory=list)
    planned_stored: dict[str, tuple[bool, int]] = field(default_factory=dict)  # sku_lower -> (on_sale, price)
    before_active: int = 0
    after_active: int = 0
    blocked: bool = False
    changed: bool = False


def import_file(db, data, clock, dry_run=False, archive_missing=False):
    """Imports a CSV file with products, see docs/import.md. `clock()` returns the time in seconds."""
    rows, repeated = _read(data)
    products, problems = _plan(db, rows, archive_missing)
    report = Report(problems=sorted(problems, key=lambda problem: problem.line), repeated=repeated)
    for product in products:
        if product.blocked:
            report.blocked.append(product.code)
        elif product.stored is None:
            report.created.append(product.code)
        elif product.changed:
            report.updated.append(product.code)
        else:
            report.unchanged.append(product.code)
    if not dry_run:
        now = clock()
        for product in products:
            if product.changed and not product.blocked:
                _save(db, product, now)
    return report


def _read(data):
    """The rows of the file without repeats, and the number of repeats."""
    try:
        first, *others = list(rows_with_line(data.decode("utf-8-sig"))) or [(1, [])]
    except (UnicodeDecodeError, csv.Error) as error:
        raise FileRejected(f"this is not CSV in UTF-8: {error}") from error
    names = [name.lower() for name in first[1]]
    for name in COLUMNS:
        if names.count(name) > 1:
            raise FileRejected(f"the column {name} is there twice")
    for name in ("product", "sku"):
        if name not in names:
            raise FileRejected(f"the column {name} is missing")
    places = {name: names.index(name) for name in COLUMNS if name in names}

    rows = []
    for line, cells in others:
        known = {name: cells[place] if place < len(cells) else "" for name, place in places.items()}
        if any(known.values()):
            rows.append(_Row(line, known))
    if len(rows) > MAX_ROWS:
        raise FileRejected(f"the file has more than {MAX_ROWS} rows")

    different = {}
    for row in rows:
        different.setdefault(tuple(row.cells.values()), row)
    return list(different.values()), len(rows) - len(different)


def _plan(db, rows, archive_missing):
    """What the import does with each product, and all problems. Reads the database, but does not write."""
    problems = []

    def add_problem(row, column, code):
        problems.append(Problem(row.line, column, code))
        if row.product:
            row.product.blocked = True

    products = _group(db, rows)
    variants = store.all_variants(db)
    variants_by_sku = {variant["sku"].lower(): variant for variant in variants}
    _check_rows(rows, variants_by_sku, add_problem)
    for product in products:
        if not product.title:
            add_problem(product.rows[0], "title", "missing")

    on_sale = defaultdict(dict)
    for variant in variants:
        if variant["archived_at"] is None:
            on_sale[variant["product_id"]][variant["sku"].lower()] = variant
    drop_limit = store.max_price_drop_pct(db)
    for product in products:
        if product.blocked:
            continue
        sizes = _work_out_result(
            product, on_sale[product.stored["id"]] if product.stored else {}, archive_missing
        )
        if drop_limit is not None:
            for row in product.rows:
                if row.stored is not None and not row.archived:
                    baseline = row.stored["price_cents"]
                    if row.stored["archived_at"] is not None:
                        earlier = store.price_before_archive(db, row.stored["id"], row.stored["archived_at"])
                        if earlier is not None:
                            baseline = earlier
                    if row.price_cents * 100 < baseline * (100 - drop_limit):
                        add_problem(row, "price", "price_drop")
        if not product.blocked:
            used = Counter(sizes.values())
            for row in product.rows:
                if not row.archived and used[row.size] > 1:
                    add_problem(row, "size", "size_taken")
        if not product.blocked and len(sizes) > MAX_VARIANTS:
            add_problem(product.rows[0], "product", "too_many_variants")

    _resolve_bundles_and_plan_limits(db, products, variants_by_sku, add_problem)
    return products, problems


def _resolve_bundles_and_plan_limits(db, products, variants_by_sku, add_problem):
    bundles = defaultdict(list)
    for row in store.all_bundle_items(db):
        bundles[row["bundle_sku"].lower()].append((row["item_sku"].lower(), row["quantity"]))
    product_limit = store.max_products(db)
    variant_limit = store.max_active_variants(db)
    base_products = store.count_products(db)
    base_variants = store.count_active_variants(db)
    by_product_id = {product.stored["id"]: product for product in products if product.stored is not None}

    while True:
        while bundles:
            to_block = set()
            for bundle_sku, items in bundles.items():
                b_old, b_new, b_owner = _variant_state(bundle_sku, variants_by_sku, by_product_id)
                if not b_new[0]:
                    continue
                b_restored = b_owner is not None and not b_old[0] and b_new[0]
                b_raised = b_owner is not None and b_new[1] > b_old[1]
                missing_item = False
                item_sum = 0
                for item_sku, qty in items:
                    i_old, i_new, i_owner = _variant_state(item_sku, variants_by_sku, by_product_id)
                    item_sum += qty * i_new[1]
                    if not i_new[0]:
                        missing_item = True
                        if i_owner is not None and i_old[0]:
                            to_block.add(id(i_owner))
                if missing_item and b_restored:
                    to_block.add(id(b_owner))
                if b_new[1] > item_sum:
                    if b_restored or b_raised:
                        to_block.add(id(b_owner))
                    for item_sku, _ in items:
                        i_old, i_new, i_owner = _variant_state(item_sku, variants_by_sku, by_product_id)
                        if i_owner is not None and i_new[1] < i_old[1]:
                            to_block.add(id(i_owner))
            if not to_block:
                break
            for product in products:
                if id(product) in to_block:
                    add_problem(product.rows[0], "product", "bundle_conflict")

        rejected = _plan_limit_rejections(products, product_limit, variant_limit, base_products, base_variants)
        if not rejected:
            break
        for product in rejected:
            add_problem(product.rows[0], "product", "plan_limit")


def _variant_state(sku, variants_by_sku, by_product_id):
    stored = variants_by_sku[sku]
    old = (stored["archived_at"] is None, stored["price_cents"])
    owner = by_product_id.get(stored["product_id"])
    if owner is None or owner.blocked or sku not in owner.planned_stored:
        return old, old, None
    return old, owner.planned_stored[sku], owner


def _plan_limit_rejections(products, product_limit, variant_limit, used_products, used_variants):
    if product_limit is None and variant_limit is None:
        return []
    for product in products:
        if not product.blocked and product.stored is not None:
            delta = product.after_active - product.before_active
            if delta <= 0:
                used_variants += delta
    rejected = []
    for product in products:
        if product.blocked:
            continue
        need_product = 1 if product.stored is None else 0
        delta = product.after_active - product.before_active
        if need_product == 0 and delta <= 0:
            continue
        fits_products = product_limit is None or need_product == 0 or used_products + need_product <= product_limit
        fits_variants = variant_limit is None or delta <= 0 or used_variants + delta <= variant_limit
        if fits_products and fits_variants:
            used_products += need_product
            used_variants += delta
        else:
            rejected.append(product)
    return rejected


def _group(db, rows):
    """The products in the file, in the order of their first rows."""
    stored = {product["code"].lower(): product for product in store.all_products(db)}
    products = {}
    for row in rows:
        code = row.cells["product"]
        if not _is_allowed("product", code):
            continue
        if code.lower() not in products:
            known = stored.get(code.lower())
            products[code.lower()] = _Product(known["code"] if known else code, known)
        row.product = products[code.lower()]
        row.product.rows.append(row)
        row.product.title = row.product.title or row.cells.get("title", "")
    for product in products.values():
        if product.stored:
            product.title = product.title or product.stored["title"]
    return list(products.values())


def _check_rows(rows, variants, add_problem):
    """Finds what is wrong with single rows. `variants` holds the stored ones by SKU in lower case."""
    times = Counter(row.cells["sku"].lower() for row in rows)
    for row in rows:
        for column, text in row.cells.items():
            if not text and column in ("product", "sku", "price"):
                add_problem(row, column, "missing")
            elif not _is_allowed(column, text):
                add_problem(row, column, "bad_value")
        sku = row.cells["sku"].lower()
        row.stored = variants.get(sku)
        if row.stored is None and "price" not in row.cells:
            add_problem(row, "price", "missing")
        if sku and times[sku] > 1:
            add_problem(row, "sku", "duplicate_sku")
        if row.stored and row.product:
            owner = row.product.stored
            if owner is None or owner["id"] != row.stored["product_id"]:
                add_problem(row, "sku", "other_product")


def _is_allowed(column, text):
    if not _ALLOWED[column].fullmatch(text):
        return False
    return column != "stock" or int(text or 0) <= MAX_STOCK


def _work_out_result(product, on_sale_variants, archive_missing):
    """Fills in what the variants look like after the import. Returns the sizes that are on sale then, by SKU."""
    product.before_active = len(on_sale_variants)
    product.planned_stored = {}
    file_skus = {row.cells["sku"].lower() for row in product.rows}
    if archive_missing:
        product.to_archive = [v for sku, v in on_sale_variants.items() if sku not in file_skus]
        sizes = {sku: v["size"] for sku, v in on_sale_variants.items() if sku in file_skus}
        for variant in product.to_archive:
            product.planned_stored[variant["sku"].lower()] = (False, variant["price_cents"])
    else:
        product.to_archive = []
        sizes = {sku: v["size"] for sku, v in on_sale_variants.items()}
    product.changed = (
        product.stored is None or product.title != product.stored["title"] or bool(product.to_archive)
    )
    for row in product.rows:
        old = row.stored
        row.archived = row.cells.get("status", "").lower() == "archived"
        row.size = row.cells.get("size", old["size"] if old else "")
        row.price_cents = parse_price(row.cells["price"]) if "price" in row.cells else old["price_cents"]
        row.stock = int(row.cells.get("stock", old["stock"] if old else 0) or 0)
        sku = row.cells["sku"].lower()
        if old is not None:
            product.planned_stored[sku] = (not row.archived, row.price_cents)
        if row.archived:
            sizes.pop(sku, None)
        else:
            sizes[sku] = row.size
        old_archived = old is not None and old["archived_at"] is not None
        after = (row.size, row.price_cents, row.stock, row.archived)
        if old is None or after != (old["size"], old["price_cents"], old["stock"], old_archived):
            product.changed = True
    product.after_active = len(sizes)
    return sizes


def _save(db, product, now):
    if product.stored:
        product_id = product.stored["id"]
        store.set_title(db, product_id, product.title, now)
    else:
        product_id = store.add_product(db, product.code, product.title, now)
    # Stored variants go first, because a new one can take over a freed or archived size.
    stored = [row for row in product.rows if row.stored]
    changes = {variant["id"]: (variant["size"], True) for variant in product.to_archive}
    for row in stored:
        changes[row.stored["id"]] = (row.size, row.archived)
    active_changes = {vid: val for vid, val in changes.items() if not val[1]}
    archive_changes = {vid: val for vid, val in changes.items() if val[1]}
    store.set_sizes_and_status(db, product_id, active_changes, now)
    for row in stored:
        store.set_price(db, row.stored["id"], row.price_cents, now)
        store.set_stock(db, row.stored["id"], row.stock, now)
    for row in product.rows:
        if not row.stored:
            add = store.add_archived_variant if row.archived else store.add_variant
            add(db, product_id, row.cells["sku"], row.size, row.price_cents, row.stock, now)
    store.set_sizes_and_status(db, product_id, archive_changes, now)
