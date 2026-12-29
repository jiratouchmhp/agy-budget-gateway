import json

from .errors import BadRequest, Forbidden, NotFound
from .export import export_report
from .query import (
    FILTER_KEYS,
    FILTER_KEYS_SET,
    RECOGNISED_ROLES,
    is_strict_int,
    upgrade_legacy_spec,
    validate_spec,
)

_MERGE_KEYS = ("filters", "columns", "sort", "totals", "filename")
_VALID_SCOPES = frozenset({"private", "agents", "org"})
_MAX_CHAIN = 5


def _can_open(user, row):
    if user.role not in RECOGNISED_ROLES or row["org_id"] != user.org_id:
        return False
    scope = row["scope"]
    if scope == "private":
        return row["owner_id"] == user.id
    if scope == "agents":
        return user.role in ("manager", "agent")
    if scope == "org":
        return True
    return False


def _validate_locked_filters(raw):
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(k, str) and k in FILTER_KEYS_SET for k in raw):
        raise BadRequest("bad locked_filters")
    return list(raw)


def _same_filter_value(a, b):
    if type(a) is not type(b):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(_same_filter_value(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_same_filter_value(a[k], b[k]) for k in a)
    return a == b


def _merge_layer(base, layer, locked_keys, allow_lock=True):
    out = dict(base)
    prev_f = dict(base["filters"]) if isinstance(base.get("filters"), dict) else {}
    if "filters" in layer:
        lf = layer["filters"]
        if lf is None:
            if any(prev_f.get(k) is not None for k in locked_keys):
                raise Forbidden()
            out["filters"] = {}
        elif not isinstance(lf, dict):
            raise BadRequest("bad filters")
        else:
            for k in locked_keys:
                if k in lf and not _same_filter_value(lf[k], prev_f.get(k)):
                    raise Forbidden()
            for key in FILTER_KEYS:
                if key in lf:
                    if lf[key] is None:
                        prev_f.pop(key, None)
                    else:
                        prev_f[key] = lf[key]
            out["filters"] = prev_f
    elif "filters" in base:
        out["filters"] = prev_f
    for key in ("columns", "sort", "totals", "filename"):
        if key in layer:
            out[key] = layer[key]
    new_locked = set(locked_keys)
    if allow_lock and "locked_filters" in layer and layer["locked_filters"] is not None:
        new_locked.update(_validate_locked_filters(layer["locked_filters"]))
    return out, new_locked


def _load_chain(db, user, start_id, max_reports):
    """Loads accessible stored reports from oldest ancestor to `start_id`."""
    rows_and_configs = []
    seen = set()
    cur_id = start_id
    while cur_id is not None:
        if cur_id in seen:
            raise BadRequest("bad base_report_id")
        row = db.execute(
            "SELECT id, org_id, owner_id, name, scope, config FROM reports WHERE id = ?",
            (cur_id,),
        ).fetchone()
        if row is None or not _can_open(user, row):
            raise NotFound()
        seen.add(cur_id)
        if len(seen) > max_reports:
            raise BadRequest("bad base_report_id")
        try:
            stored = json.loads(row["config"])
        except (TypeError, ValueError):
            raise BadRequest("bad config") from None
        if not isinstance(stored, dict):
            raise BadRequest("bad config")
        base_id = stored.get("base_report_id")
        if base_id is not None and not is_strict_int(base_id):
            raise BadRequest("bad base_report_id")
        layer = upgrade_legacy_spec({k: stored[k] for k in _MERGE_KEYS if k in stored})
        if "locked_filters" in stored:
            layer["locked_filters"] = stored["locked_filters"]
        rows_and_configs.append((row, layer))
        cur_id = base_id
    rows_and_configs.reverse()
    return rows_and_configs


def save_report(db, user, params):
    """Saves a named report configuration and returns its id."""
    if not isinstance(params, dict):
        raise BadRequest("bad params")
    if user.role not in RECOGNISED_ROLES:
        raise Forbidden()
    name = params.get("name")
    if not isinstance(name, str) or name.strip() == "":
        raise BadRequest("bad name")
    scope = params.get("scope", "private")
    if not isinstance(scope, str) or scope not in _VALID_SCOPES:
        raise BadRequest("bad scope")
    if user.role not in ("manager", "agent") and scope != "private":
        raise Forbidden()
    has_locked = "locked_filters" in params
    raw_locked = params.get("locked_filters")
    if raw_locked is not None:
        _validate_locked_filters(raw_locked)
        if user.role != "manager":
            raise Forbidden()
    base_id = params.get("base_report_id")
    if base_id is not None and not is_strict_int(base_id):
        raise BadRequest("bad base_report_id")

    merged = {}
    locked = set()
    if base_id is not None:
        ancestors = _load_chain(db, user, base_id, _MAX_CHAIN - 1)
        for _, layer in ancestors:
            if "locked_filters" in layer:
                _validate_locked_filters(layer["locked_filters"])
        for _, layer in ancestors:
            merged, locked = _merge_layer(merged, layer, locked, allow_lock=True)

    own_layer = {key: params[key] for key in _MERGE_KEYS if key in params}
    if has_locked:
        own_layer["locked_filters"] = raw_locked
    merged, locked = _merge_layer(merged, own_layer, locked, allow_lock=True)
    validate_spec(user, merged, check_paging=False)

    stored = {}
    if base_id is not None:
        stored["base_report_id"] = base_id
    if raw_locked is not None:
        stored["locked_filters"] = list(raw_locked)
    for key in _MERGE_KEYS:
        if key not in params:
            continue
        val = params[key]
        if key == "filters" and isinstance(val, dict):
            stored[key] = {fk: val[fk] for fk in FILTER_KEYS if fk in val}
        else:
            stored[key] = val

    cursor = db.execute(
        "INSERT INTO reports (org_id, owner_id, name, scope, config) VALUES (?, ?, ?, ?, ?)",
        (user.org_id, user.id, name, scope, json.dumps(stored)),
    )
    return cursor.lastrowid


def list_reports(db, user):
    """Lists saved reports the user is allowed to open, ordered by id ascending."""
    if user.role not in RECOGNISED_ROLES:
        return []
    if user.role in ("manager", "agent"):
        sql = (
            "SELECT id, name, scope, owner_id FROM reports "
            "WHERE org_id = ? AND (scope IN ('org', 'agents') OR (scope = 'private' AND owner_id = ?)) "
            "ORDER BY id ASC"
        )
    else:
        sql = (
            "SELECT id, name, scope, owner_id FROM reports "
            "WHERE org_id = ? AND (scope = 'org' OR (scope = 'private' AND owner_id = ?)) "
            "ORDER BY id ASC"
        )
    return [dict(row) for row in db.execute(sql, (user.org_id, user.id))]


def run_report(db, user, report_id, overrides=None):
    """Runs a saved report under the caller's rights and returns the exported CSV payload."""
    if not is_strict_int(report_id):
        raise BadRequest("bad report_id")
    chain = _load_chain(db, user, report_id, _MAX_CHAIN)
    target_row = chain[-1][0]
    if overrides is not None and not isinstance(overrides, dict):
        raise BadRequest("bad overrides")
    for _, layer in chain:
        if "locked_filters" in layer:
            _validate_locked_filters(layer["locked_filters"])
    merged = {}
    locked = set()
    for _, layer in chain:
        merged, locked = _merge_layer(merged, layer, locked, allow_lock=True)
    if overrides is not None:
        overrides = upgrade_legacy_spec(overrides)
        merged, _ = _merge_layer(
            merged,
            {k: overrides[k] for k in _MERGE_KEYS if k in overrides},
            locked,
            allow_lock=False,
        )
    return export_report(db, user, merged, default_filename=target_row["name"])
