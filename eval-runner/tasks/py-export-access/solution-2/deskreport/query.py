from .errors import BadRequest
from .models import MASKED_VALUE

RECOGNISED_ROLES = frozenset({"manager", "agent", "analyst", "customer"})

DEFAULT_COLUMNS = ["id", "title", "status", "priority", "created_at", "requester", "account"]

ALLOWED_COLUMNS = frozenset(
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

ALLOWED_SORT_FIELDS = frozenset(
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

ALLOWED_TOTALS = frozenset({"comment_count", "minutes", "refund_cents"})
ALLOWED_GROUP_BY = frozenset({"status", "account", "priority", "parent_title"})

SUPPORTED_FILTER_KEYS = frozenset(
    {
        "text",
        "status",
        "tags",
        "account_id",
        "min_refund",
        "max_refund",
        "min_minutes",
        "max_minutes",
    }
)

_GROUP_SQL = {
    "status": "t.status",
    "account": "a.name",
    "priority": "t.priority",
    "parent_title": "p.title",
}

_INT_FILTER_KEYS = ("account_id", "min_refund", "max_refund", "min_minutes", "max_minutes")
_LIST_STR_FILTER_KEYS = ("status", "tags")

_ROOT_CTE_SQL = """
WITH RECURSIVE
vis AS (
  SELECT id, parent_id, title FROM tickets t WHERE {vis_pred}
),
anc(start_id, cur_id, cur_title, next_id, depth, path) AS (
  SELECT v.id, p.id, p.title, p.parent_id, 1, ',' || v.id || ',' || p.id || ','
  FROM vis v
  JOIN vis p ON p.id = v.parent_id AND p.id != v.id
  UNION ALL
  SELECT a.start_id, p.id, p.title, p.parent_id, a.depth + 1, a.path || p.id || ','
  FROM anc a
  JOIN vis p ON p.id = a.next_id
  WHERE instr(a.path, ',' || p.id || ',') = 0
),
roots AS (
  SELECT start_id, cur_title AS root_title
  FROM (
    SELECT start_id, cur_title,
           ROW_NUMBER() OVER (PARTITION BY start_id ORDER BY depth DESC) AS rn
    FROM anc
  )
  WHERE rn = 1
)
""".strip()


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def always_masked_for(user):
    """Returns columns always masked on rows for the caller's role."""
    if user.role == "manager":
        return frozenset()
    if user.role == "agent":
        return frozenset()
    if user.role == "analyst":
        return frozenset({"internal_note", "refund_cents", "tax_id"})
    return frozenset({"internal_note", "minutes", "refund_cents", "tax_id"})


def is_cell_masked(user, col, assignee_id):
    """Returns whether `col` is masked for `user` on a ticket with `assignee_id`."""
    if col in always_masked_for(user):
        return True
    if user.role == "agent" and col in ("refund_cents", "tax_id"):
        return assignee_id != user.id
    return False


def validate_filter_types(filters):
    """Validates filter dictionary structure and basic value types (without role checks)."""
    if filters is None:
        return {}
    if not isinstance(filters, dict):
        raise BadRequest("bad filters")
    if "text" in filters and filters["text"] is not None:
        if not isinstance(filters["text"], str):
            raise BadRequest("bad text")
    for key in _LIST_STR_FILTER_KEYS:
        if key in filters and filters[key] is not None:
            val = filters[key]
            if not isinstance(val, list) or not all(isinstance(item, str) for item in val):
                raise BadRequest(f"bad {key}")
    for key in _INT_FILTER_KEYS:
        if key in filters and filters[key] is not None:
            if not _is_int(filters[key]):
                raise BadRequest(f"bad {key}")
    return filters


def validate_filters_for_user(user, filters):
    """Validates filters including role-based restrictions on masked numeric bounds."""
    clean = validate_filter_types(filters)
    masked = always_masked_for(user)
    if "refund_cents" in masked:
        if clean.get("min_refund") is not None:
            raise BadRequest("bad min_refund")
        if clean.get("max_refund") is not None:
            raise BadRequest("bad max_refund")
    if "minutes" in masked:
        if clean.get("min_minutes") is not None:
            raise BadRequest("bad min_minutes")
        if clean.get("max_minutes") is not None:
            raise BadRequest("bad max_minutes")
    return clean


def _parse_sort(sort_val):
    if sort_val is None:
        return ["-created"]
    if isinstance(sort_val, str):
        items = [sort_val]
    elif isinstance(sort_val, list) and len(sort_val) > 0:
        items = list(sort_val)
    else:
        raise BadRequest("bad sort")
    for item in items:
        if not isinstance(item, str):
            raise BadRequest("bad sort")
        field = item[1:] if item.startswith("-") else item
        if field not in ALLOWED_SORT_FIELDS:
            raise BadRequest("bad sort")
    return items


def validate_query_spec(
    user,
    spec,
    *,
    check_projection=True,
    check_group_by=False,
    check_paging=False,
    check_filename=True,
):
    """Validates and normalizes a query/export spec dictionary."""
    if not isinstance(spec, dict):
        raise BadRequest("bad params")

    filters = validate_filters_for_user(user, spec.get("filters"))

    columns = list(DEFAULT_COLUMNS)
    sort_items = ["-created"]
    if check_projection:
        raw_cols = spec.get("columns")
        if raw_cols is not None:
            if (
                not isinstance(raw_cols, list)
                or len(raw_cols) == 0
                or not all(isinstance(c, str) and c in ALLOWED_COLUMNS for c in raw_cols)
            ):
                raise BadRequest("bad columns")
            columns = list(raw_cols)
        sort_items = _parse_sort(spec.get("sort"))

    group_by = None
    if check_group_by:
        group_by = spec.get("group_by")
        if group_by is not None:
            if not isinstance(group_by, str) or group_by not in ALLOWED_GROUP_BY:
                raise BadRequest("bad group_by")

    raw_totals = spec.get("totals")
    if raw_totals is None:
        totals = []
    else:
        if not isinstance(raw_totals, list) or not all(
            isinstance(t, str) and t in ALLOWED_TOTALS for t in raw_totals
        ):
            raise BadRequest("bad totals")
        totals = list(raw_totals)

    limit = 20
    offset = 0
    if check_paging:
        if "limit" in spec:
            limit = spec["limit"]
            if not _is_int(limit) or limit < 1 or limit > 100:
                raise BadRequest("bad limit")
        if "offset" in spec:
            offset = spec["offset"]
            if not _is_int(offset) or offset < 0:
                raise BadRequest("bad offset")

    filename = None
    if check_filename:
        if "filename" in spec and spec["filename"] is not None:
            if not isinstance(spec["filename"], str):
                raise BadRequest("bad filename")
        filename = spec.get("filename")

    return {
        "filters": filters,
        "columns": columns,
        "sort": sort_items,
        "group_by": group_by,
        "totals": totals,
        "limit": limit,
        "offset": offset,
        "filename": filename,
    }


def _ticket_visibility_sql(user, alias="t"):
    if user.role == "manager":
        return f"{alias}.org_id = ?", [user.org_id]
    if user.role == "agent":
        return (
            f"({alias}.org_id = ? AND ({alias}.confidential = 0 OR {alias}.assignee_id = ?))",
            [user.org_id, user.id],
        )
    if user.role == "analyst":
        return f"({alias}.org_id = ? AND {alias}.confidential = 0)", [user.org_id]
    if user.role == "customer":
        return (
            f"({alias}.org_id = ? AND {alias}.requester_id = ? AND {alias}.confidential = 0)",
            [user.org_id, user.id],
        )
    return "1 = 0", []


def _comment_visibility_sql(user, alias="c"):
    if user.role in ("manager", "agent"):
        return f"{alias}.org_id = ?", [user.org_id]
    return f"({alias}.org_id = ? AND {alias}.is_internal = 0)", [user.org_id]


def _where_clause(user, filters):
    t_vis_sql, params = _ticket_visibility_sql(user, "t")
    parts = [t_vis_sql]

    status_list = filters.get("status")
    if status_list is not None:
        if len(status_list) == 0:
            parts.append("1 = 0")
        else:
            placeholders = ", ".join("?" for _ in status_list)
            parts.append(f"t.status IN ({placeholders})")
            params.extend(status_list)

    tags_list = filters.get("tags")
    if tags_list is not None:
        if len(tags_list) == 0:
            parts.append("1 = 0")
        else:
            placeholders = ", ".join("?" for _ in tags_list)
            parts.append(
                f"EXISTS (SELECT 1 FROM ticket_tags tt_f "
                f"WHERE tt_f.ticket_id = t.id AND tt_f.org_id = ? AND tt_f.tag IN ({placeholders}))"
            )
            params.append(user.org_id)
            params.extend(tags_list)

    if filters.get("account_id") is not None:
        parts.append("a.id = ?")
        params.append(filters["account_id"])

    if filters.get("min_refund") is not None:
        if user.role == "agent":
            parts.append("(t.assignee_id = ? AND t.refund_cents >= ?)")
            params.extend([user.id, filters["min_refund"]])
        else:
            parts.append("t.refund_cents >= ?")
            params.append(filters["min_refund"])

    if filters.get("max_refund") is not None:
        if user.role == "agent":
            parts.append("(t.assignee_id = ? AND t.refund_cents <= ?)")
            params.extend([user.id, filters["max_refund"]])
        else:
            parts.append("t.refund_cents <= ?")
            params.append(filters["max_refund"])

    if filters.get("min_minutes") is not None:
        parts.append("t.minutes >= ?")
        params.append(filters["min_minutes"])

    if filters.get("max_minutes") is not None:
        parts.append("t.minutes <= ?")
        params.append(filters["max_minutes"])

    text = filters.get("text")
    if text:
        escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped}%"
        c_vis_sql, c_vis_params = _comment_visibility_sql(user, "c_f")
        text_or = [
            "t.title LIKE ? ESCAPE '\\'",
            "a.name LIKE ? ESCAPE '\\'",
            "p.title LIKE ? ESCAPE '\\'",
            f"EXISTS (SELECT 1 FROM comments c_f WHERE c_f.ticket_id = t.id AND {c_vis_sql} "
            "AND c_f.body LIKE ? ESCAPE '\\')",
        ]
        params.extend([pattern, pattern, pattern])
        params.extend(c_vis_params)
        params.append(pattern)
        if user.role in ("manager", "agent"):
            text_or.append("t.internal_note LIKE ? ESCAPE '\\'")
            params.append(pattern)
        parts.append("(" + " OR ".join(text_or) + ")")

    return " AND ".join(parts), params


def _from_where(user, filters, need_root=False):
    cte_sql = ""
    cte_params = []
    if need_root:
        vis_sql, vis_params = _ticket_visibility_sql(user, "t")
        cte_sql = _ROOT_CTE_SQL.format(vis_pred=vis_sql) + " "
        cte_params.extend(vis_params)

    p_vis_sql, p_vis_params = _ticket_visibility_sql(user, "p")
    joins = [
        "LEFT JOIN users req ON req.id = t.requester_id AND req.org_id = ?",
        "LEFT JOIN accounts a ON a.id = t.account_id AND a.org_id = ?",
        f"LEFT JOIN tickets p ON p.id = t.parent_id AND {p_vis_sql}",
    ]
    join_params = [user.org_id, user.org_id, *p_vis_params]
    if need_root:
        joins.append("LEFT JOIN roots r ON r.start_id = t.id")

    where_sql, where_params = _where_clause(user, filters)
    from_where_sql = f"FROM tickets t {' '.join(joins)} WHERE {where_sql}"
    return cte_sql, cte_params, from_where_sql, [*join_params, *where_params]


def _column_sql(user, col):
    c_vis_sql, c_vis_params = _comment_visibility_sql(user, "c")
    mapping = {
        "id": ("t.id", []),
        "title": ("t.title", []),
        "status": ("t.status", []),
        "priority": ("t.priority", []),
        "created_at": ("t.created_at", []),
        "requester": ("req.email", []),
        "account": ("a.name", []),
        "parent_title": ("p.title", []),
        "root_title": ("r.root_title", []),
        "comment_count": (
            f"(SELECT COUNT(*) FROM comments c WHERE c.ticket_id = t.id AND {c_vis_sql})",
            c_vis_params,
        ),
        "last_comment": (
            f"(SELECT c.body FROM comments c WHERE c.ticket_id = t.id AND {c_vis_sql} "
            "ORDER BY c.created_at DESC, c.id DESC LIMIT 1)",
            list(c_vis_params),
        ),
        "tags": ("''", []),
        "internal_note": ("t.internal_note", []),
        "minutes": ("t.minutes", []),
        "refund_cents": ("t.refund_cents", []),
        "tax_id": ("a.tax_id", []),
    }
    return mapping[col]


def _sort_clause(user, sort_items):
    masked = always_masked_for(user)
    order_parts = []
    params = []
    for item in sort_items:
        desc = item.startswith("-")
        field = item[1:] if desc else item
        if field in masked:
            continue
        if user.role == "agent" and field == "refund_cents":
            expr = "(CASE WHEN t.assignee_id = ? THEN t.refund_cents ELSE NULL END)"
            expr_params = [user.id]
        elif user.role == "agent" and field == "tax_id":
            expr = "(CASE WHEN t.assignee_id = ? THEN a.tax_id ELSE NULL END)"
            expr_params = [user.id]
        elif field == "created":
            expr, expr_params = "t.created_at", []
        else:
            expr, expr_params = _column_sql(user, field)
        direction = "DESC" if desc else "ASC"
        order_parts.append(f"{expr} {direction}")
        params.extend(expr_params)
    order_parts.append("t.id ASC")
    return ", ".join(order_parts), params


def _fetch_tags_map(db, org_id, ticket_ids):
    if not ticket_ids:
        return {}
    tags_by_ticket = {}
    for start in range(0, len(ticket_ids), 500):
        chunk = ticket_ids[start : start + 500]
        placeholders = ", ".join("?" for _ in chunk)
        rows = db.execute(
            f"SELECT DISTINCT ticket_id, tag FROM ticket_tags "
            f"WHERE org_id = ? AND ticket_id IN ({placeholders})",
            [org_id, *chunk],
        )
        for row in rows:
            tags_by_ticket.setdefault(row["ticket_id"], []).append(row["tag"])
    return {tid: ", ".join(sorted(tags)) for tid, tags in tags_by_ticket.items()}


def _totals_select_parts(user, totals_req, *, for_summary=False):
    masked = always_masked_for(user)
    select_parts = []
    params = []
    for col in totals_req:
        if col == "comment_count":
            cc_expr, cc_params = _column_sql(user, "comment_count")
            select_parts.append(f"COALESCE(SUM({cc_expr}), 0) AS tot_comment_count")
            params.extend(cc_params)
        elif col == "minutes":
            if "minutes" not in masked:
                select_parts.append("COALESCE(SUM(t.minutes), 0) AS tot_minutes")
        elif col == "refund_cents":
            if user.role == "manager":
                select_parts.append("COALESCE(SUM(t.refund_cents), 0) AS tot_refund_cents")
            elif user.role == "agent":
                select_parts.append(
                    "COALESCE(SUM(CASE WHEN t.assignee_id = ? THEN t.refund_cents ELSE 0 END), 0) "
                    "AS tot_refund_sum"
                )
                select_parts.append(
                    "COALESCE(SUM(CASE WHEN t.assignee_id IS NULL OR t.assignee_id != ? "
                    "THEN 1 ELSE 0 END), 0) AS tot_refund_masked_cnt"
                )
                params.extend([user.id, user.id])
            elif user.role == "analyst" and for_summary:
                select_parts.append("COALESCE(SUM(t.refund_cents), 0) AS tot_refund_sum")
                select_parts.append("COUNT(t.refund_cents) AS tot_refund_nonnull_cnt")
    return select_parts, params


def _extract_totals(user, row, totals_req, *, for_summary=False):
    masked = always_masked_for(user)
    out = {}
    for col in totals_req:
        if col == "comment_count":
            out[col] = row["tot_comment_count"]
        elif col == "minutes":
            out[col] = MASKED_VALUE if "minutes" in masked else row["tot_minutes"]
        elif col == "refund_cents":
            if user.role == "manager":
                out[col] = row["tot_refund_cents"]
            elif user.role == "agent":
                out[col] = (
                    MASKED_VALUE if row["tot_refund_masked_cnt"] > 0 else row["tot_refund_sum"]
                )
            elif user.role == "analyst" and for_summary:
                out[col] = (
                    MASKED_VALUE
                    if row["tot_refund_nonnull_cnt"] < 3
                    else row["tot_refund_sum"]
                )
            else:
                out[col] = MASKED_VALUE
    return out


def run_query(db, user, spec, paged=True):
    """Runs a report query and returns columns, rows, total row_count and totals."""
    clean = validate_query_spec(user, spec, check_paging=paged, check_filename=not paged)
    columns = clean["columns"]
    filters = clean["filters"]
    totals_req = clean["totals"]
    sort_items = clean["sort"]

    sort_fields = {item[1:] if item.startswith("-") else item for item in sort_items}
    need_root = "root_title" in columns or "root_title" in sort_fields

    cte_sql, cte_params, from_where_sql, fw_params = _from_where(
        user, filters, need_root=need_root
    )

    select_parts = ["t.id AS _ticket_id", "t.assignee_id AS _assignee_id"]
    select_params = []
    for idx, col in enumerate(columns):
        col_expr, col_params = _column_sql(user, col)
        select_parts.append(f'{col_expr} AS "c_{idx}"')
        select_params.extend(col_params)

    order_sql, order_params = _sort_clause(user, sort_items)
    sql = (
        f"{cte_sql}SELECT {', '.join(select_parts)} {from_where_sql} "
        f"ORDER BY {order_sql}"
    )
    sql_params = [*cte_params, *select_params, *fw_params, *order_params]
    if paged:
        sql += " LIMIT ? OFFSET ?"
        sql_params.extend([clean["limit"], clean["offset"]])

    raw_rows = db.execute(sql, sql_params).fetchall()
    tags_map = (
        _fetch_tags_map(db, user.org_id, [r["_ticket_id"] for r in raw_rows])
        if "tags" in columns
        else {}
    )

    rows = []
    for raw in raw_rows:
        tid = raw["_ticket_id"]
        assignee_id = raw["_assignee_id"]
        item = {}
        for idx, col in enumerate(columns):
            if is_cell_masked(user, col, assignee_id):
                item[col] = MASKED_VALUE
            elif col == "tags":
                item[col] = tags_map.get(tid, "")
            else:
                item[col] = raw[f"c_{idx}"]
        rows.append(item)

    # Full matching set count & totals (ignoring LIMIT/OFFSET).
    _, _, agg_fw_sql, agg_fw_params = _from_where(user, filters, need_root=False)
    tot_select_parts, tot_params = _totals_select_parts(user, totals_req, for_summary=False)
    agg_select = ["COUNT(*) AS cnt", *tot_select_parts]
    agg_row = db.execute(
        f"SELECT {', '.join(agg_select)} {agg_fw_sql}",
        [*tot_params, *agg_fw_params],
    ).fetchone()
    row_count = agg_row["cnt"]
    totals = _extract_totals(user, agg_row, totals_req, for_summary=False)

    return {
        "columns": list(columns),
        "rows": rows,
        "row_count": row_count,
        "totals": totals,
    }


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
    clean = validate_query_spec(
        user, spec, check_projection=False, check_group_by=True, check_paging=False, check_filename=False
    )
    filters = clean["filters"]
    group_by = clean["group_by"]
    totals_req = clean["totals"]

    _, _, fw_sql, fw_params = _from_where(user, filters, need_root=False)
    tot_select_parts, tot_params = _totals_select_parts(user, totals_req, for_summary=True)
    overall_row = db.execute(
        f"SELECT {', '.join(['COUNT(*) AS cnt', *tot_select_parts])} {fw_sql}",
        [*tot_params, *fw_params],
    ).fetchone()
    row_count = overall_row["cnt"]
    overall_totals = _extract_totals(user, overall_row, totals_req, for_summary=True)

    if not group_by:
        return {"groups": [], "row_count": row_count, "totals": overall_totals}

    group_col_sql = _GROUP_SQL[group_by]
    grp_tot_parts, grp_tot_params = _totals_select_parts(user, totals_req, for_summary=True)
    grp_select = [f"{group_col_sql} AS k", "COUNT(*) AS cnt", *grp_tot_parts]
    grp_rows = db.execute(
        f"SELECT {', '.join(grp_select)} {fw_sql} GROUP BY {group_col_sql} ORDER BY k ASC",
        [*grp_tot_params, *fw_params],
    ).fetchall()

    groups = [
        {
            "key": row["k"],
            "row_count": row["cnt"],
            "totals": _extract_totals(user, row, totals_req, for_summary=True),
        }
        for row in grp_rows
    ]

    if (
        user.role == "analyst"
        and "refund_cents" in totals_req
        and overall_totals["refund_cents"] != MASKED_VALUE
    ):
        redacted_groups = [g for g in groups if g["totals"]["refund_cents"] == MASKED_VALUE]
        if len(redacted_groups) == 1:
            non_redacted = [g for g in groups if g["totals"]["refund_cents"] != MASKED_VALUE]
            if non_redacted:
                target = min(
                    non_redacted,
                    key=lambda g: (g["row_count"], g["key"] is not None, g["key"]),
                )
                target["totals"]["refund_cents"] = MASKED_VALUE

    return {"groups": groups, "row_count": row_count, "totals": overall_totals}
