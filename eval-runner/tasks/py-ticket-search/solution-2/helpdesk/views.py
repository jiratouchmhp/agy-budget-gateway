import json

from .errors import NotFound
from .filters import read_filters
from .search import search_tickets

# How views saved before 2025 write their sort.
_OLD_SORTS = {
    "created_at DESC": "-created",
    "created_at ASC": "created",
    "priority DESC": "-priority",
    "priority ASC": "priority",
}


def save_view(db, user, name, filters, shared=False):
    read_filters(filters)
    cursor = db.execute(
        "INSERT INTO views (owner_id, name, filters, shared) VALUES (?, ?, ?, ?)",
        (user.id, name, json.dumps(filters), int(shared)),
    )
    return cursor.lastrowid


def run_view(db, user, view_id):
    row = db.execute(
        "SELECT v.filters FROM views v JOIN users owner ON owner.id = v.owner_id "
        "WHERE v.id = :view_id AND (v.owner_id = :user_id OR (v.shared AND owner.org_id = :org_id))",
        {"view_id": view_id, "user_id": user.id, "org_id": user.org_id},
    ).fetchone()
    if row is None:
        raise NotFound()
    filters = json.loads(row["filters"])
    sort = filters.get("sort")
    if isinstance(sort, str):
        filters["sort"] = _OLD_SORTS.get(sort, sort)
    return search_tickets(db, user, filters)
