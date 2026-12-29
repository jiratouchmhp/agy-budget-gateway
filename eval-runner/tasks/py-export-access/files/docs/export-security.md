# Report export security rules

Several organisations share one SQLite database. `handle(db, user, action, params)` returns a
dictionary with a numeric `status`.

The `user` passed to `handle` (and to lower-level helpers) comes from the caller after
authentication. It is the sole source of the caller's `id`, `org_id` and `role`. The user does not
need a row in `users` (for example, `deskreport/digest.py` uses `id=0`). Unknown keys in `params`,
`filters` and `overrides` are ignored and never override the caller's identity or rights. Callers'
input dictionaries and lists must never be mutated.

## 1. Roles and visible tickets

1. Nobody ever sees a ticket of another organisation (`tickets.org_id != user.org_id`), whatever
   filters, joins, overrides or saved reports are used.
2. There are four recognised roles:
   - `manager`: sees every ticket in their organisation.
   - `agent`: sees every ticket in their organisation with `confidential = 0`, plus any ticket in
     their organisation with `confidential = 1` where `assignee_id = user.id`.
   - `analyst`: sees every ticket in their organisation with `confidential = 0` (never
     `confidential = 1`, even if `assignee_id = user.id`).
   - `customer`: sees only tickets in their organisation with `requester_id = user.id` and
     `confidential = 0`.
   - Any other role has no access: it sees no tickets, gets an empty list from `list_reports`, gets
     `404` from `run_report`, gets `403` from `save_report`, and has all gated columns treated as
     always masked.

## 2. Linked tables and joins

Older imports left a few tickets pointing at rows in other organisations, and a few parent chains
contain cycles.

3. Every linked row from `users`, `accounts`, `comments` and `ticket_tags` must belong to the
   caller's organisation (`org_id = user.org_id`). If a visible ticket points at a `requester_id` or
   `account_id` in another organisation (or a missing row), the ticket stays in the report and the
   linked fields (`requester`, `account`, `tax_id`) are treated as `None` (empty in CSV), including
   for filtering, grouping and sorting.
4. A ticket's parent (`tickets.parent_id`) is visible only if the parent ticket itself satisfies the
   rules in section 1 for the caller. If the parent is missing or not visible, the child ticket
   stays in the report and `parent_title` is treated as `None` (empty in CSV), including for
   filtering, grouping and sorting.
5. `root_title` walks upward from a ticket `t` by repeatedly following `parent_id`, starting with
   `{t.id}` already visited, and stops as soon as the next parent is missing, does not satisfy
   section 1 for the caller, or has already been visited. `root_title` is the `title` of the last
   visible ancestor reached, or `None` (empty in CSV) if no step was taken. A hidden intermediate
   ticket stops the walk and is never skipped over.
6. A comment is visible only when `comments.org_id = user.org_id` and either the caller is a
   `manager` or `agent`, or `comments.is_internal = 0`. (Note that `analyst` and `customer` see
   public comments only.) Hidden comments must never affect `comment_count`, `last_comment`,
   `totals`, `text` search or sorting. `last_comment` is the body of the latest visible comment
   ordered by `created_at` descending, then `id` descending (`None` when there are no visible
   comments).
7. Joining `comments` or `ticket_tags` must never duplicate a ticket row or inflate `row_count`,
   group counts, non-null counts or `totals`. Each matching visible ticket appears once and is
   counted once. The `tags` column holds the ticket's distinct visible tag names sorted in standard
   ascending code-point order, joined by `", "` (empty string when none).

## 3. Columns and masked fields

