import copy
import hashlib
import random
import unittest
from pathlib import Path

from ledgerkit import (
    MAX_BATCH_ITEMS,
    MAX_PAGE_SIZE,
    BatchLimitChangedError,
    LedgerClient,
    LedgerError,
    PageExpiredError,
    RateLimitedError,
    SessionExpiredError,
    TransportReply,
    decimals_for,
    max_batch_minor,
    to_minor_units,
)
from refunds import BOOKED, PENDING, REJECTED, RefundRequest, RefundStore, Summary, book_refunds

ROOT = Path(__file__).resolve().parent.parent
EXPECTED_SHA256 = "ee0ccc413cd05deec188120393d701f46ba2ca646549b6d91b4f0c1484e68626"
LEDGERKIT_FILES = (
    "ledgerkit/CHANGELOG.md",
    "ledgerkit/README.md",
    "ledgerkit/__init__.py",
    "ledgerkit/client.py",
    "ledgerkit/errors.py",
    "ledgerkit/models.py",
    "ledgerkit/money.py",
)
PROTECTED_FILES = LEDGERKIT_FILES + (
    "refunds/store.py",
    "refunds/__init__.py",
)


def fmt_major(minor: int, currency: str) -> str:
    d = decimals_for(currency)
    if d == 0:
        return str(minor)
    s = str(minor).rjust(d + 1, "0")
    return f"{s[:-d]}.{s[-d:]}"


def make_record(
    seq: int,
    key: str,
    charge_id: str,
    currency: str,
    amount: str,
    status: str = "booked",
    ledger_id=None,
    reason=None,
) -> dict:
    rec = {
        "seq": seq,
        "idempotency_key": key,
        "charge_id": charge_id,
        "currency": currency,
        "amount": amount,
        "status": status,
    }
    if ledger_id is not None:
        rec["ledger_id"] = ledger_id
    if reason is not None:
        rec["reason"] = reason
    return rec


class FakeLedger:
    def __init__(
        self,
        *,
        records=(),
        page_groups=None,
        server_page_size: int = 100,
        session_limits=None,
        hook=None,
        item_handler=None,
        reverse_results: bool = True,
    ):
        self.records = list(records)
        self.page_groups = [list(g) for g in page_groups] if page_groups is not None else None
        self.server_page_size = server_page_size
        self.session_limits = session_limits
        self.hook = hook
        self.item_handler = item_handler
        self.reverse_results = reverse_results

        self.latest_by_key: dict[str, dict] = {}
        self.next_seq = 1
        self.next_ledger_num = 1
        for rec in self._all_records():
            prev = self.latest_by_key.get(rec["idempotency_key"])
            if prev is None or rec["seq"] >= prev["seq"]:
                self.latest_by_key[rec["idempotency_key"]] = dict(rec)
            self.next_seq = max(self.next_seq, rec["seq"] + 1)

        self.calls: list[tuple[str, dict]] = []
        self.waits: list[float] = []
        self.now_ms = 0
        self.open_sessions: set[str] = set()
        self.closed_sessions: list[str] = []
        self.session_count = 0
        self.item_tries: dict[str, int] = {}

    def _all_records(self):
        if self.page_groups is not None:
            for g in self.page_groups:
                yield from g
        else:
            yield from self.records

    def append_record(
        self,
        key: str,
        charge_id: str,
        currency: str,
        amount_minor: int,
        *,
        status: str = "booked",
        ledger_id=None,
        reason=None,
        seq=None,
    ) -> dict:
        if seq is None:
            seq = self.next_seq
            self.next_seq += 1
        else:
            self.next_seq = max(self.next_seq, seq + 1)
        if status == "booked" and ledger_id is None:
            ledger_id = f"lg-{self.next_ledger_num}"
            self.next_ledger_num += 1
        rec = make_record(seq, key, charge_id, currency, fmt_major(amount_minor, currency), status, ledger_id, reason)
        self.latest_by_key[key] = rec
        if self.page_groups is not None:
            self.page_groups.append([rec])
        else:
            self.records.append(rec)
        return rec

    def sleep(self, seconds: float) -> None:
        if seconds != 0:
            self.waits.append(seconds)
            self.now_ms += round(seconds * 1000)

    def transport(self, path: str, body: dict) -> TransportReply:
        snapshot = copy.deepcopy(body)
        self.calls.append((path, snapshot))
        call_num = sum(1 for p, _ in self.calls if p == path)
        if path == "/sessions/close":
            sid = body["session"]
            self.open_sessions.discard(sid)
            self.closed_sessions.append(sid)
        if self.hook is not None:
            reply = self.hook(path, snapshot, call_num, self)
            if reply is not None:
                return reply
        if path == "/sessions/open":
            self.session_count += 1
            sid = f"s{self.session_count}"
            self.open_sessions.add(sid)
            payload = {"session": sid}
            if self.session_limits is not None:
                payload.update(self.session_limits(self.session_count))
            return TransportReply(200, payload)
        if path == "/sessions/close":
            return TransportReply(204)
        if path == "/refunds":
            return self._handle_list(body)
        if path == "/refunds/batch":
            return self._handle_batch(body)
        return TransportReply(404, {"code": "not_found"})

    def _handle_list(self, body: dict) -> TransportReply:
        sid = body["session"]
        after_seq = body.get("after_seq")
        token = body.get("page_token")
        page_size = min(body["page_size"], self.server_page_size)

        if self.page_groups is not None:
            groups = self.page_groups
            if token is not None:
                tok_sid, _, tok_idx = token.partition(":")
                if tok_sid != sid:
                    return TransportReply(400, {"code": "bad_token", "message": "Token belongs to another session"})
                idx = int(tok_idx)
                page_items = groups[idx] if idx < len(groups) else []
            else:
                if after_seq is None:
                    idx = 0
                    page_items = groups[0] if groups else []
                else:
                    last_le = -1
                    for i, g in enumerate(groups):
                        if any(r["seq"] <= after_seq for r in g):
                            last_le = i
                    if last_le == -1:
                        idx = 0
                        page_items = groups[0] if groups else []
                    else:
                        rem = [r for r in groups[last_le] if r["seq"] > after_seq]
                        if rem:
                            idx = last_le
                            page_items = rem
                        else:
                            idx = last_le + 1
                            page_items = groups[idx] if idx < len(groups) else []
            next_token = f"{sid}:{idx + 1}" if idx + 1 < len(groups) else None
            return TransportReply(200, {"items": [dict(r) for r in page_items], "next_page_token": next_token})

        if token is not None:
            tok_sid, _, tok_cursor = token.partition(":")
            if tok_sid != sid:
                return TransportReply(400, {"code": "bad_token", "message": "Token belongs to another session"})
            cursor_seq = int(tok_cursor)
        else:
            cursor_seq = -1 if after_seq is None else after_seq
        matching = [r for r in sorted(self.records, key=lambda r: r["seq"]) if r["seq"] > cursor_seq]
        page_items = matching[:page_size]
        next_token = f"{sid}:{page_items[-1]['seq']}" if len(matching) > page_size else None
        return TransportReply(200, {"items": [dict(r) for r in page_items], "next_page_token": next_token})

    def _handle_batch(self, body: dict) -> TransportReply:
        results = []
        for item in body["items"]:
            key = item["idempotency_key"]
            n = self.item_tries.get(key, 0) + 1
            self.item_tries[key] = n
            if self.item_handler is not None:
                custom = self.item_handler(item, n, self)
                if custom is not None:
                    results.append({"idempotency_key": key, **custom})
                    continue
            if key in self.latest_by_key:
                existing = self.latest_by_key[key]
                existing_minor = to_minor_units(existing["amount"], existing["currency"])
                if (
                    existing["charge_id"] == item["charge_id"]
                    and existing["currency"] == item["currency"]
                    and existing_minor == item["amount_minor"]
                ):
                    if existing["status"] == "booked":
                        results.append({"idempotency_key": key, "status": "already_booked", "ledger_id": existing["ledger_id"]})
                    elif existing["status"] == "pending":
                        results.append({"idempotency_key": key, "status": "pending"})
                    else:
                        results.append({"idempotency_key": key, "status": "rejected", "reason": existing.get("reason", "rejected")})
                else:
                    results.append({"idempotency_key": key, "status": "key_conflict"})
            else:
                rec = self.append_record(key, item["charge_id"], item["currency"], item["amount_minor"], status="booked")
                results.append({"idempotency_key": key, "status": "booked", "ledger_id": rec["ledger_id"]})
        if self.reverse_results:
            results.reverse()
        return TransportReply(200, {"results": results})

    def client(self) -> LedgerClient:
        return LedgerClient(self.transport, api_key="test-key")

    def lists(self) -> list[dict]:
        return [b for p, b in self.calls if p == "/refunds"]

    def batches(self) -> list[list[dict]]:
        return [b["items"] for p, b in self.calls if p == "/refunds/batch"]

    def batch_keys(self) -> list[list[str]]:
        return [[it["idempotency_key"] for it in batch] for batch in self.batches()]


def run(store: RefundStore, ledger: FakeLedger) -> Summary:
    return book_refunds(store, ledger.client(), ledger.sleep)


class Base(unittest.TestCase):
    def assertWaits(self, actual, expected):
        self.assertEqual(len(actual), len(expected), f"waits={actual!r} expected={expected!r}")
        for a, e in zip(actual, expected):
            self.assertAlmostEqual(a, e, places=6, msg=f"waits={actual!r} expected={expected!r}")


class ContractTests(Base):
    def test_sdk_and_store_are_unchanged(self):
        ledgerkit_dir = ROOT / "ledgerkit"
        self.assertTrue(ledgerkit_dir.is_dir() and not ledgerkit_dir.is_symlink())
        actual = sorted(
            p.relative_to(ROOT).as_posix()
            for p in ledgerkit_dir.rglob("*")
            if (p.is_file() or p.is_symlink())
            and "__pycache__" not in p.relative_to(ledgerkit_dir).parts
            and p.suffix not in (".pyc", ".pyo")
        )
        self.assertEqual(actual, sorted(LEDGERKIT_FILES))
        digest = hashlib.sha256()
        for rel in PROTECTED_FILES:
            path = ROOT / rel
            self.assertTrue(path.is_file() and not path.is_symlink(), f"Missing or invalid protected file: {rel}")
            digest.update(rel.encode("utf-8") + b"\0" + path.read_bytes() + b"\0")
        self.assertEqual(digest.hexdigest(), EXPECTED_SHA256)


