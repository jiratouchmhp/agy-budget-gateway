-- All timestamps are UTC ISO-8601 strings formatted as YYYY-MM-DDTHH:MM:SSZ.

CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  utc_offset_minutes INTEGER NOT NULL DEFAULT 0,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1))
);

CREATE TABLE customer_merges (
  source_customer_id INTEGER PRIMARY KEY REFERENCES customers (id),
  target_customer_id INTEGER NOT NULL REFERENCES customers (id),
  merged_at TEXT NOT NULL,
  CHECK (source_customer_id != target_customer_id)
);

CREATE TABLE region_transfers (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  region TEXT NOT NULL,
  effective_at TEXT NOT NULL
);

CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  interval TEXT NOT NULL CHECK (interval IN ('month', 'year')),
  currency TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0)
);

CREATE TABLE subscriptions (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  started_at TEXT NOT NULL,
  trial_ends_at TEXT,
  canceled_at TEXT,
  pause_days_per_year INTEGER CHECK (pause_days_per_year IS NULL OR pause_days_per_year >= 0),
  CHECK (canceled_at IS NULL OR canceled_at >= started_at)
);

CREATE TABLE subscription_plans (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions (id),
  plan_id TEXT NOT NULL REFERENCES plans (id),
  seats INTEGER NOT NULL DEFAULT 1 CHECK (seats >= 0),
  effective_at TEXT NOT NULL
);

CREATE TABLE subscription_discounts (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions (id),
  kind TEXT NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value INTEGER NOT NULL CHECK (value >= 0),
  stackable INTEGER NOT NULL DEFAULT 0 CHECK (stackable IN (0, 1)),
  starts_at TEXT NOT NULL,
  ends_at TEXT,
  max_used_days INTEGER CHECK (max_used_days IS NULL OR max_used_days >= 0),
  CHECK (ends_at IS NULL OR ends_at >= starts_at)
);

CREATE TABLE pauses (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions (id),
  kind TEXT NOT NULL DEFAULT 'customer' CHECK (kind IN ('customer', 'billing')),
  paused_at TEXT NOT NULL,
  resumed_at TEXT,
  CHECK (resumed_at IS NULL OR resumed_at >= paused_at)
);

CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions (id),
  kind TEXT NOT NULL DEFAULT 'subscription' CHECK (kind IN ('subscription', 'setup')),
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  issued_at TEXT NOT NULL,
  voided_at TEXT
);

CREATE TABLE refunds (
  id INTEGER PRIMARY KEY,
  invoice_id INTEGER NOT NULL REFERENCES invoices (id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  refunded_at TEXT NOT NULL,
  reversed_at TEXT,
  CHECK (reversed_at IS NULL OR reversed_at > refunded_at)
);

CREATE TABLE fx_rates (
  currency TEXT NOT NULL,
  day TEXT NOT NULL,
  usd_micros INTEGER NOT NULL CHECK (usd_micros > 0),
  PRIMARY KEY (currency, day)
);
