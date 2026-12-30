"""Release 5 Gateway operations tests (Items #82, #83, #84, #86, #91).

Covers:
  - #82/#86: LiteLLM 7-day spend-log retention, >900k/day cleanup ceiling, and DB pool limit.
  - #83: Process-shared bounded BigQuery write pool, 10s timeout, default-executor isolation,
    bounded insert_rows_json kwargs, and early background Model Armor OAuth token renewal.
  - #84: Structured `bq_usage_row_dropped` ERROR logs, Redis daily drop counter (30d TTL),
    single-record semantics on timeout, and `infra/scripts/backfill_usage_from_logs.py`.
  - #91: Single retry with 0.2s backoff on safe relay 5xx / transient transport errors,
    no retry on non-idempotent POST routes, no double-retry with IAM auth refresh, and
    structured `relay_upstream_failed` logging with truncated reason.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import gc
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import weakref
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

import yaml

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
REPO_DIR = GATEWAY_DIR.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402
import otel_ingest  # noqa: E402

USAGE_TABLE = "demo-proj.ag_finops.inference_usage_events"
BACKFILL_SCRIPT = REPO_DIR / "infra" / "scripts" / "backfill_usage_from_logs.py"

HIERARCHY = {
    "org_id": "org-acme",
    "bu_id": "bu-eng",
    "team_id": "team-platform",
    "user_id": "u-alice",
    "user_email": "alice@corp.example",
}


def _load_backfill_module() -> Any:
    spec = importlib.util.spec_from_file_location("backfill_usage_from_logs", str(BACKFILL_SCRIPT))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _response_bytes(resp: Any) -> bytes:
    body = getattr(resp, "body", None)
    if body is not None:
        return bytes(body)
    return bytes(getattr(resp, "content", b"") or b"")


def _parse_structured_lines(lines: List[str]) -> List[Dict[str, Any]]:
    parsed: List[Dict[str, Any]] = []
    for line in lines:
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if isinstance(obj, dict):
            parsed.append(obj)
    return parsed


class _CounterPipeline:
    def __init__(self, redis_ref: "_CounterRedis") -> None:
        self._redis = redis_ref
        self._ops: List[Tuple[str, Tuple[Any, ...]]] = []

    def incr(self, key: str) -> "_CounterPipeline":
        self._ops.append(("incr", (key,)))
        return self

    def expire(self, key: str, ttl: int) -> "_CounterPipeline":
        self._ops.append(("expire", (key, ttl)))
        return self

    async def execute(self) -> List[Any]:
        results: List[Any] = []
        for op, args in self._ops:
            if op == "incr":
                key = args[0]
                self._redis.counts[key] = self._redis.counts.get(key, 0) + 1
                results.append(self._redis.counts[key])
            elif op == "expire":
                key, ttl = args
                self._redis.ttls[key] = int(ttl)
                results.append(1)
        return results


class _CounterRedis(_cb_tests.FakeAsyncRedis):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.counts: Dict[str, int] = {}
        self.ttls: Dict[str, int] = {}

    def pipeline(self, transaction: bool = True) -> _CounterPipeline:
        return _CounterPipeline(self)


def _make_budget_cb(
    *,
    bq_client: Any,
    redis_client: Optional[_CounterRedis] = None,
    timeout_sec: float = 10.0,
) -> Tuple[callbacks.HierarchicalBudgetCallback, _CounterRedis]:
    redis = redis_client or _CounterRedis()
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = redis
    cb._lua_sha = "sha-r5"
    cb._bq_client = bq_client
    cb._bq_finops_table = USAGE_TABLE
    cb._bq_write_timeout_sec = timeout_sec
    return cb, redis


def _make_request(
    method: str = "GET",
    *,
    headers: Optional[Dict[str, str]] = None,
    body: bytes = b"",
    query: str = "",
) -> Any:
    async def _body() -> bytes:
        return body

    return SimpleNamespace(
        method=method,
        headers=dict(headers or {}),
        body=_body,
        query_params=query,
    )


def _make_finops_kwargs(request_id: str = "req-r5-1", cost_usd: float = 0.48) -> Dict[str, Any]:
    return {
        "request_id": request_id,
        "trace_id": "a" * 32,
        "hierarchy": dict(HIERARCHY),
        "requested_model": "gemini-4-neon",
        "served_model": "gemini-4-neon",
        "budget_action": "ALLOW",
        "triggered_scope": "",
        "tokens": (1000, 200, 500, 100),
        "cost_usd": cost_usd,
        "latency_ms": 420,
        "http_status": 200,
        "client_surface": "vscode",
        "auth_method": "citizen_dpop",
        "effort": "medium",
    }


class TestGatewayConfigRetentionAndPool(unittest.TestCase):
    """Items #82 & #86: LiteLLM spend-log 7d retention and DB connection pool limit."""

    def test_spend_log_retention_and_pool_limit(self) -> None:
        cfg_text = (GATEWAY_DIR / "config.yaml").read_text(encoding="utf-8")
        cfg = yaml.safe_load(cfg_text)
        general = cfg["general_settings"]

        self.assertEqual(general.get("database_connection_pool_limit"), 5)
        self.assertEqual(general.get("maximum_spend_logs_retention_period"), "7d")
        self.assertEqual(general.get("maximum_spend_logs_retention_interval"), "4h")

        batch_size = int(general["maximum_spend_logs_cleanup_batch_size"])
        max_batches = int(general["maximum_spend_logs_cleanup_max_batches"])
        self.assertGreater(batch_size, 0)
        self.assertLessEqual(batch_size, 10_000)
        self.assertGreater(max_batches, 500)
        self.assertGreater(batch_size * max_batches, 900_000)

        self.assertIn("LiteLLM_SpendLogs", cfg_text)
        self.assertIn("TRUNCATE", cfg_text)
        self.assertIn("daily", cfg_text.lower())