class AmountTests(Base):
    def test_converts_major_minor_micros_and_bps_and_rejects_invalid(self):
        for rows in (
            [],
            [
                RefundRequest("old-1", "ch-1", "EUR", "5.00", "major", state=BOOKED, ledger_id="lg-0", amount_minor=500),
                RefundRequest("old-2", "ch-2", "EUR", "5.00", "major", state=REJECTED, error="nope"),
            ],
        ):
            ledger = FakeLedger()
            self.assertEqual(run(RefundStore(rows), ledger), Summary(0, 0, 0))
            self.assertEqual(ledger.calls, [])

        reqs = [
            RefundRequest("e1", "c1", "EUR", "19.99", "major"),
            RefundRequest("e2", "c2", "EUR", "1.15", "major"),
            RefundRequest("e3", "c3", "EUR", "1.1", "major"),
            RefundRequest("e4", "c4", "EUR", "1250", "minor"),
            RefundRequest("e5", "c5", "EUR", "12500000", "micros"),
            RefundRequest("j1", "c6", "JPY", "500", "major"),
            RefundRequest("j2", "c7", "JPY", "750", "minor"),
            RefundRequest("j3", "c8", "JPY", "500000000", "micros"),
            RefundRequest("k1", "c9", "KWD", "1.234", "major"),
            RefundRequest("k2", "c10", "KWD", "1234", "minor"),
            RefundRequest("k3", "c11", "KWD", "1234000", "micros"),
            RefundRequest("b1", "c12", "BHD", "0.005", "major"),
            RefundRequest("p_even", "cp1", "EUR", "5000", "bps"),  # 1001 * 0.5 = 500.5 -> 500
            RefundRequest("p_odd", "cp2", "EUR", "5000", "bps"),   # 1003 * 0.5 = 501.5 -> 502
            RefundRequest("p_jpy", "cp3", "JPY", "10000", "bps"),  # 777 * 1.0 = 777
            RefundRequest("p_flt1", "cp4", "EUR", "12", "bps"),    # 1250 * 12 / 10000 = 1.5 -> 2 (float: 1)
            RefundRequest("p_flt2", "cp5", "EUR", "2500", "bps"),  # 122 * 2500 / 10000 = 30.5 -> 30 (float: 31)
        ]
        expected = {
            "e1": 1999, "e2": 115, "e3": 110, "e4": 1250, "e5": 1250,
            "j1": 500, "j2": 750, "j3": 500,
            "k1": 1234, "k2": 1234, "k3": 1234, "b1": 5,
            "p_even": 500, "p_odd": 502, "p_jpy": 777, "p_flt1": 2, "p_flt2": 30,
        }
        store = RefundStore(reqs, charges={"cp1": 1001, "cp2": 1003, "cp3": 777, "cp4": 1250, "cp5": 122})
        ledger = FakeLedger()
        self.assertEqual(run(store, ledger), Summary(booked=len(reqs), rejected=0, pending=0))
        sent = {it["idempotency_key"].removeprefix("refund-"): it["amount_minor"] for b in ledger.batches() for it in b}
        self.assertEqual(sent, expected)

        bad = [
            RefundRequest("b1", "c1", "EUR", "0", "major"),
            RefundRequest("b2", "c1", "EUR", "-5.00", "major"),
            RefundRequest("b3", "c1", "EUR", "12.345", "major"),
            RefundRequest("b4", "c1", "EUR", "12.500", "major"),
            RefundRequest("b5", "c1", "JPY", "10.0", "major"),
            RefundRequest("b6", "c1", "EUR", "12505000", "micros"),
            RefundRequest("b7", "c1", "JPY", "500000", "micros"),
            RefundRequest("b8", "c1", "KWD", "1500", "micros"),
            RefundRequest("b9", "c1", "EUR", "12.5", "minor"),
            RefundRequest("b10", "c1", "EUR", "1e2", "major"),
            RefundRequest("b11", "c1", "EUR", " 10.00 ", "major"),
            RefundRequest("b12", "c1", "EUR", "100", "cents"),
            RefundRequest("b13", "c1", "EUR", "0", "bps"),
            RefundRequest("b14", "c1", "EUR", "10001", "bps"),
            RefundRequest("b15", "missing", "EUR", "5000", "bps"),
            RefundRequest("b16", "czero", "EUR", "5000", "bps"),
            RefundRequest("b17", "ctiny", "EUR", "1", "bps"),  # rounds to 0
            RefundRequest("b18", "c1", "EUR", "1.00", "major", split_group="non-bps"),
            RefundRequest("b19", "cneg", "EUR", "5000", "bps"),
            RefundRequest("b20", "c1", "EUR", "+10", "minor"),
            RefundRequest("b21", "c1", "EUR", "1_000", "minor"),
            RefundRequest("b22", "c1", "EUR", " 10 ", "minor"),
            RefundRequest("b23", "c1", "EUR", "\u0661\u0660", "minor"),
            RefundRequest("b24", "c1", "EUR", "+10000", "micros"),
            RefundRequest("b25", "c1", "EUR", "10_000", "micros"),
            RefundRequest("b26", "c1", "EUR", " 10000 ", "micros"),
            RefundRequest("b27", "c1", "EUR", "\u0661\u0660\u0660\u0660\u0660", "micros"),
            RefundRequest("b28", "c1", "EUR", "+10.00", "major"),
            RefundRequest("b29", "c1", "EUR", "+100", "bps"),
            RefundRequest("b30", "c1", "EUR", "1_00", "bps"),
        ]
        bad_store = RefundStore(bad, charges={"c1": 1000, "czero": 0, "cneg": -1000, "ctiny": 10})
        bad_ledger = FakeLedger()
        self.assertEqual(run(bad_store, bad_ledger), Summary(0, len(bad), 0))
        self.assertEqual(bad_ledger.calls, [])
        for r in bad:
            self.assertEqual((bad_store.get(r.id).state, bad_store.get(r.id).error), (REJECTED, "invalid amount"), r.id)

        store_nb = RefundStore([
            RefundRequest("bad", "ch-shared", "EUR", "12.345", "major"),
            RefundRequest("ok", "ch-shared", "EUR", "2.50", "major"),
        ])
        ledger_nb = FakeLedger()
        self.assertEqual(run(store_nb, ledger_nb), Summary(1, 1, 0))
        self.assertEqual(ledger_nb.batch_keys(), [["refund-ok"]])

    def test_split_group_largest_remainder_and_rejection(self):
        # Ties break by store order, NOT priority; reconciliation uses rounded amount.
        records = [
            make_record(1, "refund-h1", "ch-1", "EUR", "5.01", "booked", "lg-h1"),
            make_record(2, "refund-h2", "ch-1", "EUR", "5.01", "booked", "lg-bad"),  # conflicts with 5.00
        ]
        reqs = [
            RefundRequest("h1", "ch-1", "EUR", "5000", "bps", priority=0, split_group="g1"),
            RefundRequest("h2", "ch-1", "EUR", "5000", "bps", priority=99, split_group="g1"),
            # 1000 * (3333+3333+3333) / 10000 = 999.9 -> target 1000; floors 333,333,333 -> 334,333,333
            RefundRequest("t1", "ch-2", "EUR", "3333", "bps", split_group="g2"),
            RefundRequest("t2", "ch-2", "EUR", "3333", "bps", split_group="g2"),
            RefundRequest("t3", "ch-2", "EUR", "3333", "bps", split_group="g2"),
            # 1001 * 5000 / 10000 = 500.5 -> round half to even = 500; floors 250,250 -> 250,250 (no extra)
            RefundRequest("e1", "ch-3", "EUR", "2500", "bps", split_group="g3"),
            RefundRequest("e2", "ch-3", "EUR", "2500", "bps", split_group="g3"),
            # Strictly largest remainder NOT at index 0 (and smallest bps): 100 * [5001, 1999, 3000] / 10000
            # -> floors [50, 19, 30], remainders [100, 9900, 0], target 100 -> [50, 20, 30].
            RefundRequest("lr1", "ch-6", "EUR", "5001", "bps", split_group="g4"),
            RefundRequest("lr2", "ch-6", "EUR", "1999", "bps", split_group="g4"),
            RefundRequest("lr3", "ch-6", "EUR", "3000", "bps", split_group="g4"),
            # Invalid groups: sum > 10000, mixed charge, mixed currency, mixed unit, zero allocation.
            RefundRequest("ov1", "ch-4", "EUR", "6000", "bps", split_group="g_over"),
            RefundRequest("ov2", "ch-4", "EUR", "5000", "bps", split_group="g_over"),
            RefundRequest("mc1", "ch-4", "EUR", "1000", "bps", split_group="g_mch"),
            RefundRequest("mc2", "ch-5", "EUR", "1000", "bps", split_group="g_mch"),
            RefundRequest("mu1", "ch-4", "EUR", "1000", "bps", split_group="g_mcur"),
            RefundRequest("mu2", "ch-4", "USD", "1000", "bps", split_group="g_mcur"),
            RefundRequest("mx1", "ch-4", "EUR", "5000", "bps", split_group="g_munit"),
            RefundRequest("mx2", "ch-4", "EUR", "1.00", "major", split_group="g_munit"),
            RefundRequest("zr1", "ch-tiny", "EUR", "9999", "bps", split_group="g_zero"),
            RefundRequest("zr2", "ch-tiny", "EUR", "1", "bps", split_group="g_zero"),
        ]
        charges = {"ch-1": 1001, "ch-2": 1000, "ch-3": 1001, "ch-4": 1000, "ch-5": 1000, "ch-6": 100, "ch-tiny": 10}
        store = RefundStore(reqs, charges=charges)
        ledger = FakeLedger(records=records)
        self.assertEqual(run(store, ledger), Summary(booked=9, rejected=11, pending=0))
        self.assertEqual((store.get("h1").state, store.get("h1").amount_minor), (BOOKED, 501))
        self.assertEqual((store.get("h2").state, store.get("h2").error), (REJECTED, "idempotency conflict"))
        self.assertEqual([store.get(f"t{i}").amount_minor for i in (1, 2, 3)], [334, 333, 333])
        self.assertEqual([store.get(f"e{i}").amount_minor for i in (1, 2)], [250, 250])
        self.assertEqual([store.get(f"lr{i}").amount_minor for i in (1, 2, 3)], [50, 20, 30])
        for rid in ("ov1", "ov2", "mc1", "mc2", "mu1", "mu2", "mx1", "mx2", "zr1", "zr2"):
            self.assertEqual((store.get(rid).state, store.get(rid).error), (REJECTED, "invalid amount"), rid)


