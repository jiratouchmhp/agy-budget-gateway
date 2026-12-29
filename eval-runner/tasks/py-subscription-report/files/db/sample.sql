INSERT INTO customers (id, name, region, utc_offset_minutes, is_internal) VALUES
  (1, 'Canal Bakery', 'eu', 0, 0),
  (2, 'Corner Bookshop', 'us', 0, 0),
  (3, 'Internal Demo', 'eu', 0, 1);

INSERT INTO plans (id, name, interval, currency, price_cents) VALUES
  ('starter-m', 'Starter Monthly', 'month', 'USD', 2000),
  ('team-m', 'Team Monthly', 'month', 'USD', 5000);

INSERT INTO subscriptions (id, customer_id, started_at, trial_ends_at, canceled_at) VALUES
  (1, 1, '2026-01-01T00:00:00Z', NULL, NULL),
  (2, 2, '2026-01-01T00:00:00Z', NULL, NULL),
  (3, 3, '2026-01-01T00:00:00Z', NULL, NULL);

INSERT INTO subscription_plans (id, subscription_id, plan_id, seats, effective_at) VALUES
  (1, 1, 'starter-m', 2, '2026-01-01T00:00:00Z'),
  (2, 2, 'team-m', 1, '2026-01-01T00:00:00Z'),
  (3, 3, 'team-m', 1, '2026-01-01T00:00:00Z');

INSERT INTO invoices (id, subscription_id, kind, currency, amount_cents, issued_at, voided_at) VALUES
  (1, 1, 'subscription', 'USD', 4000, '2026-01-01T00:00:00Z', NULL),
  (2, 2, 'subscription', 'USD', 5000, '2026-01-01T00:00:00Z', NULL),
  (3, 3, 'subscription', 'USD', 5000, '2026-01-01T00:00:00Z', NULL);

INSERT INTO refunds (id, invoice_id, amount_cents, refunded_at) VALUES
  (1, 1, 500, '2026-01-12T10:00:00Z'),
  (2, 3, 200, '2026-01-12T10:00:00Z');
