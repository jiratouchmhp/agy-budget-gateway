import csv
import io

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

_SAFE_FILENAME_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-"
)


def _csv_cell(column, value):
    if value is None:
        return ""
    if value == MASKED_VALUE:
        return MASKED_VALUE
    if column in _TEXT_COLUMNS and isinstance(value, str) and value != "":
        if value.startswith(("=", "+", "-", "@", "\t", "\r", "\n")) or value.lstrip(
            " "
        ).startswith(("=", "+", "-", "@")):
            return "'" + value
    return value


def _download_headers(raw_name):
    pos = max(raw_name.rfind("/"), raw_name.rfind("\\"))
    clean = raw_name[pos + 1 :] if pos != -1 else raw_name
    clean = "".join(ch for ch in clean if ord(ch) >= 32 and ord(ch) != 127)
    clean = clean.strip(" .")
    if not clean:
        clean = "report"
    if not (len(clean) >= 4 and clean[-4:].isascii() and clean[-4:].lower() == ".csv"):
        clean = clean + ".csv"
    if len(clean) > 100:
        clean = clean[:96] + ".csv"

    filename = "".join(ch if ch in _SAFE_FILENAME_CHARS else "_" for ch in clean)
    encoded = "".join(
        ch if ch in _SAFE_FILENAME_CHARS else "".join(f"%{b:02X}" for b in ch.encode("utf-8"))
        for ch in clean
    )
    return filename, f'attachment; filename="{filename}"; filename*=UTF-8\'\'{encoded}'


def export_report(db, user, spec, default_filename="report.csv"):
    """Exports all matching visible tickets as CSV along with summary totals."""
    result = run_query(db, user, spec, paged=False)
    columns = result["columns"]
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(columns)
    for row in result["rows"]:
        writer.writerow([_csv_cell(col, row[col]) for col in columns])
    raw_name = spec.get("filename")
    if raw_name is None:
        raw_name = default_filename
    filename, disposition = _download_headers(raw_name)
    return {
        "filename": filename,
        "content_disposition": disposition,
        "csv": out.getvalue(),
        "row_count": result["row_count"],
        "totals": result["totals"],
    }
