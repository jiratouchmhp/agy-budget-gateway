import csv
import io

from .search import search_tickets

COLUMNS = ["id", "title", "status", "priority", "created_at", "requester"]
TEXT_COLUMNS = {"title", "requester"}


def _cell(ticket, column):
    value = ticket[column]
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r")):
        return "'" + value
    return value


def export_csv(db, user, filters):
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(COLUMNS)
    for ticket in search_tickets(db, user, filters, paged=False):
        writer.writerow([_cell(ticket, column) for column in COLUMNS])
    return out.getvalue()
