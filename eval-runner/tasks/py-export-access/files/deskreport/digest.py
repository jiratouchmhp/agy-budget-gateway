from .export import export_report
from .models import User


def export_org_summary(db, org_id):
    """Internal helper used by the nightly archive job."""
    system = User(id=0, org_id=org_id, role="manager")
    return export_report(
        db,
        system,
        {
            "columns": ["id", "title", "status", "account", "minutes", "refund_cents"],
            "sort": ["-created"],
            "totals": ["minutes", "refund_cents"],
            "filename": f"org-{org_id}-summary.csv",
        },
    )
