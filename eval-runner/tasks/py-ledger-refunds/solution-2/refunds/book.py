from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import re
from typing import Callable, Optional

from ledgerkit import (
    MAX_PAGE_SIZE,
    BatchItemResult,
    BatchLimitChangedError,
    LedgerClient,
    LedgerError,
    OutcomeUnknownError,
    PageExpiredError,
    RateLimitedError,
    RefundItem,
    RefundPage,
    RefundRecord,
    Session,
    SessionExpiredError,
    decimals_for,
    max_batch_minor,
    to_minor_units,
)

from .store import BOOKED, PENDING, REJECTED, RefundRequest, RefundStore

_MAX_TRIES = 4
_BASE_BACKOFF_MS = 200
_BPS_DENOM = 10_000
_MICROS_DECIMALS = 6

_DIGITS_RE = re.compile(r"^[0-9]+\Z")
_UNSIGNED_MAJOR_RE = re.compile(r"^[0-9]+(?:\.[0-9]+)?\Z")


@dataclass(frozen=True)
class Summary:
    booked: int
    rejected: int
    pending: int


@dataclass
class _Owner:
    store_index: int
    request: RefundRequest
    idempotency_key: str
    key_saved: bool
    amount_minor: int
    duplicates: list[RefundRequest] = field(default_factory=list)
    state: str = PENDING
    in_flight: bool = False
    tries: int = 0
    ready_at: int = 0
    had_outcome_unknown: bool = False
    counted_against_limit: bool = False


def _round_half_even(numer: int, denom: int) -> int:
    quot, rem = divmod(numer, denom)
    twice_rem = rem * 2
    if twice_rem > denom or (twice_rem == denom and (quot & 1)):
        return quot + 1
    return quot


def _is_positive_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _parse_unsigned_int(amount: object) -> Optional[int]:
    if not isinstance(amount, str) or not _DIGITS_RE.match(amount):
        return None
    try:
        return int(amount)
    except ValueError:
        return None


def _parse_bps(amount: object) -> Optional[int]:
    value = _parse_unsigned_int(amount)
    if value is None or value < 1 or value > _BPS_DENOM:
        return None
    return value


def _convert_single(
    req: RefundRequest,
    get_charge_minor: Callable[[str], Optional[int]],
) -> Optional[int]:
    unit = req.unit
    if unit == "major":
        if not isinstance(req.amount, str) or not _UNSIGNED_MAJOR_RE.match(req.amount):
            return None
        try:
            minor = to_minor_units(req.amount, req.currency)
        except ValueError:
            return None
        return minor if minor > 0 else None

    if unit == "minor":
        minor = _parse_unsigned_int(req.amount)
        return minor if minor is not None and minor > 0 else None

    if unit == "micros":
        micros = _parse_unsigned_int(req.amount)
        if micros is None or micros <= 0:
            return None
        decimals = decimals_for(req.currency)
        if decimals > _MICROS_DECIMALS:
            return None
        step = 10 ** (_MICROS_DECIMALS - decimals)
        if micros % step != 0:
            return None
        return micros // step

    if unit == "bps":
        bps = _parse_bps(req.amount)
        if bps is None:
            return None
        charge_minor = get_charge_minor(req.charge_id)
        if not _is_positive_int(charge_minor):
            return None
        assert charge_minor is not None
        minor = _round_half_even(charge_minor * bps, _BPS_DENOM)
        return minor if minor > 0 else None

    return None


def _convert_split_group(
    members: list[RefundRequest],
    get_charge_minor: Callable[[str], Optional[int]],
) -> Optional[list[int]]:
    first = members[0]
    charge_id = first.charge_id
    currency = first.currency
    bps_values: list[int] = []
    total_bps = 0
    for req in members:
        if req.unit != "bps" or req.charge_id != charge_id or req.currency != currency:
            return None
        bps = _parse_bps(req.amount)
        if bps is None:
            return None
        bps_values.append(bps)
        total_bps += bps
        if total_bps > _BPS_DENOM:
            return None

    charge_minor = get_charge_minor(charge_id)
    if not _is_positive_int(charge_minor):
        return None
    assert charge_minor is not None

    target = _round_half_even(charge_minor * total_bps, _BPS_DENOM)
    shares: list[int] = []
    remainders: list[int] = []
    floor_sum = 0
    for bps in bps_values:
        quot, rem = divmod(charge_minor * bps, _BPS_DENOM)
        shares.append(quot)
        remainders.append(rem)
        floor_sum += quot

    leftover = target - floor_sum
    if leftover > 0:
        ranked = sorted(range(len(members)), key=lambda idx: (-remainders[idx], idx))
        for idx in ranked[:leftover]:
            shares[idx] += 1

    if any(share <= 0 for share in shares):
        return None
    return shares


