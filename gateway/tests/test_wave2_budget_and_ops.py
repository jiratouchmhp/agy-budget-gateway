"""Wave 2 Gateway regression tests (W2-D2).

Covers GW-03, GW-11, GW-12, GW-13, GW-15, GW-16, GW-19, GW-20, GW-21, GW-22,
GW-23, GW-24, GW-27, and GW-29 in `gateway/callbacks.py`.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import importlib.util
import json
import os
import pathlib
import socket
import sys
import tempfile
import time
import types
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402


def _make_user(
    *,
    api_key: str = "dpop:dev-w2",
    auth_phase: str = "citizen_dpop",
    user_id: str = "u-w2",
    team_id: str = "team-w2",
    bu_id: str = "bu-w2",
    org_id: str = "org-w2",
    email: str = "dev@corp.example",
    extra_meta: Optional[Dict[str, Any]] = None,
) -> SimpleNamespace:
    meta: Dict[str, Any] = {
        "org_id": org_id,
        "bu_id": bu_id,
        "team_id": team_id,
        "user_id": user_id,
        "user_email": email,
        "auth_phase": auth_phase,
    }
    if extra_meta:
        meta.update(extra_meta)
    return SimpleNamespace(
        api_key=api_key,
        user_id=user_id,
        team_id=team_id,
        metadata=meta,
    )


class _MemRedis:
    """In-memory async Redis stub with optional error injection and Lua VM support."""

    def __init__(
        self,
        *,
        check_result: Optional[List[Any]] = None,
        kv: Optional[Dict[str, str]] = None,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        eval_error: Optional[Exception] = None,
        get_error: Optional[Exception] = None,
        hget_error: Optional[Exception] = None,
        hgetall_error: Optional[Exception] = None,
        settle_error: Optional[Exception] = None,
        use_lua_vm: bool = False,
    ) -> None:
        self.check_result: List[Any] = check_result if check_result is not None else ["ALLOW", "", 10, ""]
        self.kv: Dict[str, str] = dict(kv or {})
        self.hashes: Dict[str, Dict[str, str]] = {k: dict(v) for k, v in (hashes or {}).items()}
        self.ttls: Dict[str, int] = {}
        self.lists: Dict[str, List[str]] = {}
        self.eval_calls: List[Dict[str, Any]] = []
        self.resize_calls: List[Tuple[List[str], List[str]]] = []
        self.eval_error = eval_error
        self.get_error = get_error
        self.hget_error = hget_error
        self.hgetall_error = hgetall_error
        self.settle_error = settle_error
        self.vm: Any = _cb_tests._InMemoryRedisLuaVM() if use_lua_vm else None
        if self.vm is not None:
            self.vm.kv.update(self.kv)
            for hk, hv in self.hashes.items():
                self.vm.hashes[hk] = dict(hv)
            self.vm.kv.setdefault("agy:bootstrap:policies_ready", "1")
            for pkey in (
                "agy:policy:org:org-w2",
                "agy:policy:bu:bu-w2",
                "agy:policy:team:team-w2",
                "agy:policy:user:u-w2",
            ):
                self.vm.hashes.setdefault(pkey, {"monthly_uncapped": "1"})

    async def script_load(self, _src: str) -> str:
        return "sha-w2"

    async def evalsha(self, sha: str, numkeys: int, *args: Any) -> Any:
        keys = [str(a) for a in args[:numkeys]]
        argv = [str(a) for a in args[numkeys:]]
        self.eval_calls.append({"sha": sha, "keys": keys, "argv": argv})
        mode = argv[0] if argv else ""
        if mode == "SETTLE" and self.settle_error is not None:
            raise self.settle_error
        if mode == "CHECK_AND_RESERVE" and self.eval_error is not None:
            raise self.eval_error
        if self.vm is not None:
            lua_src = (GATEWAY_DIR / "redis_budget.lua").read_text(encoding="utf-8")
            return self.vm.eval_script(lua_src, keys, argv)
        if mode == "SETTLE":
            return ["OK"]
        return list(self.check_result)

    async def eval(self, script: str, numkeys: int, *args: Any) -> Any:
        keys = [str(a) for a in args[:numkeys]]
        argv = [str(a) for a in args[numkeys:]]
        self.resize_calls.append((keys, argv))
        if self.vm is not None:
            return self.vm.eval_script(script, keys, argv)
        return 1

    async def get(self, key: str) -> Optional[str]:
        if self.get_error is not None:
            raise self.get_error
        if self.vm is not None:
            return self.vm.kv.get(key)
        return self.kv.get(key)

    async def set(self, key: str, value: Any, ex: Optional[int] = None, nx: bool = False) -> Optional[bool]:
        store = self.vm.kv if self.vm is not None else self.kv
        if nx and key in store:
            return None
        store[key] = str(value)
        if ex is not None:
            (self.vm.ttls if self.vm is not None else self.ttls)[key] = int(ex)
        return True

    async def incr(self, key: str) -> int:
        return await self.incrby(key, 1)

    async def incrby(self, key: str, amount: int) -> int:
        store = self.vm.kv if self.vm is not None else self.kv
        nxt = int(store.get(key, "0")) + int(amount)
        store[key] = str(nxt)
        return nxt

    async def expire(self, key: str, seconds: int, nx: bool = False) -> int:
        ttls = self.vm.ttls if self.vm is not None else self.ttls
        if nx and key in ttls:
            return 0
        ttls[key] = int(seconds)
        return 1

    async def ttl(self, key: str) -> int:
        ttls = self.vm.ttls if self.vm is not None else self.ttls
        return int(ttls.get(key, -1))

    async def hget(self, key: str, field: str) -> Optional[str]:
        if self.hget_error is not None:
            raise self.hget_error
        h = self.vm.hashes if self.vm is not None else self.hashes
        return h.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[str, str]:
        if self.hgetall_error is not None:
            raise self.hgetall_error
        h = self.vm.hashes if self.vm is not None else self.hashes
        return dict(h.get(key, {}))

    async def lpush(self, key: str, value: str) -> int:
        self.lists.setdefault(key, []).insert(0, value)
        return len(self.lists[key])

    async def ltrim(self, key: str, start: int, stop: int) -> bool:
        if key in self.lists:
            self.lists[key] = self.lists[key][start : stop + 1]
        return True


class _SpyBQ:
    def __init__(self, *, errors: Optional[List[Any]] = None, exc: Optional[Exception] = None) -> None:
        self.calls: List[Dict[str, Any]] = []
        self.errors = errors
        self.exc = exc

    def insert_rows_json(
        self,
        table: str,
        rows: List[Dict[str, Any]],
        *,
        row_ids: Optional[List[str]] = None,
        timeout: Optional[float] = None,
    ) -> List[Any]:
        self.calls.append({"table": table, "rows": list(rows), "row_ids": row_ids, "timeout": timeout})
        if self.exc is not None:
            raise self.exc
        return list(self.errors) if self.errors is not None else []


def _make_cb(redis_client: Optional[_MemRedis] = None, bq: Optional[_SpyBQ] = None) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    if redis_client is not None:
        cb._redis = redis_client
        cb._lua_sha = "sha-w2"
    if bq is not None:
        cb._bq_client = bq
        cb._bq_finops_table = "demo.finops.usage_events"
        cb._bq_tool_usage_table = "demo.finops.tool_usage_events"
        cb._bq_soc_table = "demo.soc.prompt_audit"
    cb._settle_retry_base_delay_sec = 0.0
    cb._precall_settle_watchdog_delay_sec = 0.0
    return cb


class GW03OutputHoldAndDynamicCapTests(unittest.IsolatedAsyncioTestCase):
    def test_monotonic_output_token_hold_no_cliff_and_env_override(self) -> None:
        fn = callbacks.HierarchicalBudgetCallback._extract_requested_base_output_tokens
        self.assertEqual(fn({}), callbacks.DEFAULT_OMITTED_MAX_OUTPUT_TOKENS)
        self.assertEqual(fn({"max_tokens": 4096}), 4096)
        self.assertEqual(fn({"max_tokens": 32767}), 32767)
        self.assertEqual(fn({"max_tokens": 32768}), 32768)
        self.assertEqual(fn({"max_tokens": 65536}), 32768)
        self.assertEqual(fn({"config": {"maxOutputTokens": 12000}}), 12000)
        self.assertGreaterEqual(fn({"max_tokens": 32768}), fn({"max_tokens": 32767}))

        with mock.patch.dict(os.environ, {"MAX_RESERVATION_OUTPUT_TOKENS": "16384"}, clear=False):
            self.assertEqual(fn({"max_tokens": 10000}), 10000)
            self.assertEqual(fn({"max_tokens": 32767}), 16384)
            self.assertEqual(fn({"max_tokens": 32768}), 16384)
            self.assertEqual(fn({"max_tokens": 65536}), 16384)

    async def test_five_scope_min_remaining_caps_team_and_config_max_output_tokens(self) -> None:
        # User snapshot is huge ($100 remaining), but Lua result[9] reports tight team_monthly ($0.05 post-reserve).
        snap = "1000000|100000000|0|1000000|100000000|0"
        redis = _MemRedis(
            check_result=["ALLOW", "", 95, "", snap, "", 0, "", "", "50000", "team_monthly"]
        )
        cb = _make_cb(redis)
        req: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "hello"}]}],
            "config": {"maxOutputTokens": 65536, "thinkingConfig": {"thinkingBudget": 16000}},
        }
        out = await cb.async_pre_call_hook(_make_user(), None, req, "agenerate_content")
        # Reserved 32768 * $15/1M = ~491,520 + 50,000 remaining = ~541,520 -> ~36,100 < 65,536
        self.assertLess(out["config"]["maxOutputTokens"], 65536)
        self.assertEqual(out["metadata"]["_agy_ctx"]["min_remaining_scope"], "team_monthly")

        # Eval key (empty user_snapshot) still capped by team_monthly min_remaining_micro
        req_eval: Dict[str, Any] = {
            "model": "gpt-6.3-astra",
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 65536,
        }
        cb._cap_outgoing_output_tokens_for_remaining_budget(
            req_eval,
            served_model="gpt-6.3-astra",
            served_model_cfg={"input_usd_per_1m": "8.0", "output_usd_per_1m": "40.0"},
            user_snapshot={},
            effective_reserved_micro=0,
            prompt_est_input_tokens=100,
            min_remaining_micro=80_000,
        )
        # (80,000 - 800) / 40 = 1,980 tokens
        self.assertGreaterEqual(req_eval["max_tokens"], 256)
        self.assertLess(req_eval["max_tokens"], 2_500)

        # Uncapped (-1) does not cap
        req_uncapped: Dict[str, Any] = {"model": "gemini-4-neon", "max_tokens": 65536}
        applied = cb._cap_outgoing_output_tokens_for_remaining_budget(
            req_uncapped,
            served_model="gemini-4-neon",
            served_model_cfg=None,
            user_snapshot={},
            effective_reserved_micro=0,
            prompt_est_input_tokens=100,
            min_remaining_micro=-1,
        )
        self.assertIsNone(applied)
        self.assertEqual(req_uncapped["max_tokens"], 65536)

    def test_anthropic_thinking_budget_strictly_below_max_tokens_and_disabled_under_1024(self) -> None:
        cb = _make_cb()
        # Case 1: affordable = 2000 -> budget_tokens clamped to 1999 (NOT 2000)
        req1: Dict[str, Any] = {
            "model": "claude-sonnet-5-5",
            "max_tokens": 8192,
            "thinking": {"type": "enabled", "budget_tokens": 4096},
        }
        cb._cap_outgoing_output_tokens_for_remaining_budget(
            req1,
            served_model="claude-sonnet-5-5",
            served_model_cfg={"input_usd_per_1m": "0.0", "output_usd_per_1m": "10.0"},
            user_snapshot={},
            effective_reserved_micro=0,
            prompt_est_input_tokens=64,
            min_remaining_micro=20_000,
        )
        self.assertEqual(req1["max_tokens"], 2000)
        self.assertEqual(req1["thinking"]["budget_tokens"], 1999)

        # Case 2: affordable = 1024 -> max_bt = 1023 < 1024 -> thinking disabled
        req2: Dict[str, Any] = {
            "model": "claude-sonnet-5-5",
            "max_tokens": 8192,
            "thinking": {"type": "enabled", "budget_tokens": 4096},
        }
        cb._cap_outgoing_output_tokens_for_remaining_budget(
            req2,
            served_model="claude-sonnet-5-5",
            served_model_cfg={"input_usd_per_1m": "0.0", "output_usd_per_1m": "10.0"},
            user_snapshot={},
            effective_reserved_micro=0,
            prompt_est_input_tokens=64,
            min_remaining_micro=10_240,
        )
        self.assertEqual(req2["max_tokens"], 1024)
        self.assertEqual(req2["thinking"], {"type": "disabled"})


class GW11And27SharedStateTests(unittest.TestCase):
    def test_multi_exec_module_shares_secret_cache_locks_adc_and_ip_salt(self) -> None:
        spec = importlib.util.spec_from_file_location("callbacks_w2_dup", GATEWAY_DIR / "callbacks.py")
        assert spec is not None and spec.loader is not None
        mod2 = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod2)

        self.assertIs(mod2._EXTERNAL_SECRET_CACHE, callbacks._EXTERNAL_SECRET_CACHE)
        self.assertIs(mod2._EXTERNAL_SECRET_CACHE_LOCK, callbacks._EXTERNAL_SECRET_CACHE_LOCK)
        self.assertIs(mod2._EXTERNAL_SECRET_ADC_LOCK, callbacks._EXTERNAL_SECRET_ADC_LOCK)
        self.assertEqual(mod2._EPHEMERAL_PROD_IP_SALT, callbacks._EPHEMERAL_PROD_IP_SALT)

        ref = "projects/demo-proj/secrets/agy-ext-w2/versions/1"
        calls = {"n": 0}

        def _fetcher(_canonical: str) -> str:
            calls["n"] += 1
            return f"secret-val-{calls['n']}"

        callbacks.clear_external_secret_cache()
        try:
            v1 = callbacks.resolve_external_secret_value(ref, expected_project_id="demo-proj", fetcher=_fetcher)
            v2 = mod2.resolve_external_secret_value(ref, expected_project_id="demo-proj", fetcher=_fetcher)
            self.assertEqual(v1, "secret-val-1")
            self.assertEqual(v2, "secret-val-1")
            self.assertEqual(calls["n"], 1)

            removed = mod2.invalidate_external_secret_cache(ref)
            self.assertEqual(removed, 1)
            self.assertNotIn(ref, callbacks._EXTERNAL_SECRET_CACHE)
        finally:
            callbacks.clear_external_secret_cache()

        # Production ephemeral IP salt produces identical hash across module copies
        with mock.patch.dict(os.environ, {"ENVIRONMENT": "production", "CLIENT_IP_HASH_SALT": ""}, clear=False):
            req = {"proxy_server_request": {"headers": {"x-forwarded-for": "203.0.113.9"}}}
            self.assertEqual(callbacks._extract_client_ip_hash(req), mod2._extract_client_ip_hash(req))

        # Shared ADC credentials via _PROCESS_SHARED_STATE
        fake_creds = SimpleNamespace(valid=True, expired=False, token="tok-shared")
        prev_creds = callbacks._PROCESS_SHARED_STATE.get("external_secret_adc_creds")
        try:
            callbacks._PROCESS_SHARED_STATE["external_secret_adc_creds"] = fake_creds
            self.assertEqual(mod2._get_secret_manager_access_token_sync(), "tok-shared")
            self.assertIs(mod2._EXTERNAL_SECRET_ADC_CREDS, fake_creds)
        finally:
            if prev_creds is None:
                callbacks._PROCESS_SHARED_STATE.pop("external_secret_adc_creds", None)
            else:
                callbacks._PROCESS_SHARED_STATE["external_secret_adc_creds"] = prev_creds


class GW12CacheShareAndWebSearchTests(unittest.IsolatedAsyncioTestCase):
    async def test_cache_share_scoped_with_prefix_hash_no_global_fallback_and_capped_tokens(self) -> None:
        key_fn = callbacks.HierarchicalBudgetCallback._cache_share_redis_key
        self.assertIsNone(key_fn({"user_id": "u-1"}, "gemini-4-neon"))
        self.assertIsNone(key_fn({"user_id": "u-1", "conversation_id": "c-1"}, "gemini-4-neon"))
        self.assertEqual(
            key_fn({"user_id": "u-1", "conversation_id": "c-1", "prompt_prefix_hash": "abcd"}, "vertex_ai/gemini-4-neon"),
            "agy:cache_share:u-1:c-1:gemini-4-neon:abcd",
        )
        self.assertNotEqual(
            key_fn({"user_id": "u-1", "conversation_id": "c-1", "prompt_prefix_hash": "abcd"}, "gemini-4-neon"),
            key_fn({"user_id": "u-1", "conversation_id": "c-1", "prompt_prefix_hash": "abcd"}, "claude-opus-5-5"),
        )

        # Prime 5k prompt @ 99% cached (4,950 tokens) under trajectory_id="c1"
        redis = _MemRedis()
        cb = _make_cb(redis)
        primed_first = {"role": "user", "parts": [{"text": "p" * 20_000}]}
        req_prime = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-neon", "labels": {"trajectory_id": "c1"}, "contents": [primed_first]},
            "agenerate_content",
        )
        await cb.async_log_success_event(
            {"litellm_params": {"metadata": req_prime["metadata"]}},
            {"usageMetadata": {"promptTokenCount": 5_000, "cachedContentTokenCount": 4_950, "candidatesTokenCount": 10}},
            0.0,
            1.0,
        )

        # 1. Different prefix under same trajectory_id="c1" -> cache miss (cached_share == 0.0)
        req_diff = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "labels": {"trajectory_id": "c1"},
                "contents": [{"role": "user", "parts": [{"text": "z" * 1_000_000}]}],
            },
            "agenerate_content",
        )
        self.assertEqual(req_diff["metadata"]["_agy_ctx"]["cached_share"], 0.0)

        # 2. Same prefix + huge new 250k turn -> discounted cached tokens capped at 4,950 (NOT 247,500)
        req_same_big = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "labels": {"trajectory_id": "c1"},
                "contents": [primed_first, {"role": "user", "parts": [{"text": "n" * 1_000_000}]}],
                "generationConfig": {"maxOutputTokens": 256},
            },
            "agenerate_content",
        )
        self.assertEqual(req_same_big["metadata"]["_agy_ctx"]["cached_tokens_cap"], 4_950)
        held_micro = int(redis.eval_calls[-1]["argv"][1])
        # ~255k tokens @ $3/1M ~= $0.765 (with only 4,950 @ $0.15 -> ~$0.75, NOT ~$0.045!)
        self.assertGreater(held_micro, 700_000)

        # 3. Legacy plain-float entry without cached_tokens is ignored safely
        redis.kv["agy:cache_share:u-w2:leg:gemini-4-neon:1234"] = "0.95"
        share, cap = await cb._lookup_cached_share_details_best_effort(
            {"user_id": "u-w2", "chat_id": "leg", "prompt_prefix_hash": "1234"},
            "gemini-4-neon",
        )
        self.assertEqual((share, cap), (0.0, 0))

    async def test_google_search_reserves_and_bills_on_499_error_and_ma_block(self) -> None:
        _, month = callbacks._current_period_keys(dt.datetime.now(dt.timezone.utc), dt.timezone.utc, 1)
        counter_key = f"agy:web_search:org-w2:{month}"
        redis = _MemRedis(kv={counter_key: "5000"})
        bq = _SpyBQ()
        cb = _make_cb(redis, bq)

        # 1. Reservation includes conservative $0.035 (35,000 micro-USD) for googleSearch
        res_plain, _ = cb._estimate_reservation_micro_usd(
            {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}], "generationConfig": {"maxOutputTokens": 100}},
            "gemini-4-hydrogen",
        )
        res_search, _ = cb._estimate_reservation_micro_usd(
            {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}], "config": {"tools": [{"googleSearch": {}}]}, "generationConfig": {"maxOutputTokens": 100}},
            "gemini-4-hydrogen",
        )
        self.assertGreaterEqual(res_search - res_plain, 35_000 - 10_000)
        self.assertGreaterEqual(res_search, 35_000)

        # 2. 499 mid-stream disconnect bills recorded _web_search_queries
        req_499 = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            "agenerate_content_stream",
        )

        async def _abort_stream():
            yield b'data: {"candidates":[{"groundingMetadata":{"webSearchQueries":["q1","q2"]}}]}\n\n'
            raise asyncio.CancelledError("stop")

        gen = cb.async_post_call_streaming_iterator_hook(_make_user(), _abort_stream(), req_499)
        await gen.__anext__()
        with self.assertRaises(asyncio.CancelledError):
            await gen.__anext__()
        settle_499 = [c for c in redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        self.assertGreaterEqual(int(settle_499["argv"][2]), 2 * callbacks.WEB_SEARCH_COST_MICRO_USD_PER_QUERY)
        self.assertEqual(redis.kv[counter_key], "5002")

        # 3. Upstream SSE stream error frame bills recorded _web_search_queries
        req_err = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            "agenerate_content_stream",
        )

        async def _err_stream():
            yield b'data: {"candidates":[{"groundingMetadata":{"webSearchQueries":["qe1"]}}]}\n\n'
            yield b'data: {"error":{"code":500,"message":"boom"}}\n\n'

        _ = [c async for c in cb.async_post_call_streaming_iterator_hook(_make_user(), _err_stream(), req_err)]
        settle_err = [c for c in redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        self.assertEqual(int(settle_err["argv"][2]), callbacks.WEB_SEARCH_COST_MICRO_USD_PER_QUERY)
        self.assertEqual(redis.kv[counter_key], "5003")

        # 4. Model Armor response block bills recorded _web_search_queries
        req_ma = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            "agenerate_content",
        )
        req_ma["metadata"]["_agy_ctx"]["_web_search_queries"] = ["qm1"]
        ma = callbacks.NativeGenAIModelArmorCallback()
        with mock.patch.object(callbacks, "hierarchical_budget", cb):
            await ma._emit_blocked_audit(
                user_api_key_dict=_make_user(),
                data=req_ma,
                stage="response",
                matched_filters=["rai"],
                sanitized_prompt=[],
            )
        settle_ma = [c for c in redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        self.assertGreaterEqual(int(settle_ma["argv"][2]), callbacks.WEB_SEARCH_COST_MICRO_USD_PER_QUERY)
        self.assertEqual(redis.kv[counter_key], "5004")


class GW13LuaTrustAndDecoupledFailClosedTests(unittest.IsolatedAsyncioTestCase):
    async def test_trusts_lua_block_over_stale_shadow_policy_cache(self) -> None:
        redis = _MemRedis(
            check_result=["BLOCK", "team_monthly", 105, ""],
            hashes={"agy:policy:team:team-w2": {"enforcement_mode": "shadow"}},
        )
        cb = _make_cb(redis)
        cb._policy_cache["agy:policy:team:team-w2"] = (time.monotonic() + 60.0, {"enforcement_mode": "shadow"})
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm.exception.status_code, 429)

        # Authoritative Lua SHADOW_BLOCK at result[7..8] is honored
        redis.check_result = ["ALLOW", "", 105, "", "", "", 0, "SHADOW_BLOCK", "team_monthly", "-1", ""]
        out = await cb.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(out["metadata"]["_agy_ctx"]["shadow_decision"], "SHADOW_BLOCK")
        self.assertGreater(out["metadata"]["_agy_ctx"]["reserved_micro_usd"], 0)

    async def test_fail_open_never_skips_vk_revocation_allowlist_or_mcp_blocklist(self) -> None:
        ops = {"fail_closed_on_redis_error": "false"}

        # 1. VK revocation error -> 503 even with fail_closed_on_redis_error=false
        cb_vk = _make_cb(_MemRedis(hashes={"agy:ops:settings": ops}, get_error=ConnectionError("down")))
        cb_vk._fail_open = True
        with self.assertRaises(HTTPException) as cm_vk:
            await cb_vk.async_pre_call_hook(
                _make_user(api_key="sk-live-123", auth_phase="virtual_key"),
                None,
                {"model": "gemini-4-neon"},
                "completion",
            )
        self.assertEqual(cm_vk.exception.status_code, 503)

        # 2. Allowlist error -> 503 even with fail_closed_on_redis_error=false (expired cache not trusted)
        cb_al = _make_cb(_MemRedis(hashes={"agy:ops:settings": ops}, hget_error=ConnectionError("down")))
        cb_al._fail_open = True
        cb_al._allowlist_cache["agy:policy:org:org-w2"] = (time.monotonic() - 10.0, None)
        with self.assertRaises(HTTPException) as cm_al:
            await cb_al.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_al.exception.status_code, 503)

        # 3. MCP policy error -> 503 even with fail_closed_on_redis_error=false
        cb_mcp = _make_cb(_MemRedis(hashes={"agy:ops:settings": ops}, hgetall_error=ConnectionError("down")))
        cb_mcp._fail_open = True
        with self.assertRaises(HTTPException) as cm_mcp:
            await cb_mcp.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_mcp.exception.status_code, 503)

        # 4. Circuit open with fresh allowlist denying model -> 403; fresh caches allowing -> budget fails open
        cb_fo = _make_cb(_MemRedis(hashes={"agy:ops:settings": ops}, eval_error=ConnectionError("lua down")))
        cb_fo._fail_open = True
        exp = time.monotonic() + 60.0
        cb_fo._ops_cache = (exp, ops)
        for pkey in ("agy:policy:org:org-w2", "agy:policy:bu:bu-w2", "agy:policy:team:team-w2", "agy:policy:user:u-w2"):
            cb_fo._allowlist_cache[pkey] = (exp, {"gemini-4-hydrogen"})
            cb_fo._policy_cache[pkey] = (exp, {"blocked_tools_json": '["evil_tool"]'})
        cb_fo._redis_circuit_open_until = exp

        with self.assertRaises(HTTPException) as cm_403:
            await cb_fo.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_403.exception.status_code, 403)

        with self.assertRaises(HTTPException) as cm_tool:
            await cb_fo.async_pre_call_hook(
                _make_user(),
                None,
                {"model": "gemini-4-hydrogen", "tools": [{"type": "function", "function": {"name": "evil_tool"}}]},
                "completion",
            )
        self.assertEqual(cm_tool.exception.status_code, 403)

        out_ok = await cb_fo.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-hydrogen"}, "completion")
        self.assertTrue(out_ok["metadata"]["_agy_ctx"]["fail_open"])
        self.assertIs(out_ok["disable_fallbacks"], True)


class GW15DataResidencyTests(unittest.IsolatedAsyncioTestCase):
    async def test_fallback_enforces_egress_boundary_and_max_cost_ratio(self) -> None:
        redis = _MemRedis(
            hashes={
                "agy:model:m-reg": {
                    "enabled": "true",
                    "egress_boundary": "regional_vertex",
                    "input_usd_per_1m": "1.0",
                    "output_usd_per_1m": "2.0",
                    "fallback_model_ids": json.dumps(["m-global", "m-ext", "m-unlabeled", "m-reg-expensive", "m-reg-ok"]),
                },
                "agy:model:m-global": {"enabled": "true", "egress_boundary": "global_vertex", "input_usd_per_1m": "1.0", "output_usd_per_1m": "2.0"},
                "agy:model:m-ext": {"enabled": "true", "egress_boundary": "external_egress", "input_usd_per_1m": "1.0", "output_usd_per_1m": "2.0"},
                "agy:model:m-unlabeled": {"enabled": "true", "input_usd_per_1m": "1.0", "output_usd_per_1m": "2.0"},
                "agy:model:m-reg-expensive": {"enabled": "true", "egress_boundary": "regional_vertex", "input_usd_per_1m": "50.0", "output_usd_per_1m": "100.0"},
                "agy:model:m-reg-ok": {"enabled": "true", "egress_boundary": "regional_vertex", "input_usd_per_1m": "1.2", "output_usd_per_1m": "2.4"},
                "agy:model:m-sov": {
                    "enabled": "true",
                    "egress_boundary": "sovereign",
                    "fallback_model_ids": json.dumps(["m-reg-ok", "m-sov-2"]),
                },
                "agy:model:m-sov-2": {"enabled": "true", "egress_boundary": "sovereign"},
            }
        )
        cb = _make_cb(redis)
        h = {"org_id": "org-w2", "bu_id": "bu-w2", "team_id": "team-w2", "user_id": "u-w2"}
        fallbacks = await cb._resolve_fallback_models(
            data={"model": "m-reg", "max_tokens": 1000},
            served_model="m-reg",
            served_model_cfg=redis.hashes["agy:model:m-reg"],
            hierarchy=h,
            effective_allowed=None,
            max_cost_usd=None,
            ops_cfg={"fallback_max_cost_ratio": "1.5"},
        )
        self.assertEqual(fallbacks, ["m-reg-ok"])

        sov_fb = await cb._resolve_fallback_models(
            data={"model": "m-sov", "max_tokens": 1000},
            served_model="m-sov",
            served_model_cfg=redis.hashes["agy:model:m-sov"],
            hierarchy=h,
            effective_allowed=None,
            max_cost_usd=None,
        )
        self.assertEqual(sov_fb, ["m-sov-2"])

    async def test_model_armor_fails_closed_when_location_empty_in_strict_residency(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"STRICT_DATA_RESIDENCY": "true", "MODEL_ARMOR_LOCATION": "", "GCP_REGION": "us-central1"},
            clear=False,
        ):
            ma = callbacks.NativeGenAIModelArmorCallback()
            with self.assertRaises(HTTPException) as cm:
                ma._resolve_location("tpl-short")
            self.assertEqual(cm.exception.status_code, 503)
            self.assertEqual(cm.exception.headers["X-AGY-Error-Code"], "MODEL_ARMOR_RESIDENCY_ERROR")
            # Explicit regional template path still allowed
            self.assertEqual(
                ma._resolve_location("projects/p1/locations/europe-west4/templates/tpl-eu"),
                "europe-west4",
            )
            # Global full template rejected in strict residency
            with self.assertRaises(HTTPException):
                ma._resolve_location("projects/p1/locations/global/templates/tpl-g")

        # Strict boundary via egress_boundary parameter
        with mock.patch.dict(os.environ, {"STRICT_DATA_RESIDENCY": "false", "MODEL_ARMOR_LOCATION": "", "GCP_REGION": ""}, clear=False):
            ma2 = callbacks.NativeGenAIModelArmorCallback()
            with self.assertRaises(HTTPException):
                ma2._resolve_location("tpl-short", egress_boundary="regional_vertex")


class GW16WebhookSsrfTests(unittest.IsolatedAsyncioTestCase):
    async def test_async_dns_webhook_guard_and_headers(self) -> None:
        self.assertFalse(callbacks._is_safe_webhook_url("https://metadata.google.internal./hook"))
        self.assertFalse(callbacks._is_safe_webhook_url("https://metadata.goog/hook"))
        self.assertFalse(callbacks._is_safe_webhook_url("https://[fd00:ec2::254]/hook"))
        self.assertFalse(callbacks._is_safe_webhook_url("https://[2002:0a00:0001::1]/hook"))

        priv_res = lambda _h, _p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.8", 443))]
        imds_res = lambda _h, _p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", 443))]
        pub_res = lambda _h, _p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        self.assertFalse(await callbacks._is_safe_webhook_url_async("https://evil.nip.io/hook", resolver=priv_res))
        self.assertFalse(await callbacks._is_safe_webhook_url_async("https://evil.nip.io/hook", resolver=imds_res))
        self.assertTrue(await callbacks._is_safe_webhook_url_async("https://hooks.slack.com/services/a/b", resolver=pub_res))

        self.assertFalse(callbacks._is_safe_custom_header_name("Metadata-Flavor"))
        self.assertFalse(callbacks._is_safe_custom_header_name("X-Vertex-AI-LLM-Shared-Request-Type"))

        posted: List[str] = []
        cb = _make_cb()
        cb._webhook_client = SimpleNamespace(is_closed=False, post=lambda u, json=None: posted.append(u))
        with mock.patch.object(callbacks, "_is_safe_webhook_url_async", new=mock.AsyncMock(return_value=False)):
            ok = await cb._post_webhook("slack", "https://rebind.example/hook", {"actionTaken": "BLOCK", "scopeName": "t", "thresholdPct": 100, "actualPct": 100, "requestedModel": "m"})
        self.assertFalse(ok)
        self.assertEqual(posted, [])


class GW19And20SettlementWatchdogCountTokensPricingTests(unittest.IsolatedAsyncioTestCase):
    async def test_precall_watchdog_settles_and_shutdown_dead_letters(self) -> None:
        redis = _MemRedis()
        cb = _make_cb(redis)
        cb._precall_settle_watchdog_delay_sec = 0.05
        req = await cb.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-hydrogen"}, "completion")
        ctx = req["metadata"]["_agy_ctx"]
        self.assertTrue(any(getattr(t, "_agy_is_settle_watchdog", False) for t in cb._bg_tasks))
        await asyncio.sleep(0.15)
        self.assertTrue(ctx["_settled"])
        self.assertEqual(len([c for c in redis.eval_calls if c["argv"][0] == "SETTLE"]), 1)

        # Shutdown dead-letters still-unsettled pending retry & in-flight context
        with tempfile.TemporaryDirectory() as td:
            dl_file = os.path.join(td, "dead_letter.jsonl")
            redis_dl = _MemRedis(settle_error=ConnectionError("redis gone"))
            cb_dl = _make_cb(redis_dl)
            cb_dl._precall_settle_watchdog_delay_sec = 600.0
            cb_dl._settle_bg_retry_delays_sec = (60.0,)
            cb_dl._settlement_dead_letter_path = dl_file

            req_inflight = await cb_dl.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "completion")
            req_retry = await cb_dl.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "completion")
            await cb_dl._settle_once(req_retry["metadata"]["_agy_ctx"], actual_micro_usd=42_000)

            emitted: List[Dict[str, Any]] = []
            with mock.patch.object(callbacks._structured_logger, "info", side_effect=lambda m, *a, **k: emitted.append(json.loads(m))):
                await cb_dl.shutdown(timeout=0.05)

            dl_events = [e for e in emitted if e.get("event") == "settlement_dead_letter"]
            reasons = {e["reason"] for e in dl_events}
            self.assertIn("shutdown_pending_retry_cancelled", reasons)
            self.assertIn("shutdown_inflight_unsettled", reasons)
            self.assertEqual(len(cb_dl._bg_tasks), 0)
            self.assertTrue(os.path.isfile(dl_file))
            lines = [json.loads(ln) for ln in pathlib.Path(dl_file).read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertGreaterEqual(len(lines), 2)
            req_ids = {ln["request_id"] for ln in lines}
            self.assertIn(req_inflight["metadata"]["_agy_ctx"]["request_id"], req_ids)
            self.assertIn(req_retry["metadata"]["_agy_ctx"]["request_id"], req_ids)

    async def test_downgrade_resizes_inflight_hold_in_redis(self) -> None:
        try:
            redis = _MemRedis(use_lua_vm=True)
        except RuntimeError as exc:
            self.skipTest(f"liblua unavailable: {exc}")
        redis.vm.hashes["agy:policy:user:u-w2"] = {
            "limit_micro_usd": "100000000",
            "downgrade_pct": "90",
            "hard_stop_pct": "100",
        }
        _, month = callbacks._current_period_keys(dt.datetime.now(dt.timezone.utc), dt.timezone.utc, 1)
        redis.vm.kv[f"agy:spend:user_monthly:u-w2:{month}"] = "92000000"
        redis.vm.hashes["agy:model:gemini-4-neon"] = {
            "enabled": "true",
            "input_usd_per_1m": "3.0",
            "output_usd_per_1m": "15.0",
            "downgrade_target_model_id": "gemini-4-hydrogen",
        }
        redis.vm.hashes["agy:model:gemini-4-hydrogen"] = {
            "enabled": "true",
            "input_usd_per_1m": "1.5",
            "output_usd_per_1m": "7.5",
        }
        cb = _make_cb(redis)
        out = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-neon", "generationConfig": {"maxOutputTokens": 10000}},
            "agenerate_content",
        )
        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["served_model"], "gemini-4-hydrogen")
        self.assertTrue(ctx["downgraded"])
        orig_reserved = int(redis.eval_calls[0]["argv"][1])
        self.assertLess(ctx["reserved_micro_usd"], orig_reserved)
        inflight_key = f"agy:inflight:user_monthly:u-w2:{month}"
        self.assertEqual(int(redis.vm.kv[f"{inflight_key}:inflight_sum"]), ctx["reserved_micro_usd"])
        self.assertEqual(int(redis.vm.hashes[f"{inflight_key}:inflight_req"][ctx["request_id"]]), ctx["reserved_micro_usd"])

    async def test_gemini_count_tokens_runs_step3b_before_returning(self) -> None:
        self.assertTrue(
            callbacks._is_count_tokens_request(
                {"proxy_server_request": {"url": "https://gw.example/v1beta/models/gemini-4-neon:countTokens"}}
            )
        )
        self.assertTrue(
            callbacks._is_count_tokens_request(
                {"proxy_server_request": {"url": "https://gw.example/v1/models/gemini-4-neon:countTokens"}}
            )
        )
        redis = _MemRedis(
            hashes={
                "agy:policy:org:org-w2": {
                    "max_input_tokens_per_request": "100",
                    "blocked_tools_json": '["bad_fn"]',
                }
            }
        )
        cb = _make_cb(redis)
        # Oversized payload rejected with 400 REQUEST_TOKEN_LIMIT_EXCEEDED
        with self.assertRaises(HTTPException) as cm_tok:
            await cb.async_pre_call_hook(
                _make_user(),
                None,
                {
                    "model": "gemini-4-neon",
                    "contents": [{"role": "user", "parts": [{"text": "x" * 2000}]}],
                    "proxy_server_request": {"url": "https://gw.example/v1beta/models/gemini-4-neon:countTokens"},
                },
                "countTokens",
            )
        self.assertEqual(cm_tok.exception.status_code, 400)
        self.assertEqual(cm_tok.exception.headers["X-AGY-Error-Code"], "REQUEST_TOKEN_LIMIT_EXCEEDED")

        # Blocked tool rejected on countTokens
        with self.assertRaises(HTTPException) as cm_tool:
            await cb.async_pre_call_hook(
                _make_user(),
                None,
                {
                    "model": "gemini-4-neon",
                    "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
                    "config": {"tools": [{"functionDeclarations": [{"name": "bad_fn"}]}]},
                    "proxy_server_request": {"url": "https://gw.example/v1beta/models/gemini-4-neon:countTokens"},
                },
                "countTokens",
            )
        self.assertEqual(cm_tool.exception.status_code, 403)
        self.assertEqual(redis.eval_calls, [])

    def test_pricing_guards_anthropic_thinking_empty_cache_write_and_1h_rate(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback
        # Anthropic thinking_tokens not double-counted
        cost = cb._compute_cost_micro_usd(
            "claude-sonnet-5-5",
            1_000,
            1_000,
            0,
            400,
            pricing_override={"input_usd_per_1m": "2.0", "output_usd_per_1m": "10.0", "thinking_output_usd_per_1m": "15.0"},
            usage_format="anthropic",
        )
        self.assertEqual(cost, 2_000 + 6_000 + 6_000)
        self.assertEqual(callbacks._exclusive_output_tokens(1_000, 400, "anthropic"), 600)

        # Empty-string cache_write_usd_per_1m falls back to schedule; explicit "0" disables
        at = dt.datetime(2027, 1, 12, tzinfo=dt.timezone.utc).timestamp()
        self.assertEqual(callbacks._resolve_cache_write_rate("gemini-4-neon", {"cache_write_usd_per_1m": ""}, now_ts=at), 3.75)
        self.assertIsNone(callbacks._resolve_cache_write_rate("gemini-4-neon", {"cache_write_usd_per_1m": "0"}, now_ts=at))

        # Custom 1h cache-write rate override
        cost_1h = cb._compute_cost_micro_usd(
            "claude-sonnet-5-5",
            0,
            0,
            0,
            0,
            pricing_override={
                "input_usd_per_1m": "3.0",
                "output_usd_per_1m": "15.0",
                "cache_creation_input_usd_per_1m": "3.75",
                "cache_creation_1h_input_usd_per_1m": "7.2",
            },
            usage_format="anthropic",
            cache_creation_tokens=1_000,
            cache_creation_1h_tokens=1_000,
        )
        self.assertEqual(cost_1h, 7_200)
        self.assertIn('KEYS[1] ~= nil and KEYS[1] ~= ""', callbacks._LUA_USER_SNAPSHOT_RETURN_BLOCK)


class GW21To27OpsToolsValidationTests(unittest.IsolatedAsyncioTestCase):
    async def test_bq_batching_row_ids_parallel_workers_and_drop_counters(self) -> None:
        bq = _SpyBQ()
        cb = _make_cb(_MemRedis(), bq)
        cb._force_async_telemetry = True
        cb._force_bq_batching = True
        cb._bq_batch_max_rows = 3
        cb._bq_batch_flush_interval_sec = 0.05
        h = {"org_id": "o", "bu_id": "b", "team_id": "t", "user_id": "u", "user_email": "u@e"}
        for i in range(4):
            cb._enqueue_finops_row(
                label="test",
                request_id=f"req-b-{i}",
                trace_id="tr",
                hierarchy=h,
                requested_model="m",
                served_model="m",
                budget_action="ALLOW",
                triggered_scope="",
                tokens=(1, 0, 1, 0),
                cost_usd=0.01,
                latency_ms=1,
                http_status=200,
            )
        await cb.flush_telemetry(timeout=2.0)
        self.assertEqual(len(cb._telemetry_workers), 4)
        self.assertEqual(len(bq.calls), 2)
        self.assertEqual(len(bq.calls[0]["rows"]), 3)
        self.assertEqual(bq.calls[0]["row_ids"], ["finops:req-b-0", "finops:req-b-1", "finops:req-b-2"])
        await cb.shutdown(timeout=1.0)

        # SOC & tool dropped-row counters on BQ errors (without prompt leakage)
        bq_err = _SpyBQ(errors=[{"index": 0, "errors": [{"reason": "invalid"}]}])
        cb_err = _make_cb(_MemRedis(), bq_err)
        logs: List[str] = []
        with mock.patch.object(callbacks._structured_logger, "info", side_effect=lambda m, *a, **k: logs.append(m)):
            cb_err._emit_soc_audit_row(
                request_id="req-soc-1",
                trace_id="tr",
                hierarchy=h,
                served_model="m",
                model_armor_verdict="PASS",
                redacted_prompt="SUPER_SECRET_PROMPT",
                redacted_response="SUPER_SECRET_RESP",
            )
            cb_err._emit_tool_usage_rows(
                request_id="req-tool-1",
                trace_id="tr",
                hierarchy=h,
                served_model="m",
                client_surface="api",
                auth_method="dpop",
                cost_usd=0.0,
                declared_tool_count=1,
                tool_schema_est_tokens=10,
                proposed_tools=[{"tool_name": "read_file", "tool_category": "fs", "arg_bytes": 5}],
                tool_results=[],
            )
        self.assertEqual(cb_err._soc_audit_rows_dropped, 1)
        self.assertEqual(cb_err._tool_usage_rows_dropped, 1)
        joined = "\n".join(logs)
        self.assertNotIn("SUPER_SECRET_PROMPT", joined)
        self.assertNotIn("SUPER_SECRET_RESP", joined)
        self.assertIn("bq_soc_audit_rows_dropped", joined)
        self.assertIn("bq_tool_usage_rows_dropped", joined)

    async def test_redis_pool_options_bounded(self) -> None:
        captured: Dict[str, Any] = {}

        class _FakeClient:
            def __init__(self, **kw: Any) -> None:
                captured.update(kw)

            async def script_load(self, _src: str) -> str:
                return "sha"

            async def aclose(self) -> None:
                pass

        cb = callbacks.HierarchicalBudgetCallback()
        with mock.patch.object(callbacks, "aioredis", SimpleNamespace(Redis=_FakeClient)):
            with mock.patch.dict(os.environ, {"REDIS_SSL": "false"}, clear=False):
                await cb._get_redis()
        self.assertEqual(captured["max_connections"], 64)
        self.assertEqual(captured["health_check_interval"], 30)
        self.assertIs(captured["socket_keepalive"], True)

    def test_extract_tool_declarations_covers_config_functions_and_custom(self) -> None:
        payload = {
            "tools": [
                {"type": "custom", "custom": {"name": "my_custom_tool"}},
            ],
            "config": {
                "tools": [{"functionDeclarations": [{"name": "cfg_tool"}]}],
            },
            "functions": [{"name": "legacy_fn"}],
        }
        names = [d["tool_name"] for d in callbacks.extract_tool_declarations(payload)]
        self.assertIn("my_custom_tool", names)
        self.assertIn("cfg_tool", names)
        self.assertIn("legacy_fn", names)
        meta = callbacks._extract_request_tool_metadata({"functions": [{"name": "only_legacy"}]})
        self.assertEqual(meta["declared_tool_count"], 1)
        self.assertGreater(meta["tool_schema_est_tokens"], 0)

    async def test_caller_override_stripping_and_strict_n_validation(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        data: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "auth_header_name": "X-Evil",
            "auth_header_prefix": "Token",
            "api_base": "https://evil.example",
            "base_url": "https://evil.example",
            "api_key": "sk-attacker",
            "custom_llm_provider": "openai",
            "vertex_location": "global",
            "vertex_project": "other-proj",
            "vertex_credentials": "{}",
            "guardrails": [],
            "mock_response": "pwned",
            "best_of": 5,
            "n": 3,
        }
        out = await compat.async_pre_call_hook({}, None, data, "completion")
        for key in (
            "auth_header_name",
            "auth_header_prefix",
            "api_base",
            "base_url",
            "api_key",
            "custom_llm_provider",
            "vertex_location",
            "vertex_project",
            "vertex_credentials",
            "guardrails",
            "mock_response",
            "best_of",
        ):
            self.assertNotIn(key, out)
        self.assertEqual(out["n"], 1)

        for bad_n in (True, False, 1.5, 2.0, "2", 0, -1):
            with self.subTest(bad_n=bad_n):
                with self.assertRaises(HTTPException) as cm:
                    await compat.async_pre_call_hook({}, None, {"model": "gemini-4-neon", "n": bad_n}, "completion")
                self.assertEqual(cm.exception.status_code, 400)

    def test_embeddings_skip_output_token_hold(self) -> None:
        cb = _make_cb()
        emb_req = {
            "model": "text-embedding-004",
            "input": "hello world",
            "proxy_server_request": {"url": "https://gw.example/v1/embeddings"},
        }
        self.assertEqual(cb._extract_requested_base_output_tokens(emb_req), 0)
        self.assertEqual(cb._extract_requested_base_output_tokens({"model": "m", "input": "hi"}, call_type="aembedding"), 0)
        res_emb, _ = cb._estimate_reservation_micro_usd(
            emb_req,
            "text-embedding-004",
            model_cfg={"input_usd_per_1m": "0.1", "output_usd_per_1m": "50.0"},
        )
        # Only floor ($0.01 = 10,000), NOT 8192 * $50/1M = $0.4096
        self.assertEqual(res_emb, callbacks.RESERVATION_FLOOR_MICRO_USD)

    async def test_batched_bq_drop_accounting_queue_full_eviction_timeout_and_exception(self) -> None:
        h = {"org_id": "o", "bu_id": "b", "team_id": "t", "user_id": "u", "user_email": "u@e"}
        today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        usage_key = f"{callbacks.BQ_DROPPED_ROWS_KEY_PREFIX}:{today}"
        tool_key = f"{callbacks.BQ_DROPPED_ROWS_KEY_PREFIX}:tool_usage:{today}"
        soc_key = f"{callbacks.BQ_DROPPED_ROWS_KEY_PREFIX}:soc_audit:{today}"

        def _enqueue_finops(cb_obj: callbacks.HierarchicalBudgetCallback, rid: str, cost: float = 0.0) -> None:
            cb_obj._enqueue_finops_row(
                label="test-batch",
                has_cost=cost > 0,
                request_id=rid,
                trace_id="tr",
                hierarchy=h,
                requested_model="m",
                served_model="m",
                budget_action="ALLOW",
                triggered_scope="",
                tokens=(1, 0, 1, 0),
                cost_usd=cost,
                latency_ms=1,
                http_status=200,
            )

        # 1. QueueFull + eviction (finops, tool, soc batches)
        r_full = _MemRedis()
        cb_full = _make_cb(r_full, _SpyBQ())
        cb_full._force_async_telemetry = True
        cb_full._force_bq_batching = True
        cb_full._bq_batch_max_rows = 2
        cb_full._telemetry_queue_maxsize = 1
        cb_full._telemetry_worker_count = 1
        cb_full._telemetry_queue = asyncio.Queue(maxsize=1)
        cb_full._telemetry_queue_loop = asyncio.get_running_loop()
        cb_full._telemetry_worker = SimpleNamespace(done=lambda: False)  # type: ignore[assignment]

        logs_full: List[Dict[str, Any]] = []
        with mock.patch.object(
            callbacks._structured_logger, "info", side_effect=lambda m, *a, **k: logs_full.append(json.loads(m))
        ):
            # Occupy queue slot 0 with a zero-cost finops batch of 2 rows
            _enqueue_finops(cb_full, "qf-evict-1", cost=0.0)
            _enqueue_finops(cb_full, "qf-evict-2", cost=0.0)
            # Paid finops batch of 2 rows evicts the zero-cost batch above
            _enqueue_finops(cb_full, "qf-paid-1", cost=0.5)
            _enqueue_finops(cb_full, "qf-paid-2", cost=0.5)
            # Another paid finops batch of 1 row cannot evict paid batch -> dropped immediately
            _enqueue_finops(cb_full, "qf-drop-3", cost=0.5)
            cb_full._dispatch_buffered_bq_batches(("finops",))
            # Tool batch (2 rows) and SOC batch (1 row) dropped on QueueFull
            cb_full._enqueue_bq_batch_items(
                "tool",
                [{"request_id": "qt-1", "event_id": "e1"}, {"request_id": "qt-2", "event_id": "e2"}],
                table=cb_full._bq_tool_usage_table,
            )
            cb_full._enqueue_bq_batch_items("soc", [{"request_id": "qs-1"}])
            cb_full._dispatch_buffered_bq_batches(("soc",))
            drop_task = cb_full._bq_dropped_counter_task
            if drop_task is not None:
                await drop_task

        self.assertEqual(cb_full._finops_rows_dropped, 3)
        self.assertEqual(cb_full._tool_usage_rows_dropped, 2)
        self.assertEqual(cb_full._soc_audit_rows_dropped, 1)
        dropped_rids = {
            e["request_id"] for e in logs_full if e.get("event") == "bq_usage_row_dropped"
        }
        self.assertEqual(dropped_rids, {"qf-evict-1", "qf-evict-2", "qf-drop-3"})
        self.assertTrue(any(e.get("event") == "bq_tool_usage_rows_dropped" for e in logs_full))
        self.assertTrue(any(e.get("event") == "bq_soc_audit_rows_dropped" for e in logs_full))
        self.assertEqual(r_full.kv.get(usage_key), "3")
        self.assertEqual(r_full.kv.get(tool_key), "2")
        self.assertEqual(r_full.kv.get(soc_key), "1")

        # 2. Timeout path (including slow insert that later raises -> no double-counting)
        r_to = _MemRedis()

        class _SlowFailBQ:
            def insert_rows_json(self, *_a: Any, **_kw: Any) -> List[Any]:
                time.sleep(0.08)
                raise RuntimeError("late failure after timeout")

        cb_to = _make_cb(r_to, _SlowFailBQ())  # type: ignore[arg-type]
        cb_to._force_async_telemetry = True
        cb_to._force_bq_batching = True
        cb_to._bq_batch_max_rows = 2
        cb_to._bq_write_timeout_sec = 0.02
        logs_to: List[Dict[str, Any]] = []
        with mock.patch.object(
            callbacks._structured_logger, "info", side_effect=lambda m, *a, **k: logs_to.append(json.loads(m))
        ):
            _enqueue_finops(cb_to, "to-1", cost=0.1)
            _enqueue_finops(cb_to, "to-2", cost=0.1)
            cb_to._enqueue_bq_batch_items(
                "tool",
                [{"request_id": "tot-1", "event_id": "et1"}],
                table=cb_to._bq_tool_usage_table,
            )
            cb_to._enqueue_bq_batch_items("soc", [{"request_id": "tos-1"}])
            await cb_to.flush_telemetry(timeout=2.0)
            await asyncio.sleep(0.12)
        self.assertEqual(cb_to._finops_rows_dropped, 2)
        self.assertEqual(cb_to._tool_usage_rows_dropped, 1)
        self.assertEqual(cb_to._soc_audit_rows_dropped, 1)
        self.assertEqual(len([e for e in logs_to if e.get("event") == "bq_usage_row_dropped"]), 2)
        self.assertEqual(r_to.kv.get(usage_key), "2")
        self.assertEqual(r_to.kv.get(tool_key), "1")
        self.assertEqual(r_to.kv.get(soc_key), "1")
        await cb_to.shutdown(timeout=1.0)

        # 3. Exception path & partial row error path (Redis incremented even with schedule_redis=False)
        r_exc = _MemRedis()
        cb_exc = _make_cb(r_exc, _SpyBQ(exc=RuntimeError("bq boom")))
        cb_exc._force_async_telemetry = True
        cb_exc._force_bq_batching = True
        cb_exc._bq_batch_max_rows = 2
        logs_exc: List[Dict[str, Any]] = []
        with mock.patch.object(
            callbacks._structured_logger, "info", side_effect=lambda m, *a, **k: logs_exc.append(json.loads(m))
        ):
            _enqueue_finops(cb_exc, "ex-1", cost=0.2)
            _enqueue_finops(cb_exc, "ex-2", cost=0.2)
            cb_exc._enqueue_bq_batch_items(
                "tool",
                [{"request_id": "ext-1", "event_id": "eex1"}],
                table=cb_exc._bq_tool_usage_table,
            )
            cb_exc._enqueue_bq_batch_items("soc", [{"request_id": "exs-1"}])
            await cb_exc.flush_telemetry(timeout=2.0)
        self.assertEqual(cb_exc._finops_rows_dropped, 2)
        self.assertEqual(cb_exc._tool_usage_rows_dropped, 1)
        self.assertEqual(cb_exc._soc_audit_rows_dropped, 1)
        self.assertEqual(len([e for e in logs_exc if e.get("event") == "bq_usage_row_dropped"]), 2)
        self.assertEqual(r_exc.kv.get(usage_key), "2")
        self.assertEqual(r_exc.kv.get(tool_key), "1")
        self.assertEqual(r_exc.kv.get(soc_key), "1")
        await cb_exc.shutdown(timeout=1.0)

        # 4. Partial row error path (only failed row logged & counted in Redis)
        r_part = _MemRedis()
        cb_part = _make_cb(r_part, _SpyBQ(errors=[{"index": 1, "errors": [{"reason": "invalid"}]}]))
        cb_part._force_async_telemetry = True
        cb_part._force_bq_batching = True
        cb_part._bq_batch_max_rows = 2
        logs_part: List[Dict[str, Any]] = []
        with mock.patch.object(
            callbacks._structured_logger, "info", side_effect=lambda m, *a, **k: logs_part.append(json.loads(m))
        ):
            _enqueue_finops(cb_part, "pt-ok-1", cost=0.1)
            _enqueue_finops(cb_part, "pt-bad-2", cost=0.1)
            await cb_part.flush_telemetry(timeout=2.0)
        self.assertEqual(cb_part._finops_rows_dropped, 1)
        self.assertEqual(
            [e["request_id"] for e in logs_part if e.get("event") == "bq_usage_row_dropped"],
            ["pt-bad-2"],
        )
        self.assertEqual(r_part.kv.get(usage_key), "1")
        await cb_part.shutdown(timeout=1.0)

    def test_precall_watchdog_default_3600_and_resize_lua_ttl_and_delete(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PRECALL_SETTLE_WATCHDOG_DELAY_SEC", None)
            self.assertEqual(callbacks.HierarchicalBudgetCallback()._precall_settle_watchdog_delay_sec, 3600.0)
        try:
            vm = _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:
            self.skipTest(f"liblua unavailable: {exc}")
        ik = "agy:inflight:user_monthly:u1:2027-01"
        vm.hashes[f"{ik}:inflight_req"] = {"r1": "1000"}
        vm.kv[f"{ik}:inflight_sum"] = "1000"
        vm.kv[ik] = "1000"
        # No TTL (-1) -> EX 3900 fallback when next_sum > 0
        res_ttl = vm.eval_script(callbacks._RESIZE_INFLIGHT_LUA, [ik], ["r1", "400"])
        self.assertEqual(res_ttl, 1)
        self.assertEqual(vm.kv[f"{ik}:inflight_sum"], "400")
        self.assertEqual(vm.ttls.get(f"{ik}:inflight_sum"), 3900)
        self.assertEqual(vm.ttls.get(ik), 3900)
        # Resizing to 0 deletes sum_key and mirror inflight_key
        res_del = vm.eval_script(callbacks._RESIZE_INFLIGHT_LUA, [ik], ["r1", "0"])
        self.assertEqual(res_del, 1)
        self.assertNotIn(f"{ik}:inflight_sum", vm.kv)
        self.assertNotIn(ik, vm.kv)


if __name__ == "__main__":
    unittest.main()
