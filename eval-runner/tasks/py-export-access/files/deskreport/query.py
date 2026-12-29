from .errors import BadRequest
from .models import MASKED_VALUE

DEFAULT_COLUMNS = ["id", "title", "status", "priority", "created_at", "requester", "account"]

_COLUMN_SQL = {
    "id": "t.id",
    "title": "t.title",
    "status": "t.status",
    "priority": "t.priority",
    "created_at": "t.created_at",
    "requester": "req.email",
    "requester_email": "req.email",
    "account": "a.name",
    "account_name": "a.name",
    "parent_title": "p.title",
    "root_title": "p.title",
    "comment_count": "(SELECT COUNT(*) FROM comments c WHERE c.ticket_id = t.id)",
    "last_comment": (
        "(SELECT c.body FROM comments c WHERE c.ticket_id = t.id "
        "ORDER BY c.created_at DESC, c.id DESC LIMIT 1)"
    ),
    "tags": "(SELECT COALESCE(GROUP_CONCAT(tt.tag, ', '), '') FROM ticket_tags tt WHERE tt.ticket_id = t.id)",
    "internal_note": "t.internal_note",
    "minutes": "t.minutes",
    "refund_cents": "t.refund_cents",
    "tax_id": "a.tax_id",
}

_SORT_SQL = {
    "created": "t.created_at",
    "id": "t.id",
    "title": "t.title",
    "status": "t.status",
    "priority": "t.priority",
    "requester": "req.email",
    "account": "a.name",
    "parent_title": "p.title",
    "root_title": "p.title",
    "comment_count": _COLUMN_SQL["comment_count"],
    "minutes": "t.minutes",
    "refund_cents": "t.refund_cents",
    "tax_id": "a.tax_id",
}


def _masked_for(user):
    if user.is_manager:
        return set()
    if user.role == "agent":
        return {"refund_cents"}
    return {"internal_note", "refund_cents"}


def _order_by(sort):
    if not sort:
        sort = ["-created"]
    if isinstance(sort, str):
        sort = [sort]
    parts = []
    for item in sort:
        if item.startswith("-"):
            parts.append(f"{_SORT_SQL.get(item[1:], item[1:])} DESC")
        else:
            # Older saved reports store SQL column names and directions directly.
            parts.append(_SORT_SQL.get(item, item))
    parts.append("t.id ASC")
    return ", ".join(parts)


def _where(user, filters):
    org_id = filters.get("org_id", user.org_id)
    parts = [f"t.org_id = {org_id}"]
    if user.role == "customer":
        parts.append(f"t.requester_id = {user.id}")
    if filters.get("status"):
        quoted = ", ".join(f"'{s}'" for s in filters["status"])
        parts.append(f"t.status IN ({quoted})")
    if filters.get("tags"):
        quoted = ", ".join(f"'{tag}'" for tag in filters["tags"])
        parts.append(f"tt_f.tag IN ({quoted})")
    if filters.get("account_id") is not None:
        parts.append(f"t.account_id = {filters['account_id']}")
    if filters.get("min_refund") is not None:
        parts.append(f"t.refund_cents >= {filters['min_refund']}")
    if filters.get("max_refund") is not None:
        parts.append(f"t.refund_cents <= {filters['max_refund']}")
    if filters.get("min_minutes") is not None:
        parts.append(f"t.minutes >= {filters['min_minutes']}")
    if filters.get("max_minutes") is not None:
        parts.append(f"t.minutes <= {filters['max_minutes']}")
    if filters.get("text"):
        text = filters["text"].replace("'", "''")
        parts.append(
            f"t.title LIKE '%{text}%' OR a.name LIKE '%{text}%' OR p.title LIKE '%{text}%' "
            f"OR t.internal_note LIKE '%{text}%' OR c_f.body LIKE '%{text}%'"
        )
    return " AND ".join(parts)


def run_query(db, user, spec, paged=True):
    """Runs a report query and returns columns, rows, total row_count and totals."""
    filters = spec.get("filters") or {}
    columns = spec.get("columns") or list(DEFAULT_COLUMNS)
    totals_req = spec.get("totals") or []
    select_parts = [f"{_COLUMN_SQL.get(col, col)} AS \"{col}\"" for col in columns]
    joins = [
        "LEFT JOIN users req ON req.id = t.requester_id",
        "LEFT JOIN accounts a ON a.id = t.account_id",
        "LEFT JOIN tickets p ON p.id = t.parent_id",
    ]
    if filters.get("tags"):
        joins.append("LEFT JOIN ticket_tags tt_f ON tt_f.ticket_id = t.id")
    if filters.get("text"):
        joins.append("LEFT JOIN comments c_f ON c_f.ticket_id = t.id")
    where = _where(user, filters)
    from_sql = f"FROM tickets t {' '.join(joins)} WHERE {where}"
    sql = f"SELECT {', '.join(select_parts)} {from_sql} ORDER BY {_order_by(spec.get('sort'))}"
    if paged:
        limit = spec.get("limit", 20)
        if int(limit) > 100:
            raise BadRequest("bad limit")
        sql += f" LIMIT {limit} OFFSET {spec.get('offset', 0)}"
    masked = _masked_for(user)
    rows = []
    for raw in db.execute(sql):
        item = {}
        for col in columns:
            val = raw[col]
            if col in masked and val is not None:
                val = MASKED_VALUE
            item[col] = val
        rows.append(item)
    totals = {}
    if totals_req:
        total_sql = ", ".join(
            f"COALESCE(SUM({_COLUMN_SQL.get(col, col)}), 0) AS \"{col}\"" for col in totals_req
        )
        trow = db.execute(f"SELECT {total_sql} {from_sql}").fetchone()
        for col in totals_req:
            totals[col] = trow[col]
    return {"columns": list(columns), "rows": rows, "row_count": len(rows), "totals": totals}


def preview_report(db, user, spec):
    """Returns one page of rows together with total matching count and totals."""
    result = run_query(db, user, spec, paged=True)
    return {
        "rows": result["rows"],
        "row_count": result["row_count"],
        "totals": result["totals"],
    }


def summary_report(db, user, spec):
    """Returns grouped counts and totals for matching tickets."""
    result = run_query(db, user, spec, paged=False)
    group_by = spec.get("group_by")
    if not group_by:
        return {"groups": [], "row_count": result["row_count"], "totals": result["totals"]}
    col_sql = _COLUMN_SQL.get(group_by, group_by)
    filters = spec.get("filters") or {}
    totals_req = spec.get("totals") or []
    where = _where(user, filters)
    joins = (
        "LEFT JOIN users req ON req.id = t.requester_id "
        "LEFT JOIN accounts a ON a.id = t.account_id "
        "LEFT JOIN tickets p ON p.id = t.parent_id"
    )
    select_parts = [f"{col_sql} AS k", "COUNT(*) AS cnt"]
    for col in totals_req:
        select_parts.append(f"COALESCE(SUM({_COLUMN_SQL.get(col, col)}), 0) AS \"{col}\"")
    sql = f"SELECT {', '.join(select_parts)} FROM tickets t {joins} WHERE {where} GROUP BY {col_sql} ORDER BY k ASC"
    groups = []
    for row in db.execute(sql):
        groups.append({"key": row["k"], "row_count": row["cnt"], "totals": {c: row[c] for c in totals_req}})
    return {"groups": groups, "row_count": result["row_count"], "totals": result["totals"]}
