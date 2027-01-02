"""Unit tests for Release 1 (Money and safety) changes in `gateway/callbacks.py`.

Covers M1, M2, M3, M4, M5, M6, M9, M10, S1, S2, S3, A13, and C2 integration.
Works with both local stdlib dependency stubs and real FastAPI/Starlette in CI.
"""

from __future__ import annotations

import asyncio
import base64
import copy
import datetime as dt
import json
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402


def _make_user(
    user_id: str = "u-alice",
    email: str = "alice@corp.example",
    team_id: str = "team-platform",
    bu_id: str = "bu-eng",
    org_id: str = "org-acme",
) -> SimpleNamespace:
    return SimpleNamespace(
        api_key="dpop-test-r1",
        user_id=user_id,
        user_email=email,
        team_id=team_id,
        org_id=org_id,
        metadata={
            "org_id": org_id,
            "bu_id": bu_id,
            "team_id": team_id,
            "user_id": user_id,
            "user_email": email,
            "auth_method": "citizen_dpop",
            "auth_phase": "citizen_dpop",
        },
    )


class _R1FakeRedis:
    """Minimal async Redis stub supporting hashes, kv, incrby, ttl, expire, and evalsha."""

    def __init__(
        self,
        *,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        kv: Optional[Dict[str, str]] = None,
        check_result: Optional[List[Any]] = None,
    ) -> None:
        self.hashes: Dict[str, Dict[str, str]] = {
            k: dict(v) for k, v in (hashes or {}).items()
        }
        self.kv: Dict[str, str] = dict(kv or {})
        self.ttls: Dict[str, int] = {}
        self.check_result: List[Any] = list(check_result or ["ALLOW", "", 10, ""])
        self.eval_calls: List[Dict[str, Any]] = []

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def get(self, key: str) -> Optional[str]:
        return self.kv.get(key)

    async def set(self, key: str, value: Any, ex: Optional[int] = None, nx: bool = False) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = str(value)
        if ex is not None:
            self.ttls[key] = int(ex)
        return True

    async def incrby(self, key: str, amount: int) -> int:
        new_val = int(self.kv.get(key, "0")) + int(amount)
        self.kv[key] = str(new_val)
        return new_val

    async def incr(self, key: str) -> int:
        return await self.incrby(key, 1)

    async def ttl(self, key: str) -> int:
        if key not in self.kv:
            return -2
        return self.ttls.get(key, -1)

    async def expire(self, key: str, seconds: int) -> int:
        self.ttls[key] = int(seconds)
        return 1

    async def exists(self, key: str) -> int:
        return 1 if (key in self.kv or key in self.hashes) else 0

    async def keys(self, pattern: str = "*") -> List[str]:
        prefix = pattern[:-1] if pattern.endswith("*") else pattern
        all_keys = set(self.hashes.keys()) | set(self.kv.keys())
        return sorted(k for k in all_keys if k.startswith(prefix))

    async def evalsha(self, sha: str, numkeys: int, *args: Any) -> List[Any]:
        keys = list(args[:numkeys])
        argv = [str(a) for a in args[numkeys:]]
        self.eval_calls.append({"sha": sha, "keys": keys, "argv": argv})
        if argv and argv[0] == "SETTLE":
            return ["OK"]
        return list(self.check_result)

    async def script_load(self, _source: str) -> str:
        return "fake-sha-r1"

    def pipeline(self, transaction: bool = False) -> "_R1FakePipeline":
        return _R1FakePipeline(self)


class _R1FakePipeline:
    def __init__(self, redis: _R1FakeRedis) -> None:
        self._redis = redis
        self._ops: List[Any] = []

    def hgetall(self, key: str) -> "_R1FakePipeline":
        self._ops.append(("hgetall", key))
        return self

    def exists(self, key: str) -> "_R1FakePipeline":
        self._ops.append(("exists", key))
        return self

    def get(self, key: str) -> "_R1FakePipeline":
        self._ops.append(("get", key))
        return self

    def incr(self, key: str) -> "_R1FakePipeline":
        self._ops.append(("incr", key))
        return self

    def expire(self, key: str, seconds: int) -> "_R1FakePipeline":
        self._ops.append(("expire", key, seconds))
        return self

    async def execute(self) -> List[Any]:
        out: List[Any] = []
        for op in self._ops:
            name = op[0]
            if name == "hgetall":
                out.append(await self._redis.hgetall(op[1]))
            elif name == "exists":
                out.append(await self._redis.exists(op[1]))
            elif name == "get":
                out.append(await self._redis.get(op[1]))
            elif name == "incr":
                out.append(await self._redis.incr(op[1]))
            elif name == "expire":
                out.append(await self._redis.expire(op[1], op[2]))
        return out


class _FakeBQ:
    def __init__(self, errors_seq: Optional[List[Any]] = None) -> None:
        self.rows: List[Dict[str, Any]] = []
        self.inserts: List[Dict[str, Any]] = []
        self._errors_seq = list(errors_seq or [])

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]], **_kw: Any) -> List[Any]:
        copied = [dict(r) for r in rows]
        self.inserts.append({"table": table, "rows": copied})
        if self._errors_seq:
            err = self._errors_seq.pop(0)
            if err:
                return err
        self.rows.extend(copied)
        return []


def _make_budget_cb(redis: _R1FakeRedis, bq: Optional[_FakeBQ] = None) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = redis
    cb._lua_sha = "fake-sha-r1"
    cb._settle_retry_base_delay_sec = 0.0
    if bq is not None:
        cb._bq_client = bq
        cb._bq_finops_table = "demo.ag_finops.inference_usage_events"
    return cb


def _epoch(iso_str: str) -> float:
    return dt.datetime.fromisoformat(iso_str.replace("Z", "+00:00")).timestamp()


