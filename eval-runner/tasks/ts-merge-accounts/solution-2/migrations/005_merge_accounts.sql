-- Merge duplicate live accounts, preserve billing/audit history, normalize live
-- records, and enforce uniqueness across live accounts.
--
-- Runs inside the caller's transaction with foreign keys enabled. Safe to run
-- repeatedly on an already-migrated database (including on the same connection).

-- Defensive cleanup in case an interrupted non-transactional call left temp state.
DROP TRIGGER IF EXISTS temp._mig005_cc_step;
DROP TABLE IF EXISTS temp._mig005_now;
DROP TABLE IF EXISTS temp._mig005_live;
DROP TABLE IF EXISTS temp._mig005_dom_root;
DROP TABLE IF EXISTS temp._mig005_tax_root;
DROP TABLE IF EXISTS temp._mig005_cc_e;
DROP TABLE IF EXISTS temp._mig005_cc_e2;
DROP TABLE IF EXISTS temp._mig005_cc_h;
DROP TABLE IF EXISTS temp._mig005_cc_s;
DROP TABLE IF EXISTS temp._mig005_cc_p;
DROP TABLE IF EXISTS temp._mig005_cc_tick;
DROP TABLE IF EXISTS temp._mig005_cc_roots;
DROP TABLE IF EXISTS temp._mig005_comp_members;
DROP TABLE IF EXISTS temp._mig005_group_members;
DROP TABLE IF EXISTS temp._mig005_kept_vals;
DROP TABLE IF EXISTS temp._mig005_merged_edges;
DROP TABLE IF EXISTS temp._mig005_merged_final;
DROP TABLE IF EXISTS temp._mig005_grp_members_raw;
DROP TABLE IF EXISTS temp._mig005_member_survivors;
DROP TABLE IF EXISTS temp._mig005_billing_contact;
DROP TABLE IF EXISTS temp._mig005_member_remap;
DROP TABLE IF EXISTS temp._mig005_grp_inv;
DROP TABLE IF EXISTS temp._mig005_grp_inv_nums;
DROP TABLE IF EXISTS temp._mig005_inv_moves;
DROP TABLE IF EXISTS temp._mig005_settings;

-- Capture one UTC ISO-8601 timestamp for all history rows written by this run.
CREATE TEMP TABLE _mig005_now (ts TEXT NOT NULL);
INSERT INTO temp._mig005_now (ts)
VALUES (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));

-- ---------------------------------------------------------------------------
-- 1. Snapshot live accounts and clean text fields (ASCII spaces/letters only).
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _mig005_live (
  id INTEGER PRIMARY KEY,
  clean_domain TEXT,
  clean_tax_id TEXT,
  clean_email TEXT
);

INSERT INTO temp._mig005_live (id, clean_domain, clean_tax_id, clean_email)
SELECT
  id,
  nullif(lower(rtrim(trim(billing_domain, ' '), '.')), ''),
  nullif(upper(replace(replace(tax_id, ' ', ''), '-', '')), ''),
  nullif(lower(trim(billing_email, ' ')), '')
FROM accounts
WHERE status IN ('active', 'suspended');

-- ---------------------------------------------------------------------------
-- 2. Find connected components (merge groups of size >= 2) via Parent-Connect
--    with full tree shortcutting. Every two rounds halve the remaining root
--    count of every multi-root component, so <= 2 * ceil(log2(N)) rounds
--    (<= 126 for all signed 64-bit SQLite IDs) always converge.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _mig005_dom_root (
  clean_domain TEXT PRIMARY KEY,
  root_id INTEGER NOT NULL
);

INSERT INTO temp._mig005_dom_root (clean_domain, root_id)
SELECT clean_domain, min(id)
FROM temp._mig005_live
WHERE clean_domain IS NOT NULL
GROUP BY clean_domain
HAVING count(*) > 1;

CREATE TEMP TABLE _mig005_tax_root (
  clean_tax_id TEXT PRIMARY KEY,
  root_id INTEGER NOT NULL
);

INSERT INTO temp._mig005_tax_root (clean_tax_id, root_id)
SELECT clean_tax_id, min(id)
FROM temp._mig005_live
WHERE clean_tax_id IS NOT NULL
GROUP BY clean_tax_id
HAVING count(*) > 1;

