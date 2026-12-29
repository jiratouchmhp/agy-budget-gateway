from contextlib import contextmanager
import csv
from dataclasses import dataclass, field
import io
import re
import sqlite3

from .store import all_bundle_items, max_active_variants, max_price_drop_pct, max_products

_KNOWN_COLUMNS = ("product", "sku", "title", "size", "price", "stock", "status")
_COLUMN_ORDER = {name: idx for idx, name in enumerate(_KNOWN_COLUMNS)}

_MAX_ROWS = 1000
_MAX_ACTIVE_PER_PRODUCT = 12
_MAX_TITLE_LEN = 100
_MAX_SIZE_LEN = 20
_MAX_PRICE_CENTS = 9_999_999
_MAX_STOCK = 1_000_000

_CODE_RE = re.compile(r"[A-Za-z0-9._-]{1,40}")
_STOCK_RE = re.compile(r"[0-9]+")
_PRICE_RE = re.compile(r"([0-9]+)(?:\.([0-9]{1,2}))?")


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


@dataclass(slots=True)
class _StoredProduct:
    id: int
    code: str
    key: str
    title: str
    updated_at: int


@dataclass(slots=True)
class _StoredVariant:
    id: int
    product_id: int
    product_key: str
    sku: str
    key: str
    size: str
    price_cents: int
    stock: int
    archived_at: int | None


@dataclass(slots=True)
class _ParsedRow:
    line: int
    raw: dict[str, str]
    product_key: str | None
    product_code: str
    sku_key: str | None
    sku_code: str
    title: str | None
    size: str | None
    price_cents: int | None
    stock: int | None
    active: bool


@dataclass(slots=True)
class _PlannedVariant:
    sku_key: str
    sku_code: str
    stored: _StoredVariant | None
    row: _ParsedRow | None
    size: str
    price_cents: int
    stock: int
    active: bool


@dataclass(slots=True)
class _ProductPlan:
    key: str
    code: str
    stored: _StoredProduct | None
    rows: list[_ParsedRow]
    title: str = ""
    stored_active_count: int = 0
    planned_active_count: int = 0
    variants: dict[str, _PlannedVariant] = field(default_factory=dict)
    has_changes: bool = False
    blocked: bool = False


def import_file(db, data, clock, dry_run=False, archive_missing=False):
    """Imports a CSV file with products, see docs/import.md. `clock()` returns the time in seconds."""
    present, raw_rows, repeated = _parse_csv(data)
    stored_products, stored_variants, variants_by_product, total_products, total_active = _load_catalog(db)

    plans, problems = _validate_rows(
        present,
        raw_rows,
        stored_products,
        stored_variants,
        variants_by_product,
        archive_missing,
    )
    _check_price_drops(db, plans, problems)
    _check_sizes(plans, problems)
    _check_variant_counts(plans, problems)
    _check_bundles_and_plan_limits(db, plans, stored_variants, total_products, total_active, problems)

    problems.sort(key=lambda p: (p.line, _COLUMN_ORDER.get(p.column, len(_KNOWN_COLUMNS)), p.code))
    report = Report(problems=problems, repeated=repeated)
    to_write = []
    for plan in plans:
        if plan.blocked:
            report.blocked.append(plan.code)
        elif plan.stored is None:
            report.created.append(plan.code)
            to_write.append(plan)
        elif plan.has_changes:
            report.updated.append(plan.code)
            to_write.append(plan)
        else:
            report.unchanged.append(plan.code)

    if not dry_run and to_write:
        now = clock()
        with _write_transaction(db):
            for plan in to_write:
                if plan.stored is None:
                    _create_product(db, plan, now)
                else:
                    _update_product(db, plan, now)

    return report