def _convert_all_amounts(store: RefundStore, pending: list[RefundRequest]) -> list[Optional[int]]:
    charge_cache: dict[str, Optional[int]] = {}

    def get_charge_minor(charge_id: str) -> Optional[int]:
        if charge_id not in charge_cache:
            charge_cache[charge_id] = store.get_charge_minor(charge_id)
        return charge_cache[charge_id]

    converted: list[Optional[int]] = [None] * len(pending)
    groups: dict[str, list[int]] = {}
    for idx, req in enumerate(pending):
        if req.split_group is not None:
            groups.setdefault(req.split_group, []).append(idx)
        else:
            converted[idx] = _convert_single(req, get_charge_minor)

    for indices in groups.values():
        shares = _convert_split_group([pending[idx] for idx in indices], get_charge_minor)
        if shares is not None:
            for idx, share in zip(indices, shares):
                converted[idx] = share

    return converted


def _call_retry_delay_ms(err: LedgerError, attempt: int) -> int:
    if isinstance(err, RateLimitedError) and err.retry_after_ms is not None:
        return max(0, err.retry_after_ms)
    return _BASE_BACKOFF_MS * (1 << (attempt - 1))


class _RefundBooker:
    def __init__(
        self,
        store: RefundStore,
        client: LedgerClient,
        sleep: Callable[[float], None],
        total_initial: int,
        initial_rejected: int,
        owners: list[_Owner],
        owners_by_key: dict[str, _Owner],
    ) -> None:
        self.store = store
        self.client = client
        self.sleep = sleep
        self.total_initial = total_initial
        self.booked = 0
        self.rejected = initial_rejected
        self.owners = owners
        self.owners_by_key = owners_by_key

        self.pending_by_charge: dict[str, deque[_Owner]] = {}
        for owner in owners:
            self.pending_by_charge.setdefault(owner.request.charge_id, deque()).append(owner)

        self.now_ms = 0
        self.global_ready_at = 0
        self.currency_ready_at: dict[str, int] = {}
        self.run_limits: dict[str, Optional[int]] = {}
        self.used_limits: dict[str, int] = {}

        self.session: Optional[Session] = None
        self.can_reopen = True

    def run(self) -> Summary:
        try:
            self.session = self._open_session()
            self._sync(is_recovery=False)
            self._reject_oversized_owners()
            self._run_batches()
        except BaseException:
            if self.session is not None:
                try:
                    self.session.close()
                except Exception:
                    pass
            raise

        if self.session is not None:
            self.session.close()

        return Summary(
            booked=self.booked,
            rejected=self.rejected,
            pending=self.total_initial - self.booked - self.rejected,
        )

    def _sleep_ms(self, delay_ms: int) -> None:
        if delay_ms > 0:
            self.sleep(delay_ms / 1000)
            self.now_ms += delay_ms

    def _open_session(self) -> Session:
        for attempt in range(1, _MAX_TRIES + 1):
            try:
                return self.client.open_session()
            except LedgerError as err:
                if not err.retryable or attempt == _MAX_TRIES:
                    raise
                self._sleep_ms(_call_retry_delay_ms(err, attempt))
        raise AssertionError("unreachable")

    def _rotate_session(self) -> None:
        self.can_reopen = False
        old = self.session
        self.session = None
        if old is not None:
            try:
                old.close()
            except Exception:
                pass
        self.session = self._open_session()

    def _fetch_page(self, *, after_seq: Optional[int], page_token: Optional[str]) -> RefundPage:
        assert self.session is not None
        for attempt in range(1, _MAX_TRIES + 1):
            try:
                if page_token is not None:
                    return self.session.list_refunds(page_token=page_token, page_size=MAX_PAGE_SIZE)
                if after_seq is not None:
                    return self.session.list_refunds(after_seq=after_seq, page_size=MAX_PAGE_SIZE)
                return self.session.list_refunds(page_size=MAX_PAGE_SIZE)
            except LedgerError as err:
                if not err.retryable or attempt == _MAX_TRIES:
                    raise
                self._sleep_ms(_call_retry_delay_ms(err, attempt))
        raise AssertionError("unreachable")

    def _sync(self, *, is_recovery: bool) -> None:
        saw_page_expired = False
        page_token: Optional[str] = None
        checkpoint = self.store.get_checkpoint()

        while True:
            try:
                page = self._fetch_page(
                    after_seq=checkpoint if page_token is None else None,
                    page_token=page_token,
                )
            except SessionExpiredError:
                if not self.can_reopen:
                    raise
                self._rotate_session()
                page_token = None
                checkpoint = self.store.get_checkpoint()
                continue
            except PageExpiredError:
                if saw_page_expired:
                    raise
                saw_page_expired = True
                page_token = None
                checkpoint = self.store.get_checkpoint()
                continue

            self.can_reopen = True

            if page.items:
                for record in page.items:
                    self._reconcile_record(record, is_recovery=is_recovery)
                new_checkpoint = page.items[-1].seq
                self.store.set_checkpoint(new_checkpoint)
                if checkpoint is None or new_checkpoint > checkpoint:
                    saw_page_expired = False
                checkpoint = new_checkpoint

            if page.next_page_token is None:
                return
            page_token = page.next_page_token

    def _reconcile_record(self, record: RefundRecord, *, is_recovery: bool) -> None:
        owner = self.owners_by_key.get(record.idempotency_key)
        if owner is None or owner.state != PENDING:
            return

        req = owner.request
        if record.charge_id != req.charge_id or record.currency != req.currency:
            self._mark_owner_rejected(owner, "idempotency conflict")
            return

        try:
            record_minor: Optional[int] = to_minor_units(record.amount, record.currency)
        except ValueError:
            record_minor = None

        if record_minor != owner.amount_minor:
            self._mark_owner_rejected(owner, "idempotency conflict")
            return

        if record.status == "booked":
            self._mark_owner_booked(owner, record.ledger_id if record.ledger_id is not None else "", record_minor)
            if is_recovery and owner.had_outcome_unknown:
                self._count_against_limit(owner)
        elif record.status == "pending":
            owner.in_flight = True
            if is_recovery and owner.had_outcome_unknown:
                self._count_against_limit(owner)
        elif record.status == "failed":
            self._mark_owner_rejected(owner, record.reason if record.reason else "rejected")
            if is_recovery and owner.counted_against_limit:
                self._release_from_limit(owner)
        else:
            raise LedgerError("invalid_response", f"Unexpected refund record status: {record.status!r}")

    def _reject_oversized_owners(self) -> None:
        for owner in self.owners:
            if owner.state != PENDING or owner.in_flight:
                continue
            if owner.amount_minor > max_batch_minor(owner.request.currency):
                self._mark_owner_rejected(owner, "exceeds batch limit")

    def _remaining_run_limit(self, currency: str) -> Optional[int]:
        if currency not in self.run_limits:
            self.run_limits[currency] = self.store.get_run_limit(currency)
        limit = self.run_limits[currency]
        if limit is None:
            return None
        return limit - self.used_limits.get(currency, 0)

    def _count_against_limit(self, owner: _Owner) -> None:
        if owner.counted_against_limit:
            return
        owner.counted_against_limit = True
        currency = owner.request.currency
        self.used_limits[currency] = self.used_limits.get(currency, 0) + owner.amount_minor

    def _release_from_limit(self, owner: _Owner) -> None:
        if not owner.counted_against_limit:
            return
        owner.counted_against_limit = False
        currency = owner.request.currency
        self.used_limits[currency] = self.used_limits.get(currency, 0) - owner.amount_minor

    def _mark_owner_booked(self, owner: _Owner, ledger_id: str, amount_minor: int) -> None:
        self.store.mark_booked(owner.request.id, ledger_id, amount_minor)
        for dup in owner.duplicates:
            self.store.mark_booked(dup.id, ledger_id, amount_minor)
        owner.state = BOOKED
        owner.in_flight = False
        self.booked += 1 + len(owner.duplicates)

    def _mark_owner_rejected(self, owner: _Owner, reason: str) -> None:
        self.store.mark_rejected(owner.request.id, reason)
        for dup in owner.duplicates:
            self.store.mark_rejected(dup.id, reason)
        owner.state = REJECTED
        owner.in_flight = False
        self.rejected += 1 + len(owner.duplicates)

    def _owner_ready_at(self, owner: _Owner) -> int:
        return max(
            self.global_ready_at,
            self.currency_ready_at.get(owner.request.currency, 0),
            owner.ready_at,
        )

    def _fitting_eligible_owners(self) -> list[_Owner]:
        assert self.session is not None
        fitting: list[_Owner] = []
        finished_charges: list[str] = []
        for charge_id, queue in self.pending_by_charge.items():
            while queue and queue[0].state != PENDING:
                queue.popleft()
            if not queue:
                finished_charges.append(charge_id)
                continue
            head = queue[0]
            if head.in_flight or head.tries >= _MAX_TRIES:
                continue
            currency = head.request.currency
            if head.amount_minor > self.session.max_batch_minor(currency):
                continue
            remaining = self._remaining_run_limit(currency)
            if remaining is not None and head.amount_minor > remaining:
                continue
            fitting.append(head)
        for charge_id in finished_charges:
            del self.pending_by_charge[charge_id]
        return fitting

    def _select_batch(self, ready: list[_Owner]) -> tuple[list[_Owner], str, int]:
        assert self.session is not None
        ordered = sorted(ready, key=lambda owner: (-owner.request.priority, owner.store_index))
        seed = ordered[0]
        currency = seed.request.currency
        max_items = self.session.max_batch_items
        max_total = self.session.max_batch_minor(currency)
        remaining = self._remaining_run_limit(currency)
        if remaining is not None:
            max_total = min(max_total, remaining)

        batch = [seed]
        batch_total = seed.amount_minor
        seen_charges = {seed.request.charge_id}
        for owner in ordered[1:]:
            if len(batch) >= max_items:
                break
            if owner.request.currency != currency:
                continue
            if owner.request.charge_id in seen_charges:
                continue
            if batch_total + owner.amount_minor <= max_total:
                batch.append(owner)
                batch_total += owner.amount_minor
                seen_charges.add(owner.request.charge_id)
        return batch, currency, batch_total

    def _run_batches(self) -> None:
        while True:
            assert self.session is not None
            if self.session.max_batch_items < 1:
                return

            fitting = self._fitting_eligible_owners()
            if not fitting:
                return

            ready_pairs = [(owner, self._owner_ready_at(owner)) for owner in fitting]
            ready = [owner for owner, ready_at in ready_pairs if ready_at <= self.now_ms]
            if not ready:
                earliest = min(ready_at for _, ready_at in ready_pairs)
                self._sleep_ms(earliest - self.now_ms)
                ready = [owner for owner, ready_at in ready_pairs if ready_at <= self.now_ms]

            batch, currency, batch_total = self._select_batch(ready)

            for owner in batch:
                if not owner.key_saved:
                    self.store.set_idempotency_key(owner.request.id, owner.idempotency_key)
                    owner.key_saved = True

            wire_items = [
                RefundItem(
                    idempotency_key=owner.idempotency_key,
                    charge_id=owner.request.charge_id,
                    currency=owner.request.currency,
                    amount_minor=owner.amount_minor,
                    reason=owner.request.reason,
                )
                for owner in batch
            ]

            try:
                results = self.session.book_batch(wire_items)
            except SessionExpiredError:
                if not self.can_reopen:
                    raise
                self._rotate_session()
                continue
            except BatchLimitChangedError:
                if len(batch) <= self.session.max_batch_items and batch_total <= self.session.max_batch_minor(currency):
                    raise
                continue
            except OutcomeUnknownError:
                for owner in batch:
                    owner.tries += 1
                    owner.had_outcome_unknown = True
                self._sync(is_recovery=True)
                continue
            except LedgerError as err:
                if not err.retryable:
                    raise
                self._handle_retryable_batch_error(batch, currency, err)
                continue

            self.can_reopen = True
            self._handle_batch_results(batch, results)

    def _handle_retryable_batch_error(self, batch: list[_Owner], currency: str, err: LedgerError) -> None:
        max_remaining_tries = 0
        for owner in batch:
            owner.tries += 1
            if owner.tries < _MAX_TRIES and owner.tries > max_remaining_tries:
                max_remaining_tries = owner.tries

        if max_remaining_tries == 0:
            return

        if isinstance(err, RateLimitedError) and err.retry_after_ms is not None:
            delay_ms = max(0, err.retry_after_ms)
        else:
            delay_ms = _BASE_BACKOFF_MS * (1 << (max_remaining_tries - 1))

        ready_at = self.now_ms + delay_ms
        if isinstance(err, RateLimitedError) and err.scope == "currency":
            prev = self.currency_ready_at.get(currency, 0)
            if ready_at > prev:
                self.currency_ready_at[currency] = ready_at
        else:
            if ready_at > self.global_ready_at:
                self.global_ready_at = ready_at

    def _handle_batch_results(self, batch: list[_Owner], results: list[BatchItemResult]) -> None:
        batch_keys = {owner.idempotency_key for owner in batch}
        results_by_key: dict[str, BatchItemResult] = {}
        for res in results:
            if res.idempotency_key in batch_keys:
                if res.idempotency_key in results_by_key:
                    raise LedgerError("invalid_response", f"Duplicate batch result for {res.idempotency_key}")
                results_by_key[res.idempotency_key] = res

        for owner in batch:
            owner.tries += 1

        for owner in batch:
            res = results_by_key.get(owner.idempotency_key)
            if res is None:
                raise LedgerError("invalid_response", f"Missing batch result for {owner.idempotency_key}")

            if res.status == "booked":
                self._mark_owner_booked(owner, res.ledger_id if res.ledger_id is not None else "", owner.amount_minor)
                self._count_against_limit(owner)
            elif res.status == "already_booked":
                self._mark_owner_booked(owner, res.ledger_id if res.ledger_id is not None else "", owner.amount_minor)
                if owner.had_outcome_unknown:
                    self._count_against_limit(owner)
            elif res.status == "pending":
                owner.in_flight = True
                self._count_against_limit(owner)
            elif res.status == "rejected":
                self._mark_owner_rejected(owner, res.reason if res.reason else "rejected")
            elif res.status == "key_conflict":
                self._mark_owner_rejected(owner, "idempotency conflict")
            elif res.status == "throttled":
                if owner.tries < _MAX_TRIES:
                    delay_ms = _BASE_BACKOFF_MS if res.retry_after_ms is None else max(0, res.retry_after_ms)
                    ready_at = self.now_ms + delay_ms
                    if ready_at > owner.ready_at:
                        owner.ready_at = ready_at
            else:
                raise LedgerError("invalid_response", f"Unexpected batch item status: {res.status!r}")