-- Connect each bucket as a star to its minimum id (O(N) edges total, u < v).
CREATE TEMP TABLE _mig005_cc_e (
  u INTEGER NOT NULL,
  v INTEGER NOT NULL
);

INSERT INTO temp._mig005_cc_e (u, v)
SELECT d.root_id, l.id
FROM temp._mig005_live l
JOIN temp._mig005_dom_root d ON d.clean_domain = l.clean_domain
WHERE l.id <> d.root_id
UNION
SELECT t.root_id, l.id
FROM temp._mig005_live l
JOIN temp._mig005_tax_root t ON t.clean_tax_id = l.clean_tax_id
WHERE l.id <> t.root_id;

CREATE TEMP TABLE _mig005_cc_e2 (
  u INTEGER NOT NULL,
  v INTEGER NOT NULL
);

CREATE TEMP TABLE _mig005_cc_h (
  id INTEGER PRIMARY KEY,
  parent INTEGER NOT NULL
);
CREATE INDEX temp._mig005_cc_h_parent ON _mig005_cc_h (parent);

CREATE TEMP TABLE _mig005_cc_s (
  id INTEGER PRIMARY KEY,
  root INTEGER NOT NULL
);

CREATE TEMP TABLE _mig005_cc_p (
  id INTEGER PRIMARY KEY,
  parent INTEGER NOT NULL
);
CREATE INDEX temp._mig005_cc_p_parent ON _mig005_cc_p (parent);

CREATE TEMP TABLE _mig005_cc_tick (
  step INTEGER PRIMARY KEY
);

CREATE TEMP TRIGGER _mig005_cc_step
AFTER INSERT ON _mig005_cc_tick
WHEN EXISTS (SELECT 1 FROM _mig005_cc_e)
BEGIN
  -- Hook every higher root v onto its smallest adjacent root u (always u < v).
  DELETE FROM _mig005_cc_h;
  INSERT INTO _mig005_cc_h (id, parent)
  SELECT v, min(u)
  FROM _mig005_cc_e
  GROUP BY v;

  -- Full shortcut: flatten this round's acyclic hook forest in one O(|H|) pass.
  DELETE FROM _mig005_cc_s;
  INSERT INTO _mig005_cc_s (id, root)
  WITH RECURSIVE flat(id, root) AS (
    SELECT h.id, h.parent
    FROM _mig005_cc_h h
    LEFT JOIN _mig005_cc_h p ON p.id = h.parent
    WHERE p.id IS NULL
    UNION ALL
    SELECT h.id, f.root
    FROM _mig005_cc_h h
    JOIN flat f ON h.parent = f.id
  )
  SELECT id, root FROM flat;

  -- Record retired roots once; they are replaced in _mig005_cc_e below.
  INSERT INTO _mig005_cc_p (id, parent)
  SELECT id, root FROM _mig005_cc_s;

  -- Contract edges onto surviving roots, drop self-loops, keep u < v.
  DELETE FROM _mig005_cc_e2;
  INSERT INTO _mig005_cc_e2 (u, v)
  SELECT DISTINCT
    CASE WHEN nu < nv THEN nu ELSE nv END,
    CASE WHEN nu < nv THEN nv ELSE nu END
  FROM (
    SELECT coalesce(su.root, e.u) AS nu, coalesce(sv.root, e.v) AS nv
    FROM _mig005_cc_e e
    LEFT JOIN _mig005_cc_s su ON su.id = e.u
    LEFT JOIN _mig005_cc_s sv ON sv.id = e.v
  )
  WHERE nu <> nv;

  DELETE FROM _mig005_cc_e;
  INSERT INTO _mig005_cc_e (u, v)
  SELECT u, v FROM _mig005_cc_e2;
END;

-- Drive non-recursively so the loop works regardless of PRAGMA recursive_triggers.
WITH RECURSIVE ticks(i) AS (
  SELECT 1
  UNION ALL
  SELECT i + 1 FROM ticks WHERE i < 200
)
INSERT INTO temp._mig005_cc_tick (step)
SELECT i FROM ticks;

DROP TRIGGER IF EXISTS temp._mig005_cc_step;

CREATE TEMP TABLE _mig005_cc_roots (
  id INTEGER PRIMARY KEY,
  comp_id INTEGER NOT NULL
);