def _parse_csv(data):
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise FileRejected("file is not valid UTF-8") from exc

    reader = csv.reader(io.StringIO(text, newline=""))
    try:
        header = next(reader)
    except StopIteration as exc:
        raise FileRejected("file has no header row") from exc
    except csv.Error as exc:
        raise FileRejected(f"invalid CSV: {exc}") from exc

    col_index = {}
    for idx, cell in enumerate(header):
        name = cell.strip().lower()
        if name in _COLUMN_ORDER:
            if name in col_index:
                raise FileRejected(f"duplicate column: {name}")
            col_index[name] = idx

    if "product" not in col_index or "sku" not in col_index:
        raise FileRejected("file must contain 'product' and 'sku' columns")

    present_cols = tuple(col for col in _KNOWN_COLUMNS if col in col_index)
    present_set = frozenset(present_cols)
    rows = []
    seen = set()
    row_count = 0
    repeated = 0

    while True:
        start_line = reader.line_num + 1
        try:
            raw_row = next(reader)
        except StopIteration:
            break
        except csv.Error as exc:
            raise FileRejected(f"invalid CSV: {exc}") from exc

        row_len = len(raw_row)
        values = {
            col: raw_row[col_index[col]].strip() if col_index[col] < row_len else ""
            for col in present_cols
        }
        if not any(values.values()):
            continue

        row_count += 1
        if row_count > _MAX_ROWS:
            raise FileRejected(f"file has more than {_MAX_ROWS} rows")

        repeat_key = tuple(values[col] for col in present_cols)
        if repeat_key in seen:
            repeated += 1
            continue
        seen.add(repeat_key)
        rows.append((start_line, values))

    return present_set, rows, repeated


def _load_catalog(db):
    product_rows = db.execute("SELECT id, code, title, updated_at FROM products ORDER BY id").fetchall()
    stored_products = {}
    product_key_by_id = {}
    for row in product_rows:
        key = row["code"].lower()
        product = _StoredProduct(
            id=row["id"],
            code=row["code"],
            key=key,
            title=row["title"],
            updated_at=row["updated_at"],
        )
        stored_products[key] = product
        product_key_by_id[product.id] = key

    variant_rows = db.execute(
        "SELECT id, product_id, sku, size, price_cents, stock, archived_at FROM variants ORDER BY id"
    ).fetchall()
    stored_variants = {}
    variants_by_product = {}
    total_active = 0
    for row in variant_rows:
        pkey = product_key_by_id[row["product_id"]]
        vkey = row["sku"].lower()
        variant = _StoredVariant(
            id=row["id"],
            product_id=row["product_id"],
            product_key=pkey,
            sku=row["sku"],
            key=vkey,
            size=row["size"],
            price_cents=row["price_cents"],
            stock=row["stock"],
            archived_at=row["archived_at"],
        )
        stored_variants[vkey] = variant
        variants_by_product.setdefault(pkey, []).append(variant)
        if variant.archived_at is None:
            total_active += 1

    return stored_products, stored_variants, variants_by_product, len(product_rows), total_active


def _parse_price_cents(text):
    match = _PRICE_RE.fullmatch(text)
    if match is None:
        return None
    whole, frac = match.group(1), match.group(2) or ""
    whole_trimmed = whole.lstrip("0") or "0"
    if len(whole_trimmed) > 5:
        return None
    cents = int(whole_trimmed) * 100 + int(frac.ljust(2, "0"))
    return cents if cents <= _MAX_PRICE_CENTS else None


def _parse_stock(text):
    if _STOCK_RE.fullmatch(text) is None:
        return None
    trimmed = text.lstrip("0") or "0"
    if len(trimmed) > 7:
        return None
    value = int(trimmed)
    return value if value <= _MAX_STOCK else None


