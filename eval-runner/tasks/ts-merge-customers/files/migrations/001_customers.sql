CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  email TEXT,
  name TEXT NOT NULL,
  phone TEXT,
  credit_cents INTEGER NOT NULL DEFAULT 0,
  referred_by INTEGER REFERENCES customers (id),
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
