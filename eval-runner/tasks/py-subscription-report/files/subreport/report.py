from __future__ import annotations

import sqlite3

from .models import MonthRow


def recurring_revenue(
    conn: sqlite3.Connection, start_month: str, end_month: str
) -> list[MonthRow]:
    """Compute the monthly recurring revenue report per month and region."""
    # First draft: reads active subscription plan rows directly in UTC.
    conn.row_factory = sqlite3.Row
    plan_rows = conn.execute(
        """
        SELECT
          strftime('%Y-%m', sp.effective_at) AS month,
          c.region AS region,
          SUM(p.price_cents * sp.seats * COALESCE(r.usd_micros, 1000000) / 1000000) AS recurring_cents,
          COUNT(DISTINCT c.id) AS active_customers,
          COUNT(DISTINCT CASE WHEN strftime('%Y-%m', s.started_at) = strftime('%Y-%m', sp.effective_at) THEN c.id END) AS new_customers
        FROM subscription_plans sp
        JOIN subscriptions s ON s.id = sp.subscription_id
        JOIN customers c ON c.id = s.customer_id
        JOIN plans p ON p.id = sp.plan_id
        LEFT JOIN fx_rates r ON r.currency = p.currency AND r.day = date(sp.effective_at)
        WHERE c.is_internal = 0
          AND strftime('%Y-%m', sp.effective_at) BETWEEN ? AND ?
        GROUP BY 1, 2
        ORDER BY 1, 2
        """,
        (start_month, end_month),
    ).fetchall()

    refund_rows = conn.execute(
        """
        SELECT
          strftime('%Y-%m', rf.refunded_at) AS month,
          c.region AS region,
          SUM(rf.amount_cents * COALESCE(r.usd_micros, 1000000) / 1000000) AS refund_cents
        FROM refunds rf
        JOIN invoices i ON i.id = rf.invoice_id
        JOIN subscriptions s ON s.id = i.subscription_id
        JOIN customers c ON c.id = s.customer_id
        LEFT JOIN fx_rates r ON r.currency = i.currency AND r.day = date(rf.refunded_at)
        WHERE c.is_internal = 0
          AND strftime('%Y-%m', rf.refunded_at) BETWEEN ? AND ?
        GROUP BY 1, 2
        """,
        (start_month, end_month),
    ).fetchall()
    refunds = {(row["month"], row["region"]): int(row["refund_cents"]) for row in refund_rows}

    result: list[MonthRow] = []
    for row in plan_rows:
        month = str(row["month"])
        region = str(row["region"])
        recurring = int(row["recurring_cents"])
        refund = refunds.get((month, region), 0)
        result.append(
            MonthRow(
                month=month,
                region=region,
                recurring_cents=recurring,
                refund_cents=refund,
                net_cents=recurring - refund,
                ending_mrr_cents=recurring,
                active_customers=int(row["active_customers"]),
                new_customers=int(row["new_customers"]),
                returning_customers=0,
                churned_customers=0,
            )
        )
    return result