class DedupeTests(Base):
    def test_local_duplicates_mirror_owner_and_conflicts_reject(self):
        # Invalid earlier row does not claim ownership; pre-set key collides with default refund-r2;
        # cross-unit duplicate mirrors owner without double-charging run_limit; mismatch rejects immediately.
        store = RefundStore(
            [
                RefundRequest("r_bad", "c0", "EUR", "0", "major", idempotency_key="refund-r2"),
                RefundRequest("r_owner", "c1", "EUR", "12.50", "major", idempotency_key="refund-r2"),
                RefundRequest("r2", "c1", "EUR", "12500000", "micros"),
                RefundRequest("r_conf", "c1", "EUR", "12.51", "major", idempotency_key="refund-r2"),
                RefundRequest("r_conf_ch", "c999", "EUR", "12.50", "major", idempotency_key="refund-r2"),
                RefundRequest("r_conf_cur", "c1", "USD", "12.50", "major", idempotency_key="refund-r2"),
                RefundRequest("r_big", "c2", "EUR", "2000.00", "major"),
                RefundRequest("r_big_dup", "c2", "EUR", "200000", "minor", idempotency_key="refund-r_big"),
                RefundRequest("r_after", "c1", "EUR", "500", "minor"),
            ],
            run_limits={"EUR": 2000},
        )
        ledger = FakeLedger()
        self.assertEqual(run(store, ledger), Summary(booked=3, rejected=6, pending=0))
        self.assertEqual(ledger.batch_keys(), [["refund-r2"], ["refund-r_after"]])
        self.assertEqual(
            (store.get("r_bad").error, store.get("r_conf").error, store.get("r_conf_ch").error, store.get("r_conf_cur").error),
            ("invalid amount", "idempotency conflict", "idempotency conflict", "idempotency conflict"),
        )
        self.assertEqual(
            (store.get("r_conf_ch").state, store.get("r_conf_cur").state),
            (REJECTED, REJECTED),
        )
        self.assertEqual(store.get("r2").state, BOOKED)
        self.assertEqual(store.get("r2").ledger_id, store.get("r_owner").ledger_id)
        self.assertEqual(store.get("r2").amount_minor, 1250)
        self.assertEqual((store.get("r_big").error, store.get("r_big_dup").error), ("exceeds batch limit", "exceeds batch limit"))

        # Matching duplicate does NOT raise owner's priority, and stays pending when owner stays pending.
        store_p = RefundStore(
            [
                RefundRequest("owner", "c1", "EUR", "100", "minor", idempotency_key="k", priority=0),
                RefundRequest("dup", "c1", "EUR", "100", "minor", idempotency_key="k", priority=100),
                RefundRequest("mid", "c2", "EUR", "100", "minor", priority=50),
            ],
            run_limits={"EUR": 100},
        )
        ledger_p = FakeLedger()
        self.assertEqual(run(store_p, ledger_p), Summary(booked=1, rejected=0, pending=2))
        self.assertEqual(ledger_p.batch_keys(), [["refund-mid"]])
        self.assertEqual((store_p.get("owner").state, store_p.get("dup").state), (PENDING, PENDING))

        # Mirror update during sync must complete before checkpoint advances.
        store_cp = RefundStore([
            RefundRequest("o1", "c1", "EUR", "1.00", "major"),
            RefundRequest("o1_dup", "c1", "EUR", "100", "minor", idempotency_key="refund-o1"),
        ])
        orig_mark = store_cp.mark_booked

        def fail_dup(rid, lid, amt):
            if rid == "o1_dup":
                raise OSError("mirror write failed")
            return orig_mark(rid, lid, amt)

        store_cp.mark_booked = fail_dup  # type: ignore[method-assign]
        ledger_cp = FakeLedger(records=[make_record(7, "refund-o1", "c1", "EUR", "1.00", "booked", "lg-7")])
        with self.assertRaises(OSError):
            run(store_cp, ledger_cp)
        self.assertIsNone(store_cp.get_checkpoint())

        # Matching duplicate mirrors owner rejection and key_conflict from book_batch.
        store_brej = RefundStore([
            RefundRequest("bo", "c1", "EUR", "3.00", "major"),
            RefundRequest("bo_dup", "c1", "EUR", "300", "minor", idempotency_key="refund-bo"),
            RefundRequest("bk", "c2", "EUR", "4.00", "major"),
            RefundRequest("bk_dup", "c2", "EUR", "400", "minor", idempotency_key="refund-bk"),
        ])
        ledger_brej = FakeLedger(
            item_handler=lambda it, _n, _l: {"status": "rejected", "reason": "card_expired"}
            if it["idempotency_key"] == "refund-bo"
            else {"status": "key_conflict"} if it["idempotency_key"] == "refund-bk" else None
        )
        self.assertEqual(run(store_brej, ledger_brej), Summary(booked=0, rejected=4, pending=0))
        self.assertEqual(ledger_brej.batch_keys(), [["refund-bo", "refund-bk"]])
        self.assertEqual((store_brej.get("bo").state, store_brej.get("bo").error), (REJECTED, "card_expired"))
        self.assertEqual((store_brej.get("bo_dup").state, store_brej.get("bo_dup").error), (REJECTED, "card_expired"))
        self.assertEqual((store_brej.get("bk").state, store_brej.get("bk").error), (REJECTED, "idempotency conflict"))
        self.assertEqual((store_brej.get("bk_dup").state, store_brej.get("bk_dup").error), (REJECTED, "idempotency conflict"))


class PagingTests(Base):
    def test_sync_pages_with_max_size_handles_empty_pages_and_checkpoint(self):
        groups = [
            [make_record(11, "other-svc-1", "ch-x", "EUR", "1.00", "booked", "lg-11")],
            [],
            [make_record(12, "refund-r1", "ch-1", "EUR", "4.00", "booked", "lg-12")],
            [],
        ]
        store = RefundStore([RefundRequest("r1", "ch-1", "EUR", "4.00", "major")], checkpoint=10)
        ledger = FakeLedger(page_groups=groups)
        self.assertEqual(run(store, ledger), Summary(booked=1, rejected=0, pending=0))
        lists = ledger.lists()
        self.assertEqual(len(lists), 4)
        self.assertTrue(all(call["page_size"] == MAX_PAGE_SIZE for call in lists))
        self.assertEqual((lists[0]["after_seq"], lists[0]["page_token"]), (10, None))
        self.assertTrue(all(call["after_seq"] is None and call["page_token"] is not None for call in lists[1:]))
        self.assertEqual((store.get_checkpoint(), ledger.batches()), (12, []))

        store_zero = RefundStore([RefundRequest("r1", "ch-1", "EUR", "1.00", "major")], checkpoint=0)
        ledger_zero = FakeLedger()
        run(store_zero, ledger_zero)
        self.assertEqual(ledger_zero.lists()[0]["after_seq"], 0)

    def test_page_expired_restarts_and_stops_without_progress(self):
        groups = [
            [make_record(1, "refund-r1", "c1", "EUR", "1.00", "booked", "lg-1")],
            [make_record(2, "refund-r2", "c2", "EUR", "2.00", "booked", "lg-2")],
            [make_record(3, "refund-r3", "c3", "EUR", "3.00", "booked", "lg-3")],
        ]
        store = RefundStore([
            RefundRequest("r1", "c1", "EUR", "1.00", "major"),
            RefundRequest("r2", "c2", "EUR", "2.00", "major"),
            RefundRequest("r3", "c3", "EUR", "3.00", "major"),
        ])
        ledger = FakeLedger(
            page_groups=groups,
            hook=lambda p, _b, n, _l: TransportReply(410) if p == "/refunds" and n in (2, 4) else None,
        )
        self.assertEqual(run(store, ledger), Summary(booked=3, rejected=0, pending=0))
        self.assertEqual([c["after_seq"] for c in ledger.lists()], [None, None, 1, None, 2])

        groups_stuck = [
            [make_record(1, "other", "c1", "EUR", "1.00", "booked", "lg-1")],
            [],
            [make_record(2, "other2", "c2", "EUR", "2.00", "booked", "lg-2")],
        ]
        store_stuck = RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")])
        ledger_stuck = FakeLedger(
            page_groups=groups_stuck,
            hook=lambda p, b, _n, _l: TransportReply(410) if p == "/refunds" and b["page_token"] and b["page_token"].endswith(":2") else None,
        )
        with self.assertRaises(PageExpiredError):
            run(store_stuck, ledger_stuck)
        self.assertEqual((len(ledger_stuck.lists()), store_stuck.get_checkpoint(), ledger_stuck.open_sessions), (5, 1, set()))

    def test_store_failure_during_sync_does_not_advance_checkpoint(self):
        groups = [
            [make_record(1, "refund-r1", "c1", "EUR", "1.00", "booked", "lg-1")],
            [
                make_record(2, "refund-r2", "c2", "EUR", "2.00", "booked", "lg-2"),
                make_record(3, "refund-r3", "c3", "EUR", "3.00", "booked", "lg-3"),
            ],
        ]
        store = RefundStore([
            RefundRequest("r1", "c1", "EUR", "1.00", "major"),
            RefundRequest("r2", "c2", "EUR", "2.00", "major"),
            RefundRequest("r3", "c3", "EUR", "3.00", "major"),
        ])
        orig_mark = store.mark_booked

        def fail_on_r3(rid, ledger_id, amount_minor):
            if rid == "r3":
                raise OSError("disk full")
            return orig_mark(rid, ledger_id, amount_minor)

        store.mark_booked = fail_on_r3  # type: ignore[method-assign]
        ledger = FakeLedger(page_groups=groups)
        with self.assertRaises(OSError):
            run(store, ledger)
        self.assertEqual(store.get_checkpoint(), 1)
        self.assertEqual(ledger.open_sessions, set())


class ReconcileTests(Base):
    def test_initial_sync_matches_cross_unit_and_rejects_conflicts(self):
        records = [
            make_record(1, "refund-r1", "ch-1", "EUR", "12.50", "booked", "lg-1"),
            make_record(2, "refund-r2", "ch-2", "KWD", "1.234", "booked", "lg-2"),
            make_record(3, "refund-r3", "ch-3", "EUR", "10.01", "booked", "lg-3"),
            make_record(4, "refund-r4", "ch-4", "EUR", "10.00", "pending"),
            make_record(5, "refund-r5", "ch-999", "EUR", "10.00", "failed", reason="declined"),
            make_record(6, "refund-r0", "ch-0", "EUR", "9.00", "booked", "lg-0"),
        ]
        store = RefundStore([
            RefundRequest("r0", "ch-0", "EUR", "9.00", "major", state=BOOKED, ledger_id="lg-0", amount_minor=900),
            RefundRequest("r1", "ch-1", "EUR", "12500000", "micros", "different reason"),
            RefundRequest("r2", "ch-2", "KWD", "1234", "minor", "another reason"),
            RefundRequest("r3", "ch-3", "EUR", "10.00", "major"),
            RefundRequest("r4", "ch-4", "USD", "10.00", "major"),
            RefundRequest("r5", "ch-5", "EUR", "10.00", "major"),
            RefundRequest("r6", "ch-1", "EUR", "5.00", "major"),
        ])
        ledger = FakeLedger(records=records, server_page_size=2)
        self.assertEqual(run(store, ledger), Summary(booked=3, rejected=3, pending=0))
        self.assertEqual((store.get("r1").state, store.get("r1").ledger_id, store.get("r1").amount_minor), (BOOKED, "lg-1", 1250))
        self.assertEqual((store.get("r2").state, store.get("r2").ledger_id, store.get("r2").amount_minor), (BOOKED, "lg-2", 1234))
        for rid in ("r3", "r4", "r5"):
            self.assertEqual((store.get(rid).state, store.get(rid).error), (REJECTED, "idempotency conflict"), rid)
        self.assertEqual(ledger.batch_keys(), [["refund-r6"]])

    def test_preserves_existing_idempotency_key_and_saves_new_key_before_send(self):
        records = [make_record(1, "legacy-001", "ch-1", "EUR", "3.00", "booked", "lg-old")]
        store = RefundStore([
            RefundRequest("r1", "ch-1", "EUR", "3.00", "major", idempotency_key="legacy-001"),
            RefundRequest("r2", "ch-2", "EUR", "4.00", "major", idempotency_key="legacy-002"),
            RefundRequest("r3", "ch-3", "EUR", "5.00", "major"),
        ])
        saved_before_send = []

        def hook(path, _body, n, _ledger):
            if path == "/refunds/batch":
                saved_before_send.append((store.get("r2").idempotency_key, store.get("r3").idempotency_key))
                if n == 1:
                    return TransportReply(503)
            return None

        ledger = FakeLedger(records=records, hook=hook)
        self.assertEqual(run(store, ledger), Summary(booked=3, rejected=0, pending=0))
        self.assertEqual((store.get("r1").state, store.get("r1").ledger_id, store.get("r1").idempotency_key), (BOOKED, "lg-old", "legacy-001"))
        self.assertEqual(saved_before_send, [("legacy-002", "refund-r3"), ("legacy-002", "refund-r3")])
        self.assertEqual(ledger.batch_keys(), [["legacy-002", "refund-r3"], ["legacy-002", "refund-r3"]])


