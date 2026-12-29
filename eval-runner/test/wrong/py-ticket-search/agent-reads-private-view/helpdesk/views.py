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
        "SELECT v.filters FROM views v JOIN users u ON u.id = v.owner_id "
        "WHERE v.id = ? AND (v.owner_id = ? OR (u.org_id = ? AND (? = 1 OR v.shared = 1)))",
        (view_id, user.id, user.org_id, int(user.is_agent)),
    ).fetchone()
    if row is None:
        raise NotFound()
    return search_tickets(db, user, modern_filters(json.loads(row["filters"])))
