from .errors import BadRequest

_SORTS = {"created": "t.created_at", "priority": "t.priority", "title": "t.title"}
_OLD_SORTS = {
    "created_at DESC": "-created",
    "created_at ASC": "created",
    "priority DESC": "-priority",
    "priority ASC": "priority",
}
_MAX_LIMIT = 100
_MAX_OFFSET = 2**63 - 1


def modern_filters(filters):
    """Filters of a saved view, with an old form of `sort` turned into today's."""
    if not isinstance(filters, dict):
        return filters
    sort = filters.get("sort")
    if isinstance(sort, str) and sort in _OLD_SORTS:
        return {**filters, "sort": _OLD_SORTS[sort]}
    return filters


def _whole_number(filters, name, default, lowest, highest=None):
    value = filters.get(name, default)
    if type(value) is not int or value < lowest or (highest is not None and value > highest):
        raise BadRequest(f"bad {name}")
    return value


def check_filters(filters, paged=True):
    """Raises BadRequest for anything that is not a valid filter. Returns the values to use."""
    if not isinstance(filters, dict):
        raise BadRequest("bad filters")
    text = filters.get("text", "")
    if not isinstance(text, str):
        raise BadRequest("bad text")
    status = filters.get("status")
    if status is not None and not (isinstance(status, list) and all(isinstance(s, str) for s in status)):
        raise BadRequest("bad status")
    sort = filters.get("sort", "-created")
    if not isinstance(sort, str) or sort.removeprefix("-") not in _SORTS:
        raise BadRequest("bad sort")
    limit = _whole_number(filters, "limit", 20, 1, _MAX_LIMIT) if paged else 20
    offset = _whole_number(filters, "offset", 0, 0) if paged else 0
    return text, status, sort, limit, offset


def _order_by(sort):
    direction = "DESC" if sort.startswith("-") else "ASC"
    return f"{_SORTS[sort.removeprefix('-')]} {direction}, t.id ASC"


def _where(user, text, status):
    parts, values = ["t.org_id = ?"], [user.org_id]
    if not user.is_agent:
        parts.append("t.requester_id = ?")
        values.append(user.id)
    if status is not None:
        parts.append(f"t.status IN ({', '.join('?' * len(status))})")
        values.extend(status)
    if text:
        pattern = "%" + text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        columns = ["t.title", "t.internal_note"] if user.is_agent else ["t.title"]
        parts.append("(" + " OR ".join(f"{column} LIKE ? ESCAPE '\\'" for column in columns) + ")")
        values.extend([pattern] * len(columns))
    return " AND ".join(parts), values


def search_tickets(db, user, filters, paged=True):
    """Tickets the user can see that match the filters, as dicts."""
    text, status, sort, limit, offset = check_filters(filters, paged=paged)
    where, values = _where(user, text, status)
    note = "t.internal_note" if user.is_agent else "NULL"
    sql = (
        f"SELECT t.id, t.title, t.status, t.priority, t.created_at, {note} AS internal_note, u.email AS requester "
        "FROM tickets t JOIN users u ON u.id = t.requester_id "
        f"WHERE {where} ORDER BY {_order_by(sort)}"
    )
    if paged:
        sql += " LIMIT ? OFFSET ?"
        values += [limit, min(offset, _MAX_OFFSET)]
    return [dict(row) for row in db.execute(sql, values)]