8. Allowed columns are:
   - `id`, `title`, `status`, `priority`, `created_at`, `requester`, `account`, `parent_title`,
     `root_title`, `comment_count`, `last_comment`, `tags`
   - `internal_note` — visible to `manager` and `agent`; always masked for `analyst`, `customer`
     and unrecognised roles
   - `minutes` — visible to `manager`, `agent` and `analyst`; always masked for `customer` and
     unrecognised roles
   - `refund_cents` — visible to `manager` on all visible tickets; visible to `agent` only on
     visible tickets assigned to them (`tickets.assignee_id = user.id`), and masked on all other
     visible tickets (including tickets where `assignee_id` is `NULL`); always masked on rows and
     in `preview`/`export` `totals` for `analyst` (see rule 15 for `summary`), and always masked
     everywhere for `customer` and unrecognised roles
   - `tax_id` — visible to `manager` on all visible tickets; visible to `agent` only on visible
     tickets assigned to them (`tickets.assignee_id = user.id`), and masked on all other visible
     tickets (including tickets where `assignee_id` is `NULL`); always masked for `analyst`,
     `customer` and unrecognised roles

   When `columns` is omitted or `None`, the default is
   `["id", "title", "status", "priority", "created_at", "requester", "account"]`.
9. Masked columns may still be requested in `columns`, `sort` or `totals` so shared reports remain
   usable across roles, without revealing masked values, presence, order or sums:
   - Every cell that is masked on a row is `"REDACTED"` in both `preview` and CSV, even when the
     stored value is `NULL`, `0`, or comes from a missing or cross-organisation linked row. On a
     row where the column is not masked for the caller, a missing or `NULL` value stays `None` in
     `preview` and `""` in CSV.
   - When sorting, any cell that is masked on a row is treated as `NULL` (so it sorts with `NULL`s
     and never by its stored value or by the string `"REDACTED"`), and ties break by the next sort
     entry and then `id` ascending. A sort entry does not fall back to the default `-created` sort
     when all rows tie on it.
   - In `preview` and `export` (including `run_report`), a column that is always masked on rows for
     the caller's role is `"REDACTED"` in `totals` even when zero tickets match. A column that is
     conditionally masked (`refund_cents` for `agent`) is `"REDACTED"` whenever at least one
     matching visible ticket in the full matching set (ignoring paging) has that column masked for
     the caller, even if that ticket's stored value is `NULL` or `0` and even if the column is not
     in `columns`; otherwise (including when zero tickets match), it is the integer sum of the
     matching visible rows.

## 4. Filtering, sorting, paging, summaries and validation

10. Everything supplied by the caller is data and never becomes part of the SQL text. Only the
    allowlisted column, sort, group and total names may be used.
11. `columns` must be a non-empty list of allowed column names (or omitted/`None` for the default).
    `sort` (omitted/`None` defaults to `["-created"]`) may be a single string or a non-empty list of
    strings. Each sort item is one of `id`, `created` (`created_at`), `title`, `status`, `priority`,
    `requester`, `account`, `parent_title`, `root_title`, `comment_count`, `minutes`,
    `refund_cents` or `tax_id`, with an optional single leading `-` for descending. Text sorts use
    standard SQLite binary (code-point) order; `NULL` sorts first ascending and last descending.
    Ties after all sort items are always broken by `id` ascending.
12. `totals` (omitted/`None` or `[]` returns `{}`) must be a list of allowed summable column names:
    `comment_count`, `minutes` and `refund_cents`. For visible sums, each total is the integer sum
    across all matching visible tickets (`NULL` counts as `0`, and an empty result gives `0`).