class TestM1M2M3M5BudgetAndRouting(unittest.IsolatedAsyncioTestCase):
    async def test_m1_marks_antigravity_claude_in_deployment_hook(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        messages = [
            {"role": "system", "content": "You are a helpful coding assistant."},
            {"role": "user", "content": "Explain this file."},
            {"role": "assistant", "content": "Sure."},
            {"role": "user", "content": "Now fix line 10."},
        ]
        kwargs = {
            "model": "vertex_ai/claude-opus-5-5",
            "messages": copy.deepcopy(messages),
            "litellm_params": {
                "proxy_server_request": {
                    "url": "https://gw.example/v1beta/models/claude-opus-5-5:streamGenerateContent?alt=sse"
                }
            },
        }
        adapted = await compat.async_pre_call_deployment_hook(kwargs, "agenerate_content")
        self.assertIsNotNone(adapted)
        assert adapted is not None
        self.assertEqual(
            adapted["cache_control_injection_points"],
            [
                {"location": "message", "index": 0, "control": {"type": "ephemeral"}},
                {"location": "message", "index": 3, "control": {"type": "ephemeral"}},
            ],
        )
        self.assertNotIn("cache_control_injection_points", kwargs)

        # Already marked by caller -> do not overwrite or inject duplicate points
        marked = copy.deepcopy(kwargs)
        marked["messages"][0]["cache_control"] = {"type": "ephemeral"}
        adapted_marked = await compat.async_pre_call_deployment_hook(marked, "agenerate_content")
        self.assertNotIn("cache_control_injection_points", adapted_marked or {})

        # Non-Gemini route -> untouched by M1
        chat_kw = copy.deepcopy(kwargs)
        chat_kw["litellm_params"]["proxy_server_request"]["url"] = "https://gw.example/v1/chat/completions"
        adapted_chat = await compat.async_pre_call_deployment_hook(chat_kw, "acompletion")
        self.assertNotIn("cache_control_injection_points", adapted_chat or {})

        # Gemini target -> never injects Claude cache marks
        gem_kw = copy.deepcopy(kwargs)
        gem_kw["model"] = "vertex_ai/gemini-4-neon"
        adapted_gem = await compat.async_pre_call_deployment_hook(gem_kw, "agenerate_content")
        self.assertIsNone(adapted_gem)

    def test_m2_chat_id_key_and_large_max_output_treated_as_omitted(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback
        self.assertEqual(callbacks._chat_id({"labels": {"trajectory_id": "traj-abc_123"}}), "traj-abc_123")
        self.assertEqual(callbacks._chat_id({}), "")
        self.assertIsNone(
            cb._cache_share_redis_key({"user_id": "u-1", "chat_id": "traj-1"}, "vertex_ai/gemini-4-neon")
        )
        self.assertEqual(
            cb._cache_share_redis_key(
                {"user_id": "u-1", "chat_id": "traj-1", "prompt_prefix_hash": "deadbeef01234567"},
                "vertex_ai/gemini-4-neon",
            ),
            "agy:cache_share:u-1:traj-1:gemini-4-neon:deadbeef01234567",
        )
        self.assertEqual(
            cb._cache_share_redis_key(
                {"user_id": "u-1", "chat_id": "traj-1", "prompt_prefix_hash": "deadbeef01234567"},
                "claude-opus-5-5",
            ),
            "agy:cache_share:u-1:traj-1:claude-opus-5-5:deadbeef01234567",
        )
        self.assertEqual(cb._extract_requested_base_output_tokens({"generationConfig": {"maxOutputTokens": 65536}}), 32768)
        self.assertEqual(cb._extract_requested_base_output_tokens({"generationConfig": {"maxOutputTokens": 32768}}), 32768)
        self.assertEqual(cb._extract_requested_base_output_tokens({"generationConfig": {"maxOutputTokens": 4096}}), 4096)
        self.assertEqual(cb._extract_requested_base_output_tokens({}), 8192)

    async def test_m2_cached_share_discounts_hold_and_resets_on_downgrade(self) -> None:
        long_prompt = "token " * 10_000  # ~60 KB >= 4 * 4096 bytes
        long_contents = [{"role": "user", "parts": [{"text": long_prompt}]}]
        long_prefix = callbacks._compute_prompt_prefix_hash({"contents": long_contents})
        cache_key = f"agy:cache_share:u-alice:traj-42:gemini-4-neon:{long_prefix}"
        cache_val = json.dumps({"share": 0.9, "cached_tokens": 50_000, "input_tokens": 55_000})
        redis = _R1FakeRedis(
            kv={cache_key: cache_val},
            check_result=["ALLOW", "", 20, ""],
        )
        cb = _make_budget_cb(redis)
        out = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "labels": {"trajectory_id": "traj-42"},
                "generationConfig": {"maxOutputTokens": 65536},
                "contents": long_contents,
            },
            "agenerate_content",
        )
        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["chat_id"], "traj-42")
        self.assertAlmostEqual(ctx["cached_share"], 0.9, places=4)
        held_cached = int(redis.eval_calls[0]["argv"][1])

        # Cold chat (different trajectory_id) holds significantly more
        redis_cold = _R1FakeRedis(check_result=["ALLOW", "", 20, ""])
        cb_cold = _make_budget_cb(redis_cold)
        await cb_cold.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "labels": {"trajectory_id": "traj-cold"},
                "generationConfig": {"maxOutputTokens": 65536},
                "contents": [{"role": "user", "parts": [{"text": long_prompt}]}],
            },
            "agenerate_content",
        )
        held_cold = int(redis_cold.eval_calls[0]["argv"][1])
        self.assertLess(held_cached, held_cold)

        # Short prompt (< 4 * 4096 bytes) skips cache share lookup -> cached_share == 0.0
        short_contents = [{"role": "user", "parts": [{"text": "hello"}]}]
        short_prefix = callbacks._compute_prompt_prefix_hash({"contents": short_contents})
        redis_short = _R1FakeRedis(
            kv={f"agy:cache_share:u-alice:traj-42:gemini-4-neon:{short_prefix}": cache_val}
        )
        cb_short = _make_budget_cb(redis_short)
        out_short = await cb_short.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "labels": {"trajectory_id": "traj-42"},
                "contents": short_contents,
            },
            "agenerate_content",
        )
        self.assertEqual(out_short["metadata"]["_agy_ctx"]["cached_share"], 0.0)

        # Downgraded to gemini-4-hydrogen -> ctx.cached_share resets to 0.0
        redis_dg = _R1FakeRedis(
            kv={cache_key: cache_val},
            check_result=["DOWNGRADE", "user_daily", 92, ""],
        )
        cb_dg = _make_budget_cb(redis_dg)
        out_dg = await cb_dg.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "labels": {"trajectory_id": "traj-42"},
                "contents": [{"role": "user", "parts": [{"text": long_prompt}]}],
            },
            "agenerate_content",
        )
        ctx_dg = out_dg["metadata"]["_agy_ctx"]
        self.assertEqual(ctx_dg["served_model"], "gemini-4-hydrogen")
        self.assertEqual(ctx_dg["cached_share"], 0.0)

    async def test_m3_thinking_budget_and_max_effort_converted_for_gemini(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        for model in ("vertex_ai/gemini-4-hydrogen", "vertex_ai/gemini-4-neon", "vertex_ai/gemini-helium"):
            for budget, expected in ((2048, "LOW"), (8192, "MEDIUM"), (16384, "HIGH"), (32768, "XHIGH")):
                with self.subTest(model=model, budget=budget):
                    kw = {
                        "model": model,
                        "generationConfig": {"thinkingConfig": {"thinkingBudget": budget, "includeThoughts": True}},
                        "reasoning_effort": "max",
                    }
                    adapted = await compat.async_pre_call_deployment_hook(kw, "agenerate_content")
                    self.assertIsNotNone(adapted)
                    assert adapted is not None
                    tc = adapted["generationConfig"]["thinkingConfig"]
                    self.assertNotIn("thinkingBudget", tc)
                    self.assertEqual(tc["thinkingLevel"], expected)
                    self.assertTrue(tc["includeThoughts"])
                    self.assertEqual(adapted["reasoning_effort"], "xhigh")

        # Claude keeps reasoning_effort="max" (LiteLLM 1.116 supports it natively on Claude)
        claude_kw = {
            "model": "vertex_ai/claude-opus-5-5",
            "reasoning_effort": "max",
            "messages": [{"role": "user", "content": "hi"}],
        }
        adapted_claude = await compat.async_pre_call_deployment_hook(claude_kw, "acompletion")
        self.assertEqual((adapted_claude or claude_kw)["reasoning_effort"], "max")

    async def test_m5_per_request_cost_cap_caps_output_and_refuses_only_below_floor(self) -> None:
        redis = _R1FakeRedis(hashes={"agy:policy:org:org-acme": {"max_cost_usd_per_request": "0.10"}})
        cb = _make_budget_cb(redis)
        req = {
            "model": "gemini-4-neon",
            "generationConfig": {"maxOutputTokens": 65536},
            "contents": [{"role": "user", "parts": [{"text": "Say hello"}]}],
        }
        out = await cb.async_pre_call_hook(_make_user(), None, req, "agenerate_content")
        # $0.10 / $15 per 1M out -> ~6,653 tokens (down from 65,536)
        self.assertLess(out["generationConfig"]["maxOutputTokens"], 7000)
        self.assertGreaterEqual(out["generationConfig"]["maxOutputTokens"], callbacks.MIN_DYNAMIC_OUTPUT_CAP_TOKENS)

        # Prompt + 256-token floor on gemini-4-neon ($0.00384 for 256 out) exceeds $0.002 -> 400
        redis_low = _R1FakeRedis(hashes={"agy:policy:org:org-acme": {"max_cost_usd_per_request": "0.002"}})
        cb_low = _make_budget_cb(redis_low)
        with self.assertRaises(HTTPException) as cm:
            await cb_low.async_pre_call_hook(
                _make_user(),
                None,
                {"model": "gemini-4-neon", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
                "agenerate_content",
            )
        self.assertEqual(cm.exception.status_code, 400)
        self.assertIn("REQUEST_COST_LIMIT_EXCEEDED", str(cm.exception.detail))


class TestM4M10M6M9PricingAndSettlement(unittest.IsolatedAsyncioTestCase):
    def test_m4_gemini4_cache_write_schedule_and_overrides(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback
        before = _epoch("2027-01-11T23:59:59Z")
        at = _epoch("2027-01-12T00:00:00Z")

        # Built-in schedule activates on 2027-01-12 UTC
        self.assertIsNone(callbacks._resolve_cache_write_rate("gemini-4-neon", None, now_ts=before))
        self.assertEqual(callbacks._resolve_cache_write_rate("gemini-4-neon", None, now_ts=at), 3.75)
        self.assertEqual(callbacks._resolve_cache_write_rate("gemini-4-hydrogen", None, now_ts=at), 1.875)
        self.assertEqual(callbacks._resolve_cache_write_rate("gemini-helium", None, now_ts=at), 1.875)
        self.assertIsNone(callbacks._resolve_cache_write_rate("gemini-4-carbon", None, now_ts=at))
        self.assertIsNone(callbacks._resolve_cache_write_rate("gemini-4-argon", None, now_ts=at))

        # Override without key or with empty string falls back to built-in; explicit "0" disables it
        legacy_ovr = {"input_usd_per_1m": "3.0", "output_usd_per_1m": "15.0"}
        self.assertEqual(callbacks._resolve_cache_write_rate("gemini-4-neon", legacy_ovr, now_ts=at), 3.75)
        cleared_ovr = {**legacy_ovr, "cache_write_usd_per_1m": "", "cache_write_effective_at": ""}
        self.assertEqual(callbacks._resolve_cache_write_rate("gemini-4-neon", cleared_ovr, now_ts=at), 3.75)
        disabled_ovr = {**legacy_ovr, "cache_write_usd_per_1m": "0", "cache_write_effective_at": ""}
        self.assertIsNone(callbacks._resolve_cache_write_rate("gemini-4-neon", disabled_ovr, now_ts=at))

        # Immediate override (empty effective_at) works before 2027-01-12
        imm_ovr = {**legacy_ovr, "cache_write_usd_per_1m": "4.5", "cache_write_effective_at": ""}
        self.assertEqual(callbacks._resolve_cache_write_rate("gemini-4-neon", imm_ovr, now_ts=before), 4.5)

        # Before 2027-01-12: 10k in (8k cached) on neon -> 2k * 3 + 8k * 0.15 = 7,200 micro-USD
        self.assertEqual(cb._compute_cost_micro_usd("gemini-4-neon", 10_000, 0, 8_000, 0, now_ts=before), 7_200)
        # On 2027-01-12: 10k in >= 4096 (8k cached) -> 2k * 3.75 + 8k * 0.15 = 8,700 micro-USD
        self.assertEqual(cb._compute_cost_micro_usd("gemini-4-neon", 10_000, 0, 8_000, 0, now_ts=at), 8_700)
        # OpenAI format for Gemini also applies cache-write pricing
        self.assertEqual(
            cb._compute_cost_micro_usd("gemini-4-neon", 10_000, 0, 8_000, 0, usage_format="openai", now_ts=at),
            8_700,
        )
        # Below MIN_CACHED_PROMPT_TOKENS (4,096): regular input rate -> 2k * 3 = 6,000 micro-USD
        self.assertEqual(cb._compute_cost_micro_usd("gemini-4-neon", 2_000, 0, 0, 0, now_ts=at), 6_000)
        # Explicit cachedContentCreationTokenCount extracted & priced at write_rate
        det = cb._extract_usage_details(
            {"usageMetadata": {"promptTokenCount": 10_000, "cachedContentTokenCount": 7_000, "cachedContentCreationTokenCount": 2_000, "candidatesTokenCount": 0}}
        )
        self.assertEqual(det["cache_creation_tokens"], 2_000)
        # 1k regular (3k) + 2k write (7.5k) + 7k cached (1.05k) = 11,550 micro-USD
        self.assertEqual(
            cb._compute_cost_micro_usd("gemini-4-neon", 10_000, 0, 7_000, 0, cache_creation_tokens=2_000, now_ts=at),
            11_550,
        )
        # Pre-call hold uses active write rate for non-Claude prompts >= 4096
        self.assertEqual(
            cb._estimate_price_micro_usd({}, "gemini-4-neon", None, 10_000, 0, 0, cached_share=0.5, now_ts=at),
            int(5_000 * 3.75 + 5_000 * 0.15),
        )
        # Effective cache creation tokens helper
        self.assertEqual(
            cb._effective_cache_creation_tokens("gemini-4-neon", 10_000, 8_000, 0, now_ts=at),
            2_000,
        )
        self.assertEqual(
            cb._effective_cache_creation_tokens("gemini-4-neon", 10_000, 8_000, 0, now_ts=before),
            0,
        )

    def test_m10_claude_1h_cache_pricing_and_extraction(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback
        anth_resp = {
            "usage": {
                "input_tokens": 0,
                "output_tokens": 100,
                "cache_read_input_tokens": 0,
                "cache_creation_input_tokens": 50_000,
                "cache_creation": {"ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 50_000},
            }
        }
        det = cb._extract_usage_details(anth_resp)
        self.assertEqual(det["cache_creation_tokens"], 50_000)
        self.assertEqual(det["cache_creation_1h_tokens"], 50_000)
        # claude-opus-5-5: in=4, out=20 -> 50k * (4*2) + 100 * 20 = 402,000 micro-USD ($0.402)
        self.assertEqual(
            cb._compute_cost_micro_usd(
                "claude-opus-5-5",
                det["input_tokens"],
                det["output_tokens"],
                det["cached_tokens"],
                det["thinking_tokens"],
                usage_format=det["usage_format"],
                cache_creation_tokens=det["cache_creation_tokens"],
                cache_creation_1h_tokens=det["cache_creation_1h_tokens"],
            ),
            402_000,
        )

        # OpenAI shape with mixed 5m + 1h and cache_creation_input_tokens=0 (no double-counting)
        oa_resp = {
            "usage": {
                "prompt_tokens": 30_000,
                "completion_tokens": 0,
                "cache_creation_input_tokens": 0,
                "prompt_tokens_details": {
                    "cached_tokens": 0,
                    "cache_creation": {"ephemeral_5m_input_tokens": 10_000, "ephemeral_1h_input_tokens": 20_000},
                },
            }
        }
        oa_det = cb._extract_usage_details(oa_resp)
        self.assertEqual(oa_det["cache_creation_tokens"], 30_000)
        self.assertEqual(oa_det["cache_creation_1h_tokens"], 20_000)
        # 10k * 5 + 20k * 8 = 50k + 160k = 210,000 micro-USD
        self.assertEqual(
            cb._compute_cost_micro_usd(
                "claude-opus-5-5",
                30_000,
                0,
                0,
                0,
                usage_format="openai",
                cache_creation_tokens=30_000,
                cache_creation_1h_tokens=20_000,
            ),
            210_000,
        )

    async def test_m6_web_search_grounding_free_tier_streaming_dedup_and_redaction(self) -> None:
        _, month = callbacks._current_period_keys(dt.datetime.now(dt.timezone.utc), dt.timezone.utc, 1)
        counter_key = f"agy:web_search:org-acme:{month}"
        redis = _R1FakeRedis(kv={counter_key: "4998"})
        bq = _FakeBQ()
        cb = _make_budget_cb(redis, bq)

        # 1. Streaming with repeated chunks (3 unique queries: 4998 -> 5001 -> 1 billable = 14,000 micro-USD)
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "news"}]}]},
            "agenerate_content",
        )

        async def _stream():
            yield b'data: {"candidates":[{"groundingMetadata":{"webSearchQueries":["q1","q2"]}}]}\n\n'
            yield b'data: {"candidates":[{"groundingMetadata":{"webSearchQueries":["q1","q2","q3"]}}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":0}}\n\n'

        async for _ in cb.async_post_call_streaming_iterator_hook(_make_user(), _stream(), req):
            pass
        await cb.async_log_success_event(req, None, 0.0, 1.0)
        settle = [c for c in redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        # Token cost: 100 * 1.5 = 150 micro-USD + 1 billable search * 14,000 = 14,150 micro-USD
        self.assertEqual(int(settle["argv"][2]), 14_150)
        self.assertEqual(redis.kv[counter_key], "5001")
        self.assertEqual(redis.ttls[counter_key], 45 * 86_400)
        self.assertEqual(bq.rows[-1]["web_search_queries"], 3)
        self.assertAlmostEqual(bq.rows[-1]["estimated_usd"], 0.01415, places=6)

        # 2. Non-streaming with turn_off_message_logging redaction + provider_specific_fields shape
        req2 = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-hydrogen", "messages": [{"role": "user", "content": "weather"}]},
            "acompletion",
        )
        raw_resp = {
            "usage": {"prompt_tokens": 100, "completion_tokens": 0},
            "choices": [
                {
                    "message": {
                        "content": "Sunny",
                        "provider_specific_fields": {
                            "vertex_ai_grounding_metadata": [{"webSearchQueries": ["w1", "w2"]}]
                        },
                    }
                }
            ],
        }
        await cb.async_post_call_success_hook(req2, _make_user(), raw_resp)
        await cb.async_log_success_event(req2, "redacted-by-litellm", 0.0, 1.0)
        settle2 = [c for c in redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        # 5001 -> 5003: both billable -> 150 + 28,000 = 28,150 micro-USD
        self.assertEqual(int(settle2["argv"][2]), 28_150)
        self.assertEqual(bq.rows[-1]["web_search_queries"], 2)

        # 3. Free tier (below 5,000): $0 search charge
        redis_free = _R1FakeRedis()
        bq_free = _FakeBQ()
        cb_free = _make_budget_cb(redis_free, bq_free)
        req3 = await cb_free.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "docs"}]}]},
            "agenerate_content",
        )
        await cb_free.async_log_success_event(
            req3,
            {
                "candidates": [{"groundingMetadata": {"webSearchQueries": ["a", "b"]}}],
                "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 0},
            },
            0.0,
            1.0,
        )
        settle3 = [c for c in redis_free.eval_calls if c["argv"][0] == "SETTLE"][-1]
        self.assertEqual(int(settle3["argv"][2]), 150)
        self.assertEqual(bq_free.rows[-1]["web_search_queries"], 2)

    def test_bq_insert_gracefully_drops_missing_r1_columns(self) -> None:
        bq = _FakeBQ(errors_seq=[[{"errors": [{"message": "no such field: web_search_queries"}]}], []])
        cb = _make_budget_cb(_R1FakeRedis(), bq)
        cb._emit_finops_row(
            request_id="r1",
            trace_id="1" * 32,
            hierarchy={"org_id": "o", "bu_id": "b", "team_id": "t", "user_id": "u", "user_email": "u@e"},
            requested_model="gemini-4-neon",
            served_model="gemini-4-neon",
            budget_action="ALLOW",
            triggered_scope="",
            tokens=(10, 0, 5, 0),
            cost_usd=0.001,
            latency_ms=10,
            http_status=200,
            cache_creation_tokens=100,
            web_search_queries=2,
        )
        self.assertEqual(len(bq.inserts), 2)
        self.assertIn("web_search_queries", bq.inserts[0]["rows"][0])
        self.assertNotIn("web_search_queries", bq.inserts[1]["rows"][0])
        self.assertNotIn("cache_creation_tokens", bq.inserts[1]["rows"][0])

    async def test_m9_client_cancel_before_first_word_books_prompt_cost(self) -> None:
        contents = [{"role": "user", "parts": [{"text": "word " * 8_000}]}]
        prefix_hash = callbacks._compute_prompt_prefix_hash({"contents": contents})
        redis = _R1FakeRedis(
            kv={
                f"agy:cache_share:u-alice:traj-9:claude-opus-5-5:{prefix_hash}": json.dumps(
                    {"share": 0.5, "cached_tokens": 50_000, "input_tokens": 100_000}
                )
            }
        )
        bq = _FakeBQ()
        cb = _make_budget_cb(redis, bq)
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "claude-opus-5-5",
                "labels": {"trajectory_id": "traj-9"},
                "contents": contents,
            },
            "agenerate_content",
        )
        ctx = req["metadata"]["_agy_ctx"]
        ctx["_forwarded_upstream"] = True
        self.assertTrue(ctx["_prompt_is_contents"])
        self.assertNotIn("contents", ctx)
        prompt_est = ctx["prompt_est_input_tokens"]
        expected = cb._estimate_price_micro_usd(
            {"contents": []}, "claude-opus-5-5", None, prompt_est, 0, 0, cached_share=0.5
        )
        await cb.async_post_call_failure_hook(req, asyncio.CancelledError("stop"), _make_user())
        settle = [c for c in redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        self.assertEqual(int(settle["argv"][2]), expected)
        self.assertEqual(bq.rows[-1]["http_status"], 499)
        self.assertEqual(bq.rows[-1]["error_code"], "CLIENT_DISCONNECTED")
        self.assertAlmostEqual(bq.rows[-1]["estimated_usd"], expected / 1_000_000, places=6)

        # Capped at reserved_micro_usd
        redis_cap = _R1FakeRedis()
        bq_cap = _FakeBQ()
        cb_cap = _make_budget_cb(redis_cap, bq_cap)
        req_cap = await cb_cap.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "claude-opus-5-5",
                "contents": [{"role": "user", "parts": [{"text": "word " * 8_000}]}],
            },
            "agenerate_content",
        )
        req_cap["metadata"]["_agy_ctx"]["_forwarded_upstream"] = True
        req_cap["metadata"]["_agy_ctx"]["reserved_micro_usd"] = 1_234
        req_cap["metadata"]["_agy_ctx"]["reservation_micro_usd"] = 1_234
        await cb_cap.async_post_call_failure_hook(req_cap, SimpleNamespace(status_code=499), _make_user())  # type: ignore[arg-type]
        settle_cap = [c for c in redis_cap.eval_calls if c["argv"][0] == "SETTLE"][-1]
        self.assertEqual(int(settle_cap["argv"][2]), 1_234)

        # Upstream 500, local 403, not forwarded upstream, fail_open, reserved=0, or ttft_ms already set -> $0
        for exc, extra_ctx in (
            (RuntimeError("upstream 500"), {"_forwarded_upstream": True}),
            (HTTPException(status_code=403, detail="blocked"), {"_client_cancelled": True, "_forwarded_upstream": True}),
            (asyncio.CancelledError(), {"_local_rejection": True, "_forwarded_upstream": True}),
            (asyncio.CancelledError(), {}),
            (asyncio.CancelledError(), {"_forwarded_upstream": True, "fail_open": True}),
            (asyncio.CancelledError(), {"_forwarded_upstream": True, "reserved_micro_usd": 0, "reservation_micro_usd": 0}),
            (asyncio.CancelledError(), {"_forwarded_upstream": True, "ttft_ms": 50}),
        ):
            r_zero = _R1FakeRedis()
            cb_zero = _make_budget_cb(r_zero)
            req_z = await cb_zero.async_pre_call_hook(
                _make_user(),
                None,
                {"model": "gemini-4-neon", "contents": [{"role": "user", "parts": [{"text": "x" * 20_000}]}]},
                "agenerate_content",
            )
            req_z["metadata"]["_agy_ctx"].update(extra_ctx)
            await cb_zero.async_post_call_failure_hook(req_z, exc, _make_user())  # type: ignore[arg-type]
            settle_calls = [c for c in r_zero.eval_calls if c["argv"][0] == "SETTLE"]
            if extra_ctx.get("fail_open"):
                self.assertEqual(sum(int(c["argv"][2]) for c in settle_calls), 0)
            else:
                self.assertEqual(int(settle_calls[-1]["argv"][2]), 0)


