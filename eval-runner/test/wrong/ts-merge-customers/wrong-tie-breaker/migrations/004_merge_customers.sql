-- Rank 1 is the customer that stays.
CREATE TEMP TABLE merge_plan (id INTEGER PRIMARY KEY, keep_id INTEGER NOT NULL, age_rank INTEGER NOT NULL);

INSERT INTO merge_plan (id, keep_id, age_rank)
SELECT
  id,
  first_value(id) OVER same_email AS keep_id,
  row_number() OVER same_email AS age_rank
FROM customers
WHERE deleted_at IS NULL AND trim(email) <> ''
WINDOW same_email AS (PARTITION BY lower(trim(email)) ORDER BY created_at, id);

CREATE INDEX temp.merge_plan_keep ON merge_plan (keep_id, age_rank);
DELETE FROM merge_plan
WHERE keep_id IN (SELECT keep_id FROM merge_plan GROUP BY keep_id HAVING count(*) = 1);

UPDATE customers
SET
  credit_cents = (
    SELECT sum(c.credit_cents) FROM merge_plan p JOIN customers c ON c.id = p.id
    WHERE p.keep_id = customers.id
  ),
  phone = (
    SELECT c.phone FROM merge_plan p JOIN customers c ON c.id = p.id
    WHERE p.keep_id = customers.id AND trim(c.phone) <> ''
    ORDER BY c.created_at, c.id DESC LIMIT 1
  )
WHERE id IN (SELECT keep_id FROM merge_plan);

UPDATE orders
SET customer_id = (SELECT keep_id FROM merge_plan WHERE id = customer_id)
WHERE customer_id IN (SELECT id FROM merge_plan WHERE id <> keep_id);

UPDATE support_notes
SET about = (SELECT keep_id FROM merge_plan WHERE id = about)
WHERE about IN (SELECT id FROM merge_plan WHERE id <> keep_id);

-- Leave one default for each kept customer before moving the addresses.
UPDATE addresses
SET is_default = 0
WHERE is_default = 1
  AND customer_id IN (SELECT id FROM merge_plan)
  AND id NOT IN (
    SELECT address_id FROM (
      SELECT a.id AS address_id, row_number() OVER (PARTITION BY p.keep_id ORDER BY (SELECT c2.created_at FROM customers c2 WHERE c2.id = p.id), a.customer_id DESC) AS n
      FROM merge_plan p JOIN addresses a ON a.customer_id = p.id AND a.is_default = 1
    ) WHERE n = 1
  );

UPDATE addresses
SET customer_id = (SELECT keep_id FROM merge_plan WHERE id = customer_id)
WHERE customer_id IN (SELECT id FROM merge_plan WHERE id <> keep_id);

INSERT INTO newsletter (customer_id, list, subscribed_at)
SELECT p.keep_id, n.list, min(n.subscribed_at)
FROM merge_plan p JOIN newsletter n ON n.customer_id = p.id
GROUP BY p.keep_id, n.list
ON CONFLICT (customer_id, list) DO UPDATE SET subscribed_at = excluded.subscribed_at;

DELETE FROM newsletter
WHERE customer_id IN (SELECT id FROM merge_plan WHERE id <> keep_id);

UPDATE customers
SET referred_by = (SELECT keep_id FROM merge_plan WHERE id = referred_by)
WHERE referred_by IN (SELECT id FROM merge_plan WHERE id <> keep_id);

UPDATE customers SET referred_by = NULL WHERE referred_by = id;

-- Deleting checks these links, which is slow without an index.
CREATE INDEX customers_by_referrer ON customers (referred_by);
CREATE INDEX addresses_by_customer ON addresses (customer_id);
CREATE INDEX support_notes_by_customer ON support_notes (about);

UPDATE customers SET referred_by = NULL WHERE id IN (SELECT id FROM merge_plan WHERE id <> keep_id);
DELETE FROM customers WHERE id IN (SELECT id FROM merge_plan WHERE id <> keep_id);

UPDATE customers SET email = nullif(lower(trim(email)), '') WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX customers_live_email ON customers (email) WHERE deleted_at IS NULL;

DROP TABLE temp.merge_plan;