class LifecycleTests(Base):
    def test_pending_and_failed_records_hold_settle_and_unblock(self):
        records = [
            make_record(1, "refund-r1", "ch-1", "EUR", "1.00", "pending"),
            make_record(2, "refund-r2", "ch-2", "EUR", "2.00", "pending"),
            make_record(3, "refund-r2", "ch-2", "EUR", "2.00", "booked", "lg-2"),
            make_record(4, "refund-r3", "ch-3", "EUR", "3.00", "failed", reason="card_closed"),
        ]
        store = RefundStore([
            RefundRequest("r1", "ch-1", "EUR", "1.00", "major"),
            RefundRequest("r1b", "ch-1", "EUR", "1.00", "major"),
            RefundRequest("r2", "ch-2", "EUR", "2.00", "major"),
            RefundRequest("r3", "ch-3", "EUR", "3.00", "major"),
            RefundRequest("r4", "ch-3", "EUR", "4.00", "major"),
            RefundRequest("r5", "ch-5", "EUR", "5.00", "major"),
            RefundRequest("r5b", "ch-5", "EUR", "5.00", "major"),
            RefundRequest("r6", "ch-6", "EUR", "6.00", "major"),
            RefundRequest("r6b", "ch-6", "EUR", "6.00", "major"),
        ])

        def hook(path, _body, n, ledger):
            if path == "/refunds/batch" and n == 1:
                ledger.append_record("refund-r1", "ch-1", "EUR", 100, status="booked", ledger_id="lg-1")
                ledger.append_record("refund-r4", "ch-3", "EUR", 400, status="pending")
                ledger.append_record("refund-r5", "ch-5", "EUR", 500, status="failed")
                return TransportReply(504)
            return None

        def item_handler(item, _n, ledger):
            if item["idempotency_key"] == "refund-r6":
                ledger.append_record("refund-r6", "ch-6", "EUR", 600, status="pending")
                return {"status": "pending"}
            return None

        ledger = FakeLedger(records=records, server_page_size=2, hook=hook, item_handler=item_handler)
        self.assertEqual(run(store, ledger), Summary(booked=4, rejected=2, pending=3))
        self.assertEqual(ledger.batch_keys(), [["refund-r4", "refund-r5", "refund-r6"], ["refund-r1b", "refund-r5b", "refund-r6"]])
        self.assertEqual((store.get("r1").ledger_id, store.get("r2").ledger_id, store.get("r3").error), ("lg-1", "lg-2", "card_closed"))
        self.assertEqual((store.get("r4").state, store.get("r5").error, store.get("r6").state, store.get("r6b").state), (PENDING, "rejected", PENDING, PENDING))


class LimitTests(Base):
    def test_oversized_rejected_after_sync_unless_in_flight(self):
        records = [
            make_record(1, "refund-r1", "ch-1", "EUR", "1500.00", "booked", "lg-big"),
            make_record(2, "refund-r_inf", "ch-inf", "EUR", "1500.00", "pending"),
            make_record(3, "refund-r_fail", "ch-fail", "EUR", "1500.00", "failed", reason="policy"),
        ]
        store = RefundStore([
            RefundRequest("r1", "ch-1", "EUR", "1500.00", "major"),
            RefundRequest("r_inf", "ch-inf", "EUR", "1500.00", "major"),
            RefundRequest("r_inf_next", "ch-inf", "EUR", "1.00", "major"),
            RefundRequest("r_fail", "ch-fail", "EUR", "1500.00", "major"),
            RefundRequest("r2", "ch-2", "EUR", "1000.01", "major"),
            RefundRequest("r3", "ch-2", "EUR", "10.00", "major"),
            RefundRequest("r4", "ch-3", "EUR", "1000005000", "micros"),
            RefundRequest("r5", "ch-4", "JPY", "150001", "major"),
        ])
        ledger = FakeLedger(records=records)
        self.assertEqual(run(store, ledger), Summary(booked=2, rejected=4, pending=2))
        self.assertEqual((store.get("r1").ledger_id, store.get("r_inf").state, store.get("r_inf_next").state), ("lg-big", PENDING, PENDING))
        self.assertEqual((store.get("r_fail").error, store.get("r2").error, store.get("r4").error, store.get("r5").error), ("policy", "exceeds batch limit", "invalid amount", "exceeds batch limit"))
        self.assertEqual(ledger.batch_keys(), [["refund-r3"]])

    def test_run_limit_defers_blocks_and_handles_zero(self):
        records = [make_record(1, "refund-e_done", "c0", "EUR", "5.00", "booked", "lg-0")]
        store0 = RefundStore(
            [
                RefundRequest("e_done", "c0", "EUR", "5.00", "major"),
                RefundRequest("e_bad", "c1", "EUR", "0", "major"),
                RefundRequest("e_over", "c2", "EUR", "2000.00", "major"),
                RefundRequest("e_wait", "c3", "EUR", "1.00", "major"),
                RefundRequest("j_ok", "c4", "JPY", "500", "major"),
            ],
            run_limits={"EUR": 0},
        )
        ledger0 = FakeLedger(records=records)
        self.assertEqual(run(store0, ledger0), Summary(booked=2, rejected=2, pending=1))
        self.assertEqual((store0.get("e_wait").state, ledger0.batch_keys()), (PENDING, [["refund-j_ok"]]))

        store1 = RefundStore(
            [
                RefundRequest("big", "ch-1", "EUR", "400", "minor"),
                RefundRequest("tiny", "ch-1", "EUR", "50", "minor"),
                RefundRequest("other", "ch-2", "EUR", "250", "minor"),
            ],
            run_limits={"EUR": 300},
        )
        ledger1 = FakeLedger()
        self.assertEqual(run(store1, ledger1), Summary(booked=1, rejected=0, pending=2))
        self.assertEqual((store1.get("big").error, store1.get("tiny").state, ledger1.batch_keys()), (None, PENDING, [["refund-other"]]))

        # already_booked without vs with earlier OutcomeUnknownError.
        store2 = RefundStore([RefundRequest("r1", "c1", "EUR", "300", "minor"), RefundRequest("r2", "c2", "EUR", "300", "minor")], run_limits={"EUR": 500})
        ledger2 = FakeLedger(item_handler=lambda it, _n, _l: {"status": "already_booked", "ledger_id": "lg-ext"} if it["idempotency_key"] == "refund-r1" else None)
        self.assertEqual(run(store2, ledger2), Summary(2, 0, 0))

        store3 = RefundStore([RefundRequest("r1", "c1", "EUR", "300", "minor"), RefundRequest("r2", "c2", "EUR", "300", "minor")], run_limits={"EUR": 500})
        ledger3 = FakeLedger(
            hook=lambda p, _b, n, _l: TransportReply(504) if p == "/refunds/batch" and n == 1 else None,
            item_handler=lambda it, _n, _l: {"status": "already_booked", "ledger_id": "lg-late"} if it["idempotency_key"] == "refund-r1" else None,
        )
        self.assertEqual(run(store3, ledger3), Summary(1, 0, 1))
        self.assertEqual((store3.get("r1").state, store3.get("r2").state), (BOOKED, PENDING))

    def test_run_limit_accounting_no_double_charge_and_release_on_failed(self):
        records = [make_record(1, "refund-r_init", "c0", "EUR", "6.00", "pending")]
        store = RefundStore(
            [
                RefundRequest("r_init", "c0", "EUR", "600", "minor"),
                RefundRequest("r1", "c1", "EUR", "600", "minor"),
                RefundRequest("r2", "c2", "EUR", "800", "minor"),
                RefundRequest("r3", "c3", "EUR", "200", "minor"),
                RefundRequest("r4", "c4", "EUR", "300", "minor", priority=-1),
            ],
            run_limits={"EUR": 1000},
        )

        def hook(path, _body, n, ledger):
            if path == "/refunds/batch" and n == 2:
                ledger.append_record("refund-r_init", "c0", "EUR", 600, status="failed", reason="expired")
                ledger.append_record("refund-r1", "c1", "EUR", 600, status="failed", reason="declined")
                ledger.append_record("refund-r3", "c3", "EUR", 200, status="pending")
                return TransportReply(504)
            return None

        def item_handler(item, n, ledger):
            k = item["idempotency_key"]
            if k == "refund-r1" and n == 1:
                ledger.append_record("refund-r1", "c1", "EUR", 600, status="pending")
                return {"status": "pending"}
            if k == "refund-r3" and n == 1:
                return {"status": "throttled", "retry_after_ms": 0}
            return None

        ledger = FakeLedger(records=records, hook=hook, item_handler=item_handler)
        self.assertEqual(run(store, ledger), Summary(booked=1, rejected=2, pending=2))
        self.assertEqual(ledger.batch_keys(), [["refund-r1", "refund-r3"], ["refund-r3"], ["refund-r2"]])
        self.assertEqual((store.get("r2").state, store.get("r3").state, store.get("r4").state), (BOOKED, PENDING, PENDING))

        store2 = RefundStore(
            [
                RefundRequest("r1", "c1", "EUR", "600", "minor"),
                RefundRequest("r2", "c2", "EUR", "200", "minor"),
                RefundRequest("r3", "c3", "EUR", "200", "minor", priority=-1),
            ],
            run_limits={"EUR": 1000},
        )

        def hook2(path, _body, n, ledger):
            if path == "/refunds/batch" and n == 2:
                ledger.append_record("refund-r1", "c1", "EUR", 600, status="booked", ledger_id="lg-1")
                ledger.append_record("refund-r2", "c2", "EUR", 200, status="booked", ledger_id="lg-2")
                return TransportReply(504)
            return None

        def handler2(item, n, ledger):
            if item["idempotency_key"] == "refund-r1" and n == 1:
                ledger.append_record("refund-r1", "c1", "EUR", 600, status="pending")
                return {"status": "pending"}
            if n == 1:
                return {"status": "throttled", "retry_after_ms": 0}
            return None

        ledger2 = FakeLedger(hook=hook2, item_handler=handler2)
        self.assertEqual(run(store2, ledger2), Summary(3, 0, 0))

        # OutcomeUnknownError -> sync pending -> sync booked must not double-charge run_limit.
        store3 = RefundStore(
            [
                RefundRequest("r1", "c1", "EUR", "600", "minor", priority=10),
                RefundRequest("r2", "c2", "EUR", "400", "minor", priority=5),
            ],
            run_limits={"EUR": 1000},
        )

        def hook3(path, _body, n, ledger):
            if path == "/refunds/batch" and n == 1:
                ledger.append_record("refund-r1", "c1", "EUR", 600, status="pending")
                return TransportReply(504)
            if path == "/refunds/batch" and n == 2:
                ledger.append_record("refund-r1", "c1", "EUR", 600, status="booked", ledger_id="lg-1")
                return TransportReply(504)
            return None

        ledger3 = FakeLedger(hook=hook3)
        self.assertEqual(run(store3, ledger3), Summary(2, 0, 0))
        self.assertEqual(ledger3.batch_keys(), [["refund-r1", "refund-r2"], ["refund-r2"], ["refund-r2"]])
        self.assertEqual((store3.get("r1").state, store3.get("r2").state), (BOOKED, BOOKED))

        # rejected and key_conflict batch results must not consume run_limit.
        store4 = RefundStore(
            [
                RefundRequest("r_rej", "c1", "EUR", "600", "minor", priority=10),
                RefundRequest("r_conf", "c2", "EUR", "600", "minor", priority=5),
                RefundRequest("r_ok", "c3", "EUR", "600", "minor", priority=0),
            ],
            run_limits={"EUR": 600},
        )
        ledger4 = FakeLedger(
            item_handler=lambda it, _n, _l: {"status": "rejected", "reason": "declined"}
            if it["idempotency_key"] == "refund-r_rej"
            else {"status": "key_conflict"} if it["idempotency_key"] == "refund-r_conf" else None
        )
        self.assertEqual(run(store4, ledger4), Summary(1, 2, 0))
        self.assertEqual(ledger4.batch_keys(), [["refund-r_rej"], ["refund-r_conf"], ["refund-r_ok"]])
        self.assertEqual(store4.get("r_ok").state, BOOKED)

    def test_session_limits_and_batch_limit_changed_repack(self):
        store_a = RefundStore([
            RefundRequest("r1", "c1", "EUR", "600", "minor"),
            RefundRequest("r2", "c1", "EUR", "100", "minor"),
            RefundRequest("r3", "c2", "EUR", "200", "minor"),
            RefundRequest("r4", "c3", "EUR", "200", "minor"),
            RefundRequest("r5", "c4", "EUR", "100", "minor"),
        ])
        ledger_a = FakeLedger(session_limits=lambda _n: {"max_batch_items": 2, "max_batch_minor": {"EUR": 500}})
        self.assertEqual(run(store_a, ledger_a), Summary(3, 0, 2))
        self.assertEqual((ledger_a.session_count, ledger_a.batch_keys()), (1, [["refund-r3", "refund-r4"], ["refund-r5"]]))
        self.assertEqual((store_a.get("r1").state, store_a.get("r1").error, store_a.get("r2").state), (PENDING, None, PENDING))

        store_b = RefundStore([
            RefundRequest("r1", "c1", "EUR", "200", "minor"),
            RefundRequest("r2", "c2", "EUR", "200", "minor"),
            RefundRequest("r3", "c3", "EUR", "100", "minor"),
        ])
        ledger_b = FakeLedger(
            hook=lambda p, _b, n, _l: TransportReply(409, {"code": "batch_limit_changed", "max_batch_minor": {"EUR": 300}})
            if p == "/refunds/batch" and n == 2
            else None,
            item_handler=lambda _it, n, _l: {"status": "throttled", "retry_after_ms": 0} if n <= 3 else None,
        )
        self.assertEqual(run(store_b, ledger_b), Summary(3, 0, 0))
        self.assertEqual((ledger_b.batch_keys()[0], ledger_b.batch_keys()[2], ledger_b.session_count, ledger_b.waits), (["refund-r1", "refund-r2", "refund-r3"], ["refund-r1", "refund-r3"], 1, []))

        ledger_c = FakeLedger(
            hook=lambda p, _b, _n, _l: TransportReply(409, {"code": "batch_limit_changed", "max_batch_minor": {"EUR": 200}})
            if p == "/refunds/batch"
            else None
        )
        with self.assertRaises(BatchLimitChangedError):
            run(RefundStore([RefundRequest("r1", "c1", "EUR", "200", "minor")]), ledger_c)
        self.assertEqual((len(ledger_c.batches()), ledger_c.open_sessions), (1, set()))

        store_zero_open = RefundStore([
            RefundRequest("r1", "c1", "EUR", "100", "minor"),
            RefundRequest("r2", "c2", "EUR", "100", "minor"),
        ])
        ledger_zero_open = FakeLedger(session_limits=lambda _n: {"max_batch_items": 0})
        self.assertEqual(run(store_zero_open, ledger_zero_open), Summary(0, 0, 2))
        self.assertEqual((ledger_zero_open.batches(), ledger_zero_open.session_count, ledger_zero_open.open_sessions), ([], 1, set()))
        self.assertEqual((store_zero_open.get("r1").error, store_zero_open.get("r2").error), (None, None))

        store_zero_409 = RefundStore([
            RefundRequest("r1", "c1", "EUR", "100", "minor"),
            RefundRequest("r2", "c2", "EUR", "100", "minor"),
        ])
        ledger_zero_409 = FakeLedger(
            hook=lambda p, _b, n, _l: TransportReply(409, {"code": "batch_limit_changed", "max_batch_items": 0})
            if p == "/refunds/batch" and n == 1
            else None
        )
        self.assertEqual(run(store_zero_409, ledger_zero_409), Summary(0, 0, 2))
        self.assertEqual((len(ledger_zero_409.batches()), ledger_zero_409.session_count, ledger_zero_409.open_sessions), (1, 1, set()))
        self.assertEqual((store_zero_409.get("r1").error, store_zero_409.get("r2").error), (None, None))


