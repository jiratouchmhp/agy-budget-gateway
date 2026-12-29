-- Exported from the warehouse schema. Do not edit in this repository.

CREATE TABLE stores (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL,
  country TEXT NOT NULL
);

CREATE TABLE sales (
  id INTEGER PRIMARY KEY,
  store_id INTEGER NOT NULL REFERENCES stores(id),
  sold_at TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('paid', 'pending', 'cancelled'))
);

CREATE TABLE refunds (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  refunded_at TEXT NOT NULL,
  amount_minor INTEGER NOT NULL
);

CREATE TABLE exchange_rates (
  day TEXT NOT NULL,
  currency TEXT NOT NULL,
  eur_rate REAL NOT NULL,
  PRIMARY KEY (day, currency)
);
