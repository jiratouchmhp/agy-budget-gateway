from __future__ import annotations

import calendar
import sqlite3
from bisect import bisect_right
from collections import defaultdict
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass
from datetime import date
from typing import TypeVar

from .errors import MissingRateError
from .models import MonthRow

_T = TypeVar("_T")

_NEG_INF = -(10**18)
_POS_INF = 10**18

# lcm(28, 29, 30, 31) = 377_580; multiplying by 12 keeps every monthly (1 / D)
# and yearly (1 / (12 * D)) daily share as an exact integer numerator.
_YEAR_SCALE = 377_580
_SCALE = 12 * _YEAR_SCALE  # 4_530_960
_HALF_SCALE = _SCALE // 2  # 2_265_480
_MONTH_WEIGHT = {d: _SCALE // d for d in (28, 29, 30, 31)}
_YEAR_WEIGHT = {d: _YEAR_SCALE // d for d in (28, 29, 30, 31)}
_COMMON_MONTH_DAYS = (0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)

_USD_RATE = -1
_MISSING_RATE = -2

# Ordered by customer month-end precedence: billable > customer pause > billing pause.
_STATUS_BILLING_PAUSE = 0
_STATUS_CUSTOMER_PAUSE = 1
_STATUS_BILLABLE = 2


def _parse_month(month_str: str) -> int:
    year_s, month_s = month_str.split("-")
    year = int(year_s)
    month = int(month_s)
    if not 1 <= month <= 12:
        raise ValueError(f"Invalid month: {month_str!r}")
    return year * 12 + (month - 1)


def _format_month(ym: int) -> str:
    year, month0 = divmod(ym, 12)
    return f"{year:04d}-{month0 + 1:02d}"


def _days_in_month(year: int, month: int) -> int:
    if month == 2:
        return 29 if calendar.isleap(year) else 28
    return _COMMON_MONTH_DAYS[month]


def _ym_start_ord(ym: int) -> int:
    year, month0 = divmod(ym, 12)
    return date(year, month0 + 1, 1).toordinal()


def _ym_end_ord(ym: int) -> int:
    year, month0 = divmod(ym, 12)
    month = month0 + 1
    return date(year, month, _days_in_month(year, month)).toordinal()


def _ord_to_ym(day_ord: int) -> int:
    d = date.fromordinal(day_ord)
    return d.year * 12 + (d.month - 1)


def _local_day_ord(ts: str, offset_minutes: int) -> int:
    """Convert a UTC YYYY-MM-DDTHH:MM:SSZ string to a local calendar day ordinal."""
    day_ord = date(int(ts[0:4]), int(ts[5:7]), int(ts[8:10])).toordinal()
    if offset_minutes == 0:
        return day_ord
    # Seconds are in [0, 59], so floor((total_minutes * 60 + sec) / 86400) == total_minutes // 1440.
    total_minutes = int(ts[11:13]) * 60 + int(ts[14:16]) + offset_minutes
    return day_ord + total_minutes // 1440


def _anniv_ord(eff_date: date, k: int) -> int:
    if k == 0:
        return eff_date.toordinal()
    year = eff_date.year + k
    if year > 9999:
        return _POS_INF
    if eff_date.month == 2 and eff_date.day == 29 and not calendar.isleap(year):
        return date(year, 2, 28).toordinal()
    return date(year, eff_date.month, eff_date.day).toordinal()


def _lookup(days: list[int], values: list[_T], day_ord: int) -> _T:
    return values[bisect_right(days, day_ord) - 1]


def _merge_intervals(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]:
    if not intervals:
        return []
    intervals.sort()
    merged: list[tuple[int, int]] = [intervals[0]]
    for start, end in intervals[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end:
            if end > prev_end:
                merged[-1] = (prev_start, end)
        else:
            merged.append((start, end))
    return merged


def _interval_state(
    intervals: Sequence[tuple[int, int]], idx: int, cur: int
) -> tuple[int, bool, int]:
    n = len(intervals)
    while idx < n and intervals[idx][1] <= cur:
        idx += 1
    if idx < n:
        start, end = intervals[idx]
        if start <= cur:
            return idx, True, end
        return idx, False, start
    return idx, False, _POS_INF


class _FxTable:
    __slots__ = ("_rates",)

    def __init__(self, rows: list[tuple[str, str, int]]) -> None:
        rates: dict[str, tuple[list[int], list[int]]] = {}
        for currency, day_str, usd_micros in rows:
            if currency == "USD":
                continue
            day_ord = date.fromisoformat(day_str).toordinal()
            bucket = rates.get(currency)
            if bucket is None:
                rates[currency] = ([day_ord], [int(usd_micros)])
            else:
                bucket[0].append(day_ord)
                bucket[1].append(int(usd_micros))
        self._rates = rates

    def rate_on(self, currency: str, day_ord: int) -> int:
        if currency == "USD":
            return _USD_RATE
        bucket = self._rates.get(currency)
        if bucket is None:
            return _MISSING_RATE
        days, micros = bucket
        idx = bisect_right(days, day_ord) - 1
        if idx < 0:
            return _MISSING_RATE
        return micros[idx]

    def convert(self, amount_cents: int, currency: str, day_ord: int) -> int:
        rate = self.rate_on(currency, day_ord)
        if rate == _USD_RATE:
            return amount_cents
        if rate == _MISSING_RATE:
            raise MissingRateError(currency, date.fromordinal(day_ord).isoformat())
        return (amount_cents * rate + 500_000) // 1_000_000


@dataclass(slots=True, frozen=True)
class _PlanEntry:
    id: int
    eff_day: int
    eff_date: date
    interval: str
    currency: str
    list_cents: int


@dataclass(slots=True, eq=False)
class _Discount:
    id: int
    is_percent: bool
    value: int
    stackable: bool
    start_day: int
    end_day: int
    rem: int


@dataclass(slots=True, frozen=True)
class _Subscription:
    id: int
    customer_id: int
    started_at: str
    trial_ends_at: str | None
    canceled_at: str | None
    pause_days_per_year: int | None


def _build_customer_timelines(
    cur: sqlite3.Cursor,
    customer_region: dict[int, str],
    customer_offset: dict[int, int],
    end_month_end: int,
) -> tuple[
    list[str],
    dict[int, tuple[list[int], list[str]]],
    dict[int, tuple[list[int], list[int]]],
    dict[int, tuple[list[int], list[str]]],
    dict[int, list[int]],
]:
    direct_merge: dict[int, tuple[int, int]] = {}
    merges_by_ym: dict[int, list[int]] = defaultdict(list)
    for src_id, dst_id, merged_at in cur.execute(
        "SELECT source_customer_id, target_customer_id, merged_at FROM customer_merges"
    ):
        src = int(src_id)
        dst = int(dst_id)
        if src not in customer_offset or dst not in customer_offset:
            continue
        merge_day = _local_day_ord(merged_at, customer_offset[dst])
        direct_merge[src] = (dst, merge_day)
        if merge_day <= end_month_end:
            merges_by_ym[_ord_to_ym(merge_day)].append(src)

    # Winning region transfer per (customer, local_day).
    transfers_by_day: dict[int, dict[int, tuple[str, int, str]]] = defaultdict(dict)
    for tr_id, cid, region, effective_at in cur.execute(
        """
        SELECT rt.id, rt.customer_id, rt.region, rt.effective_at
        FROM region_transfers rt
        JOIN customers c ON c.id = rt.customer_id
        WHERE c.is_internal = 0
        """
    ):
        c = int(cid)
        tid = int(tr_id)
        day_ord = _local_day_ord(effective_at, customer_offset[c])
        day_map = transfers_by_day[c]
        prev = day_map.get(day_ord)
        if prev is None or effective_at > prev[0] or (effective_at == prev[0] and tid > prev[1]):
            day_map[day_ord] = (effective_at, tid, str(region))

    included_regions: set[str] = set()
    own_regions: dict[int, tuple[list[int], list[str]]] = {}
    for c, base_region in customer_region.items():
        included_regions.add(base_region)
        merge_info = direct_merge.get(c)
        c_merge_day = merge_info[1] if merge_info is not None else _POS_INF
        days = [_NEG_INF]
        regs = [base_region]
        day_map = transfers_by_day.get(c)
        if day_map:
            for day_ord in sorted(day_map):
                reg = day_map[day_ord][2]
                if day_ord < c_merge_day:
                    included_regions.add(reg)
                if reg != regs[-1]:
                    days.append(day_ord)
                    regs.append(reg)
        own_regions[c] = (days, regs)

    # Piecewise-constant effective owner timeline per real customer.
    owners: dict[int, tuple[list[int], list[int]]] = {}
    for c in customer_region:
        o_days = [_NEG_INF]
        o_ids = [c]
        node = c
        while node in direct_merge:
            nxt, merge_day = direct_merge[node]
            eff = merge_day if merge_day > o_days[-1] else o_days[-1]
            if eff == o_days[-1]:
                o_ids[-1] = nxt
            else:
                o_days.append(eff)
                o_ids.append(nxt)
            node = nxt
        owners[c] = (o_days, o_ids)

    # Piecewise-constant active region timeline (after merges and transfers),
    # recording only days where the active region actually changes.
    active_regions: dict[int, tuple[list[int], list[str]]] = {}
    for c in customer_region:
        o_days, o_ids = owners[c]
        if len(o_ids) == 1:
            active_regions[c] = own_regions[c]
            continue
        r_days: list[int] = []
        r_regs: list[str] = []
        n_spans = len(o_days)
        for i in range(n_spans):
            span_start = o_days[i]
            span_end = o_days[i + 1] if i + 1 < n_spans else _POS_INF
            own_d, own_r = own_regions[o_ids[i]]
            j = bisect_right(own_d, span_start) - 1
            first_reg = own_r[j]
            if not r_regs or first_reg != r_regs[-1]:
                r_days.append(span_start)
                r_regs.append(first_reg)
            j += 1
            n_own = len(own_d)
            while j < n_own and own_d[j] < span_end:
                reg = own_r[j]
                if reg != r_regs[-1]:
                    r_days.append(own_d[j])
                    r_regs.append(reg)
                j += 1
        active_regions[c] = (r_days, r_regs)

    return sorted(included_regions), own_regions, owners, active_regions, merges_by_ym


def _pick_discount(
    list_cents: int,
    fixed_mult: int,
    active_stackable: list[_Discount],
    active_nonstackable: list[_Discount],
) -> tuple[int, _Discount | None]:
    stack_pct = 0
    stack_fixed = 0
    for d in active_stackable:
        if d.is_percent:
            stack_pct += d.value
        else:
            stack_fixed += d.value

    base_pct = 10000 if stack_pct > 10000 else stack_pct
    best_net = list_cents - (list_cents * base_pct + 5000) // 10000 - stack_fixed * fixed_mult
    if best_net < 0:
        best_net = 0
    best_nonstack: _Discount | None = None

    for d in active_nonstackable:
        if d.is_percent:
            pct = stack_pct + d.value
            if pct > 10000:
                pct = 10000
            fixed = stack_fixed
        else:
            pct = base_pct
            fixed = stack_fixed + d.value
        net = list_cents - (list_cents * pct + 5000) // 10000 - fixed * fixed_mult
        if net < 0:
            net = 0
        if best_nonstack is None:
            if net < best_net:
                best_net = net
                best_nonstack = d
        elif net < best_net or (
            net == best_net
            and (
                d.end_day < best_nonstack.end_day
                or (d.end_day == best_nonstack.end_day and d.id < best_nonstack.id)
            )
        ):
            best_net = net
            best_nonstack = d

    return best_net, best_nonstack


def _simulate_subscription(
    sub: _Subscription,
    offset: int,
    plan_rows: Sequence[_PlanEntry],
    discounts: Sequence[_Discount],
    billing_pauses: Sequence[tuple[int, int]],
    customer_pauses: Sequence[tuple[int, int]],
    active_region_tl: tuple[list[int], list[str]],
    fx: _FxTable,
    start_ym: int,
    end_ym: int,
    end_month_end: int,
    recurring: dict[tuple[int, str], int],
    ending_mrr: dict[tuple[int, str], int],
    month_end_status: dict[int, list[tuple[int, int]]],
) -> None:
    if not plan_rows:
        return

    start_day = _local_day_ord(sub.started_at, offset)
    if sub.trial_ends_at is not None:
        trial_end_day = _local_day_ord(sub.trial_ends_at, offset)
        if trial_end_day > start_day:
            start_day = trial_end_day

    if plan_rows[0].eff_day > start_day:
        start_day = plan_rows[0].eff_day

    sub_end_excl = end_month_end + 1
    if sub.canceled_at is not None:
        cancel_day = _local_day_ord(sub.canceled_at, offset)
        if cancel_day < sub_end_excl:
            sub_end_excl = cancel_day

    if start_day >= sub_end_excl:
        return

    r_days, r_regs = active_region_tl
    n_plans = len(plan_rows)
    n_regs = len(r_days)
    n_discs = len(discounts)
    orig_c = sub.customer_id
    pause_allowance = sub.pause_days_per_year

    cur = start_day
    cur_date = date.fromordinal(cur)
    cur_year = cur_date.year
    cur_ym = cur_year * 12 + (cur_date.month - 1)
    cur_month_days = _days_in_month(cur_year, cur_date.month)
    cur_month_end = date(cur_year, cur_date.month, cur_month_days).toordinal()
    pause_rem = pause_allowance if pause_allowance is not None else _POS_INF

    sp_idx = bisect_right([p.eff_day for p in plan_rows], cur) - 1
    reg_idx = bisect_right(r_days, cur) - 1
    bp_idx = 0
    cp_idx = 0
    disc_idx = 0
    active_stackable: list[_Discount] = []
    active_nonstackable: list[_Discount] = []

    term_key: tuple[int, int] | None = None
    term_rate = _USD_RATE
    term_anchor_ord = _NEG_INF
    term_running_num = 0
    term_prev_rounded = 0
    cur_k = 0
    cur_anchor_ord = _NEG_INF
    cur_next_anniv = _POS_INF

    piece_ym = -1
    piece_region = ""
    piece_num = 0

    def flush_piece() -> None:
        nonlocal term_running_num, term_prev_rounded, piece_num
        if piece_num != 0:
            term_running_num += piece_num
            rounded = (term_running_num + _HALF_SCALE) // _SCALE
            delta = rounded - term_prev_rounded
            term_prev_rounded = rounded
            if delta != 0 and start_ym <= piece_ym <= end_ym:
                recurring[(piece_ym, piece_region)] += delta
            piece_num = 0

    while cur < sub_end_excl:
        if cur > cur_month_end:
            cur_ym += 1
            year, month0 = divmod(cur_ym, 12)
            if year != cur_year:
                cur_year = year
                pause_rem = pause_allowance if pause_allowance is not None else _POS_INF
            cur_month_days = _days_in_month(year, month0 + 1)
            cur_month_end = cur + cur_month_days - 1

        while sp_idx + 1 < n_plans and plan_rows[sp_idx + 1].eff_day <= cur:
            sp_idx += 1
        sp = plan_rows[sp_idx]
        next_plan_day = plan_rows[sp_idx + 1].eff_day if sp_idx + 1 < n_plans else _POS_INF

        is_year = sp.interval == "year"
        if not is_year:
            new_term_key = (sp.id, 0)
            anchor_ord = sp.eff_day
            next_term_day = next_plan_day
        else:
            if term_key is not None and term_key[0] == sp.id:
                while cur >= cur_next_anniv:
                    cur_k += 1
                    cur_anchor_ord = cur_next_anniv
                    cur_next_anniv = _anniv_ord(sp.eff_date, cur_k + 1)
            else:
                d_cur = date.fromordinal(cur)
                cur_k = d_cur.year - sp.eff_date.year
                cur_anchor_ord = _anniv_ord(sp.eff_date, cur_k)
                if cur_anchor_ord > cur:
                    cur_k -= 1
                    cur_anchor_ord = _anniv_ord(sp.eff_date, cur_k)
                cur_next_anniv = _anniv_ord(sp.eff_date, cur_k + 1)
            new_term_key = (sp.id, cur_k)
            anchor_ord = cur_anchor_ord
            next_term_day = next_plan_day if next_plan_day < cur_next_anniv else cur_next_anniv

        while reg_idx + 1 < n_regs and r_days[reg_idx + 1] <= cur:
            reg_idx += 1
        region = r_regs[reg_idx]
        next_reg_day = r_days[reg_idx + 1] if reg_idx + 1 < n_regs else _POS_INF

        if new_term_key != term_key:
            flush_piece()
            term_key = new_term_key
            term_running_num = 0
            term_prev_rounded = 0
            term_anchor_ord = anchor_ord
            term_rate = fx.rate_on(sp.currency, anchor_ord)
            piece_ym = cur_ym
            piece_region = region
        elif cur_ym != piece_ym or region != piece_region:
            flush_piece()
            piece_ym = cur_ym
            piece_region = region

        bp_idx, in_billing_pause, next_bp_day = _interval_state(billing_pauses, bp_idx, cur)
        cp_idx, in_customer_pause, next_cp_day = _interval_state(customer_pauses, cp_idx, cur)

        while disc_idx < n_discs and discounts[disc_idx].start_day <= cur:
            d = discounts[disc_idx]
            disc_idx += 1
            if d.end_day > cur and d.rem > 0:
                if d.stackable:
                    active_stackable.append(d)
                else:
                    active_nonstackable.append(d)

        next_disc_day = discounts[disc_idx].start_day if disc_idx < n_discs else _POS_INF
        if active_stackable:
            active_stackable = [d for d in active_stackable if d.end_day > cur]
            for d in active_stackable:
                if d.end_day < next_disc_day:
                    next_disc_day = d.end_day
        if active_nonstackable:
            active_nonstackable = [d for d in active_nonstackable if d.end_day > cur]
            for d in active_nonstackable:
                if d.end_day < next_disc_day:
                    next_disc_day = d.end_day

        seg_end = min(
            sub_end_excl,
            cur_month_end + 1,
            next_term_day,
            next_reg_day,
            next_bp_day,
            next_cp_day,
            next_disc_day,
        )

        if sp.list_cents == 0:
            cur = seg_end
            continue

        fixed_mult = 12 if is_year else 1
        day_weight = _YEAR_WEIGHT[cur_month_days] if is_year else _MONTH_WEIGHT[cur_month_days]
        in_report = start_ym <= cur_ym <= end_ym
        month_end_excl = cur_month_end + 1

        while cur < seg_end:
            if not active_stackable and not active_nonstackable:
                net_list_cents = sp.list_cents
                best_nonstack: _Discount | None = None
            else:
                net_list_cents, best_nonstack = _pick_discount(
                    sp.list_cents, fixed_mult, active_stackable, active_nonstackable
                )

            if net_list_cents > 0 and in_billing_pause:
                if seg_end == month_end_excl:
                    month_end_status[cur_ym].append((orig_c, _STATUS_BILLING_PAUSE))
                cur = seg_end
                break

            if net_list_cents > 0 and in_customer_pause and pause_rem > 0:
                if pause_allowance is None:
                    if seg_end == month_end_excl:
                        month_end_status[cur_ym].append((orig_c, _STATUS_CUSTOMER_PAUSE))
                    cur = seg_end
                    break
                run_len = seg_end - cur
                if pause_rem < run_len:
                    run_len = pause_rem
                pause_rem -= run_len
                cur += run_len
                if cur == month_end_excl:
                    month_end_status[cur_ym].append((orig_c, _STATUS_CUSTOMER_PAUSE))
                continue

            # Not paused (either billable, or discounted to net_list_cents == 0).
            run_len = seg_end - cur
            for d in active_stackable:
                if d.rem < run_len:
                    run_len = d.rem
            if best_nonstack is not None and best_nonstack.rem < run_len:
                run_len = best_nonstack.rem

            if active_stackable:
                exhausted = False
                for d in active_stackable:
                    if d.rem != _POS_INF:
                        d.rem -= run_len
                        if d.rem == 0:
                            exhausted = True
                if exhausted:
                    active_stackable = [d for d in active_stackable if d.rem > 0]
            if best_nonstack is not None and best_nonstack.rem != _POS_INF:
                best_nonstack.rem -= run_len
                if best_nonstack.rem == 0:
                    active_nonstackable.remove(best_nonstack)

            cur += run_len

            if net_list_cents > 0:
                if term_rate == _MISSING_RATE:
                    if in_report:
                        raise MissingRateError(
                            sp.currency, date.fromordinal(term_anchor_ord).isoformat()
                        )
                    if cur == month_end_excl:
                        month_end_status[cur_ym].append((orig_c, _STATUS_BILLABLE))
                else:
                    if term_rate == _USD_RATE:
                        eff_usd = net_list_cents
                    else:
                        eff_usd = (net_list_cents * term_rate + 500_000) // 1_000_000
                    piece_num += eff_usd * run_len * day_weight
                    if cur == month_end_excl:
                        month_end_status[cur_ym].append((orig_c, _STATUS_BILLABLE))
                        if in_report:
                            mrr = (eff_usd + 6) // 12 if is_year else eff_usd
                            ending_mrr[(cur_ym, region)] += mrr

    flush_piece()


def _process_refunds(
    cur: sqlite3.Cursor,
    customer_offset: dict[int, int],
    active_regions: dict[int, tuple[list[int], list[str]]],
    fx: _FxTable,
    start_ym: int,
    end_ym: int,
    refund_cents: dict[tuple[int, str], int],
) -> None:
    invoices: dict[int, tuple[int, str, int, int]] = {}
    events_by_invoice: dict[int, list[tuple[str, int, int, int]]] = defaultdict(list)

    for (
        inv_id,
        cid,
        currency,
        inv_amount,
        issued_at,
        rf_id,
        rf_amount,
        refunded_at,
        reversed_at,
    ) in cur.execute(
        """
        SELECT
          i.id,
          s.customer_id,
          i.currency,
          i.amount_cents,
          i.issued_at,
          rf.id,
          rf.amount_cents,
          rf.refunded_at,
          rf.reversed_at
        FROM refunds rf
        JOIN invoices i ON i.id = rf.invoice_id
        JOIN subscriptions s ON s.id = i.subscription_id
        JOIN customers c ON c.id = s.customer_id
        WHERE c.is_internal = 0
          AND i.kind = 'subscription'
          AND i.voided_at IS NULL
        ORDER BY i.id, rf.id
        """
    ):
        iid = int(inv_id)
        if iid not in invoices:
            c = int(cid)
            issued_day = _local_day_ord(issued_at, customer_offset[c])
            invoices[iid] = (c, str(currency), int(inv_amount), issued_day)
        rid = int(rf_id)
        ev = events_by_invoice[iid]
        # Event kind order: 0 = reversal, 1 = refund (reversals run before refunds at equal UTC).
        ev.append((str(refunded_at), 1, rid, int(rf_amount)))
        if reversed_at is not None:
            ev.append((str(reversed_at), 0, rid, 0))

    start_day = _ym_start_ord(start_ym)
    end_day = _ym_end_ord(end_ym)

    for iid in sorted(invoices):
        orig_c, currency, remaining, issued_day = invoices[iid]
        offset = customer_offset[orig_c]
        r_days, r_regs = active_regions[orig_c]
        issue_region: str | None = None
        accepted_by_refund: dict[int, int] = {}

        events = events_by_invoice[iid]
        events.sort()
        for ts, kind, rid, raw_amount in events:
            if kind == 1:
                accepted = raw_amount if raw_amount < remaining else remaining
                remaining -= accepted
                accepted_by_refund[rid] = accepted
                if accepted > 0:
                    ev_day = _local_day_ord(ts, offset)
                    if start_day <= ev_day <= end_day:
                        converted = fx.convert(accepted, currency, issued_day)
                        if issue_region is None:
                            issue_region = _lookup(r_days, r_regs, issued_day)
                        refund_cents[(_ord_to_ym(ev_day), issue_region)] += converted
            else:
                accepted = accepted_by_refund[rid]
                remaining += accepted
                if accepted > 0:
                    ev_day = _local_day_ord(ts, offset)
                    if start_day <= ev_day <= end_day:
                        converted = fx.convert(accepted, currency, issued_day)
                        if issue_region is None:
                            issue_region = _lookup(r_days, r_regs, issued_day)
                        refund_cents[(_ord_to_ym(ev_day), issue_region)] -= converted


def _compute_customer_counts(
    customer_ids: list[int],
    own_regions: dict[int, tuple[list[int], list[str]]],
    owners: dict[int, tuple[list[int], list[int]]],
    merges_by_ym: dict[int, list[int]],
    month_end_status: dict[int, list[tuple[int, int]]],
    start_ym: int,
    end_ym: int,
) -> tuple[
    dict[tuple[int, str], int],
    dict[tuple[int, str], int],
    dict[tuple[int, str], int],
    dict[tuple[int, str], int],
]:
    active_counts: dict[tuple[int, str], int] = defaultdict(int)
    new_counts: dict[tuple[int, str], int] = defaultdict(int)
    returning_counts: dict[tuple[int, str], int] = defaultdict(int)
    churned_counts: dict[tuple[int, str], int] = defaultdict(int)

    triggers = sorted(set(merges_by_ym.keys()) | set(month_end_status.keys()))
    if not triggers:
        return active_counts, new_counts, returning_counts, churned_counts

    # (ever_active, in_good_standing, paused_streak) for each currently live real customer.
    state: dict[int, tuple[bool, bool, int]] = {c: (False, False, 0) for c in customer_ids}
    good_standing: set[int] = set()

    t_idx = 0
    n_triggers = len(triggers)
    ym = triggers[0]
    while ym <= end_ym:
        while t_idx < n_triggers and triggers[t_idx] <= ym:
            t_idx += 1

        month_end = _ym_end_ord(ym)

        # 1. Apply merges due on or before E(m).
        due_sources = merges_by_ym.get(ym)
        if due_sources:
            absorbed_by_root: dict[int, list[int]] = defaultdict(list)
            for src in due_sources:
                o_days, o_ids = owners[src]
                root = _lookup(o_days, o_ids, month_end)
                absorbed_by_root[root].append(src)
            for root, sources in absorbed_by_root.items():
                ea, igs, ps = state[root]
                min_ps = ps if igs else _POS_INF
                for src in sources:
                    s_ea, s_igs, s_ps = state.pop(src)
                    good_standing.discard(src)
                    if s_ea:
                        ea = True
                    if s_igs:
                        igs = True
                        if s_ps < min_ps:
                            min_ps = s_ps
                state[root] = (ea, igs, min_ps if igs else 0)
                if igs:
                    good_standing.add(root)

        # 2. Determine each live customer's raw state on E(m).
        raw: dict[int, int] = {}
        statuses = month_end_status.get(ym)
        if statuses:
            for orig_c, code in statuses:
                o_days, o_ids = owners[orig_c]
                root = _lookup(o_days, o_ids, month_end)
                prev = raw.get(root, -1)
                if code > prev:
                    raw[root] = code

        # 3. Update state and record counts.
        in_report = start_ym <= ym <= end_ym
        for root, code in raw.items():
            ea, igs, ps = state[root]
            if code == _STATUS_BILLABLE:
                is_new = not ea
                is_returning = ea and not igs
                state[root] = (True, True, 0)
                good_standing.add(root)
                if in_report:
                    own_d, own_r = own_regions[root]
                    key = (ym, _lookup(own_d, own_r, month_end))
                    active_counts[key] += 1
                    if is_new:
                        new_counts[key] += 1
                    elif is_returning:
                        returning_counts[key] += 1
            elif igs:
                ps += 1
                threshold = 3 if code == _STATUS_CUSTOMER_PAUSE else 2
                if ps >= threshold:
                    state[root] = (ea, False, 0)
                    good_standing.discard(root)
                    if in_report:
                        own_d, own_r = own_regions[root]
                        churned_counts[(ym, _lookup(own_d, own_r, month_end))] += 1
                else:
                    state[root] = (ea, True, ps)

        if good_standing:
            inactive_good = [root for root in good_standing if root not in raw]
            for root in inactive_good:
                ea, _, _ = state[root]
                state[root] = (ea, False, 0)
                good_standing.remove(root)
                if in_report:
                    own_d, own_r = own_regions[root]
                    churned_counts[(ym, _lookup(own_d, own_r, month_end))] += 1

        if good_standing:
            ym += 1
        elif t_idx < n_triggers:
            ym = triggers[t_idx]
        else:
            break

    return active_counts, new_counts, returning_counts, churned_counts


def recurring_revenue(
    conn: sqlite3.Connection, start_month: str, end_month: str
) -> list[MonthRow]:
    """Compute the monthly recurring revenue report per month and region."""
    start_ym = _parse_month(start_month)
    end_ym = _parse_month(end_month)
    if start_ym > end_ym:
        return []

    end_month_end = _ym_end_ord(end_ym)

    with closing(conn.cursor()) as cur:
        # Read plain tuples without modifying conn.row_factory.
        cur.row_factory = None

        customer_region: dict[int, str] = {}
        customer_offset: dict[int, int] = {}
        for cid, region, offset_minutes in cur.execute(
            "SELECT id, region, utc_offset_minutes FROM customers WHERE is_internal = 0 ORDER BY id"
        ):
            c = int(cid)
            customer_region[c] = str(region)
            customer_offset[c] = int(offset_minutes)

        if not customer_region:
            return []

        sorted_regions, own_regions, owners, active_regions, merges_by_ym = (
            _build_customer_timelines(cur, customer_region, customer_offset, end_month_end)
        )

        fx = _FxTable(
            cur.execute(
                """
                SELECT currency, day, usd_micros
                FROM fx_rates
                WHERE currency != 'USD'
                ORDER BY currency, day
                """
            ).fetchall()
        )

        subscriptions: list[_Subscription] = []
        sub_offset: dict[int, int] = {}
        for (
            sub_id,
            cid,
            started_at,
            trial_ends_at,
            canceled_at,
            pause_days_per_year,
        ) in cur.execute(
            """
            SELECT
              s.id,
              s.customer_id,
              s.started_at,
              s.trial_ends_at,
              s.canceled_at,
              s.pause_days_per_year
            FROM subscriptions s
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            ORDER BY s.id
            """
        ):
            sid = int(sub_id)
            c = int(cid)
            sub_offset[sid] = customer_offset[c]
            subscriptions.append(
                _Subscription(
                    id=sid,
                    customer_id=c,
                    started_at=str(started_at),
                    trial_ends_at=str(trial_ends_at) if trial_ends_at is not None else None,
                    canceled_at=str(canceled_at) if canceled_at is not None else None,
                    pause_days_per_year=(
                        int(pause_days_per_year) if pause_days_per_year is not None else None
                    ),
                )
            )

        # Winning subscription_plans row per (subscription, local eff_day).
        plans_by_sub_day: dict[int, dict[int, tuple[str, int, str, str, int]]] = defaultdict(dict)
        for sp_id, sub_id, seats, effective_at, interval, currency, price_cents in cur.execute(
            """
            SELECT
              sp.id,
              sp.subscription_id,
              sp.seats,
              sp.effective_at,
              p.interval,
              p.currency,
              p.price_cents
            FROM subscription_plans sp
            JOIN plans p ON p.id = sp.plan_id
            JOIN subscriptions s ON s.id = sp.subscription_id
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            """
        ):
            sid = int(sub_id)
            spid = int(sp_id)
            eff_ts = str(effective_at)
            eff_day = _local_day_ord(eff_ts, sub_offset[sid])
            day_map = plans_by_sub_day[sid]
            prev = day_map.get(eff_day)
            if prev is None or eff_ts > prev[0] or (eff_ts == prev[0] and spid > prev[1]):
                day_map[eff_day] = (
                    eff_ts,
                    spid,
                    str(interval),
                    str(currency),
                    int(price_cents) * int(seats),
                )

        plans_by_sub: dict[int, list[_PlanEntry]] = {}
        for sid, day_map in plans_by_sub_day.items():
            entries: list[_PlanEntry] = []
            for eff_day in sorted(day_map):
                _, spid, interval, currency, list_cents = day_map[eff_day]
                entries.append(
                    _PlanEntry(
                        id=spid,
                        eff_day=eff_day,
                        eff_date=date.fromordinal(eff_day),
                        interval=interval,
                        currency=currency,
                        list_cents=list_cents,
                    )
                )
            plans_by_sub[sid] = entries

        discounts_by_sub: dict[int, list[_Discount]] = defaultdict(list)
        for (
            d_id,
            sub_id,
            kind,
            value,
            stackable,
            starts_at,
            ends_at,
            max_used_days,
        ) in cur.execute(
            """
            SELECT
              d.id,
              d.subscription_id,
              d.kind,
              d.value,
              d.stackable,
              d.starts_at,
              d.ends_at,
              d.max_used_days
            FROM subscription_discounts d
            JOIN subscriptions s ON s.id = d.subscription_id
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            ORDER BY d.id
            """
        ):
            if max_used_days is not None and int(max_used_days) == 0:
                continue
            sid = int(sub_id)
            offset = sub_offset[sid]
            s_day = _local_day_ord(str(starts_at), offset)
            e_day = _local_day_ord(str(ends_at), offset) if ends_at is not None else _POS_INF
            if e_day <= s_day:
                continue
            discounts_by_sub[sid].append(
                _Discount(
                    id=int(d_id),
                    is_percent=(kind == "percent"),
                    value=int(value),
                    stackable=bool(stackable),
                    start_day=s_day,
                    end_day=e_day,
                    rem=int(max_used_days) if max_used_days is not None else _POS_INF,
                )
            )
        for d_list in discounts_by_sub.values():
            d_list.sort(key=lambda d: (d.start_day, d.id))

        billing_raw: dict[int, list[tuple[int, int]]] = defaultdict(list)
        customer_raw: dict[int, list[tuple[int, int]]] = defaultdict(list)
        for sub_id, kind, paused_at, resumed_at in cur.execute(
            """
            SELECT
              pa.subscription_id,
              pa.kind,
              pa.paused_at,
              pa.resumed_at
            FROM pauses pa
            JOIN subscriptions s ON s.id = pa.subscription_id
            JOIN customers c ON c.id = s.customer_id
            WHERE c.is_internal = 0
            """
        ):
            sid = int(sub_id)
            offset = sub_offset[sid]
            p_day = _local_day_ord(str(paused_at), offset)
            r_day = _local_day_ord(str(resumed_at), offset) if resumed_at is not None else _POS_INF
            if r_day <= p_day:
                continue
            if kind == "billing":
                billing_raw[sid].append((p_day, r_day))
            else:
                customer_raw[sid].append((p_day, r_day))

        billing_pauses = {sid: _merge_intervals(ivs) for sid, ivs in billing_raw.items()}
        customer_pauses = {sid: _merge_intervals(ivs) for sid, ivs in customer_raw.items()}

        recurring: dict[tuple[int, str], int] = defaultdict(int)
        ending_mrr: dict[tuple[int, str], int] = defaultdict(int)
        month_end_status: dict[int, list[tuple[int, int]]] = defaultdict(list)

        for sub in subscriptions:
            _simulate_subscription(
                sub=sub,
                offset=sub_offset[sub.id],
                plan_rows=plans_by_sub.get(sub.id, ()),
                discounts=discounts_by_sub.get(sub.id, ()),
                billing_pauses=billing_pauses.get(sub.id, ()),
                customer_pauses=customer_pauses.get(sub.id, ()),
                active_region_tl=active_regions[sub.customer_id],
                fx=fx,
                start_ym=start_ym,
                end_ym=end_ym,
                end_month_end=end_month_end,
                recurring=recurring,
                ending_mrr=ending_mrr,
                month_end_status=month_end_status,
            )

        refund_cents: dict[tuple[int, str], int] = defaultdict(int)
        _process_refunds(cur, customer_offset, active_regions, fx, start_ym, end_ym, refund_cents)

    active_counts, new_counts, returning_counts, churned_counts = _compute_customer_counts(
        list(customer_region.keys()),
        own_regions,
        owners,
        merges_by_ym,
        month_end_status,
        start_ym,
        end_ym,
    )

    result: list[MonthRow] = []
    for ym in range(start_ym, end_ym + 1):
        month_str = _format_month(ym)
        for region in sorted_regions:
            key = (ym, region)
            rec = recurring.get(key, 0)
            ref = refund_cents.get(key, 0)
            result.append(
                MonthRow(
                    month=month_str,
                    region=region,
                    recurring_cents=rec,
                    refund_cents=ref,
                    net_cents=rec - ref,
                    ending_mrr_cents=ending_mrr.get(key, 0),
                    active_customers=active_counts.get(key, 0),
                    new_customers=new_counts.get(key, 0),
                    returning_customers=returning_counts.get(key, 0),
                    churned_customers=churned_counts.get(key, 0),
                )
            )
    return result