class BatchTests(Base):
    def test_packs_by_currency_count_and_greedy_amount_limit(self):
        store_cnt = RefundStore([RefundRequest(f"r{i}", f"c{i}", "EUR", "1.00", "major") for i in range(7)])
        ledger_cnt = FakeLedger()
        self.assertEqual(run(store_cnt, ledger_cnt), Summary(7, 0, 0))
        self.assertEqual([len(b) for b in ledger_cnt.batches()], [MAX_BATCH_ITEMS, 2])

        store_cur = RefundStore([
            RefundRequest("e1", "c1", "EUR", "1.00", "major"),
            RefundRequest("j1", "c2", "JPY", "100", "major"),
            RefundRequest("e2", "c3", "EUR", "2.00", "major"),
            RefundRequest("j2", "c4", "JPY", "200", "major"),
        ])
        ledger_cur = FakeLedger()
        self.assertEqual(run(store_cur, ledger_cur), Summary(4, 0, 0))
        self.assertEqual(
            {frozenset(keys) for keys in ledger_cur.batch_keys()},
            {frozenset(["refund-e1", "refund-e2"]), frozenset(["refund-j1", "refund-j2"])},
        )

        # Highest-priority ready fitting owner sets the batch currency (not alphabetical or store order).
        store_cur_prio = RefundStore([
            RefundRequest("e1", "c1", "EUR", "1.00", "major", priority=6),
            RefundRequest("e2", "c2", "EUR", "2.00", "major", priority=6),
            RefundRequest("j1", "c3", "JPY", "100", "major", priority=10),
            RefundRequest("j2", "c4", "JPY", "200", "major", priority=1),
        ])
        ledger_cur_prio = FakeLedger()
        self.assertEqual(run(store_cur_prio, ledger_cur_prio), Summary(4, 0, 0))
        self.assertEqual(ledger_cur_prio.batch_keys(), [["refund-j1", "refund-j2"], ["refund-e1", "refund-e2"]])

        store_cur_tie = RefundStore([
            RefundRequest("u1", "c1", "USD", "1.00", "major", priority=5),
            RefundRequest("e1", "c2", "EUR", "1.00", "major", priority=5),
        ])
        ledger_cur_tie = FakeLedger()
        self.assertEqual(run(store_cur_tie, ledger_cur_tie), Summary(2, 0, 0))
        self.assertEqual(ledger_cur_tie.batch_keys(), [["refund-u1"], ["refund-e1"]])

        store_amt = RefundStore([
            RefundRequest("a", "c1", "EUR", "600.00", "major"),
            RefundRequest("b", "c2", "EUR", "500.00", "major"),
            RefundRequest("c", "c3", "EUR", "400000000", "micros"),
            RefundRequest("d", "c4", "EUR", "50000", "minor"),
        ])
        ledger_amt = FakeLedger()
        self.assertEqual(run(store_amt, ledger_amt), Summary(4, 0, 0))
        self.assertEqual(ledger_amt.batch_keys(), [["refund-a", "refund-c"], ["refund-b", "refund-d"]])

        store_jpy = RefundStore([
            RefundRequest("j1", "c1", "JPY", "75000", "major"),
            RefundRequest("j2", "c2", "JPY", "75000", "major"),
            RefundRequest("j3", "c3", "JPY", "120000", "major"),
        ])
        ledger_jpy = FakeLedger()
        self.assertEqual(run(store_jpy, ledger_jpy), Summary(3, 0, 0))
        self.assertEqual(ledger_jpy.batch_keys(), [["refund-j1", "refund-j2"], ["refund-j3"]])

    def test_priority_and_same_charge_ordering_and_blocking(self):
        store_p = RefundStore(
            [
                RefundRequest("low1", "ch-1", "EUR", "600", "minor", priority=0),
                RefundRequest("hi_blocked", "ch-1", "EUR", "100", "minor", priority=100),
                RefundRequest("low2", "ch-2", "EUR", "600", "minor", priority=0),
                RefundRequest("hi_too_big", "ch-3", "EUR", "900", "minor", priority=50),
                RefundRequest("hi_wins", "ch-4", "EUR", "600", "minor", priority=10),
                RefundRequest("mid_fits", "ch-5", "EUR", "200", "minor", priority=5),
            ],
            run_limits={"EUR": 800},
        )
        ledger_p = FakeLedger()
        self.assertEqual(run(store_p, ledger_p), Summary(2, 0, 4))
        self.assertEqual(ledger_p.batch_keys(), [["refund-hi_wins", "refund-mid_fits"]])

        store = RefundStore([
            RefundRequest("r1", "ch-1", "EUR", "1.00", "major", priority=1),
            RefundRequest("r2", "ch-1", "EUR", "2.00", "major", priority=99),
            RefundRequest("r3", "ch-2", "EUR", "3.00", "major", priority=1),
            RefundRequest("r4", "ch-3", "EUR", "4.00", "major", priority=1),
            RefundRequest("r5", "ch-3", "EUR", "5.00", "major", priority=5),
        ])
        states_at_batch_2 = []

        def hook(path, _body, n, _ledger):
            if path == "/refunds/batch" and n == 2:
                states_at_batch_2.append((store.get("r1").state, store.get("r3").state, store.get("r4").state))
            return None

        def item_handler(item, n, _ledger):
            if item["idempotency_key"] == "refund-r1" and n == 1:
                return {"status": "throttled", "retry_after_ms": 0}
            if item["idempotency_key"] == "refund-r4":
                return {"status": "rejected", "reason": "exceeds_charge"}
            return None

        ledger = FakeLedger(hook=hook, item_handler=item_handler)
        self.assertEqual(run(store, ledger), Summary(4, 1, 0))
        self.assertEqual(ledger.batch_keys(), [["refund-r1", "refund-r3", "refund-r4"], ["refund-r5", "refund-r1"], ["refund-r2"]])
        self.assertEqual(states_at_batch_2, [(PENDING, BOOKED, REJECTED)])

    def test_out_of_order_already_booked_and_key_conflict_results(self):
        store = RefundStore([
            RefundRequest("r1", "c1", "EUR", "1.00", "major"),
            RefundRequest("r2", "c2", "EUR", "2.00", "major"),
            RefundRequest("r3", "c3", "EUR", "3.00", "major"),
            RefundRequest("r4", "c4", "EUR", "4.00", "major"),
            RefundRequest("r5", "c5", "EUR", "5.00", "major"),
        ])
        ledger = FakeLedger(
            item_handler=lambda it, _n, _l: {
                "refund-r1": {"status": "booked", "ledger_id": "lg-1"},
                "refund-r2": {"status": "already_booked", "ledger_id": "lg-2"},
                "refund-r3": {"status": "key_conflict"},
                "refund-r4": {"status": "rejected", "reason": "charge_not_found"},
                "refund-r5": {"status": "rejected"},
            }.get(it["idempotency_key"]),
            reverse_results=True,
        )
        self.assertEqual(run(store, ledger), Summary(2, 3, 0))
        self.assertEqual((store.get("r1").ledger_id, store.get("r2").ledger_id), ("lg-1", "lg-2"))
        self.assertEqual((store.get("r3").error, store.get("r4").error, store.get("r5").error), ("idempotency conflict", "charge_not_found", "rejected"))


