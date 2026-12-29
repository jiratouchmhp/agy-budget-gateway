-- See docs/customer-merge.md.

-- 1. Emails of customers that are not deleted get their stored form.
UPDATE customers SET email = lower(trim(email)) WHERE deleted_at IS NULL;
UPDATE customers SET email = NULL WHERE deleted_at IS NULL AND email = '';

-- 2. Who merges into whom.
CREATE INDEX tmp_oldest_by_email ON customers (email, created_at, id) WHERE deleted_at IS NULL;

CREATE TABLE tmp_merge (old_id INTEGER PRIMARY KEY, new_id INTEGER NOT NULL, created_at TEXT NOT NULL);

INSERT INTO tmp_merge (old_id, new_id, created_at)
SELECT c.id, k.id, c.created_at
FROM customers c
JOIN customers k ON k.id = (
  SELECT o.id FROM customers o
  WHERE o.deleted_at IS NULL AND o.email = c.email
  ORDER BY o.created_at, o.id LIMIT 1
)
WHERE c.deleted_at IS NULL AND c.email IS NOT NULL AND k.id <> c.id;

CREATE INDEX tmp_merge_by_new ON tmp_merge (new_id, created_at, old_id);

-- 3. Phone and credit.
UPDATE customers
SET phone = (
  SELECT d.phone FROM tmp_merge m JOIN customers d ON d.id = m.old_id
  WHERE m.new_id = customers.id AND d.phone IS NOT NULL
  ORDER BY m.created_at, m.old_id LIMIT 1
)
WHERE phone IS NULL AND id IN (SELECT new_id FROM tmp_merge);

UPDATE customers
SET credit_cents = credit_cents + (
  SELECT sum(d.credit_cents) FROM tmp_merge m JOIN customers d ON d.id = m.old_id WHERE m.new_id = customers.id
)
WHERE id IN (SELECT new_id FROM tmp_merge);

-- 4. Newsletter: take the duplicate rows out, then put them back under the kept customer.
CREATE TABLE tmp_newsletter AS
SELECT coalesce(m.new_id, n.customer_id) AS customer_id, n.list AS list, min(n.subscribed_at) AS subscribed_at
FROM newsletter n LEFT JOIN tmp_merge m ON m.old_id = n.customer_id
WHERE n.customer_id IN (SELECT old_id FROM tmp_merge UNION SELECT new_id FROM tmp_merge)
GROUP BY 1, 2;
DELETE FROM newsletter WHERE customer_id IN (SELECT old_id FROM tmp_merge UNION SELECT new_id FROM tmp_merge);
INSERT INTO newsletter SELECT customer_id, list, subscribed_at FROM tmp_newsletter;

-- 5. Addresses: choose the default, take the flag from all, move them, and set it again.
CREATE TABLE tmp_default AS
SELECT k.new_id AS customer_id, coalesce(
  (SELECT a.id FROM addresses a WHERE a.customer_id = k.new_id AND a.is_default = 1),
  (SELECT a.id FROM tmp_merge m JOIN addresses a ON a.customer_id = m.old_id AND a.is_default = 1
   WHERE m.new_id = k.new_id ORDER BY m.created_at, m.old_id LIMIT 1)
) AS address_id
FROM (SELECT DISTINCT new_id FROM tmp_merge) k;

UPDATE addresses SET is_default = 0
WHERE customer_id IN (SELECT old_id FROM tmp_merge UNION SELECT new_id FROM tmp_merge);
UPDATE addresses SET customer_id = (SELECT new_id FROM tmp_merge WHERE old_id = customer_id)
WHERE customer_id IN (SELECT old_id FROM tmp_merge);
UPDATE addresses SET is_default = 1 WHERE id IN (SELECT address_id FROM tmp_default);

-- 6. The other links.
UPDATE orders SET customer_id = (SELECT new_id FROM tmp_merge WHERE old_id = customer_id)
WHERE customer_id IN (SELECT old_id FROM tmp_merge);
UPDATE support_notes SET about = (SELECT new_id FROM tmp_merge WHERE old_id = about)
WHERE about IN (SELECT old_id FROM tmp_merge);
UPDATE customers SET referred_by = (SELECT new_id FROM tmp_merge WHERE old_id = referred_by)
WHERE referred_by IN (SELECT old_id FROM tmp_merge);
UPDATE customers SET referred_by = NULL
WHERE referred_by = id AND id IN (SELECT new_id FROM tmp_merge);

-- 7. The duplicates go. The indexes keep the foreign key checks fast.
CREATE INDEX addresses_customer ON addresses (customer_id);
CREATE INDEX support_notes_about ON support_notes (about);
CREATE INDEX customers_referred_by ON customers (referred_by);
DELETE FROM customers WHERE id IN (SELECT old_id FROM tmp_merge);

DROP TABLE tmp_default;
DROP TABLE tmp_newsletter;
DROP TABLE tmp_merge;
DROP INDEX tmp_oldest_by_email;

-- 8. And it cannot happen again.
CREATE UNIQUE INDEX customers_email ON customers (email) WHERE deleted_at IS NULL;