class TestS1S2S3SafetyAndA13C2(unittest.IsolatedAsyncioTestCase):
    async def test_s1_strips_override_fields_preserves_allowlisted_headers_and_rejects_bad_contents(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        data: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "extra_body": {"generationConfig": {"candidateCount": 8}, "secret": "do-not-log-val"},
            "extra_headers": {
                "X-Vertex-AI-LLM-Shared-Request-Type": "priority",
                "User-Agent": "spoofed",
            },
            "extra_query": {"alt": "raw"},
            "service_tier": "priority",
            "serviceTier": "priority",
            "router_settings_override": {"timeout": 1},
            "litellm_params": {"extra_headers": {"X-Deployment-Key": "keep-me"}},
            "proxy_server_request": {
                "headers": {
                    "user-agent": "real-agent/1.0",
                    "x-goog-api-client": "agy-cli/1.6.0",
                    "x-vertex-ai-llm-shared-request-type": "priority",
                    "x-vertex-ai-llm-request-type": "shared",
                }
            },
        }
        with mock.patch.object(callbacks, "_log_structured") as log_mock:
            out = await compat.async_pre_call_hook({}, None, data, "completion")
        for field in (*callbacks._FIELDS_THAT_CHANGE_A_REQUEST, "serviceTier"):
            if field != "extra_headers":
                self.assertNotIn(field, out)
        self.assertEqual(
            out["extra_headers"],
            {"User-Agent": "real-agent/1.0", "X-Goog-Api-Client": "agy-cli/1.6.0"},
        )
        # Deployment-configured litellm_params.extra_headers stay intact
        self.assertEqual(out["litellm_params"]["extra_headers"], {"X-Deployment-Key": "keep-me"})
        self.assertTrue(log_mock.called)
        log_args, log_kw = log_mock.call_args
        self.assertEqual(log_args[0], "WARNING")
        self.assertNotIn("do-not-log-val", json.dumps(log_kw))

        # Non-list contents -> HTTP 400 INVALID_REQUEST
        for bad in ("plain string", {"role": "user", "parts": [{"text": "hi"}]}, 123):
            with self.subTest(bad=bad):
                with self.assertRaises(HTTPException) as cm:
                    await compat.async_pre_call_hook({}, None, {"model": "gemini-4-neon", "contents": bad}, "agenerate_content")
                self.assertEqual(cm.exception.status_code, 400)
                self.assertEqual(cm.exception.headers["X-AGY-Error-Code"], "INVALID_REQUEST")

    async def test_s3_clamps_candidate_count_everywhere(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        data = {
            "model": "gemini-4-neon",
            "candidateCount": 4,
            "candidate_count": "8",
            "config": {"candidateCount": 3},
            "generationConfig": {"candidateCount": 2.5},
            "generation_config": {"candidate_count": 5},
        }
        with mock.patch.object(callbacks, "_log_structured") as log_mock:
            out = await compat.async_pre_call_hook({}, None, data, "agenerate_content")
        self.assertEqual(out["candidateCount"], 1)
        self.assertEqual(out["candidate_count"], 1)
        self.assertEqual(out["config"]["candidateCount"], 1)
        self.assertEqual(out["generationConfig"]["candidateCount"], 1)
        self.assertEqual(out["generation_config"]["candidate_count"], 1)
        self.assertTrue(log_mock.called)

    def test_s2_model_armor_scannable_and_extraction_and_mask_writeback(self) -> None:
        ma = callbacks.NativeGenAIModelArmorCallback
        self.assertTrue(ma._is_scannable_request({"model": "m", "input": ["hi"]}, "aembedding"))
        self.assertTrue(ma._is_scannable_request({"model": "m", "prompt": "hi"}, "atext_completion"))
        self.assertTrue(ma._is_scannable_request({"model": "m"}, "embedding"))
        self.assertTrue(ma._is_scannable_request({"model": "m"}, "text_completion"))
        self.assertFalse(ma._is_scannable_request({"model": "m"}, "image_generation"))

        # Embedding input (str + list of str/dict)
        emb = {"input": ["SECRET_A", {"text": "SECRET_B"}]}
        items = ma._extract_prompt_scan_items(emb)
        self.assertEqual([i["text"] for i in items], ["SECRET_A", "SECRET_B"])
        items[0]["apply_mask"]("[MASK_A]")
        items[1]["apply_mask"]("[MASK_B]")
        self.assertEqual(emb["input"], ["[MASK_A]", {"text": "[MASK_B]"}])

        # Plain-string systemInstruction + executableCode + inlineData (text vs image vs invalid b64)
        secret_b64 = base64.b64encode(b"SECRET_FILE").decode("ascii")
        genai = {
            "systemInstruction": "SECRET_SYS",
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"executableCode": {"code": "print('SECRET_CODE')"}},
                        {"inlineData": {"mimeType": "text/plain; charset=utf-8", "data": secret_b64}},
                        {"inlineData": {"mimeType": "image/png", "data": secret_b64}},
                        {"inlineData": {"mimeType": "application/json", "data": "!!!not-base64!!!"}},
                    ],
                }
            ],
        }
        g_items = ma._extract_prompt_scan_items(genai)
        self.assertEqual(
            [i["text"] for i in g_items],
            ["SECRET_SYS", "print('SECRET_CODE')", "SECRET_FILE"],
        )
        g_items[0]["apply_mask"]("MASK_SYS")
        g_items[1]["apply_mask"]("MASK_CODE")
        g_items[2]["apply_mask"]("MASK_FILE")
        self.assertEqual(genai["systemInstruction"], "MASK_SYS")
        self.assertEqual(genai["contents"][0]["parts"][0]["executableCode"]["code"], "MASK_CODE")
        self.assertEqual(
            base64.b64decode(genai["contents"][0]["parts"][1]["inlineData"]["data"]),
            b"MASK_FILE",
        )

        # Defense-in-depth: plain-string contents, single-dict contents, single-dict parts, prompt list
        c_str = {"contents": "SECRET_STR", "prompt": ["SECRET_P"]}
        cs_items = ma._extract_prompt_scan_items(c_str)
        self.assertEqual([i["text"] for i in cs_items], ["SECRET_STR", "SECRET_P"])
        cs_items[0]["apply_mask"]("M_STR")
        self.assertEqual(c_str["contents"], "M_STR")

        c_dict = {"contents": {"role": "user", "parts": {"text": "SECRET_DICT"}}}
        cd_items = ma._extract_prompt_scan_items(c_dict)
        self.assertEqual([i["text"] for i in cd_items], ["SECRET_DICT"])
        cd_items[0]["apply_mask"]("M_DICT")
        self.assertEqual(c_dict["contents"]["parts"]["text"], "M_DICT")

        # 256 KiB cap on inlineData base64 decode
        huge_b64 = base64.b64encode(b"A" * 400_000).decode("ascii")
        huge_items = ma._extract_prompt_scan_items(
            {"contents": [{"role": "user", "parts": [{"inlineData": {"mimeType": "text/plain", "data": huge_b64}}]}]}
        )
        self.assertEqual(len(huge_items), 1)
        self.assertEqual(len(huge_items[0]["text"]), 256 * 1024)

    async def test_a13_web_search_reroutes_claude_to_gemini_or_rejects_403(self) -> None:
        # 1. Only Claude allowed -> HTTP 403 WEB_SEARCH_REQUIRES_GEMINI
        redis_only_claude = _R1FakeRedis(
            hashes={
                "agy:policy:team:team-platform": {"allowed_models_json": json.dumps(["claude-opus-5-5"])},
                "agy:model:claude-opus-5-5": {"enabled": "true"},
            }
        )
        bq = _FakeBQ()
        cb = _make_budget_cb(redis_only_claude, bq)
        compat = callbacks.AntigravityCompatCallback()
        req = {
            "model": "claude-opus-5-5",
            "contents": [{"role": "user", "parts": [{"text": "search today"}]}],
            "tools": [{"googleSearch": {}}],
        }
        req = await compat.async_pre_call_hook(_make_user(), None, req, "agenerate_content")
        self.assertTrue(req["metadata"].get("_agy_wants_web_search"))
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(_make_user(), None, req, "agenerate_content")
        self.assertEqual(cm.exception.status_code, 403)
        self.assertEqual(cm.exception.headers["X-AGY-Error-Code"], "WEB_SEARCH_REQUIRES_GEMINI")
        self.assertIn("Web search needs a Gemini model", str(cm.exception.detail))
        self.assertEqual(bq.rows[-1]["error_code"], "WEB_SEARCH_REQUIRES_GEMINI")
        self.assertEqual(redis_only_claude.eval_calls, [])

        # 2. Claude + gemini-4-neon allowed -> reroutes to gemini-4-neon, cached_share=0.0, keeps googleSearch
        ws_contents = [{"role": "user", "parts": [{"text": "search " * 5_000}]}]
        ws_prefix = callbacks._compute_prompt_prefix_hash({"contents": ws_contents})
        redis_both = _R1FakeRedis(
            kv={
                f"agy:cache_share:u-alice:traj-s:claude-opus-5-5:{ws_prefix}": json.dumps(
                    {"share": 0.9, "cached_tokens": 50_000, "input_tokens": 55_000}
                )
            },
            hashes={
                "agy:policy:team:team-platform": {
                    "allowed_models_json": json.dumps(["claude-opus-5-5", "gemini-4-neon"])
                },
                "agy:model:claude-opus-5-5": {"enabled": "true"},
                "agy:model:gemini-4-neon": {"enabled": "true"},
            },
        )
        cb_both = _make_budget_cb(redis_both)
        req2 = {
            "model": "claude-opus-5-5",
            "labels": {"trajectory_id": "traj-s"},
            "contents": [{"role": "user", "parts": [{"text": "search " * 5_000}]}],
            "tools": [{"googleSearch": {}}],
        }
        out2 = await cb_both.async_pre_call_hook(_make_user(), None, req2, "agenerate_content")
        self.assertEqual(out2["model"], "gemini-4-neon")
        self.assertEqual(out2["tools"], [{"googleSearch": {}}])
        ctx2 = out2["metadata"]["_agy_ctx"]
        self.assertEqual(ctx2["requested_model"], "claude-opus-5-5")
        self.assertEqual(ctx2["served_model"], "gemini-4-neon")
        self.assertEqual(ctx2["cached_share"], 0.0)

        # 3. Spoofed _agy_wants_web_search without googleSearch tool is stripped
        req_spoof = {
            "model": "claude-opus-5-5",
            "metadata": {"_agy_wants_web_search": 1},
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
        }
        out_spoof = await cb.async_pre_call_hook(_make_user(), None, req_spoof, "agenerate_content")
        self.assertEqual(out_spoof["metadata"]["_agy_ctx"]["served_model"], "claude-opus-5-5")

    async def test_c2_mcp_policy_delegates_to_match_mcp_server_policy(self) -> None:
        redis = _R1FakeRedis(
            hashes={
                "agy:policy:org:org-acme": {
                    "blocked_mcp_servers": json.dumps(["github-mcp-server"]),
                }
            }
        )
        bq = _FakeBQ()
        cb = _make_budget_cb(redis, bq)
        stub_otel = SimpleNamespace(
            sanitize_tool_name=lambda n: str(n or ""),
            classify_tool_name=lambda _n, _s=None: ("other", None),
            match_mcp_server_policy=mock.MagicMock(
                side_effect=lambda name, _mcp, **_kw: ("github-mcp-server", "blocked")
                if name == "github-mcp-server-list_issues"
                else None
            ),
            _get_loaded_router_models=lambda: {},
        )
        with mock.patch.object(callbacks, "_otel_ingest", stub_otel):
            with self.assertRaises(HTTPException) as cm:
                await cb.async_pre_call_hook(
                    _make_user(),
                    None,
                    {
                        "model": "gemini-4-hydrogen",
                        "tools": [{"type": "function", "function": {"name": "github-mcp-server-list_issues"}}],
                        "proxy_server_request": {"headers": {"X-AGY-Client-Surface": "copilot-cli"}},
                    },
                    "acompletion",
                )
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("MCP_SERVER_BLOCKED", str(cm.exception.detail))
        self.assertIn("github-mcp-server", str(cm.exception.detail))
        self.assertEqual(bq.rows[-1]["error_code"], "MCP_SERVER_BLOCKED")
        stub_otel.match_mcp_server_policy.assert_called_once()

    async def test_r1_review_regressions_zero_write_rate_scan_bypasses_xhigh_and_nested_1h(self) -> None:
        # Blocker 2 (M4): explicit cache_write_usd_per_1m = "0" falls back to regular input rate (not $0.00)
        cb = callbacks.HierarchicalBudgetCallback
        cost = cb._compute_cost_micro_usd(
            "gemini-4-hydrogen",
            100_000,
            0,
            0,
            0,
            pricing_override={
                "input_usd_per_1m": "1.5",
                "output_usd_per_1m": "7.5",
                "cache_write_usd_per_1m": "0",
                "cache_write_effective_at": "",
            },
            usage_format="genai",
            now_ts=1_800_000_000.0,
        )
        self.assertEqual(cost, 150_000)

        # Blocker 3 (S2): empty contents must NOT skip messages/system; dual keys in part & systemInstruction both scanned
        import base64
        url_safe = base64.urlsafe_b64encode(b"SECRET_INLINE").decode("ascii").rstrip("=")
        items = callbacks.NativeGenAIModelArmorCallback._extract_prompt_scan_items({
            "contents": [
                {"role": "user", "parts": ["SECRET_STR_PART", {"text": "ok", "executableCode": {"code": "SECRET_CODE"}, "inlineData": {"mimeType": "text/plain", "data": url_safe}}]},
            ],
            "messages": [{"role": "user", "content": "SECRET_MSG"}],
            "system": "SECRET_SYS",
            "systemInstruction": "SECRET_SI_CAMEL",
            "system_instruction": "SECRET_SI_SNAKE",
            "config": {"systemInstruction": "SECRET_CFG_SI"},
        })
        joined = "\n".join(i["text"] for i in items)
        for needle in ("SECRET_STR_PART", "SECRET_CODE", "SECRET_INLINE", "SECRET_MSG", "SECRET_SYS", "SECRET_SI_CAMEL", "SECRET_SI_SNAKE", "SECRET_CFG_SI"):
            self.assertIn(needle, joined, f"Missing {needle} in extracted scan items")

        items_empty = callbacks.NativeGenAIModelArmorCallback._extract_prompt_scan_items({
            "contents": [],
            "messages": [{"role": "user", "content": "EVIL_BYPASS"}],
        })
        self.assertTrue(any("EVIL_BYPASS" in i["text"] for i in items_empty))

        # M3: max -> xhigh on hydrogen/neon/helium, high on carbon/argon/gemini-3
        compat = callbacks.AntigravityCompatCallback()
        for model_name, expected in (
            ("vertex_ai/gemini-4-hydrogen", "xhigh"),
            ("vertex_ai/gemini-4-neon", "xhigh"),
            ("vertex_ai/gemini-helium", "xhigh"),
            ("vertex_ai/gemini-4-carbon", "high"),
            ("vertex_ai/gemini-4-argon", "high"),
            ("vertex_ai/gemini-3.8-flash", "high"),
        ):
            out = await compat.async_pre_call_deployment_hook(
                {"model": model_name, "reasoning_effort": "max"},
                None,
            )
            self.assertIsNotNone(out)
            self.assertEqual(out["reasoning_effort"], expected, model_name)

        # M10: 2-level nested cache_creation_token_details not overwritten by trailing 0
        merged = callbacks._merge_usage_dict_values(
            {"prompt_tokens_details": {"cache_creation_token_details": {"ephemeral_1h_input_tokens": 50_000}}},
            {"prompt_tokens_details": {"cache_creation_token_details": {"ephemeral_1h_input_tokens": 0}}},
        )
        self.assertEqual(merged["prompt_tokens_details"]["cache_creation_token_details"]["ephemeral_1h_input_tokens"], 50_000)

        details = cb._extract_usage_details(
            {"usage": {"prompt_tokens": 50_000, "completion_tokens": 100, "cache_creation_input_tokens": 50_000, "prompt_tokens_details": {"cache_creation_token_details": {"ephemeral_1h_input_tokens": 50_000}}}}
        )
        self.assertEqual(details["cache_creation_1h_tokens"], 50_000)


if __name__ == "__main__":
    unittest.main()
