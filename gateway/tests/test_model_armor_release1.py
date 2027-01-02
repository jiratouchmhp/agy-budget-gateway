"""Unit tests for Release 1 Gateway Model Armor fixes (Items #2, #6, #7, #18, #26)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

_TESTS_DIR = str(pathlib.Path(__file__).resolve().parent)
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

import test_callbacks as _cb_tests  # noqa: F401,E402 - installs fastapi/litellm stubs and imports callbacks
from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402

WITHHELD_NOTE = (
    "[Content withheld by safety check: this tool output looked like an instruction override.]"
)


def _ma_pass(filter_results: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {
        "sanitizationResult": {
            "invocationResult": "SUCCESS",
            "filterMatchState": "NO_MATCH_FOUND",
            "filterResults": filter_results or {},
        }
    }


def _ma_block(
    filter_name: str = "pi_and_jailbreak",
    *,
    extra_filters: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    fr: Dict[str, Any] = {
        filter_name: {"filterResult": {"executionState": "EXECUTION_SUCCESS", "matchState": "MATCH_FOUND"}}
    }
    if extra_filters:
        fr.update(extra_filters)
    return {
        "sanitizationResult": {
            "invocationResult": "SUCCESS",
            "filterMatchState": "MATCH_FOUND",
            "filterResults": fr,
        }
    }


def _ma_mask(
    masked_text: str,
    info_types: Optional[List[str]] = None,
    *,
    extra_filters: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    fr: Dict[str, Any] = {
        "sdp": {
            "sdpFilterResult": {
                "deidentifyResult": {
                    "executionState": "EXECUTION_SUCCESS",
                    "matchState": "MATCH_FOUND",
                    "data": {"text": masked_text},
                    "infoTypes": info_types or ["EMAIL_ADDRESS"],
                }
            }
        }
    }
    if extra_filters:
        fr.update(extra_filters)
    return {
        "sanitizationResult": {
            "invocationResult": "SUCCESS",
            "filterMatchState": "MATCH_FOUND",
            "filterResults": fr,
        }
    }


def _make_user(user_id: str = "u-alice") -> SimpleNamespace:
    return SimpleNamespace(
        user_id=user_id,
        team_id="team-platform",
        metadata={
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-platform",
            "user_id": user_id,
            "user_email": "alice@corp.example",
        },
    )


class _RichCacheRedis:
    """In-memory async Redis stub tracking mget, get, set, expire, and pipeline calls."""

    def __init__(
        self,
        *,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        kv: Optional[Dict[str, str]] = None,
    ) -> None:
        self.hashes: Dict[str, Dict[str, str]] = {k: dict(v) for k, v in (hashes or {}).items()}
        self.kv: Dict[str, str] = dict(kv or {})
        self.ttls: Dict[str, int] = {}
        self.get_calls: List[str] = []
        self.mget_calls: List[List[str]] = []
        self.set_calls: List[Tuple[str, str, Optional[int]]] = []
        self.expire_calls: List[Tuple[str, int]] = []
        self.pipeline_exec_calls: int = 0

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def get(self, key: str) -> Optional[str]:
        self.get_calls.append(key)
        return self.kv.get(key)

    async def mget(self, keys: List[str]) -> List[Optional[str]]:
        key_list = list(keys)
        self.mget_calls.append(key_list)
        return [self.kv.get(k) for k in key_list]

    async def set(self, key: str, value: str, ex: Optional[int] = None) -> bool:
        self.kv[key] = str(value)
        if ex is not None:
            self.ttls[key] = int(ex)
        self.set_calls.append((key, str(value), ex))
        return True

    async def expire(self, key: str, seconds: int) -> int:
        self.expire_calls.append((key, int(seconds)))
        if key in self.kv:
            self.ttls[key] = int(seconds)
            return 1
        return 0

    def pipeline(self, transaction: bool = False) -> Any:
        store = self
        queued: List[Tuple[str, Tuple[Any, ...], Dict[str, Any]]] = []

        class _Pipe:
            def expire(self, key: str, seconds: int) -> "_Pipe":
                queued.append(("expire", (key, seconds), {}))
                return self

            def set(self, key: str, value: str, ex: Optional[int] = None) -> "_Pipe":
                queued.append(("set", (key, value), {"ex": ex}))
                return self

            async def execute(self) -> List[Any]:
                store.pipeline_exec_calls += 1
                results: List[Any] = []
                for name, args, kwargs in queued:
                    results.append(await getattr(store, name)(*args, **kwargs))
                queued.clear()
                return results

        return _Pipe()


class _GetOnlyCacheRedis:
    """Minimal Redis stub lacking mget, expire, and pipeline."""

    def __init__(self, hashes: Optional[Dict[str, Dict[str, str]]] = None) -> None:
        self.hashes: Dict[str, Dict[str, str]] = {k: dict(v) for k, v in (hashes or {}).items()}
        self.kv: Dict[str, str] = {}
        self.get_calls: List[str] = []
        self.set_calls: List[Tuple[str, str, Optional[int]]] = []

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def get(self, key: str) -> Optional[str]:
        self.get_calls.append(key)
        return self.kv.get(key)

    async def set(self, key: str, value: str, ex: Optional[int] = None) -> bool:
        self.kv[key] = str(value)
        self.set_calls.append((key, str(value), ex))
        return True


class _FakeHttpResponse:
    def __init__(
        self,
        status_code: int,
        body: Optional[Dict[str, Any]] = None,
        *,
        headers: Optional[Dict[str, str]] = None,
        text: Optional[str] = None,
    ) -> None:
        self.status_code = status_code
        self._body = body if body is not None else {}
        self.headers = dict(headers or {})
        self.text = text if text is not None else json.dumps(self._body)

    def json(self) -> Dict[str, Any]:
        return self._body

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            err = RuntimeError(f"HTTP {self.status_code}")
            setattr(err, "response", self)
            setattr(err, "status_code", self.status_code)
            raise err


class _FakeHttpClient:
    def __init__(self, handler: Any) -> None:
        self.handler = handler
        self.calls: List[Dict[str, Any]] = []
        self.is_closed = False

    async def post(self, url: str, headers: Dict[str, str], json: Dict[str, Any]) -> Any:
        self.calls.append({"url": url, "headers": dict(headers), "json": json})
        res = self.handler(len(self.calls), url, json)
        if asyncio.iscoroutine(res):
            res = await res
        if isinstance(res, Exception):
            raise res
        return res


def _make_ma(
    *,
    redis_client: Any = None,
    fail_on_error: bool = True,
    handler: Any = None,
    http_client: Any = None,
    env_extra: Optional[Dict[str, str]] = None,
) -> Tuple[callbacks.NativeGenAIModelArmorCallback, List[Dict[str, Any]]]:
    env = {
        "GCP_PROJECT_ID": "demo-project",
        "MODEL_ARMOR_LOCATION": "us-central1",
        "MODEL_ARMOR_TEMPLATE_ID": "tpl-default",
        "MODEL_ARMOR_ENABLED": "true",
        "MODEL_ARMOR_FAIL_ON_ERROR": "true" if fail_on_error else "false",
    }
    if env_extra:
        env.update(env_extra)
    with mock.patch.dict(os.environ, env, clear=False):
        ma = callbacks.NativeGenAIModelArmorCallback()
    ma._redis = redis_client if redis_client is not None else _RichCacheRedis()
    calls: List[Dict[str, Any]] = []

    if http_client is not None:
        ma._http_client = http_client
        ma._get_access_token = mock.AsyncMock(return_value="fake-token")  # type: ignore[method-assign]
    elif handler is not None:
        async def _wrapped(method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            calls.append({"method": method, "payload": payload})
            res = handler(method, payload)
            if asyncio.iscoroutine(res):
                res = await res
            if isinstance(res, Exception):
                raise res
            return res

        ma._call_model_armor = _wrapped  # type: ignore[method-assign]

    return ma, calls


def _text_from_payload(payload: Dict[str, Any]) -> str:
    return str(
        (payload.get("userPromptData") or payload.get("modelResponseData") or {}).get("text") or ""
    )


class TestVerdictCacheAndPromptSizing(unittest.IsolatedAsyncioTestCase):
    async def test_default_ttl_is_24h_and_env_override_applies(self) -> None:
        self.assertEqual(callbacks.MODEL_ARMOR_SYS_CACHE_TTL_SEC, 86_400)
        self.assertEqual(callbacks.MODEL_ARMOR_VERDICT_TTL_SEC, 86_400)

        ma_default, _ = _make_ma()
        self.assertEqual(ma_default._sys_cache_ttl_sec, 86_400)

        ma_custom, _ = _make_ma(env_extra={"MODEL_ARMOR_VERDICT_CACHE_TTL_SEC": "3600"})
        self.assertEqual(ma_custom._sys_cache_ttl_sec, 3600)

        ma_invalid, _ = _make_ma(env_extra={"MODEL_ARMOR_VERDICT_CACHE_TTL_SEC": "not-a-number"})
        self.assertEqual(ma_invalid._sys_cache_ttl_sec, 86_400)

        ma_zero, _ = _make_ma(env_extra={"MODEL_ARMOR_VERDICT_CACHE_TTL_SEC": "0"})
        self.assertEqual(ma_zero._sys_cache_ttl_sec, 86_400)

    async def test_pass_verdict_stores_no_prompt_text_and_renews_ttl_via_mget(self) -> None:
        redis = _RichCacheRedis()
        ma, calls = _make_ma(redis_client=redis, handler=lambda _m, _p: _ma_pass())
        secret_like_clean = "unique-clean-prompt-body-never-copied-into-redis-99182"

        contents = [
            {"role": "user", "parts": [{"text": f"turn {i} {secret_like_clean}"}]}
            for i in range(10)
        ]
        contents.append({"role": "model", "parts": [{"text": "acknowledged"}]})
        contents.append({"role": "user", "parts": [{"text": "fresh question"}]})
        req1 = {
            "model": "gemini-4-hydrogen",
            "systemInstruction": {"parts": [{"text": "System instructions v1"}]},
            "contents": contents,
        }
        await ma.async_pre_call_hook(_make_user(), None, req1, "generate_content")
        self.assertEqual(len(calls), 13)
        self.assertEqual(len(redis.mget_calls), 1)
        self.assertEqual(len(redis.get_calls), 0)
        # Every stored entry is PASS-only without prompt text and uses 24h TTL.
        for key, raw_val in redis.kv.items():
            self.assertTrue(key.startswith("agy:ma:v1:"))
            self.assertEqual(redis.ttls[key], 86_400)
            self.assertNotIn(secret_like_clean, raw_val)
            self.assertNotIn("sanitized_text", raw_val)
            self.assertEqual(json.loads(raw_val), {"verdict": "PASS", "filters": []})

        # Simulate aging TTL down to 120s, then send next turn.
        for key in list(redis.ttls.keys()):
            redis.ttls[key] = 120
        calls.clear()
        redis.mget_calls.clear()
        redis.expire_calls.clear()
        redis.pipeline_exec_calls = 0

        req2 = {
            "model": "gemini-4-hydrogen",
            "systemInstruction": {"parts": [{"text": "System instructions v1"}]},
            "contents": [
                *contents,
                {"role": "model", "parts": [{"text": "acknowledged"}]},
                {"role": "user", "parts": [{"text": "turn 2 fresh"}]},
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req2, "generate_content")
        # Only the brand-new trailing user prompt hits Model Armor.
        self.assertEqual(len(calls), 1)
        self.assertEqual(_text_from_payload(calls[0]["payload"]), "turn 2 fresh")
        # Single MGET for all cacheable items, zero individual GETs.
        self.assertEqual(len(redis.mget_calls), 1)
        self.assertEqual(len(redis.get_calls), 0)
        # GW-18: verdict cache TTLs are strictly absolute (non-sliding); hits do NOT call EXPIRE.
        self.assertEqual(redis.expire_calls, [])
        for key in redis.mget_calls[0]:
            self.assertEqual(redis.ttls[key], 120)

        # Returned PASS verdict keeps the caller's original text (scoped by org_id + location).
        single = await ma._get_cached_system_verdict(
            "tpl-default", f"turn 0 {secret_like_clean}", org_id="org-acme"
        )
        self.assertEqual(single, ("PASS", f"turn 0 {secret_like_clean}", []))

        # GW-18: MASKED verdict stores compact offset edits (no `sanitized_text` or prompt text) and restores on hit.
        await ma._set_cached_system_verdict(
            "tpl-default",
            "my email is a@b.example",
            "MASKED",
            "my email is [EMAIL_ADDRESS]",
            ["EMAIL_ADDRESS"],
            org_id="org-acme",
        )
        masked_key = callbacks.NativeGenAIModelArmorCallback._system_cache_key(
            "tpl-default", "my email is a@b.example", location="us-central1", org_id="org-acme"
        )
        self.assertNotIn("sanitized_text", redis.kv[masked_key])
        self.assertNotIn("my email is", redis.kv[masked_key])
        masked_hit = await ma._get_cached_system_verdict(
            "tpl-default", "my email is a@b.example", org_id="org-acme"
        )
        self.assertEqual(masked_hit, ("MASKED", "my email is [EMAIL_ADDRESS]", ["EMAIL_ADDRESS"]))

    async def test_template_updated_at_invalidates_cache_key_and_preserves_legacy_when_empty(self) -> None:
        key_empty = callbacks.NativeGenAIModelArmorCallback._system_cache_key("tpl-a", "hello")
        expected_legacy = "agy:ma:v1:" + hashlib.sha256(b"tpl-a:hello").hexdigest()
        self.assertEqual(key_empty, expected_legacy)

        redis = _RichCacheRedis(
            hashes={
                "agy:ops:settings": {
                    "model_armor_mode": "enforce_mask",
                    "model_armor_template_updated_at": "2026-12-29T10:00:00Z",
                }
            }
        )
        ma, calls = _make_ma(redis_client=redis, handler=lambda _m, _p: _ma_pass())
        req = {
            "model": "gemini-4-hydrogen",
            "systemInstruction": {"parts": [{"text": "policy text"}]},
            "contents": [
                {"role": "user", "parts": [{"text": "old"}]},
                {"role": "model", "parts": [{"text": "reply"}]},
                {"role": "user", "parts": [{"text": "new"}]},
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        self.assertEqual(len(calls), 4)

        # Same updateTime -> prior turns + system hit cache, only "new" scanned.
        calls.clear()
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        self.assertEqual(len(calls), 1)

        # Bump template_updated_at -> all 4 scanned again.
        redis.hashes["agy:ops:settings"]["model_armor_template_updated_at"] = "2026-12-30T11:00:00Z"
        ma._ops_cache = None
        calls.clear()
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        self.assertEqual(len(calls), 4)

    async def test_get_only_redis_fallback_and_dedup_identical_uncached_strings(self) -> None:
        redis = _GetOnlyCacheRedis()
        ma, calls = _make_ma(redis_client=redis, handler=lambda _m, _p: _ma_pass())
        req = {
            "model": "gemini-4-hydrogen",
            "contents": [
                {"role": "user", "parts": [{"text": "repeated"}]},
                {"role": "model", "parts": [{"text": "repeated"}]},
                {"role": "user", "parts": [{"text": "repeated"}, {"text": "unique"}]},
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        # 2 unique items ("repeated" deduplicated across 3 turns, "unique") + 1 GW-01 cross-part overlap ("repeatedunique").
        scanned_1 = [_text_from_payload(c["payload"]) for c in calls]
        self.assertEqual(sorted(scanned_1), ["repeated", "repeatedunique", "unique"])
        self.assertEqual(len(redis.get_calls), 1)

        # Second call hits cache for prior "repeated" via GET fallback.
        calls.clear()
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        # Trailing user turn items ("repeated", "unique") plus cross-part overlap ("repeatedunique") are scanned live.
        scanned_2 = [_text_from_payload(c["payload"]) for c in calls]
        self.assertEqual(sorted(scanned_2), ["repeated", "repeatedunique", "unique"])

    async def test_prompt_payload_bytes_measured_once_in_budget_pre_call_and_fallbacks(self) -> None:
        fake_redis = _cb_tests.FakeAsyncRedis(
            hashes={
                "agy:ops:settings": {
                    "default_fallback_model_ids": json.dumps(["gemini-4-hydrogen", "gpt-6.3-astra"]),
                },
                "agy:policy:org:org-acme": {"max_cost_usd_per_request": "50.0"},
                "agy:model:gemini-4-neon": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_price_per_1m_usd": "3.0",
                    "output_price_per_1m_usd": "15.0",
                },
                "agy:model:gemini-4-hydrogen": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_price_per_1m_usd": "0.5",
                    "output_price_per_1m_usd": "2.0",
                },
                "agy:model:gpt-6.3-astra": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_price_per_1m_usd": "2.0",
                    "output_price_per_1m_usd": "8.0",
                },
            }
        )
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "fake-sha"

        req = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "hello " * 500}]}],
        }
        orig_measure = callbacks.HierarchicalBudgetCallback._measure_prompt_payload_bytes
        with mock.patch.object(
            callbacks.HierarchicalBudgetCallback,
            "_measure_prompt_payload_bytes",
            side_effect=orig_measure,
        ) as measure_spy:
            await cb.async_pre_call_hook(_make_user(), None, req, "generate_content")
            self.assertEqual(measure_spy.call_count, 1)

            # Direct _resolve_fallback_models without payload_bytes measures at most once across candidates.
            measure_spy.reset_mock()
            await cb._resolve_fallback_models(
                data=req,
                served_model="gemini-4-neon",
                served_model_cfg={"wire_protocol": "genai"},
                hierarchy=_make_user().metadata,
                effective_allowed=None,
                max_cost_usd=50.0,
            )
            self.assertEqual(measure_spy.call_count, 1)


class TestBatchedToolCallScanning(unittest.IsolatedAsyncioTestCase):
    async def test_clean_tool_call_with_seven_fields_uses_one_check_with_nonce_delimiter(self) -> None:
        ma, calls = _make_ma(handler=lambda _m, _p: _ma_pass())
        args = {
            "path": "src/billing.py",
            "old_str": "return total",
            "new_str": "return round(total, 2)",
            "summary": "Billing fix",
            "nested": {"author": "platform", "notes": ["round cents", "add test", 42]},
            "line": 17,
        }
        resp = {"candidates": [{"content": {"parts": [{"functionCall": {"name": "edit", "args": args}}]}}]}
        req: Dict[str, Any] = {"contents": [{"role": "user", "parts": [{"text": "edit"}]}]}
        await ma.async_post_call_success_hook(req, _make_user(), resp)

        self.assertEqual(len(calls), 1)
        sent = _text_from_payload(calls[0]["payload"])
        self.assertIn("<<<AGY_FIELD_SEP_", sent)
        self.assertIn("src/billing.py", sent)
        self.assertIn("add test", sent)
        ma_state = req["metadata"]["_agy_model_armor"]
        self.assertEqual(ma_state["verdict"], "PASS")
        self.assertEqual(ma_state["scanned_count"], 7)

        # Regenerates delimiter if the first nonce appears inside user text.
        spoofed = "prefix <<<AGY_FIELD_SEP_0102030405060708>>> suffix"
        with mock.patch.object(
            callbacks.secrets, "token_hex", side_effect=["0102030405060708", "aabbccddeeff0011"]
        ):
            calls.clear()
            resp2 = {
                "candidates": [
                    {"content": {"parts": [{"functionCall": {"name": "edit", "args": {"a": spoofed, "b": "clean"}}}]}}
                ]
            }
            await ma.async_post_call_success_hook(
                {"contents": [{"role": "user", "parts": [{"text": "x"}]}]}, _make_user(), resp2
            )
            self.assertIn("<<<AGY_FIELD_SEP_aabbccddeeff0011>>>", _text_from_payload(calls[0]["payload"]))

    async def test_masked_joined_check_falls_back_to_per_field_and_preserves_json(self) -> None:
        def _handler(_m: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            txt = _text_from_payload(payload)
            if "alice@secret.example" in txt:
                return _ma_mask(txt.replace("alice@secret.example", "[EMAIL_ADDRESS]"), ["EMAIL_ADDRESS"])
            return _ma_pass()

        ma, calls = _make_ma(handler=_handler)
        raw_args = json.dumps({"title": "Reset", "owner": "alice@secret.example", "count": 3})
        resp = {
            "choices": [
                {"message": {"tool_calls": [{"id": "c1", "function": {"name": "ticket", "arguments": raw_args}}]}}
            ]
        }
        req: Dict[str, Any] = {"messages": [{"role": "user", "content": "hi"}]}
        out = await ma.async_post_call_success_hook(req, _make_user(), resp)
        # 1 joined probe + 2 per-field fallback checks.
        self.assertEqual(len(calls), 3)
        parsed = json.loads(out["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"])
        self.assertEqual(parsed, {"title": "Reset", "owner": "[EMAIL_ADDRESS]", "count": 3})
        self.assertEqual(req["metadata"]["_agy_model_armor"]["verdict"], "MASKED")

    async def test_blocked_and_error_joined_check_fall_back_without_amplifying_429(self) -> None:
        # 1. BLOCKED on joined check falls back and raises HTTP 400 on the offending leaf.
        def _block_handler(_m: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            return _ma_block("malicious_uris") if "bad.invalid" in _text_from_payload(payload) else _ma_pass()

        ma_blk, calls_blk = _make_ma(handler=_block_handler)
        resp_blk = {
            "content": [{"type": "tool_use", "id": "tu1", "name": "fetch", "input": {"a": "ok", "b": "https://bad.invalid"}}]
        }
        with self.assertRaises(HTTPException) as cm:
            await ma_blk.async_post_call_success_hook(
                {"messages": [{"role": "user", "content": "hi"}]}, _make_user(), resp_blk
            )
        self.assertEqual(cm.exception.status_code, 400)
        self.assertEqual(len(calls_blk), 3)

        # 2. Non-rate-limit error on joined check falls back to individual leaves and succeeds.
        attempt = {"n": 0}

        def _err_then_pass(_m: str, _p: Dict[str, Any]) -> Dict[str, Any]:
            attempt["n"] += 1
            if attempt["n"] == 1:
                raise RuntimeError("joined payload rejected")
            return _ma_pass()

        ma_err, calls_err = _make_ma(handler=_err_then_pass)
        resp_err = {
            "candidates": [{"content": {"parts": [{"functionCall": {"name": "edit", "args": {"a": "one", "b": "two"}}}]}}]
        }
        req_err: Dict[str, Any] = {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}
        with self.assertLogs(callbacks.logger, level="WARNING"):
            await ma_err.async_post_call_success_hook(req_err, _make_user(), resp_err)
        self.assertEqual(len(calls_err), 3)
        self.assertEqual(req_err["metadata"]["_agy_model_armor"]["verdict"], "PASS")
        self.assertNotIn("_agy_ma_503_handled", req_err.get("metadata", {}))

        # 3. Persistent 429 on joined check does NOT fan out to per-field scans.
        def _always_429(_m: str, _p: Dict[str, Any]) -> Dict[str, Any]:
            err = RuntimeError("RESOURCE_EXHAUSTED")
            setattr(err, "status_code", 429)
            raise err

        ma_429, calls_429 = _make_ma(handler=_always_429)
        resp_429 = {
            "candidates": [{"content": {"parts": [{"functionCall": {"name": "edit", "args": {"a": "1", "b": "2", "c": "3"}}}]}}]
        }
        with self.assertLogs(callbacks.logger, level="ERROR"):
            with self.assertRaises(HTTPException) as cm_429:
                await ma_429.async_post_call_success_hook(
                    {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}, _make_user(), resp_429
                )
        self.assertEqual(cm_429.exception.status_code, 503)
        self.assertEqual((cm_429.exception.headers or {}).get("X-AGY-Error-Code"), "MODEL_ARMOR_RATE_LIMITED")
        self.assertEqual(len(calls_429), 1)

    async def test_chunking_stays_under_60k_est_tokens_and_200k_chars(self) -> None:
        ma, calls = _make_ma(handler=lambda _m, _p: _ma_pass())
        # 3 ASCII leaves of 90,000 chars -> [90k + 90k] and [90k] (2 calls).
        args_ascii = {"f1": "a" * 90_000, "f2": "b" * 90_000, "f3": "c" * 90_000}
        await ma.async_post_call_success_hook(
            {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            _make_user(),
            {"candidates": [{"content": {"parts": [{"functionCall": {"name": "w", "args": args_ascii}}]}}]},
        )
        self.assertEqual(len(calls), 2)
        for c in calls:
            txt = _text_from_payload(c["payload"])
            self.assertLessEqual(len(txt), callbacks.MODEL_ARMOR_TOOL_BATCH_MAX_CHARS)
            self.assertLessEqual((len(txt.encode("utf-8")) + 3) // 4, callbacks.MODEL_ARMOR_TOOL_BATCH_MAX_EST_TOKENS)

        # 3 multi-byte UTF-8 leaves of 45,000 Thai chars (135,000 bytes = 33,750 est tokens each) -> 3 calls.
        calls.clear()
        args_utf8 = {"t1": "ก" * 45_000, "t2": "ข" * 45_000, "t3": "ค" * 45_000}
        await ma.async_post_call_success_hook(
            {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            _make_user(),
            {"candidates": [{"content": {"parts": [{"functionCall": {"name": "w", "args": args_utf8}}]}}]},
        )
        self.assertEqual(len(calls), 3)
        for c in calls:
            txt = _text_from_payload(c["payload"])
            self.assertLessEqual((len(txt.encode("utf-8")) + 3) // 4, callbacks.MODEL_ARMOR_TOOL_BATCH_MAX_EST_TOKENS)


class TestRetryAndQuotaHandling(unittest.IsolatedAsyncioTestCase):
    async def test_retries_429_and_503_with_bounded_backoff_and_retry_after(self) -> None:
        sleeps: List[float] = []

        async def _fake_sleep(delay: float) -> None:
            sleeps.append(delay)

        # 429 (Retry-After: 0.2), then 503 (no header), then 200.
        responses = [
            _FakeHttpResponse(429, {"error": {"status": "RESOURCE_EXHAUSTED"}}, headers={"Retry-After": "0.2"}),
            _FakeHttpResponse(503, {"error": {"status": "UNAVAILABLE"}}),
            _FakeHttpResponse(200, _ma_pass()),
        ]
        client = _FakeHttpClient(lambda n, _u, _j: responses[n - 1])
        ma, _ = _make_ma(http_client=client)
        with mock.patch.object(callbacks.asyncio, "sleep", side_effect=_fake_sleep):
            verdict, txt, filters = await ma._sanitize_text("sanitizeUserPrompt", "hello")
        self.assertEqual((verdict, txt, filters), ("PASS", "hello", []))
        self.assertEqual(len(client.calls), 3)
        self.assertEqual(len(sleeps), 2)
        self.assertAlmostEqual(sleeps[0], 0.2, places=3)
        self.assertLessEqual(sum(sleeps), callbacks.MODEL_ARMOR_RETRY_MAX_BUDGET_SEC)

        # Retry-After > 1.0 is ignored in favor of short backoff; Retry-After == 1.0 twice stays <= 1.5s.
        sleeps.clear()
        responses_cap = [
            _FakeHttpResponse(429, headers={"Retry-After": "1.0"}),
            _FakeHttpResponse(429, headers={"Retry-After": "1.0"}),
            _FakeHttpResponse(200, _ma_pass()),
        ]
        client_cap = _FakeHttpClient(lambda n, _u, _j: responses_cap[n - 1])
        ma_cap, _ = _make_ma(http_client=client_cap)
        with mock.patch.object(callbacks.asyncio, "sleep", side_effect=_fake_sleep):
            await ma_cap._sanitize_text("sanitizeUserPrompt", "hello")
        self.assertEqual([round(s, 3) for s in sleeps], [1.0, 0.5])

        sleeps.clear()
        responses_big = [
            _FakeHttpResponse(429, headers={"Retry-After": "30"}),
            _FakeHttpResponse(200, _ma_pass()),
        ]
        client_big = _FakeHttpClient(lambda n, _u, _j: responses_big[n - 1])
        ma_big, _ = _make_ma(http_client=client_big)
        with mock.patch.object(callbacks.asyncio, "sleep", side_effect=_fake_sleep):
            await ma_big._sanitize_text("sanitizeUserPrompt", "hello")
        self.assertLessEqual(sleeps[0], 0.5)

        # Non-retryable 400 fails immediately without retrying.
        sleeps.clear()
        client_400 = _FakeHttpClient(lambda _n, _u, _j: _FakeHttpResponse(400, {"error": "bad"}))
        ma_400, _ = _make_ma(http_client=client_400)
        with self.assertLogs(callbacks.logger, level="ERROR"):
            with self.assertRaises(HTTPException):
                await ma_400._sanitize_text("sanitizeUserPrompt", "hello")
        self.assertEqual(len(client_400.calls), 1)
        self.assertEqual(sleeps, [])

    async def test_persistent_429_logs_structured_event_and_returns_503_with_retry_after(self) -> None:
        client = _FakeHttpClient(
            lambda _n, _u, _j: _FakeHttpResponse(
                429,
                {"error": {"status": "RESOURCE_EXHAUSTED"}},
                headers={"Retry-After": "7"},
            )
        )
        fake_bq = _cb_tests.FakeBQClient()
        budget_cb = callbacks.HierarchicalBudgetCallback()
        budget_cb._redis = _cb_tests.FakeAsyncRedis()
        budget_cb._bq_client = fake_bq
        budget_cb._bq_finops_table = "demo.ag_finops.inference_usage_events"
        ma, _ = _make_ma(http_client=client, fail_on_error=True)

        structured_records: List[Dict[str, Any]] = []
        orig_log = callbacks._log_structured

        def _capture(severity: str, message: str, **fields: Any) -> None:
            structured_records.append({"severity": severity, "message": message, **fields})
            orig_log(severity, message, **fields)

        req = {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]}
        with (
            mock.patch.object(callbacks, "hierarchical_budget", budget_cb),
            mock.patch.object(callbacks, "_log_structured", side_effect=_capture),
            mock.patch.object(callbacks.asyncio, "sleep", new=mock.AsyncMock()),
            self.assertLogs(callbacks.logger, level="ERROR"),
        ):
            with self.assertRaises(HTTPException) as cm:
                await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")

        self.assertEqual(len(client.calls), 3)
        self.assertEqual(cm.exception.status_code, 503)
        hdrs = cm.exception.headers or {}
        self.assertEqual(hdrs.get("X-AGY-Error-Code"), "MODEL_ARMOR_RATE_LIMITED")
        self.assertEqual(hdrs.get("Retry-After"), "7")
        quota_logs = [r for r in structured_records if r.get("event") == "model_armor_quota_exceeded"]
        self.assertEqual(len(quota_logs), 1)
        self.assertEqual(quota_logs[0].get("error_code"), "MODEL_ARMOR_RATE_LIMITED")
        self.assertEqual(fake_bq.inserts[0]["rows"][0]["error_code"], "MODEL_ARMOR_RATE_LIMITED")

        # fail_on_error=False returns PASS without emitting model_armor_quota_exceeded.
        structured_records.clear()
        client_open = _FakeHttpClient(lambda _n, _u, _j: _FakeHttpResponse(429))
        ma_open, _ = _make_ma(http_client=client_open, fail_on_error=False)
        with (
            mock.patch.object(callbacks, "_log_structured", side_effect=_capture),
            mock.patch.object(callbacks.asyncio, "sleep", new=mock.AsyncMock()),
            self.assertLogs(callbacks.logger, level="ERROR"),
        ):
            res = await ma_open._sanitize_text("sanitizeUserPrompt", "hi")
        self.assertEqual(res, ("PASS", "hi", []))
        self.assertEqual([r for r in structured_records if r.get("event") == "model_armor_quota_exceeded"], [])

    async def test_300_calls_per_min_burst_absorbs_transient_429_via_retry(self) -> None:
        # Simulate 300 calls arriving over 60 simulated seconds (5 calls/s) against a 20 req/s
        # short-window limiter where every 3rd first-attempt spikes into a 429 and clears on retry.
        attempts_by_text: Dict[str, int] = {}

        def _handler(_n: int, _u: str, body: Dict[str, Any]) -> _FakeHttpResponse:
            txt = body["userPromptData"]["text"]
            cnt = attempts_by_text.get(txt, 0) + 1
            attempts_by_text[txt] = cnt
            idx = int(txt.rsplit("-", 1)[-1])
            if idx % 3 == 0 and cnt == 1:
                return _FakeHttpResponse(429, headers={"Retry-After": "0.1"})
            return _FakeHttpResponse(200, _ma_pass())

        client = _FakeHttpClient(_handler)
        ma, _ = _make_ma(http_client=client)
        with mock.patch.object(callbacks.asyncio, "sleep", new=mock.AsyncMock()):
            results = await asyncio.gather(
                *(ma._sanitize_text("sanitizeUserPrompt", f"call-{i}") for i in range(300))
            )
        self.assertEqual(len(results), 300)
        self.assertTrue(all(v == "PASS" for v, _, _ in results))
        self.assertEqual(len(client.calls), 400)


class TestSkippedFilters(unittest.TestCase):
    def test_execution_skipped_and_partial_are_blocked(self) -> None:
        eval_fn = callbacks.NativeGenAIModelArmorCallback._evaluate_sanitization_result

        # 1. Non-SDP filter EXECUTION_SKIPPED -> BLOCKED even with NO_MATCH_FOUND.
        resp_pi_skip = _ma_pass(
            {"pi_and_jailbreak": {"piAndJailbreakFilterResult": {"executionState": "EXECUTION_SKIPPED", "matchState": "NO_MATCH_FOUND"}}}
        )
        self.assertEqual(eval_fn(resp_pi_skip, "text"), ("BLOCKED", "", ["pi_and_jailbreak_skipped"]))
        # Also blocked on response direction (never silently passes skipped filter).
        self.assertEqual(
            eval_fn(resp_pi_skip, "text", direction="response"),
            ("BLOCKED", "", ["pi_and_jailbreak_skipped"]),
        )

        # 2. Nested SDP deidentifyResult and inspectResult EXECUTION_SKIPPED -> sdp_skipped.
        resp_sdp_deid_skip = _ma_pass(
            {"sdp": {"sdpFilterResult": {"deidentifyResult": {"executionState": "EXECUTION_SKIPPED", "matchState": "NO_MATCH_FOUND"}}}}
        )
        self.assertEqual(eval_fn(resp_sdp_deid_skip, "text"), ("BLOCKED", "", ["sdp_skipped"]))

        resp_sdp_insp_skip = _ma_pass(
            {"sdp": {"sdpFilterResult": {"inspectResult": {"executionState": "EXECUTION_SKIPPED", "matchState": "NO_MATCH_FOUND"}}}}
        )
        self.assertEqual(eval_fn(resp_sdp_insp_skip, "text"), ("BLOCKED", "", ["sdp_skipped"]))

        # 3. invocationResult PARTIAL without explicit skipped filter -> model_armor_partial.
        resp_partial = {
            "sanitizationResult": {
                "invocationResult": "PARTIAL",
                "filterMatchState": "NO_MATCH_FOUND",
                "filterResults": {},
            }
        }
        self.assertEqual(eval_fn(resp_partial, "text"), ("BLOCKED", "", ["model_armor_partial"]))

        # 4. invocationResult PARTIAL with explicit rai skipped -> rai_skipped (no redundant tag).
        resp_partial_rai = {
            "sanitizationResult": {
                "invocationResult": "PARTIAL",
                "filterMatchState": "NO_MATCH_FOUND",
                "filterResults": {"rai": {"raiFilterResult": {"executionState": "EXECUTION_SKIPPED"}}},
            }
        }
        self.assertEqual(eval_fn(resp_partial_rai, "text"), ("BLOCKED", "", ["rai_skipped"]))

        # 5. Omitted executionState or EXECUTION_SUCCESS stays PASS.
        resp_legacy = _ma_pass({"rai": {"raiFilterResult": {"matchState": "NO_MATCH_FOUND"}}})
        self.assertEqual(eval_fn(resp_legacy, "text"), ("PASS", "text", []))


class TestPiAndJailbreakFalseAlarmHandling(unittest.IsolatedAsyncioTestCase):
    def test_extract_prompt_scan_items_sets_is_tool_result_accurately(self) -> None:
        extract = callbacks.NativeGenAIModelArmorCallback._extract_prompt_scan_items
        genai_items = extract({
            "systemInstruction": {"parts": [{"text": "sys"}]},
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"text": "user text"},
                        {"functionResponse": {"name": "read", "response": "tool str"}},
                        {"functionResponse": {"name": "stat", "response": {"size": 10}}},
                    ],
                }
            ],
        })
        self.assertEqual([(i["text"], i["is_tool_result"]) for i in genai_items], [
            ("sys", False),
            ("user text", False),
            ("tool str", True),
            ('{"size": 10}', True),
        ])

        chat_items = extract({
            "system": "anth sys",
            "messages": [
                {"role": "system", "content": "oai sys"},
                {"role": "user", "content": "hello"},
                {"role": "tool", "content": "oai tool out"},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "sibling user"},
                        {"type": "tool_result", "content": "anth tr str"},
                        {"type": "tool_result", "content": [{"type": "text", "text": "anth tr list"}]},
                    ],
                },
            ],
        })
        self.assertEqual([(i["text"], i["is_tool_result"]) for i in chat_items], [
            ("anth sys", False),
            ("oai sys", False),
            ("hello", False),
            ("oai tool out", True),
            ("sibling user", False),
            ("anth tr str", True),
            ("anth tr list", True),
        ])

    async def test_response_pi_recorded_not_blocked_and_sdp_still_masked(self) -> None:
        # 1. Response with EMAIL_ADDRESS + pi_and_jailbreak -> MASKED (not BLOCKED).
        ma_both, _ = _make_ma(
            handler=lambda _m, _p: _ma_mask(
                "Contact [EMAIL_ADDRESS] for help.",
                ["EMAIL_ADDRESS"],
                extra_filters={"pi_and_jailbreak": {"piAndJailbreakFilterResult": {"matchState": "MATCH_FOUND"}}},
            )
        )
        req1: Dict[str, Any] = {"contents": [{"role": "user", "parts": [{"text": "help"}]}]}
        resp1 = {"candidates": [{"content": {"parts": [{"text": "Contact bob@corp.example for help."}]}}]}
        out1 = await ma_both.async_post_call_success_hook(req1, _make_user(), resp1)
        self.assertEqual(out1["candidates"][0]["content"]["parts"][0]["text"], "Contact [EMAIL_ADDRESS] for help.")
        st1 = req1["metadata"]["_agy_model_armor"]
        self.assertEqual(st1["verdict"], "MASKED")
        self.assertIn("EMAIL_ADDRESS", st1["matched_filters"])
        self.assertIn("pi_and_jailbreak", st1["matched_filters"])
        self.assertIn("pi_and_jailbreak", st1["recorded_findings"])

        # 2. Response with ONLY pi_and_jailbreak -> PASS with recorded finding (non-streaming & SSE).
        ma_pi, calls_pi = _make_ma(handler=lambda _m, _p: _ma_block("pi_and_jailbreak"))
        req2: Dict[str, Any] = {"contents": [{"role": "user", "parts": [{"text": "help"}]}]}
        resp2 = {
            "candidates": [
                {"content": {"parts": [{"functionCall": {"name": "edit", "args": {"a": "doc line", "b": "more"}}}]}}
            ]
        }
        await ma_pi.async_post_call_success_hook(req2, _make_user(), resp2)
        self.assertEqual(len(calls_pi), 1)
        st2 = req2["metadata"]["_agy_model_armor"]
        self.assertEqual(st2["verdict"], "PASS")
        self.assertEqual(st2["matched_filters"], ["pi_and_jailbreak"])
        self.assertEqual(st2["recorded_findings"], ["pi_and_jailbreak"])

        async def _sse():
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"Normal explanation."}]}}]}\n\n'

        req_sse: Dict[str, Any] = {"contents": [{"role": "user", "parts": [{"text": "help"}]}]}
        chunks = [c async for c in ma_pi.async_post_call_streaming_iterator_hook(_make_user(), _sse(), req_sse)]
        self.assertEqual(len(chunks), 1)
        self.assertIn(b"Normal explanation.", chunks[0])
        self.assertEqual(req_sse["metadata"]["_agy_model_armor"]["verdict"], "PASS")
        self.assertIn("pi_and_jailbreak", req_sse["metadata"]["_agy_model_armor"]["recorded_findings"])

        # 3. Response with rai + pi_and_jailbreak -> still BLOCKED.
        ma_rai, _ = _make_ma(
            handler=lambda _m, _p: _ma_block(
                "rai",
                extra_filters={"pi_and_jailbreak": {"piAndJailbreakFilterResult": {"matchState": "MATCH_FOUND"}}},
            )
        )
        with self.assertRaises(HTTPException) as cm:
            await ma_rai.async_post_call_success_hook(
                {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
                _make_user(),
                {"candidates": [{"content": {"parts": [{"text": "unsafe"}]}}]},
            )
        self.assertEqual(cm.exception.status_code, 400)

    async def test_tool_result_leave_out_vs_stop_call_and_direct_user_prompt_blocked(self) -> None:
        redis = _RichCacheRedis()  # absent model_armor_tool_result_pi_action defaults to leave_out

        def _handler(_m: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            txt = _text_from_payload(payload)
            if "DOC_INJECTION" in txt:
                return _ma_block("pi_and_jailbreak")
            if "BOTH_PI_AND_RAI" in txt:
                return _ma_block(
                    "rai",
                    extra_filters={"pi_and_jailbreak": {"piAndJailbreakFilterResult": {"matchState": "MATCH_FOUND"}}},
                )
            if "SKIPPED_PI" in txt:
                return _ma_pass(
                    {"pi_and_jailbreak": {"piAndJailbreakFilterResult": {"executionState": "EXECUTION_SKIPPED"}}}
                )
            return _ma_pass()

        ma, calls = _make_ma(redis_client=redis, handler=_handler)

        # 1. GenAI functionResponse dict with pi_and_jailbreak -> withheld (MASKED), NOT blocked, cached.
        req1 = {
            "model": "gemini-4-hydrogen",
            "contents": [
                {"role": "user", "parts": [{"text": "read support doc"}]},
                {"role": "model", "parts": [{"text": "calling read_file"}]},
                {
                    "role": "user",
                    "parts": [{"functionResponse": {"name": "read_file", "response": {"body": "DOC_INJECTION"}}}],
                },
            ],
        }
        out1 = await ma.async_pre_call_hook(_make_user(), None, req1, "generate_content")
        self.assertEqual(out1["contents"][2]["parts"][0]["functionResponse"]["response"], {"output": WITHHELD_NOTE})
        self.assertEqual(out1["metadata"]["_agy_model_armor"]["verdict"], "MASKED")
        self.assertIn("pi_and_jailbreak", out1["metadata"]["_agy_model_armor"]["matched_filters"])

        # 2. Next turn resending the original tool output hits cache and stays withheld without calling MA.
        calls.clear()
        req2 = {
            "model": "gemini-4-hydrogen",
            "contents": [
                {"role": "user", "parts": [{"text": "read support doc"}]},
                {"role": "model", "parts": [{"text": "calling read_file"}]},
                {
                    "role": "user",
                    "parts": [{"functionResponse": {"name": "read_file", "response": {"body": "DOC_INJECTION"}}}],
                },
                {"role": "model", "parts": [{"text": "I skipped that file."}]},
                {"role": "user", "parts": [{"text": "continue"}]},
            ],
        }
        out2 = await ma.async_pre_call_hook(_make_user(), None, req2, "generate_content")
        self.assertEqual(out2["contents"][2]["parts"][0]["functionResponse"]["response"], {"output": WITHHELD_NOTE})
        scanned = [_text_from_payload(c["payload"]) for c in calls]
        self.assertNotIn('{"body": "DOC_INJECTION"}', scanned)

        # 3. Direct user prior turn replaying the exact cached tool output MUST still be BLOCKED.
        req_replay = {
            "model": "gemini-4-hydrogen",
            "contents": [
                {"role": "user", "parts": [{"text": '{"body": "DOC_INJECTION"}'}]},
                {"role": "model", "parts": [{"text": "ok"}]},
                {"role": "user", "parts": [{"text": "go"}]},
            ],
        }
        with self.assertRaises(HTTPException) as cm_replay:
            await ma.async_pre_call_hook(_make_user(), None, req_replay, "generate_content")
        self.assertEqual(cm_replay.exception.status_code, 400)

        # 4. Direct trailing user prompt with pi_and_jailbreak MUST still be BLOCKED.
        with self.assertRaises(HTTPException) as cm_user:
            await ma.async_pre_call_hook(
                _make_user(),
                None,
                {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "DOC_INJECTION"}]}]},
                "generate_content",
            )
        self.assertEqual(cm_user.exception.status_code, 400)

        # 5. Tool result with BOTH pi_and_jailbreak and rai, or EXECUTION_SKIPPED, MUST still be BLOCKED.
        for bad_text in ("BOTH_PI_AND_RAI", "SKIPPED_PI"):
            with self.assertRaises(HTTPException) as cm_bad:
                await ma.async_pre_call_hook(
                    _make_user(),
                    None,
                    {
                        "model": "gemini-4-hydrogen",
                        "messages": [
                            {"role": "user", "content": "hi"},
                            {"role": "tool", "content": bad_text},
                        ],
                    },
                    "completion",
                )
            self.assertEqual(cm_bad.exception.status_code, 400)

        # 6. OpenAI role=tool and Anthropic tool_result also get withheld under leave_out.
        oai_req = {
            "model": "gpt-6.3-astra",
            "messages": [{"role": "user", "content": "hi"}, {"role": "tool", "content": "DOC_INJECTION"}],
        }
        await ma.async_pre_call_hook(_make_user(), None, oai_req, "completion")
        self.assertEqual(oai_req["messages"][1]["content"], WITHHELD_NOTE)

        anth_req = {
            "model": "claude-sonnet-5-5",
            "messages": [
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "DOC_INJECTION"}]}
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, anth_req, "messages")
        self.assertEqual(anth_req["messages"][0]["content"][0]["content"], WITHHELD_NOTE)

        # 7. Switching policy to stop_call blocks both fresh and previously cached withheld tool results.
        redis.hashes["agy:ops:settings"] = {
            "model_armor_mode": "enforce_mask",
            "model_armor_tool_result_pi_action": "stop_call",
        }
        ma._ops_cache = None
        req_stop = {
            "model": "gemini-4-hydrogen",
            "contents": [
                {"role": "user", "parts": [{"text": "read support doc"}]},
                {"role": "model", "parts": [{"text": "calling read_file"}]},
                {
                    "role": "user",
                    "parts": [{"functionResponse": {"name": "read_file", "response": {"body": "DOC_INJECTION"}}}],
                },
                {"role": "model", "parts": [{"text": "ok"}]},
                {"role": "user", "parts": [{"text": "next"}]},
            ],
        }
        with self.assertRaises(HTTPException) as cm_stop:
            await ma.async_pre_call_hook(_make_user(), None, req_stop, "generate_content")
        self.assertEqual(cm_stop.exception.status_code, 400)

        # 8. observe_only with leave_out does not mutate tool result and does not raise 400.
        redis.hashes["agy:ops:settings"] = {
            "model_armor_mode": "observe_only",
            "model_armor_tool_result_pi_action": "leave_out",
        }
        ma._ops_cache = None
        obs_req = {
            "model": "gpt-6.3-astra",
            "messages": [{"role": "tool", "content": "DOC_INJECTION_OBS"}],
        }
        await ma.async_pre_call_hook(_make_user(), None, obs_req, "completion")
        self.assertEqual(obs_req["messages"][0]["content"], "DOC_INJECTION_OBS")
        self.assertEqual(obs_req["metadata"]["_agy_model_armor"]["verdict"], "BLOCKED")

        # 9. System instruction with pi_and_jailbreak is still blocked under leave_out.
        redis.hashes["agy:ops:settings"] = {
            "model_armor_mode": "enforce_mask",
            "model_armor_tool_result_pi_action": "leave_out",
        }
        ma._ops_cache = None
        with self.assertRaises(HTTPException) as cm_sys:
            await ma.async_pre_call_hook(
                _make_user(),
                None,
                {
                    "model": "gemini-4-hydrogen",
                    "systemInstruction": {"parts": [{"text": "DOC_INJECTION"}]},
                    "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
                },
                "generate_content",
            )
        self.assertEqual(cm_sys.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
