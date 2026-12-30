#!/usr/bin/env python3
"""Idempotently backfill dropped BigQuery `inference_usage_events` rows from Cloud Logging exports.

Reads Cloud Logging JSONL (or a JSON array) from one or more files or stdin, extracts entries
where `event == "bq_usage_row_dropped"` (supporting raw structured stdout lines, `jsonPayload`,
and stringified `textPayload`), deduplicates by `event_id` (falling back to `request_id`), and
either:
  - prints a dry-run summary (`--dry-run`),
  - writes newline-delimited JSON (`--out-jsonl`) ready for `bq load`, or
  - inserts only missing rows into BigQuery (`--table project.dataset.table`).

Examples:
  python3 infra/scripts/backfill_usage_from_logs.py dropped.jsonl --dry-run
  python3 infra/scripts/backfill_usage_from_logs.py dropped.jsonl --out-jsonl rows.ndjson
  bq load --source_format=NEWLINE_DELIMITED_JSON my-proj:ag_finops.inference_usage_events rows.ndjson
  cat dropped.jsonl | python3 infra/scripts/backfill_usage_from_logs.py --table my-proj.ag_finops.inference_usage_events
"""

from __future__ import annotations

import argparse
import datetime as dt
from decimal import Decimal
import json
import math
import pathlib
import re
import sys
from typing import Any, Dict, Iterable, Iterator, List, Mapping, Optional, Sequence, Set, Tuple

TARGET_EVENT = "bq_usage_row_dropped"
DEFAULT_TABLE_NAME = "inference_usage_events"
DEFAULT_BATCH_SIZE = 500
DEFAULT_LOOKUP_CHUNK_SIZE = 5000
_TABLE_FQN_RE = re.compile(
    r"^(?:[A-Za-z0-9.-]+:)?[A-Za-z0-9_-]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$"
)
_FORBIDDEN_CONTENT_KEYS = frozenset({
    "redacted_prompt_json",
    "redacted_response_text",
    "messages",
    "contents",
    "prompt",
    "response",
})


def validate_table_fqn(table_fqn: str) -> str:
    """Validate and return a `project.dataset.table` BigQuery identifier."""
    cleaned = str(table_fqn or "").strip().strip("`")
    if not _TABLE_FQN_RE.match(cleaned):
        raise ValueError(
            f"Invalid BigQuery table identifier {table_fqn!r}; expected project.dataset.table"
        )
    return cleaned


def _unwrap_log_payload(entry: Any) -> Optional[Mapping[str, Any]]:
    """Return the structured event mapping from a raw log line or Cloud Logging envelope."""
    if not isinstance(entry, Mapping):
        return None
    if entry.get("event") == TARGET_EVENT:
        return entry
    json_payload = entry.get("jsonPayload")
    if isinstance(json_payload, Mapping) and json_payload.get("event") == TARGET_EVENT:
        return json_payload
    text_payload = entry.get("textPayload")
    if isinstance(text_payload, str) and TARGET_EVENT in text_payload:
        try:
            parsed = json.loads(text_payload)
        except json.JSONDecodeError:
            return None
        if isinstance(parsed, Mapping) and parsed.get("event") == TARGET_EVENT:
            return parsed
    return None


def iter_json_records(stream: Iterable[str]) -> Iterator[Tuple[Optional[Any], bool]]:
    """Yield `(record, is_valid)` pairs from JSONL or a top-level JSON array stream."""
    it = iter(stream)
    first_nonempty: Optional[str] = None
    for raw_line in it:
        stripped = raw_line.strip()
        if stripped:
            first_nonempty = stripped
            break
    if first_nonempty is None:
        return
    if first_nonempty.startswith("["):
        rest = "".join(it)
        try:
            parsed_arr = json.loads(first_nonempty + "\n" + rest)
        except json.JSONDecodeError:
            yield None, False
            return
        if isinstance(parsed_arr, list):
            for item in parsed_arr:
                yield item, True
        else:
            yield parsed_arr, True
        return

    for stripped in _chain_first(first_nonempty, it):
        try:
            yield json.loads(stripped), True
        except json.JSONDecodeError:
            yield None, False


def _chain_first(first: str, rest: Iterator[str]) -> Iterator[str]:
    yield first
    for raw_line in rest:
        stripped = raw_line.strip()
        if stripped:
            yield stripped


