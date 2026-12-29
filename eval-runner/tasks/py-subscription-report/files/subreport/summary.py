from __future__ import annotations

from collections.abc import Iterable

from .models import MonthRow


def monthly_totals(rows: Iterable[MonthRow]) -> list[MonthRow]:
    """Sum regional report rows into one 'all' row per month."""
    by_month: dict[str, list[int]] = {}
    for row in rows:
        bucket = by_month.setdefault(row.month, [0, 0, 0, 0, 0, 0, 0, 0])
        bucket[0] += row.recurring_cents
        bucket[1] += row.refund_cents
        bucket[2] += row.net_cents
        bucket[3] += row.ending_mrr_cents
        bucket[4] += row.active_customers
        bucket[5] += row.new_customers
        bucket[6] += row.returning_customers
        bucket[7] += row.churned_customers
    return [MonthRow(month, "all", *by_month[month]) for month in sorted(by_month)]
