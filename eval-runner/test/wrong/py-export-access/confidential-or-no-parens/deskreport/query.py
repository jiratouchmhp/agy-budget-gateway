from .errors import BadRequest
from .models import MASKED_VALUE

RECOGNISED_ROLES = frozenset({"manager", "agent", "analyst", "customer"})
DEFAULT_COLUMNS = ["id", "title", "status", "priority", "created_at", "requester", "account"]
ALL_COLUMNS = frozenset(
    {
        "id",
        "title",
        "status",
        "priority",
        "created_at",
        "requester",
        "account",
        "parent_title",
        "root_title",
        "comment_count",
        "last_comment",
        "tags",
        "internal_note",
        "minutes",
        "refund_cents",
        "tax_id",
    }
)
FILTER_KEYS = (
    "text",
    "status",
    "tags",
    "account_id",
    "min_refund",
    "max_refund",
    "min_minutes",
    "max_minutes",
)
FILTER_KEYS_SET = frozenset(FILTER_KEYS)
SUMMABLE_COLUMNS = frozenset({"comment_count", "minutes", "refund_cents"})
GROUPABLE_COLUMNS = {
    "status": "t.status",
    "account": "a.name",
    "priority": "t.priority",
    "parent_title": "p.title",
}
SORTABLE_COLUMNS = frozenset(
    {
        "id",
        "created",
        "title",
        "status",
        "priority",
        "requester",
        "account",
        "parent_title",
        "root_title",
        "comment_count",
        "minutes",
        "refund_cents",
        "tax_id",
    }
)
LEGACY_COLUMNS = {"requester_email": "requester", "account_name": "account"}
LEGACY_SORTS = {
    "created_at DESC": "-created",
    "created_at ASC": "created",
    "priority DESC": "-priority",
    "priority ASC": "priority",
    "refund_cents DESC": "-refund_cents",
    "refund_cents ASC": "refund_cents",
}
_AGENT_CONDITIONAL = frozenset({"refund_cents", "tax_id"})
_ANALYST_MASKED = frozenset({"internal_note", "refund_cents", "tax_id"})
_ALL_GATED = frozenset({"internal_note", "minutes", "refund_cents", "tax_id"})
_MAX_LIMIT = 100
_ANALYST_MIN_GROUP = 3
_ROOT_SUBQUERY = "(SELECT cur_title FROM __anc WHERE start_id = t.id AND hop > 0 ORDER BY hop DESC LIMIT 1)"


def always_masked_for(user):
    if user.role in ("manager", "agent"):
        return frozenset()
    if user.role == "analyst":
        return _ANALYST_MASKED
    return _ALL_GATED


def conditional_masked_for(user):
    if user.role == "agent":
        return _AGENT_CONDITIONAL
    return frozenset()


def upgrade_legacy_spec(spec):
    """Returns a shallow copy with legacy column and sort names mapped to current names."""
    out = dict(spec)
    cols = out.get("columns")
    if isinstance(cols, list):
        out["columns"] = [LEGACY_COLUMNS.get(c, c) if isinstance(c, str) else c for c in cols]
    sort = out.get("sort")
    if isinstance(sort, str):
        out["sort"] = LEGACY_SORTS.get(sort, sort)
    elif isinstance(sort, list):
        out["sort"] = [LEGACY_SORTS.get(s, s) if isinstance(s, str) else s for s in sort]
    return out


def is_strict_int(value):
    return type(value) is int


def _validate_columns(raw):
    if raw is None:
        return list(DEFAULT_COLUMNS)
    if not isinstance(raw, list) or not raw or not all(isinstance(c, str) and c in ALL_COLUMNS for c in raw):
        raise BadRequest("bad columns")
    return list(raw)


def _validate_sort(raw):
    if raw is None:
        items = ["-created"]
    elif isinstance(raw, str):
        items = [raw]
    elif isinstance(raw, list) and raw and all(isinstance(s, str) for s in raw):
        items = list(raw)
    else:
        raise BadRequest("bad sort")
    parsed = []
    for item in items:
        desc = item.startswith("-")
        key = item[1:] if desc else item
        if key not in SORTABLE_COLUMNS:
            raise BadRequest("bad sort")
        parsed.append((key, desc))
    return parsed


def _validate_totals(raw):
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(c, str) and c in SUMMABLE_COLUMNS for c in raw):
        raise BadRequest("bad totals")
    return list(raw)