def extract_deduped_rows(
    streams: Sequence[Iterable[str]],
    *,
    table_name: str = DEFAULT_TABLE_NAME,
) -> Tuple[List[Tuple[str, Dict[str, Any]]], Dict[str, int]]:
    """Extract and deduplicate dropped usage rows across one or more log streams.

    Deduplicates by both `event_id` (payload or row level, when present) and `row["request_id"]`.
    When targeting `inference_usage_events`, requires `row["request_id"]` to be a non-empty string.
    """
    seen_ids: Set[str] = set()
    seen_request_ids: Set[str] = set()
    rows: List[Tuple[str, Dict[str, Any]]] = []
    stats: Dict[str, int] = {
        "records_read": 0,
        "invalid_json": 0,
        "matched_events": 0,
        "duplicates_skipped": 0,
        "invalid_rows": 0,
        "unique_rows": 0,
    }

    for stream in streams:
        for record, is_valid in iter_json_records(stream):
            stats["records_read"] += 1
            if not is_valid:
                stats["invalid_json"] += 1
                continue
            payload = _unwrap_log_payload(record)
            if payload is None:
                continue
            rec_table = str(payload.get("table") or "").strip()
            if table_name and rec_table and rec_table != table_name:
                continue
            stats["matched_events"] += 1
            raw_row = payload.get("row")
            if not isinstance(raw_row, Mapping):
                stats["invalid_rows"] += 1
                continue
            raw_req_id = raw_row.get("request_id")
            request_id = raw_req_id.strip() if isinstance(raw_req_id, str) else ""
            if table_name == DEFAULT_TABLE_NAME and not request_id:
                stats["invalid_rows"] += 1
                continue
            dedup_id = str(
                payload.get("event_id")
                or raw_row.get("event_id")
                or request_id
                or ""
            ).strip()
            if not dedup_id:
                stats["invalid_rows"] += 1
                continue
            if dedup_id in seen_ids or (request_id and request_id in seen_request_ids):
                stats["duplicates_skipped"] += 1
                continue
            seen_ids.add(dedup_id)
            if request_id:
                seen_request_ids.add(request_id)
            clean_row = {
                str(k): v
                for k, v in raw_row.items()
                if str(k) not in _FORBIDDEN_CONTENT_KEYS
            }
            rows.append((dedup_id, clean_row))

    stats["unique_rows"] = len(rows)
    return rows, stats


def _parse_event_ts(value: Any) -> Optional[dt.datetime]:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def fetch_existing_request_ids(
    bq_client: Any,
    table_fqn: str,
    rows: Sequence[Mapping[str, Any]],
    *,
    chunk_size: int = DEFAULT_LOOKUP_CHUNK_SIZE,
) -> Set[str]:
    """Return `request_id` values already present in `table_fqn` using partition-bounded lookups."""
    valid_table = validate_table_fqn(table_fqn)
    request_ids = sorted(
        {str(r.get("request_id") or "").strip() for r in rows if str(r.get("request_id") or "").strip()}
    )
    if not request_ids:
        return set()

    timestamps = [ts for r in rows if (ts := _parse_event_ts(r.get("event_ts"))) is not None]
    use_ts_bounds = len(timestamps) == len(rows) and bool(timestamps)
    min_ts = (min(timestamps) - dt.timedelta(days=1)) if use_ts_bounds else None
    max_ts = (max(timestamps) + dt.timedelta(days=1)) if use_ts_bounds else None

    from google.cloud import bigquery  # type: ignore[import-not-found]

    existing: Set[str] = set()
    for start in range(0, len(request_ids), max(1, chunk_size)):
        chunk = request_ids[start : start + max(1, chunk_size)]
        params: List[Any] = [bigquery.ArrayQueryParameter("ids", "STRING", chunk)]
        where_clauses = ["request_id IN UNNEST(@ids)"]
        if min_ts is not None and max_ts is not None:
            where_clauses.append("event_ts >= @min_ts")
            where_clauses.append("event_ts <= @max_ts")
            params.append(bigquery.ScalarQueryParameter("min_ts", "TIMESTAMP", min_ts))
            params.append(bigquery.ScalarQueryParameter("max_ts", "TIMESTAMP", max_ts))
        sql = f"SELECT DISTINCT request_id FROM `{valid_table}` WHERE " + " AND ".join(where_clauses)
        job_config = bigquery.QueryJobConfig(query_parameters=params)
        for result_row in bq_client.query(sql, job_config=job_config).result():
            rid = result_row["request_id"] if isinstance(result_row, Mapping) else getattr(result_row, "request_id", None)
            if rid is None:
                try:
                    rid = result_row[0]
                except Exception:
                    rid = None
            if rid:
                existing.add(str(rid))
    return existing


