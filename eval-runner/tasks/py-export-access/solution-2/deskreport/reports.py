import copy
import json

from .errors import BadRequest, Forbidden, NotFound
from .export import export_report
from .query import (
    RECOGNISED_ROLES,
    SUPPORTED_FILTER_KEYS,
    validate_query_spec,
)

_CONFIG_KEYS = (
    "filters",
    "columns",
    "sort",
    "totals",
    "filename",
    "base_report_id",
    "locked_filters",
)
_OVERRIDE_KEYS = ("filters", "columns", "sort", "totals", "filename")

_LEGACY_COLUMNS = {
    "requester_email": "requester",
    "account_name": "account",
}

_LEGACY_SORTS = {
    "created_at DESC": "-created",
    "created_at ASC": "created",
    "priority DESC": "-priority",
    "priority ASC": "priority",
    "refund_cents DESC": "-refund_cents",
    "refund_cents ASC": "refund_cents",
}


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _can_access_report(user, row):
    if user.role not in RECOGNISED_ROLES:
        return False
    if row["org_id"] != user.org_id:
        return False
    scope = row["scope"]
    if scope == "private":
        return row["owner_id"] == user.id
    if scope == "agents":
        return user.role in ("manager", "agent")
    if scope == "org":
        return True
    return False


def _validate_locked_filters(value):
    if value is None:
        return []
    if not isinstance(value, list) or not all(
        isinstance(k, str) and k in SUPPORTED_FILTER_KEYS for k in value
    ):
        raise BadRequest("bad locked_filters")
    return list(value)


def _load_report_chain(db, user, start_id, max_len):
    """Loads report chain from oldest ancestor to `start_id`, checking access before limits."""
    chain = []
    visited = set()
    cur_id = start_id
    while cur_id is not None:
        if cur_id in visited:
            raise BadRequest("bad base_report_id")
        visited.add(cur_id)
        row = db.execute("SELECT * FROM reports WHERE id = ?", (cur_id,)).fetchone()
        if row is None or not _can_access_report(user, row):
            raise NotFound()
        if len(visited) > max_len:
            raise BadRequest("bad base_report_id")
        try:
            cfg = json.loads(row["config"])
        except Exception:
            raise BadRequest("bad config")
        if not isinstance(cfg, dict):
            raise BadRequest("bad config")
        next_id = cfg.get("base_report_id")
        if next_id is not None and not _is_int(next_id):
            raise BadRequest("bad base_report_id")
        chain.append((row, cfg))
        cur_id = next_id
    chain.reverse()
    return chain


def _translate_legacy_layer(cfg):
    layer = copy.deepcopy(cfg)
    if "columns" in layer and isinstance(layer["columns"], list):
        layer["columns"] = [
            _LEGACY_COLUMNS.get(c, c) if isinstance(c, str) else c for c in layer["columns"]
        ]
    if "sort" in layer:
        sort_val = layer["sort"]
        if isinstance(sort_val, str):
            layer["sort"] = _LEGACY_SORTS.get(sort_val, sort_val)
        elif isinstance(sort_val, list):
            layer["sort"] = [
                _LEGACY_SORTS.get(s, s) if isinstance(s, str) else s for s in sort_val
            ]
    return layer


