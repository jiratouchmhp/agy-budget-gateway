-- Merge duplicate live accounts without losing history. See docs/account-merge.md.

CREATE TABLE IF NOT EXISTS setting_history (
  id INTEGER PRIMARY KEY,
  kept_account_id INTEGER NOT NULL REFERENCES accounts (id),
  source_account_id INTEGER NOT NULL REFERENCES accounts (id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  locked INTEGER NOT NULL,
  archived_at TEXT NOT NULL
);

-- Keep foreign-key checks and lookup joins fast on large tables.
CREATE INDEX IF NOT EXISTS accounts_by_status ON accounts (status);
CREATE INDEX IF NOT EXISTS accounts_by_merged_into ON accounts (merged_into);
CREATE INDEX IF NOT EXISTS accounts_by_parent ON accounts (parent_account_id);
CREATE INDEX IF NOT EXISTS members_by_account ON members (account_id);
CREATE INDEX IF NOT EXISTS members_by_invited_by ON members (invited_by);
CREATE INDEX IF NOT EXISTS api_keys_by_account ON api_keys (account_id);
CREATE INDEX IF NOT EXISTS api_keys_by_created_by ON api_keys (created_by);
CREATE INDEX IF NOT EXISTS audit_events_by_actor ON audit_events (actor_member_id);
CREATE INDEX IF NOT EXISTS audit_events_by_account ON audit_events (account_id);
CREATE INDEX IF NOT EXISTS invoice_history_by_invoice ON invoice_history (invoice_id);
CREATE INDEX IF NOT EXISTS setting_history_by_kept ON setting_history (kept_account_id);

DROP TABLE IF EXISTS temp._flat_merge;
DROP TABLE IF EXISTS temp._kept_agg;
DROP TABLE IF EXISTS temp._set_plan;
DROP TABLE IF EXISTS temp._inv_plan;
DROP TABLE IF EXISTS temp._inv_reserved;
DROP TABLE IF EXISTS temp._billing_contact;
DROP TABLE IF EXISTS temp._member_winner;
DROP TABLE IF EXISTS temp._member_map;
DROP TABLE IF EXISTS temp._plan;
DROP TABLE IF EXISTS temp._comp;
DROP TABLE IF EXISTS temp._edges;
DROP TABLE IF EXISTS temp._live;

-- 1. Snapshot live accounts with cleaned keys (without altering raw rows yet).
CREATE TEMP TABLE _live (
  id INTEGER PRIMARY KEY,
  domain TEXT,
  tax TEXT,
  billing_email TEXT,
  plan_rank INTEGER NOT NULL,
  status TEXT NOT NULL,
  credit_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO _live (id, domain, tax, billing_email, plan_rank, status, credit_cents, created_at, updated_at)
SELECT
  id,
  nullif(lower(rtrim(trim(billing_domain), '.')), ''),
  nullif(upper(replace(replace(tax_id, ' ', ''), '-', '')), ''),
  nullif(lower(trim(billing_email)), ''),
  CASE plan WHEN 'enterprise' THEN 1 WHEN 'team' THEN 2 ELSE 3 END,
  status,
  credit_cents,
  created_at,
  updated_at
FROM accounts
WHERE status IN ('active', 'suspended');

CREATE INDEX temp._live_domain ON _live (domain) WHERE domain IS NOT NULL;
CREATE INDEX temp._live_tax ON _live (tax) WHERE tax IS NOT NULL;

-- 2. Build undirected star edges per matching domain or tax ID, then find connected components.
CREATE TEMP TABLE _edges (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));

INSERT OR IGNORE INTO _edges (a, b)
SELECT l.id, g.min_id
FROM temp._live l
JOIN (
  SELECT domain, min(id) AS min_id FROM temp._live WHERE domain IS NOT NULL GROUP BY domain HAVING count(*) > 1
) g ON g.domain = l.domain
WHERE l.id <> g.min_id
UNION
SELECT g.min_id, l.id
FROM temp._live l
JOIN (
  SELECT domain, min(id) AS min_id FROM temp._live WHERE domain IS NOT NULL GROUP BY domain HAVING count(*) > 1
) g ON g.domain = l.domain
WHERE l.id <> g.min_id;

INSERT OR IGNORE INTO _edges (a, b)
SELECT l.id, g.min_id
FROM temp._live l
JOIN (
  SELECT tax, min(id) AS min_id FROM temp._live WHERE tax IS NOT NULL GROUP BY tax HAVING count(*) > 1
) g ON g.tax = l.tax
WHERE l.id <> g.min_id
UNION
SELECT g.min_id, l.id
FROM temp._live l
JOIN (
  SELECT tax, min(id) AS min_id FROM temp._live WHERE tax IS NOT NULL GROUP BY tax HAVING count(*) > 1
) g ON g.tax = l.tax
WHERE l.id <> g.min_id;

CREATE TEMP TABLE _comp (id INTEGER PRIMARY KEY, root_id INTEGER NOT NULL);

WITH RECURSIVE reach(start_id, node_id) AS (
  SELECT DISTINCT a, a FROM temp._edges
  UNION
  SELECT r.start_id, e.b FROM reach r JOIN temp._edges e ON e.a = r.node_id
)
INSERT INTO _comp (id, root_id)
SELECT start_id, min(node_id)
FROM reach
GROUP BY start_id;

-- 3. Rank each merge group (2+ accounts): plan, earliest created_at, lowest id.
CREATE TEMP TABLE _plan (
  id INTEGER PRIMARY KEY,
  keep_id INTEGER NOT NULL,
  rank INTEGER NOT NULL
);

INSERT INTO _plan (id, keep_id, rank)
SELECT
  c.id,
  first_value(c.id) OVER grp,
  row_number() OVER grp
FROM temp._comp c
JOIN temp._live l ON l.id = c.id
WINDOW grp AS (PARTITION BY c.root_id ORDER BY l.plan_rank, l.created_at, l.id);

CREATE INDEX temp._plan_keep ON _plan (keep_id, rank);

-- 4. Collapse members within each merge group and repoint every member foreign key first.
CREATE TEMP TABLE _member_map (
  id INTEGER PRIMARY KEY,
  keep_account_id INTEGER NOT NULL,
  acct_rank INTEGER NOT NULL,
  clean_email TEXT NOT NULL,
  status TEXT NOT NULL,
  status_rank INTEGER NOT NULL,
  role TEXT NOT NULL,
  role_rank INTEGER NOT NULL,
  joined_at TEXT NOT NULL,
  is_billing_contact INTEGER NOT NULL,
  keep_member_id INTEGER NOT NULL
);

INSERT INTO _member_map (
  id, keep_account_id, acct_rank, clean_email, status, status_rank,
  role, role_rank, joined_at, is_billing_contact, keep_member_id
)
SELECT
  m.id,
  p.keep_id,
  p.rank,
  lower(trim(m.email)),
  m.status,
  CASE m.status WHEN 'active' THEN 1 WHEN 'invited' THEN 2 ELSE 3 END,
  m.role,
  CASE m.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'member' THEN 3 ELSE 4 END,
  m.joined_at,
  m.is_billing_contact,
  first_value(m.id) OVER (
    PARTITION BY p.keep_id, lower(trim(m.email))
    ORDER BY CASE WHEN m.account_id = p.keep_id THEN 0 ELSE 1 END, m.id
  )
FROM temp._plan p
JOIN members m ON m.account_id = p.id;

CREATE INDEX temp._member_map_keep ON _member_map (keep_member_id, status_rank, role_rank);
CREATE INDEX temp._member_map_acct ON _member_map (keep_account_id, acct_rank);

CREATE TEMP TABLE _member_winner (
  keep_member_id INTEGER PRIMARY KEY,
  keep_account_id INTEGER NOT NULL,
  clean_email TEXT NOT NULL,
  status TEXT NOT NULL,
  role TEXT NOT NULL,
  joined_at TEXT NOT NULL
);

INSERT INTO _member_winner (keep_member_id, keep_account_id, clean_email, status, role, joined_at)
SELECT
  keep_member_id,
  keep_account_id,
  clean_email,
  status,
  role,
  min_joined
FROM (
  SELECT
    keep_member_id,
    keep_account_id,
    clean_email,
    status,
    role,
    min(joined_at) OVER (PARTITION BY keep_member_id) AS min_joined,
    row_number() OVER (PARTITION BY keep_member_id ORDER BY status_rank, role_rank, id) AS n
  FROM temp._member_map
)
WHERE n = 1;

CREATE TEMP TABLE _billing_contact (
  keep_account_id INTEGER PRIMARY KEY,
  keep_member_id INTEGER NOT NULL
);

INSERT INTO _billing_contact (keep_account_id, keep_member_id)
SELECT keep_account_id, keep_member_id
FROM (
  SELECT
    keep_account_id,
    keep_member_id,
    row_number() OVER (PARTITION BY keep_account_id ORDER BY acct_rank) AS n
  FROM temp._member_map
  WHERE is_billing_contact = 1 AND status = 'active'
)
WHERE n = 1;

UPDATE members
SET is_billing_contact = 0
WHERE id IN (SELECT id FROM temp._member_map) AND is_billing_contact = 1;

UPDATE members
SET invited_by = (
  SELECT CASE WHEN mm.keep_member_id = members.id THEN NULL ELSE mm.keep_member_id END
  FROM temp._member_map mm
  WHERE mm.id = members.invited_by
)
WHERE invited_by IN (SELECT id FROM temp._member_map WHERE id <> keep_member_id);

UPDATE api_keys
SET created_by = (SELECT keep_member_id FROM temp._member_map WHERE id = api_keys.created_by)
WHERE created_by IN (SELECT id FROM temp._member_map WHERE id <> keep_member_id);

UPDATE audit_events
SET actor_member_id = (SELECT keep_member_id FROM temp._member_map WHERE id = audit_events.actor_member_id)
WHERE actor_member_id IN (SELECT id FROM temp._member_map WHERE id <> keep_member_id);

DELETE FROM members
WHERE id IN (SELECT id FROM temp._member_map WHERE id <> keep_member_id);

UPDATE members
SET
  account_id = (SELECT keep_account_id FROM temp._member_winner WHERE keep_member_id = members.id),
  email = (SELECT clean_email FROM temp._member_winner WHERE keep_member_id = members.id),
  status = (SELECT status FROM temp._member_winner WHERE keep_member_id = members.id),
  role = (SELECT role FROM temp._member_winner WHERE keep_member_id = members.id),
  joined_at = (SELECT joined_at FROM temp._member_winner WHERE keep_member_id = members.id)
WHERE id IN (SELECT keep_member_id FROM temp._member_winner);

UPDATE members
SET is_billing_contact = 1
WHERE id IN (SELECT keep_member_id FROM temp._billing_contact);

-- 5. Move API keys and audit events.
UPDATE audit_events
SET account_id = (SELECT keep_id FROM temp._plan WHERE id = audit_events.account_id)
WHERE account_id IN (SELECT id FROM temp._plan WHERE id <> keep_id);
UPDATE api_keys
SET account_id = (SELECT keep_id FROM temp._plan WHERE id = api_keys.account_id)
WHERE account_id IN (SELECT id FROM temp._plan WHERE id <> keep_id);

-- 6. Move invoices, resolve collisions against all original numbers in the group, and log history.
CREATE TEMP TABLE _inv_reserved (
  keep_id INTEGER NOT NULL,
  invoice_number TEXT NOT NULL,
  PRIMARY KEY (keep_id, invoice_number)
);

INSERT OR IGNORE INTO _inv_reserved (keep_id, invoice_number)
SELECT p.keep_id, i.invoice_number
FROM temp._plan p
JOIN invoices i ON i.account_id = p.id;

CREATE TEMP TABLE _inv_plan (
  invoice_id INTEGER PRIMARY KEY,
  old_account_id INTEGER NOT NULL,
  new_account_id INTEGER NOT NULL,
  old_number TEXT NOT NULL,
  new_number TEXT NOT NULL
);

INSERT INTO _inv_plan (invoice_id, old_account_id, new_account_id, old_number, new_number)
SELECT
  id,
  account_id,
  keep_id,
  invoice_number,
  CASE
    WHEN num_rank = 1 THEN invoice_number
    WHEN EXISTS (
      SELECT 1 FROM temp._inv_reserved r
      WHERE r.keep_id = ranked.keep_id
        AND r.invoice_number = ranked.invoice_number || '-A' || ranked.account_id
    ) THEN ranked.invoice_number || '-A' || ranked.account_id || '-' || ranked.id
    ELSE ranked.invoice_number || '-A' || ranked.account_id
  END
FROM (
  SELECT
    i.id,
    i.account_id,
    p.keep_id,
    i.invoice_number,
    row_number() OVER (PARTITION BY p.keep_id, i.invoice_number ORDER BY p.rank) AS num_rank
  FROM temp._plan p
  JOIN invoices i ON i.account_id = p.id
) ranked
WHERE account_id <> keep_id;

UPDATE invoices
SET
  account_id = (SELECT new_account_id FROM temp._inv_plan WHERE invoice_id = invoices.id),
  invoice_number = (SELECT new_number FROM temp._inv_plan WHERE invoice_id = invoices.id)
WHERE id IN (SELECT invoice_id FROM temp._inv_plan);

INSERT INTO invoice_history (
  invoice_id, old_account_id, new_account_id, old_invoice_number, new_invoice_number, moved_at
)
SELECT
  invoice_id, old_account_id, new_account_id, old_number, new_number,
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM temp._inv_plan;

-- 7. Merge settings (locked wins, then latest updated_at, then higher-ranked account) and archive losers.
CREATE TEMP TABLE _set_plan (
  account_id INTEGER NOT NULL,
  keep_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  locked INTEGER NOT NULL,
  is_winner INTEGER NOT NULL,
  PRIMARY KEY (account_id, key)
);

INSERT INTO _set_plan (account_id, keep_id, key, value, updated_at, locked, is_winner)
SELECT
  s.account_id,
  p.keep_id,
  s.key,
  s.value,
  s.updated_at,
  s.locked,
  CASE WHEN row_number() OVER (
    PARTITION BY p.keep_id, s.key
    ORDER BY s.locked DESC, s.updated_at DESC, p.rank ASC
  ) = 1 THEN 1 ELSE 0 END
FROM temp._plan p
JOIN account_settings s ON s.account_id = p.id;

INSERT INTO setting_history (
  kept_account_id, source_account_id, key, value, updated_at, locked, archived_at
)
SELECT
  keep_id, account_id, key, value, updated_at, locked,
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM temp._set_plan
WHERE is_winner = 0;

DELETE FROM account_settings
WHERE account_id IN (SELECT id FROM temp._plan WHERE id <> keep_id);

INSERT INTO account_settings (account_id, key, value, updated_at, locked)
SELECT keep_id, key, value, updated_at, locked
FROM temp._set_plan
WHERE is_winner = 1
ON CONFLICT (account_id, key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at,
  locked = excluded.locked;

-- 8. Mark duplicates merged (preserving their other columns), then update kept accounts and log merges.
CREATE TEMP TABLE _kept_agg AS
SELECT
  p.keep_id,
  sum(l.credit_cents) AS total_credit,
  min(l.created_at) AS min_created,
  max(l.updated_at) AS max_updated,
  max(CASE WHEN l.status = 'suspended' THEN 1 ELSE 0 END) AS any_suspended
FROM temp._plan p
JOIN temp._live l ON l.id = p.id
GROUP BY p.keep_id;

CREATE UNIQUE INDEX temp._kept_agg_pk ON _kept_agg (keep_id);

UPDATE accounts
SET
  status = 'merged',
  merged_into = (SELECT keep_id FROM temp._plan WHERE id = accounts.id)
WHERE id IN (SELECT id FROM temp._plan WHERE id <> keep_id);

UPDATE accounts
SET
  status = CASE WHEN (SELECT any_suspended FROM temp._kept_agg WHERE keep_id = accounts.id) = 1 THEN 'suspended' ELSE 'active' END,
  credit_cents = (SELECT total_credit FROM temp._kept_agg WHERE keep_id = accounts.id),
  created_at = (SELECT min_created FROM temp._kept_agg WHERE keep_id = accounts.id),
  updated_at = (SELECT max_updated FROM temp._kept_agg WHERE keep_id = accounts.id),
  billing_domain = (
    SELECT l.domain FROM temp._plan p JOIN temp._live l ON l.id = p.id
    WHERE p.keep_id = accounts.id AND l.domain IS NOT NULL
    ORDER BY p.rank LIMIT 1
  ),
  tax_id = (
    SELECT l.tax FROM temp._plan p JOIN temp._live l ON l.id = p.id
    WHERE p.keep_id = accounts.id AND l.tax IS NOT NULL
    ORDER BY p.rank LIMIT 1
  ),
  billing_email = (
    SELECT l.billing_email FROM temp._plan p JOIN temp._live l ON l.id = p.id
    WHERE p.keep_id = accounts.id AND l.billing_email IS NOT NULL
    ORDER BY p.rank LIMIT 1
  )
WHERE id IN (SELECT keep_id FROM temp._kept_agg);

INSERT INTO account_merges (source_id, target_id, merged_by, merged_at)
SELECT id, keep_id, '005_merge_accounts', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM temp._plan
WHERE id <> keep_id;

-- 9. Flatten all multi-hop merged_into pointers and repoint parent_account_id on non-merged accounts.
CREATE TEMP TABLE _flat_merge (id INTEGER PRIMARY KEY, final_id INTEGER NOT NULL);

WITH RECURSIVE chain(id, target) AS (
  SELECT a.id, a.merged_into
  FROM accounts a
  JOIN accounts t ON t.id = a.merged_into
  WHERE a.status = 'merged' AND t.status = 'merged'
  UNION
  SELECT c.id, a.merged_into
  FROM chain c
  JOIN accounts a ON a.id = c.target
  WHERE a.status = 'merged'
)
INSERT INTO _flat_merge (id, final_id)
SELECT c.id, c.target
FROM chain c
JOIN accounts t ON t.id = c.target
WHERE t.status <> 'merged';

UPDATE accounts
SET merged_into = (SELECT final_id FROM temp._flat_merge WHERE id = accounts.id)
WHERE id IN (SELECT id FROM temp._flat_merge);

UPDATE accounts
SET parent_account_id = (
  SELECT CASE WHEN p.merged_into = accounts.id THEN NULL ELSE p.merged_into END
  FROM accounts p
  WHERE p.id = accounts.parent_account_id
)
WHERE status <> 'merged'
  AND parent_account_id IN (SELECT id FROM accounts WHERE status = 'merged');

-- 10. Clean keys on remaining live accounts (including unmerged ones) and live member emails.
UPDATE accounts
SET
  billing_domain = nullif(lower(rtrim(trim(billing_domain), '.')), ''),
  tax_id = nullif(upper(replace(replace(tax_id, ' ', ''), '-', '')), ''),
  billing_email = nullif(lower(trim(billing_email)), '')
WHERE status IN ('active', 'suspended')
  AND (
    billing_domain IS NOT nullif(lower(rtrim(trim(billing_domain), '.')), '')
    OR tax_id IS NOT nullif(upper(replace(replace(tax_id, ' ', ''), '-', '')), '')
    OR billing_email IS NOT nullif(lower(trim(billing_email)), '')
  );

UPDATE members
SET email = lower(trim(email))
WHERE account_id IN (SELECT id FROM accounts WHERE status IN ('active', 'suspended'))
  AND email <> lower(trim(email));

-- 11. Enforce uniqueness for live accounts.
CREATE UNIQUE INDEX IF NOT EXISTS accounts_live_domain
  ON accounts (billing_domain) WHERE status IN ('active', 'suspended');
CREATE UNIQUE INDEX IF NOT EXISTS accounts_live_tax_id
  ON accounts (tax_id) WHERE status IN ('active', 'suspended');

DROP TABLE temp._flat_merge;
DROP TABLE temp._kept_agg;
DROP TABLE temp._set_plan;
DROP TABLE temp._inv_plan;
DROP TABLE temp._inv_reserved;
DROP TABLE temp._billing_contact;
DROP TABLE temp._member_winner;
DROP TABLE temp._member_map;
DROP TABLE temp._plan;
DROP TABLE temp._comp;
DROP TABLE temp._edges;
DROP TABLE temp._live;
