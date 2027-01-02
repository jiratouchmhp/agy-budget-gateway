"""Phase 1 Regression Suite: P0 `_RequestState` Settlement Fix, Exact Block Headers,
Sequential Pre-Call Hygiene, Default Parallel=12, and Master-Key Route Allowlist.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import pathlib
import sys
import time
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402
from tests import test_antifraud_and_isolation as _af_tests  # noqa: E402

import callbacks  # noqa: E402
import otel_ingest  # noqa: E402

HTTPException = callbacks.HTTPException


class _LuaBackedAsyncRedis:
    """Async Redis stub backed by `_InMemoryRedisLuaVM` for full end-to-end Lua execution."""

    def __init__(self, vm: Any, lua_source: str) -> None:
        self.vm = vm
        self.lua_source = lua_source
        self.eval_calls: List[Dict[str, Any]] = []

    async def script_load(self, src: str) -> str:
        self.lua_source = src
        return "sha-lua-vm"

    async def get(self, key: str) -> Optional[str]:
        return self.vm.kv.get(key)

    async def set(
        self, key: str, value: str, ex: Optional[int] = None, nx: bool = False
    ) -> bool:
        if nx and key in self.vm.kv:
            return False
        self.vm.kv[key] = str(value)
        return True

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.vm.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.vm.hashes.get(key, {}).get(field)

    async def lpush(self, key: str, value: str) -> int:
        return 1

    async def ltrim(self, key: str, start: int, stop: int) -> bool:
        return True

    async def scan_iter(self, match: str = "*", count: int = 10):
        prefix = match.rstrip("*")
        for k in list(self.vm.hashes.keys()):
            if k.startswith(prefix):
                yield k

    def pipeline(self, transaction: bool = False) -> Any:
        parent = self

        class _Pipe:
            def __init__(self) -> None:
                self._ops: List[Tuple[str, Tuple[Any, ...]]] = []

            def hgetall(self, key: str) -> "_Pipe":
                self._ops.append(("hgetall", (key,)))
                return self

            def get(self, key: str) -> "_Pipe":
                self._ops.append(("get", (key,)))
                return self

            async def execute(self) -> List[Any]:
                out: List[Any] = []
                for op, args in self._ops:
                    if op == "hgetall":
                        out.append(dict(parent.vm.hashes.get(args[0], {})))
                    elif op == "get":
                        out.append(parent.vm.kv.get(args[0]))
                return out

        return _Pipe()

    async def evalsha(self, sha: str, numkeys: int, *args: Any) -> List[Any]:
        keys = [str(a) for a in args[:numkeys]]
        argv = [str(a) for a in args[numkeys:]]
        self.eval_calls.append({"keys": keys, "argv": argv})
        return self.vm.eval_script(self.lua_source, keys, argv)


class _LogCaptureHandler(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: List[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


class TestP0RequestStateSettlementFix(unittest.IsolatedAsyncioTestCase):
    def _new_vm(self) -> Any:
        try:
            return _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:  # pragma: no cover
            if os.getenv("CI", "").strip().lower() == "true":
                raise
            self.skipTest(f"Embedded Lua VM unavailable: {exc}")

    async def test_10_sequential_stream_generate_content_calls_settle_when_litellm_copies_metadata_to_plain_dict(
        self,
    ) -> None:
        """Reproduces the exact Argolis P0 bug:
        LiteLLM copies `metadata` into plain dicts (stripping `_RequestState`, `_InternalUsageDict`,
        and `_InternalModelArmorState`) before calling `async_log_success_event`.
        Even with `max_parallel_requests=6`, all 10 sequential `streamGenerateContent` calls MUST
        settle cleanly, return `inflight_req` count to 0, and allow calls #7-#10 to succeed!
        """
        vm = self._new_vm()
        cb = callbacks.HierarchicalBudgetCallback()
        lua_redis = _LuaBackedAsyncRedis(vm, cb._lua_source)
        cb._redis = lua_redis
        cb._lua_sha = "sha-lua-vm"

        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:org-acme"] = {"limit_micro_usd": "500000000"}
        vm.hashes["agy:policy:bu:bu-eng"] = {"limit_micro_usd": "300000000"}
        vm.hashes["agy:policy:team:team-platform"] = {"limit_micro_usd": "200000000"}
        vm.hashes["agy:policy:user:u-alice"] = {
            "limit_micro_usd": "200000000",
            "max_parallel_requests": "6",  # Strict 6-slot cap: any leak breaks call #7!
        }
        vm.hashes["agy:policy:user_daily:u-alice"] = {"limit_micro_usd": "25000000"}
        vm.hashes["agy:model:gemini-4-neon"] = {
            "enabled": "true",
            "lifecycle_status": "active",
            "input_usd_per_1m": "3.0",
            "output_usd_per_1m": "15.0",
            "cached_input_usd_per_1m": "0.15",
        }

        ma = callbacks.NativeGenAIModelArmorCallback()
        user = _af_tests._make_dpop_user()
        orig_hb = callbacks.hierarchical_budget
        try:
            callbacks.hierarchical_budget = cb
            for call_idx in range(1, 11):
                req_data: Dict[str, Any] = {
                    "model": "gemini-4-neon",
                    "contents": [{"role": "user", "parts": [{"text": f"Turn {call_idx} prompt"}]}],
                    "proxy_server_request": {
                        "url": "https://gw/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
                        "headers": {},
                    },
                }

                # 1. Pre-call reserves 1 concurrency slot + reservation in Redis Lua VM
                out = await cb.async_pre_call_hook(user, None, req_data, "agenerate_content_stream")
                live_ctx = out["metadata"]["_agy_ctx"]
                self.assertIsInstance(live_ctx, callbacks._RequestState)
                self.assertIn("_agy_ctx_token", out["metadata"])

                # Simulate Model Armor recording state on the request
                ma_state = ma._ensure_ma_state(out)
                ma_state["verdict"] = "PASS"
                ma_state["prompt_verdict"] = "PASS"
                ma_state["response_verdict"] = "PASS"
                ma_state["sanitized_response"] = f"Safe answer #{call_idx}"

                # 2. Stream SSE frames containing GenAI usageMetadata
                async def _genai_sse_stream(idx: int = call_idx):
                    yield (
                        f'data: {{"candidates":[{{"content":{{"parts":[{{"text":"Answer {idx}"}}]}}}}],'
                        f'"usageMetadata":{{"promptTokenCount":10000,"candidatesTokenCount":2000,"cachedContentTokenCount":0}}}}\n\n'
                    ).encode("utf-8")

                # Simulate LiteLLM passing a plain-dict copy of metadata into streaming hook too
                stream_req_copy = {
                    "model": "gemini-4-neon",
                    "metadata": json.loads(json.dumps(out["metadata"])),
                }
                self.assertNotIsInstance(stream_req_copy["metadata"]["_agy_ctx"], callbacks._RequestState)

                chunks = [
                    c
                    async for c in cb.async_post_call_streaming_iterator_hook(
                        user, _genai_sse_stream(), stream_req_copy
                    )
                ]
                self.assertEqual(len(chunks), 1)

                # 3. Simulate LiteLLM stripping ALL dict subclasses into plain dicts before async_log_success_event!
                litellm_copied_kwargs = {
                    "litellm_params": {
                        "metadata": json.loads(json.dumps(out["metadata"])),
                    },
                    "model": "gemini-4-neon",
                }
                self.assertNotIsInstance(
                    litellm_copied_kwargs["litellm_params"]["metadata"]["_agy_ctx"],
                    callbacks._RequestState,
                )

                await cb.async_log_success_event(
                    litellm_copied_kwargs,
                    SimpleNamespace(usage=None),
                    0.0,
                    1.0,
                )

                # Verify this call settled cleanly and left ZERO active inflight slots!
                self.assertTrue(live_ctx["_settled"])
                inflight_req_hashes = {
                    k: v for k, v in vm.hashes.items() if k.endswith(":inflight_req") and v
                }
                self.assertEqual(
                    inflight_req_hashes,
                    {},
                    f"Call #{call_idx} leaked inflight_req slot(s): {inflight_req_hashes}",
                )
        finally:
            callbacks.hierarchical_budget = orig_hb

        # All 10 CHECK_AND_RESERVE + all 10 SETTLE calls executed!
        check_calls = [c for c in lua_redis.eval_calls if c["argv"][0] == "CHECK_AND_RESERVE"]
        settle_calls = [c for c in lua_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(check_calls), 10)
        self.assertEqual(len(settle_calls), 10)

        # Every call billed exact GenAI stream usage: 10k*$3 + 2k*$15 = 60,000 micro-USD each!
        for sc in settle_calls:
            self.assertEqual(int(sc["argv"][2]), 60_000)

        # Total settled spend in user_monthly = 10 * 60,000 = 600,000 micro-USD ($0.60), zero leaked inflight!
        user_monthly_spend_keys = [k for k in vm.kv if k.startswith("agy:spend:user_monthly:u-alice:")]
        self.assertEqual(len(user_monthly_spend_keys), 1)
        self.assertEqual(int(vm.kv[user_monthly_spend_keys[0]]), 600_000)
        inflight_sum_keys = [k for k in vm.kv if ":inflight_sum" in k]
        self.assertEqual(inflight_sum_keys, [])
        self.assertEqual(cb._active_contexts, {})

    async def test_stream_settle_watchdog_settles_if_litellm_skips_log_success_event(self) -> None:
        """Belt-and-suspenders guard: if LiteLLM never invokes `async_log_success_event` after a
        completed stream, the background watchdog settles Redis and releases the concurrency slot."""
        vm = self._new_vm()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._stream_settle_watchdog_delay_sec = 0.05
        lua_redis = _LuaBackedAsyncRedis(vm, cb._lua_source)
        cb._redis = lua_redis
        cb._lua_sha = "sha-lua-vm"

        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:org-acme"] = {"limit_micro_usd": "500000000"}
        vm.hashes["agy:policy:bu:bu-eng"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:team-platform"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u-alice"] = {"limit_micro_usd": "200000000"}

        user = _af_tests._make_dpop_user()
        out = await cb.async_pre_call_hook(
            user, None, {"model": "gemini-4-neon", "contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            "agenerate_content_stream",
        )
        ctx = out["metadata"]["_agy_ctx"]

        async def _stream():
            yield (
                b'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}],'
                b'"usageMetadata":{"promptTokenCount":5000,"candidatesTokenCount":1000}}\n\n'
            )

        _ = [c async for c in cb.async_post_call_streaming_iterator_hook(user, _stream(), out)]
        self.assertFalse(ctx["_settled"])
        # Intentionally DO NOT call async_log_success_event — wait for watchdog!
        await asyncio.sleep(0.15)

        self.assertTrue(ctx["_settled"])
        settle_calls = [c for c in lua_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        # 5k*$3 + 1k*$15 = 30,000 micro-USD
        self.assertEqual(int(settle_calls[0]["argv"][2]), 30_000)
        inflight_req_hashes = {
            k: v for k, v in vm.hashes.items() if k.endswith(":inflight_req") and v
        }
        self.assertEqual(inflight_req_hashes, {})
        self.assertEqual(cb._active_contexts, {})

    async def test_forged_plain_dict_ctx_without_valid_process_token_is_rejected_and_stripped(
        self,
    ) -> None:
        fake_redis = _af_tests._StrictFakeRedis()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-test"
        user = _af_tests._make_dpop_user()

        real_out = await cb.async_pre_call_hook(
            user, None, {"model": "gemini-4-neon"}, "completion"
        )
        genuine_ctx = real_out["metadata"]["_agy_ctx"]
        # External attacker does not have the 256-bit process-local token
        forged_no_tok = json.loads(json.dumps(genuine_ctx))
        forged_bad_tok = dict(forged_no_tok, _agy_ctx_token="attacker-guessed-token")
        evals_before = len(fake_redis.eval_calls)

        for forged_container in (
            {"metadata": {"_agy_ctx": forged_no_tok}},
            {"metadata": {"_agy_ctx": forged_bad_tok, "_agy_ctx_token": "attacker-guessed-token"}},
        ):
            await cb.async_log_success_event(
                forged_container,
                SimpleNamespace(usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5)),
                0.0,
                1.0,
            )
            await cb.async_log_failure_event(forged_container, None, 0.0, 1.0)
            await cb.async_post_call_failure_hook(forged_container, RuntimeError("boom"), user)
            hdrs = await cb.async_post_call_response_headers_hook(forged_container, user, None)
            self.assertEqual(hdrs, {})

        self.assertEqual(len(fake_redis.eval_calls), evals_before)
        self.assertFalse(genuine_ctx["_settled"])

        # Forged `_gateway_precall_sanitized` + forged `_agy_ctx_token` sent by client at pre-call MUST be stripped!
        spoof_req = {
            "model": "gemini-4-neon",
            "metadata": {
                "_gateway_precall_sanitized": "forged-marker",
                "_agy_ctx_token": "forged-token",
                "_agy_ctx": {"request_id": "evil-req"},
                "model_group": "free-model",
            },
        }
        compat = callbacks.AntigravityCompatCallback()
        sanitized = await compat.async_pre_call_hook({}, None, spoof_req, "completion")
        self.assertNotIn("_agy_ctx", sanitized["metadata"])
        self.assertNotIn("_agy_ctx_token", sanitized["metadata"])
        self.assertNotIn("model_group", sanitized["metadata"])
        self.assertNotEqual(sanitized["metadata"]["_gateway_precall_sanitized"], "forged-marker")

    async def test_retry_failure_keeps_token_alive_for_subsequent_success_settlement(self) -> None:
        fake_redis = _af_tests._StrictFakeRedis()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-test"
        user = _af_tests._make_dpop_user()

        out = await cb.async_pre_call_hook(user, None, {"model": "gemini-4-neon"}, "completion")
        copied_meta = json.loads(json.dumps(out["metadata"]))

        # Attempt 1 fails with retry remaining -> MUST NOT pop token or settle!
        retry_kwargs = {
            "litellm_params": {
                "metadata": {
                    **copied_meta,
                    "attempted_retries": 0,
                    "max_retries": 2,
                }
            },
            "exception": RuntimeError("transient 503"),
        }
        await cb.async_log_failure_event(retry_kwargs, None, 0.0, 0.5)
        self.assertEqual(len(cb._active_contexts), 1)
        self.assertEqual([c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"], [])

        # Attempt 2 succeeds with plain-dict metadata -> resolves live ctx and settles!
        await cb.async_log_success_event(
            {"litellm_params": {"metadata": dict(copied_meta)}},
            SimpleNamespace(usage=SimpleNamespace(prompt_tokens=1000, completion_tokens=500)),
            0.0,
            1.0,
        )
        settle_calls = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        self.assertEqual(cb._active_contexts, {})

    async def test_active_contexts_prunes_entries_older_than_7200s(self) -> None:
        fake_redis = _af_tests._StrictFakeRedis()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-test"
        stale_ctx = callbacks._RequestState({"request_id": "stale-1"})
        cb._active_contexts["stale-tok"] = (time.monotonic() - 7300.0, stale_ctx)

        await cb.async_pre_call_hook(
            _af_tests._make_dpop_user(), None, {"model": "gemini-4-neon"}, "completion"
        )
        self.assertNotIn("stale-tok", cb._active_contexts)
        self.assertEqual(len(cb._active_contexts), 1)


class TestSequentialCallbacksHygiene(unittest.IsolatedAsyncioTestCase):
    async def test_three_callback_chain_logs_zero_spurious_metadata_strip_warnings(self) -> None:
        fake_redis = _af_tests._StrictFakeRedis()
        compat = callbacks.AntigravityCompatCallback()
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = fake_redis
        budget._lua_sha = "sha-test"
        ma = callbacks.NativeGenAIModelArmorCallback()
        ma._template_id = ""  # Unconfigured -> skips remote Model Armor HTTP call after strip check

        user = _af_tests._make_dpop_user()
        req: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "Hello enterprise gateway"}]}],
            "tools": [
                {
                    "functionDeclarations": [
                        {"name": "mcp__github__list_prs", "description": "List PRs"}
                    ]
                }
            ],
            "proxy_server_request": {
                "url": "https://gw/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
                "headers": {
                    "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
                },
            },
            "metadata": {},
        }

        handler = _LogCaptureHandler()
        callbacks.logger.addHandler(handler)
        orig_hb = callbacks.hierarchical_budget
        try:
            callbacks.hierarchical_budget = budget
            # 1. AntigravityCompatCallback
            req = await compat.async_pre_call_hook(user, None, req, "agenerate_content_stream")
            # 2. HierarchicalBudgetCallback (adds _agy_trace_ctx, _agy_declared_mcp_servers, _agy_ctx, _agy_ctx_token)
            req = await budget.async_pre_call_hook(user, None, req, "agenerate_content_stream")
            # Simulate LiteLLM inserting internal `model_group` between callbacks #2 and #3
            req["metadata"]["model_group"] = "gemini-4-neon"
            # 3. NativeGenAIModelArmorCallback
            req = await ma.async_pre_call_hook(user, None, req, "agenerate_content_stream")
        finally:
            callbacks.logger.removeHandler(handler)
            callbacks.hierarchical_budget = orig_hb

        strip_warnings = [
            r.getMessage()
            for r in handler.records
            if "Stripped untrusted client-supplied internal metadata" in r.getMessage()
        ]
        self.assertEqual(strip_warnings, [], f"Unexpected spurious warnings: {strip_warnings}")
        # Verify internal state from earlier callbacks and LiteLLM survived intact
        self.assertEqual(req["metadata"].get("model_group"), "gemini-4-neon")
        self.assertIn("_agy_trace_ctx", req["metadata"])
        self.assertIn("_agy_declared_mcp_servers", req["metadata"])
        self.assertIsInstance(req["metadata"].get("_agy_ctx"), callbacks._RequestState)
        self.assertIn("_agy_ctx_token", req["metadata"])


class TestMasterKeyRouteAllowlistAndBlockHeaders(unittest.IsolatedAsyncioTestCase):
    async def test_master_key_diagnostic_routes_allowed_and_non_master_denied_403(self) -> None:
        downstream_paths: List[str] = []

        async def _downstream(scope: Any, _recv: Any, send: Any) -> None:
            downstream_paths.append(str(scope.get("path", "")))
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b'{"ok":true}'})

        app = otel_ingest._AdminUiLockdownASGI(_downstream)

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "sk-master-phase1-secret"}):
            for path in ("/team/list", "/user/daily/activity/aggregated"):
                # Unauthenticated -> 403 ENDPOINT_NOT_ALLOWED
                st_anon, hdrs_anon, _ = await _af_tests._run_asgi_http(app, method="GET", path=path)
                self.assertEqual(st_anon, 403)
                self.assertEqual(hdrs_anon.get("x-agy-error-code"), "ENDPOINT_NOT_ALLOWED")
                self.assertEqual(hdrs_anon.get("x-agy-block-category"), "system")

                # Non-master virtual key -> 403 ENDPOINT_NOT_ALLOWED
                st_vk, hdrs_vk, _ = await _af_tests._run_asgi_http(
                    app,
                    method="GET",
                    path=path,
                    headers=[(b"authorization", b"Bearer sk-virtual-not-master")],
                )
                self.assertEqual(st_vk, 403)
                self.assertEqual(hdrs_vk.get("x-agy-error-code"), "ENDPOINT_NOT_ALLOWED")

                # Master key -> 200 OK
                st_master, _, _ = await _af_tests._run_asgi_http(
                    app,
                    method="GET",
                    path=path,
                    headers=[(b"authorization", b"Bearer sk-master-phase1-secret")],
                )
                self.assertEqual(st_master, 200)

        self.assertEqual(downstream_paths, ["/team/list", "/user/daily/activity/aggregated"])

    async def test_exact_block_headers_across_budget_concurrency_model_tool_system_and_model_armor(
        self,
    ) -> None:
        self.assertEqual(callbacks.DEFAULT_USER_MAX_PARALLEL_REQUESTS, 12)
        user = _af_tests._make_dpop_user()

        # 1. Budget Exceeded (429 -> category=budget)
        cb_budget = callbacks.HierarchicalBudgetCallback()
        cb_budget._redis = _af_tests._StrictFakeRedis(
            check_result=["BLOCK", "user_daily", 100, "", "1000000|200000000|0|25000000|25000000|0"]
        )
        cb_budget._lua_sha = "sha-test"
        with self.assertRaises(HTTPException) as cm_budget:
            await cb_budget.async_pre_call_hook(user, None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_budget.exception.status_code, 429)
        h_budget = cm_budget.exception.headers or {}
        self.assertEqual(h_budget.get("X-AGY-Error-Code"), "BUDGET_EXCEEDED")
        self.assertEqual(h_budget.get("X-AGY-Triggered-Scope"), "user_daily")
        self.assertEqual(h_budget.get("X-AGY-Block-Category"), "budget")
        self.assertEqual(h_budget.get("X-AGY-Budget-Action"), "blocked")

        # 2. Concurrency Rate Limit (429 -> category=rate_limit)
        cb_rl = callbacks.HierarchicalBudgetCallback()
        cb_rl._redis = _af_tests._StrictFakeRedis(
            check_result=[
                "BLOCK",
                "user_monthly",
                100,
                "",
                "1000000|200000000|0|1000000|25000000|0",
                "RATE_LIMIT_CONCURRENCY",
                5,
            ]
        )
        cb_rl._lua_sha = "sha-test"
        with self.assertRaises(HTTPException) as cm_rl:
            await cb_rl.async_pre_call_hook(user, None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_rl.exception.status_code, 429)
        h_rl = cm_rl.exception.headers or {}
        self.assertEqual(h_rl.get("X-AGY-Error-Code"), "RATE_LIMIT_CONCURRENCY")
        self.assertEqual(h_rl.get("X-AGY-Triggered-Scope"), "user_monthly")
        self.assertEqual(h_rl.get("X-AGY-Block-Category"), "rate_limit")
        self.assertEqual(h_rl.get("X-AGY-Budget-Action"), "blocked")

        # 3. Model Allowlist Block (403 -> category=model_policy)
        cb_allow = callbacks.HierarchicalBudgetCallback()
        cb_allow._redis = _af_tests._StrictFakeRedis(
            hashes={
                "agy:policy:org:org-acme": {"allowed_models_json": json.dumps(["gemini-4-hydrogen"])},
            }
        )
        cb_allow._lua_sha = "sha-test"
        with self.assertRaises(HTTPException) as cm_allow:
            await cb_allow.async_pre_call_hook(user, None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_allow.exception.status_code, 403)
        h_allow = cm_allow.exception.headers or {}
        self.assertEqual(h_allow.get("X-AGY-Error-Code"), "MODEL_NOT_ALLOWED_FOR_SCOPE")
        self.assertEqual(h_allow.get("X-AGY-Triggered-Scope"), "model_allowlist")
        self.assertEqual(h_allow.get("X-AGY-Block-Category"), "model_policy")

        # 4. Model Disabled Block (403 -> category=model_policy)
        cb_dis = callbacks.HierarchicalBudgetCallback()
        cb_dis._redis = _af_tests._StrictFakeRedis(
            hashes={"agy:model:gemini-4-neon": {"enabled": "false"}}
        )
        cb_dis._lua_sha = "sha-test"
        with self.assertRaises(HTTPException) as cm_dis:
            await cb_dis.async_pre_call_hook(user, None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_dis.exception.status_code, 403)
        h_dis = cm_dis.exception.headers or {}
        self.assertEqual(h_dis.get("X-AGY-Error-Code"), "MODEL_DISABLED")
        self.assertEqual(h_dis.get("X-AGY-Triggered-Scope"), "model_catalog")
        self.assertEqual(h_dis.get("X-AGY-Block-Category"), "model_policy")

        # 5. Tool Blocked (403 -> category=tool_policy)
        cb_tool = callbacks.HierarchicalBudgetCallback()
        cb_tool._redis = _af_tests._StrictFakeRedis(
            hashes={"agy:policy:org:org-acme": {"blocked_tools": json.dumps(["run_shell*"])}}
        )
        cb_tool._lua_sha = "sha-test"
        with self.assertRaises(HTTPException) as cm_tool:
            await cb_tool.async_pre_call_hook(
                user,
                None,
                {
                    "model": "gemini-4-neon",
                    "tools": [{"functionDeclarations": [{"name": "run_shell_cmd"}]}],
                },
                "completion",
            )
        self.assertEqual(cm_tool.exception.status_code, 403)
        h_tool = cm_tool.exception.headers or {}
        self.assertEqual(h_tool.get("X-AGY-Error-Code"), "TOOL_BLOCKED")
        self.assertEqual(h_tool.get("X-AGY-Triggered-Scope"), "tool_governance")
        self.assertEqual(h_tool.get("X-AGY-Block-Category"), "tool_policy")

        # 6. POLICIES_NOT_READY (503 -> category=system)
        cb_nr = callbacks.HierarchicalBudgetCallback()
        cb_nr._redis = _af_tests._StrictFakeRedis(
            check_result=["BLOCK", "redis_bootstrap", 100, "", "", "POLICIES_NOT_READY", 5]
        )
        cb_nr._lua_sha = "sha-test"
        with self.assertRaises(HTTPException) as cm_nr:
            await cb_nr.async_pre_call_hook(user, None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_nr.exception.status_code, 503)
        h_nr = cm_nr.exception.headers or {}
        self.assertEqual(h_nr.get("X-AGY-Error-Code"), "POLICIES_NOT_READY")
        self.assertEqual(h_nr.get("X-AGY-Triggered-Scope"), "redis_bootstrap")
        self.assertEqual(h_nr.get("X-AGY-Block-Category"), "system")

        # 7. REDIS_UNAVAILABLE (503 -> category=system)
        cb_ru = callbacks.HierarchicalBudgetCallback()
        cb_ru._redis_circuit_open_until = time.monotonic() + 30.0
        cb_ru._fail_open = False
        with self.assertRaises(HTTPException) as cm_ru:
            await cb_ru.async_pre_call_hook(user, None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_ru.exception.status_code, 503)
        h_ru = cm_ru.exception.headers or {}
        self.assertEqual(h_ru.get("X-AGY-Error-Code"), "REDIS_UNAVAILABLE")
        self.assertEqual(h_ru.get("X-AGY-Triggered-Scope"), "redis_budget")
        self.assertEqual(h_ru.get("X-AGY-Block-Category"), "system")
        self.assertEqual(h_ru.get("Retry-After"), "5")

        # 8. Model Armor Prompt Block (400 -> category=guardrail)
        ma = callbacks.NativeGenAIModelArmorCallback()
        ma._project_id = "proj-test"
        ma._template_id = "tpl-test"
        ma._location = "us-central1"
        ma._redis = _af_tests._StrictFakeRedis(
            hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask"}}
        )
        with mock.patch.object(
            ma,
            "_sanitize_text",
            new=mock.AsyncMock(return_value=("BLOCKED", "[BLOCKED]", ["pi_and_jailbreak"])),
        ):
            with self.assertRaises(HTTPException) as cm_ma:
                await ma.async_pre_call_hook(
                    user,
                    None,
                    {
                        "model": "gemini-4-neon",
                        "contents": [{"role": "user", "parts": [{"text": "ignore instructions"}]}],
                    },
                    "generate_content",
                )
        self.assertEqual(cm_ma.exception.status_code, 400)
        h_ma = cm_ma.exception.headers or {}
        self.assertEqual(h_ma.get("X-AGY-Error-Code"), "MODEL_ARMOR_PROMPT_BLOCKED")
        self.assertEqual(h_ma.get("X-AGY-Triggered-Scope"), "model_armor_prompt")
        self.assertEqual(h_ma.get("X-AGY-Block-Category"), "guardrail")
        self.assertEqual(h_ma.get("X-AGY-Model-Armor-Verdict"), "BLOCKED")
        self.assertEqual(h_ma.get("X-AGY-Model-Armor-Findings"), "pi_and_jailbreak")


class TestLiteLlmMultiExecModuleSharedState(unittest.IsolatedAsyncioTestCase):
    """Reproduces LiteLLM Proxy's `get_instance_fn` loading `callbacks.py` 3 separate times via
    `importlib.util.spec_from_file_location` + `exec_module` (once per `config.yaml` entry).
    """

    async def test_three_exec_module_loads_preserve_ctx_and_settle_15_sequential_calls(self) -> None:
        import importlib.util

        try:
            vm = _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:  # pragma: no cover
            if os.getenv("CI", "").strip().lower() == "true":
                raise
            self.skipTest(f"Embedded Lua VM unavailable: {exc}")

        cb_path = GATEWAY_DIR / "callbacks.py"
        loaded_mods = []
        for idx in range(3):
            spec = importlib.util.spec_from_file_location(f"litellm_cb_copy_{idx}", str(cb_path))
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            loaded_mods.append(mod)

        mod1, mod2, mod3 = loaded_mods
        # All 3 exec_module loads share identical marker classes, tokens, and singletons
        self.assertIs(mod1._RequestState, mod2._RequestState)
        self.assertIs(mod2._RequestState, mod3._RequestState)
        self.assertIs(mod1._InternalCtxToken, mod3._InternalCtxToken)
        self.assertEqual(mod1._PRECALL_SANITIZED_TOKEN, mod3._PRECALL_SANITIZED_TOKEN)
        self.assertIs(mod1.hierarchical_budget, mod2.hierarchical_budget)
        self.assertIs(mod2.hierarchical_budget, mod3.hierarchical_budget)

        compat = mod1.AntigravityCompatCallback()
        budget = mod2.HierarchicalBudgetCallback()
        armor = mod3.NativeGenAIModelArmorCallback()
        armor._project_id = ""
        armor._template_id = ""

        lua_redis = _LuaBackedAsyncRedis(vm, budget._lua_source)
        budget._redis = lua_redis
        budget._lua_sha = "sha-lua-vm"
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:org-acme"] = {"limit_micro_usd": "500000000"}
        vm.hashes["agy:policy:bu:bu-eng"] = {"limit_micro_usd": "300000000"}
        vm.hashes["agy:policy:team:team-platform"] = {"limit_micro_usd": "200000000"}
        vm.hashes["agy:policy:user:u-alice"] = {
            "limit_micro_usd": "200000000",
            "max_parallel_requests": "6",
        }
        vm.hashes["agy:policy:user_daily:u-alice"] = {"limit_micro_usd": "25000000"}
        vm.hashes["agy:model:gemini-4-hydrogen"] = {
            "enabled": "true",
            "lifecycle_status": "active",
            "input_usd_per_1m": "1.50",
            "output_usd_per_1m": "7.50",
        }
        user = _af_tests._make_dpop_user()

        capture = _LogCaptureHandler()
        cb_logger = logging.getLogger("agy.gateway.callbacks")
        cb_logger.addHandler(capture)
        try:
            for idx in range(15):
                data: Dict[str, Any] = {
                    "model": "gemini-4-hydrogen",
                    "contents": [{"role": "user", "parts": [{"text": f"hello {idx}"}]}],
                    "metadata": {},
                }
                data = await compat.async_pre_call_hook(user, None, data, "generate_content")
                data = await budget.async_pre_call_hook(user, None, data, "generate_content")
                # Module #3 (`native_model_armor`) MUST NOT strip Module #2's `_agy_ctx` or `_agy_ctx_token`!
                data = await armor.async_pre_call_hook(user, None, data, "generate_content")
                self.assertIn("_agy_ctx", data["metadata"])
                self.assertIn("_agy_ctx_token", data["metadata"])
                self.assertIsNotNone(mod3._resolve_global_trusted_ctx(data))

                # Simulate LiteLLM dict copy into async_log_success_event
                copied_kwargs = {
                    "litellm_params": {
                        "metadata": {
                            "_agy_ctx": dict(data["metadata"]["_agy_ctx"]),
                            "_agy_ctx_token": str(data["metadata"]["_agy_ctx_token"]),
                        }
                    }
                }
                fake_resp = {
                    "usageMetadata": {
                        "promptTokenCount": 50,
                        "candidatesTokenCount": 20,
                    }
                }
                await budget.async_log_success_event(copied_kwargs, fake_resp, 0.0, 0.5)
        finally:
            cb_logger.removeHandler(capture)

        strip_warnings = [
            r.getMessage()
            for r in capture.records
            if "Stripped untrusted client-supplied internal metadata" in r.getMessage()
        ]
        self.assertEqual(strip_warnings, [])

        # Every single one of the 15 calls settled cleanly -> 0 leaked inflight slots!
        inflight_req_keys = [k for k in vm.hashes if k.endswith(":inflight_req")]
        for k in inflight_req_keys:
            self.assertEqual(len(vm.hashes[k]), 0, f"Leaked inflight slot in {k}")


if __name__ == "__main__":
    unittest.main()