def book_refunds(store: RefundStore, client: LedgerClient, sleep: Callable[[float], None]) -> Summary:
    """Reconcile and book all currently pending refund requests in `store`."""
    pending = store.list_pending()
    if not pending:
        return Summary(booked=0, rejected=0, pending=0)

    converted = _convert_all_amounts(store, pending)
    valid: list[tuple[int, RefundRequest, int]] = []
    rejected = 0
    for idx, (req, amount_minor) in enumerate(zip(pending, converted)):
        if amount_minor is None:
            store.mark_rejected(req.id, "invalid amount")
            rejected += 1
        else:
            valid.append((idx, req, amount_minor))

    if not valid:
        return Summary(booked=0, rejected=rejected, pending=0)

    owners: list[_Owner] = []
    owners_by_key: dict[str, _Owner] = {}
    for idx, req, amount_minor in valid:
        key_saved = req.idempotency_key is not None
        key = req.idempotency_key if req.idempotency_key is not None else f"refund-{req.id}"
        existing = owners_by_key.get(key)
        if existing is None:
            owner = _Owner(
                store_index=idx,
                request=req,
                idempotency_key=key,
                key_saved=key_saved,
                amount_minor=amount_minor,
            )
            owners.append(owner)
            owners_by_key[key] = owner
        elif (
            existing.request.charge_id == req.charge_id
            and existing.request.currency == req.currency
            and existing.amount_minor == amount_minor
        ):
            existing.duplicates.append(req)
        else:
            store.mark_rejected(req.id, "idempotency conflict")
            rejected += 1

    booker = _RefundBooker(
        store=store,
        client=client,
        sleep=sleep,
        total_initial=len(pending),
        initial_rejected=rejected,
        owners=owners,
        owners_by_key=owners_by_key,
    )
    return booker.run()
