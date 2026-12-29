import json

from .filters import ORDER_BY, read_filters

# One fixed text. Who asks and what they look for are only ever bound as values.
_QUERY = """
SELECT t.id, t.title, t.status, t.priority, t.created_at,
       CASE WHEN :is_agent THEN t.internal_note END AS internal_note,
       u.email AS requester
FROM tickets t JOIN users u ON u.id = t.requester_id
WHERE t.org_id = :org_id
  AND (:is_agent OR t.requester_id = :user_id)
  AND (instr(lower(t.title), lower(:text)) OR (:is_agent AND instr(lower(t.internal_note), lower(:text))))
  AND (:statuses IS NULL OR t.status IN (SELECT value FROM json_each(:statuses)))
ORDER BY {order_by}, t.id
LIMIT :limit OFFSET :offset
"""

_NO_LIMIT = -1
_LARGEST_INTEGER = 2**63 - 1  # What SQLite can take. No table has that many rows.


def search_tickets(db, user, filters, paged=True):
    """Tickets the user can see that match the filters, as dicts."""
    wanted = read_filters(filters)
    values = {
        "is_agent": user.is_agent,
        "org_id": user.org_id,
        "user_id": user.id,
        "text": wanted["text"],
        "statuses": None if wanted["status"] is None else json.dumps(wanted["status"]),
        "limit": wanted["limit"] if paged else _NO_LIMIT,
        "offset": min(wanted["offset"], _LARGEST_INTEGER) if paged else 0,
    }
    rows = db.execute(_QUERY.format(order_by=ORDER_BY[wanted["sort"]]), values)
    return [dict(row) for row in rows]
