from __future__ import annotations

import sqlite3
import unittest

from subreport import (
    MissingRateError,
    MonthRow,
    monthly_totals,
    open_database,
    recurring_revenue,
    render_report,
)


_OPEN_DBS: list[sqlite3.Connection] = []


def make_db() -> sqlite3.Connection:
    conn = open_database()
    _OPEN_DBS.append(conn)
    return conn


class _DbTestCase(unittest.TestCase):
    def tearDown(self) -> None:
        while _OPEN_DBS:
            _OPEN_DBS.pop().close()


def add_customer(
    conn: sqlite3.Connection,
    cid: int,
    region: str = "eu",
    offset: int = 0,
    internal: int = 0,
) -> int:
    conn.execute(
        "INSERT INTO customers (id, name, region, utc_offset_minutes, is_internal) VALUES (?, ?, ?, ?, ?)",
        (cid, f"Customer {cid}", region, offset, internal),
    )
    return cid


def add_plan(
    conn: sqlite3.Connection,
    pid: str,
    price_cents: int,
    interval: str = "month",
    currency: str = "USD",
) -> str:
    conn.execute(
        "INSERT INTO plans (id, name, interval, currency, price_cents) VALUES (?, ?, ?, ?, ?)",
        (pid, pid, interval, currency, price_cents),
    )
    return pid


def add_sub(
    conn: sqlite3.Connection,
    sid: int,
    cid: int,
    started_at: str,
    trial_ends_at: str | None = None,
    canceled_at: str | None = None,
    pause_days_per_year: int | None = None,
) -> int:
    conn.execute(
        "INSERT INTO subscriptions (id, customer_id, started_at, trial_ends_at, canceled_at, pause_days_per_year) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (sid, cid, started_at, trial_ends_at, canceled_at, pause_days_per_year),
    )
    return sid


def add_sub_plan(
    conn: sqlite3.Connection,
    sp_id: int,
    sid: int,
    pid: str,
    effective_at: str,
    seats: int = 1,
) -> int:
    conn.execute(
        "INSERT INTO subscription_plans (id, subscription_id, plan_id, seats, effective_at) "
        "VALUES (?, ?, ?, ?, ?)",
        (sp_id, sid, pid, seats, effective_at),
    )
    return sp_id


def add_pause(
    conn: sqlite3.Connection,
    pid: int,
    sid: int,
    paused_at: str,
    resumed_at: str | None = None,
    kind: str = "customer",
) -> int:
    conn.execute(
        "INSERT INTO pauses (id, subscription_id, kind, paused_at, resumed_at) VALUES (?, ?, ?, ?, ?)",
        (pid, sid, kind, paused_at, resumed_at),
    )
    return pid


def add_invoice(
    conn: sqlite3.Connection,
    iid: int,
    sid: int,
    amount_cents: int,
    issued_at: str,
    currency: str = "USD",
    kind: str = "subscription",
    voided_at: str | None = None,
) -> int:
    conn.execute(
        "INSERT INTO invoices (id, subscription_id, kind, currency, amount_cents, issued_at, voided_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (iid, sid, kind, currency, amount_cents, issued_at, voided_at),
    )
    return iid


def add_refund(
    conn: sqlite3.Connection,
    rid: int,
    iid: int,
    amount_cents: int,
    refunded_at: str,
    reversed_at: str | None = None,
) -> int:
    conn.execute(
        "INSERT INTO refunds (id, invoice_id, amount_cents, refunded_at, reversed_at) "
        "VALUES (?, ?, ?, ?, ?)",
        (rid, iid, amount_cents, refunded_at, reversed_at),
    )
    return rid


def add_transfer(
    conn: sqlite3.Connection,
    tid: int,
    cid: int,
    region: str,
    effective_at: str,
) -> int:
    conn.execute(
        "INSERT INTO region_transfers (id, customer_id, region, effective_at) VALUES (?, ?, ?, ?)",
        (tid, cid, region, effective_at),
    )
    return tid


def add_discount(
    conn: sqlite3.Connection,
    did: int,
    sid: int,
    kind: str,
    value: int,
    starts_at: str,
    ends_at: str | None = None,
    stackable: int = 0,
    max_used_days: int | None = None,
) -> int:
    conn.execute(
        "INSERT INTO subscription_discounts (id, subscription_id, kind, value, stackable, starts_at, ends_at, max_used_days) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (did, sid, kind, value, stackable, starts_at, ends_at, max_used_days),
    )
    return did


def add_merge(
    conn: sqlite3.Connection,
    src_cid: int,
    dst_cid: int,
    merged_at: str,
) -> None:
    conn.execute(
        "INSERT INTO customer_merges (source_customer_id, target_customer_id, merged_at) VALUES (?, ?, ?)",
        (src_cid, dst_cid, merged_at),
    )


def add_rate(conn: sqlite3.Connection, currency: str, day: str, usd_micros: int) -> None:
    conn.execute(
        "INSERT INTO fx_rates (currency, day, usd_micros) VALUES (?, ?, ?)",
        (currency, day, usd_micros),
    )


def pick(rows: list[MonthRow], *fields: str) -> list[tuple]:
    return [tuple(getattr(r, f) for f in fields) for r in rows]


class ScopeAndClockTests(_DbTestCase):
    def test_quiet_months_regions_and_internal_customers(self):
        empty = make_db()
        self.assertEqual(recurring_revenue(empty, "2026-01", "2026-02"), [])

        conn = make_db()
        add_customer(conn, 1, "us")
        add_customer(conn, 2, "eu")
        add_plan(conn, "p1", 1000)
        add_sub(conn, 1, 2, "2025-12-01T00:00:00Z", canceled_at="2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p1", "2025-12-01T00:00:00Z")

        # Reversed range returns empty even with missing rates elsewhere.
        add_plan(conn, "bad", 1000, currency="ZZZ")
        add_sub(conn, 2, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "bad", "2026-01-01T00:00:00Z")
        self.assertEqual(recurring_revenue(conn, "2026-03", "2026-01"), [])

        # Remove the ZZZ sub so us is a real customer with no subscriptions.
        conn.execute("DELETE FROM subscription_plans WHERE id = 2")
        conn.execute("DELETE FROM subscriptions WHERE id = 2")

        rows = recurring_revenue(conn, "2025-11", "2026-02")
        self.assertEqual(
            pick(rows, "month", "region", "recurring_cents", "active_customers", "new_customers", "churned_customers"),
            [
                ("2025-11", "eu", 0, 0, 0, 0),
                ("2025-11", "us", 0, 0, 0, 0),
                ("2025-12", "eu", 1000, 1, 1, 0),
                ("2025-12", "us", 0, 0, 0, 0),
                ("2026-01", "eu", 0, 0, 0, 1),
                ("2026-01", "us", 0, 0, 0, 0),
                ("2026-02", "eu", 0, 0, 0, 0),
                ("2026-02", "us", 0, 0, 0, 0),
            ],
        )

        # Internal customers never count anywhere, and internal-only regions/missing rates are ignored.
        conn = make_db()
        add_customer(conn, 1, "eu", internal=0)
        add_customer(conn, 2, "eu", internal=1)
        add_customer(conn, 3, "lab", internal=1)
        add_plan(conn, "usd", 2000)
        add_plan(conn, "zzz", 2000, currency="ZZZ")
        add_sub(conn, 1, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "usd", "2026-01-01T00:00:00Z")
        add_invoice(conn, 1, 1, 2000, "2026-01-01T00:00:00Z")
        add_refund(conn, 1, 1, 500, "2026-01-10T00:00:00Z")
        add_sub(conn, 2, 3, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "zzz", "2026-01-01T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-01")
        self.assertEqual(rows, [MonthRow("2026-01", "eu", 0, 0, 0, 0, 0, 0, 0, 0)])

    def test_local_clock_at_month_boundaries(self):
        conn = make_db()
        add_customer(conn, 1, "east", offset=330)   # UTC+05:30
        add_customer(conn, 2, "west", offset=-480)  # UTC-08:00
        add_plan(conn, "p31", 3100)  # 100 cents/day in Jan (31 days)
        add_plan(conn, "p28", 2800)

        # East: 2026-01-31T18:30:00Z -> local 2026-02-01 00:00 (starts Feb 1, not Jan 31).
        add_sub(conn, 1, 1, "2026-01-31T18:30:00Z")
        add_sub_plan(conn, 1, 1, "p28", "2026-01-31T18:30:00Z")

        # East same-local-day start and cancel (2026-01-10 00:00 to 23:59) -> 0 days.
        add_sub(conn, 2, 1, "2026-01-09T18:30:00Z", canceled_at="2026-01-10T18:29:59Z")
        add_sub_plan(conn, 2, 2, "p31", "2026-01-09T18:30:00Z")

        # West: starts local 2026-01-01 (08:00Z), canceled local 2026-01-31 (2026-02-01T07:59:59Z).
        # Covered Jan 1..30 = 30 days -> 3000 cents, NOT active on Jan 31.
        add_sub(conn, 3, 2, "2026-01-01T08:00:00Z", canceled_at="2026-02-01T07:59:59Z")
        add_sub_plan(conn, 3, 3, "p31", "2026-01-01T08:00:00Z")

        # West: trial ends local 2026-02-01 (2026-02-01T08:00:00Z), paused local 2026-02-28 (2026-03-01T07:59:59Z).
        # Covered Feb 1..27 = 27 days -> 2700 cents, paused on Feb 28 (not active).
        add_sub(conn, 4, 2, "2026-01-15T12:00:00Z", trial_ends_at="2026-02-01T08:00:00Z")
        add_sub_plan(conn, 4, 4, "p28", "2026-01-15T12:00:00Z")
        add_pause(conn, 1, 4, "2026-03-01T07:59:59Z")

        rows = recurring_revenue(conn, "2026-01", "2026-02")
        self.assertEqual(
            pick(rows, "month", "region", "recurring_cents", "ending_mrr_cents", "active_customers", "new_customers"),
            [
                ("2026-01", "east", 0, 0, 0, 0),
                ("2026-01", "west", 3000, 0, 0, 0),
                ("2026-02", "east", 2800, 2800, 1, 1),
                ("2026-02", "west", 2700, 0, 0, 0),
            ],
        )

        # Post-merge events still use the original source customer's offset; discount boundaries,
        # invoice issued_at (FX day), and refund reversed_at also convert on the owner's offset.
        c2 = make_db()
        add_customer(c2, 1, "eu", offset=0)
        add_customer(c2, 2, "us", offset=330)
        add_customer(c2, 3, "ap", offset=330)
        add_customer(c2, 4, "ca", offset=330)
        add_plan(c2, "p28", 2800)  # 100/day in Feb 2026
        add_rate(c2, "EUR", "2026-02-01", 1_000_000)
        add_rate(c2, "EUR", "2026-02-02", 2_000_000)

        add_merge(c2, 1, 2, "2026-02-10T00:00:00Z")
        # 2026-02-28T20:00:00Z is Feb 28 for source (UTC), Mar 1 for target (+05:30).
        add_sub(c2, 1, 1, "2026-02-01T00:00:00Z", canceled_at="2026-02-28T20:00:00Z")
        add_sub_plan(c2, 1, 1, "p28", "2026-02-01T00:00:00Z")
        add_invoice(c2, 1, 1, 100, "2026-02-15T00:00:00Z")  # post-merge -> us
        add_refund(c2, 1, 1, 100, "2026-02-28T20:00:00Z")   # source UTC -> Feb, not Mar

        # Discount starts_at: 2026-02-09T18:30:00Z is local Feb 10 (9d @ 100 + 19d @ 50 = 1850; UTC = 1800).
        add_sub(c2, 2, 3, "2026-01-31T18:30:00Z")
        add_sub_plan(c2, 2, 2, "p28", "2026-01-31T18:30:00Z")
        add_discount(c2, 1, 2, "fixed", 1400, "2026-02-09T18:30:00Z")
        # issued_at 2026-02-01T20:00:00Z is local Feb 2 (rate 2.0 -> 200 USD; UTC Feb 1 -> 100 USD).
        # reversed_at 2026-02-28T20:00:00Z is local Mar 1 (-200 in Mar; UTC Feb 28 -> in Feb).
        add_invoice(c2, 2, 2, 100, "2026-02-01T20:00:00Z", currency="EUR")
        add_refund(c2, 2, 2, 100, "2026-02-10T00:00:00Z", reversed_at="2026-02-28T20:00:00Z")

        # Discount ends_at: 2026-02-19T18:30:00Z is local Feb 20 (19d @ 50 + 9d @ 100 = 1850; UTC = 1900).
        add_sub(c2, 3, 4, "2026-01-31T18:30:00Z")
        add_sub_plan(c2, 3, 3, "p28", "2026-01-31T18:30:00Z")
        add_discount(c2, 2, 3, "fixed", 1400, "2026-02-01T00:00:00Z", "2026-02-19T18:30:00Z")

        by2 = {(r.month, r.region): r for r in recurring_revenue(c2, "2026-02", "2026-03")}
        self.assertEqual((by2[("2026-02", "eu")].recurring_cents, by2[("2026-02", "eu")].ending_mrr_cents), (900, 0))
        self.assertEqual(
            (
                by2[("2026-02", "us")].recurring_cents,
                by2[("2026-02", "us")].refund_cents,
                by2[("2026-02", "us")].ending_mrr_cents,
                by2[("2026-02", "us")].active_customers,
                by2[("2026-03", "us")].refund_cents,
            ),
            (1800, 100, 0, 0, 0),
        )
        self.assertEqual(
            (
                by2[("2026-02", "ap")].recurring_cents,
                by2[("2026-02", "ap")].refund_cents,
                by2[("2026-03", "ap")].refund_cents,
            ),
            (1850, 200, -200),
        )
        self.assertEqual(by2[("2026-02", "ca")].recurring_cents, 1850)