def _validate_rows(present, raw_rows, stored_products, stored_variants, variants_by_product, archive_missing):
    has_title = "title" in present
    has_size = "size" in present
    has_price = "price" in present
    has_stock = "stock" in present
    has_status = "status" in present

    problems = []
    rows_by_product = {}
    rows_by_sku = {}
    blocked_products = set()

    for line, raw in raw_rows:
        row_has_problem = False

        prod_raw = raw["product"]
        product_key = None
        if prod_raw == "":
            problems.append(Problem(line, "product", "missing"))
            row_has_problem = True
        elif _CODE_RE.fullmatch(prod_raw) is None:
            problems.append(Problem(line, "product", "bad_value"))
            row_has_problem = True
        else:
            product_key = prod_raw.lower()

        sku_raw = raw["sku"]
        sku_key = None
        if sku_raw == "":
            problems.append(Problem(line, "sku", "missing"))
            row_has_problem = True
        elif _CODE_RE.fullmatch(sku_raw) is None:
            problems.append(Problem(line, "sku", "bad_value"))
            row_has_problem = True
        else:
            sku_key = sku_raw.lower()

        title = None
        if has_title:
            title_raw = raw["title"]
            if len(title_raw) > _MAX_TITLE_LEN:
                problems.append(Problem(line, "title", "bad_value"))
                row_has_problem = True
            elif title_raw != "":
                title = title_raw

        size = None
        if has_size:
            size_raw = raw["size"]
            if len(size_raw) > _MAX_SIZE_LEN:
                problems.append(Problem(line, "size", "bad_value"))
                row_has_problem = True
            else:
                size = size_raw

        price_cents = None
        if has_price:
            price_raw = raw["price"]
            if price_raw == "":
                problems.append(Problem(line, "price", "missing"))
                row_has_problem = True
            else:
                parsed_price = _parse_price_cents(price_raw)
                if parsed_price is None:
                    problems.append(Problem(line, "price", "bad_value"))
                    row_has_problem = True
                else:
                    price_cents = parsed_price
        elif sku_key is not None and sku_key not in stored_variants:
            problems.append(Problem(line, "price", "missing"))
            row_has_problem = True

        stock = None
        if has_stock:
            stock_raw = raw["stock"]
            if stock_raw == "":
                stock = 0
            else:
                parsed_stock = _parse_stock(stock_raw)
                if parsed_stock is None:
                    problems.append(Problem(line, "stock", "bad_value"))
                    row_has_problem = True
                else:
                    stock = parsed_stock

        active = True
        if has_status:
            status_raw = raw["status"]
            if status_raw != "":
                status_lower = status_raw.lower()
                if status_lower == "active":
                    active = True
                elif status_lower == "archived":
                    active = False
                else:
                    problems.append(Problem(line, "status", "bad_value"))
                    row_has_problem = True

        if product_key is not None and sku_key is not None:
            stored_v = stored_variants.get(sku_key)
            if stored_v is not None and stored_v.product_key != product_key:
                problems.append(Problem(line, "sku", "other_product"))
                row_has_problem = True

        parsed = _ParsedRow(
            line=line,
            raw=raw,
            product_key=product_key,
            product_code=prod_raw,
            sku_key=sku_key,
            sku_code=sku_raw,
            title=title,
            size=size,
            price_cents=price_cents,
            stock=stock,
            active=active,
        )
        if sku_key is not None:
            rows_by_sku.setdefault(sku_key, []).append(parsed)
        if product_key is not None:
            rows_by_product.setdefault(product_key, []).append(parsed)
            if row_has_problem:
                blocked_products.add(product_key)

    for sku_rows in rows_by_sku.values():
        if len(sku_rows) > 1:
            for row in sku_rows:
                problems.append(Problem(row.line, "sku", "duplicate_sku"))
                if row.product_key is not None:
                    blocked_products.add(row.product_key)

    plans = []
    for pkey, prows in rows_by_product.items():
        stored_p = stored_products.get(pkey)
        code = stored_p.code if stored_p is not None else prows[0].product_code

        if stored_p is None:
            if not has_title or all(r.raw["title"] == "" for r in prows):
                problems.append(Problem(prows[0].line, "title", "missing"))
                blocked_products.add(pkey)

        if pkey in blocked_products:
            plans.append(_ProductPlan(key=pkey, code=code, stored=stored_p, rows=prows, blocked=True))
            continue

        plans.append(
            _build_product_plan(
                pkey,
                code,
                stored_p,
                prows,
                variants_by_product.get(pkey, ()),
                stored_variants,
                archive_missing,
            )
        )

    return plans, problems