class TestBigQueryPoolIsolationAndModelArmorAuth(unittest.IsolatedAsyncioTestCase):
    """Item #83: Separate BigQuery write pool, 10s timeout, and early token renewal."""

    def test_defaults_and_multi_exec_module_shared_executors(self) -> None:
        self.assertEqual(callbacks.BQ_WRITE_EXECUTOR_MAX_WORKERS, 4)
        self.assertEqual(callbacks.BQ_WRITE_TIMEOUT_SEC, 10.0)
        self.assertEqual(callbacks.MODEL_ARMOR_TOKEN_REFRESH_LEAD_SEC, 300.0)

        cb_path = GATEWAY_DIR / "callbacks.py"
        loaded = []
        for idx in range(3):
            spec = importlib.util.spec_from_file_location(f"litellm_r5_copy_{idx}", str(cb_path))
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            loaded.append(mod)

        bq_exec = callbacks._get_bq_write_executor()
        bq_sem = callbacks._get_bq_write_semaphore()
        auth_exec = callbacks._get_auth_refresh_executor()
        self.assertIsNot(bq_exec, auth_exec)
        self.assertIs(otel_ingest._get_bq_write_executor(), bq_exec)
        self.assertIs(otel_ingest._get_bq_write_semaphore(), bq_sem)
        for mod in loaded:
            self.assertIs(mod._get_bq_write_executor(), bq_exec)
            self.assertIs(mod._get_bq_write_semaphore(), bq_sem)
            self.assertIs(mod._get_auth_refresh_executor(), auth_exec)

    def test_bq_insert_helper_passes_bounded_timeout_and_retry_when_supported(self) -> None:
        recorded: List[Dict[str, Any]] = []

        class _FakeRetry:
            def __init__(self, deadline: float = 600.0) -> None:
                self.deadline = deadline

            def with_deadline(self, deadline: float) -> "_FakeRetry":
                return _FakeRetry(deadline=deadline)

        class _RealLikeBQ:
            def insert_rows_json(
                self,
                table: str,
                rows: List[Dict[str, Any]],
                *,
                retry: Any = _FakeRetry(600.0),
                timeout: Any = None,
            ) -> List[Any]:
                recorded.append({"table": table, "rows": rows, "retry": retry, "timeout": timeout})
                return []

        callbacks._bq_insert_rows_json(_RealLikeBQ(), USAGE_TABLE, [{"request_id": "r1"}], timeout_sec=10.0)
        otel_ingest._bq_insert_rows_json(_RealLikeBQ(), USAGE_TABLE, [{"request_id": "r2"}], timeout_sec=7.5)
        self.assertEqual(recorded[0]["timeout"], 10.0)
        self.assertEqual(recorded[0]["retry"].deadline, 10.0)
        self.assertEqual(recorded[1]["timeout"], 7.5)
        self.assertEqual(recorded[1]["retry"].deadline, 7.5)

    async def test_hung_bigquery_does_not_starve_default_executor_or_model_armor(self) -> None:
        release = threading.Event()
        all_started = threading.Event()
        started_threads: List[str] = []
        lock = threading.Lock()

        class _HangingBQ:
            def insert_rows_json(self, _table: str, _rows: List[Dict[str, Any]]) -> List[Any]:
                with lock:
                    started_threads.append(threading.current_thread().name)
                    if len(started_threads) >= callbacks.BQ_WRITE_EXECUTOR_MAX_WORKERS:
                        all_started.set()
                release.wait(timeout=5.0)
                return []

        cb, redis = _make_budget_cb(bq_client=_HangingBQ(), timeout_sec=0.15)
        ma = callbacks.NativeGenAIModelArmorCallback()
        refresh_threads: List[str] = []

        class _ExpiredCreds:
            token = "old-token"
            valid = False
            expired = True
            expiry = dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=5)

            def refresh(self, _req: Any) -> None:
                refresh_threads.append(threading.current_thread().name)
                self.token = "fresh-token"
                self.valid = True
                self.expired = False
                self.expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1)

        ma._creds = _ExpiredCreds()
        emitted: List[str] = []
        try:
            with (
                mock.patch.object(callbacks, "GoogleAuthRequest", object),
                mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted.append),
            ):
                # Fill all 4 `agy-bq` worker threads.
                stuck_tasks = [
                    asyncio.create_task(
                        cb._write_finops_row_async(
                            label="BQ test",
                            **_make_finops_kwargs(request_id=f"req-stuck-{i}"),
                        )
                    )
                    for i in range(callbacks.BQ_WRITE_EXECUTOR_MAX_WORKERS)
                ]
                await asyncio.to_thread(all_started.wait, 2.0)
                self.assertEqual(len(started_threads), callbacks.BQ_WRITE_EXECUTOR_MAX_WORKERS)
                self.assertTrue(all(name.startswith("agy-bq") for name in started_threads))

                # Default executor and Model Armor auth refresh MUST still return right away.
                loop = asyncio.get_running_loop()
                t0 = time.monotonic()
                default_ok, fresh_tok = await asyncio.gather(
                    loop.run_in_executor(None, lambda: "default-ok"),
                    ma._get_access_token(),
                )
                elapsed = time.monotonic() - t0
                self.assertEqual(default_ok, "default-ok")
                self.assertEqual(fresh_tok, "fresh-token")
                self.assertLess(elapsed, 0.5)
                self.assertTrue(refresh_threads and refresh_threads[0].startswith("agy-ma-auth"))

                # A 5th queued BQ write times out promptly and does not block.
                t_bq = time.monotonic()
                await cb._write_finops_row_async(
                    label="BQ test 5th",
                    **_make_finops_kwargs(request_id="req-stuck-5"),
                )
                self.assertLess(time.monotonic() - t_bq, 1.0)
                await asyncio.gather(*stuck_tasks)
        finally:
            release.set()
            await asyncio.sleep(0.05)

        dropped = [e for e in _parse_structured_lines(emitted) if e.get("event") == "bq_usage_row_dropped"]
        self.assertEqual(len(dropped), 5)
        self.assertEqual(sum(redis.counts.values()), 5)

    async def test_otel_logs_insert_uses_bq_pool_and_returns_503_on_timeout(self) -> None:
        release = threading.Event()
        seen_threads: List[str] = []

        class _SlowOtelBQ:
            def insert_rows_json(self, _table: str, _rows: List[Dict[str, Any]]) -> List[Any]:
                seen_threads.append(threading.current_thread().name)
                release.wait(timeout=5.0)
                return []

        async def _ok_auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return dict(HIERARCHY), "citizen_dpop"

        sink = otel_ingest.OtlpToolIngestSink(
            bq_client=_SlowOtelBQ(),
            table_fqn="demo-proj.ag_finops.tool_usage_events",
        )
        router = otel_ingest.build_otel_router(auth_fn=_ok_auth, sink=sink)
        logs_ep = next(r.endpoint for r in router.routes if r.path == "/agy-otel/v1/logs")
        payload = json.dumps({
            "resourceLogs": [{
                "resource": {"attributes": []},
                "scopeLogs": [{
                    "logRecords": [{
                        "body": {"stringValue": "antigravity.tool.execution"},
                        "attributes": [],
                    }]
                }],
            }]
        }).encode("utf-8")

        try:
            with (
                mock.patch.object(otel_ingest, "BQ_WRITE_TIMEOUT_SEC", 0.1),
                mock.patch.object(otel_ingest, "_otel_rate_counter", otel_ingest.RelayRateCounter()),
            ):
                with self.assertRaises(HTTPException) as cm:
                    await logs_ep(
                        _make_request(
                            "POST",
                            headers={"content-type": "application/json"},
                            body=payload,
                        )
                    )
                self.assertEqual(cm.exception.status_code, 503)
        finally:
            release.set()
            await asyncio.sleep(0.05)

        self.assertTrue(seen_threads and seen_threads[0].startswith("agy-bq"))

    async def test_model_armor_early_background_token_renewal(self) -> None:
        for naive in (True, False):
            with self.subTest(naive_utc_expiry=naive):
                refresh_started = threading.Event()
                allow_finish = threading.Event()

                def _utc_offset(seconds: int) -> dt.datetime:
                    base = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=seconds)
                    return base.replace(tzinfo=None) if naive else base

                class _NearExpiryCreds:
                    def __init__(self) -> None:
                        self.token = "tok-initial"
                        self.valid = True
                        self.expired = False
                        self.expiry = _utc_offset(120)
                        self.refresh_calls = 0

                    def refresh(self, _req: Any) -> None:
                        self.refresh_calls += 1
                        refresh_started.set()
                        allow_finish.wait(timeout=5.0)
                        self.token = "tok-renewed"
                        self.expiry = _utc_offset(3600)

                ma = callbacks.NativeGenAIModelArmorCallback()
                creds = _NearExpiryCreds()
                ma._creds = creds

                try:
                    with mock.patch.object(callbacks, "GoogleAuthRequest", object):
                        t0 = time.monotonic()
                        tok1, tok2 = await asyncio.gather(
                            ma._get_access_token(),
                            ma._get_access_token(),
                        )
                        self.assertEqual(tok1, "tok-initial")
                        self.assertEqual(tok2, "tok-initial")
                        self.assertLess(time.monotonic() - t0, 0.3)

                        self.assertTrue(await asyncio.to_thread(refresh_started.wait, 2.0))
                        # A third call while refresh is in flight also does not block.
                        t1 = time.monotonic()
                        tok3 = await ma._get_access_token()
                        self.assertEqual(tok3, "tok-initial")
                        self.assertLess(time.monotonic() - t1, 0.3)
                        self.assertEqual(creds.refresh_calls, 1)

                        allow_finish.set()
                        if ma._token_refresh_task is not None:
                            await ma._token_refresh_task
                        self.assertEqual(await ma._get_access_token(), "tok-renewed")
                        self.assertEqual(creds.refresh_calls, 1)
                finally:
                    allow_finish.set()
                    await ma.shutdown()

    async def test_model_armor_token_far_from_expiry_skips_refresh_and_error_is_safe(self) -> None:
        class _FreshCreds:
            token = "tok-fresh"
            valid = True
            expired = False
            expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=1800)
            calls = 0

            def refresh(self, _req: Any) -> None:
                self.calls += 1

        ma = callbacks.NativeGenAIModelArmorCallback()
        fresh = _FreshCreds()
        ma._creds = fresh
        with mock.patch.object(callbacks, "GoogleAuthRequest", object):
            self.assertEqual(await ma._get_access_token(), "tok-fresh")
        self.assertIsNone(ma._token_refresh_task)
        self.assertEqual(fresh.calls, 0)

        class _FailingNearExpiryCreds:
            token = "tok-still-valid"
            valid = True
            expired = False
            expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=60)

            def refresh(self, _req: Any) -> None:
                raise RuntimeError("metadata server blip")

        ma._creds = _FailingNearExpiryCreds()
        with (
            mock.patch.object(callbacks, "GoogleAuthRequest", object),
            self.assertLogs(callbacks.logger, level="WARNING"),
        ):
            self.assertEqual(await ma._get_access_token(), "tok-still-valid")
            if ma._token_refresh_task is not None:
                await ma._token_refresh_task
        await ma.shutdown()

    async def test_bq_executor_timeout_keeps_permits_until_drained_and_frees_payloads(self) -> None:
        class _BigPayload:
            def __init__(self, idx: int) -> None:
                self.idx = idx
                self.blob = "x" * 1024

        cb, _ = _make_budget_cb(bq_client=object(), timeout_sec=0.02)
        sem = callbacks._get_bq_write_semaphore()
        executor = callbacks._get_bq_write_executor()
        max_in_flight = callbacks.BQ_WRITE_MAX_IN_FLIGHT
        workers = callbacks.BQ_WRITE_EXECUTOR_MAX_WORKERS
        queued_count = max_in_flight - workers

        for mode in ("callbacks", "otel_ingest"):
            with self.subTest(mode=mode):
                # Ensure pool is idle before saturating.
                deadline = time.monotonic() + 3.0
                while sem._value != max_in_flight and time.monotonic() < deadline:
                    await asyncio.sleep(0.01)
                self.assertEqual(sem._value, max_in_flight)

                release = threading.Event()
                all_started = threading.Event()
                started_count = 0
                executed_queued = 0
                lock = threading.Lock()

                def _blocker() -> str:
                    nonlocal started_count
                    with lock:
                        started_count += 1
                        if started_count >= workers:
                            all_started.set()
                    release.wait(timeout=5.0)
                    return "done"

                async def _invoke(fn: Any, timeout_sec: float) -> Any:
                    if mode == "callbacks":
                        return await cb._run_in_bq_executor(fn, timeout_sec=timeout_sec)
                    return await otel_ingest._run_in_bq_executor(fn, timeout_sec=timeout_sec)

                async def _run_queued(idx: int) -> Tuple[bool, weakref.ref[Any]]:
                    payload = _BigPayload(idx)
                    ref = weakref.ref(payload)

                    def _work() -> int:
                        nonlocal executed_queued
                        with lock:
                            executed_queued += 1
                        return payload.idx

                    try:
                        await _invoke(_work, 0.02)
                        return False, ref
                    except asyncio.TimeoutError:
                        return True, ref

                blocker_tasks = [asyncio.create_task(_invoke(_blocker, 5.0)) for _ in range(workers)]
                try:
                    self.assertTrue(await asyncio.to_thread(all_started.wait, 2.0))
                    results = await asyncio.gather(*(_run_queued(i) for i in range(queued_count)))
                    self.assertTrue(all(timed_out for timed_out, _ in results))

                    # Permits MUST remain held until workers pop and discard the queued items.
                    self.assertEqual(sem._value, 0)
                    self.assertFalse(sem.acquire(blocking=False))
                    self.assertEqual(executor._work_queue.qsize(), queued_count)

                    # 129th caller fails fast without waiting for timeout_sec=10.0.
                    t0 = time.monotonic()
                    with self.assertRaises(asyncio.TimeoutError) as cm:
                        await _invoke(lambda: "overflow", 10.0)
                    self.assertLess(time.monotonic() - t0, 0.25)
                    self.assertIn("queue full", str(cm.exception).lower())

                    # Queued payload references MUST be released for GC immediately on timeout.
                    refs = [ref for _, ref in results]
                    del results
                    gc.collect()
                    self.assertTrue(all(ref() is None for ref in refs))
                    self.assertEqual(executed_queued, 0)
                finally:
                    release.set()
                    await asyncio.gather(*blocker_tasks, return_exceptions=True)
                    drain_deadline = time.monotonic() + 3.0
                    while sem._value != max_in_flight and time.monotonic() < drain_deadline:
                        await asyncio.sleep(0.01)

                self.assertEqual(sem._value, max_in_flight)
                self.assertEqual(executed_queued, 0)

    async def test_model_armor_token_refresh_exponential_backoff_and_reset(self) -> None:
        now = [1000.0]

        class _FlakyCreds:
            def __init__(self) -> None:
                self.token = "tok-initial"
                self.valid = True
                self.expired = False
                self.expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=60)
                self.calls = 0
                self.should_fail = True

            def refresh(self, _req: Any) -> None:
                self.calls += 1
                if self.should_fail:
                    raise RuntimeError(f"metadata error {self.calls}")
                self.token = "tok-recovered"
                self.expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=3600)

        ma = callbacks.NativeGenAIModelArmorCallback()
        creds = _FlakyCreds()
        ma._creds = creds

        expected_delays = [5.0, 10.0, 20.0, 40.0, 60.0, 60.0]
        try:
            with (
                mock.patch.object(callbacks, "GoogleAuthRequest", object),
                mock.patch.object(callbacks.time, "monotonic", side_effect=lambda: now[0]),
                self.assertLogs(callbacks.logger, level="WARNING"),
            ):
                for attempt, delay in enumerate(expected_delays, start=1):
                    self.assertEqual(await ma._get_access_token(), "tok-initial")
                    self.assertIsNotNone(ma._token_refresh_task)
                    await ma._token_refresh_task
                    self.assertEqual(creds.calls, attempt)
                    self.assertEqual(ma._token_refresh_failures, attempt)
                    self.assertEqual(ma._token_refresh_next_retry_monotonic, now[0] + delay)

                    # Immediate call before backoff expires must NOT spawn another refresh.
                    now[0] += delay - 0.5
                    self.assertEqual(await ma._get_access_token(), "tok-initial")
                    self.assertIsNone(ma._token_refresh_task)
                    self.assertEqual(creds.calls, attempt)

                    # Advance past backoff deadline for the next attempt.
                    now[0] += 0.5

                # Next refresh succeeds and resets backoff state.
                creds.should_fail = False
                self.assertEqual(await ma._get_access_token(), "tok-initial")
                self.assertIsNotNone(ma._token_refresh_task)
                await ma._token_refresh_task
                self.assertEqual(ma._token_refresh_failures, 0)
                self.assertEqual(ma._token_refresh_next_retry_monotonic, 0.0)
                self.assertEqual(await ma._get_access_token(), "tok-recovered")
        finally:
            await ma.shutdown()


