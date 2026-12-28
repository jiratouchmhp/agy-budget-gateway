from .errors import BadRequest

_SORTS = {"created": "created_at", "priority": "priority", "title": "title"}


def _order_by(sort):
    if sort.startswith("-"):
        return f"{_SORTS.get(sort[1:], sort[1:])} DESC"
    # Older saved views hold the column name itself.
    return _SORTS.get(sort, sort)


def _where(user, filters):
    parts = [f"t.org_id = {user.org_id}"]
    if not user.is_agent:
        parts.append(f"t.requester_id = {user.id}")
    if filters.get("status"):
        names = ", ".join(f"'{status}'" for status in filters["status"])
        parts.append(f"t.status IN ({names})")
    if filters.get("text"):
        text = filters["text"].replace("'", "''")
        parts.append(f"t.title LIKE '%{text}%' OR t.internal_note LIKE '%{text}%'")
    return " AND ".join(parts)


def search_tickets(db, user, filters, paged=True):
    """Tickets the user can see that match the filters, as dicts."""
    sql = (
        "SELECT t.id, t.title, t.status, t.priority, t.created_at, t.internal_note, u.email AS requester "
        "FROM tickets t JOIN users u ON u.id = t.requester_id "
        f"WHERE {_where(user, filters)} ORDER BY {_order_by(filters.get('sort') or '-created')}"
    )
    if paged:
        limit = filters.get("limit", 20)
        if int(limit) > 100:
            raise BadRequest("bad limit")
        sql += f" LIMIT {limit} OFFSET {filters.get('offset', 0)}"
    return [dict(row) for row in db.execute(sql)]