def _build_product_plan(pkey, code, stored_p, prows, existing_variants, stored_variants, archive_missing):
    first_title = next((r.title for r in prows if r.title is not None), None)
    planned_title = first_title if first_title is not None else stored_p.title

    planned_variants = {}
    seen_skus = set()
    for row in prows:
        assert row.sku_key is not None
        seen_skus.add(row.sku_key)
        stored_v = stored_variants.get(row.sku_key)
        if stored_v is not None:
            size = stored_v.size if row.size is None else row.size
            price_cents = stored_v.price_cents if row.price_cents is None else row.price_cents
            stock = stored_v.stock if row.stock is None else row.stock
            sku_code = stored_v.sku
        else:
            size = "" if row.size is None else row.size
            assert row.price_cents is not None
            price_cents = row.price_cents
            stock = 0 if row.stock is None else row.stock
            sku_code = row.sku_code

        planned_variants[row.sku_key] = _PlannedVariant(
            sku_key=row.sku_key,
            sku_code=sku_code,
            stored=stored_v,
            row=row,
            size=size,
            price_cents=price_cents,
            stock=stock,
            active=row.active,
        )

    for stored_v in existing_variants:
        if stored_v.key in seen_skus:
            continue
        was_active = stored_v.archived_at is None
        planned_variants[stored_v.key] = _PlannedVariant(
            sku_key=stored_v.key,
            sku_code=stored_v.sku,
            stored=stored_v,
            row=None,
            size=stored_v.size,
            price_cents=stored_v.price_cents,
            stock=stored_v.stock,
            active=False if (archive_missing and was_active) else was_active,
        )

    stored_active_count = sum(1 for v in existing_variants if v.archived_at is None)
    planned_active_count = sum(1 for v in planned_variants.values() if v.active)

    has_changes = stored_p is None or planned_title != stored_p.title
    if not has_changes:
        for v in planned_variants.values():
            if v.stored is None:
                has_changes = True
                break
            was_active = v.stored.archived_at is None
            if (
                v.active != was_active
                or v.size != v.stored.size
                or v.price_cents != v.stored.price_cents
                or v.stock != v.stored.stock
            ):
                has_changes = True
                break

    return _ProductPlan(
        key=pkey,
        code=code,
        stored=stored_p,
        rows=prows,
        title=planned_title,
        stored_active_count=stored_active_count,
        planned_active_count=planned_active_count,
        variants=planned_variants,
        has_changes=has_changes,
    )


def _baseline_price(db, stored_v):
    if stored_v.archived_at is None:
        return stored_v.price_cents
    row = db.execute(
        "SELECT new_cents FROM price_history "
        "WHERE variant_id = ? AND changed_at < ? "
        "ORDER BY changed_at DESC, id DESC LIMIT 1",
        (stored_v.id, stored_v.archived_at),
    ).fetchone()
    return stored_v.price_cents if row is None else row["new_cents"]


def _check_price_drops(db, plans, problems):
    drop_pct = max_price_drop_pct(db)
    if drop_pct is None:
        return
    min_factor = 100 - drop_pct
    for plan in plans:
        if plan.blocked:
            continue
        violated = False
        for v in plan.variants.values():
            if v.row is None or v.stored is None or not v.active:
                continue
            baseline = _baseline_price(db, v.stored)
            if v.price_cents * 100 < baseline * min_factor:
                problems.append(Problem(v.row.line, "price", "price_drop"))
                violated = True
        if violated:
            plan.blocked = True


def _check_sizes(plans, problems):
    for plan in plans:
        if plan.blocked:
            continue
        by_size = {}
        for v in plan.variants.values():
            if v.active:
                by_size.setdefault(v.size, []).append(v)
        violated = False
        for group in by_size.values():
            if len(group) > 1:
                for v in group:
                    if v.row is not None:
                        problems.append(Problem(v.row.line, "size", "size_taken"))
                violated = True
        if violated:
            plan.blocked = True


def _check_variant_counts(plans, problems):
    for plan in plans:
        if plan.blocked:
            continue
        if plan.planned_active_count > _MAX_ACTIVE_PER_PRODUCT:
            problems.append(Problem(plan.rows[0].line, "product", "too_many_variants"))
            plan.blocked = True


