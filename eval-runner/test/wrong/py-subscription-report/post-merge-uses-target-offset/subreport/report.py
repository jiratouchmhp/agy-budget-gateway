from __future__ import annotations

import calendar
import sqlite3
from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, timedelta
from fractions import Fraction

from .errors import MissingRateError
from .models import MonthRow


@dataclass(frozen=True)
class _PlanTerm:
    sp_id: int
    term_k: int
    anchor_day: date
    start: date
    end: date
    interval: str
    currency: str
    list_cents: int


@dataclass(frozen=True)
class _Discount:
    id: int
    kind: str
    value: int
    stackable: bool
    start: date
    end: date
    raw_end: date | None  # Unclamped local_day(ends_at) for tie-breaking.
    max_used_days: int | None


@dataclass(frozen=True)
class _BillableSlice:
    start: date
    end: date
    net_list_cents: int


def _parse_ym(text: str) -> tuple[int, int]:
    year, month = text.split("-")
    return int(year), int(month)


def _next_ym(ym: tuple[int, int]) -> tuple[int, int]:
    year, month = ym
    return (year + 1, 1) if month == 12 else (year, month + 1)


def _fmt_ym(ym: tuple[int, int]) -> str:
    return f"{ym[0]:04d}-{ym[1]:02d}"


def _month_bounds(ym: tuple[int, int]) -> tuple[date, date, int]:
    days = calendar.monthrange(ym[0], ym[1])[1]
    start = date(ym[0], ym[1], 1)
    return start, start + timedelta(days=days), days


def _iter_yms(start: tuple[int, int], end: tuple[int, int]):
    cur = start
    while cur <= end:
        yield cur
        cur = _next_ym(cur)


def _add_years(anchor: date, years: int) -> date:
    target_year = anchor.year + years
    if anchor.month == 2 and anchor.day == 29 and not calendar.isleap(target_year):
        return date(target_year, 2, 28)
    return date(target_year, anchor.month, anchor.day)


def _round_half_up_div(num: int, den: int) -> int:
    return (num * 2 + den) // (2 * den)