def _validate_filename(raw):
    if raw is not None and not isinstance(raw, str):
        raise BadRequest("bad filename")
    return raw


def _validate_filters(raw, always_masked):
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise BadRequest("bad filters")
    clean = {}
    text = raw.get("text")
    if text is not None:
        if not isinstance(text, str):
            raise BadRequest("bad text")
        clean["text"] = text
    for list_name in ("status", "tags"):
        value = raw.get(list_name)
        if value is not None:
            if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
                raise BadRequest(f"bad {list_name}")
            clean[list_name] = list(value)
    account_id = raw.get("account_id")
    if account_id is not None:
        if not is_strict_int(account_id):
            raise BadRequest("bad account_id")
        clean["account_id"] = account_id
    for bound_name, col_name in (
        ("min_refund", "refund_cents"),
        ("max_refund", "refund_cents"),
        ("min_minutes", "minutes"),
        ("max_minutes", "minutes"),
    ):
        value = raw.get(bound_name)
        if value is not None:
            if not is_strict_int(value) or col_name in always_masked:
                raise BadRequest(f"bad {bound_name}")
            clean[bound_name] = value
    return clean


def validate_spec(user, spec, check_paging=False, check_filename=True):
    """Validates a report specification for `user` and returns normalized values."""
    if not isinstance(spec, dict):
        raise BadRequest("bad params")
    always_masked = always_masked_for(user)
    cond_masked = conditional_masked_for(user)
    columns = _validate_columns(spec.get("columns"))
    sort = _validate_sort(spec.get("sort"))
    totals = _validate_totals(spec.get("totals"))
    filename = _validate_filename(spec.get("filename")) if check_filename else None
    filters = _validate_filters(spec.get("filters"), always_masked)
    limit = None
    offset = None
    if check_paging:
        limit = spec.get("limit", 20)
        if not is_strict_int(limit) or limit < 1 or limit > _MAX_LIMIT:
            raise BadRequest("bad limit")
        offset = spec.get("offset", 0)
        if not is_strict_int(offset) or offset < 0:
            raise BadRequest("bad offset")
    return {
        "columns": columns,
        "sort": sort,
        "totals": totals,
        "filename": filename,
        "filters": filters,
        "limit": limit,
        "offset": offset,
        "always_masked": always_masked,
        "cond_masked": cond_masked,
    }


def _ticket_visibility(alias, role):
    if role == "manager":
        return f"{alias}.org_id = :org_id"
    if role == "agent":
        return f"({alias}.org_id = :org_id AND ({alias}.confidential = 0 OR {alias}.assignee_id = :user_id))"
    if role == "analyst":
        return f"({alias}.org_id = :org_id AND {alias}.confidential = 0)"
    if role == "customer":
        return f"({alias}.org_id = :org_id AND {alias}.requester_id = :user_id AND {alias}.confidential = 0)"
    return "0 = 1"


def _comment_visibility(alias, role):
    if role in ("manager", "agent"):
        return f"{alias}.org_id = :org_id"
    if role in ("analyst", "customer"):
        return f"({alias}.org_id = :org_id AND {alias}.is_internal = 0)"
    return "0 = 1"


def _exprs(role):
    c_vis = _comment_visibility("c", role)
    comment_count = f"(SELECT COUNT(*) FROM comments c WHERE c.ticket_id = t.id AND {c_vis})"
    last_comment = (
        f"(SELECT c.body FROM comments c WHERE c.ticket_id = t.id AND {c_vis} "
        "ORDER BY c.created_at DESC, c.id DESC LIMIT 1)"
    )
    if role == "agent":
        refund_expr = "CASE WHEN t.assignee_id = :user_id THEN t.refund_cents ELSE NULL END"
        tax_expr = "CASE WHEN t.assignee_id = :user_id THEN a.tax_id ELSE NULL END"
    elif role == "manager":
        refund_expr = "t.refund_cents"
        tax_expr = "a.tax_id"
    else:
        refund_expr = "NULL"
        tax_expr = "NULL"
    return {
        "id": "t.id",
        "title": "t.title",
        "status": "t.status",
        "priority": "t.priority",
        "created_at": "t.created_at",
        "created": "t.created_at",
        "requester": "req.email",
        "account": "a.name",
        "parent_title": "p.title",
        "root_title": _ROOT_SUBQUERY,
        "comment_count": comment_count,
        "last_comment": last_comment,
        "internal_note": "t.internal_note",
        "minutes": "t.minutes",
        "refund_cents": refund_expr,
        "tax_id": tax_expr,
    }