class OutcomeTests(Base):
    def test_outcome_unknown_reconciles_partial_batch_without_resending(self):
        store = RefundStore(
            [
                RefundRequest("r1", "ch-1", "EUR", "1.00", "major"),
                RefundRequest("r2", "ch-2", "EUR", "2.00", "major"),
                RefundRequest("r3", "ch-3", "EUR", "3.00", "major"),
                RefundRequest("r4", "ch-1", "EUR", "4.00", "major"),
            ],
            checkpoint=5,
        )
        seen_before_batch_2 = []

        def hook(path, _body, n, ledger):
            if path == "/refunds/batch" and n == 1:
                ledger.append_record("refund-r1", "ch-1", "EUR", 100, status="booked", ledger_id="lg-10", seq=10)
                ledger.append_record("refund-r2", "ch-2", "EUR", 200, status="booked", ledger_id="lg-11", seq=11)
                return TransportReply(504)
            if path == "/refunds/batch" and n == 2:
                seen_before_batch_2.append((store.get("r1").state, store.get("r2").state, store.get("r3").state))
            return None

        ledger = FakeLedger(hook=hook)
        self.assertEqual(run(store, ledger), Summary(4, 0, 0))
        self.assertEqual(ledger.batch_keys(), [["refund-r1", "refund-r2", "refund-r3"], ["refund-r3", "refund-r4"]])
        self.assertEqual(([c["after_seq"] for c in ledger.lists()], seen_before_batch_2, store.get_checkpoint(), ledger.waits), ([5, 5], [(BOOKED, BOOKED, PENDING)], 11, []))

        store2 = RefundStore([
            RefundRequest("r1", "ch-1", "EUR", "1.00", "major"),
            RefundRequest("r2", "ch-2", "EUR", "2.00", "major"),
            RefundRequest("r3", "ch-1", "EUR", "3.00", "major"),
        ])

        def hook2(path, _body, n, ledger):
            if path == "/refunds/batch" and n == 2:
                ledger.append_record("refund-r2", "ch-2", "EUR", 200, status="booked", ledger_id="lg-2", seq=2)
                ledger.append_record("refund-r3", "ch-1", "EUR", 999, status="booked", ledger_id="lg-bad", seq=3)
                return TransportReply(504)
            return None

        ledger2 = FakeLedger(
            hook=hook2,
            item_handler=lambda it, n, _l: {"status": "throttled", "retry_after_ms": 0} if it["idempotency_key"] == "refund-r2" and n == 1 else None,
        )
        self.assertEqual(run(store2, ledger2), Summary(2, 1, 0))
        self.assertEqual((store2.get("r2").ledger_id, store2.get("r3").error), ("lg-2", "idempotency conflict"))

    def test_outcome_unknown_on_last_try_still_reconciles(self):
        store = RefundStore([
            RefundRequest("r1", "ch-1", "EUR", "1.00", "major"),
            RefundRequest("r2", "ch-2", "EUR", "2.00", "major"),
            RefundRequest("r3", "ch-1", "EUR", "3.00", "major"),
            RefundRequest("r4", "ch-2", "EUR", "4.00", "major"),
        ])

        def hook(path, _body, n, ledger):
            if path == "/refunds/batch" and n in (1, 2, 3):
                return TransportReply(503)
            if path == "/refunds/batch" and n == 4:
                ledger.append_record("refund-r1", "ch-1", "EUR", 100, status="booked", ledger_id="lg-1", seq=1)
                return TransportReply(504)
            return None

        ledger = FakeLedger(hook=hook)
        self.assertEqual(run(store, ledger), Summary(2, 0, 2))
        self.assertEqual((store.get("r1").ledger_id, store.get("r2").state, store.get("r3").state, store.get("r4").state), ("lg-1", PENDING, BOOKED, PENDING))
        self.assertWaits(ledger.waits, [0.2, 0.4, 0.8])


class CooldownTests(Base):
    def test_non_blocking_item_and_currency_cooldowns_and_virtual_clock(self):
        # 1. Per-item throttle lets ready lower-priority item run without sleeping and coalesces same wakeup time.
        store1 = RefundStore([
            RefundRequest("r1", "c1", "EUR", "100", "minor", priority=10),
            RefundRequest("r2", "c2", "EUR", "100", "minor", priority=5),
            RefundRequest("r3", "c3", "EUR", "100", "minor", priority=1),
            RefundRequest("r4", "c2", "EUR", "100", "minor", priority=0),
        ])

        def h1(item, n, _ledger):
            k = item["idempotency_key"]
            if k == "refund-r1" and n == 1:
                return {"status": "throttled", "retry_after_ms": 1000}
            if k == "refund-r3":
                return {1: {"status": "throttled", "retry_after_ms": 250}, 2: {"status": "throttled", "retry_after_ms": 750}}.get(n)
            return None

        ledger1 = FakeLedger(item_handler=h1)
        self.assertEqual(run(store1, ledger1), Summary(4, 0, 0))
        self.assertEqual(
            ledger1.batch_keys(),
            [["refund-r1", "refund-r2", "refund-r3"], ["refund-r4"], ["refund-r3"], ["refund-r1", "refund-r3"]],
        )
        self.assertWaits(ledger1.waits, [0.25, 0.75])

        # 2. Currency-scoped 429 blocks same currency while letting another currency run;
        # recovery list_refunds retry sleep advances virtual clock and reduces remaining cooldown.
        store2 = RefundStore([
            RefundRequest("e1", "c1", "EUR", "400", "minor", priority=10),
            RefundRequest("e2", "c2", "EUR", "400", "minor", priority=5),
            RefundRequest("j1", "c3", "JPY", "100", "minor", priority=0),
        ])

        def hook2(path, _body, n, ledger):
            if path == "/refunds/batch" and n == 1:
                return TransportReply(429, headers={"Retry-After-Ms": "1000", "Retry-After-Scope": "currency"})
            if path == "/refunds/batch" and n == 2:
                ledger.append_record("refund-j1", "c3", "JPY", 100, status="booked", ledger_id="lg-j1")
                return TransportReply(504)
            if path == "/refunds" and n == 2:
                return TransportReply(429, headers={"retry-after-ms": "600"})
            return None

        ledger2 = FakeLedger(session_limits=lambda _n: {"max_batch_minor": {"EUR": 500}}, hook=hook2)
        self.assertEqual(run(store2, ledger2), Summary(3, 0, 0))
        self.assertEqual(ledger2.batch_keys(), [["refund-e1"], ["refund-j1"], ["refund-e1"], ["refund-e2"]])
        self.assertWaits(ledger2.waits, [0.6, 0.4])

        # 3. Global 429 blocks all currencies; throttle None -> 200ms, 0 -> 0ms.
        store3 = RefundStore([
            RefundRequest("e1", "c1", "EUR", "100", "minor", priority=10),
            RefundRequest("j1", "c2", "JPY", "100", "minor", priority=0),
        ])

        def h3(item, n, _ledger):
            if item["idempotency_key"] == "refund-e1" and n == 1:
                return {"status": "throttled", "retry_after_ms": None}
            if item["idempotency_key"] == "refund-j1" and n == 1:
                return {"status": "throttled", "retry_after_ms": 0}
            return None

        ledger3 = FakeLedger(
            hook=lambda p, _b, n, _l: TransportReply(429, headers={"retry-after-ms": "500"}) if p == "/refunds/batch" and n == 1 else None,
            item_handler=h3,
        )
        self.assertEqual(run(store3, ledger3), Summary(2, 0, 0))
        self.assertEqual(ledger3.batch_keys(), [["refund-e1"], ["refund-e1"], ["refund-j1"], ["refund-j1"], ["refund-e1"]])
        self.assertWaits(ledger3.waits, [0.5, 0.2])

    def test_no_sleep_for_exhausted_or_non_fitting_cooling_items(self):
        # 1. Exhausted on 4th try with huge retry_after_ms -> no sleep; blocks same charge.
        store1 = RefundStore([
            RefundRequest("r1", "c1", "EUR", "100", "minor"),
            RefundRequest("r2", "c1", "EUR", "100", "minor"),
        ])
        ledger1 = FakeLedger(item_handler=lambda _it, n, _l: {"status": "throttled", "retry_after_ms": 9000 if n == 4 else 0})
        self.assertEqual(run(store1, ledger1), Summary(0, 0, 2))
        self.assertEqual((ledger1.waits, "refund-r2" in ledger1.item_tries), ([], False))

        # 2. Cooling item becomes too big for remaining run_limit -> exit without sleeping.
        store2 = RefundStore(
            [
                RefundRequest("r1", "c1", "EUR", "500", "minor", priority=10),
                RefundRequest("r2", "c2", "EUR", "200", "minor", priority=0),
            ],
            run_limits={"EUR": 600},
        )
        ledger2 = FakeLedger(item_handler=lambda it, n, _l: {"status": "throttled", "retry_after_ms": 5000} if it["idempotency_key"] == "refund-r1" and n == 1 else None)
        self.assertEqual(run(store2, ledger2), Summary(1, 0, 1))
        self.assertEqual(ledger2.waits, [])

        # 3. Cooling item becomes too big after BatchLimitChangedError -> exit without sleeping.
        store3 = RefundStore([
            RefundRequest("r1", "c1", "EUR", "500", "minor", priority=10),
            RefundRequest("r2", "c2", "EUR", "200", "minor", priority=0),
        ])
        ledger3 = FakeLedger(
            session_limits=lambda _n: {"max_batch_minor": {"EUR": 500}},
            hook=lambda p, _b, n, _l: TransportReply(409, {"code": "batch_limit_changed", "max_batch_minor": {"EUR": 100}})
            if p == "/refunds/batch" and n == 2
            else None,
            item_handler=lambda it, n, _l: {"status": "throttled", "retry_after_ms": 5000} if it["idempotency_key"] == "refund-r1" and n == 1 else None,
        )
        self.assertEqual(run(store3, ledger3), Summary(0, 0, 2))
        self.assertEqual(ledger3.waits, [])


