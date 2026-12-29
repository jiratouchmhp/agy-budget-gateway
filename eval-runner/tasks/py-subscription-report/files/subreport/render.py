from __future__ import annotations

from collections.abc import Iterable

from .models import MonthRow


def _dollars(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    whole, frac = divmod(abs(cents), 100)
    return f"{sign}{whole}.{frac:02d}"


def render_report(rows: Iterable[MonthRow]) -> str:
    """Format report rows as tab-separated lines."""
    lines = []
    for row in rows:
        lines.append(
            "\t".join(
                (
                    row.month,
                    row.region,
                    _dollars(row.recurring_cents),
                    _dollars(row.refund_cents),
                    _dollars(row.net_cents),
                    _dollars(row.ending_mrr_cents),
                    str(row.active_customers),
                    str(row.new_customers),
                    str(row.returning_customers),
                    str(row.churned_customers),
                )
            )
        )
    return "\n".join(lines)