def _filter_existing_entries(
    entries: Sequence[Tuple[str, Dict[str, Any]]],
    existing_ids: Set[str],
) -> Tuple[List[Tuple[str, Dict[str, Any]]], int]:
    """Return `(pending_entries, already_present_count)` excluding rows in `existing_ids`."""
    if not existing_ids:
        return list(entries), 0
    pending: List[Tuple[str, Dict[str, Any]]] = []
    already_present = 0
    for dedup_id, row in entries:
        rid = str(row.get("request_id") or "").strip()
        if rid and rid in existing_ids:
            already_present += 1
            continue
        pending.append((dedup_id, row))
    return pending, already_present


def _is_stopped_only_error(err: Any) -> bool:
    """Return True when a BigQuery `insert_rows_json` error entry only has `reason == 'stopped'`."""
    if not isinstance(err, Mapping):
        return False
    details = err.get("errors")
    if not isinstance(details, Sequence) or isinstance(details, (str, bytes)) or not details:
        return False
    return all(
        isinstance(item, Mapping) and str(item.get("reason") or "").strip().lower() == "stopped"
        for item in details
    )


def _annotate_insert_error(err: Any, batch_start: int) -> Any:
    """Attach `global_index` (offset within `pending`) to a BigQuery row error dict."""
    if isinstance(err, Mapping):
        entry = dict(err)
        local_idx = entry.get("index")
        if isinstance(local_idx, int) and not isinstance(local_idx, bool):
            entry["global_index"] = batch_start + local_idx
        return entry
    return err


def insert_rows_bigquery(
    bq_client: Any,
    table_fqn: str,
    entries: Sequence[Tuple[str, Dict[str, Any]]],
    *,
    batch_size: int = DEFAULT_BATCH_SIZE,
    check_existing: bool = True,
    skip_invalid_rows: bool = False,
) -> Dict[str, Any]:
    """Insert missing deduplicated rows into BigQuery, skipping `request_id`s already stored."""
    valid_table = validate_table_fqn(table_fqn)
    if not entries:
        return {"already_present": 0, "inserted": 0, "failed": 0, "errors": []}

    existing_ids: Set[str] = set()
    if check_existing:
        existing_ids = fetch_existing_request_ids(
            bq_client, valid_table, [row for _, row in entries]
        )

    pending, already_present = _filter_existing_entries(entries, existing_ids)

    inserted = 0
    all_errors: List[Any] = []
    step = max(1, int(batch_size))
    for start in range(0, len(pending), step):
        batch = pending[start : start + step]
        batch_ids = [dedup_id for dedup_id, _ in batch]
        batch_rows = [row for _, row in batch]
        errors = bq_client.insert_rows_json(
            valid_table,
            batch_rows,
            row_ids=batch_ids,
            skip_invalid_rows=bool(skip_invalid_rows),
        )
        if errors:
            all_errors.extend(_annotate_insert_error(err, start) for err in errors)
            inserted += max(0, len(batch_rows) - len(errors))
        else:
            inserted += len(batch_rows)

    all_errors.sort(key=lambda item: 1 if _is_stopped_only_error(item) else 0)

    return {
        "already_present": already_present,
        "inserted": inserted,
        "failed": len(all_errors),
        "errors": all_errors[:20],
    }


def _format_row_for_jsonl(row: Mapping[str, Any]) -> Dict[str, Any]:
    """Format finite `estimated_usd` as a fixed-point string (no scientific notation) for `bq load`."""
    formatted = dict(row)
    est = formatted.get("estimated_usd")
    if isinstance(est, (int, float)) and not isinstance(est, bool):
        if math.isfinite(est):
            formatted["estimated_usd"] = f"{Decimal(str(est)):f}"
    elif isinstance(est, Decimal) and est.is_finite():
        formatted["estimated_usd"] = f"{est:f}"
    return formatted