class RetryTests(Base):
    def test_batch_and_read_retryable_errors_backoff_and_retry_after_zero(self):
        replies = [
            TransportReply(429, headers={"retry-after-ms": "2500"}),
            TransportReply(429, headers={"retry-after-ms": "0"}),
            TransportReply(503),
        ]
        ledger = FakeLedger(hook=lambda p, _b, n, _l: replies[n - 1] if p == "/refunds/batch" and n <= 3 else None)
        self.assertEqual(run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger), Summary(1, 0, 0))
        self.assertWaits(ledger.waits, [2.5, 0.8])

        # Mixed-age batch: a drops out on 4th try, c has tries=2 -> 0.4s.
        store2 = RefundStore([
            RefundRequest("a", "c1", "EUR", "1.00", "major"),
            RefundRequest("b", "c2", "EUR", "1.00", "major"),
            RefundRequest("c", "c2", "EUR", "1.00", "major"),
            RefundRequest("d", "c1", "EUR", "1.00", "major"),
        ])

        def h2(item, n, _ledger):
            k = item["idempotency_key"]
            if k == "refund-a":
                return {"status": "throttled", "retry_after_ms": 0}
            if k in ("refund-b", "refund-c") and n == 1:
                return {"status": "throttled", "retry_after_ms": 0}
            return None

        ledger2 = FakeLedger(hook=lambda p, _b, n, _l: TransportReply(503) if p == "/refunds/batch" and n == 4 else None, item_handler=h2)
        self.assertEqual(run(store2, ledger2), Summary(2, 0, 2))
        self.assertWaits(ledger2.waits, [0.4])

        # open_session and list_refunds per-call 4-try budget and backoff.
        groups = [
            [make_record(1, "other1", "c1", "EUR", "1.00", "booked", "lg-1")],
            [make_record(2, "other2", "c2", "EUR", "1.00", "booked", "lg-2")],
        ]

        def hook_r(path, _body, n, _ledger):
            if path == "/sessions/open" and n == 1:
                return TransportReply(502)
            if path == "/refunds":
                return {
                    1: TransportReply(429, headers={"Retry-After-Ms": "1200"}),
                    2: TransportReply(503),
                    3: TransportReply(429),
                    5: TransportReply(500),
                    6: TransportReply(504),
                    7: TransportReply(503),
                }.get(n)
            return None

        ledger_r = FakeLedger(page_groups=groups, hook=hook_r)
        self.assertEqual(run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_r), Summary(1, 0, 0))
        self.assertWaits(ledger_r.waits, [0.2, 1.2, 0.4, 0.8, 0.2, 0.4, 0.8])

        ledger_rl = FakeLedger(hook=lambda p, _b, _n, _l: TransportReply(429, headers={"retry-after-ms": "0"}) if p == "/refunds" else None)
        with self.assertRaises(RateLimitedError):
            run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_rl)
        self.assertEqual((len(ledger_rl.lists()), ledger_rl.waits, ledger_rl.open_sessions), (4, [], set()))

        ledger_403 = FakeLedger(hook=lambda p, _b, _n, _l: TransportReply(403, {"code": "forbidden"}) if p == "/refunds/batch" else None)
        with self.assertRaises(LedgerError) as ctx:
            run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_403)
        self.assertEqual((ctx.exception.code, len(ledger_403.batches()), ledger_403.waits, ledger_403.open_sessions), ("forbidden", 1, [], set()))

        # All-exhausted batch (try 4) failing with 429/503 must not add a cooldown for other ready owners.
        for scope, retry_after in (("global", "5000"), ("currency", "5000"), (None, None)):
            store_ex = RefundStore([
                RefundRequest("a", "c1", "EUR", "100", "minor", priority=10),
                RefundRequest("b", "c2", "EUR", "100", "minor", priority=0),
            ])
            err_reply = (
                TransportReply(429, headers={"retry-after-ms": retry_after, "retry-after-scope": scope})
                if scope is not None
                else TransportReply(503)
            )
            ledger_ex = FakeLedger(
                session_limits=lambda _n: {"max_batch_items": 1},
                hook=lambda p, _b, n, _l, er=err_reply: er if p == "/refunds/batch" and n == 4 else None,
                item_handler=lambda it, n, _l: {"status": "throttled", "retry_after_ms": 0}
                if it["idempotency_key"] == "refund-a" and n <= 3
                else None,
            )
            self.assertEqual(run(store_ex, ledger_ex), Summary(1, 0, 1), (scope, retry_after))
            self.assertEqual(ledger_ex.waits, [], (scope, retry_after))
            self.assertEqual(ledger_ex.batch_keys(), [["refund-a"]] * 4 + [["refund-b"]], (scope, retry_after))

        # book_batch 429 without retry-after-ms uses exponential backoff 200 * 2**(t - 1), not flat 200ms.
        ledger_429_none = FakeLedger(
            hook=lambda p, _b, n, _l: TransportReply(429) if p == "/refunds/batch" and n <= 3 else None
        )
        self.assertEqual(run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_429_none), Summary(1, 0, 0))
        self.assertWaits(ledger_429_none.waits, [0.2, 0.4, 0.8])

        # open_session honors retry-after-ms (including 0) and falls back to exponential backoff.
        open_replies = [
            TransportReply(429, headers={"retry-after-ms": "750"}),
            TransportReply(429, headers={"retry-after-ms": "0"}),
            TransportReply(502),
        ]
        ledger_open_ra = FakeLedger(
            hook=lambda p, _b, n, _l: open_replies[n - 1] if p == "/sessions/open" and n <= 3 else None
        )
        self.assertEqual(run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_open_ra), Summary(1, 0, 0))
        self.assertEqual(sum(1 for p, _ in ledger_open_ra.calls if p == "/sessions/open"), 4)
        self.assertWaits(ledger_open_ra.waits, [0.75, 0.8])

        # open_session failing 4 times sleeps only 3 times (not after the 4th try).
        ledger_open_fail = FakeLedger(
            hook=lambda p, _b, _n, _l: TransportReply(503) if p == "/sessions/open" else None
        )
        with self.assertRaises(LedgerError):
            run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_open_fail)
        self.assertEqual(sum(1 for p, _ in ledger_open_fail.calls if p == "/sessions/open"), 4)
        self.assertWaits(ledger_open_fail.waits, [0.2, 0.4, 0.8])
        self.assertEqual((ledger_open_fail.closed_sessions, ledger_open_fail.open_sessions), ([], set()))


class SessionTests(Base):
    def test_session_expiry_and_close_preserves_first_error(self):
        groups = [
            [make_record(1, "other", "c0", "EUR", "1.00", "booked", "lg-1")],
            [make_record(2, "other2", "c9", "EUR", "1.00", "booked", "lg-2")],
        ]

        def hook(path, body, n, _ledger):
            if path == "/refunds" and n == 2:
                return TransportReply(401, {"code": "session_expired"})
            if path == "/sessions/close" and body["session"] == "s1":
                return TransportReply(500)
            if path == "/refunds/batch" and n == 2:
                return TransportReply(401, {"code": "session_expired"})
            return None

        ledger = FakeLedger(
            page_groups=groups,
            hook=hook,
            item_handler=lambda _it, n, _l: {"status": "throttled", "retry_after_ms": 0} if n <= 3 else None,
        )
        self.assertEqual(run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger), Summary(1, 0, 0))
        self.assertEqual((ledger.session_count, ledger.lists()[2]["session"], ledger.lists()[2]["after_seq"], ledger.lists()[2]["page_token"]), (3, "s2", 1, None))
        self.assertEqual((set(ledger.closed_sessions), ledger.open_sessions), ({"s1", "s2", "s3"}, set()))

        store_grow = RefundStore([
            RefundRequest("big", "c1", "EUR", "600", "minor", priority=10),
            RefundRequest("small", "c2", "EUR", "200", "minor", priority=0),
        ])
        ledger_grow = FakeLedger(
            session_limits=lambda n: {"max_batch_minor": {"EUR": 300 if n == 1 else 1000}},
            hook=lambda p, _b, n, _l: TransportReply(401, {"code": "session_expired"}) if p == "/refunds/batch" and n == 1 else None,
        )
        self.assertEqual(run(store_grow, ledger_grow), Summary(2, 0, 0))
        self.assertEqual(ledger_grow.batch_keys(), [["refund-small"], ["refund-big", "refund-small"]])

        store_shrink = RefundStore([RefundRequest(rid, f"c{rid}", "EUR", "100", "minor") for rid in ("a", "b", "c")])
        ledger_shrink = FakeLedger(
            session_limits=lambda n: {"max_batch_items": 5 if n == 1 else 2},
            hook=lambda p, _b, n, _l: TransportReply(401, {"code": "session_expired"}) if p == "/refunds/batch" and n == 1 else None,
        )
        self.assertEqual(run(store_shrink, ledger_shrink), Summary(3, 0, 0))
        self.assertEqual(ledger_shrink.batch_keys(), [["refund-a", "refund-b", "refund-c"], ["refund-a", "refund-b"], ["refund-c"]])

        for target_path in ("/refunds/batch", "/refunds"):
            ledger_fail = FakeLedger(
                hook=lambda p, _b, _n, _l, tp=target_path: TransportReply(401, {"code": "session_expired"}) if p == tp else None
            )
            with self.assertRaises(SessionExpiredError):
                run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_fail)
            self.assertEqual((ledger_fail.session_count, ledger_fail.open_sessions), (2, set()))

        ledger_close = FakeLedger(
            hook=lambda p, _b, _n, _l: TransportReply(403, {"code": "forbidden"})
            if p == "/refunds/batch"
            else TransportReply(500) if p == "/sessions/close" else None
        )
        with self.assertRaises(LedgerError) as ctx:
            run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_close)
        self.assertEqual((ctx.exception.code, ledger_close.open_sessions), ("forbidden", set()))

        # SessionExpiredError does not count as a PageExpiredError restart even without checkpoint progress.
        groups_sp = [
            [make_record(1, "other1", "c0", "EUR", "1.00", "booked", "lg-1")],
            [],
            [make_record(2, "refund-r1", "c1", "EUR", "1.00", "booked", "lg-2")],
        ]

        def hook_sp(path, _body, n, _ledger):
            if path == "/refunds" and n == 2:
                return TransportReply(401, {"code": "session_expired"})
            if path == "/refunds" and n == 4:
                return TransportReply(410)
            return None

        store_sp = RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")])
        ledger_sp = FakeLedger(page_groups=groups_sp, hook=hook_sp)
        self.assertEqual(run(store_sp, ledger_sp), Summary(1, 0, 0))
        self.assertEqual((ledger_sp.session_count, store_sp.get_checkpoint(), ledger_sp.batches(), ledger_sp.open_sessions), (2, 2, [], set()))

        # Re-issued list_refunds after SessionExpiredError gets a fresh 4-try retry budget.
        def hook_budget(path, _body, n, _ledger):
            if path == "/refunds":
                if n in (1, 2, 3, 5, 6, 7):
                    return TransportReply(503)
                if n == 4:
                    return TransportReply(401, {"code": "session_expired"})
            return None

        ledger_budget = FakeLedger(hook=hook_budget)
        self.assertEqual(run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_budget), Summary(1, 0, 0))
        self.assertEqual((ledger_budget.session_count, len(ledger_budget.lists()), ledger_budget.open_sessions), (2, 8, set()))
        self.assertWaits(ledger_budget.waits, [0.2, 0.4, 0.8, 0.2, 0.4, 0.8])

        # open_session retry sleep on reopen advances virtual time against an active cooldown.
        store_oc = RefundStore([
            RefundRequest("e1", "c1", "EUR", "100", "minor", priority=10),
            RefundRequest("j1", "c2", "JPY", "100", "minor", priority=0),
        ])

        def hook_oc(path, _body, n, _ledger):
            if path == "/refunds/batch" and n == 1:
                return TransportReply(429, headers={"retry-after-ms": "1000", "retry-after-scope": "currency"})
            if path == "/refunds/batch" and n == 2:
                return TransportReply(401, {"code": "session_expired"})
            if path == "/sessions/open" and n == 2:
                return TransportReply(429, headers={"retry-after-ms": "600"})
            return None

        ledger_oc = FakeLedger(hook=hook_oc)
        self.assertEqual(run(store_oc, ledger_oc), Summary(2, 0, 0))
        self.assertEqual(ledger_oc.batch_keys(), [["refund-e1"], ["refund-j1"], ["refund-j1"], ["refund-e1"]])
        self.assertWaits(ledger_oc.waits, [0.6, 0.4])
        self.assertEqual(ledger_oc.open_sessions, set())

        # session.close() error on the normal return path is propagated (and not retried).
        ledger_close_ok = FakeLedger(
            hook=lambda p, _b, _n, _l: TransportReply(500, {"code": "close_boom"}) if p == "/sessions/close" else None
        )
        with self.assertRaises(LedgerError) as ctx_ok:
            run(RefundStore([RefundRequest("r1", "c1", "EUR", "1.00", "major")]), ledger_close_ok)
        self.assertEqual((ctx_ok.exception.code, len(ledger_close_ok.closed_sessions), ledger_close_ok.waits, ledger_close_ok.open_sessions), ("close_boom", 1, [], set()))