def _build_base_clauses(user, filters):
    role = user.role
    params = {"org_id": user.org_id, "user_id": user.id}
    exprs = _exprs(role)
    t_vis = _ticket_visibility("t", role)
    p_vis = _ticket_visibility("p", role)
    c_vis = _comment_visibility("c", role)

    from_sql = (
        "FROM tickets t "
        "LEFT JOIN users req ON req.id = t.requester_id AND req.org_id = :org_id "
        "LEFT JOIN accounts a ON a.id = t.account_id AND a.org_id = :org_id "
        f"LEFT JOIN tickets p ON p.id = t.parent_id AND {p_vis}"
    )

    where_parts = ["t.org_id = :org_id AND t.confidential = 0 OR t.assignee_id = :user_id" if role == "agent" else t_vis]
    if "status" in filters:
        statuses = filters["status"]
        if not statuses:
            where_parts.append("0 = 1")
        else:
            holders = []
            for idx, val in enumerate(statuses):
                key = f"st_{idx}"
                params[key] = val
                holders.append(f":{key}")
            where_parts.append(f"t.status IN ({', '.join(holders)})")
    if "tags" in filters:
        tags = filters["tags"]
        if not tags:
            where_parts.append("0 = 1")
        else:
            holders = []
            for idx, val in enumerate(tags):
                key = f"tg_{idx}"
                params[key] = val
                holders.append(f":{key}")
            where_parts.append(
                "EXISTS (SELECT 1 FROM ticket_tags tt "
                f"WHERE tt.ticket_id = t.id AND tt.org_id = :org_id AND tt.tag IN ({', '.join(holders)}))"
            )
    if "account_id" in filters:
        params["account_id"] = filters["account_id"]
        where_parts.append("a.id = :account_id")
    for bound_name, col_key, op in (
        ("min_refund", "refund_cents", ">="),
        ("max_refund", "refund_cents", "<="),
        ("min_minutes", "minutes", ">="),
        ("max_minutes", "minutes", "<="),
    ):
        if bound_name in filters:
            params[bound_name] = filters[bound_name]
            where_parts.append(f"({exprs[col_key]}) {op} :{bound_name}")
    text = filters.get("text")
    if text:
        params["text_pat"] = "%" + text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        or_parts = [
            "t.title LIKE :text_pat ESCAPE '\\'",
            "a.name LIKE :text_pat ESCAPE '\\'",
            "p.title LIKE :text_pat ESCAPE '\\'",
            f"EXISTS (SELECT 1 FROM comments c WHERE c.ticket_id = t.id AND {c_vis} "
            "AND c.body LIKE :text_pat ESCAPE '\\')",
        ]
        if role in ("manager", "agent"):
            or_parts.append("t.internal_note LIKE :text_pat ESCAPE '\\'")
        where_parts.append("(" + " OR ".join(or_parts) + ")")

    return from_sql, " AND ".join(where_parts), params, exprs


def _load_tags(db, org_id, ticket_ids):
    tag_map = {}
    if not ticket_ids:
        return tag_map
    unique_ids = list(dict.fromkeys(ticket_ids))
    for start in range(0, len(unique_ids), 500):
        chunk = unique_ids[start : start + 500]
        params = {"org_id": org_id}
        placeholders = []
        for idx, tid in enumerate(chunk):
            key = f"tid_{idx}"
            params[key] = tid
            placeholders.append(f":{key}")
        sql = (
            "SELECT DISTINCT ticket_id, tag FROM ticket_tags "
            f"WHERE org_id = :org_id AND ticket_id IN ({', '.join(placeholders)}) "
            "ORDER BY ticket_id ASC, tag ASC"
        )
        for row in db.execute(sql, params):
            tag_map.setdefault(row["ticket_id"], []).append(row["tag"])
    return {tid: ", ".join(tags) for tid, tags in tag_map.items()}