INSERT INTO temp._mig005_cc_roots (id, comp_id)
WITH RECURSIVE walk(id, comp_id) AS (
  SELECT p.id, p.parent
  FROM temp._mig005_cc_p p
  LEFT JOIN temp._mig005_cc_p q ON q.id = p.parent
  WHERE q.id IS NULL
  UNION ALL
  SELECT p.id, w.comp_id
  FROM temp._mig005_cc_p p
  JOIN walk w ON p.parent = w.id
)
SELECT id, comp_id FROM walk;

CREATE TEMP TABLE _mig005_comp_members (
  account_id INTEGER PRIMARY KEY,
  comp_id INTEGER NOT NULL
);

INSERT INTO temp._mig005_comp_members (account_id, comp_id)
SELECT id, comp_id FROM temp._mig005_cc_roots
UNION ALL
SELECT DISTINCT comp_id, comp_id FROM temp._mig005_cc_roots;

-- ---------------------------------------------------------------------------
-- 3. Rank accounts within each merge group and pick the kept account (rank 1).
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _mig005_group_members (
  account_id INTEGER PRIMARY KEY,
  comp_id INTEGER NOT NULL,
  kept_id INTEGER NOT NULL,
  grp_rank INTEGER NOT NULL
);

INSERT INTO temp._mig005_group_members (account_id, comp_id, kept_id, grp_rank)
SELECT
  cm.account_id,
  cm.comp_id,
  first_value(cm.account_id) OVER w AS kept_id,
  row_number() OVER w AS grp_rank
FROM temp._mig005_comp_members cm
JOIN accounts a ON a.id = cm.account_id
WINDOW w AS (
  PARTITION BY cm.comp_id
  ORDER BY
    CASE a.plan WHEN 'enterprise' THEN 1 WHEN 'team' THEN 2 ELSE 3 END ASC,
    a.created_at ASC,
    a.id ASC
);

CREATE INDEX temp._mig005_gm_kept ON _mig005_group_members (kept_id, grp_rank);

-- ---------------------------------------------------------------------------
-- 4. Update merged duplicates, update kept accounts, record account_merges.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _mig005_kept_vals (
  kept_id INTEGER PRIMARY KEY,
  win_status TEXT NOT NULL,
  win_domain TEXT,
  win_tax_id TEXT,
  win_email TEXT,
  sum_credit_cents INTEGER NOT NULL,
  min_created_at TEXT NOT NULL,
  max_updated_at TEXT NOT NULL
);

INSERT INTO temp._mig005_kept_vals (
  kept_id, win_status, win_domain, win_tax_id, win_email,
  sum_credit_cents, min_created_at, max_updated_at
)
WITH ranked AS (
  SELECT
    gm.kept_id,
    a.status,
    a.credit_cents,
    a.created_at,
    a.updated_at,
    first_value(l.clean_domain) OVER (
      PARTITION BY gm.kept_id
      ORDER BY CASE WHEN l.clean_domain IS NULL THEN 1 ELSE 0 END ASC, gm.grp_rank ASC
    ) AS win_domain,
    first_value(l.clean_tax_id) OVER (
      PARTITION BY gm.kept_id
      ORDER BY CASE WHEN l.clean_tax_id IS NULL THEN 1 ELSE 0 END ASC, gm.grp_rank ASC
    ) AS win_tax_id,
    first_value(l.clean_email) OVER (
      PARTITION BY gm.kept_id
      ORDER BY CASE WHEN l.clean_email IS NULL THEN 1 ELSE 0 END ASC, gm.grp_rank ASC
    ) AS win_email
  FROM temp._mig005_group_members gm
  JOIN accounts a ON a.id = gm.account_id
  JOIN temp._mig005_live l ON l.id = gm.account_id
)
SELECT
  kept_id,
  CASE
    WHEN max(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) = 1 THEN 'suspended'
    ELSE 'active'
  END,
  max(win_domain),
  max(win_tax_id),
  max(win_email),
  sum(credit_cents),
  min(created_at),
  max(updated_at)
FROM ranked
GROUP BY kept_id;

-- Mark duplicates merged first so any existing live partial unique index
-- releases their billing_domain / tax_id before kept accounts are updated.
UPDATE accounts
SET status = 'merged',
    merged_into = gm.kept_id