def _same_filter_value(a, b):
    if type(a) is not type(b):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(_same_filter_value(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_same_filter_value(a[k], b[k]) for k in a)
    return a == b


def _merge_layers(layers):
    """Merges layers `(cfg, is_stored, can_lock)` in order from oldest ancestor to leaf."""
    merged = {}
    merged_filters = {}
    active_locks = set()

    for raw_cfg, is_stored, can_lock in layers:
        cfg = _translate_legacy_layer(raw_cfg) if is_stored else copy.deepcopy(raw_cfg)

        for key in ("columns", "sort", "totals", "filename"):
            if key in cfg:
                merged[key] = cfg[key]

        if "filters" in cfg:
            layer_filters = cfg["filters"]
            if layer_filters is None:
                if any(merged_filters.get(k) is not None for k in active_locks):
                    raise Forbidden()
                merged_filters = {}
            elif isinstance(layer_filters, dict):
                for key in active_locks:
                    if key in layer_filters:
                        new_val = layer_filters[key]
                        cur_val = merged_filters.get(key)
                        if not _same_filter_value(new_val, cur_val):
                            raise Forbidden()
                for key in SUPPORTED_FILTER_KEYS:
                    if key in layer_filters:
                        if layer_filters[key] is None:
                            merged_filters.pop(key, None)
                        else:
                            merged_filters[key] = layer_filters[key]
            else:
                raise BadRequest("bad filters")

        if can_lock and "locked_filters" in cfg:
            locks = _validate_locked_filters(cfg["locked_filters"])
            active_locks.update(locks)

    merged["filters"] = merged_filters
    return merged


def save_report(db, user, params):
    """Saves a named report configuration and returns its id."""
    if not isinstance(params, dict):
        raise BadRequest("bad params")

    if user.role not in RECOGNISED_ROLES:
        raise Forbidden()

    name = params.get("name")
    if not isinstance(name, str) or not name.strip():
        raise BadRequest("bad name")

    scope = params["scope"] if "scope" in params else "private"
    if not isinstance(scope, str) or scope not in ("private", "agents", "org"):
        raise BadRequest("bad scope")
    if scope in ("agents", "org") and user.role not in ("manager", "agent"):
        raise Forbidden()

    has_locked_filters = "locked_filters" in params and params["locked_filters"] is not None
    if has_locked_filters:
        _validate_locked_filters(params["locked_filters"])
        if user.role != "manager":
            raise Forbidden()

    base_report_id = params.get("base_report_id")
    if base_report_id is not None and not _is_int(base_report_id):
        raise BadRequest("bad base_report_id")

    layers = []
    if base_report_id is not None:
        ancestors = _load_report_chain(db, user, base_report_id, max_len=4)
        for _, cfg in ancestors:
            _validate_locked_filters(cfg.get("locked_filters"))
        for _, cfg in ancestors:
            layers.append((cfg, True, True))

    new_cfg = {key: copy.deepcopy(params[key]) for key in _CONFIG_KEYS if key in params}
    layers.append((new_cfg, False, True))

    merged = _merge_layers(layers)
    validate_query_spec(user, merged)

    cursor = db.execute(
        "INSERT INTO reports (org_id, owner_id, name, scope, config) VALUES (?, ?, ?, ?, ?)",
        (user.org_id, user.id, name, scope, json.dumps(new_cfg)),
    )
    return cursor.lastrowid


def list_reports(db, user):
    """Lists saved reports accessible to the caller, ordered by id ascending."""
    if user.role not in RECOGNISED_ROLES:
        return []
    rows = db.execute(
        "SELECT id, name, scope, owner_id, org_id FROM reports WHERE org_id = ? ORDER BY id ASC",
        (user.org_id,),
    )
    return [
        {
            "id": row["id"],
            "name": row["name"],
            "scope": row["scope"],
            "owner_id": row["owner_id"],
        }
        for row in rows
        if _can_access_report(user, row)
    ]


def run_report(db, user, report_id, overrides=None):
    """Runs a saved report as the caller and returns the exported CSV payload."""
    if report_id is None or not _is_int(report_id):
        raise BadRequest("bad report_id")

    chain = _load_report_chain(db, user, report_id, max_len=5)

    if overrides is not None and not isinstance(overrides, dict):
        raise BadRequest("bad overrides")

    for _, cfg in chain:
        _validate_locked_filters(cfg.get("locked_filters"))

    layers = [(cfg, True, True) for _, cfg in chain]
    if overrides is not None:
        override_layer = {k: copy.deepcopy(overrides[k]) for k in _OVERRIDE_KEYS if k in overrides}
        layers.append((override_layer, False, False))

    merged = _merge_layers(layers)
    validate_query_spec(user, merged)

    target_row = chain[-1][0]
    return export_report(db, user, merged, default_filename=target_row["name"])