class StressTests(Base):
    def test_invariants_hold_under_random_failures(self):
        currencies = ("EUR", "JPY", "KWD")
        for seed in range(60):
            rng = random.Random(seed)
            charges = {f"{cur}-ch-{i}": rng.randint(500, 50_000) for cur in currencies for i in range(1, 6)}
            reqs = [
                RefundRequest("done-0", "ch-done", "EUR", "1.00", "major", state=BOOKED, ledger_id="lg-pre", amount_minor=100),
                RefundRequest("rej-0", "ch-rej", "EUR", "1.00", "major", state=REJECTED, error="old"),
            ]
            initial_records = []
            seq = 1
            for i in range(18):
                rid = f"r{i}"
                cur = rng.choice(currencies)
                charge_id = f"{cur}-ch-{rng.randint(1, 5)}"
                unit = rng.choice(("major", "minor", "micros", "bps"))
                d = decimals_for(cur)
                limit = max_batch_minor(cur)
                roll = rng.random()
                if roll < 0.08:
                    amt = rng.choice(("0", "-5", "1.2345", "bad"))
                elif unit == "bps":
                    amt = str(rng.randint(1, 10_000))
                elif roll < 0.14:
                    minor = limit + rng.randint(1, 500)
                    amt = fmt_major(minor, cur) if unit == "major" else str(minor * (10 ** (6 - d)) if unit == "micros" else minor)
                else:
                    minor = rng.randint(1, limit)
                    amt = fmt_major(minor, cur) if unit == "major" else str(minor * (10 ** (6 - d)) if unit == "micros" else minor)
                preset_key = f"old-{seed}-{i}" if rng.random() < 0.2 else None
                prio = rng.choice((-1, 0, 0, 5, 10))
                reqs.append(RefundRequest(rid, charge_id, cur, amt, unit, idempotency_key=preset_key, priority=prio))
                if unit != "bps" and roll >= 0.08 and rng.random() < 0.15:
                    key = preset_key or f"refund-{rid}"
                    rec_minor = int(amt) if unit == "minor" else (int(amt) // (10 ** (6 - d)) if unit == "micros" else to_minor_units(amt, cur))
                    if rng.random() < 0.25:
                        rec_minor += 1
                    st = rng.choice(("booked", "pending", "failed"))
                    initial_records.append(
                        make_record(
                            seq, key, charge_id, cur, fmt_major(rec_minor, cur), st,
                            ledger_id=f"lg-init-{seq}" if st == "booked" else None,
                            reason="init_fail" if st == "failed" else None,
                        )
                    )
                    seq += 1

            # Add an occasional matching local duplicate and conflicting local duplicate.
            base_req = reqs[2]
            if base_req.unit != "bps" and base_req.amount not in ("0", "-5", "1.2345", "bad"):
                base_key = base_req.idempotency_key or f"refund-{base_req.id}"
                if rng.random() < 0.5:
                    reqs.append(RefundRequest("dup-ok", base_req.charge_id, base_req.currency, base_req.amount, base_req.unit, idempotency_key=base_key, priority=50))
                if rng.random() < 0.5:
                    reqs.append(RefundRequest("dup-bad", base_req.charge_id, base_req.currency, "99999", "minor", idempotency_key=base_key))

            run_limits = {}
            for cur in currencies:
                choice = rng.choice(("none", "zero", "cap"))
                if choice == "zero":
                    run_limits[cur] = 0
                elif choice == "cap":
                    run_limits[cur] = rng.randint(500, max_batch_minor(cur) * 3)

            store = RefundStore(reqs, run_limits=run_limits, charges=charges)
            initial_pending_ids = [r.id for r in reqs if r.state == PENDING]
            req_by_id = {r.id: r for r in reqs}
            owner_id_by_key: dict[str, str] = {}
            for r in reqs:
                if r.state != PENDING:
                    continue
                k = r.idempotency_key or f"refund-{r.id}"
                if k not in owner_id_by_key and r.amount not in ("0", "-5", "1.2345", "bad"):
                    owner_id_by_key[k] = r.id
            initial_keys = {r["idempotency_key"] for r in initial_records}

            state = {"read_fails": 0, "open_fails": 0, "session_ok": False, "last_410_seq": -1}
            sent_order: list[str] = []
            real_tries: dict[str, int] = {}
            run_charged: dict[str, tuple[str, int]] = {}
            item_ready_at: dict[str, int] = {}
            cur_ready_at: dict[str, int] = {}
            global_ready = [0]

            def session_limits(_n):
                out = {}
                if rng.random() < 0.4:
                    out["max_batch_items"] = rng.randint(1, 4)
                if rng.random() < 0.4:
                    out["max_batch_minor"] = {cur: rng.randint(1000, max_batch_minor(cur)) for cur in currencies}
                return out

            def hook(path, body, _n, ledger):
                if path == "/sessions/open":
                    if state["open_fails"] < 2 and rng.random() < 0.15:
                        state["open_fails"] += 1
                        return TransportReply(502)
                    state["open_fails"] = 0
                    state["session_ok"] = False
                    return None
                if path == "/refunds":
                    if state["read_fails"] < 2 and rng.random() < 0.12:
                        state["read_fails"] += 1
                        return TransportReply(429, headers={"retry-after-ms": str(rng.choice([0, 100]))})
                    if body["page_token"] is not None:
                        cur_cp = store.get_checkpoint()
                        cur_seq = -1 if cur_cp is None else cur_cp
                        if cur_seq > state["last_410_seq"] and rng.random() < 0.15:
                            state["last_410_seq"] = cur_seq
                            return TransportReply(410)
                    if state["session_ok"] and rng.random() < 0.08:
                        state["session_ok"] = False
                        return TransportReply(401, {"code": "session_expired"})
                    state["read_fails"] = 0
                    state["session_ok"] = True
                    return None
                if path == "/refunds/batch":
                    b_items = body["items"]
                    cur = b_items[0]["currency"]
                    self.assertGreaterEqual(ledger.now_ms, global_ready[0], f"seed {seed} sent before global cooldown")
                    self.assertGreaterEqual(ledger.now_ms, cur_ready_at.get(cur, 0), f"seed {seed} sent before {cur} cooldown")
                    for it in b_items:
                        self.assertGreaterEqual(ledger.now_ms, item_ready_at.get(it["idempotency_key"], 0), f"seed {seed} sent {it['idempotency_key']} early")
                    if state["session_ok"] and rng.random() < 0.08:
                        state["session_ok"] = False
                        return TransportReply(401, {"code": "session_expired"})
                    total = sum(it["amount_minor"] for it in b_items)
                    if (len(b_items) > 1 or total > 500) and rng.random() < 0.10:
                        if len(b_items) > 1 and rng.random() < 0.5:
                            return TransportReply(409, {"code": "batch_limit_changed", "max_batch_items": len(b_items) - 1})
                        if total > 500:
                            return TransportReply(409, {"code": "batch_limit_changed", "max_batch_minor": {cur: total - 1}})
                    r = rng.random()
                    if r < 0.10:
                        retrying = False
                        for it in b_items:
                            k = it["idempotency_key"]
                            real_tries[k] = real_tries.get(k, 0) + 1
                            if real_tries[k] < 4:
                                retrying = True
                            sent_order.append(owner_id_by_key[k])
                        delay = rng.choice([0, 200])
                        scope = rng.choice(["global", "currency"])
                        if retrying:
                            if scope == "currency":
                                cur_ready_at[cur] = max(cur_ready_at.get(cur, 0), ledger.now_ms + delay)
                            else:
                                global_ready[0] = max(global_ready[0], ledger.now_ms + delay)
                        return TransportReply(429, headers={"retry-after-ms": str(delay), "retry-after-scope": scope})
                    if r < 0.26:
                        for it in b_items:
                            k = it["idempotency_key"]
                            real_tries[k] = real_tries.get(k, 0) + 1
                            sent_order.append(owner_id_by_key[k])
                            roll_u = rng.random()
                            if roll_u < 0.4:
                                ledger.append_record(k, it["charge_id"], it["currency"], it["amount_minor"], status="booked")
                                if k not in initial_keys:
                                    run_charged[k] = (it["currency"], it["amount_minor"])
                            elif roll_u < 0.6:
                                ledger.append_record(k, it["charge_id"], it["currency"], it["amount_minor"], status="pending")
                                if k not in initial_keys:
                                    run_charged[k] = (it["currency"], it["amount_minor"])
                        for pk, rec in list(ledger.latest_by_key.items()):
                            if rec["status"] == "pending" and rng.random() < 0.4:
                                p_minor = to_minor_units(rec["amount"], rec["currency"])
                                if rng.random() < 0.5:
                                    ledger.append_record(pk, rec["charge_id"], rec["currency"], p_minor, status="booked")
                                else:
                                    ledger.append_record(pk, rec["charge_id"], rec["currency"], p_minor, status="failed", reason="late_fail")
                                    run_charged.pop(pk, None)
                        return TransportReply(504)
                    state["session_ok"] = True
                    for it in b_items:
                        k = it["idempotency_key"]
                        real_tries[k] = real_tries.get(k, 0) + 1
                        sent_order.append(owner_id_by_key[k])
                return None

            def item_handler(item, n, ledger):
                k = item["idempotency_key"]
                if k in ledger.latest_by_key:
                    return None
                r = rng.random()
                if r < 0.25:
                    delay = rng.choice([0, 100, 250, None])
                    if real_tries.get(k, 0) < 4:
                        eff = 200 if delay is None else delay
                        item_ready_at[k] = max(item_ready_at.get(k, 0), ledger.now_ms + eff)
                    return {"status": "throttled", "retry_after_ms": delay}
                if r < 0.35:
                    ledger.append_record(k, item["charge_id"], item["currency"], item["amount_minor"], status="pending")
                    run_charged[k] = (item["currency"], item["amount_minor"])
                    return {"status": "pending"}
                if r < 0.43:
                    return {"status": "rejected", "reason": "declined"}
                if r < 0.47 and n == 1:
                    return {"status": "key_conflict"}
                rec = ledger.append_record(k, item["charge_id"], item["currency"], item["amount_minor"], status="booked")
                run_charged[k] = (item["currency"], item["amount_minor"])
                return {"status": "booked", "ledger_id": rec["ledger_id"]}

            ledger = FakeLedger(records=initial_records, server_page_size=2, session_limits=session_limits, hook=hook, item_handler=item_handler)
            summary = run(store, ledger)
            self.assertEqual(ledger.open_sessions, set(), f"seed {seed}")

            final_states = {rid: store.get(rid) for rid in initial_pending_ids}
            self.assertEqual(summary.booked, sum(1 for r in final_states.values() if r.state == BOOKED), f"seed {seed}")
            self.assertEqual(summary.rejected, sum(1 for r in final_states.values() if r.state == REJECTED), f"seed {seed}")
            self.assertEqual(summary.pending, sum(1 for r in final_states.values() if r.state == PENDING), f"seed {seed}")
            for k, count in real_tries.items():
                self.assertLessEqual(count, 4, f"seed {seed} key {k} tries {count}")
            for cur, cap in run_limits.items():
                spent = sum(amt for c, amt in run_charged.values() if c == cur)
                self.assertLessEqual(spent, cap, f"seed {seed} {cur} spent {spent} > {cap}")
