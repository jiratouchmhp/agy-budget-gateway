import csv
import io

from .search import search_tickets

COLUMNS = ["id", "title", "status", "priority", "created_at", "requester"]
_WRITTEN_BY_PEOPLE = {"title", "requester"}
_FORMULA_STARTS = ("=", "+", "-", "@", "\t", "\r")


def _cell(column, value):
    """A quote in front makes a spreadsheet show the text instead of running it."""
    if column in _WRITTEN_BY_PEOPLE and value.startswith(_FORMULA_STARTS):
        return f"'{value}"
    return value


def export_csv(db, user, filters):
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(COLUMNS)
    for ticket in search_tickets(db, user, filters, paged=False):
        writer.writerow([_cell(column, ticket[column]) for column in COLUMNS])
    return out.getvalue()
