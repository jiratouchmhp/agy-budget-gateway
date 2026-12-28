CREATE TABLE newsletter (
  customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  list TEXT NOT NULL,
  subscribed_at TEXT NOT NULL,
  PRIMARY KEY (customer_id, list)
);

CREATE TABLE support_notes (
  id INTEGER PRIMARY KEY,
  about INTEGER REFERENCES customers (id) ON DELETE SET NULL,
  body TEXT NOT NULL
);
