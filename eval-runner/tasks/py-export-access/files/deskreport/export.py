import csv
import io

from .query import run_query


def _csv_cell(column, value):
    if value is None:
        return ""
    if column in ("title", "requester") and isinstance(value, str):
        if value.startswith(("=", "+", "-", "@")):
            return "'" + value
    return value


def _download_headers(raw_name):
    name = raw_name if raw_name is not None else "report.csv"
    if not name.lower().endswith(".csv"):
        name = name + ".csv"
    return name, f'attachment; filename="{name}"'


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
