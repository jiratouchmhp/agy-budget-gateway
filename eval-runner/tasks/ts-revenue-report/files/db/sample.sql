INSERT INTO accounts VALUES
  (1, 'Bakery', 'north', 60, 0),
  (2, 'Garage', 'south', -300, 0),
  (3, 'Our own test shop', 'north', 0, 1);
INSERT INTO rates VALUES ('USD', '2026-01-02', 900000), ('USD', '2026-01-30', 950000);
INSERT INTO orders VALUES
  (1, 1, 'EUR', '2026-01-10T09:00:00Z'),
  (2, 2, 'USD', '2026-01-20T12:00:00Z'),
  (3, 3, 'EUR', '2026-01-21T12:00:00Z');
INSERT INTO order_items VALUES (1, 'A', 2, 1500), (2, 'B', 1, 1000), (3, 'A', 1, 99);
INSERT INTO refunds VALUES (1, 1, 500, '2026-01-12T09:00:00Z');
