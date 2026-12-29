"""Reads and writes products. Nothing in here commits, the caller does."""


class PlanLimitReached(Exception):
    """The plan of the shop allows no more products."""


def max_products(db):
    """How many products the plan allows, or None when there is no limit."""
    row = db.execute("SELECT value FROM settings WHERE name = 'max_products'").fetchone()
    return None if row is None else int(row["value"])


def count_products(db):
    return db.execute("SELECT COUNT(*) FROM products").fetchone()[0]


def max_active_variants(db):
    """How many variants on sale the plan allows across all products, or None when there is no limit."""
    row = db.execute("SELECT value FROM settings WHERE name = 'max_active_variants'").fetchone()
    return None if row is None else int(row["value"])


def count_active_variants(db):
    """How many variants are currently on sale across all products."""
    return db.execute("SELECT COUNT(*) FROM variants WHERE archived_at IS NULL").fetchone()[0]


def max_price_drop_pct(db):
    """Largest allowed price drop in percent for an import, or None when there is no limit."""
    row = db.execute("SELECT value FROM settings WHERE name = 'max_price_drop_pct'").fetchone()
    return None if row is None else int(row["value"])


def all_bundle_items(db):
    """Every (bundle_sku, item_sku, quantity) entry defining a bundle."""
    return db.execute("SELECT bundle_sku, item_sku, quantity FROM bundle_items").fetchall()


def variant_events(db, sku):
    """Every archive/restore event recorded for a variant, oldest first."""
    rows = db.execute(
        "SELECT e.event FROM variant_events e "
        "JOIN variants v ON v.id = e.variant_id WHERE v.sku = ? ORDER BY e.id",
        (sku,),
    )
    return [row["event"] for row in rows]


def find_product(db, code):
    return db.execute("SELECT * FROM products WHERE code = ?", (code,)).fetchone()


def find_variant(db, sku):
    """The variant on sale with this SKU, or None."""
    return db.execute("SELECT * FROM variants WHERE sku = ? AND archived_at IS NULL", (sku,)).fetchone()


def add_product(db, code, title, now):
    """Adds a product without variants and returns its ID."""
    limit = max_products(db)
    if limit is not None and count_products(db) >= limit:
        raise PlanLimitReached(limit)
    cursor = db.execute("INSERT INTO products (code, title, updated_at) VALUES (?, ?, ?)", (code, title, now))
    return cursor.lastrowid


def add_variant(db, product_id, sku, size, price_cents, stock, now):
    """Adds a variant that is on sale at once and returns its ID."""
    cursor = db.execute(
        "INSERT INTO variants (product_id, sku, size, price_cents, stock) VALUES (?, ?, ?, ?, ?)",
        (product_id, sku, size, price_cents, stock),
    )
    _remember_price(db, cursor.lastrowid, None, price_cents, now)
    _touch(db, product_id, now)
    return cursor.lastrowid


def set_price(db, variant_id, price_cents, now):
    """Changes the price, unless it is the same already."""
    variant = _variant(db, variant_id)
    if variant["price_cents"] != price_cents:
        db.execute("UPDATE variants SET price_cents = ? WHERE id = ?", (price_cents, variant_id))
        _remember_price(db, variant_id, variant["price_cents"], price_cents, now)
        _touch(db, variant["product_id"], now)


def set_stock(db, variant_id, stock, now):
    """Changes the stock, unless it is the same already."""
    variant = _variant(db, variant_id)
    if variant["stock"] != stock:
        db.execute("UPDATE variants SET stock = ? WHERE id = ?", (stock, variant_id))
        _touch(db, variant["product_id"], now)


def archive_variant(db, variant_id, now):
    """Takes a variant off sale. The row stays, because old orders point to it."""
    db.execute("UPDATE variants SET archived_at = ? WHERE id = ?", (now, variant_id))
    _touch(db, _variant(db, variant_id)["product_id"], now)


def product_view(db, code):
    """A product with its variants on sale, as the website shows it, or None."""
    product = find_product(db, code)
    if product is None:
        return None
    variants = db.execute(
        "SELECT sku, size, price_cents, stock FROM variants WHERE product_id = ? AND archived_at IS NULL ORDER BY id",
        (product["id"],),
    )
    return {
        "code": product["code"],
        "title": product["title"],
        "updated_at": product["updated_at"],
        "variants": [dict(variant) for variant in variants],
    }


def price_history(db, sku):
    """Every price a variant had, oldest first, as (old price, new price, time)."""
    rows = db.execute(
        "SELECT h.old_cents, h.new_cents, h.changed_at FROM price_history h "
        "JOIN variants v ON v.id = h.variant_id WHERE v.sku = ? ORDER BY h.id",
        (sku,),
    )
    return [tuple(row) for row in rows]


def _variant(db, variant_id):
    return db.execute("SELECT * FROM variants WHERE id = ?", (variant_id,)).fetchone()


def _remember_price(db, variant_id, old_cents, new_cents, now):
    db.execute(
        "INSERT INTO price_history (variant_id, old_cents, new_cents, changed_at) VALUES (?, ?, ?, ?)",
        (variant_id, old_cents, new_cents, now),
    )


def _touch(db, product_id, now):
    db.execute("UPDATE products SET updated_at = ? WHERE id = ?", (now, product_id))
