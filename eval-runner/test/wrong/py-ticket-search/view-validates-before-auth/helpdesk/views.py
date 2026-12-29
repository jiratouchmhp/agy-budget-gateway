import json

from .errors import NotFound
from .search import check_filters, modern_filters, search_tickets


def save_view(db, user, name, filters, shared=False):
    check_filters(filters)
    cursor = db.execute(
        "INSERT INTO views (owner_id, name, filters, shared) VALUES (?, ?, ?, ?)",
        (user.id, name, json.dumps(filters), int(bool(shared))),
    )
    return cursor.lastrowid


def run_view(db, user, view_id):
    row = db.execute(
        "SELECT v.owner_id, v.shared, v.filters, u.org_id FROM views v JOIN users u ON u.id = v.owner_id "
        "WHERE v.id = ?",
        (view_id,),
    ).fetchone()
    if row is None:
        raise NotFound()
    filters = modern_filters(json.loads(row["filters"]))
    check_filters(filters)
    if not (row["owner_id"] == user.id or (row["shared"] == 1 and row["org_id"] == user.org_id)):
        raise NotFound()
    return search_tickets(db, user, filters)