FROM temp._mig005_group_members gm
WHERE accounts.id = gm.account_id
  AND gm.grp_rank > 1;

UPDATE accounts
SET status = kv.win_status,
    billing_domain = kv.win_domain,
    tax_id = kv.win_tax_id,
    billing_email = kv.win_email,
    credit_cents = kv.sum_credit_cents,
    created_at = kv.min_created_at,
    updated_at = kv.max_updated_at
FROM temp._mig005_kept_vals kv
WHERE accounts.id = kv.kept_id;

INSERT INTO account_merges (source_id, target_id, merged_by, merged_at)
SELECT
  gm.account_id,
  gm.kept_id,
  '005_merge_accounts',
  (SELECT ts FROM temp._mig005_now)
FROM temp._mig005_group_members gm
WHERE gm.grp_rank > 1;

-- ---------------------------------------------------------------------------
-- 5. Flatten merged_into chains and update parent_account_id on non-merged rows.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _mig005_merged_edges (
  id INTEGER PRIMARY KEY,
  merged_into INTEGER NOT NULL
);

INSERT INTO temp._mig005_merged_edges (id, merged_into)
SELECT id, merged_into
FROM accounts
WHERE status = 'merged';

CREATE INDEX temp._mig005_me_target ON _mig005_merged_edges (merged_into);

CREATE TEMP TABLE _mig005_merged_final (
  id INTEGER PRIMARY KEY,
  final_id INTEGER NOT NULL
);

INSERT INTO temp._mig005_merged_final (id, final_id)
WITH RECURSIVE walk(id, final_id) AS (
  SELECT m.id, m.merged_into
  FROM temp._mig005_merged_edges m
  LEFT JOIN temp._mig005_merged_edges t ON t.id = m.merged_into
  WHERE t.id IS NULL
  UNION ALL
  SELECT m.id, w.final_id
  FROM temp._mig005_merged_edges m
  JOIN walk w ON m.merged_into = w.id
)
SELECT id, final_id FROM walk;

UPDATE accounts
SET merged_into = mf.final_id
FROM temp._mig005_merged_final mf
WHERE accounts.id = mf.id
  AND accounts.merged_into <> mf.final_id;

UPDATE accounts
SET parent_account_id = CASE WHEN mf.final_id = accounts.id THEN NULL ELSE mf.final_id END
FROM temp._mig005_merged_final mf
WHERE EXISTS (SELECT 1 FROM temp._mig005_merged_final)
  AND accounts.status <> 'merged'
  AND accounts.parent_account_id = mf.id;

-- ---------------------------------------------------------------------------
-- 6. Combine members by cleaned email, repoint FKs, update billing contacts.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _mig005_grp_members_raw (
  member_id INTEGER PRIMARY KEY,
  kept_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  grp_rank INTEGER NOT NULL,
  clean_email TEXT NOT NULL,
  status TEXT NOT NULL,
  role TEXT NOT NULL,
  is_billing_contact INTEGER NOT NULL,
  joined_at TEXT NOT NULL,
  status_rank INTEGER NOT NULL,
  role_rank INTEGER NOT NULL,
  surviving_id INTEGER NOT NULL
);

INSERT INTO temp._mig005_grp_members_raw (
  member_id, kept_id, account_id, grp_rank, clean_email,
  status, role, is_billing_contact, joined_at,
  status_rank, role_rank, surviving_id
)
SELECT
  m.id,
  gm.kept_id,
  m.account_id,
  gm.grp_rank,
  lower(trim(m.email, ' ')),
  m.status,
  m.role,
  m.is_billing_contact,
  m.joined_at,
  CASE m.status WHEN 'active' THEN 1 WHEN 'invited' THEN 2 ELSE 3 END,
  CASE m.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'member' THEN 3 ELSE 4 END,
  first_value(m.id) OVER (
    PARTITION BY gm.kept_id, lower(trim(m.email, ' '))
    ORDER BY CASE WHEN m.account_id = gm.kept_id THEN 0 ELSE 1 END ASC, m.id ASC
  )
FROM temp._mig005_group_members gm
JOIN members m ON m.account_id = gm.account_id;

