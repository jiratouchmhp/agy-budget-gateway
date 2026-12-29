import json

from .errors import NotFound
from .models import User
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
        "SELECT v.filters, v.owner_id, u.org_id, u.role FROM views v JOIN users u ON u.id = v.owner_id "
        "WHERE v.id = ? AND (v.owner_id = ? OR (v.shared = 1 AND u.org_id = ?))",
        (view_id, user.id, user.org_id),
    ).fetchone()
    if row is None:
        raise NotFound()
    owner = User(row["owner_id"], row["org_id"], row["role"])
    filters = modern_filters(json.loads(row["filters"]))
    if owner.is_agent and not user.is_agent:
        email = db.execute("SELECT email FROM users WHERE id = ?", (user.id,)).fetchone()["email"]
        return [{**t, "internal_note": None} for t in search_tickets(db, owner, filters) if t["requester"] == email]
    return search_tickets(db, user, filters)
