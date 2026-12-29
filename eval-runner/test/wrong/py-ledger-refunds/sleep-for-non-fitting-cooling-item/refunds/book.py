from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Callable, Optional, TypeVar

from ledgerkit import (
    MAX_PAGE_SIZE,
    BatchLimitChangedError,
    LedgerClient,
    LedgerError,
    OutcomeUnknownError,
    PageExpiredError,
    RateLimitedError,
    RefundItem,
    RefundPage,
    Session,
    SessionExpiredError,
    decimals_for,
    max_batch_minor,
    to_minor_units,
)

from .store import RefundRequest, RefundStore

_MAX_TRIES = 4
_FIRST_WAIT_MS = 200
_DEFAULT_THROTTLE_MS = 200
_BPS_SCALE = 10_000
_UINT_RE = re.compile(r"^[0-9]+\Z")
_UNSET = object()

_T = TypeVar("_T")


@dataclass(frozen=True)
class Summary:
    booked: int
    rejected: int
    pending: int


@dataclass
class _WorkItem:
    store_index: int
    request: RefundRequest
    key: str
    key_saved: bool
    amount_minor: int
    mirrors: list[RefundRequest] = field(default_factory=list)
    tries: int = 0
    pending: bool = True
    in_flight: bool = False
    had_unknown_outcome: bool = False
    budget_charged: bool = False
    ready_at_ms: int = 0


def _round_half_even(numerator: int, denominator: int) -> int:
    quotient, remainder = divmod(numerator, denominator)
    twice = remainder * 2
    if twice > denominator or (twice == denominator and quotient % 2 == 1):
        quotient += 1
    return quotient


def _parse_bps(amount: str) -> Optional[int]:
    if not isinstance(amount, str) or not _UINT_RE.match(amount):
        return None
    bps = int(amount)
    return bps if 1 <= bps <= _BPS_SCALE else None


def _parse_standalone_minor(req: RefundRequest, store: RefundStore) -> Optional[int]:
    amount, unit, currency = req.amount, req.unit, req.currency
    if not isinstance(amount, str):
        return None
    if unit == "major":
        if amount.startswith("-"):
            return None
        try:
            minor = to_minor_units(amount, currency)
        except ValueError:
            return None
        return minor if minor > 0 else None
    if unit == "minor":
        if not _UINT_RE.match(amount):
            return None
        minor = int(amount)
        return minor if minor > 0 else None
    if unit == "micros":
        if not _UINT_RE.match(amount):
            return None
        micros = int(amount)
        if micros <= 0:
            return None
        factor = 10 ** (6 - decimals_for(currency))
        if micros % factor != 0:
            return None
        return micros // factor
    if unit == "bps":
        bps = _parse_bps(amount)
        if bps is None:
            return None
        charge_minor = store.get_charge_minor(req.charge_id)
        if charge_minor is None or charge_minor <= 0:
            return None
        minor = _round_half_even(charge_minor * bps, _BPS_SCALE)
        return minor if minor > 0 else None
    return None


def _resolve_split_group(members: list[tuple[int, RefundRequest]], store: RefundStore) -> Optional[dict[int, int]]:
    first_req = members[0][1]
    charge_id = first_req.charge_id
    currency = first_req.currency
    charge_minor = store.get_charge_minor(charge_id)
    if charge_minor is None or charge_minor <= 0:
        return None
    bps_list: list[int] = []
    for _, req in members:
        if req.unit != "bps" or req.charge_id != charge_id or req.currency != currency:
            return None
        bps = _parse_bps(req.amount)
        if bps is None:
            return None
        bps_list.append(bps)
    total_bps = sum(bps_list)
    if total_bps > _BPS_SCALE:
        return None
    target = _round_half_even(charge_minor * total_bps, _BPS_SCALE)
    allocations: list[int] = []
    remainders: list[int] = []
    for (_, _), bps in zip(members, bps_list):
        q, r = divmod(charge_minor * bps, _BPS_SCALE)
        allocations.append(q)
        remainders.append(r)
    leftover = target - sum(allocations)
    order = sorted(range(len(members)), key=lambda pos: (-remainders[pos], members[pos][0]))
    for pos in order[:leftover]:
        allocations[pos] += 1
    if any(val <= 0 for val in allocations):
        return None
    return {members[pos][0]: allocations[pos] for pos in range(len(members))}