CREATE TEMP TABLE _mig005_member_survivors (
  surviving_id INTEGER PRIMARY KEY,
  kept_id INTEGER NOT NULL,
  clean_email TEXT NOT NULL,
  win_status TEXT NOT NULL,
  win_role TEXT NOT NULL,
  min_joined_at TEXT NOT NULL
);

INSERT INTO temp._mig005_member_survivors (
  surviving_id, kept_id, clean_email, win_status, win_role, min_joined_at
)
WITH computed AS (
  SELECT
    surviving_id,
    kept_id,
    clean_email,
    first_value(status) OVER (
      PARTITION BY surviving_id
      ORDER BY status_rank ASC, role_rank ASC, member_id ASC
    ) AS win_status,
    first_value(role) OVER (
      PARTITION BY surviving_id
      ORDER BY status_rank ASC, role_rank ASC, member_id ASC
    ) AS win_role,
    min(joined_at) OVER (PARTITION BY surviving_id) AS min_joined_at,
    row_number() OVER (PARTITION BY surviving_id ORDER BY member_id ASC) AS rn
  FROM temp._mig005_grp_members_raw
)
SELECT surviving_id, kept_id, clean_email, win_status, win_role, min_joined_at
FROM computed
WHERE rn = 1;

-- Pick the pre-merge active billing contact from the highest-ranked account.
CREATE TEMP TABLE _mig005_billing_contact (
  surviving_id INTEGER PRIMARY KEY
);

INSERT INTO temp._mig005_billing_contact (surviving_id)
WITH candidates AS (
  SELECT
    surviving_id,
    row_number() OVER (PARTITION BY kept_id ORDER BY grp_rank ASC, member_id ASC) AS rn
  FROM temp._mig005_grp_members_raw
  WHERE is_billing_contact = 1
    AND status = 'active'
)
SELECT surviving_id
FROM candidates
WHERE rn = 1;

CREATE TEMP TABLE _mig005_member_remap (
  old_id INTEGER PRIMARY KEY,
  new_id INTEGER NOT NULL
);

INSERT INTO temp._mig005_member_remap (old_id, new_id)
SELECT member_id, surviving_id
FROM temp._mig005_grp_members_raw
WHERE member_id <> surviving_id;

-- Clear billing contact flags inside merged groups before moving rows so
-- UNIQUE INDEX one_billing_contact cannot fail mid-update.
UPDATE members
SET is_billing_contact = 0
WHERE account_id IN (SELECT account_id FROM temp._mig005_group_members)
  AND is_billing_contact = 1;

-- Index the three child FK columns referencing members(id) while repointing and
-- deleting duplicate members; without them PRAGMA foreign_keys = ON scans each
-- child table once per deleted row (O(M^2)). Dropped immediately afterwards.
CREATE INDEX IF NOT EXISTS _mig005_idx_members_invited_by ON members (invited_by);
CREATE INDEX IF NOT EXISTS _mig005_idx_api_keys_created_by ON api_keys (created_by);
CREATE INDEX IF NOT EXISTS _mig005_idx_audit_events_actor_member_id ON audit_events (actor_member_id);

-- Repoint all foreign keys referencing non-surviving members before deletion.
UPDATE members
SET invited_by = CASE WHEN r.new_id = members.id THEN NULL ELSE r.new_id END
FROM temp._mig005_member_remap r
WHERE members.invited_by = r.old_id;

UPDATE api_keys
SET created_by = r.new_id
FROM temp._mig005_member_remap r
WHERE api_keys.created_by = r.old_id;

UPDATE audit_events
SET actor_member_id = r.new_id
FROM temp._mig005_member_remap r
WHERE audit_events.actor_member_id = r.old_id;

DELETE FROM members
WHERE id IN (SELECT old_id FROM temp._mig005_member_remap);

DROP INDEX IF EXISTS _mig005_idx_audit_events_actor_member_id;
DROP INDEX IF EXISTS _mig005_idx_api_keys_created_by;
DROP INDEX IF EXISTS _mig005_idx_members_invited_by;

UPDATE members
SET account_id = s.kept_id,
    email = s.clean_email,
    status = s.win_status,
    role = s.win_role,
    joined_at = s.min_joined_at,
    is_billing_contact = CASE WHEN bc.surviving_id IS NOT NULL THEN 1 ELSE 0 END