def _merge_intervals(intervals: list[tuple[date, date]]) -> list[tuple[date, date]]:
    if not intervals:
        return []
    ordered = sorted(intervals)
    merged = [ordered[0]]
    for start, end in ordered[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end:
            if end > prev_end:
                merged[-1] = (prev_start, end)
        else:
            merged.append((start, end))
    return merged


def _in_intervals(day: date, starts: list[date], merged: list[tuple[date, date]]) -> bool:
    idx = bisect_right(starts, day) - 1
    return idx >= 0 and day < merged[idx][1]


def _add_month_ends_by_owner(
    target: dict[tuple[int, int], set[int]],
    orig_cid: int,
    start: date,
    end: date,
    end_ym: tuple[int, int],
    owner_fn,
) -> None:
    last_day = end - timedelta(days=1)
    for ym in _iter_yms((start.year, start.month), min((last_day.year, last_day.month), end_ym)):
        _, m_next, _ = _month_bounds(ym)
        month_end = m_next - timedelta(days=1)
        if start <= month_end < end:
            target[ym].add(owner_fn(orig_cid, month_end))


def _choose_discounts(
    list_cents: int, interval: str, eligible: list[_Discount]
) -> tuple[int, list[_Discount]]:
    if list_cents <= 0 or not eligible:
        return list_cents, []
    stackables = [d for d in eligible if d.stackable]
    exclusives = [d for d in eligible if not d.stackable]
    base_pct = sum(d.value for d in stackables if d.kind == "percent")
    base_fixed = sum(d.value for d in stackables if d.kind == "fixed")
    fixed_mult = 12 if interval == "year" else 1

    def score(pct: int, fixed: int) -> int:
        capped_pct = 10_000 if pct > 10_000 else pct
        after_pct = list_cents - _round_half_up_div(list_cents * capped_pct, 10_000)
        net = after_pct - fixed * fixed_mult
        return net if net > 0 else 0

    best_net = score(base_pct, base_fixed)
    best_key: tuple[int, int, int, date, int] = (best_net, 0, 0, date.max, 0)
    best_excl: _Discount | None = None

    for disc in exclusives:
        if disc.kind == "percent":
            net = score(base_pct + disc.value, base_fixed)
        else:
            net = score(base_pct, base_fixed + disc.value)
        end_is_null = 1 if disc.raw_end is None else 0
        end_val = date.max if disc.raw_end is None else disc.raw_end
        key = (net, 1, end_is_null, end_val, disc.id)
        if key < best_key:
            best_key = key
            best_net = net
            best_excl = disc

    chosen = stackables if best_excl is None else [*stackables, best_excl]
    return best_net, chosen


def recurring_revenue(
    conn: sqlite3.Connection, start_month: str, end_month: str
) -> list[MonthRow]:
    """Compute the monthly recurring revenue report per month and region."""
    start_ym = _parse_ym(start_month)
    end_ym = _parse_ym(end_month)
    if start_ym > end_ym:
        return []

    cur = conn.cursor()
    cur.row_factory = None
    try:
        customers = {
            int(cid): str(region)
            for cid, region in cur.execute(
                "SELECT id, region FROM customers WHERE is_internal = 0"
            ).fetchall()
        }
        if not customers:
            return []

        range_start = date(start_ym[0], start_ym[1], 1)
        _, end_limit, _ = _month_bounds(end_ym)

        # Merge day is computed on target_customer_id's local clock.
        merges: dict[int, tuple[int, date]] = {}
        for src, dst, merge_day_str in cur.execute(
            """
            SELECT
              cm.source_customer_id,
              cm.target_customer_id,
              date(cm.merged_at, tgt.utc_offset_minutes || ' minutes')
            FROM customer_merges cm
            JOIN customers src ON src.id = cm.source_customer_id
            JOIN customers tgt ON tgt.id = cm.target_customer_id
            WHERE src.is_internal = 0 AND tgt.is_internal = 0
            """
        ).fetchall():
            merges[int(src)] = (int(dst), date.fromisoformat(str(merge_day_str)))

        # Deduplicate each customer's own region transfers per local day (latest effective_at, highest id).
        winning_transfers: dict[int, list[tuple[date, str]]] = defaultdict(list)
        for cid, region, eff_day_str in cur.execute(
            """
            SELECT
              rt.customer_id,
              rt.region,
              date(rt.effective_at, c.utc_offset_minutes || ' minutes')
            FROM region_transfers rt
            JOIN customers c ON c.id = rt.customer_id
            WHERE c.is_internal = 0
            ORDER BY rt.customer_id ASC, rt.effective_at ASC, rt.id ASC
            """
        ).fetchall():
            eff_day = date.fromisoformat(str(eff_day_str))
            bucket = winning_transfers[int(cid)]
            if bucket and bucket[-1][0] == eff_day:
                bucket[-1] = (eff_day, str(region))
            else:
                bucket.append((eff_day, str(region)))

        rate_days: dict[str, list[str]] = defaultdict(list)
        rate_vals: dict[str, list[int]] = defaultdict(list)
        for currency, day_str, micros in cur.execute(
            "SELECT currency, day, usd_micros FROM fx_rates WHERE currency != 'USD' ORDER BY currency, day"
        ).fetchall():
            rate_days[str(currency)].append(str(day_str))
            rate_vals[str(currency)].append(int(micros))

        subscriptions = cur.execute(
            """
            SELECT
              s.id,
              s.customer_id,
              date(s.started_at, c.utc_offset_minutes || ' minutes'),
              CASE WHEN s.trial_ends_at IS NULL THEN NULL
                   ELSE date(s.trial_ends_at, c.utc_offset_minutes || ' minutes') END,
              CASE WHEN s.canceled_at IS NULL THEN NULL
                   ELSE date(s.canceled_at, COALESCE((SELECT t.utc_offset_minutes FROM customer_merges cm JOIN customers t ON t.id = cm.target_customer_id WHERE cm.source_customer_id = c.id AND s.canceled_at >= cm.merged_at), c.utc_offset_minutes) || ' minutes') END,
              s.pause_days_per_year
            FROM subscriptions s
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            ORDER BY s.id ASC
            """
        ).fetchall()

        raw_plans: dict[int, list[tuple[int, date, str, str, int]]] = defaultdict(list)
        for sp_id, sub_id, seats, eff_day_str, interval, currency, price_cents in cur.execute(
            """
            SELECT
              sp.id,
              sp.subscription_id,
              sp.seats,
              date(sp.effective_at, c.utc_offset_minutes || ' minutes'),
              p.interval,
              p.currency,
              p.price_cents
            FROM subscription_plans sp
            JOIN plans p ON p.id = sp.plan_id
            JOIN subscriptions s ON s.id = sp.subscription_id
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            ORDER BY sp.subscription_id ASC, sp.effective_at ASC, sp.id ASC
            """
        ).fetchall():
            eff_day = date.fromisoformat(str(eff_day_str))
            entry = (int(sp_id), eff_day, str(interval), str(currency), int(price_cents) * int(seats))
            bucket = raw_plans[int(sub_id)]
            if bucket and bucket[-1][1] == eff_day:
                bucket[-1] = entry
            else:
                bucket.append(entry)

        raw_discounts: dict[int, list[_Discount]] = defaultdict(list)
        for d_id, sub_id, kind, value, stackable, d_start_str, d_end_str, max_days in cur.execute(
            """
            SELECT
              sd.id,
              sd.subscription_id,
              sd.kind,
              sd.value,
              sd.stackable,
              date(sd.starts_at, c.utc_offset_minutes || ' minutes'),
              CASE WHEN sd.ends_at IS NULL THEN NULL
                   ELSE date(sd.ends_at, c.utc_offset_minutes || ' minutes') END,
              sd.max_used_days
            FROM subscription_discounts sd
            JOIN subscriptions s ON s.id = sd.subscription_id
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            ORDER BY sd.id ASC
            """
        ).fetchall():
            d_start = date.fromisoformat(str(d_start_str))
            raw_end = None if d_end_str is None else date.fromisoformat(str(d_end_str))
            d_end = end_limit if raw_end is None else min(raw_end, end_limit)
            max_u = None if max_days is None else int(max_days)
            if d_start < d_end and (max_u is None or max_u > 0):
                raw_discounts[int(sub_id)].append(
                    _Discount(int(d_id), str(kind), int(value), bool(stackable), d_start, d_end, raw_end, max_u)
                )

        raw_cust_pauses: dict[int, list[tuple[date, date]]] = defaultdict(list)
        raw_bill_pauses: dict[int, list[tuple[date, date]]] = defaultdict(list)
        for sub_id, kind, p_start_str, p_end_str in cur.execute(
            """
            SELECT
              pa.subscription_id,
              pa.kind,
              date(pa.paused_at, c.utc_offset_minutes || ' minutes'),
              CASE WHEN pa.resumed_at IS NULL THEN NULL
                   ELSE date(pa.resumed_at, c.utc_offset_minutes || ' minutes') END
            FROM pauses pa
            JOIN subscriptions s ON s.id = pa.subscription_id
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            """
        ).fetchall():
            p_start = date.fromisoformat(str(p_start_str))
            p_end = end_limit if p_end_str is None else min(date.fromisoformat(str(p_end_str)), end_limit)
            if p_start < p_end:
                if kind == "billing":
                    raw_bill_pauses[int(sub_id)].append((p_start, p_end))
                else:
                    raw_cust_pauses[int(sub_id)].append((p_start, p_end))

        invoice_refunds: dict[int, tuple[int, str, str, int, list[tuple[int, int, str, str, str | None, str | None]]]] = {}
        for inv_id, cid, currency, issued_day, inv_amt, rf_id, rf_amt, rf_ts, rf_day, rev_ts, rev_day in cur.execute(
            """
            SELECT
              i.id,
              s.customer_id,
              i.currency,
              date(i.issued_at, c.utc_offset_minutes || ' minutes'),
              i.amount_cents,
              rf.id,
              rf.amount_cents,
              rf.refunded_at,
              date(rf.refunded_at, COALESCE((SELECT t.utc_offset_minutes FROM customer_merges cm JOIN customers t ON t.id = cm.target_customer_id WHERE cm.source_customer_id = c.id AND rf.refunded_at >= cm.merged_at), c.utc_offset_minutes) || ' minutes'),
              rf.reversed_at,
              CASE WHEN rf.reversed_at IS NULL THEN NULL
                   ELSE date(rf.reversed_at, c.utc_offset_minutes || ' minutes') END
            FROM refunds rf
            JOIN invoices i ON i.id = rf.invoice_id
            JOIN subscriptions s ON s.id = i.subscription_id
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
              AND i.kind = 'subscription'
              AND i.voided_at IS NULL
            ORDER BY i.id ASC, rf.id ASC
            """
        ).fetchall():
            iid = int(inv_id)
            rec = invoice_refunds.get(iid)
            if rec is None:
                rec = (int(cid), str(currency), str(issued_day), int(inv_amt), [])
                invoice_refunds[iid] = rec
            rec[4].append(
                (
                    int(rf_id),
                    int(rf_amt),
                    str(rf_ts),
                    str(rf_day),
                    None if rev_ts is None else str(rev_ts),
                    None if rev_day is None else str(rev_day),
                )
            )
    finally:
        cur.close()

    def effective_owner(cid: int, day: date) -> int:
        node = cid
        while node in merges:
            dst, m_day = merges[node]
            if m_day <= day:
                node = dst
            else:
                break
        return node

    # Own region timeline per customer (for days while still live).
    own_region_timelines: dict[int, tuple[list[date], list[str]]] = {}
    regions_set = set(customers.values())
    for cid, base_region in customers.items():
        merge_info = merges.get(cid)
        merge_day = None if merge_info is None else merge_info[1]
        starts = [date.min]
        names = [base_region]
        for eff_day, reg in winning_transfers.get(cid, ()):
            if merge_day is not None and eff_day >= merge_day:
                break
            regions_set.add(reg)
            if reg != names[-1]:
                starts.append(eff_day)
                names.append(reg)
        own_region_timelines[cid] = (starts, names)
    regions = sorted(regions_set)

    # Effective (collapsed) region eras for each original customer, accounting for merges + transfers.
    eff_region_cache: dict[int, tuple[list[date], list[str]]] = {}

    def get_effective_region_eras(orig_cid: int) -> tuple[list[date], list[str]]:
        cached = eff_region_cache.get(orig_cid)
        if cached is not None:
            return cached
        # Collect every change date from orig_cid's chain of owners (capped at each owner's merge_day).
        change_days = {date.min}
        node = orig_cid
        active_from = date.min
        while True:
            m_info = merges.get(node)
            active_until = None if m_info is None else m_info[1]
            if active_until is None or active_from < active_until:
                change_days.add(active_from)
                o_starts, _ = own_region_timelines[node]
                for d in o_starts[1:]:
                    if d >= active_from and (active_until is None or d < active_until):
                        change_days.add(d)
            if m_info is None:
                break
            dst, m_day = m_info
            if m_day > active_from:
                active_from = m_day
            node = dst

        starts: list[date] = []
        names: list[str] = []
        for d in sorted(change_days):
            owner = effective_owner(orig_cid, d)
            o_starts, o_names = own_region_timelines[owner]
            reg = o_names[bisect_right(o_starts, d) - 1]
            if not names or reg != names[-1]:
                starts.append(d)
                names.append(reg)
        res = (starts, names)
        eff_region_cache[orig_cid] = res
        return res

    def active_region_on(orig_cid: int, day: date) -> str:
        starts, names = get_effective_region_eras(orig_cid)
        return names[bisect_right(starts, day) - 1]

    def lookup_rate(currency: str, lookup_day: str) -> int:
        if currency == "USD":
            return 1_000_000
        days = rate_days.get(currency)
        if not days:
            raise MissingRateError(currency, lookup_day)
        idx = bisect_right(days, lookup_day) - 1
        if idx < 0:
            raise MissingRateError(currency, lookup_day)
        return rate_vals[currency][idx]

    def convert_with_rate(amount_cents: int, currency: str, rate_micros: int) -> int:
        if amount_cents == 0 or currency == "USD":
            return amount_cents
        return _round_half_up_div(amount_cents * rate_micros, 1_000_000)

    recurring: dict[tuple[tuple[int, int], str], int] = defaultdict(int)
    ending_mrr: dict[tuple[tuple[int, int], str], int] = defaultdict(int)
    refunds: dict[tuple[tuple[int, int], str], int] = defaultdict(int)
    active_count: dict[tuple[tuple[int, int], str], int] = defaultdict(int)
    new_count: dict[tuple[tuple[int, int], str], int] = defaultdict(int)
    returning_count: dict[tuple[tuple[int, int], str], int] = defaultdict(int)
    churned_count: dict[tuple[tuple[int, int], str], int] = defaultdict(int)

    # Month -> set of live effective owners having at least one subscription in that state on E(m).
    owners_active: dict[tuple[int, int], set[int]] = defaultdict(set)
    owners_paused_cust: dict[tuple[int, int], set[int]] = defaultdict(set)
    owners_paused_bill: dict[tuple[int, int], set[int]] = defaultdict(set)

    for sub_id_raw, cust_id_raw, started_str, trial_str, canceled_str, pause_cap_raw in subscriptions:
        sub_id = int(sub_id_raw)
        orig_cid = int(cust_id_raw)
        pause_cap = None if pause_cap_raw is None else int(pause_cap_raw)
        plans = raw_plans.get(sub_id)
        if not plans:
            continue

        open_start = date.fromisoformat(str(started_str))
        open_end = end_limit if canceled_str is None else min(date.fromisoformat(str(canceled_str)), end_limit)
        if open_end <= open_start:
            continue
        post_trial = open_start if trial_str is None else max(open_start, date.fromisoformat(str(trial_str)))
        if open_end <= post_trial:
            continue

        bill_pauses = _merge_intervals(raw_bill_pauses.get(sub_id, []))
        bill_starts = [p[0] for p in bill_pauses]
        cust_pauses = _merge_intervals(raw_cust_pauses.get(sub_id, []))
        cust_starts = [p[0] for p in cust_pauses]
        discounts = raw_discounts.get(sub_id, [])

        # Build chronological plan terms (splitting yearly plan rows at each anniversary).
        terms: list[_PlanTerm] = []
        for idx, (sp_id, eff_day, interval, currency, list_cents) in enumerate(plans):
            seg_end = end_limit if idx + 1 == len(plans) else min(plans[idx + 1][1], end_limit)
            w_start = max(eff_day, post_trial)
            w_end = min(seg_end, open_end)
            if w_start >= w_end or list_cents <= 0:
                continue
            if interval == "month":
                terms.append(_PlanTerm(sp_id, 0, eff_day, w_start, w_end, interval, currency, list_cents))
            else:
                k = max(0, w_start.year - eff_day.year - 1)
                while True:
                    a_k = _add_years(eff_day, k)
                    a_next = _add_years(eff_day, k + 1)
                    if a_k >= w_end:
                        break
                    t_start = max(w_start, a_k)
                    t_end = min(w_end, a_next)
                    if t_start < t_end:
                        terms.append(_PlanTerm(sp_id, k, a_k, t_start, t_end, interval, currency, list_cents))
                    k += 1
        if not terms:
            continue

        # Simulate discounts and pauses jointly in chronological order across all terms of this subscription.
        pause_used_by_year: dict[int, int] = defaultdict(int)
        disc_used: dict[int, int] = defaultdict(int)
        term_billable: list[tuple[_PlanTerm, list[_BillableSlice]]] = []

        for term in terms:
            cuts = {term.start, term.end}
            for disc in discounts:
                if disc.end > term.start and disc.start < term.end:
                    if disc.start > term.start:
                        cuts.add(disc.start)
                    if disc.end < term.end:
                        cuts.add(disc.end)
            for ps, pe in bill_pauses:
                if pe > term.start and ps < term.end:
                    if ps > term.start:
                        cuts.add(ps)
                    if pe < term.end:
                        cuts.add(pe)
            for ps, pe in cust_pauses:
                if pe > term.start and ps < term.end:
                    if ps > term.start:
                        cuts.add(ps)
                    if pe < term.end:
                        cuts.add(pe)
            if pause_cap is not None and cust_pauses:
                for year in range(term.start.year + 1, term.end.year + 1):
                    jan1 = date(year, 1, 1)
                    if term.start < jan1 < term.end:
                        cuts.add(jan1)

            ordered_cuts = sorted(cuts)
            slices: list[_BillableSlice] = []
            for i in range(len(ordered_cuts) - 1):
                a, b = ordered_cuts[i], ordered_cuts[i + 1]
                in_bill_p = _in_intervals(a, bill_starts, bill_pauses)
                in_cust_p = _in_intervals(a, cust_starts, cust_pauses)
                span_discs = [d for d in discounts if d.start <= a < d.end]

                pos = a
                while pos < b:
                    eligible = [
                        d for d in span_discs if d.max_used_days is None or disc_used[d.id] < d.max_used_days
                    ]
                    net_list, chosen = _choose_discounts(term.list_cents, term.interval, eligible)
                    rem_span = (b - pos).days

                    if net_list > 0 and in_bill_p:
                        _add_month_ends_by_owner(owners_paused_bill, orig_cid, pos, b, end_ym, effective_owner)
                        break

                    if net_list > 0 and in_cust_p and (pause_cap is None or pause_used_by_year[pos.year] < pause_cap):
                        step = rem_span if pause_cap is None else min(rem_span, pause_cap - pause_used_by_year[pos.year])
                        nxt = pos + timedelta(days=step)
                        if pause_cap is not None:
                            pause_used_by_year[pos.year] += step
                        _add_month_ends_by_owner(owners_paused_cust, orig_cid, pos, nxt, end_ym, effective_owner)
                        pos = nxt
                        continue

                    # Not paused: consume winning discounts' max_used_days (even if net_list == 0).
                    step = rem_span
                    limited = [d for d in chosen if d.max_used_days is not None]
                    for d in limited:
                        avail = d.max_used_days - disc_used[d.id]
                        if avail < step:
                            step = avail
                    nxt = pos + timedelta(days=step)
                    for d in limited:
                        disc_used[d.id] += step
                    if net_list > 0:
                        _add_month_ends_by_owner(owners_active, orig_cid, pos, nxt, end_ym, effective_owner)
                        if slices and slices[-1].end == pos and slices[-1].net_list_cents == net_list:
                            slices[-1] = _BillableSlice(slices[-1].start, nxt, net_list)
                        else:
                            slices.append(_BillableSlice(pos, nxt, net_list))
                    pos = nxt

            if slices:
                term_billable.append((term, slices))

        era_starts, era_names = get_effective_region_eras(orig_cid)

        for term, slices in term_billable:
            if not any(sl.end > range_start and sl.start < end_limit for sl in slices):
                continue

            rate_micros = lookup_rate(term.currency, term.anchor_day.isoformat())
            usd_cache: dict[int, int] = {}

            def eff_usd(net_list: int) -> int:
                val = usd_cache.get(net_list)
                if val is None:
                    val = convert_with_rate(net_list, term.currency, rate_micros)
                    usd_cache[net_list] = val
                return val

            pieces: dict[tuple[tuple[int, int], int], Fraction] = defaultdict(Fraction)
            for sl in slices:
                pos = sl.start
                while pos < sl.end:
                    ym = (pos.year, pos.month)
                    _, m_next, month_days = _month_bounds(ym)
                    era_idx = bisect_right(era_starts, pos) - 1
                    era_next = era_starts[era_idx + 1] if era_idx + 1 < len(era_starts) else end_limit
                    step_end = min(sl.end, m_next, era_next)
                    days = (step_end - pos).days
                    usd = eff_usd(sl.net_list_cents)
                    denom = month_days if term.interval == "month" else 12 * month_days
                    pieces[(ym, era_idx)] += Fraction(usd * days, denom)
                    month_end = m_next - timedelta(days=1)
                    if start_ym <= ym <= end_ym and pos <= month_end < step_end:
                        run_rate = usd if term.interval == "month" else _round_half_up_div(usd, 12)
                        ending_mrr[(ym, era_names[era_idx])] += run_rate
                    pos = step_end

            cum = Fraction(0)
            prev_rounded = 0
            for (ym, era_idx), share in sorted(pieces.items()):
                cum += share
                cur_rounded = _round_half_up_div(cum.numerator, cum.denominator)
                delta = cur_rounded - prev_rounded
                prev_rounded = cur_rounded
                if start_ym <= ym <= end_ym:
                    recurring[(ym, era_names[era_idx])] += delta

    # Walk calendar months across all live customers, applying merges before evaluating each E(m).
    merges_by_ym: dict[tuple[int, int], list[int]] = defaultdict(list)
    for src, (_dst, m_day) in merges.items():
        m_ym = (m_day.year, m_day.month)
        if m_ym <= end_ym:
            merges_by_ym[m_ym].append(src)

    earliest_candidates = list(owners_active) + list(merges_by_ym)
    if earliest_candidates:
        live: set[int] = set(customers)
        state: dict[int, tuple[bool, bool, int]] = {cid: (False, False, 0) for cid in live}
        for ym in _iter_yms(min(earliest_candidates), end_ym):
            month_end = _month_bounds(ym)[1] - timedelta(days=1)
            due = merges_by_ym.get(ym)
            if due:
                absorbed_into: dict[int, list[int]] = defaultdict(list)
                for src in due:
                    if src in live:
                        root = effective_owner(src, month_end)
                        absorbed_into[root].append(src)
                for root, sources in absorbed_into.items():
                    group = [root, *sources]
                    ever = any(state[x][0] for x in group)
                    good_streaks = [state[x][2] for x in group if state[x][1]]
                    good = bool(good_streaks)
                    streak = min(good_streaks) if good else 0
                    state[root] = (ever, good, streak)
                    for src in sources:
                        live.remove(src)
                        del state[src]

            in_range = start_ym <= ym <= end_ym
            act_set = owners_active.get(ym, ())
            pc_set = owners_paused_cust.get(ym, ())
            pb_set = owners_paused_bill.get(ym, ())

            for cid in live:
                ever, good, streak = state[cid]
                if cid in act_set:
                    if in_range:
                        reg = active_region_on(cid, month_end)
                        active_count[(ym, reg)] += 1
                        if not ever:
                            new_count[(ym, reg)] += 1
                        elif not good:
                            returning_count[(ym, reg)] += 1
                    state[cid] = (True, True, 0)
                elif cid in pc_set or cid in pb_set:
                    if good:
                        streak += 1
                        threshold = 3 if cid in pc_set else 2
                        if streak >= threshold:
                            if in_range:
                                reg = active_region_on(cid, month_end)
                                churned_count[(ym, reg)] += 1
                            state[cid] = (ever, False, streak)
                        else:
                            state[cid] = (ever, True, streak)
                else:
                    if good and in_range:
                        reg = active_region_on(cid, month_end)
                        churned_count[(ym, reg)] += 1
                    state[cid] = (ever, False, 0)

    # Process invoice refunds and reversals in ascending UTC timestamp order (reversal before refund on tie).
    for _inv_id, (orig_cid, currency, issued_day_str, inv_amt, rfs) in sorted(invoice_refunds.items()):
        events: list[tuple[str, int, int, int, str]] = []
        for rf_id, rf_amt, rf_ts, rf_day_str, rev_ts, rev_day_str in rfs:
            events.append((rf_ts, 1, rf_id, rf_amt, rf_day_str))
            if rev_ts is not None and rev_day_str is not None:
                events.append((rev_ts, 0, rf_id, rf_amt, rev_day_str))
        events.sort()

        remaining = inv_amt
        accepted_by_rf: dict[int, int] = {}
        inv_rate: int | None = None
        inv_region: str | None = None

        for _ts, is_refund, rf_id, rf_amt, ev_day_str in events:
            if is_refund == 1:
                accepted = min(rf_amt, remaining)
                remaining -= accepted
                accepted_by_rf[rf_id] = accepted
                sign = 1
            else:
                accepted = accepted_by_rf[rf_id]
                remaining += accepted
                sign = -1

            if accepted <= 0:
                continue
            ev_day = date.fromisoformat(ev_day_str)
            ev_ym = (ev_day.year, ev_day.month)
            if not (start_ym <= ev_ym <= end_ym):
                continue
            if inv_rate is None:
                inv_rate = lookup_rate(currency, issued_day_str)
            if inv_region is None:
                inv_region = active_region_on(orig_cid, date.fromisoformat(issued_day_str))
            usd = convert_with_rate(accepted, currency, inv_rate)
            refunds[(ev_ym, inv_region)] += sign * usd

    rows: list[MonthRow] = []
    for ym in _iter_yms(start_ym, end_ym):
        month_str = _fmt_ym(ym)
        for region in regions:
            key = (ym, region)
            rec = recurring[key]
            ref = refunds[key]
            rows.append(
                MonthRow(
                    month=month_str,
                    region=region,
                    recurring_cents=rec,
                    refund_cents=ref,
                    net_cents=rec - ref,
                    ending_mrr_cents=ending_mrr[key],
                    active_customers=active_count[key],
                    new_customers=new_count[key],
                    returning_customers=returning_count[key],
                    churned_customers=churned_count[key],
                )
            )
    return rows