def _check_bundles_and_plan_limits(db, plans, stored_variants, total_products, total_active, problems):
    bundles = {}
    for row in all_bundle_items(db):
        bundles.setdefault(row["bundle_sku"].lower(), []).append((row["item_sku"].lower(), row["quantity"]))

    limit_products = max_products(db)
    limit_active = max_active_variants(db)
    plan_by_key = {plan.key: plan for plan in plans}

    def tentative(sku_key):
        stored_v = stored_variants[sku_key]
        plan = plan_by_key.get(stored_v.product_key)
        if plan is not None and not plan.blocked:
            pv = plan.variants.get(sku_key)
            if pv is not None:
                return pv.active, pv.price_cents
        return stored_v.archived_at is None, stored_v.price_cents

    def is_unblocked(product_key):
        plan = plan_by_key.get(product_key)
        return plan is not None and not plan.blocked

    while True:
        if bundles:
            while True:
                to_block = set()
                for bundle_sku, items in bundles.items():
                    b_stored = stored_variants[bundle_sku]
                    b_active, b_price = tentative(bundle_sku)
                    if not b_active:
                        continue

                    b_unblocked = is_unblocked(b_stored.product_key)
                    b_restored = b_unblocked and b_stored.archived_at is not None
                    b_raised = b_unblocked and b_price > b_stored.price_cents

                    items_total = 0
                    any_inactive = False
                    lowered_item_products = []

                    for item_sku, qty in items:
                        i_stored = stored_variants[item_sku]
                        i_active, i_price = tentative(item_sku)
                        items_total += qty * i_price
                        i_unblocked = is_unblocked(i_stored.product_key)
                        if not i_active:
                            any_inactive = True
                            if i_unblocked and i_stored.archived_at is None:
                                to_block.add(i_stored.product_key)
                        if i_unblocked and i_price < i_stored.price_cents:
                            lowered_item_products.append(i_stored.product_key)

                    if any_inactive and b_restored:
                        to_block.add(b_stored.product_key)

                    if b_price > items_total:
                        if b_restored or b_raised:
                            to_block.add(b_stored.product_key)
                        to_block.update(lowered_item_products)

                if not to_block:
                    break
                for plan in plans:
                    if plan.key in to_block:
                        plan.blocked = True
                        problems.append(Problem(plan.rows[0].line, "product", "bundle_conflict"))

        cur_products = total_products
        cur_active = total_active
        growing = []
        for plan in plans:
            if plan.blocked:
                continue
            if plan.stored is not None and plan.planned_active_count <= plan.stored_active_count:
                cur_active += plan.planned_active_count - plan.stored_active_count
            else:
                growing.append(plan)

        blocked_by_plan = False
        for plan in growing:
            d_prod = 1 if plan.stored is None else 0
            d_act = plan.planned_active_count - plan.stored_active_count
            exceeds_prod = d_prod > 0 and limit_products is not None and cur_products + d_prod > limit_products
            exceeds_act = d_act > 0 and limit_active is not None and cur_active + d_act > limit_active
            if exceeds_prod or exceeds_act:
                plan.blocked = True
                problems.append(Problem(plan.rows[0].line, "product", "plan_limit"))
                blocked_by_plan = True
            else:
                cur_products += d_prod
                cur_active += d_act

        if not blocked_by_plan or not bundles:
            break


@contextmanager
def _write_transaction(db):
    started = False
    if not db.in_transaction:
        autocommit = getattr(db, "autocommit", sqlite3.LEGACY_TRANSACTION_CONTROL)
        if autocommit == sqlite3.LEGACY_TRANSACTION_CONTROL and db.isolation_level is not None:
            stmt = "BEGIN" if db.isolation_level == "" else f"BEGIN {db.isolation_level}"
            db.execute(stmt)
            started = True

    if db.in_transaction:
        db.execute("SAVEPOINT _catalog_import")
        try:
            yield
        except BaseException:
            db.execute("ROLLBACK TO SAVEPOINT _catalog_import")
            db.execute("RELEASE SAVEPOINT _catalog_import")
            if started:
                db.rollback()
            raise
        else:
            db.execute("RELEASE SAVEPOINT _catalog_import")
    else:
        yield


