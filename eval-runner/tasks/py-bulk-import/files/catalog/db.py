import sqlite3

SCHEMA = """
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


def open_database(path=":memory:"):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.executescript(SCHEMA)
    db.execute("PRAGMA foreign_keys = ON")
    return db