def write_jsonl(path: pathlib.Path, entries: Sequence[Tuple[str, Dict[str, Any]]]) -> int:
    """Write deduplicated row dicts as newline-delimited JSON and return count written."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for _, row in entries:
            fh.write(
                json.dumps(_format_row_for_jsonl(row), ensure_ascii=False, separators=(",", ":"))
                + "\n"
            )
    return len(entries)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Extract deduplicated `bq_usage_row_dropped` rows from Cloud Logging JSONL "
            "exports and backfill them into BigQuery `inference_usage_events`."
        )
    )
    parser.add_argument(
        "inputs",
        nargs="*",
        default=["-"],
        help="Input JSONL or JSON-array log files (default: stdin).",
    )
    parser.add_argument(
        "--table",
        default="",
        help="Destination BigQuery table (`project.dataset.table`).",
    )
    parser.add_argument(
        "--table-name",
        default=DEFAULT_TABLE_NAME,
        help=f"Filter events by logical `table` field (default: {DEFAULT_TABLE_NAME}).",
    )
    parser.add_argument(
        "--out-jsonl",
        default="",
        help="Write deduplicated rows as newline-delimited JSON for `bq load`.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Parse and deduplicate without writing to BigQuery or `--out-jsonl`.",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_BATCH_SIZE,
        help=f"Rows per BigQuery `insert_rows_json` call (default: {DEFAULT_BATCH_SIZE}).",
    )
    parser.add_argument(
        "--no-existing-check",
        action="store_true",
        help="Skip querying `--table` for existing `request_id` rows before inserting.",
    )
    parser.add_argument(
        "--skip-invalid-rows",
        action="store_true",
        default=False,
        help="Pass skip_invalid_rows=True to BigQuery insert_rows_json (default: False).",
    )
    return parser


def main(
    argv: Optional[Sequence[str]] = None,
    *,
    stdin: Optional[Iterable[str]] = None,
    stdout: Any = None,
    stderr: Any = None,
    bq_client: Any = None,
) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    out = stdout if stdout is not None else sys.stdout
    err = stderr if stderr is not None else sys.stderr

    if args.table:
        try:
            args.table = validate_table_fqn(args.table)
        except ValueError as exc:
            print(f"error: {exc}", file=err)
            return 2

    if not args.dry_run and not args.table and not args.out_jsonl:
        print(
            "error: specify at least one of --dry-run, --out-jsonl, or --table",
            file=err,
        )
        return 2

    open_files: List[Any] = []
    streams: List[Iterable[str]] = []
    try:
        for item in args.inputs or ["-"]:
            if item == "-":
                streams.append(stdin if stdin is not None else sys.stdin)
            else:
                fh = pathlib.Path(item).open("r", encoding="utf-8")
                open_files.append(fh)
                streams.append(fh)
        entries, stats = extract_deduped_rows(streams, table_name=args.table_name)
    finally:
        for fh in open_files:
            fh.close()

    summary: Dict[str, Any] = {
        **stats,
        "dry_run": bool(args.dry_run),
        "table": args.table or None,
        "out_jsonl": args.out_jsonl or None,
    }

    if args.dry_run:
        summary["sample_ids"] = [dedup_id for dedup_id, _ in entries[:10]]
        print(json.dumps(summary, indent=2), file=out)
        return 0

    client = bq_client
    if args.table and client is None:
        try:
            from google.cloud import bigquery  # type: ignore[import-not-found]
        except ImportError:
            print(
                "error: google-cloud-bigquery is not installed; install it or use "
                "--out-jsonl and run `bq load --source_format=NEWLINE_DELIMITED_JSON`.",
                file=err,
            )
            return 2
        client = bigquery.Client()

    pending_entries = entries
    already_present = 0
    if args.table and not args.no_existing_check and entries:
        existing_ids = fetch_existing_request_ids(
            client, args.table, [row for _, row in entries]
        )
        pending_entries, already_present = _filter_existing_entries(entries, existing_ids)

    if args.out_jsonl:
        summary["written_jsonl_rows"] = write_jsonl(pathlib.Path(args.out_jsonl), pending_entries)

    exit_code = 0
    if args.table:
        result = insert_rows_bigquery(
            client,
            args.table,
            pending_entries,
            batch_size=args.batch_size,
            check_existing=False,
            skip_invalid_rows=args.skip_invalid_rows,
        )
        result["already_present"] = already_present
        summary.update(result)
        if result["failed"] > 0:
            print(
                f"error: BigQuery rejected {result['failed']} row(s): {result['errors']}",
                file=err,
            )
            exit_code = 1

    print(json.dumps(summary, indent=2), file=out)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