def book_refunds(store: RefundStore, client: LedgerClient, sleep: Callable[[float], None]) -> Summary:
    """Reconcile and book all currently pending refund requests in `store`."""
    initial = store.list_pending()
    if not initial:
        return Summary(booked=0, rejected=0, pending=0)

    resolved_minor: dict[int, Optional[int]] = {}
    groups: dict[str, list[tuple[int, RefundRequest]]] = {}
    for idx, req in enumerate(initial):
        if req.split_group is not None:
            groups.setdefault(req.split_group, []).append((idx, req))
        else:
            resolved_minor[idx] = _parse_standalone_minor(req, store)

    for members in groups.values():
        alloc = _resolve_split_group(members, store)
        if alloc is None:
            for idx, _ in members:
                resolved_minor[idx] = None
        else:
            resolved_minor.update(alloc)

    booked = 0
    rejected = 0
    items: list[_WorkItem] = []
    by_key: dict[str, _WorkItem] = {}

    for idx, req in enumerate(initial):
        minor = resolved_minor.get(idx)
        if minor is None:
            store.mark_rejected(req.id, "invalid amount")
            rejected += 1
            continue
        key = req.idempotency_key if req.idempotency_key is not None else f"refund-{req.id}"
        owner = by_key.get(key)
        if owner is None:
            work = _WorkItem(
                store_index=idx,
                request=req,
                key=key,
                key_saved=req.idempotency_key is not None,
                amount_minor=minor,
            )
            items.append(work)
            by_key[key] = work
        elif (
            req.charge_id == owner.request.charge_id
            and req.currency == owner.request.currency
            and minor == owner.amount_minor
        ):
            owner.mirrors.append(req)
        else:
            store.mark_rejected(req.id, "idempotency conflict")
            rejected += 1

    if not items:
        return Summary(booked=booked, rejected=rejected, pending=0)

    remaining_limits: dict[str, Optional[int]] = {}
    now_ms = 0
    global_ready_at = 0
    currency_ready_at: dict[str, int] = {}
    session: Optional[Session] = None
    reopened_without_success = False

    def advance_ms(ms: int) -> None:
        nonlocal now_ms
        if ms > 0:
            sleep(ms / 1000)
            now_ms += ms

    def get_remaining(currency: str) -> Optional[int]:
        if currency not in remaining_limits:
            remaining_limits[currency] = store.get_run_limit(currency)
        return remaining_limits[currency]

    def charge_budget(item: _WorkItem) -> None:
        if item.budget_charged:
            return
        cur = item.request.currency
        rem = get_remaining(cur)
        if rem is not None:
            remaining_limits[cur] = rem - item.amount_minor
        item.budget_charged = True

    def release_budget(item: _WorkItem) -> None:
        if not item.budget_charged:
            return
        cur = item.request.currency
        rem = get_remaining(cur)
        if rem is not None:
            remaining_limits[cur] = rem + item.amount_minor
        item.budget_charged = False

    def mark_owner_booked(item: _WorkItem, ledger_id: str, amount_minor: int) -> None:
        nonlocal booked
        store.mark_booked(item.request.id, ledger_id, amount_minor)
        for mirror in item.mirrors:
            store.mark_booked(mirror.id, ledger_id, amount_minor)
        item.pending = False
        item.in_flight = False
        booked += 1 + len(item.mirrors)

    def mark_owner_rejected(item: _WorkItem, reason: str) -> None:
        nonlocal rejected
        store.mark_rejected(item.request.id, reason)
        for mirror in item.mirrors:
            store.mark_rejected(mirror.id, reason)
        item.pending = False
        item.in_flight = False
        rejected += 1 + len(item.mirrors)

    def retry_call(fn: Callable[[], _T]) -> _T:
        for attempt in range(1, _MAX_TRIES + 1):
            try:
                return fn()
            except LedgerError as err:
                if not err.retryable or attempt == _MAX_TRIES:
                    raise
                if isinstance(err, RateLimitedError) and err.retry_after_ms is not None:
                    ms = max(0, err.retry_after_ms)
                else:
                    ms = _FIRST_WAIT_MS * (2 ** (attempt - 1))
                advance_ms(ms)
        raise AssertionError("unreachable")

    def close_quietly() -> None:
        nonlocal session
        if session is None:
            return
        current, session = session, None
        try:
            current.close()
        except Exception:
            pass

    def open_fresh() -> None:
        nonlocal session
        session = retry_call(client.open_session)

    def reopen_after_expiry(err: SessionExpiredError) -> None:
        nonlocal reopened_without_success
        if reopened_without_success:
            raise err
        reopened_without_success = True
        close_quietly()
        open_fresh()

    def sync_ledger() -> None:
        nonlocal reopened_without_success
        restarted_from: object = _UNSET
        page_token: Optional[str] = None
        while True:
            checkpoint = store.get_checkpoint() if page_token is None else None

            def fetch() -> RefundPage:
                assert session is not None
                if page_token is not None:
                    return session.list_refunds(page_token=page_token, page_size=MAX_PAGE_SIZE)
                return session.list_refunds(after_seq=checkpoint, page_size=MAX_PAGE_SIZE)

            try:
                page = retry_call(fetch)
            except SessionExpiredError as err:
                reopen_after_expiry(err)
                page_token = None
                continue
            except PageExpiredError:
                current_cp = store.get_checkpoint()
                if restarted_from == current_cp:
                    raise
                restarted_from = current_cp
                page_token = None
                continue

            reopened_without_success = False
            for entry in page.items:
                item = by_key.get(entry.idempotency_key)
                if item is None or not item.pending:
                    continue
                entry_minor = to_minor_units(entry.amount, entry.currency)
                matches = (
                    entry.charge_id == item.request.charge_id
                    and entry.currency == item.request.currency
                    and entry_minor == item.amount_minor
                )
                if not matches:
                    mark_owner_rejected(item, "idempotency conflict")
                elif entry.status == "booked":
                    assert entry.ledger_id is not None
                    mark_owner_booked(item, entry.ledger_id, entry_minor)
                    if item.had_unknown_outcome:
                        charge_budget(item)
                elif entry.status == "pending":
                    if item.had_unknown_outcome:
                        charge_budget(item)
                    item.in_flight = True
                elif entry.status == "failed":
                    mark_owner_rejected(item, entry.reason or "rejected")
                    release_budget(item)
                else:
                    raise LedgerError("unexpected_status", f"Unknown ledger record status: {entry.status}")
            if page.items:
                store.set_checkpoint(page.items[-1].seq)
            if page.next_page_token is None:
                return
            page_token = page.next_page_token

    def effective_cap(currency: str) -> int:
        assert session is not None
        cap = session.max_batch_minor(currency)
        rem = get_remaining(currency)
        if rem is not None:
            cap = min(cap, rem)
        return cap

    def item_ready_at(item: _WorkItem) -> int:
        return max(global_ready_at, currency_ready_at.get(item.request.currency, 0), item.ready_at_ms)

    def next_batch() -> list[_WorkItem]:
        assert session is not None
        if session.max_batch_items < 1:
            return []
        blocked_charges: set[str] = set()
        eligible: list[_WorkItem] = []
        for item in items:
            if not item.pending:
                continue
            cid = item.request.charge_id
            if cid in blocked_charges:
                continue
            blocked_charges.add(cid)
            if not item.in_flight and item.tries < _MAX_TRIES:
                eligible.append(item)
        if not eligible:
            return []
        ready = [item for item in eligible if item_ready_at(item) <= now_ms and item.amount_minor <= effective_cap(item.request.currency)]
        if not ready:
            cooling = [item for item in eligible if item_ready_at(item) > now_ms]
            if not cooling:
                return []
            wake_at = min(item_ready_at(item) for item in cooling)
            advance_ms(wake_at - now_ms)
            ready = [item for item in eligible if item_ready_at(item) <= now_ms and item.amount_minor <= effective_cap(item.request.currency)]
            if not ready:
                return []
        ready.sort(key=lambda item: (-item.request.priority, item.store_index))

        first = ready[0]
        currency = first.request.currency
        cap = effective_cap(currency)
        batch = [first]
        total = first.amount_minor
        used_charges = {first.request.charge_id}
        for item in ready[1:]:
            if len(batch) >= session.max_batch_items:
                break
            if item.request.currency != currency or item.request.charge_id in used_charges:
                continue
            if total + item.amount_minor <= cap:
                batch.append(item)
                total += item.amount_minor
                used_charges.add(item.request.charge_id)
        return batch

    try:
        open_fresh()
        sync_ledger()

        for item in items:
            if item.pending and not item.in_flight and item.amount_minor > max_batch_minor(item.request.currency):
                mark_owner_rejected(item, "exceeds batch limit")

        while True:
            batch = next_batch()
            if not batch:
                break
            for item in batch:
                if not item.key_saved:
                    store.set_idempotency_key(item.request.id, item.key)
                    item.key_saved = True
            wire = [
                RefundItem(
                    idempotency_key=item.key,
                    charge_id=item.request.charge_id,
                    currency=item.request.currency,
                    amount_minor=item.amount_minor,
                    reason=item.request.reason,
                )
                for item in batch
            ]
            try:
                assert session is not None
                results = session.book_batch(wire)
            except SessionExpiredError as err:
                reopen_after_expiry(err)
                continue
            except BatchLimitChangedError:
                assert session is not None
                currency = batch[0].request.currency
                batch_total = sum(item.amount_minor for item in batch)
                if len(batch) <= session.max_batch_items and batch_total <= session.max_batch_minor(currency):
                    raise
                continue
            except OutcomeUnknownError:
                for item in batch:
                    item.tries += 1
                    item.had_unknown_outcome = True
                sync_ledger()
                continue
            except LedgerError as err:
                if not err.retryable:
                    raise
                for item in batch:
                    item.tries += 1
                retrying = [item for item in batch if item.tries < _MAX_TRIES]
                if retrying:
                    if isinstance(err, RateLimitedError) and err.retry_after_ms is not None:
                        ms = max(0, err.retry_after_ms)
                    else:
                        highest = max(item.tries for item in retrying)
                        ms = _FIRST_WAIT_MS * (2 ** (highest - 1))
                    if isinstance(err, RateLimitedError) and err.scope == "currency":
                        cur = batch[0].request.currency
                        currency_ready_at[cur] = max(currency_ready_at.get(cur, 0), now_ms + ms)
                    else:
                        global_ready_at = max(global_ready_at, now_ms + ms)
                continue

            reopened_without_success = False
            batch_by_key = {item.key: item for item in batch}
            for item in batch:
                item.tries += 1
            for res in results:
                item = batch_by_key[res.idempotency_key]
                if res.status == "booked":
                    assert res.ledger_id is not None
                    mark_owner_booked(item, res.ledger_id, item.amount_minor)
                    charge_budget(item)
                elif res.status == "already_booked":
                    assert res.ledger_id is not None
                    mark_owner_booked(item, res.ledger_id, item.amount_minor)
                    if item.had_unknown_outcome:
                        charge_budget(item)
                elif res.status == "pending":
                    charge_budget(item)
                    item.in_flight = True
                elif res.status == "rejected":
                    mark_owner_rejected(item, res.reason or "rejected")
                elif res.status == "key_conflict":
                    mark_owner_rejected(item, "idempotency conflict")
                elif res.status == "throttled":
                    if item.tries < _MAX_TRIES:
                        wait_ms = _DEFAULT_THROTTLE_MS if res.retry_after_ms is None else max(0, res.retry_after_ms)
                        item.ready_at_ms = max(item.ready_at_ms, now_ms + wait_ms)
                else:
                    raise LedgerError("unexpected_status", f"Unknown batch result status: {res.status}")
    except BaseException:
        close_quietly()
        raise

    assert session is not None
    session.close()
    pending_count = sum(1 + len(item.mirrors) for item in items if item.pending)
    return Summary(booked=booked, rejected=rejected, pending=pending_count)