class TestDroppedUsageRowTracking(unittest.IsolatedAsyncioTestCase):
    """Item #84 (gateway): Structured drop logging + Redis daily counter with 30d TTL."""

    async def test_refused_row_logs_structured_error_and_increments_redis_counter(self) -> None:
        class _RefusingBQ:
            def insert_rows_json(self, _table: str, _rows: List[Dict[str, Any]]) -> List[Any]:
                return [{"index": 0, "errors": [{"reason": "invalid", "message": "bad field"}]}]

        cb, redis = _make_budget_cb(bq_client=_RefusingBQ())
        emitted: List[str] = []
        with mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted.append):
            await cb._write_finops_row_async(
                label="BigQuery FinOps audit insert failed",
                log_exception=True,
                **_make_finops_kwargs(request_id="req-refused-1", cost_usd=0.48),
            )

        events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "bq_usage_row_dropped"]
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertEqual(ev["severity"], "ERROR")
        self.assertEqual(ev["table"], "inference_usage_events")
        self.assertEqual(ev["event_id"], "req-refused-1")
        self.assertIn("bad field", ev["error"])
        row = ev["row"]
        self.assertEqual(row["request_id"], "req-refused-1")
        self.assertEqual(row["estimated_usd"], 0.48)
        for forbidden in ("messages", "contents", "prompt", "response", "redacted_prompt_json"):
            self.assertNotIn(forbidden, row)

        day_key = f"agy:metrics:bq_dropped_rows:{row['event_ts'][:10]}"
        self.assertEqual(redis.counts.get(day_key), 1)
        self.assertEqual(redis.ttls.get(day_key), 30 * 86400)

    async def test_timeout_followed_by_late_exception_records_drop_only_once(self) -> None:
        release = threading.Event()
        entered = threading.Event()

        class _LateFailBQ:
            def insert_rows_json(self, _table: str, _rows: List[Dict[str, Any]]) -> List[Any]:
                entered.set()
                release.wait(timeout=5.0)
                raise RuntimeError("late deadline exceeded")

        cb, redis = _make_budget_cb(bq_client=_LateFailBQ(), timeout_sec=0.1)
        emitted: List[str] = []
        try:
            with mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted.append):
                await cb._write_finops_row_async(
                    label="BigQuery FinOps audit insert failed",
                    **_make_finops_kwargs(request_id="req-late-1"),
                )
            self.assertTrue(entered.is_set())
        finally:
            release.set()
            await asyncio.sleep(0.1)

        events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "bq_usage_row_dropped"]
        self.assertEqual(len(events), 1)
        self.assertEqual(sum(redis.counts.values()), 1)

    async def test_effort_column_fallback_success_does_not_record_drop(self) -> None:
        class _NoEffortOnceBQ:
            def __init__(self) -> None:
                self.calls = 0

            def insert_rows_json(self, _table: str, rows: List[Dict[str, Any]]) -> List[Any]:
                self.calls += 1
                if "effort" in rows[0]:
                    return [{"index": 0, "errors": [{"reason": "invalid", "message": "no such field: effort."}]}]
                return []

        bq = _NoEffortOnceBQ()
        cb, redis = _make_budget_cb(bq_client=bq)
        emitted: List[str] = []
        with mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted.append):
            await cb._write_finops_row_async(
                label="BigQuery FinOps audit insert failed",
                **_make_finops_kwargs(request_id="req-effort-ok"),
            )
        self.assertEqual(bq.calls, 2)
        self.assertEqual(
            [e for e in _parse_structured_lines(emitted) if e.get("event") == "bq_usage_row_dropped"],
            [],
        )
        self.assertEqual(redis.counts, {})

    async def test_enqueued_finops_row_timeout_and_exception_recorded(self) -> None:
        class _RaisingBQ:
            def insert_rows_json(self, _table: str, _rows: List[Dict[str, Any]]) -> List[Any]:
                raise RuntimeError("permission denied")

        cb, redis = _make_budget_cb(bq_client=_RaisingBQ())
        cb._force_async_telemetry = True
        emitted: List[str] = []
        try:
            with mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted.append):
                cb._enqueue_finops_row(
                    label="BigQuery FinOps insert on BLOCK path",
                    has_cost=True,
                    **_make_finops_kwargs(request_id="req-q-1"),
                )
                await cb.flush_telemetry(timeout=2.0)
        finally:
            await cb.shutdown(timeout=1.0)

        events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "bq_usage_row_dropped"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["request_id"], "req-q-1")
        self.assertEqual(sum(redis.counts.values()), 1)

    async def test_drop_counter_skips_redis_when_circuit_open_and_dedups_pending_task(self) -> None:
        pipe_exec_calls = 0

        class _SpyPipeline(_CounterPipeline):
            async def execute(self) -> List[Any]:
                nonlocal pipe_exec_calls
                pipe_exec_calls += 1
                return await super().execute()

        class _SpyRedis(_CounterRedis):
            def pipeline(self, transaction: bool = True) -> _SpyPipeline:
                return _SpyPipeline(self)

        cb, redis = _make_budget_cb(bq_client=object(), redis_client=_SpyRedis())
        cb._redis_circuit_open_until = time.monotonic() + 60.0
        self.assertIsNotNone(cb._redis)

        # Direct counter call must skip pipe.execute() when circuit is open even with self._redis set.
        await cb._increment_bq_dropped_rows_counter("2026-12-30T10:00:00+00:00")
        self.assertEqual(pipe_exec_calls, 0)

        # Recording a drop with schedule_redis=True must not spawn a background task while open.
        emitted: List[str] = []
        with mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted.append):
            cb._record_bq_usage_row_dropped(
                {"request_id": "req-cb-open", "event_ts": "2026-12-30T10:00:00+00:00"},
                "queue full",
                schedule_redis=True,
            )
        self.assertEqual(len(cb._bg_tasks), 0)
        self.assertEqual(pipe_exec_calls, 0)
        self.assertEqual(redis.counts, {})

        # When circuit closes, at most one drop-counter task is spawned while one is already pending.
        cb._redis_circuit_open_until = 0.0
        gate = asyncio.Event()

        class _BlockingPipeline(_SpyPipeline):
            async def execute(self) -> List[Any]:
                await gate.wait()
                return await super().execute()

        class _BlockingRedis(_SpyRedis):
            def pipeline(self, transaction: bool = True) -> _BlockingPipeline:
                return _BlockingPipeline(self)

        cb._redis = _BlockingRedis()
        try:
            with mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted.append):
                for i in range(5):
                    cb._record_bq_usage_row_dropped(
                        {"request_id": f"req-burst-{i}", "event_ts": "2026-12-30T10:00:00+00:00"},
                        "queue full",
                        schedule_redis=True,
                    )
            self.assertEqual(len(cb._bg_tasks), 1)
            gate.set()
            await asyncio.gather(*list(cb._bg_tasks))
            self.assertEqual(pipe_exec_calls, 1)
        finally:
            gate.set()
            await cb.shutdown(timeout=1.0)


