CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  invoice_number TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'open', 'paid', 'void')),
  total_cents INTEGER NOT NULL,
  issued_at TEXT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  UNIQUE (account_id, invoice_number)
);

CREATE TABLE invoice_payments (
  id INTEGER PRIMARY KEY,
  invoice_id INTEGER NOT NULL REFERENCES invoices (id),
  amount_cents INTEGER NOT NULL,
  paid_at TEXT NOT NULL
);

CREATE TABLE invoice_history (
  id INTEGER PRIMARY KEY,
  invoice_id INTEGER NOT NULL REFERENCES invoices (id),
  old_account_id INTEGER NOT NULL REFERENCES accounts (id),
  new_account_id INTEGER NOT NULL REFERENCES accounts (id),
  old_invoice_number TEXT NOT NULL,
  new_invoice_number TEXT NOT NULL,
  moved_at TEXT NOT NULL
);

CREATE INDEX invoices_by_account ON invoices (account_id);
CREATE INDEX payments_by_invoice ON invoice_payments (invoice_id);