FROM temp._mig005_member_survivors s
LEFT JOIN temp._mig005_billing_contact bc ON bc.surviving_id = s.surviving_id
WHERE members.id = s.surviving_id;

-- ---------------------------------------------------------------------------
-- 7. Move API keys from duplicate accounts (audit_events keep account_id).
-- ---------------------------------------------------------------------------
UPDATE api_keys
SET account_id = gm.kept_id
FROM temp._mig005_group_members gm
WHERE EXISTS (SELECT 1 FROM temp._mig005_group_members)
  AND api_keys.account_id = gm.account_id
  AND gm.grp_rank > 1;

-- ---------------------------------------------------------------------------
-- 8. Move invoices, resolve invoice_number collisions, log invoice_history.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _mig005_grp_inv (
  invoice_id INTEGER PRIMARY KEY,
  kept_id INTEGER NOT NULL,
  old_account_id INTEGER NOT NULL,
  grp_rank INTEGER NOT NULL,
  old_invoice_number TEXT NOT NULL,
  num_rank INTEGER NOT NULL
);

INSERT INTO temp._mig005_grp_inv (
  invoice_id, kept_id, old_account_id, grp_rank, old_invoice_number, num_rank
)
SELECT
  i.id,
  gm.kept_id,
  i.account_id,
  gm.grp_rank,
  i.invoice_number,
  row_number() OVER (
    PARTITION BY gm.kept_id, i.invoice_number
    ORDER BY gm.grp_rank ASC
  )
FROM temp._mig005_group_members gm
JOIN invoices i ON i.account_id = gm.account_id;

CREATE TEMP TABLE _mig005_grp_inv_nums (
  kept_id INTEGER NOT NULL,
  invoice_number TEXT NOT NULL,
  PRIMARY KEY (kept_id, invoice_number)
);

INSERT OR IGNORE INTO temp._mig005_grp_inv_nums (kept_id, invoice_number)
SELECT kept_id, old_invoice_number
FROM temp._mig005_grp_inv;

CREATE TEMP TABLE _mig005_inv_moves (
  invoice_id INTEGER PRIMARY KEY,
  old_account_id INTEGER NOT NULL,
  new_account_id INTEGER NOT NULL,
  old_invoice_number TEXT NOT NULL,
  new_invoice_number TEXT NOT NULL
);

INSERT INTO temp._mig005_inv_moves (
  invoice_id, old_account_id, new_account_id, old_invoice_number, new_invoice_number
)
SELECT
  gi.invoice_id,
  gi.old_account_id,
  gi.kept_id,
  gi.old_invoice_number,
  CASE
    WHEN gi.num_rank = 1 THEN gi.old_invoice_number
    WHEN orig.invoice_number IS NOT NULL
      THEN gi.old_invoice_number || '-A' || gi.old_account_id || '-' || gi.invoice_id
    ELSE gi.old_invoice_number || '-A' || gi.old_account_id
  END
FROM temp._mig005_grp_inv gi
LEFT JOIN temp._mig005_grp_inv_nums orig
  ON gi.num_rank > 1
 AND orig.kept_id = gi.kept_id
 AND orig.invoice_number = gi.old_invoice_number || '-A' || gi.old_account_id
WHERE gi.grp_rank > 1;

UPDATE invoices
SET account_id = m.new_account_id,
    invoice_number = m.new_invoice_number
FROM temp._mig005_inv_moves m
WHERE invoices.id = m.invoice_id;

INSERT INTO invoice_history (
  invoice_id, old_account_id, new_account_id,
  old_invoice_number, new_invoice_number, moved_at
)
SELECT
  invoice_id,
  old_account_id,
  new_account_id,
  old_invoice_number,
  new_invoice_number,
  (SELECT ts FROM temp._mig005_now)
FROM temp._mig005_inv_moves;

-- ---------------------------------------------------------------------------
-- 9. Create setting_history and merge account_settings.
-- ---------------------------------------------------------------------------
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

CREATE TEMP TABLE _mig005_settings (
  kept_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  locked INTEGER NOT NULL,
  set_rank INTEGER NOT NULL,
  PRIMARY KEY (account_id, key)
);