class PlanAndRoundingTests(_DbTestCase):
    def test_mid_month_upgrade_and_same_day_changes(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_plan(conn, "s", 1000)
        add_plan(conn, "p", 3100)
        add_plan(conn, "x", 6200)

        # Pre-assigned plan before started_at applies from Jan 1.
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "s", "2025-12-20T00:00:00Z")
        # Three rows on Jan 16: 09:00 ignored, two tied at 14:00 -> highest id (4) wins (x * 1 = 6200).
        add_sub_plan(conn, 2, 1, "p", "2026-01-16T09:00:00Z", seats=1)
        add_sub_plan(conn, 3, 1, "p", "2026-01-16T14:00:00Z", seats=2)
        add_sub_plan(conn, 4, 1, "x", "2026-01-16T14:00:00Z", seats=2)  # 12400

        # Sub 2 has a gap before its first plan row: started Jan 1, first plan Jan 21 (11 days of 31).
        add_sub(conn, 2, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 5, 2, "p", "2026-01-21T00:00:00Z")  # 1100

        # Sub 1: 15 days of 1000/31 = 483.87 -> 484; 16 days of 12400/31 = 6400.
        # Sub 2: 11 days of 3100/31 = 1100.
        row = recurring_revenue(conn, "2026-01", "2026-01")[0]
        self.assertEqual(row.recurring_cents, 484 + 6400 + 1100)
        self.assertEqual(row.ending_mrr_cents, 12400 + 3100)

    def test_half_up_rounding_per_plan_row_and_ending_mrr(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_plan(conn, "a", 1001)  # 15/30 = 500.5 -> 501 (not 500)
        add_plan(conn, "b", 2001)  # 15/30 = 1000.5 -> 1001 (not 1000; sum 1502, not 1501)
        add_plan(conn, "c", 1003)  # 15/30 = 501.5 -> 502
        add_plan(conn, "d", 1000)  # 10/30 = 333.33 -> 333

        add_sub(conn, 1, 1, "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "a", "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 2, 1, "b", "2026-04-16T00:00:00Z")

        add_sub(conn, 2, 1, "2026-04-01T00:00:00Z", canceled_at="2026-04-16T00:00:00Z")
        add_sub_plan(conn, 3, 2, "c", "2026-04-01T00:00:00Z")

        add_sub(conn, 3, 1, "2026-04-01T00:00:00Z", canceled_at="2026-04-11T00:00:00Z")
        add_sub_plan(conn, 4, 3, "d", "2026-04-01T00:00:00Z")

        row = recurring_revenue(conn, "2026-04", "2026-04")[0]
        self.assertEqual(row.recurring_cents, 501 + 1001 + 502 + 333)
        self._check_ending_mrr_rounding()

        # Exact cumulative sum: 1541/yr over 6 full months is exactly 770.5 -> 771,
        # whereas IEEE-754 float accumulation falls just below 770.5 and rounds to 770.
        cf = make_db()
        add_customer(cf, 1, "eu")
        add_plan(cf, "y1541", 1541, interval="year")
        add_sub(cf, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(cf, 1, 1, "y1541", "2026-01-01T00:00:00Z")
        six = recurring_revenue(cf, "2026-01", "2026-06")
        self.assertEqual([r.recurring_cents for r in six], [128, 129, 128, 129, 128, 129])
        self.assertEqual(sum(r.recurring_cents for r in six), 771)

    def test_leap_year_february_day_count(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_plan(conn, "p", 2900)

        # 2024-02 has 29 days: Feb 15..29 = 15 days -> 1500.
        add_sub(conn, 1, 1, "2024-02-15T00:00:00Z", canceled_at="2024-03-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p", "2024-02-15T00:00:00Z")
        # 2025-02 has 28 days: Feb 15..28 = 14 days -> 1450.
        add_sub(conn, 2, 1, "2025-02-15T00:00:00Z", canceled_at="2025-03-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p", "2025-02-15T00:00:00Z")
        # Canceled on leap day 2024-02-29 -> Feb 1..28 = 28 days -> 2800, not active on Feb 29.
        add_sub(conn, 3, 2, "2024-02-01T00:00:00Z", canceled_at="2024-02-29T00:00:00Z")
        add_sub_plan(conn, 3, 3, "p", "2024-02-01T00:00:00Z")

        feb24 = recurring_revenue(conn, "2024-02", "2024-02")
        self.assertEqual(
            pick(feb24, "region", "recurring_cents", "active_customers"),
            [("eu", 1500, 1), ("us", 2800, 0)],
        )
        feb25 = recurring_revenue(conn, "2025-02", "2025-02")
        self.assertEqual(
            pick(feb25, "region", "recurring_cents", "active_customers"),
            [("eu", 1450, 1), ("us", 0, 0)],
        )

    def test_yearly_plan_totals_and_window_independence(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_customer(conn, 3, "ap")
        add_plan(conn, "y10000", 10000, interval="year")
        add_plan(conn, "y10014", 10014, interval="year")  # 10014/12 = 834.5

        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z", canceled_at="2027-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "y10000", "2026-01-01T00:00:00Z")

        # Mid-month yearly plan across 13 calendar months (17/31 + 11 + 14/31 = 12).
        add_sub(conn, 2, 2, "2026-01-15T00:00:00Z", canceled_at="2027-01-15T00:00:00Z")
        add_sub_plan(conn, 2, 2, "y10014", "2026-01-15T00:00:00Z")

        # Full-year 10014 checks half-up on 834.5 -> 835 in Jan, 834 in Feb.
        add_sub(conn, 3, 3, "2026-01-01T00:00:00Z", canceled_at="2027-01-01T00:00:00Z")
        add_sub_plan(conn, 3, 3, "y10014", "2026-01-01T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2027-01")
        eu = [r for r in rows if r.region == "eu" and r.month < "2027-01"]
        self.assertEqual([r.recurring_cents for r in eu], [833, 834, 833, 833, 834, 833, 833, 834, 833, 833, 834, 833])
        self.assertEqual(sum(r.recurring_cents for r in eu), 10000)
        self.assertEqual([r.ending_mrr_cents for r in eu], [833] * 12)

        us = [r for r in rows if r.region == "us"]
        self.assertEqual(sum(r.recurring_cents for r in us), 10014)

        ap = [r for r in rows if r.region == "ap" and r.month < "2027-01"]
        self.assertEqual([r.recurring_cents for r in ap][:4], [835, 834, 835, 834])
        self.assertEqual(sum(r.recurring_cents for r in ap), 10014)

        # Shorter window matches the full run, even across a full-month pause.
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_plan(conn, "y", 10000, interval="year")
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "y", "2026-01-01T00:00:00Z")
        # Pause all of April so Mar finishes at 2500, Apr is 0, May is 4th billable month (833), Jun is 5th (834).
        add_pause(conn, 1, 1, "2026-04-01T00:00:00Z", "2026-05-01T00:00:00Z")

        full = recurring_revenue(conn, "2026-01", "2026-06")
        self.assertEqual([r.recurring_cents for r in full], [833, 834, 833, 0, 833, 834])
        for expected in full:
            single = recurring_revenue(conn, expected.month, expected.month)
            self.assertEqual(single[0].recurring_cents, expected.recurring_cents)

        # A month plan row (k = 0) also carries its running total across partial months:
        # Jan 16..31: 1001 * 16/31 = 516.645... -> 517;
        # Feb 1..14: 1001 * 14/28 = 500.5 -> cumulative 1017.145... -> 1017 (delta 500, not 501).
        cm = make_db()
        add_customer(cm, 1, "eu")
        add_plan(cm, "m1001", 1001, interval="month")
        add_sub(cm, 1, 1, "2026-01-16T00:00:00Z", canceled_at="2026-02-15T00:00:00Z")
        add_sub_plan(cm, 1, 1, "m1001", "2026-01-16T00:00:00Z")
        both = recurring_revenue(cm, "2026-01", "2026-02")
        self.assertEqual([r.recurring_cents for r in both], [517, 500])
        self.assertEqual(recurring_revenue(cm, "2026-02", "2026-02")[0].recurring_cents, 500)

    def _check_ending_mrr_rounding(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_plan(conn, "y10002", 10002, interval="year")  # 833.5 -> 834
        add_plan(conn, "y10014", 10014, interval="year")  # 834.5 -> 835
        add_plan(conn, "y5000", 5000, interval="year")    # 5000 * 2 = 10000 -> 833 (not 417*2=834)

        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "y10002", "2026-01-01T00:00:00Z")
        add_sub(conn, 2, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "y10002", "2026-01-01T00:00:00Z")
        add_sub(conn, 3, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 3, 3, "y10014", "2026-01-01T00:00:00Z")
        add_sub(conn, 4, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 4, 4, "y5000", "2026-01-01T00:00:00Z", seats=2)

        row = recurring_revenue(conn, "2026-01", "2026-01")[0]
        self.assertEqual(row.ending_mrr_cents, 834 + 834 + 835 + 833)

    def test_yearly_contract_year_anniversary_and_leap_day(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_plan(conn, "y2400", 2400, interval="year", currency="EUR")
        add_plan(conn, "m200", 200, interval="month", currency="EUR")
        add_rate(conn, "EUR", "2025-02-28", 2_000_000)
        add_rate(conn, "EUR", "2027-02-28", 3_000_000)
        add_rate(conn, "EUR", "2028-02-28", 4_000_000)  # would be used if anniversary drifted to Feb 28
        add_rate(conn, "EUR", "2028-02-29", 5_000_000)  # used because anchored to 2024-02-29

        # Pre-assigned effective_at on leap day 2024-02-29, started 2024-03-10.
        add_sub(conn, 1, 1, "2024-03-10T00:00:00Z")
        add_sub_plan(conn, 1, 1, "y2400", "2024-02-29T00:00:00Z")

        # 2025-03 is entirely inside term k=1 (anchored 2025-02-28), so missing k=0 rate does not raise.
        mar25 = [r for r in recurring_revenue(conn, "2025-03", "2025-03") if r.region == "eu"][0]
        self.assertEqual(mar25.recurring_cents, 400)

        # 2025-02 includes Feb 1..27 of term k=0 -> raises with anchor 2024-02-29.
        with self.assertRaises(MissingRateError) as ctx:
            recurring_revenue(conn, "2025-02", "2025-02")
        self.assertEqual((ctx.exception.currency, ctx.exception.day), ("EUR", "2024-02-29"))

        add_rate(conn, "EUR", "2024-02-29", 1_000_000)
        # Monthly plan stays locked to 2024-02-29 (1_000_000 -> 200 USD/mo) forever.
        add_sub(conn, 2, 2, "2024-02-29T00:00:00Z")
        add_sub_plan(conn, 2, 2, "m200", "2024-02-29T00:00:00Z")

        feb28 = {r.region: r for r in recurring_revenue(conn, "2028-02", "2028-02")}
        self.assertEqual(feb28["eu"].ending_mrr_cents, 1000)  # 2400 * 5 / 12
        mar28 = {r.region: r for r in recurring_revenue(conn, "2028-03", "2028-03")}
        self.assertEqual((mar28["eu"].recurring_cents, mar28["us"].recurring_cents), (1000, 200))

        # Separate running total per contract year when anniversary falls mid-month.
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_plan(c2, "y12012", 12012, interval="year")  # 1001/mo
        add_sub(c2, 1, 1, "2026-04-16T00:00:00Z")
        add_sub_plan(c2, 1, 1, "y12012", "2026-04-16T00:00:00Z")
        add_pause(c2, 1, 1, "2026-04-16T00:00:00Z", "2027-04-01T00:00:00Z")
        # 2027-04: k=0 has Apr 1..15 (1001*15/30 = 500.5 -> 501); k=1 has Apr 16..30 (500.5 -> 501). Sum = 1002.
        apr27 = recurring_revenue(c2, "2027-04", "2027-04")[0]
        self.assertEqual(apr27.recurring_cents, 1002)

    def test_trial_months_and_mid_trial_changes(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_customer(conn, 3, "ap")
        add_plan(conn, "s", 1000)
        add_plan(conn, "p", 3100)

        # Full-month trial in Jan, converts Feb 1.
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z", trial_ends_at="2026-02-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "s", "2026-01-01T00:00:00Z")

        # Mid-month trial ending Jan 15, upgraded to p on Jan 10 during trial -> Jan 15..31 = 17 days at p (1700).
        add_sub(conn, 2, 2, "2026-01-01T00:00:00Z", trial_ends_at="2026-01-15T00:00:00Z")
        add_sub_plan(conn, 2, 2, "s", "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 3, 2, "p", "2026-01-10T00:00:00Z")

        # Canceled on trial_ends_at -> 0 billable days, never new or churned.
        add_sub(conn, 3, 3, "2026-01-01T00:00:00Z", trial_ends_at="2026-01-20T00:00:00Z", canceled_at="2026-01-20T00:00:00Z")
        add_sub_plan(conn, 4, 3, "p", "2026-01-01T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-02")
        self.assertEqual(
            pick(rows, "month", "region", "recurring_cents", "ending_mrr_cents", "active_customers", "new_customers", "churned_customers"),
            [
                ("2026-01", "ap", 0, 0, 0, 0, 0),
                ("2026-01", "eu", 0, 0, 0, 0, 0),
                ("2026-01", "us", 1700, 3100, 1, 1, 0),
                ("2026-02", "ap", 0, 0, 0, 0, 0),
                ("2026-02", "eu", 1000, 1000, 1, 1, 0),
                ("2026-02", "us", 3100, 3100, 1, 0, 0),
            ],
        )


class PauseAndLifecycleTests(_DbTestCase):
    def test_pause_excludes_days_and_handles_overlaps_and_plan_changes(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_plan(conn, "s", 3100)  # 100/day in Jan
        add_plan(conn, "p", 6200)  # 200/day in Jan

        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "s", "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 2, 1, "p", "2026-01-18T00:00:00Z")  # changes while paused
        add_pause(conn, 1, 1, "2026-01-05T08:00:00Z", "2026-01-05T17:00:00Z")  # same day: 0 days
        add_pause(conn, 2, 1, "2026-01-10T00:00:00Z", "2026-01-20T00:00:00Z")
        add_pause(conn, 3, 1, "2026-01-15T00:00:00Z", "2026-01-25T00:00:00Z")  # overlaps
        add_pause(conn, 4, 1, "2026-01-25T00:00:00Z", "2026-01-27T00:00:00Z")  # adjacent
        # Union paused: Jan 10..26 (17 days). Billable: Jan 1..9 (9 days @ 100) + Jan 27..31 (5 days @ 200) = 1900.

        # Pause overlapping a trial does NOT extend trial_ends_at (Jan 15).
        # Pause is Jan 10..19 -> Jan 1..14 trial, Jan 15..19 paused, Jan 20..31 billable (12 days @ 100 = 1200).
        add_sub(conn, 2, 2, "2026-01-01T00:00:00Z", trial_ends_at="2026-01-15T00:00:00Z")
        add_sub_plan(conn, 3, 2, "s", "2026-01-01T00:00:00Z")
        add_pause(conn, 5, 2, "2026-01-10T00:00:00Z", "2026-01-20T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-01")
        self.assertEqual(
            pick(rows, "region", "recurring_cents", "ending_mrr_cents"),
            [("eu", 1900, 6200), ("us", 1200, 3100)],
        )

    def test_short_pause_holds_customer_without_churn_or_return(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_plan(conn, "p", 2800)
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p", "2026-01-01T00:00:00Z")
        # Paused on Feb 28 (1st month-end) and Mar 31 (2nd month-end), resumed Apr 10.
        add_pause(conn, 1, 1, "2026-02-10T00:00:00Z", "2026-04-10T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-04")
        # Feb: 9/28 * 2800 = 900. Mar: 0. Apr: 21/30 * 2800 = 1960.
        self.assertEqual(
            pick(rows, "month", "recurring_cents", "ending_mrr_cents", "active_customers", "new_customers", "returning_customers", "churned_customers"),
            [
                ("2026-01", 2800, 2800, 1, 1, 0, 0),
                ("2026-02", 900, 0, 0, 0, 0, 0),
                ("2026-03", 0, 0, 0, 0, 0, 0),
                ("2026-04", 1960, 2800, 1, 0, 0, 0),
            ],
        )

    def test_pause_churn_threshold_and_never_active_pause(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_customer(conn, 3, "ap")
        add_plan(conn, "p", 1000)

        # Customer 1: active Jan, paused Feb (1), Mar (2), Apr (3 -> churn), May (4 -> 0), resumes Jun 5 -> returning.
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p", "2026-01-01T00:00:00Z")
        add_pause(conn, 1, 1, "2026-02-01T00:00:00Z", "2026-06-05T00:00:00Z")

        # Customer 2: pause started before start_month (Nov 2025 = 1, Dec 2025 = 2, Jan 2026 = 3 -> churn in Jan).
        add_sub(conn, 2, 2, "2025-10-01T00:00:00Z", canceled_at="2026-02-15T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p", "2025-10-01T00:00:00Z")
        add_pause(conn, 2, 2, "2025-11-01T00:00:00Z")

        # Customer 3: active Jan, paused Feb (1), canceled Mar 15 -> churn in Mar (not Feb).
        add_sub(conn, 3, 3, "2026-01-01T00:00:00Z", canceled_at="2026-03-15T00:00:00Z")
        add_sub_plan(conn, 3, 3, "p", "2026-01-01T00:00:00Z")
        add_pause(conn, 3, 3, "2026-02-01T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-06")
        eu = [r for r in rows if r.region == "eu"]
        self.assertEqual(
            pick(eu, "month", "active_customers", "new_customers", "returning_customers", "churned_customers"),
            [
                ("2026-01", 1, 1, 0, 0),
                ("2026-02", 0, 0, 0, 0),
                ("2026-03", 0, 0, 0, 0),
                ("2026-04", 0, 0, 0, 1),
                ("2026-05", 0, 0, 0, 0),
                ("2026-06", 1, 0, 1, 0),
            ],
        )
        us = [r for r in rows if r.region == "us"]
        # Churned in Jan on 3rd paused month-end; canceling in Feb does NOT churn again.
        self.assertEqual(pick(us, "month", "churned_customers")[:3], [("2026-01", 1), ("2026-02", 0), ("2026-03", 0)])
        ap = [r for r in rows if r.region == "ap"]
        self.assertEqual(pick(ap, "month", "churned_customers")[:4], [("2026-01", 0), ("2026-02", 0), ("2026-03", 1), ("2026-04", 0)])

        # Pause before the customer has ever been active at a month-end never churns.
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_plan(conn, "p", 3100)

        # Customer 1 starts Jan 5, pauses Jan 20 (15 billable days = 1500), stays paused 3+ month-ends, cancels Apr 10.
        add_sub(conn, 1, 1, "2026-01-05T00:00:00Z", canceled_at="2026-04-10T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p", "2026-01-05T00:00:00Z")
        add_pause(conn, 1, 1, "2026-01-20T00:00:00Z")

        # Customer 2 starts Jan 5, pauses Jan 20, resumes Feb 10 -> new in Feb (not returning).
        add_sub(conn, 2, 2, "2026-01-05T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p", "2026-01-05T00:00:00Z")
        add_pause(conn, 2, 2, "2026-01-20T00:00:00Z", "2026-02-10T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-04")
        eu = [r for r in rows if r.region == "eu"]
        self.assertEqual(eu[0].recurring_cents, 1500)
        self.assertEqual(pick(eu, "active_customers", "new_customers", "returning_customers", "churned_customers"), [(0, 0, 0, 0)] * 4)

        us = [r for r in rows if r.region == "us"]
        self.assertEqual(
            pick(us, "month", "active_customers", "new_customers", "returning_customers", "churned_customers")[:2],
            [("2026-01", 0, 0, 0, 0), ("2026-02", 1, 1, 0, 0)],
        )

    def test_returning_customers_history_and_trial_only(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "eu")
        add_customer(conn, 3, "eu")
        add_customer(conn, 4, "us")
        add_plan(conn, "p", 2800)

        # Customer 1: active 2025-10, canceled 2025-11-15, returns 2026-01-10 -> returning in 2026-01.
        add_sub(conn, 1, 1, "2025-10-01T00:00:00Z", canceled_at="2025-11-15T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p", "2025-10-01T00:00:00Z")
        add_sub(conn, 2, 1, "2026-01-10T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p", "2026-01-10T00:00:00Z")

        # Customer 2: active 2025-12, canceled 2026-01-10 -> churned in 2026-01.
        add_sub(conn, 3, 2, "2025-12-01T00:00:00Z", canceled_at="2026-01-10T00:00:00Z")
        add_sub_plan(conn, 3, 3, "p", "2025-12-01T00:00:00Z")

        # Customer 3: only a canceled trial in 2025-12, starts paid in 2026-01 -> new (not returning).
        add_sub(conn, 4, 3, "2025-12-01T00:00:00Z", trial_ends_at="2025-12-20T00:00:00Z", canceled_at="2025-12-15T00:00:00Z")
        add_sub_plan(conn, 4, 4, "p", "2025-12-01T00:00:00Z")
        add_sub(conn, 5, 3, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 5, 5, "p", "2026-01-01T00:00:00Z")

        # Customer 4: active 2026-01, cancels Feb 5, starts new sub Feb 20 -> active at end of Feb (no churn/return).
        # Feb billable: Feb 1..4 (4 days) + Feb 20..28 (9 days) = 13 days * 100 = 1300.
        add_sub(conn, 6, 4, "2026-01-01T00:00:00Z", canceled_at="2026-02-05T00:00:00Z")
        add_sub_plan(conn, 6, 6, "p", "2026-01-01T00:00:00Z")
        add_sub(conn, 7, 4, "2026-02-20T00:00:00Z")
        add_sub_plan(conn, 7, 7, "p", "2026-02-20T00:00:00Z")

        jan_eu = [r for r in recurring_revenue(conn, "2026-01", "2026-01") if r.region == "eu"][0]
        self.assertEqual((jan_eu.active_customers, jan_eu.new_customers, jan_eu.returning_customers, jan_eu.churned_customers), (2, 1, 1, 1))

        feb_us = [r for r in recurring_revenue(conn, "2026-02", "2026-02") if r.region == "us"][0]
        self.assertEqual(feb_us.recurring_cents, 1300)
        self.assertEqual((feb_us.active_customers, feb_us.returning_customers, feb_us.churned_customers), (1, 0, 0))

    def test_multiple_subscriptions_and_free_tier_downgrade(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_customer(conn, 3, "ap")
        add_plan(conn, "paid", 1000)
        add_plan(conn, "free", 0)

        # Customer 1: two paid subs, cancels one in Feb, adds another in Mar -> stays active throughout.
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z", canceled_at="2026-02-10T00:00:00Z")
        add_sub_plan(conn, 1, 1, "paid", "2026-01-01T00:00:00Z")
        add_sub(conn, 2, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "paid", "2026-01-01T00:00:00Z")
        add_sub(conn, 3, 1, "2026-03-01T00:00:00Z")
        add_sub_plan(conn, 3, 3, "paid", "2026-03-01T00:00:00Z")

        # Customer 2: sub 4 active Jan, paused Feb onward; sub 5 active Mar only -> resets pause streak!
        # Apr=1, May=2, Jun=3 -> churns in Jun (not Apr).
        add_sub(conn, 4, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 4, 4, "paid", "2026-01-01T00:00:00Z")
        add_pause(conn, 1, 4, "2026-02-01T00:00:00Z")
        add_sub(conn, 5, 2, "2026-03-01T00:00:00Z", canceled_at="2026-04-10T00:00:00Z")
        add_sub_plan(conn, 5, 5, "paid", "2026-03-01T00:00:00Z")

        # Customer 3: downgrades to free plan in Feb -> churns in Feb; upgrades back in Mar -> returns.
        add_sub(conn, 6, 3, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 6, 6, "paid", "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 7, 6, "free", "2026-02-15T00:00:00Z")
        add_sub_plan(conn, 8, 6, "paid", "2026-03-10T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-06")
        eu = [r for r in rows if r.region == "eu"][:3]
        self.assertEqual(
            pick(eu, "active_customers", "new_customers", "returning_customers", "churned_customers"),
            [(1, 1, 0, 0), (1, 0, 0, 0), (1, 0, 0, 0)],
        )
        us = [r for r in rows if r.region == "us"]
        self.assertEqual(
            pick(us, "month", "active_customers", "returning_customers", "churned_customers"),
            [
                ("2026-01", 1, 0, 0),
                ("2026-02", 0, 0, 0),
                ("2026-03", 1, 0, 0),
                ("2026-04", 0, 0, 0),
                ("2026-05", 0, 0, 0),
                ("2026-06", 0, 0, 1),
            ],
        )
        ap = [r for r in rows if r.region == "ap"][:3]
        self.assertEqual(
            pick(ap, "active_customers", "new_customers", "returning_customers", "churned_customers"),
            [(1, 1, 0, 0), (0, 0, 0, 1), (1, 0, 1, 0)],
        )


    def test_billing_vs_customer_pause_rules(self):
        conn = make_db()
        for cid, reg in ((1, "eu"), (2, "us"), (3, "ap"), (4, "ca"), (5, "uk")):
            add_customer(conn, cid, reg)
        add_plan(conn, "p31", 3100)
        add_plan(conn, "zzz", 1000, currency="ZZZ")

        # 1. Billing pause overlaps customer pause and does NOT consume pause_days_per_year (5).
        # Jan 1..10 billing paused, Jan 11..15 customer paused (5 spent), Jan 16..31 billable (16d = 1600).
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z", pause_days_per_year=5)
        add_sub_plan(conn, 1, 1, "p31", "2026-01-01T00:00:00Z")
        add_pause(conn, 1, 1, "2026-01-01T00:00:00Z", "2026-01-20T00:00:00Z", kind="customer")
        add_pause(conn, 2, 1, "2026-01-01T00:00:00Z", "2026-01-11T00:00:00Z", kind="billing")

        # 2. Billing pause pauses a ZZZ sub even with pause_days_per_year = 0 -> no MissingRateError.
        add_sub(conn, 2, 2, "2026-01-01T00:00:00Z", canceled_at="2026-02-01T00:00:00Z", pause_days_per_year=0)
        add_sub_plan(conn, 2, 2, "zzz", "2026-01-01T00:00:00Z")
        add_pause(conn, 3, 2, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z", kind="billing")

        # 3. Customer pause Feb (streak 1) -> billing pause Mar (streak 2 >= 2 -> churns in Mar).
        add_sub(conn, 3, 3, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 3, 3, "p31", "2026-01-01T00:00:00Z")
        add_pause(conn, 4, 3, "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z", kind="customer")
        add_pause(conn, 5, 3, "2026-03-01T00:00:00Z", "2026-04-01T00:00:00Z", kind="billing")

        # 4. Billing pause Feb (streak 1) -> customer pause Mar (streak 2 < 3 -> stays) -> Apr (streak 3 -> churns).
        add_sub(conn, 4, 4, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 4, 4, "p31", "2026-01-01T00:00:00Z")
        add_pause(conn, 6, 4, "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z", kind="billing")
        add_pause(conn, 7, 4, "2026-03-01T00:00:00Z", "2026-05-01T00:00:00Z", kind="customer")

        # 5. Two subs: one billing paused, one customer paused -> threshold stays 3 (no churn in Mar).
        add_sub(conn, 5, 5, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 5, 5, "p31", "2026-01-01T00:00:00Z")
        add_pause(conn, 8, 5, "2026-02-01T00:00:00Z", "2026-04-01T00:00:00Z", kind="billing")
        add_sub(conn, 6, 5, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 6, 6, "p31", "2026-01-01T00:00:00Z")
        add_pause(conn, 9, 6, "2026-02-01T00:00:00Z", "2026-04-01T00:00:00Z", kind="customer")

        rows = recurring_revenue(conn, "2026-01", "2026-04")
        by = {(r.month, r.region): r for r in rows}
        self.assertEqual(by[("2026-01", "eu")].recurring_cents, 1600)
        self.assertEqual(by[("2026-01", "us")].recurring_cents, 0)
        self.assertEqual([by[(m, "ap")].churned_customers for m in ("2026-02", "2026-03", "2026-04")], [0, 1, 0])
        self.assertEqual([by[(m, "ca")].churned_customers for m in ("2026-02", "2026-03", "2026-04")], [0, 0, 1])
        self.assertEqual([by[(m, "uk")].churned_customers for m in ("2026-02", "2026-03")], [0, 0])

        c2 = make_db()
        for cid, reg in ((1, "eu"), (2, "us"), (3, "ap"), (4, "ca")):
            add_customer(c2, cid, reg)
        add_plan(c2, "p31", 3100)

        # 6. Single sub with overlapping billing + customer pauses on Feb 28 and Mar 31 ->
        # billing takes precedence (threshold 2), so churns in Mar.
        add_sub(c2, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 1, 1, "p31", "2026-01-01T00:00:00Z")
        add_pause(c2, 1, 1, "2026-02-01T00:00:00Z", "2026-04-01T00:00:00Z", kind="billing")
        add_pause(c2, 2, 1, "2026-02-01T00:00:00Z", "2026-04-01T00:00:00Z", kind="customer")

        # 7. Streak 2 customer-paused (Feb, Mar) -> 3rd month-end billing-paused (Apr): 3 >= 2 -> churns in Apr.
        add_sub(c2, 2, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 2, 2, "p31", "2026-01-01T00:00:00Z")
        add_pause(c2, 3, 2, "2026-02-01T00:00:00Z", "2026-04-01T00:00:00Z", kind="customer")
        add_pause(c2, 4, 2, "2026-04-01T00:00:00Z", "2026-05-01T00:00:00Z", kind="billing")

        # 8. Billing pause overlapping a 100% max_used_days discount: net_list_cents == 0 is not pause-eligible,
        # so Jan 1..5 consume all 5 discount days, Jan 6..10 are billing paused, Jan 11..31 are billable (2100).
        add_sub(c2, 3, 3, "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 3, 3, "p31", "2026-01-01T00:00:00Z")
        add_discount(c2, 1, 3, "percent", 10000, "2026-01-01T00:00:00Z", max_used_days=5)
        add_pause(c2, 5, 3, "2026-01-01T00:00:00Z", "2026-01-11T00:00:00Z", kind="billing")

        # 9. 100%-discounted sub with an overlapping customer pause on E(Feb): inactive, so churns in Feb.
        add_sub(c2, 4, 4, "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 4, 4, "p31", "2026-01-01T00:00:00Z")
        add_discount(c2, 2, 4, "percent", 10000, "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z")
        add_pause(c2, 6, 4, "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z", kind="customer")

        by2 = {(r.month, r.region): r for r in recurring_revenue(c2, "2026-01", "2026-04")}
        self.assertEqual([by2[(m, "eu")].churned_customers for m in ("2026-02", "2026-03", "2026-04")], [0, 1, 0])
        self.assertEqual([by2[(m, "us")].churned_customers for m in ("2026-02", "2026-03", "2026-04")], [0, 0, 1])
        self.assertEqual(by2[("2026-01", "ap")].recurring_cents, 2100)
        self.assertEqual([by2[(m, "ca")].churned_customers for m in ("2026-02", "2026-03")], [1, 0])

    def test_annual_pause_day_allowance(self):
        # 1. Trial and overlapping pauses + pre-window exhaustion + local Jan 1 reset (+330 offset).
        conn = make_db()
        add_customer(conn, 1, "eu", offset=330)
        add_plan(conn, "p31", 3100)  # 100/day in 31-day month
        add_plan(conn, "p28", 2800)  # 100/day in 28-day Feb
        # Local 2026-01-01 = 2025-12-31T18:30:00Z, trial ends local 2026-01-05 = 2026-01-04T18:30:00Z.
        add_sub(
            conn, 1, 1, "2025-12-31T18:30:00Z",
            trial_ends_at="2026-01-04T18:30:00Z",
            pause_days_per_year=15,
        )
        add_sub_plan(conn, 1, 1, "p31", "2025-12-31T18:30:00Z")
        add_sub_plan(conn, 2, 1, "p28", "2026-01-31T18:30:00Z")  # local 2026-02-01
        add_sub_plan(conn, 3, 1, "p31", "2026-12-31T18:30:00Z")  # local 2027-01-01
        # Pause local Jan 3..25 overlapped by Jan 10..20.
        # Jan 3..4 are trial (do not spend allowance); Jan 5..19 spend 15 days; Jan 20..31 billable (12 days).
        add_pause(conn, 1, 1, "2026-01-02T18:30:00Z", "2026-01-24T18:30:00Z")
        add_pause(conn, 2, 1, "2026-01-09T18:30:00Z", "2026-01-19T18:30:00Z")
        # Pause local Feb 1..10: 2026 allowance already spent -> all 28 days of Feb are billable.
        add_pause(conn, 3, 1, "2026-01-31T18:30:00Z", "2026-02-09T18:30:00Z")
        # Pause local 2026-12-31..2027-01-20: Dec 31 is billable (2026 spent); Jan 1..15 paused (2027 reset); Jan 16..31 billable (16 days).
        add_pause(conn, 4, 1, "2026-12-30T18:30:00Z", "2027-01-19T18:30:00Z")

        self.assertEqual(recurring_revenue(conn, "2026-01", "2026-01")[0].recurring_cents, 1200)
        self.assertEqual(recurring_revenue(conn, "2026-02", "2026-02")[0].recurring_cents, 2800)
        self.assertEqual(recurring_revenue(conn, "2026-12", "2026-12")[0].recurring_cents, 2800)
        self.assertEqual(recurring_revenue(conn, "2027-01", "2027-01")[0].recurring_cents, 1600)

        # 2. 100%-discounted days do not spend allowance; region transfer does not reset it; cap=0 never pauses.
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_customer(c2, 2, "us")
        add_plan(c2, "p31", 3100)
        add_sub(c2, 1, 1, "2026-01-01T00:00:00Z", pause_days_per_year=10)
        add_sub_plan(c2, 1, 1, "p31", "2026-01-01T00:00:00Z")
        add_discount(c2, 1, 1, "percent", 10000, "2026-01-01T00:00:00Z", "2026-01-06T00:00:00Z")
        add_transfer(c2, 1, 1, "us", "2026-01-16T00:00:00Z")
        # Pause Jan 1..25: Jan 1..5 are 100% discounted (0 spent), Jan 6..15 paused (10 spent),
        # move to us on Jan 16 does NOT reset -> Jan 16..31 billable (16 days = 1600 in us, 0 in eu).
        add_pause(c2, 1, 1, "2026-01-01T00:00:00Z", "2026-01-26T00:00:00Z")
        # Customer 2: pause_days_per_year = 0 -> never paused (3100 in us).
        add_sub(c2, 2, 2, "2026-01-01T00:00:00Z", pause_days_per_year=0)
        add_sub_plan(c2, 2, 2, "p31", "2026-01-01T00:00:00Z")
        add_pause(c2, 2, 2, "2026-01-01T00:00:00Z")

        rows = recurring_revenue(c2, "2026-01", "2026-01")
        self.assertEqual(pick(rows, "region", "recurring_cents", "active_customers"), [("eu", 0, 0), ("us", 1600 + 3100, 2)])

        # 3. Exhausting allowance before E(m) flips sub back to active, breaking pause streak.
        c3 = make_db()
        add_customer(c3, 1, "eu")
        add_plan(c3, "p", 3100)
        add_sub(c3, 1, 1, "2026-01-01T00:00:00Z", pause_days_per_year=45)
        add_sub_plan(c3, 1, 1, "p", "2026-01-01T00:00:00Z")
        add_pause(c3, 1, 1, "2026-02-01T00:00:00Z")
        # Feb: 28 paused (streak 1). Mar: 17 paused (hits 45), Mar 18..31 billable (14 days = 1400, active!).
        r3 = recurring_revenue(c3, "2026-01", "2026-03")
        self.assertEqual(
            pick(r3, "month", "recurring_cents", "ending_mrr_cents", "active_customers", "returning_customers", "churned_customers"),
            [
                ("2026-01", 3100, 3100, 1, 0, 0),
                ("2026-02", 0, 0, 0, 0, 0),
                ("2026-03", 1400, 3100, 1, 0, 0),
            ],
        )

        # 4. Exhausted allowance turns a missing-rate sub billable in range -> raises MissingRateError.
        c4 = make_db()
        add_customer(c4, 1, "eu")
        add_plan(c4, "zzz", 1000, currency="ZZZ")
        add_sub(c4, 1, 1, "2026-01-01T00:00:00Z", pause_days_per_year=20)
        add_sub_plan(c4, 1, 1, "zzz", "2026-01-01T00:00:00Z")
        add_pause(c4, 1, 1, "2026-01-01T00:00:00Z")
        with self.assertRaises(MissingRateError) as ctx:
            recurring_revenue(c4, "2026-01", "2026-01")
        self.assertEqual((ctx.exception.currency, ctx.exception.day), ("ZZZ", "2026-01-01"))


class CurrencyAndRefundTests(_DbTestCase):
    def test_fx_rate_uses_newest_rate_up_to_local_effective_day(self):
        conn = make_db()
        add_customer(conn, 1, "east", offset=420)  # UTC+07:00
        add_plan(conn, "eur1000", 1000, currency="EUR")
        add_plan(conn, "eur1001", 1001, currency="EUR")
        add_rate(conn, "EUR", "2026-01-01", 1_000_000)
        add_rate(conn, "EUR", "2026-01-15", 2_000_000)
        add_rate(conn, "EUR", "2026-01-25", 3_000_000)
        add_rate(conn, "GBP", "2026-01-14", 333_500)
        add_plan(conn, "gbp1000", 1000, currency="GBP")

        # Sub 1: effective_at 2026-01-14T16:59:59Z -> local 2026-01-14 -> rate 1.0 -> 1000 USD.
        # Later rate on Jan 25 does NOT alter this row in Feb.
        add_sub(conn, 1, 1, "2026-01-14T16:59:59Z", canceled_at="2026-03-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "eur1000", "2026-01-14T16:59:59Z")

        # Sub 2: effective_at 2026-01-14T17:00:00Z -> local 2026-01-15 -> rate 2.0 -> 2000 USD.
        # Upgraded on local 2026-02-01 -> picks up Jan 25 rate 3.0 -> 3000 USD.
        add_sub(conn, 2, 1, "2026-01-14T17:00:00Z")
        add_sub_plan(conn, 2, 2, "eur1000", "2026-01-14T17:00:00Z")
        add_sub_plan(conn, 3, 2, "eur1000", "2026-01-31T17:00:00Z")

        # Sub 3: created during trial on Jan 1, trial ends Feb 1 -> still locks to Jan 1 rate (1.0), not Feb 1 (3.0).
        add_sub(conn, 3, 1, "2026-01-01T00:00:00Z", trial_ends_at="2026-01-31T17:00:00Z")
        add_sub_plan(conn, 4, 3, "eur1001", "2026-01-01T00:00:00Z")  # 1001 USD in Feb

        # Sub 4: price_cents * seats multiplied BEFORE converting (3000 * 333500 / 1e6 = 1000.5 -> 1001, not 334*3=1002).
        add_sub(conn, 4, 1, "2026-01-31T17:00:00Z")
        add_sub_plan(conn, 5, 4, "gbp1000", "2026-01-31T17:00:00Z", seats=3)

        feb = recurring_revenue(conn, "2026-02", "2026-02")[0]
        self.assertEqual(feb.recurring_cents, 1000 + 3000 + 1001 + 1001)
        jan = recurring_revenue(conn, "2026-01", "2026-01")[0]
        # Sub 1: 18/31 * 1000 = 580.64 -> 581. Sub 2: 17/31 * 2000 = 1096.77 -> 1097.
        self.assertEqual(jan.recurring_cents, 581 + 1097)

    def test_refunds_use_invoice_rate_local_month_and_ignore_void_and_setup(self):
        conn = make_db()
        add_customer(conn, 1, "west", offset=-60)  # UTC-01:00
        add_plan(conn, "p", 1000)
        add_rate(conn, "EUR", "2025-12-01", 500_000)
        add_rate(conn, "EUR", "2026-01-01", 2_000_000)

        # Canceled before report starts; still receives refunds.
        add_sub(conn, 1, 1, "2025-12-01T01:00:00Z", canceled_at="2026-01-01T01:00:00Z")
        add_sub_plan(conn, 1, 1, "p", "2025-12-01T01:00:00Z")
        add_invoice(conn, 1, 1, 1000, "2025-12-10T12:00:00Z", currency="EUR")
        # Two partial refunds of 101 EUR cents at 0.5 -> 50.5 -> 51 each (sum 102, not 101).
        # 2026-02-01T00:30:00Z is local 2026-01-31 -> counts in Jan.
        add_refund(conn, 1, 1, 101, "2026-01-15T12:00:00Z")
        add_refund(conn, 2, 1, 101, "2026-02-01T00:30:00Z")
        # 2026-02-01T01:00:00Z is local 2026-02-01 -> counts in Feb.
        add_refund(conn, 3, 1, 100, "2026-02-01T01:00:00Z")

        # Voided later -> ignored.
        add_invoice(conn, 2, 1, 1000, "2025-12-10T12:00:00Z", currency="EUR", voided_at="2026-03-01T00:00:00Z")
        add_refund(conn, 4, 2, 500, "2026-01-20T00:00:00Z")

        # Setup invoice -> ignored.
        add_invoice(conn, 3, 1, 1000, "2025-12-10T12:00:00Z", currency="EUR", kind="setup")
        add_refund(conn, 5, 3, 500, "2026-01-20T00:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-02")
        self.assertEqual(
            pick(rows, "month", "recurring_cents", "refund_cents", "net_cents", "active_customers"),
            [
                ("2026-01", 0, 102, -102, 0),
                ("2026-02", 0, 50, -50, 0),
            ],
        )

        # Active customer receiving a full refund stays active, new, and keeps recurring/ending MRR.
        add_customer(conn, 2, "eu")
        add_sub(conn, 2, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p", "2026-01-01T00:00:00Z")
        add_invoice(conn, 4, 2, 1000, "2026-01-01T00:00:00Z")
        add_refund(conn, 6, 4, 1000, "2026-01-10T00:00:00Z")
        jan_eu = [r for r in recurring_revenue(conn, "2026-01", "2026-01") if r.region == "eu"][0]
        self.assertEqual(
            jan_eu,
            MonthRow("2026-01", "eu", 1000, 1000, 0, 1000, 1, 1, 0, 0),
        )

    def test_missing_rate_raises_only_when_needed(self):
        # 1. Active plan row in range missing rate -> raises with local effective_at day.
        c1 = make_db()
        add_customer(c1, 1, "east", offset=420)
        add_plan(c1, "eur", 1000, currency="EUR")
        add_rate(c1, "EUR", "2026-01-16", 1_000_000)
        add_sub(c1, 1, 1, "2026-01-14T17:00:00Z")  # local 2026-01-15
        add_sub_plan(c1, 1, 1, "eur", "2026-01-14T17:00:00Z")
        with self.assertRaises(MissingRateError) as ctx1:
            recurring_revenue(c1, "2026-01", "2026-01")
        self.assertEqual((ctx1.exception.currency, ctx1.exception.day), ("EUR", "2026-01-15"))

        # 2. Refund in range whose invoice lacks rate on issued_at (even if rate exists on refunded_at).
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_plan(c2, "usd", 1000)
        add_rate(c2, "GBP", "2026-01-01", 1_200_000)
        add_sub(c2, 1, 1, "2025-12-01T00:00:00Z")
        add_sub_plan(c2, 1, 1, "usd", "2025-12-01T00:00:00Z")
        add_invoice(c2, 1, 1, 500, "2025-12-10T00:00:00Z", currency="GBP")
        add_refund(c2, 1, 1, 100, "2026-01-15T00:00:00Z")
        with self.assertRaises(MissingRateError) as ctx2:
            recurring_revenue(c2, "2026-01", "2026-01")
        self.assertEqual((ctx2.exception.currency, ctx2.exception.day), ("GBP", "2025-12-10"))

        # 3. Missing rates outside scope MUST NOT raise, and bogus USD row is ignored.
        c3 = make_db()
        add_customer(c3, 1, "eu")
        add_customer(c3, 2, "eu")
        add_rate(c3, "USD", "2026-01-01", 9_999_999)
        add_plan(c3, "usd", 1000, currency="USD")
        add_plan(c3, "zzz", 1000, currency="ZZZ")
        add_plan(c3, "zzz0", 0, currency="ZZZ")

        # Ended before start_month (still determines churn in Jan!).
        add_sub(c3, 1, 1, "2025-12-01T00:00:00Z", canceled_at="2026-01-01T00:00:00Z")
        add_sub_plan(c3, 1, 1, "zzz", "2025-12-01T00:00:00Z")
        # Paused for all of Jan.
        add_sub(c3, 2, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(c3, 2, 2, "zzz", "2026-01-01T00:00:00Z")
        add_pause(c3, 1, 2, "2026-01-01T00:00:00Z")
        # In trial for all of Jan.
        add_sub(c3, 3, 2, "2026-01-01T00:00:00Z", trial_ends_at="2026-02-01T00:00:00Z")
        add_sub_plan(c3, 3, 3, "zzz", "2026-01-01T00:00:00Z")
        # Shadowed on the same local day by USD plan.
        add_sub(c3, 4, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(c3, 4, 4, "zzz", "2026-01-01T08:00:00Z")
        add_sub_plan(c3, 5, 4, "usd", "2026-01-01T12:00:00Z")
        # Zero-price and zero-seat ZZZ rows.
        add_sub(c3, 5, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(c3, 6, 5, "zzz0", "2026-01-01T00:00:00Z")
        add_sub_plan(c3, 7, 5, "zzz", "2026-01-10T00:00:00Z", seats=0)
        # Voided, setup, out-of-range, and zero-amount refunds on ZZZ invoices.
        add_invoice(c3, 1, 4, 500, "2026-01-01T00:00:00Z", currency="ZZZ", voided_at="2026-01-02T00:00:00Z")
        add_refund(c3, 1, 1, 100, "2026-01-05T00:00:00Z")
        add_invoice(c3, 2, 4, 500, "2026-01-01T00:00:00Z", currency="ZZZ", kind="setup")
        add_refund(c3, 2, 2, 100, "2026-01-05T00:00:00Z")
        add_invoice(c3, 3, 4, 500, "2025-12-01T00:00:00Z", currency="ZZZ")
        add_refund(c3, 3, 3, 100, "2025-12-15T00:00:00Z")
        add_refund(c3, 4, 3, 0, "2026-01-15T00:00:00Z")

        row = recurring_revenue(c3, "2026-01", "2026-01")[0]
        self.assertEqual((row.recurring_cents, row.refund_cents, row.active_customers, row.churned_customers), (1000, 0, 1, 1))


    def test_refund_cap_and_event_ordered_reversals(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "eu")
        add_plan(conn, "p", 1000)
        add_rate(conn, "EUR", "2025-12-01", 500_000)
        # Customer 1 moves eu -> us after invoice is issued; refunds & reversals stay in eu.
        add_transfer(conn, 1, 1, "us", "2026-01-01T00:00:00Z")
        add_sub(conn, 1, 1, "2025-12-01T00:00:00Z", canceled_at="2026-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p", "2025-12-01T00:00:00Z")
        add_invoice(conn, 1, 1, 1000, "2025-12-01T00:00:00Z", currency="EUR")
        # rf1: 600 in Dec (accepted 600, rem 400), reversed Feb 5 -> -300 USD in Feb.
        add_refund(conn, 1, 1, 600, "2025-12-15T00:00:00Z", reversed_at="2026-02-05T12:00:00Z")
        # rf2: 500 on Jan 10 (capped to 400, rem 0 -> +200 USD), reversed Jan 20 12:00 -> restores 400 (-200 USD).
        add_refund(conn, 2, 1, 500, "2026-01-10T00:00:00Z", reversed_at="2026-01-20T12:00:00Z")
        # rf3: 300 on Jan 15 (capped to 0 -> 0 USD); rf2's later reversal does NOT un-cap rf3.
        add_refund(conn, 3, 1, 300, "2026-01-15T00:00:00Z")
        # rf4: 450 at exact same timestamp as rf2's reversal -> reversal runs first, accepts 400 (+200 USD).
        add_refund(conn, 4, 1, 450, "2026-01-20T12:00:00Z")
        # Jan eu refunds = +200 - 200 + 200 = 200. Feb eu refunds = -300.

        # Same-timestamp tie between two refunds broken by lowest id (10 gets 101 -> 51, 11 gets 49 -> 25).
        # Reverse 11 in Feb -> -25 (proves 11 got 49, not 101).
        add_sub(conn, 2, 2, "2025-12-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p", "2025-12-01T00:00:00Z")
        add_invoice(conn, 2, 2, 150, "2025-12-01T00:00:00Z", currency="EUR")
        add_refund(conn, 10, 2, 101, "2026-01-05T00:00:00Z")
        add_refund(conn, 11, 2, 101, "2026-01-05T00:00:00Z", reversed_at="2026-02-10T00:00:00Z")

        # Half-up reversal symmetry: 101 EUR -> +51 in Jan, -51 in Feb.
        add_invoice(conn, 3, 2, 101, "2025-12-01T00:00:00Z", currency="EUR")
        add_refund(conn, 12, 3, 101, "2026-01-08T00:00:00Z", reversed_at="2026-02-08T00:00:00Z")

        # ZZZ invoice completely exhausted before Jan -> capped-to-0 refund and its reversal need no rate.
        add_invoice(conn, 4, 2, 1000, "2025-12-01T00:00:00Z", currency="ZZZ")
        add_refund(conn, 13, 4, 1000, "2025-12-10T00:00:00Z")
        add_refund(conn, 14, 4, 200, "2026-01-12T00:00:00Z", reversed_at="2026-01-13T00:00:00Z")

        # Same-day UTC ordering: morning refund (08:00Z) runs before afternoon reversal (12:00Z) -> capped to 0
        # (sorting by day instead of UTC timestamp would let the reversal free cap and add +50 USD).
        add_invoice(conn, 5, 2, 100, "2025-12-01T00:00:00Z", currency="EUR")
        add_refund(conn, 15, 5, 100, "2026-01-19T12:00:00Z", reversed_at="2026-01-20T12:00:00Z")
        add_refund(conn, 16, 5, 100, "2026-01-20T08:00:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-02")
        self.assertEqual(
            pick(rows, "month", "region", "refund_cents", "net_cents"),
            [
                ("2026-01", "eu", 200 + 51 + 25 + 51, 1000 - (200 + 51 + 25 + 51)),
                ("2026-01", "us", 0, 0),
                ("2026-02", "eu", -300 - 25 - 51, 1000 - (-300 - 25 - 51)),
                ("2026-02", "us", 0, 0),
            ],
        )

        # Reversal in Jan of a Dec-accepted ZZZ refund DOES require the invoice's issued_at rate.
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_plan(c2, "p", 1000)
        add_sub(c2, 1, 1, "2025-12-01T00:00:00Z")
        add_sub_plan(c2, 1, 1, "p", "2025-12-01T00:00:00Z")
        add_invoice(c2, 1, 1, 500, "2025-12-01T00:00:00Z", currency="ZZZ")
        add_refund(c2, 1, 1, 100, "2025-12-10T00:00:00Z", reversed_at="2026-01-05T00:00:00Z")
        with self.assertRaises(MissingRateError) as ctx:
            recurring_revenue(c2, "2026-01", "2026-01")
        self.assertEqual((ctx.exception.currency, ctx.exception.day), ("ZZZ", "2025-12-01"))

        # Same-month accepted refund and reversal on a ZZZ invoice still require FX (even though they net to 0).
        c3 = make_db()
        add_customer(c3, 1, "eu")
        add_plan(c3, "p", 1000)
        add_sub(c3, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(c3, 1, 1, "p", "2026-01-01T00:00:00Z")
        add_invoice(c3, 1, 1, 500, "2026-01-01T00:00:00Z", currency="ZZZ")
        add_refund(c3, 1, 1, 100, "2026-01-10T00:00:00Z", reversed_at="2026-01-20T00:00:00Z")
        with self.assertRaises(MissingRateError) as ctx3:
            recurring_revenue(c3, "2026-01", "2026-01")
        self.assertEqual((ctx3.exception.currency, ctx3.exception.day), ("ZZZ", "2026-01-01"))


class RegionAndDiscountTests(_DbTestCase):
    def test_region_transfers_split_revenue_and_keep_history(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "eu", offset=330)
        add_customer(conn, 3, "eu", internal=1)
        add_plan(conn, "y10000", 10000, interval="year")
        add_plan(conn, "p", 1000)

        # Internal customer transfer to 'lab' must not appear.
        add_transfer(conn, 1, 3, "lab", "2026-01-10T00:00:00Z")
        # Customer 1: same local day transfer 'ap' (earlier timestamp, higher id) and 'uk' (same timestamp,
        # lower id) are both shadowed by 'us' (id 10) on Feb 15 -> only 'us' appears.
        add_transfer(conn, 20, 1, "ap", "2026-02-15T09:00:00Z")
        add_transfer(conn, 10, 1, "us", "2026-02-15T14:00:00Z")
        add_transfer(conn, 3, 1, "uk", "2026-02-15T14:00:00Z")
        # No-op transfer us -> us on Mar 10 does not split Mar.
        add_transfer(conn, 4, 1, "us", "2026-03-10T00:00:00Z")
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z", canceled_at="2027-01-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "y10000", "2026-01-01T00:00:00Z")

        # Customer 2 (+05:30): active Dec, paused Jan 1 onward.
        # Transfer at 2026-02-28T18:30:00Z -> local 2026-03-01 (still eu on Feb 28, us on Mar 31).
        # Pause streak: Jan(1, eu), Feb(2, eu), Mar(3, us) -> churns in us in Mar!
        add_sub(conn, 2, 2, "2025-12-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p", "2025-12-01T00:00:00Z")
        add_pause(conn, 1, 2, "2025-12-31T18:30:00Z")
        add_transfer(conn, 5, 2, "us", "2026-02-28T18:30:00Z")

        rows = recurring_revenue(conn, "2026-01", "2026-12")
        self.assertEqual(sorted({r.region for r in rows}), ["eu", "us"])
        first_three = [r for r in rows if r.month <= "2026-03"]
        # Feb: cum(Jan)=833.33->833; (Feb,eu) 14/28 -> 1250->1250 (417); (Feb,us) 14/28 -> 1666.67->1667 (417).
        self.assertEqual(
            pick(first_three, "month", "region", "recurring_cents", "ending_mrr_cents", "active_customers", "new_customers", "returning_customers", "churned_customers"),
            [
                ("2026-01", "eu", 833, 833, 1, 1, 0, 0),
                ("2026-01", "us", 0, 0, 0, 0, 0, 0),
                ("2026-02", "eu", 417, 0, 0, 0, 0, 0),
                ("2026-02", "us", 417, 833, 1, 0, 0, 0),
                ("2026-03", "eu", 0, 0, 0, 0, 0, 0),
                ("2026-03", "us", 833, 833, 1, 0, 0, 1),
            ],
        )
        self.assertEqual(sum(r.recurring_cents for r in rows), 10000)

        # Shorter window matches Feb split exactly.
        feb_only = recurring_revenue(conn, "2026-02", "2026-02")
        self.assertEqual(pick(feb_only, "region", "recurring_cents"), [("eu", 417), ("us", 417)])

        # Bounce eu -> us -> eu inside one month produces 3 chronological pieces (non-adjacent eu not merged).
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_plan(c2, "p30", 1000)  # Apr: 30 days
        add_sub(c2, 1, 1, "2026-04-01T00:00:00Z")
        add_sub_plan(c2, 1, 1, "p30", "2026-04-01T00:00:00Z")
        add_transfer(c2, 1, 1, "us", "2026-04-11T00:00:00Z")
        add_transfer(c2, 2, 1, "eu", "2026-04-21T00:00:00Z")
        # Future transfer outside end_month still includes 'ca'.
        add_transfer(c2, 3, 1, "ca", "2027-06-01T00:00:00Z")
        apr = recurring_revenue(c2, "2026-04", "2026-04")
        # Piece 1 eu (10d): 333.33->333. Piece 2 us (10d): 666.67->667 (334). Piece 3 eu (10d): 1000->1000 (333).
        self.assertEqual(pick(apr, "region", "recurring_cents"), [("ca", 0), ("eu", 666), ("us", 334)])

    def test_discounts_stacking_rounding_and_zero_price(self):
        conn = make_db()
        add_customer(conn, 1, "eu")
        add_customer(conn, 2, "us")
        add_customer(conn, 3, "ap")
        add_customer(conn, 4, "ca")
        add_customer(conn, 5, "uk")
        add_plan(conn, "p1000", 1000)
        add_plan(conn, "p2001", 2001)
        add_plan(conn, "y12000", 12000, interval="year")
        add_plan(conn, "y10000", 10000, interval="year")
        add_plan(conn, "eur2000", 2000, currency="EUR")
        add_rate(conn, "EUR", "2026-04-01", 500_000)

        # 1. Percent rounding subtracted half-up: 1000 * 125 / 10000 = 12.5 -> 13, leaving 987 (not 988).
        add_sub(conn, 1, 1, "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 1, 1, "p1000", "2026-04-01T00:00:00Z")
        add_discount(conn, 1, 1, "percent", 125, "2026-04-01T00:00:00Z")

        # 2. Best single non-stackable + all stackable; flips on upgrade; fixed not multiplied by seats;
        # FX applied to net_list_cents.
        # Apr 1..15: 2 seats * 1000 = 2000; stackable fixed 100; non-stackable: 20% vs fixed 600.
        #   20% -> 2000 - 400 - 100 = 1500; fixed 600 -> 2000 - 700 = 1300 (wins!).
        # Apr 16..30: 4 seats * 1000 = 4000; stackable fixed 100; non-stackable: 20% vs fixed 600.
        #   20% -> 4000 - 800 - 100 = 3100 (wins!); fixed 600 -> 4000 - 700 = 3300.
        add_sub(conn, 2, 2, "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "p1000", "2026-04-01T00:00:00Z", seats=2)
        add_sub_plan(conn, 3, 2, "p1000", "2026-04-16T00:00:00Z", seats=4)
        add_discount(conn, 2, 2, "fixed", 100, "2026-04-01T00:00:00Z", stackable=1)
        add_discount(conn, 3, 2, "percent", 2000, "2026-04-01T00:00:00Z", stackable=0)
        add_discount(conn, 4, 2, "fixed", 600, "2026-04-01T00:00:00Z", stackable=0)

        # 3. Same plan row discount expiry mid-month sums BEFORE rounding:
        # 2001 - fixed 1000 = 1001 for Apr 1..15 (15d), 2001 for Apr 16..30 (15d) -> 1501 (not 501+1001=1502).
        # Plus EUR fixed discount applied before FX: 2000 EUR - 199 EUR = 1801 EUR * 0.5 = 900.5 -> 901 USD.
        add_sub(conn, 3, 3, "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 4, 3, "p2001", "2026-04-01T00:00:00Z")
        add_discount(conn, 5, 3, "fixed", 1000, "2026-04-01T00:00:00Z", "2026-04-16T00:00:00Z")
        add_sub(conn, 4, 3, "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 5, 4, "eur2000", "2026-04-01T00:00:00Z")
        add_discount(conn, 6, 4, "fixed", 199, "2026-04-01T00:00:00Z")

        # 4. Yearly fixed discount multiplied by 12 beats 10%: 12000 - 150*12 = 10200 vs 12000 - 1200 = 10800.
        # Plus discount ending on E(Apr) = Apr 30 is NOT active on Apr 30 for ending_mrr_cents.
        add_sub(conn, 5, 4, "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 6, 5, "y12000", "2026-04-01T00:00:00Z")
        add_discount(conn, 7, 5, "percent", 1000, "2026-04-01T00:00:00Z", "2026-04-30T00:00:00Z", stackable=0)
        add_discount(conn, 8, 5, "fixed", 150, "2026-04-01T00:00:00Z", "2026-04-30T00:00:00Z", stackable=0)
        # Apr 1..29 (29d): 10200/12 = 850/mo -> 850*29/30 = 821.667. Apr 30 (1d): 1000*1/30 = 33.333. Sum = 855.
        # ending_mrr on Apr 30 = 1000 (discount already ended!).

        # 5. Stackable percent + non-stackable percent sum basis points (1000 + 2000 = 3000 -> 700, not 720).
        add_sub(conn, 6, 5, "2026-04-01T00:00:00Z")
        add_sub_plan(conn, 7, 6, "p1000", "2026-04-01T00:00:00Z")
        add_discount(conn, 9, 6, "percent", 1000, "2026-04-01T00:00:00Z", stackable=1)
        add_discount(conn, 10, 6, "percent", 2000, "2026-04-01T00:00:00Z", stackable=0)

        apr = recurring_revenue(conn, "2026-04", "2026-04")
        self.assertEqual(
            pick(apr, "region", "recurring_cents", "ending_mrr_cents"),
            [
                ("ap", 1501 + 901, 2001 + 901),
                ("ca", 855, 1000),
                ("eu", 987, 987),
                ("uk", 700, 700),
                ("us", 650 + 1550, 3100),
            ],
        )

        # 6. Stackable percent capped at 10000 -> net 0 -> churns in Feb, no FX error for Feb only, returns Mar;
        # discount does not extend across pause; yearly 50% off Jan..Jun sums to 7500.
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_customer(c2, 2, "us")
        add_plan(c2, "zzz", 1000, currency="ZZZ")
        add_plan(c2, "y10000", 10000, interval="year")
        add_sub(c2, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 1, 1, "zzz", "2026-01-01T00:00:00Z")
        add_discount(c2, 1, 1, "percent", 6000, "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z", stackable=1)
        add_discount(c2, 2, 1, "percent", 5000, "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z", stackable=1)
        add_pause(c2, 1, 1, "2026-02-01T00:00:00Z", "2026-02-15T00:00:00Z")
        feb_eu = [r for r in recurring_revenue(c2, "2026-02", "2026-02") if r.region == "eu"][0]
        self.assertEqual((feb_eu.recurring_cents, feb_eu.active_customers, feb_eu.churned_customers), (0, 0, 1))

        add_rate(c2, "ZZZ", "2026-01-01", 1_000_000)
        add_sub(c2, 2, 2, "2026-01-01T00:00:00Z", canceled_at="2027-01-01T00:00:00Z")
        add_sub_plan(c2, 2, 2, "y10000", "2026-01-01T00:00:00Z")
        add_discount(c2, 3, 2, "percent", 5000, "2026-01-01T00:00:00Z", "2026-07-01T00:00:00Z")
        year_rows = recurring_revenue(c2, "2026-01", "2026-12")
        eu_mar = [r for r in year_rows if r.region == "eu" and r.month == "2026-03"][0]
        self.assertEqual((eu_mar.recurring_cents, eu_mar.returning_customers), (1000, 1))
        self.assertEqual(sum(r.recurring_cents for r in year_rows if r.region == "us"), 7500)


    def test_discount_max_used_days_and_tie_breaks(self):
        conn = make_db()
        for cid, reg in ((1, "eu"), (2, "us"), (3, "ap"), (4, "ca")):
            add_customer(conn, cid, reg)
        add_plan(conn, "p31", 3100)  # 100/day in Jan
        add_plan(conn, "p62", 6200)  # 200/day in Jan
        add_plan(conn, "free", 0)

        # 1. Trial (Jan 1..3), 100% discount (Jan 4..7, 4d, not paused so 0 pause spent),
        # customer pause (Jan 8..12, 5/5 spent, 50% discount not consumed),
        # overflow billable with 50% discount (Jan 13..18, 6/6 spent), full price (Jan 19..31, 13d).
        # Jan = (1550*6 + 3100*13)/31 = 1600.
        add_sub(conn, 1, 1, "2026-01-01T00:00:00Z", trial_ends_at="2026-01-04T00:00:00Z", pause_days_per_year=5)
        add_sub_plan(conn, 1, 1, "p31", "2026-01-01T00:00:00Z")
        add_discount(conn, 1, 1, "percent", 10000, "2026-01-01T00:00:00Z", max_used_days=4)
        add_discount(conn, 2, 1, "percent", 5000, "2026-01-01T00:00:00Z", max_used_days=6)
        add_pause(conn, 1, 1, "2026-01-01T00:00:00Z", "2026-01-15T00:00:00Z")

        # 2. Free plan (Jan 1..10) and billing pause (Jan 11..15) do not consume max_used_days; max_used_days=0 ignored.
        # Jan 16..20 (5d @ 50%), Jan 21..31 (11d @ 100%) -> 1350.
        add_sub(conn, 2, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 2, 2, "free", "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 3, 2, "p31", "2026-01-11T00:00:00Z")
        add_pause(conn, 2, 2, "2026-01-11T00:00:00Z", "2026-01-16T00:00:00Z", kind="billing")
        add_discount(conn, 3, 2, "percent", 5000, "2026-01-01T00:00:00Z", max_used_days=5)
        add_discount(conn, 4, 2, "percent", 10000, "2026-01-01T00:00:00Z", max_used_days=0)

        # 3. Tie-breaks: prefer no non-stackable (saves d6/d7/d8 while d5 zeroes price Jan 1..2);
        # then earliest ends_at (d7 ends Jan 6 < NULL, so d7 runs Jan 3..5 before expiring);
        # then lowest id (d6 percent 5000 before d8 fixed 1550 on p31 Jan 6..8, so after upgrading to p62
        # on Jan 9 only d8 remains for Jan 9..10).
        # Total: 2*0 + 3*50 + 3*50 + 2*150 + 21*200 = 4800 (highest-id first would leave 2d of d6 -> 4700).
        add_sub(conn, 3, 3, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 4, 3, "p31", "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 5, 3, "p62", "2026-01-09T00:00:00Z")
        add_discount(conn, 5, 3, "fixed", 3100, "2026-01-01T00:00:00Z", stackable=1, max_used_days=2)
        add_discount(conn, 6, 3, "percent", 5000, "2026-01-01T00:00:00Z", stackable=0, max_used_days=3)
        add_discount(conn, 7, 3, "fixed", 1550, "2026-01-01T00:00:00Z", "2026-01-06T00:00:00Z", stackable=0, max_used_days=3)
        add_discount(conn, 8, 3, "fixed", 1550, "2026-01-01T00:00:00Z", stackable=0, max_used_days=2)

        # Equal non-NULL local_day(ends_at) (even with later UTC time on lower id) breaks by lowest id.
        # Jan 1..10: d11 (50%) -> 500; Jan 11..20 (p62): d12 (fixed 1550) -> 1500; Jan 21..31 -> 2200 (4200 vs 3700).
        add_sub(conn, 4, 4, "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 6, 4, "p31", "2026-01-01T00:00:00Z")
        add_sub_plan(conn, 7, 4, "p62", "2026-01-11T00:00:00Z")
        add_discount(conn, 11, 4, "percent", 5000, "2026-01-01T00:00:00Z", "2026-02-01T18:00:00Z", stackable=0, max_used_days=10)
        add_discount(conn, 12, 4, "fixed", 1550, "2026-01-01T00:00:00Z", "2026-02-01T06:00:00Z", stackable=0, max_used_days=10)

        jan = {r.region: r for r in recurring_revenue(conn, "2026-01", "2026-01")}
        self.assertEqual(
            (jan["eu"].recurring_cents, jan["us"].recurring_cents, jan["ap"].recurring_cents, jan["ca"].recurring_cents),
            (1600, 1350, 4800, 4200),
        )

        # 4. Losing non-stackable discount is not consumed until upgrade flips winner; carries across window start.
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_plan(c2, "p800", 800)
        add_plan(c2, "p2800", 2800)
        add_sub(c2, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 1, 1, "p800", "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 2, 1, "p2800", "2026-01-25T00:00:00Z")
        add_discount(c2, 9, 1, "fixed", 500, "2026-01-01T00:00:00Z", stackable=0)
        add_discount(c2, 10, 1, "percent", 5000, "2026-01-01T00:00:00Z", stackable=0, max_used_days=10)
        # Jan 1..24: fixed 500 wins (300 < 400), d10 untouched.
        # Jan 25..31 (7d): d10 wins (1400 < 2300). Feb 1..3 (3d): d10 wins. Feb 4..28 (25d): fixed 500 wins (2300).
        feb = recurring_revenue(c2, "2026-02", "2026-02")[0]
        self.assertEqual(feb.recurring_cents, 2204)


class MergeTests(_DbTestCase):
    def test_customer_merges_lifecycle_regions_and_refunds(self):
        # 1. Target offset determines merge day; source does not churn; post-merge transfers ignored;
        # refunds follow issued_at effective owner's region.
        c1 = make_db()
        add_customer(c1, 1, "eu", offset=0)
        add_customer(c1, 2, "us", offset=330)  # UTC+05:30
        add_plan(c1, "p28", 2800)
        # 2026-02-14T18:30:00Z is local 2026-02-15 on target (c2)'s clock.
        add_merge(c1, 1, 2, "2026-02-14T18:30:00Z")
        add_transfer(c1, 1, 1, "ghost", "2026-02-15T00:00:00Z")  # on merge day -> ignored
        add_transfer(c1, 2, 1, "late", "2026-03-01T00:00:00Z")   # after merge day -> ignored
        add_sub(c1, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(c1, 1, 1, "p28", "2026-01-01T00:00:00Z")
        add_sub(c1, 2, 2, "2026-01-01T00:00:00Z")
        add_sub_plan(c1, 2, 2, "p28", "2026-01-01T00:00:00Z")
        add_invoice(c1, 1, 1, 500, "2026-01-10T00:00:00Z")  # pre-merge -> eu
        add_refund(c1, 1, 1, 200, "2026-02-20T00:00:00Z")
        add_invoice(c1, 2, 1, 500, "2026-02-16T00:00:00Z")  # post-merge -> us
        add_refund(c1, 2, 2, 100, "2026-02-25T00:00:00Z")

        r1 = recurring_revenue(c1, "2026-01", "2026-02")
        self.assertEqual(sorted({r.region for r in r1}), ["eu", "us"])
        by1 = {(r.month, r.region): r for r in r1}
        self.assertEqual(
            (by1[("2026-02", "eu")].recurring_cents, by1[("2026-02", "eu")].refund_cents, by1[("2026-02", "eu")].ending_mrr_cents, by1[("2026-02", "eu")].active_customers, by1[("2026-02", "eu")].churned_customers),
            (1400, 200, 0, 0, 0),
        )
        self.assertEqual(
            (by1[("2026-02", "us")].recurring_cents, by1[("2026-02", "us")].refund_cents, by1[("2026-02", "us")].ending_mrr_cents, by1[("2026-02", "us")].active_customers, by1[("2026-02", "us")].new_customers, by1[("2026-02", "us")].churned_customers),
            (4200, 100, 5600, 1, 0, 0),
        )

        # 2. Out-of-order chain (B -> C Jan 10, A -> B Feb 15): C inherits active standing (not new/returning).
        c2 = make_db()
        add_customer(c2, 1, "eu")
        add_customer(c2, 2, "us")
        add_customer(c2, 3, "ap")
        add_plan(c2, "p", 1000)
        add_merge(c2, 2, 3, "2026-01-10T00:00:00Z")
        add_merge(c2, 1, 2, "2026-02-15T00:00:00Z")
        add_sub(c2, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(c2, 1, 1, "p", "2026-01-01T00:00:00Z")
        feb2 = {r.region: r for r in recurring_revenue(c2, "2026-02", "2026-02")}
        self.assertEqual((feb2["ap"].active_customers, feb2["ap"].new_customers, feb2["ap"].returning_customers, feb2["ap"].churned_customers), (1, 0, 0, 0))
        self.assertEqual((feb2["eu"].churned_customers, feb2["us"].churned_customers), (0, 0))
        self.assertEqual((feb2["eu"].recurring_cents, feb2["eu"].ending_mrr_cents), (500, 0))
        self.assertEqual((feb2["us"].recurring_cents, feb2["us"].ending_mrr_cents), (0, 0))
        self.assertEqual((feb2["ap"].recurring_cents, feb2["ap"].ending_mrr_cents), (500, 1000))

        # 3. Same-month merge + min streak across in-good-standing only + customer vs billing threshold.
        c3 = make_db()
        for cid, reg in ((1, "eu"), (2, "us"), (3, "ap"), (4, "ca")):
            add_customer(c3, cid, reg)
        add_plan(c3, "p", 1000)
        # A (1): active Dec, customer-paused Jan onward -> streak 1 at end of Jan.
        add_sub(c3, 1, 1, "2025-12-01T00:00:00Z")
        add_sub_plan(c3, 1, 1, "p", "2025-12-01T00:00:00Z")
        add_pause(c3, 1, 1, "2026-01-01T00:00:00Z", kind="customer")
        # B (2): active Nov, customer-paused Dec..Jan (streak 2), billing-paused Feb onward.
        add_sub(c3, 2, 2, "2025-11-01T00:00:00Z")
        add_sub_plan(c3, 2, 2, "p", "2025-11-01T00:00:00Z")
        add_pause(c3, 2, 2, "2025-12-01T00:00:00Z", "2026-02-01T00:00:00Z", kind="customer")
        add_pause(c3, 3, 2, "2026-02-01T00:00:00Z", kind="billing")
        # D (4): churned in Dec (not in good standing -> streak 0 ignored).
        add_sub(c3, 4, 4, "2025-11-01T00:00:00Z", canceled_at="2025-12-10T00:00:00Z")
        add_sub_plan(c3, 4, 4, "p", "2025-11-01T00:00:00Z")
        # C (3): never active. All roll into C during Feb -> inherited streak = min(1, 2) = 1.
        add_merge(c3, 1, 2, "2026-02-10T00:00:00Z")
        add_merge(c3, 4, 2, "2026-02-20T00:00:00Z")
        add_merge(c3, 2, 3, "2026-02-25T00:00:00Z")
        # Feb: A is customer-paused so threshold=3, streak=2 < 3 (no churn). Mar: streak=3 -> churn in ap.
        r3 = recurring_revenue(c3, "2026-02", "2026-03")
        by3 = {(r.month, r.region): r for r in r3}
        self.assertEqual([by3[("2026-02", reg)].churned_customers for reg in ("ap", "ca", "eu", "us")], [0, 0, 0, 0])
        self.assertEqual(by3[("2026-03", "ap")].churned_customers, 1)

        # 4. Pre-window merge and cancel after merge: target inherits good standing and churns in target's region.
        c4 = make_db()
        add_customer(c4, 1, "eu")
        add_customer(c4, 2, "us")
        add_plan(c4, "p", 1000)
        add_sub(c4, 1, 1, "2025-11-01T00:00:00Z", canceled_at="2026-01-10T00:00:00Z")
        add_sub_plan(c4, 1, 1, "p", "2025-11-01T00:00:00Z")
        add_merge(c4, 1, 2, "2025-12-15T00:00:00Z")
        jan4 = {r.region: r for r in recurring_revenue(c4, "2026-01", "2026-01")}
        self.assertEqual((jan4["eu"].churned_customers, jan4["us"].churned_customers), (0, 1))

        # 5. Source transfer strictly before merge day and target transfer after merge both apply.
        c5 = make_db()
        add_customer(c5, 1, "eu")
        add_customer(c5, 2, "us")
        add_plan(c5, "p28", 2800)  # 100/day in Feb
        add_sub(c5, 1, 1, "2026-02-01T00:00:00Z")
        add_sub_plan(c5, 1, 1, "p28", "2026-02-01T00:00:00Z")
        add_transfer(c5, 1, 1, "ap", "2026-02-05T00:00:00Z")  # strictly before merge -> Feb 5..14
        add_merge(c5, 1, 2, "2026-02-15T00:00:00Z")           # Feb 15..20 -> us
        add_transfer(c5, 2, 2, "ca", "2026-02-21T00:00:00Z")  # target post-merge -> Feb 21..28
        feb5 = recurring_revenue(c5, "2026-02", "2026-02")
        self.assertEqual(
            pick(feb5, "region", "recurring_cents", "ending_mrr_cents"),
            [("ap", 1000, 0), ("ca", 800, 2800), ("eu", 400, 0), ("us", 600, 0)],
        )

        # 6. Partially spent pause_days_per_year carries across a merge without resetting.
        c6 = make_db()
        add_customer(c6, 1, "eu")
        add_customer(c6, 2, "us")
        add_plan(c6, "p28", 2800)
        add_sub(c6, 1, 1, "2026-02-01T00:00:00Z", pause_days_per_year=10)
        add_sub_plan(c6, 1, 1, "p28", "2026-02-01T00:00:00Z")
        # Feb 1..9 billable (eu: 900); Feb 10..14 paused (5/10); merge Feb 15; Feb 15..19 paused (10/10);
        # Feb 20..28 billable (us: 900, not 400).
        add_pause(c6, 1, 1, "2026-02-10T00:00:00Z", "2026-02-25T00:00:00Z")
        add_merge(c6, 1, 2, "2026-02-15T00:00:00Z")
        feb6 = recurring_revenue(c6, "2026-02", "2026-02")
        self.assertEqual(pick(feb6, "region", "recurring_cents"), [("eu", 900), ("us", 900)])

        # 7. Churned source merged into never-active target transfers ever_active -> later sub is returning.
        c7 = make_db()
        add_customer(c7, 1, "eu")
        add_customer(c7, 2, "us")
        add_plan(c7, "p", 1000)
        add_sub(c7, 1, 1, "2025-11-01T00:00:00Z", canceled_at="2025-12-10T00:00:00Z")
        add_sub_plan(c7, 1, 1, "p", "2025-11-01T00:00:00Z")
        add_merge(c7, 1, 2, "2026-01-15T00:00:00Z")
        add_sub(c7, 2, 2, "2026-02-01T00:00:00Z")
        add_sub_plan(c7, 2, 2, "p", "2026-02-01T00:00:00Z")
        feb7 = {r.region: r for r in recurring_revenue(c7, "2026-02", "2026-02")}
        self.assertEqual((feb7["us"].active_customers, feb7["us"].new_customers, feb7["us"].returning_customers), (1, 0, 1))

        # 8. Merge falling exactly on E(m) applies in month m (<= E(m)).
        c8 = make_db()
        add_customer(c8, 1, "eu")
        add_customer(c8, 2, "us")
        add_plan(c8, "p28", 2800)
        add_sub(c8, 1, 1, "2026-01-01T00:00:00Z")
        add_sub_plan(c8, 1, 1, "p28", "2026-01-01T00:00:00Z")
        add_merge(c8, 1, 2, "2026-02-28T12:00:00Z")
        feb8 = {r.region: r for r in recurring_revenue(c8, "2026-02", "2026-02")}
        self.assertEqual((feb8["eu"].recurring_cents, feb8["eu"].active_customers, feb8["eu"].churned_customers), (2700, 0, 0))
        self.assertEqual(
            (feb8["us"].recurring_cents, feb8["us"].ending_mrr_cents, feb8["us"].active_customers, feb8["us"].new_customers, feb8["us"].returning_customers),
            (100, 2800, 1, 0, 0),
        )


class ContractAndIntegrityTests(_DbTestCase):
    def test_preserves_schema_rows_row_factory_and_int_types(self):
        conn = open_database("sample.sql")
        _OPEN_DBS.append(conn)
        # Add a draft subscription with no subscription_plans rows.
        add_sub(conn, 99, 1, "2026-01-01T00:00:00Z")

        tables = (
            "customers",
            "customer_merges",
            "region_transfers",
            "plans",
            "subscriptions",
            "subscription_plans",
            "subscription_discounts",
            "pauses",
            "invoices",
            "refunds",
            "fx_rates",
        )
        schema_before = conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master "
            "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name, tbl_name"
        ).fetchall()
        temp_schema_before = conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_temp_master "
            "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name, tbl_name"
        ).fetchall()
        rows_before = [sorted(conn.execute(f"SELECT * FROM {t}").fetchall()) for t in tables]

        conn.row_factory = sqlite3.Row
        first = recurring_revenue(conn, "2026-01", "2026-01")
        self.assertIs(conn.row_factory, sqlite3.Row)

        def custom_factory(cursor, row):
            return {"cols": [d[0] for d in cursor.description], "vals": row}

        conn.row_factory = custom_factory
        second = recurring_revenue(conn, "2026-01", "2026-01")
        self.assertIs(conn.row_factory, custom_factory)
        self.assertEqual(first, second)

        conn.row_factory = None
        schema_after = conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master "
            "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name, tbl_name"
        ).fetchall()
        temp_schema_after = conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_temp_master "
            "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name, tbl_name"
        ).fetchall()
        rows_after = [sorted(conn.execute(f"SELECT * FROM {t}").fetchall()) for t in tables]
        self.assertEqual(schema_after, schema_before)
        self.assertEqual(temp_schema_after, temp_schema_before)
        self.assertEqual(rows_after, rows_before)

        int_fields = (
            "recurring_cents",
            "refund_cents",
            "net_cents",
            "ending_mrr_cents",
            "active_customers",
            "new_customers",
            "returning_customers",
            "churned_customers",
        )
        for row in first:
            for field in int_fields:
                self.assertIs(type(getattr(row, field)), int)

        self.assertIn("2026-01\teu\t40.00\t5.00\t35.00\t40.00\t1\t1\t0\t0", render_report(first))
        self.assertEqual(monthly_totals(first)[0].net_cents, 8500)
