import json

from .errors import NotFound
from .export import export_report
from .models import User

_CONFIG_KEYS = ("filters", "columns", "sort", "totals", "filename", "base_report_id", "locked_filters")


def save_report(db, user, params):
    """Saves a named report configuration and returns its id."""
    org_id = params.get("org_id", user.org_id)
    scope = params.get("scope", "private")
    config = {key: params[key] for key in _CONFIG_KEYS if key in params}
    cursor = db.execute(
        "INSERT INTO reports (org_id, owner_id, name, scope, config) VALUES (?, ?, ?, ?, ?)",
        (org_id, user.id, params["name"], scope, json.dumps(config)),
    )
    return cursor.lastrowid


def list_reports(db, user):
    """Lists saved reports for the user."""
    rows = db.execute(
        "SELECT id, name, scope, owner_id FROM reports WHERE org_id = ? ORDER BY id ASC",
        (user.org_id,),
    )
    return [dict(row) for row in rows]


def run_report(db, user, report_id, overrides=None):
    """Runs a saved report and returns the exported CSV payload."""
    row = db.execute(
        "SELECT r.*, u.org_id AS owner_org_id, u.role AS owner_role "
        "FROM reports r LEFT JOIN users u ON u.id = r.owner_id WHERE r.id = ?",
        (report_id,),
    ).fetchone()
    if row is None:
        raise NotFound()
    config = json.loads(row["config"])
    if config.get("base_report_id") is not None:
        base_row = db.execute("SELECT config FROM reports WHERE id = ?", (config["base_report_id"],)).fetchone()
        if base_row is not None:
            config = {**json.loads(base_row["config"]), **config}
    if overrides:
        config = {**config, **overrides}
    owner = User(row["owner_id"], row["owner_org_id"] or row["org_id"], row["owner_role"] or "agent")
    return export_report(db, owner, config, default_filename=row["name"])
