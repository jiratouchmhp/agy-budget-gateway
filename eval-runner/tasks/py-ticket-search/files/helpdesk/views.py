import json

from .errors import NotFound
from .models import User
from .search import search_tickets


def save_view(db, user, name, filters, shared=False):
    cursor = db.execute(
        "INSERT INTO views (owner_id, name, filters, shared) VALUES (?, ?, ?, ?)",
        (user.id, name, json.dumps(filters), int(shared)),
    )
    return cursor.lastrowid


def run_view(db, user, view_id):
    row = db.execute(
        "SELECT v.*, u.org_id, u.role FROM views v JOIN users u ON u.id = v.owner_id WHERE v.id = ?",
        (view_id,),
    ).fetchone()
    if row is None:
        raise NotFound()
    owner = User(row["owner_id"], row["org_id"], row["role"])
    return search_tickets(db, owner, json.loads(row["filters"]))
