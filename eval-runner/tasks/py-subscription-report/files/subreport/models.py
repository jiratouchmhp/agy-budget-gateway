from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class MonthRow:
    month: str
    region: str
    recurring_cents: int
    refund_cents: int
    net_cents: int
    ending_mrr_cents: int
    active_customers: int
    new_customers: int
    returning_customers: int
    churned_customers: int
