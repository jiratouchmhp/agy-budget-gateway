import csv
import io

from .search import search_tickets

COLUMNS = ["id", "title", "status", "priority", "created_at", "requester"]


def export_csv(db, user, filters):
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(COLUMNS)
    for ticket in search_tickets(db, user, filters, paged=False):
        writer.writerow([ticket[column] for column in COLUMNS])
    return out.getvalue()