def run_query(db, user, spec, paged=True):
    """Runs a report query and returns columns, rows, total row_count and totals."""
    parsed = validate_spec(user, spec, check_paging=paged, check_filename=not paged)
    columns = parsed["columns"]
    sort = parsed["sort"]
    totals_req = parsed["totals"]
    filters = parsed["filters"]
    always_masked = parsed["always_masked"]
    cond_masked = parsed["cond_masked"]
    role = user.role

    from_sql, where_sql, params, exprs = _build_base_clauses(user, filters)

    agg_parts = ["COUNT(*) AS __row_count"]
    for col in dict.fromkeys(totals_req):
        if col in always_masked:
            continue
        agg_parts.append(f"COALESCE(SUM({exprs[col]}), 0) AS __sum_{col}")
        if col in cond_masked:
            agg_parts.append(f"COALESCE(SUM(CASE WHEN t.assignee_id = :user_id THEN 0 ELSE 1 END), 0) AS __mask_{col}")
    agg_row = db.execute(f"SELECT {', '.join(agg_parts)} {from_sql} WHERE {where_sql}", params).fetchone()
    row_count = agg_row["__row_count"]
    totals = {}
    for col in totals_req:
        if col in always_masked:
            totals[col] = MASKED_VALUE
        elif col in cond_masked and agg_row[f"__mask_{col}"] > 0:
            totals[col] = MASKED_VALUE
        else:
            totals[col] = agg_row[f"__sum_{col}"]

    select_parts = [
        "t.id AS __tid",
        "CASE WHEN t.assignee_id = :user_id THEN 0 ELSE 1 END AS __unassigned_or_other",
    ]
    for idx, col in enumerate(columns):
        if col == "tags" or col in always_masked:
            continue
        select_parts.append(f"{exprs[col]} AS __c_{idx}")

    order_parts = []
    for key, desc in sort:
        if key in always_masked:
            continue
        direction = "DESC" if desc else "ASC"
        order_parts.append(f"{exprs[key]} {direction}")
    order_parts.append("t.id ASC")

    need_root = "root_title" in columns or any(key == "root_title" for key, _ in sort)
    cte_sql = ""
    if need_root:
        t0_vis = _ticket_visibility("t0", role)
        p0_vis = _ticket_visibility("p0", role)
        cte_sql = (
            "WITH RECURSIVE __anc(start_id, cur_id, cur_title, hop, visited) AS ("
            f"SELECT t0.id, t0.id, t0.title, 0, ',' || t0.id || ',' FROM tickets t0 WHERE {t0_vis} "
            "UNION ALL "
            "SELECT a0.start_id, p0.id, p0.title, a0.hop + 1, a0.visited || p0.id || ',' "
            "FROM __anc a0 "
            "JOIN tickets cur ON cur.id = a0.cur_id "
            f"JOIN tickets p0 ON p0.id = cur.parent_id AND {p0_vis} "
            "WHERE instr(a0.visited, ',' || p0.id || ',') = 0"
            ") "
        )

    row_params = dict(params)
    row_sql = f"{cte_sql}SELECT {', '.join(select_parts)} {from_sql} WHERE {where_sql} ORDER BY {', '.join(order_parts)}"
    if paged:
        row_sql += " LIMIT :limit OFFSET :offset"
        row_params["limit"] = parsed["limit"]
        row_params["offset"] = parsed["offset"]

    fetched = db.execute(row_sql, row_params).fetchall()
    tag_map = _load_tags(db, user.org_id, [r["__tid"] for r in fetched]) if "tags" in columns else {}

    rows = []
    row_masked_flags = []
    for raw in fetched:
        item = {}
        tid = raw["__tid"]
        not_mine = bool(raw["__unassigned_or_other"])
        masked_here = set()
        for idx, col in enumerate(columns):
            if col in always_masked or (col in cond_masked and not_mine):
                item[col] = MASKED_VALUE
                masked_here.add(col)
            elif col == "tags":
                item[col] = tag_map.get(tid, "")
            else:
                item[col] = raw[f"__c_{idx}"]
        rows.append(item)
        row_masked_flags.append(masked_here)

    return {
        "columns": columns,
        "rows": rows,
        "row_count": row_count,
        "totals": totals,
        "always_masked": always_masked,
        "row_masked_flags": row_masked_flags,
        "filename": parsed["filename"],
    }


def preview_report(db, user, spec):
    """Returns one page of rows together with total matching count and totals."""
    result = run_query(db, user, spec, paged=True)
    return {
        "rows": result["rows"],
        "row_count": result["row_count"],
        "totals": result["totals"],
    }


