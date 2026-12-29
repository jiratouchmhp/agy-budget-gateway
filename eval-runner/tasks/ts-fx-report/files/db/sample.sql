-- Sample snapshot for local development. Do not edit in this repository.

INSERT INTO stores (id, code, region, country) VALUES
  (1, 'ber-01', 'europe-west', 'DE'),
  (2, 'lon-01', 'europe-west', 'GB'),
  (3, 'nyc-01', 'north-america', 'US'),
  (4, 'par-01', 'europe-west', 'FR');

INSERT INTO sales (id, store_id, sold_at, currency, amount_minor, status) VALUES
  (101, 1, '2026-03-04', 'EUR', 12500, 'paid'),
  (102, 4, '2026-03-11', 'EUR', 7500, 'paid'),
  (103, 2, '2026-03-09', 'GBP', 8400, 'paid'),
  (104, 3, '2026-03-14', 'USD', 16000, 'paid'),
  (105, 3, '2026-03-22', 'EUR', 4000, 'paid'),
  (106, 1, '2026-03-18', 'EUR', 9900, 'cancelled'),
  (107, 3, '2026-03-25', 'USD', 5500, 'pending'),
  (108, 2, '2026-02-27', 'GBP', 3200, 'paid');

INSERT INTO refunds (id, sale_id, refunded_at, amount_minor) VALUES
  (201, 101, '2026-03-10', 1500),
  (202, 101, '2026-03-15', 1000),
  (203, 104, '2026-03-20', 4000);
