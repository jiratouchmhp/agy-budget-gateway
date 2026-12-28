CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  utc_offset_minutes INTEGER NOT NULL DEFAULT 0,
  is_test INTEGER NOT NULL DEFAULT 0
);

-- paid_at and refunded_at look like 2026-01-31T23:30:00Z
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  currency TEXT NOT NULL,
  paid_at TEXT
);

CREATE TABLE order_items (
  order_id INTEGER NOT NULL REFERENCES orders (id),
  sku TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price_cents INTEGER NOT NULL
);

CREATE TABLE refunds (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders (id),
  amount_cents INTEGER NOT NULL,
  refunded_at TEXT NOT NULL
);

CREATE TABLE rates (
  currency TEXT NOT NULL,
  day TEXT NOT NULL,
  eur_micros INTEGER NOT NULL,
  PRIMARY KEY (currency, day)
);