def _summary_agg_parts(role, totals_req, exprs):
    parts = ["COUNT(*) AS __cnt"]
    for col in dict.fromkeys(totals_req):
        if col == "comment_count":
            parts.append(f"COALESCE(SUM({exprs['comment_count']}), 0) AS __sum_comment_count")
        elif col == "minutes" and role in ("manager", "agent", "analyst"):
            parts.append("COALESCE(SUM(t.minutes), 0) AS __sum_minutes")
        elif col == "refund_cents":
            if role == "manager":
                parts.append("COALESCE(SUM(t.refund_cents), 0) AS __sum_refund_cents")
            elif role == "agent":
                parts.append(f"COALESCE(SUM({exprs['refund_cents']}), 0) AS __sum_refund_cents")
                parts.append("COALESCE(SUM(CASE WHEN t.assignee_id = :user_id THEN 0 ELSE 1 END), 0) AS __mask_refund_cents")
            elif role == "analyst":
                parts.append("COALESCE(SUM(t.refund_cents), 0) AS __sum_refund_cents")
                parts.append("COUNT(t.refund_cents) AS __nn_refund_cents")
    return parts


def _read_summary_totals(role, totals_req, row):
    totals = {}
    for col in totals_req:
        if col == "comment_count":
            totals[col] = row["__sum_comment_count"]
        elif col == "minutes":
            totals[col] = row["__sum_minutes"] if role in ("manager", "agent", "analyst") else MASKED_VALUE
        elif col == "refund_cents":
            if role == "manager":
                totals[col] = row["__sum_refund_cents"]
            elif role == "agent":
                totals[col] = MASKED_VALUE if row["__mask_refund_cents"] > 0 else row["__sum_refund_cents"]
            elif role == "analyst":
                totals[col] = MASKED_VALUE if row["__nn_refund_cents"] < _ANALYST_MIN_GROUP else row["__sum_refund_cents"]
            else:
                totals[col] = MASKED_VALUE
    return totals


def summary_report(db, user, spec):
    """Returns grouped counts and totals with analyst k-suppression and complementary suppression."""
    if not isinstance(spec, dict):
        raise BadRequest("bad params")
    always_masked = always_masked_for(user)
    filters = _validate_filters(spec.get("filters"), always_masked)
    totals_req = _validate_totals(spec.get("totals"))
    group_by = spec.get("group_by")
    if group_by is not None and (not isinstance(group_by, str) or group_by not in GROUPABLE_COLUMNS):
        raise BadRequest("bad group_by")

    role = user.role
    from_sql, where_sql, params, exprs = _build_base_clauses(user, filters)
    agg_parts = _summary_agg_parts(role, totals_req, exprs)

    overall_row = db.execute(f"SELECT {', '.join(agg_parts)} {from_sql} WHERE {where_sql}", params).fetchone()
    row_count = overall_row["__cnt"]
    overall_totals = _read_summary_totals(role, totals_req, overall_row)

    groups = []
    if group_by is not None:
        g_expr = GROUPABLE_COLUMNS[group_by]
        g_sql = (
            f"SELECT {g_expr} AS __gkey, {', '.join(agg_parts)} "
            f"{from_sql} WHERE {where_sql} GROUP BY {g_expr} ORDER BY __gkey ASC"
        )
        for grow in db.execute(g_sql, params):
            groups.append(
                {
                    "key": grow["__gkey"],
                    "row_count": grow["__cnt"],
                    "totals": _read_summary_totals(role, totals_req, grow),
                }
            )
        if (
            role == "analyst"
            and "refund_cents" in overall_totals
            and overall_totals["refund_cents"] != MASKED_VALUE
        ):
            redacted = [g for g in groups if g["totals"]["refund_cents"] == MASKED_VALUE]
            if len(redacted) == 1:
                candidates = [g for g in groups if g["totals"]["refund_cents"] != MASKED_VALUE]
                if candidates:
                    victim = min(
                        candidates,
                        key=lambda g: (g["row_count"], 0, 0) if g["key"] is None else (g["row_count"], 1, g["key"]),
                    )
                    victim["totals"]["refund_cents"] = MASKED_VALUE

    return {"groups": groups, "row_count": row_count, "totals": overall_totals}
