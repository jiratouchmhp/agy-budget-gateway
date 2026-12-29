CREATE TABLE members (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'member', 'admin', 'owner')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'removed')),
  is_billing_contact INTEGER NOT NULL DEFAULT 0 CHECK (is_billing_contact IN (0, 1)),
  joined_at TEXT NOT NULL,
  invited_by INTEGER REFERENCES members (id),
  UNIQUE (account_id, email)
);

CREATE UNIQUE INDEX one_billing_contact ON members (account_id) WHERE is_billing_contact = 1;
