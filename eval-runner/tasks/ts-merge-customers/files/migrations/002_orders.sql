CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  total_cents INTEGER NOT NULL,
  placed_at TEXT NOT NULL
);

CREATE TABLE addresses (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  line TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX one_default_address ON addresses (customer_id) WHERE is_default = 1;
CREATE INDEX orders_by_customer ON orders (customer_id);