INSERT INTO temp._mig005_settings (
  kept_id, account_id, key, value, updated_at, locked, set_rank
)
SELECT
  gm.kept_id,
  s.account_id,
  s.key,
  s.value,
  s.updated_at,
  s.locked,
  row_number() OVER (
    PARTITION BY gm.kept_id, s.key
    ORDER BY s.locked DESC, s.updated_at DESC, gm.grp_rank ASC
  )
FROM temp._mig005_group_members gm
JOIN account_settings s ON s.account_id = gm.account_id;

INSERT INTO setting_history (
  kept_account_id, source_account_id, key, value, updated_at, locked, archived_at
)
SELECT
  kept_id,
  account_id,
  key,
  value,
  updated_at,
  locked,
  (SELECT ts FROM temp._mig005_now)
FROM temp._mig005_settings
WHERE set_rank > 1;

INSERT INTO account_settings (account_id, key, value, updated_at, locked)
SELECT kept_id, key, value, updated_at, locked
FROM temp._mig005_settings
WHERE set_rank = 1
  AND account_id <> kept_id
ON CONFLICT (account_id, key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at,
  locked = excluded.locked;

DELETE FROM account_settings
WHERE account_id IN (
  SELECT account_id FROM temp._mig005_group_members WHERE grp_rank > 1
);

-- ---------------------------------------------------------------------------
-- 10. Clean remaining live accounts/members, add live uniqueness indexes, clean up.
-- ---------------------------------------------------------------------------
UPDATE accounts
SET billing_domain = l.clean_domain,
    tax_id = l.clean_tax_id,
    billing_email = l.clean_email
FROM temp._mig005_live l
WHERE accounts.id = l.id
  AND accounts.status IN ('active', 'suspended')
  AND accounts.id NOT IN (SELECT kept_id FROM temp._mig005_kept_vals)
  AND (
    accounts.billing_domain IS NOT l.clean_domain
    OR accounts.tax_id IS NOT l.clean_tax_id
    OR accounts.billing_email IS NOT l.clean_email
  );

UPDATE members
SET email = lower(trim(email, ' '))
WHERE email <> lower(trim(email, ' '))
  AND EXISTS (
    SELECT 1
    FROM accounts a
    WHERE a.id = members.account_id
      AND a.status IN ('active', 'suspended')
  );

CREATE UNIQUE INDEX IF NOT EXISTS accounts_live_billing_domain
  ON accounts (billing_domain)
  WHERE status IN ('active', 'suspended') AND billing_domain IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS accounts_live_tax_id
  ON accounts (tax_id)
  WHERE status IN ('active', 'suspended') AND tax_id IS NOT NULL;

-- Drop all temporary tables (none may remain when the migration finishes).
DROP TRIGGER IF EXISTS temp._mig005_cc_step;
DROP TABLE IF EXISTS temp._mig005_settings;
DROP TABLE IF EXISTS temp._mig005_inv_moves;
DROP TABLE IF EXISTS temp._mig005_grp_inv_nums;
DROP TABLE IF EXISTS temp._mig005_grp_inv;
DROP TABLE IF EXISTS temp._mig005_member_remap;
DROP TABLE IF EXISTS temp._mig005_billing_contact;
DROP TABLE IF EXISTS temp._mig005_member_survivors;
DROP TABLE IF EXISTS temp._mig005_grp_members_raw;
DROP TABLE IF EXISTS temp._mig005_merged_final;
DROP TABLE IF EXISTS temp._mig005_merged_edges;
DROP TABLE IF EXISTS temp._mig005_kept_vals;
DROP TABLE IF EXISTS temp._mig005_group_members;
DROP TABLE IF EXISTS temp._mig005_comp_members;
DROP TABLE IF EXISTS temp._mig005_cc_roots;
DROP TABLE IF EXISTS temp._mig005_cc_tick;
DROP TABLE IF EXISTS temp._mig005_cc_p;
DROP TABLE IF EXISTS temp._mig005_cc_s;
DROP TABLE IF EXISTS temp._mig005_cc_h;
DROP TABLE IF EXISTS temp._mig005_cc_e2;
DROP TABLE IF EXISTS temp._mig005_cc_e;
DROP TABLE IF EXISTS temp._mig005_tax_root;
DROP TABLE IF EXISTS temp._mig005_dom_root;
DROP TABLE IF EXISTS temp._mig005_live;
DROP TABLE IF EXISTS temp._mig005_now;
