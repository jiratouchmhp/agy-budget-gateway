import sqlite3

SCHEMA = """
CREATE TABLE orgs (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs (id),
  role TEXT NOT NULL,
  email TEXT NOT NULL
);
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs (id),
  name TEXT NOT NULL,
  tax_id TEXT
);
CREATE TABLE tickets (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs (id),
  requester_id INTEGER NOT NULL REFERENCES users (id),
  assignee_id INTEGER REFERENCES users (id),
  account_id INTEGER REFERENCES accounts (id),
  parent_id INTEGER REFERENCES tickets (id),
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  confidential INTEGER NOT NULL DEFAULT 0,
  minutes INTEGER,
  refund_cents INTEGER,
  internal_note TEXT
);
CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets (id),
  org_id INTEGER NOT NULL REFERENCES orgs (id),
  author_id INTEGER NOT NULL REFERENCES users (id),
  body TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE ticket_tags (
  ticket_id INTEGER NOT NULL REFERENCES tickets (id),
  org_id INTEGER NOT NULL REFERENCES orgs (id),
  tag TEXT NOT NULL
);
CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs (id),
  owner_id INTEGER NOT NULL REFERENCES users (id),
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'private',
  config TEXT NOT NULL
);
"""


def open_database(path=":memory:"):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.executescript(SCHEMA)
    return db