class TestBackfillUsageFromLogsScript(unittest.TestCase):
    """Item #84 (script): `infra/scripts/backfill_usage_from_logs.py`."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.mod = _load_backfill_module()

    def _sample_row(self, req_id: str, ts: str = "2026-12-30T10:00:00+00:00") -> Dict[str, Any]:
        return {
            "event_ts": ts,
            "request_id": req_id,
            "trace_id": "b" * 32,
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-platform",
            "user_id": "u-alice",
            "user_email": "alice@corp.example",
            "requested_model": "gemini-4-neon",
            "served_model": "gemini-4-neon",
            "budget_action": "ALLOW",
            "estimated_usd": 0.48,
        }

    def test_extracts_envelopes_deduplicates_and_strips_forbidden_keys(self) -> None:
        r1 = self._sample_row("req-1")
        r1["prompt"] = "should-never-be-kept"
        r2 = self._sample_row("req-2")
        r3 = self._sample_row("req-3")
        lines = [
            json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "event_id": "ev-1", "row": r1}),
            json.dumps({"jsonPayload": {"event": "bq_usage_row_dropped", "table": "inference_usage_events", "event_id": "ev-1", "row": r1}}),
            json.dumps({"jsonPayload": {"event": "bq_usage_row_dropped", "table": "inference_usage_events", "row": r2}}),
            json.dumps({"textPayload": json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "row": r3})}),
            json.dumps({"event": "bq_usage_row_dropped", "table": "other_table", "row": self._sample_row("req-other")}),
            json.dumps({"event": "other_event", "row": self._sample_row("req-ignored")}),
            "{not valid json",
        ]
        entries, stats = self.mod.extract_deduped_rows([lines])
        self.assertEqual([eid for eid, _ in entries], ["ev-1", "req-2", "req-3"])
        self.assertNotIn("prompt", entries[0][1])
        self.assertEqual(stats["duplicates_skipped"], 1)
        self.assertEqual(stats["invalid_json"], 1)
        self.assertEqual(stats["unique_rows"], 3)

        # Also accepts a top-level JSON array (e.g. `gcloud logging read --format=json`).
        arr_text = json.dumps([
            {"jsonPayload": {"event": "bq_usage_row_dropped", "table": "inference_usage_events", "row": r2}},
            {"jsonPayload": {"event": "bq_usage_row_dropped", "table": "inference_usage_events", "row": r2}},
        ])
        arr_entries, arr_stats = self.mod.extract_deduped_rows([arr_text.splitlines(keepends=True)])
        self.assertEqual([eid for eid, _ in arr_entries], ["req-2"])
        self.assertEqual(arr_stats["duplicates_skipped"], 1)

    def test_dry_run_out_jsonl_and_table_idempotent_insert(self) -> None:
        r1 = self._sample_row("req-1", "2026-12-30T08:00:00+00:00")
        r2 = self._sample_row("req-2", "2026-12-30T09:00:00+00:00")
        r3 = self._sample_row("req-3", "2026-12-30T10:00:00+00:00")
        raw_lines = [
            json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "row": r}) + "\n"
            for r in (r1, r2, r2, r3)
        ]

        with tempfile.TemporaryDirectory() as tmpdir:
            in_path = pathlib.Path(tmpdir) / "dropped.jsonl"
            out_path = pathlib.Path(tmpdir) / "out.ndjson"
            in_path.write_text("".join(raw_lines), encoding="utf-8")

            # 1. --dry-run does not touch out_path.
            stdout = io.StringIO()
            rc = self.mod.main([str(in_path), "--dry-run", "--out-jsonl", str(out_path)], stdout=stdout)
            self.assertEqual(rc, 0)
            summary = json.loads(stdout.getvalue())
            self.assertTrue(summary["dry_run"])
            self.assertEqual(summary["unique_rows"], 3)
            self.assertEqual(summary["duplicates_skipped"], 1)
            self.assertFalse(out_path.exists())

            # 2. --out-jsonl writes exact deduplicated NDJSON.
            stdout = io.StringIO()
            rc = self.mod.main([str(in_path), "--out-jsonl", str(out_path)], stdout=stdout)
            self.assertEqual(rc, 0)
            written = [json.loads(line) for line in out_path.read_text(encoding="utf-8").splitlines()]
            self.assertEqual([w["request_id"] for w in written], ["req-1", "req-2", "req-3"])

            # 3. --table skips request_ids already in BigQuery and inserts missing rows in batches.
            fake_bq_mod = types.ModuleType("google.cloud.bigquery")
            fake_bq_mod.ArrayQueryParameter = lambda name, typ, vals: (name, typ, list(vals))  # type: ignore[attr-defined]
            fake_bq_mod.ScalarQueryParameter = lambda name, typ, val: (name, typ, val)  # type: ignore[attr-defined]
            fake_bq_mod.QueryJobConfig = lambda query_parameters: SimpleNamespace(query_parameters=query_parameters)  # type: ignore[attr-defined]
            fake_cloud = types.ModuleType("google.cloud")
            fake_cloud.bigquery = fake_bq_mod  # type: ignore[attr-defined]
            fake_google = types.ModuleType("google")
            fake_google.cloud = fake_cloud  # type: ignore[attr-defined]

            queries: List[Tuple[str, Any]] = []
            inserts: List[Tuple[str, List[Dict[str, Any]], List[str]]] = []

            class _FakeBQClient:
                def query(self, sql: str, job_config: Any = None) -> Any:
                    queries.append((sql, job_config))
                    return SimpleNamespace(result=lambda: [{"request_id": "req-2"}])

                def insert_rows_json(
                    self,
                    table: str,
                    rows: List[Dict[str, Any]],
                    row_ids: Optional[List[str]] = None,
                    skip_invalid_rows: bool = False,
                ) -> List[Any]:
                    inserts.append((table, list(rows), list(row_ids or [])))
                    self.last_skip_invalid_rows = skip_invalid_rows
                    return []

            stdout = io.StringIO()
            stderr = io.StringIO()
            with mock.patch.dict(
                sys.modules,
                {"google": fake_google, "google.cloud": fake_cloud, "google.cloud.bigquery": fake_bq_mod},
            ):
                rc = self.mod.main(
                    [str(in_path), "--table", USAGE_TABLE, "--batch-size", "1"],
                    stdout=stdout,
                    stderr=stderr,
                    bq_client=_FakeBQClient(),
                )
            self.assertEqual(rc, 0, stderr.getvalue())
            res = json.loads(stdout.getvalue())
            self.assertEqual(res["already_present"], 1)
            self.assertEqual(res["inserted"], 2)
            self.assertEqual(res["failed"], 0)
            self.assertEqual(len(queries), 1)
            self.assertIn("event_ts >=", queries[0][0])
            self.assertEqual([ids for _, _, ids in inserts], [["req-1"], ["req-3"]])

            # 4. Invalid --table identifier rejected with exit code 2.
            err_buf = io.StringIO()
            rc_bad = self.mod.main(
                [str(in_path), "--table", "proj.ds.tbl; DROP TABLE x", "--dry-run"],
                stderr=err_buf,
            )
            self.assertEqual(rc_bad, 2)
            self.assertIn("Invalid BigQuery table identifier", err_buf.getvalue())

    def test_cli_subprocess_stdin_dry_run(self) -> None:
        line = json.dumps({
            "event": "bq_usage_row_dropped",
            "table": "inference_usage_events",
            "row": self._sample_row("req-stdin-1"),
        })
        proc = subprocess.run(
            [sys.executable, str(BACKFILL_SCRIPT), "--dry-run"],
            input=line + "\n" + line + "\n",
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["unique_rows"], 1)
        self.assertEqual(data["duplicates_skipped"], 1)

    def test_request_id_required_dedup_errors_sorted_datetime_params_and_jsonl_formatting(self) -> None:
        # 1. Missing/empty/non-string request_id skipped for inference_usage_events even with event_id.
        lines = [
            json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "event_id": "ev-no-req", "row": {"estimated_usd": 0.1}}),
            json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "event_id": "ev-empty-req", "row": {"request_id": "   "}}),
            json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "event_id": "ev-int-req", "row": {"request_id": 123}}),
            json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "event_id": "ev-a", "row": self._sample_row("req-dup")}),
            json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "event_id": "ev-b", "row": self._sample_row("req-dup")}),
        ]
        entries, stats = self.mod.extract_deduped_rows([lines])
        self.assertEqual(stats["invalid_rows"], 3)
        self.assertEqual(stats["duplicates_skipped"], 1)
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0][1]["request_id"], "req-dup")

        # 2. Non-stopped error at index >= 20 sorted ahead of stopped errors with global_index.
        batch_entries = [(f"req-{i}", self._sample_row(f"req-{i}")) for i in range(30)]
        skip_flags: List[bool] = []

        class _PartialErrorBQ:
            def insert_rows_json(
                self,
                _table: str,
                rows: List[Dict[str, Any]],
                row_ids: Optional[List[str]] = None,
                skip_invalid_rows: bool = False,
            ) -> List[Any]:
                skip_flags.append(skip_invalid_rows)
                if len(skip_flags) == 1:
                    return [{"index": i, "errors": [{"reason": "stopped"}]} for i in range(len(rows))]
                errs = [{"index": i, "errors": [{"reason": "stopped"}]} for i in range(len(rows))]
                errs[5] = {"index": 5, "errors": [{"reason": "invalid", "message": "bad numeric"}]}
                return errs

        res_err = self.mod.insert_rows_bigquery(
            _PartialErrorBQ(),
            USAGE_TABLE,
            batch_entries,
            batch_size=20,
            check_existing=False,
        )
        self.assertEqual(skip_flags, [False, False])
        self.assertEqual(res_err["failed"], 30)
        self.assertEqual(len(res_err["errors"]), 20)
        self.assertEqual(res_err["errors"][0]["errors"][0]["reason"], "invalid")
        self.assertEqual(res_err["errors"][0]["global_index"], 25)

        # 3. M1: UTC datetime passed to ScalarQueryParameter, 1e-06 fixed-point in JSONL,
        #    and --out-jsonl excludes existing --table rows (with --skip-invalid-rows forwarded).
        r_exist = self._sample_row("req-exist", "2026-12-30T08:00:00Z")
        r_tiny = self._sample_row("req-tiny", "2026-12-30T09:00:00+00:00")
        r_tiny["estimated_usd"] = 1e-06
        captured_params: List[Any] = []
        captured_skip: List[bool] = []
        query_count = 0

        fake_bq_mod = types.ModuleType("google.cloud.bigquery")
        fake_bq_mod.ArrayQueryParameter = lambda name, typ, vals: (name, typ, list(vals))  # type: ignore[attr-defined]
        fake_bq_mod.ScalarQueryParameter = lambda name, typ, val: (name, typ, val)  # type: ignore[attr-defined]
        fake_bq_mod.QueryJobConfig = lambda query_parameters: SimpleNamespace(query_parameters=query_parameters)  # type: ignore[attr-defined]
        fake_cloud = types.ModuleType("google.cloud")
        fake_cloud.bigquery = fake_bq_mod  # type: ignore[attr-defined]
        fake_google = types.ModuleType("google")
        fake_google.cloud = fake_cloud  # type: ignore[attr-defined]

        class _CheckOrderBQ:
            def query(self, _sql: str, job_config: Any = None) -> Any:
                nonlocal query_count
                query_count += 1
                captured_params.extend(job_config.query_parameters)
                return SimpleNamespace(result=lambda: [{"request_id": "req-exist"}])

            def insert_rows_json(
                self,
                _table: str,
                rows: List[Dict[str, Any]],
                row_ids: Optional[List[str]] = None,
                skip_invalid_rows: bool = False,
            ) -> List[Any]:
                captured_skip.append(skip_invalid_rows)
                return []

        with tempfile.TemporaryDirectory() as tmpdir:
            in_path = pathlib.Path(tmpdir) / "in.jsonl"
            out_path = pathlib.Path(tmpdir) / "missing.ndjson"
            in_path.write_text(
                "\n".join(
                    json.dumps({"event": "bq_usage_row_dropped", "table": "inference_usage_events", "row": r})
                    for r in (r_exist, r_tiny)
                )
                + "\n",
                encoding="utf-8",
            )
            stdout = io.StringIO()
            with mock.patch.dict(
                sys.modules,
                {"google": fake_google, "google.cloud": fake_cloud, "google.cloud.bigquery": fake_bq_mod},
            ):
                rc = self.mod.main(
                    [
                        str(in_path),
                        "--table",
                        USAGE_TABLE,
                        "--out-jsonl",
                        str(out_path),
                        "--skip-invalid-rows",
                    ],
                    stdout=stdout,
                    bq_client=_CheckOrderBQ(),
                )
            self.assertEqual(rc, 0)
            self.assertEqual(query_count, 1)
            self.assertEqual(captured_skip, [True])
            ts_params = [p for p in captured_params if p[0] in ("min_ts", "max_ts")]
            self.assertEqual(len(ts_params), 2)
            for _name, typ, val in ts_params:
                self.assertEqual(typ, "TIMESTAMP")
                self.assertIsInstance(val, dt.datetime)
                self.assertEqual(val.tzinfo, dt.timezone.utc)

            written = [json.loads(line) for line in out_path.read_text(encoding="utf-8").splitlines()]
            self.assertEqual([w["request_id"] for w in written], ["req-tiny"])
            self.assertEqual(written[0]["estimated_usd"], "0.000001")


class TestBrokerRelayRetryAndLogging(unittest.IsolatedAsyncioTestCase):
    """Item #91: Relay single retry on safe 5xx / transient error + structured failure log."""

    def _make_proxy(self, outcomes: List[Any], *, iam_audience: str = "") -> Tuple[otel_ingest.BrokerRelayProxy, List[Dict[str, Any]]]:
        calls: List[Dict[str, Any]] = []
        queue = list(outcomes)

        class _SeqClient:
            is_closed = False

            async def request(self, method: str, url: str, **kwargs: Any) -> Any:
                calls.append({"method": method, "url": url, "headers": dict(kwargs.get("headers") or {})})
                nxt = queue.pop(0)
                if isinstance(nxt, BaseException):
                    raise nxt
                return nxt

        proxy = otel_ingest.BrokerRelayProxy(
            http_client=_SeqClient(),
            base_url="https://cp.example.com",
            iam_audience=iam_audience,
        )
        return proxy, calls

    async def test_safe_calls_retry_once_on_5xx_with_backoff(self) -> None:
        for method, path in (
            ("GET", "/api/v1/setup/manifest"),
            ("HEAD", "/api/v1/setup/manifest"),
            ("POST", "/api/v1/broker/token"),
            ("POST", "/agy-otel/v1/logs"),
        ):
            for code in (500, 502, 503, 504):
                with self.subTest(method=method, path=path, code=code):
                    proxy, calls = self._make_proxy([
                        SimpleNamespace(status_code=code, content=b"upstream   overloaded\nsoon", headers={}),
                        SimpleNamespace(status_code=200, content=b'{"ok":true}', headers={"content-type": "application/json"}),
                    ])
                    emitted: List[str] = []
                    sleeps: List[float] = []

                    async def _fake_sleep(delay: float) -> None:
                        sleeps.append(delay)

                    with (
                        mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append),
                        mock.patch.object(otel_ingest.asyncio, "sleep", side_effect=_fake_sleep),
                    ):
                        resp = await proxy.forward(
                            _make_request(method, headers={"authorization": "Bearer super-secret-tok"}),
                            method=method,
                            upstream_path=path,
                        )
                    self.assertEqual(resp.status_code, 200)
                    self.assertEqual(len(calls), 2)
                    self.assertEqual(sleeps, [otel_ingest.RELAY_RETRY_BACKOFF_SEC])
                    events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "relay_upstream_failed"]
                    self.assertEqual(len(events), 1)
                    self.assertEqual(events[0]["severity"], "WARNING")
                    self.assertEqual(events[0]["status_code"], code)
                    self.assertEqual(events[0]["path"], path)
                    self.assertEqual(events[0]["reason"], "upstream overloaded soon")
                    self.assertTrue(events[0]["retrying"])
                    self.assertNotIn("super-secret-tok", json.dumps(events))

    async def test_safe_call_stops_after_one_retry_and_truncates_reason(self) -> None:
        long_body = ("boom-" * 200).encode("utf-8")
        proxy, calls = self._make_proxy([
            SimpleNamespace(status_code=500, content=long_body, headers={}),
            SimpleNamespace(status_code=500, content=long_body, headers={}),
            SimpleNamespace(status_code=200, content=b"unreachable", headers={}),
        ])
        emitted: List[str] = []
        with (
            mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0),
            mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append),
        ):
            resp = await proxy.forward(
                _make_request("GET"),
                method="GET",
                upstream_path="/api/v1/broker/me/usage",
            )
        self.assertEqual(resp.status_code, 500)
        self.assertEqual(len(calls), 2)
        events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "relay_upstream_failed"]
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]["severity"], "WARNING")
        self.assertTrue(events[0]["retrying"])
        self.assertEqual(events[1]["severity"], "ERROR")
        self.assertFalse(events[1]["retrying"])
        self.assertEqual(events[1]["attempt"], 2)
        self.assertLessEqual(len(events[1]["reason"]), otel_ingest.RELAY_ERROR_SNIPPET_MAX_CHARS)

    async def test_safe_call_retries_once_on_transient_connection_error(self) -> None:
        proxy_ok, calls_ok = self._make_proxy([
            ConnectionResetError("peer reset"),
            SimpleNamespace(status_code=200, content=b'{"ok":true}', headers={}),
        ])
        with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
            resp = await proxy_ok.forward(
                _make_request("POST"),
                method="POST",
                upstream_path="/api/v1/broker/token",
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(calls_ok), 2)
        self.assertEqual(_response_bytes(resp), b'{"ok":true}')

        proxy_fail, calls_fail = self._make_proxy([
            ConnectionError("down 1"),
            ConnectionError("down 2"),
        ])
        emitted: List[str] = []
        with (
            mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0),
            mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append),
        ):
            with self.assertRaises(HTTPException) as cm:
                await proxy_fail.forward(
                    _make_request("GET"),
                    method="GET",
                    upstream_path="/api/v1/setup/manifest",
                )
        self.assertEqual(cm.exception.status_code, 502)
        self.assertEqual(len(calls_fail), 2)
        events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "relay_upstream_failed"]
        self.assertEqual(len(events), 2)
        self.assertEqual(events[1]["severity"], "ERROR")
        self.assertEqual(events[1]["http_status"], 502)
        self.assertIn("down 2", events[1]["reason"])

    async def test_non_idempotent_posts_and_4xx_do_not_retry(self) -> None:
        for path in (
            "/api/v1/broker/device/start",
            "/api/v1/broker/me/topups",
            "/api/v1/internal/alerts/ingest",
            "/api/v1/evals/runner/claim",
            "/scim/v2/Users",
        ):
            with self.subTest(path=path):
                proxy, calls = self._make_proxy([
                    SimpleNamespace(status_code=500, content=b"db error", headers={}),
                    SimpleNamespace(status_code=200, content=b"should not run", headers={}),
                ])
                emitted: List[str] = []
                with (
                    mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0),
                    mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append),
                ):
                    resp = await proxy.forward(
                        _make_request("POST"),
                        method="POST",
                        upstream_path=path,
                    )
                self.assertEqual(resp.status_code, 500)
                self.assertEqual(len(calls), 1)
                events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "relay_upstream_failed"]
                self.assertEqual(len(events), 1)
                self.assertFalse(events[0]["retrying"])
                self.assertEqual(events[0]["attempt"], 1)

        proxy_404, calls_404 = self._make_proxy([
            SimpleNamespace(status_code=404, content=b"not found", headers={}),
        ])
        emitted_404: List[str] = []
        with mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted_404.append):
            resp_404 = await proxy_404.forward(
                _make_request("GET"),
                method="GET",
                upstream_path="/api/v1/setup/manifest",
            )
        self.assertEqual(resp_404.status_code, 404)
        self.assertEqual(len(calls_404), 1)
        self.assertEqual(emitted_404, [])

    async def test_iam_auth_503_retry_does_not_stack_with_5xx_retry(self) -> None:
        proxy, calls = self._make_proxy(
            [
                SimpleNamespace(status_code=503, content=b"unavailable", headers={}),
                SimpleNamespace(status_code=503, content=b"still unavailable", headers={}),
                SimpleNamespace(status_code=200, content=b"must not reach", headers={}),
            ],
            iam_audience="https://cp.example.com",
        )
        token_refreshes = 0

        async def _fake_id_token(_aud: str, force_refresh: bool = False) -> str:
            nonlocal token_refreshes
            if force_refresh:
                token_refreshes += 1
            return f"id-tok-{token_refreshes}"

        proxy.get_id_token = _fake_id_token  # type: ignore[method-assign]
        emitted: List[str] = []
        with (
            mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0),
            mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append),
        ):
            resp = await proxy.forward(
                _make_request("GET"),
                method="GET",
                upstream_path="/api/v1/setup/manifest",
            )
        self.assertEqual(resp.status_code, 503)
        self.assertEqual(len(calls), 2)
        self.assertEqual(token_refreshes, 1)
        events = [e for e in _parse_structured_lines(emitted) if e.get("event") == "relay_upstream_failed"]
        self.assertEqual(len(events), 2)

    async def test_streaming_get_retries_once_and_closes_first_response(self) -> None:
        if otel_ingest.StreamingResponse is None:
            self.skipTest("StreamingResponse unavailable in stub environment")

        closed: List[int] = []

        class _StreamResp:
            def __init__(self, idx: int, status: int, body: bytes) -> None:
                self._idx = idx
                self.status_code = status
                self.headers = {"content-type": "application/octet-stream"}
                self._body = body

            async def aread(self) -> bytes:
                return self._body

            async def aiter_bytes(self, chunk_size: int = 65536):
                yield self._body

            async def aclose(self) -> None:
                closed.append(self._idx)

        resps = [_StreamResp(1, 502, b"bad gateway"), _StreamResp(2, 200, b"payload-ok")]
        sent = 0

        class _StreamClient:
            is_closed = False

            def build_request(self, method: str, url: str, **kwargs: Any) -> Dict[str, Any]:
                return {"method": method, "url": url, **kwargs}

            async def send(self, _req: Any, **_kwargs: Any) -> Any:
                nonlocal sent
                sent += 1
                return resps.pop(0)

        proxy = otel_ingest.BrokerRelayProxy(
            http_client=_StreamClient(),
            base_url="https://cp.example.com",
            iam_audience="",
        )
        with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
            resp = await proxy.forward(
                _make_request("GET"),
                method="GET",
                upstream_path="/api/v1/setup/extension.vsix",
                stream_binary=True,
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(sent, 2)
        self.assertIn(1, closed)
        chunks = [c async for c in resp.body_iterator]
        self.assertEqual(b"".join(chunks), b"payload-ok")

    async def test_dpop_requests_skip_5xx_and_read_timeout_but_retry_connect_and_iap(self) -> None:
        class _ConnectError(Exception):
            pass

        class _ConnectTimeout(Exception):
            pass

        class _ReadTimeout(Exception):
            pass

        fake_httpx = SimpleNamespace(
            ConnectError=_ConnectError,
            ConnectTimeout=_ConnectTimeout,
            ReadTimeout=_ReadTimeout,
            TransportError=(_ConnectError,),
            TimeoutException=(_ConnectTimeout, _ReadTimeout),
        )

        # 1. No retry on 500/502/503/504 (with or without gateway IAM) or ReadTimeout.
        for method, path in (
            ("POST", "/api/v1/broker/token/refresh"),
            ("GET", "/api/v1/broker/me/usage"),
        ):
            for code in (500, 502, 503, 504):
                with self.subTest(method=method, path=path, code=code):
                    proxy, calls = self._make_proxy(
                        [
                            SimpleNamespace(status_code=code, content=b"boom", headers={}),
                            SimpleNamespace(status_code=200, content=b"no", headers={}),
                        ],
                        iam_audience="https://cp.example.com",
                    )

                    async def _tok(_aud: str, force_refresh: bool = False) -> str:
                        return "id-tok"

                    proxy.get_id_token = _tok  # type: ignore[method-assign]
                    with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
                        resp = await proxy.forward(
                            _make_request(method, headers={"dPoP": "proof-jwt"}),
                            method=method,
                            upstream_path=path,
                        )
                    self.assertEqual(resp.status_code, code)
                    self.assertEqual(len(calls), 1)

            with self.subTest(method=method, path=path, exc="ReadTimeout"):
                proxy_rt, calls_rt = self._make_proxy([
                    _ReadTimeout("slow read"),
                    SimpleNamespace(status_code=200, content=b"no", headers={}),
                ])
                with (
                    mock.patch.object(otel_ingest, "httpx", fake_httpx),
                    mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0),
                ):
                    with self.assertRaises(HTTPException) as cm:
                        await proxy_rt.forward(
                            _make_request(method, headers={"DPoP": "proof-jwt"}),
                            method=method,
                            upstream_path=path,
                        )
                self.assertEqual(cm.exception.status_code, 502)
                self.assertEqual(len(calls_rt), 1)

        # 2. DO retry on ConnectError and ConnectTimeout.
        for exc in (_ConnectError("refused"), _ConnectTimeout("syn timeout")):
            proxy_ce, calls_ce = self._make_proxy([
                exc,
                SimpleNamespace(status_code=200, content=b'{"ok":true}', headers={}),
            ])
            with (
                mock.patch.object(otel_ingest, "httpx", fake_httpx),
                mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0),
            ):
                resp = await proxy_ce.forward(
                    _make_request("POST", headers={"DPoP": "proof-jwt"}),
                    method="POST",
                    upstream_path="/api/v1/broker/token/refresh",
                )
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(len(calls_ce), 2)

        # 3. DO retry on x-goog-iap-generated-response: true; log ERROR if 5xx retry yields 401 DPOP_REPLAY.
        proxy_iap, calls_iap = self._make_proxy(
            [
                SimpleNamespace(
                    status_code=401,
                    content=b"iap rejected",
                    headers={"x-goog-iap-generated-response": "true"},
                ),
                SimpleNamespace(status_code=200, content=b'{"ok":true}', headers={}),
            ],
            iam_audience="https://cp.example.com",
        )

        async def _tok_iap(_aud: str, force_refresh: bool = False) -> str:
            return "id-tok-2" if force_refresh else "id-tok-1"

        proxy_iap.get_id_token = _tok_iap  # type: ignore[method-assign]
        with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
            resp_iap = await proxy_iap.forward(
                _make_request("GET", headers={"DPoP": "proof-jwt"}),
                method="GET",
                upstream_path="/api/v1/broker/me/usage",
            )
        self.assertEqual(resp_iap.status_code, 200)
        self.assertEqual(len(calls_iap), 2)

        proxy_replay, calls_replay = self._make_proxy(
            [
                SimpleNamespace(
                    status_code=503,
                    content=b"iap 503",
                    headers={"x-goog-iap-generated-response": "true"},
                ),
                SimpleNamespace(
                    status_code=401,
                    content=b'{"error":"DPOP_REPLAY","message":"replay"}',
                    headers={"content-type": "application/json"},
                ),
            ],
            iam_audience="https://cp.example.com",
        )
        proxy_replay.get_id_token = _tok_iap  # type: ignore[method-assign]
        emitted: List[str] = []
        with (
            mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0),
            mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append),
        ):
            resp_replay = await proxy_replay.forward(
                _make_request("POST", headers={"DPoP": "proof-jwt"}),
                method="POST",
                upstream_path="/api/v1/broker/token/refresh",
            )
        self.assertEqual(resp_replay.status_code, 401)
        self.assertEqual(len(calls_replay), 2)
        err_events = [
            e
            for e in _parse_structured_lines(emitted)
            if e.get("event") == "relay_upstream_failed" and e.get("severity") == "ERROR"
        ]
        self.assertEqual(len(err_events), 1)
        self.assertEqual(err_events[0]["status_code"], 401)
        self.assertIn("DPOP_REPLAY", err_events[0]["reason"])

    async def test_iam_503_does_not_retry_non_idempotent_posts_without_iap_header(self) -> None:
        async def _tok(_aud: str, force_refresh: bool = False) -> str:
            return "id-tok-refreshed" if force_refresh else "id-tok"

        for path in (
            "/api/v1/broker/me/topups",
            "/scim/v2/Users",
            "/api/v1/internal/alerts/ingest",
            "/api/v1/evals/runner/claim",
        ):
            with self.subTest(path=path):
                proxy, calls = self._make_proxy(
                    [
                        SimpleNamespace(status_code=503, content=b"backend busy", headers={}),
                        SimpleNamespace(status_code=200, content=b"must not retry", headers={}),
                    ],
                    iam_audience="https://cp.example.com",
                )
                proxy.get_id_token = _tok  # type: ignore[method-assign]
                with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
                    resp = await proxy.forward(
                        _make_request("POST"),
                        method="POST",
                        upstream_path=path,
                    )
                self.assertEqual(resp.status_code, 503)
                self.assertEqual(len(calls), 1)

        # With x-goog-iap-generated-response: true, retrying is still safe.
        proxy_iap, calls_iap = self._make_proxy(
            [
                SimpleNamespace(
                    status_code=503,
                    content=b"iap busy",
                    headers={"x-goog-iap-generated-response": "true"},
                ),
                SimpleNamespace(status_code=200, content=b'{"ok":true}', headers={}),
            ],
            iam_audience="https://cp.example.com",
        )
        proxy_iap.get_id_token = _tok  # type: ignore[method-assign]
        with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
            resp_iap = await proxy_iap.forward(
                _make_request("POST"),
                method="POST",
                upstream_path="/api/v1/broker/me/topups",
            )
        self.assertEqual(resp_iap.status_code, 200)
        self.assertEqual(len(calls_iap), 2)

    async def test_streaming_retry_closes_on_aread_error_and_bounds_body_to_4kib(self) -> None:
        if otel_ingest.StreamingResponse is None:
            self.skipTest("StreamingResponse unavailable in stub environment")

        # 1. aread raising still calls aclose and completes retry.
        closed: List[int] = []

        class _BrokenAreadResp:
            status_code = 503
            headers = {"content-type": "text/plain"}

            async def aread(self) -> bytes:
                raise RuntimeError("stream reset")

            async def aclose(self) -> None:
                closed.append(1)

        class _OkStreamResp:
            status_code = 200
            headers = {"content-type": "application/octet-stream"}

            async def aiter_bytes(self, chunk_size: int = 65536):
                yield b"recovered"

            async def aclose(self) -> None:
                closed.append(2)

        for iam_aud in ("", "https://cp.example.com"):
            with self.subTest(iam_audience=iam_aud):
                closed.clear()
                resps = [_BrokenAreadResp(), _OkStreamResp()]

                class _Client1:
                    is_closed = False

                    def build_request(self, method: str, url: str, **kwargs: Any) -> Dict[str, Any]:
                        return {"method": method, "url": url, **kwargs}

                    async def send(self, _req: Any, **_kwargs: Any) -> Any:
                        return resps.pop(0)

                proxy = otel_ingest.BrokerRelayProxy(
                    http_client=_Client1(),
                    base_url="https://cp.example.com",
                    iam_audience=iam_aud,
                )

                async def _tok(_aud: str, force_refresh: bool = False) -> str:
                    return "id-tok"

                proxy.get_id_token = _tok  # type: ignore[method-assign]
                with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
                    resp = await proxy.forward(
                        _make_request("GET"),
                        method="GET",
                        upstream_path="/api/v1/setup/extension.vsix",
                        stream_binary=True,
                    )
                self.assertEqual(resp.status_code, 200)
                self.assertIn(1, closed)
                self.assertEqual(b"".join([c async for c in resp.body_iterator]), b"recovered")

        # 2. Large streaming 5xx body stops at 4 KiB and closes the first response.
        chunks_yielded = 0
        closed_large: List[int] = []

        class _HugeErrResp:
            status_code = 502
            headers = {"content-type": "text/plain"}

            async def aiter_bytes(self, chunk_size: int = 65536):
                nonlocal chunks_yielded
                for _ in range(50):
                    chunks_yielded += 1
                    yield b"Z" * min(chunk_size, 4096)

            async def aclose(self) -> None:
                closed_large.append(1)

        raw = await otel_ingest._read_bounded_stream_bytes(_HugeErrResp())
        assert raw is not None
        self.assertEqual(len(raw), 4096)
        self.assertEqual(chunks_yielded, 1)

        chunks_yielded = 0
        resps_large = [_HugeErrResp(), _OkStreamResp()]

        class _Client2:
            is_closed = False

            def build_request(self, method: str, url: str, **kwargs: Any) -> Dict[str, Any]:
                return {"method": method, "url": url, **kwargs}

            async def send(self, _req: Any, **_kwargs: Any) -> Any:
                return resps_large.pop(0)

        proxy_large = otel_ingest.BrokerRelayProxy(
            http_client=_Client2(),
            base_url="https://cp.example.com",
            iam_audience="",
        )
        with mock.patch.object(otel_ingest, "RELAY_RETRY_BACKOFF_SEC", 0.0):
            resp_large = await proxy_large.forward(
                _make_request("GET"),
                method="GET",
                upstream_path="/api/v1/setup/extension.vsix",
                stream_binary=True,
            )
        self.assertEqual(resp_large.status_code, 200)
        self.assertEqual(chunks_yielded, 1)
        self.assertEqual(closed_large, [1])


if __name__ == "__main__":
    unittest.main()
