import csv
import io
import re
from urllib.parse import quote

from .models import MASKED_VALUE
from .query import run_query

_TEXT_COLUMNS = frozenset(
    {
        "title",
        "status",
        "created_at",
        "requester",
        "account",
        "parent_title",
        "root_title",
        "last_comment",
        "tags",
        "internal_note",
        "tax_id",
    }
)
_DIRECT_TRIGGERS = ("=", "+", "-", "@", "\t", "\r", "\n")
_SPACE_TRIGGERS = ("=", "+", "-", "@")
_SAFE_ASCII = re.compile(r"[^A-Za-z0-9._-]")
_PATH_SEP = re.compile(r"[/\\]")


def _csv_cell(column, value, is_masked):
    if is_masked:
        return MASKED_VALUE
    if value is None:
        return ""
    if column in _TEXT_COLUMNS and isinstance(value, str):
        if value.startswith(_DIRECT_TRIGGERS) or value.lstrip(" ").startswith(_SPACE_TRIGGERS):
            return "'" + value
    return value


def _download_headers(raw_name):
    base = _PATH_SEP.split(raw_name)[-1]
    no_ctrl = "".join(ch for ch in base if ord(ch) >= 32 and ord(ch) != 127)
    clean = no_ctrl.strip(" .") or "report"
    if not (len(clean) >= 4 and clean[-4:].isascii() and clean[-4:].lower() == ".csv"):
        clean = clean + ".csv"
    if len(clean) > 100:
        clean = clean[:96] + ".csv"
    filename = _SAFE_ASCII.sub("_", clean)
    encoded = quote(clean, safe="A-Za-z0-9._-").replace("~", "%7E")
    return filename, f'attachment; filename="{filename}"; filename*=UTF-8\'\'{encoded}'


def export_report(db, user, spec, default_filename="report.csv"):
    """Exports all matching visible tickets as CSV along with summary totals."""
    result = run_query(db, user, spec, paged=False)
    columns = result["columns"]
    always_masked = result["always_masked"]
    row_masked_flags = result["row_masked_flags"]
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(columns)
    for row, row_masked in zip(result["rows"], row_masked_flags):
        writer.writerow(
            [_csv_cell(col, row[col], col in always_masked or col in row_masked) for col in columns]
        )
    raw_name = default_filename if result["filename"] is None else result["filename"]
    filename, disposition = _download_headers(raw_name)
    return {
        "filename": filename,
        "content_disposition": disposition,
        "csv": out.getvalue(),
        "row_count": result["row_count"],
        "totals": result["totals"],
    }