def _record_price(db, variant_id, old_cents, new_cents, now):
    db.execute(
        "INSERT INTO price_history (variant_id, old_cents, new_cents, changed_at) VALUES (?, ?, ?, ?)",
        (variant_id, old_cents, new_cents, now),
    )


def _insert_variant(db, product_id, v, now):
    archived_at = None if v.active else now
    cursor = db.execute(
        "INSERT INTO variants (product_id, sku, size, price_cents, stock, archived_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (product_id, v.sku_code, v.size, v.price_cents, v.stock, archived_at),
    )
    _record_price(db, cursor.lastrowid, None, v.price_cents, now)


def _create_product(db, plan, now):
    cursor = db.execute(
        "INSERT INTO products (code, title, updated_at) VALUES (?, ?, ?)",
        (plan.code, plan.title, now),
    )
    product_id = cursor.lastrowid
    for row in plan.rows:
        _insert_variant(db, product_id, plan.variants[row.sku_key], now)


def _update_product(db, plan, now):
    assert plan.stored is not None
    product_id = plan.stored.id

    to_archive = []
    staying_archived = []
    staying_active_changed = []
    to_restore = []
    current_active_sizes = set()

    for v in plan.variants.values():
        if v.stored is None:
            continue
        was_active = v.stored.archived_at is None
        fields_changed = (
            v.size != v.stored.size or v.price_cents != v.stored.price_cents or v.stock != v.stored.stock
        )
        if was_active and not v.active:
            to_archive.append(v)
        elif not was_active and not v.active:
            if fields_changed:
                staying_archived.append(v)
        elif was_active and v.active:
            current_active_sizes.add(v.stored.size)
            if fields_changed:
                staying_active_changed.append(v)
        else:
            to_restore.append(v)

    for v in to_archive:
        db.execute(
            "UPDATE variants SET size = ?, price_cents = ?, stock = ?, archived_at = ? WHERE id = ?",
            (v.size, v.price_cents, v.stock, now, v.stored.id),
        )
        if v.price_cents != v.stored.price_cents:
            _record_price(db, v.stored.id, v.stored.price_cents, v.price_cents, now)

    for v in staying_archived:
        db.execute(
            "UPDATE variants SET size = ?, price_cents = ?, stock = ? WHERE id = ?",
            (v.size, v.price_cents, v.stock, v.stored.id),
        )
        if v.price_cents != v.stored.price_cents:
            _record_price(db, v.stored.id, v.stored.price_cents, v.price_cents, now)

    size_changing = [v for v in staying_active_changed if v.size != v.stored.size]
    if any(v.size in current_active_sizes for v in size_changing):
        forbidden = current_active_sizes | {v.size for v in size_changing}
        counter = 0
        for v in size_changing:
            while str(counter) in forbidden:
                counter += 1
            temp_size = str(counter)
            forbidden.add(temp_size)
            db.execute("UPDATE variants SET size = ? WHERE id = ?", (temp_size, v.stored.id))

    for v in staying_active_changed:
        db.execute(
            "UPDATE variants SET size = ?, price_cents = ?, stock = ? WHERE id = ?",
            (v.size, v.price_cents, v.stock, v.stored.id),
        )
        if v.price_cents != v.stored.price_cents:
            _record_price(db, v.stored.id, v.stored.price_cents, v.price_cents, now)

    for v in to_restore:
        db.execute(
            "UPDATE variants SET size = ?, price_cents = ?, stock = ?, archived_at = NULL WHERE id = ?",
            (v.size, v.price_cents, v.stock, v.stored.id),
        )
        if v.price_cents != v.stored.price_cents:
            _record_price(db, v.stored.id, v.stored.price_cents, v.price_cents, now)

    for row in plan.rows:
        v = plan.variants[row.sku_key]
        if v.stored is None:
            _insert_variant(db, product_id, v, now)

    db.execute(
        "UPDATE products SET title = ?, updated_at = ? WHERE id = ?",
        (plan.title, now, product_id),
    )