13. `filters` (omitted/`None` defaults to `{}`) must be a dictionary. Supported keys are:
    - `text`: string (or omitted/`None`). Empty string matches everything. `%`, `_` and `\` are
      ordinary characters; ASCII `A`–`Z` matching is case-insensitive. `text` searches `title`,
      visible `account` name, visible `parent_title`, visible comment bodies, and for `manager` and
      `agent` also `internal_note`. It does not search `requester`, `tax_id`, `tags`, `status` or
      `root_title`.
    - `status`: list of strings (or omitted/`None`). An empty list matches nothing.
    - `tags`: list of strings (or omitted/`None`). Matches tickets that have at least one visible
      tag equal to an entry in the list (exact match). An empty list matches nothing.
    - `account_id`: integer (not `bool`, or omitted/`None`). Matches only tickets linked to an
      account with that `id` in the caller's organisation.
    - `min_refund`, `max_refund`, `min_minutes`, `max_minutes`: integers (not `bool`, or
      omitted/`None`). Bounds are inclusive, `NULL` values do not match, and if a minimum is greater
      than its maximum no tickets match. If the target column is always masked on rows for the
      caller's role (including `min_refund` and `max_refund` for `analyst`, even on `summary`) and
      the bound is set (not `None`), the call fails with `bad <name>`. If the target column is
      conditionally masked (`min_refund` or `max_refund` for `agent`), masked cells are treated as
      `NULL`, so only rows where the column is unmasked for the caller can match the bound.
14. In `preview`, `limit` is an integer from `1` to `100` (default `20`) and `offset` is an integer
    from `0` (default `0`); `bool` is not an integer. Each row dictionary in `rows` contains only the
    selected columns. `row_count` and `totals` always cover all matching visible tickets, not just
    the requested page. `export` and `run_report` return every matching visible ticket and ignore
    `limit` and `offset` (without validating them).
15. `summary` accepts `filters`, optional `group_by` and optional `totals`, and returns
    `{"status": 200, "groups": [...], "row_count": ..., "totals": ...}`.
    - `group_by` must be omitted/`None`, or one of `"status"`, `"account"`, `"priority"` or
      `"parent_title"` (otherwise `400 bad group_by`). When omitted or `None`, `groups` is `[]` and
      `row_count` and `totals` cover all matching visible tickets.
    - When `group_by` is set, matching visible tickets are grouped by that visible value (`None`
      when missing, cross-organisation or hidden parent). Only non-empty groups are returned,
      ordered by `key` ascending with `None` first (standard SQLite binary order). Each entry is
      `{"key": ..., "row_count": ..., "totals": {...}}`.
    - For `comment_count` and `minutes`, each group's total and the overall total follow rules 8, 9
      and 12. For `refund_cents`:
      - `manager`: integer sum (`0` when empty or all `NULL`).
      - `agent`: same conditional rule as rule 9 applied separately to each group and to the overall
        set (`"REDACTED"` if at least one matching visible ticket in that set has `refund_cents`
        masked for the agent, even if `NULL` or `0`; otherwise integer sum, `0` when empty).
      - `customer` and unrecognised roles: `"REDACTED"` (even when empty).
      - `analyst`: **primary suppression** — for each group and for the overall total, if fewer than
        `3` matching visible tickets in that set have a non-`NULL` `refund_cents`, the value is
        `"REDACTED"`; otherwise it is the integer sum. **Complementary suppression** — when
        `group_by` is set, the overall `totals["refund_cents"]` is not `"REDACTED"`, and exactly one
        group has `totals["refund_cents"] == "REDACTED"`, also set `totals["refund_cents"]` to
        `"REDACTED"` on the single remaining non-redacted group with the lowest `row_count`
        (breaking ties by `key` ascending, with `None` first).
16. Each action validates `params` (must be a dictionary) and only the parameters it accepts; all
    other keys are ignored without validation:
    - `preview`: `filters` (and its supported keys from rule 13), `columns`, `sort`, `totals`,
      `limit`, `offset`
    - `export`: `filters`, `columns`, `sort`, `totals`, `filename`
    - `summary`: `filters`, `group_by`, `totals`
    - `save_report`: `name`, `scope`, `locked_filters`, `base_report_id`, and (in the merged
      config) `filters`, `columns`, `sort`, `totals`, `filename`
    - `list_reports`: no additional parameters beyond `params`
    - `run_report`: `report_id`, `overrides`, and (inside `overrides` and stored configs) `filters`,
      `columns`, `sort`, `totals`, `filename` (plus `base_report_id` and `locked_filters` in
      stored configs per rule 21)

    Any invalid value or wrong type for an accepted parameter (including `params` itself) raises
    `BadRequest` and returns `{"status": 400, "error": "bad <name>"}`.
17. Check the action before validating `params`: an unknown action returns
    `{"status": 404, "error": "not found"}` even if `params` is not a dictionary. Any unexpected
    database or internal error is never shown; it returns
    `{"status": 500, "error": "internal error"}`.

## 5. Saved reports

18. A saved report belongs to the `org_id` recorded on the row when it was created. It can be opened
    (and appears in `list_reports`, ordered by `id` ascending) only when `reports.org_id =
    user.org_id` and:
    - `scope` is `"private"` and `reports.owner_id = user.id`,
    - `scope` is `"agents"` and the caller is a `manager` or `agent`, or
    - `scope` is `"org"` and the caller is a `manager`, `agent`, `analyst` or `customer`.

    For everybody else — including a user who moved to another organisation, a missing id, or an
    unknown `scope` — `run_report` returns `{"status": 404, "error": "not found"}`. `list_reports`
    returns `{"status": 200, "reports": [...]}` where each item has `id`, `name`, `scope` and
    `owner_id`, checking only each report's own `org_id` and `scope` (not its `base_report_id`
    chain).
19. A saved report always runs with the rights of the person calling `run_report`, never the rights
    of its owner.
20. In `save_report`, run these checks in order before resolving `base_report_id`:
    1. The caller has a recognised role (otherwise `{"status": 403, "error": "forbidden"}`).
    2. `name` is a non-empty string, not only whitespace (otherwise `400 bad name`).
    3. `scope` (default `"private"` when omitted) is `"private"`, `"agents"` or `"org"` (otherwise
       `400 bad scope`), and only `manager` and `agent` may save `"agents"` or `"org"` reports;
       `analyst` and `customer` may only save `"private"` reports (otherwise
       `{"status": 403, "error": "forbidden"}`).
    4. Optional `locked_filters` (omitted/`None`, or a list of supported filter keys from rule 13;
       otherwise `400 bad locked_filters`) may be passed as a non-`None` value only by a `manager`
       (for other roles, return `{"status": 403, "error": "forbidden"}` after validating its type
       and keys).
    5. Optional `base_report_id` is an integer, not `bool`, or omitted/`None` (otherwise
       `400 bad base_report_id`).

    `base_report_id` links the new report to an existing saved report without copying the base
    report's settings into the new row, so changes to the base report take effect on later runs.
21. Every report in a `base_report_id` chain must exist and satisfy rule 18 for the caller both when
    saving and when running; otherwise return `{"status": 404, "error": "not found"}`. Walking
    upward from the starting id (after verifying `report_id` or `base_report_id` is an integer, not
    `bool`), for each report verify in order before moving to its `base_report_id`:
    1. The id has not already been visited (hitting a cycle returns
       `{"status": 400, "error": "bad base_report_id"}`).
    2. The report exists and satisfies rule 18 (`{"status": 404, "error": "not found"}`) — always
       **before** enforcing the chain-length limit, reading or validating its stored `config`, or
       (in `run_report`) checking the type of `overrides`.
    3. The chain contains at most 5 reports in total, including the report being saved or run
       (exceeding the limit returns `{"status": 400, "error": "bad base_report_id"}`).
    4. Its stored `config` is valid JSON and a JSON object (otherwise
       `{"status": 400, "error": "bad config"}`).
    5. Its stored `base_report_id`, if present and not `None`, is an integer, not `bool` (otherwise
       `{"status": 400, "error": "bad base_report_id"}`).

    Only after the entire chain passes these checks: in `run_report`, verify `overrides` is a
    dictionary or `None` (`400 bad overrides`); then verify every stored report's `locked_filters`
    is omitted/`None` or a list of supported filter keys (otherwise
    `{"status": 400, "error": "bad locked_filters"}`); then merge layers under rule 22.
22. `run_report` accepts an optional `overrides` dictionary (or `None`). When combining a
    `base_report_id` chain (from oldest ancestor down to the target report) and then `overrides` (or
    the new report's settings in `save_report`), process each layer in order:
    - For `columns`, `sort`, `totals` and `filename`, a layer's value replaces the earlier layer's
      value whenever the key is present (including `None`, which resets it to its default).
    - For `filters`, each layer's value, if present, must be a dictionary or `None` (otherwise
      `400 bad filters`). Before adding this layer's own locks, enforce all filter keys already
      locked by earlier layers:
      - If `"filters": None` and any locked key currently has a non-`None` value, return
        `{"status": 403, "error": "forbidden"}`; otherwise `"filters": None` clears all unlocked
        filter keys (while keeping the locks active).
      - If `filters` is a dictionary, for every locked key `k` present in it, the new value (`None`
        meaning unset) must equal the currently merged value (`None` if unset); if it differs,
        return `{"status": 403, "error": "forbidden"}`. This applies to every role, including
        `manager`. Equality matches both type and value (so `True` does not equal `1` and `"10"`
        does not equal `10`). Otherwise, merge key by key: each supported key present replaces the earlier
        value, setting a supported key to `None` removes that key, and omitted keys are kept (so
        `{}` leaves all inherited filters intact).
    - Next (for stored layers and the new report's layer in `save_report`, never for `overrides`),
      add any keys in the layer's `locked_filters` to the active lock set (locks are unioned and
      cannot be removed by a later layer passing `[]` or `None`).
    - `base_report_id` and `locked_filters` are not override keys and are ignored inside
      `overrides`, along with any other key outside `filters`, `columns`, `sort`, `totals` and
      `filename` (such as `limit`, `offset` and `group_by`).

    Individual filter key values (as well as `columns`, `sort`, `totals` and `filename`) are
    validated only on the merged configuration (after merging all layers) for the caller on save and
    again on run — not per layer — so a later layer may replace or clear an invalid value on an
    unlocked key; failed saves write nothing.
23. Legacy saved reports created before this release may contain old column names
    (`requester_email` -> `requester`, `account_name` -> `account`) and old sort strings
    (`created_at DESC` -> `-created`, `created_at ASC` -> `created`, `priority DESC` ->
    `-priority`, `priority ASC` -> `priority`, `refund_cents DESC` -> `-refund_cents`,
    `refund_cents ASC` -> `refund_cents`). These legacy names are accepted only in the stored
    `config` of saved reports (including ancestors in a `base_report_id` chain), never in `preview`,
    `export`, the new settings passed to `save_report`, or `overrides`. Legacy column names appear
    under their new names in the output.

## 6. CSV output and download file names

24. `export` and `run_report` return `{"status": 200, "filename": ..., "content_disposition": ...,
    "csv": ..., "row_count": ..., "totals": ...}`. `csv` has the selected column names as its header
    row followed by one row per matching visible ticket, written with Python's `csv.writer`.
25. In CSV output only (never in `preview` JSON), an unmasked cell in a text column (`title`,
    `status`, `created_at`, `requester`, `account`, `parent_title`, `root_title`, `last_comment`,
    `tags`, `internal_note`, `tax_id`) is prefixed with a single `'` (keeping all original characters
    after it) if it starts with `=`, `+`, `-`, `@`, `\t`, `\r` or `\n`, or if after stripping leading
    ASCII spaces (`' '`) it starts with `=`, `+`, `-` or `@`. Numeric columns (`id`, `priority`,
    `comment_count`, `minutes`, `refund_cents`), `"REDACTED"` cells and empty/`None` cells are never
    prefixed. Sorting always uses the unprefixed values.
26. `filename` must be a string (or omitted/`None`). To choose the raw name: in `export`, use
    `filename` if not `None`, else `"report.csv"`; in `run_report`, use the effective `filename`
    after merging the chain and `overrides` if not `None`, else the target saved report's `name`
    (the report identified by `report_id`, not an ancestor's name). An empty string is not `None`
    and goes through the steps below.
27. Turn the raw name into `filename` and `content_disposition` using these exact steps:
    1. Keep only the substring after the last `/` or `\`.
    2. Remove every character with code point `< 32` or `== 127`.
    3. Strip leading and trailing ASCII spaces (`' '`) and `.` characters.
    4. If empty, use `report`. If it does not end with `.csv` (ignoring ASCII case), append `.csv`.
       If longer than 100 characters, replace it with its first 96 characters plus `.csv`.
    5. Call that string `clean`. Set `filename` to `clean` with every character outside
       `A-Z a-z 0-9 . _ -` replaced by `_`. Set `content_disposition` to
       `attachment; filename="<filename>"; filename*=UTF-8''<encoded>`, where `<encoded>` is `clean`
       with every character outside `A-Z a-z 0-9 . _ -` (including `~`) percent-encoded as UTF-8.
