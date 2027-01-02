"""Release 2 Gateway regression tests: thinking-token telemetry (#42) and SOC audit markers (#39)."""

from __future__ import annotations

import hashlib
import hmac
import importlib.util
import json
import os
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

import callbacks  # noqa: E402
from tests.test_eval_runner import _LuaRedis  # noqa: E402

USAGE_TABLE = "demo.ag_finops.inference_usage_events"
SOC_TABLE = "demo.ag_audit_prompts.prompt_audit_events"


class _RecordingBigQuery:
    """In-memory BigQuery double that rejects rows containing configured missing columns."""

    def __init__(self, missing_by_table: Optional[Dict[str, Tuple[str, ...]]] = None) -> None:
        self.missing_by_table: Dict[str, set[str]] = {
            table: set(cols) for table, cols in (missing_by_table or {}).items()
        }
        self.rows_by_table: Dict[str, List[Dict[str, Any]]] = {}
        self.attempts = 0

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.attempts += 1
        missing = self.missing_by_table.get(table, set())
        unknown = sorted(missing & set(rows[0]))
        if unknown:
            return [{
                "index": 0,
                "errors": [{
                    "reason": "invalid",
                    "location": unknown[0],
                    "debugInfo": "",
                    "message": f"no such field: {unknown[0]}.",
                }],
            }]
        self.rows_by_table.setdefault(table, []).extend(dict(r) for r in rows)
        return []

    def usage_rows(self) -> List[Dict[str, Any]]:
        return list(self.rows_by_table.get(USAGE_TABLE, []))

    def soc_rows(self) -> List[Dict[str, Any]]:
        return list(self.rows_by_table.get(SOC_TABLE, []))


def _make_key(
    *,
    user_id: str = "u-alice",
    user_email: str = "alice@corp.example",
    auth_phase: str = "phase2_broker",
    api_key: str = "sk-dev-example-key",
    extra_meta: Optional[Dict[str, Any]] = None,
    **top_attrs: Any,
) -> SimpleNamespace:
    meta: Dict[str, Any] = {
        "org_id": "org-acme",
        "bu_id": "bu-eng",
        "team_id": "team-eng",
        "user_id": user_id,
        "user_email": user_email,
        "auth_phase": auth_phase,
    }
    if extra_meta:
        meta.update(extra_meta)
    return SimpleNamespace(
        api_key=api_key,
        user_id=user_id,
        team_id="team-eng",
        metadata=meta,
        **top_attrs,
    )


def _make_redis(model_id: str = "gemini-4-neon") -> _LuaRedis:
    redis = _LuaRedis()
    redis.vm.kv["agy:user_id:u-david"] = json.dumps({
        "user_id": "u-david",
        "org_id": "org-acme",
        "bu_id": "bu-eng",
        "team_id": "team-eng",
        "user_email": "david@corp.example",
        "status": "active",
    })
    redis.vm.hashes["agy:policy:user:u-david"] = {"limit_micro_usd": "1000000000"}
    redis.vm.hashes[f"agy:model:{model_id}"] = {
        "enabled": "true",
        "lifecycle_status": "active",
        "input_usd_per_1m": "2.0",
        "output_usd_per_1m": "10.0",
        "cached_input_usd_per_1m": "0.2",
        "thinking_output_usd_per_1m": "15.0",
    }
    return redis


def _make_gateway(redis: Optional[_LuaRedis], bq: _RecordingBigQuery) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = redis
    cb._lua_sha = "sha-r2"
    cb._bq_client = bq
    cb._bq_finops_table = USAGE_TABLE
    cb._bq_soc_table = SOC_TABLE
    cb._bq_tool_usage_table = ""
    cb._pubsub_client = None
    return cb


def _make_request(
    *,
    model: str = "gemini-4-neon",
    headers: Optional[Dict[str, str]] = None,
    metadata: Optional[Dict[str, Any]] = None,
    extra_headers: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    req: Dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": "Hello"}],
        "proxy_server_request": {
            "url": "/v1/chat/completions",
            "headers": dict(headers or {}),
        },
        "metadata": dict(metadata or {}),
    }
    if extra_headers is not None:
        req["extra_headers"] = dict(extra_headers)
    return req


class ThinkingTokenTelemetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_openai_inclusive_completion_tokens_subtracts_thinking_and_keeps_cost(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "completion")
        response = SimpleNamespace(
            model="gemini-4-neon",
            usage=SimpleNamespace(
                prompt_tokens=1_000,
                completion_tokens=500,
                completion_tokens_details=SimpleNamespace(reasoning_tokens=200),
            ),
            choices=[SimpleNamespace(message=SimpleNamespace(content="answer"))],
        )
        emitted_logs: List[str] = []
        with mock.patch.object(callbacks._structured_logger, "info", side_effect=emitted_logs.append):
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": req["metadata"]}},
                response_obj=response,
                start_time=0.0,
                end_time=1.0,
            )

        # Cost: 1000*2 + 300*10 + 200*15 = 2000 + 3000 + 3000 = 8000 micro-USD = $0.008
        self.assertEqual(redis.spend()["org_monthly"], 8_000)
        row = bq.usage_rows()[0]
        self.assertEqual(row["input_tokens"], 1_000)
        self.assertEqual(row["output_tokens"], 300)
        self.assertEqual(row["thinking_tokens"], 200)
        self.assertEqual(row["estimated_usd"], 0.008)

        log_obj = json.loads(emitted_logs[0])
        self.assertEqual(log_obj["output_tokens"], 300)
        self.assertEqual(log_obj["thinking_tokens"], 200)

    async def test_litellm_openai_usage_wins_over_stream_genai_without_double_count(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "generate_content")
        # Simulate Google's native stream counts captured during SSE followed by LiteLLM's
        # inclusive OpenAI-shaped usage object on the final success event (800 + 1200 = 2000).
        callbacks._merge_stream_usage(
            req,
            {
                "usageMetadata": {
                    "promptTokenCount": 200_000,
                    "candidatesTokenCount": 800,
                    "thoughtsTokenCount": 1_200,
                }
            },
        )
        response = {
            "usage": {
                "prompt_tokens": 200_000,
                "completion_tokens": 2_000,
                "completion_tokens_details": {"reasoning_tokens": 1_200},
            }
        }
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req["metadata"]}},
            response_obj=response,
            start_time=0.0,
            end_time=1.0,
        )

        # Cost: 200k*2 + 800*10 + 1200*15 = 400k + 8k + 18k = 426,000 micro-USD
        self.assertEqual(redis.spend()["org_monthly"], 426_000)
        row = bq.usage_rows()[0]
        self.assertEqual(row["output_tokens"], 800)
        self.assertEqual(row["thinking_tokens"], 1_200)
        self.assertEqual(row["estimated_usd"], 0.426)

    async def test_openai_responses_and_sync_usage_redaction_subtract_once(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "completion")
        response = {
            "usage": {
                "input_tokens": 1_000,
                "output_tokens": 500,
                "output_tokens_details": {"reasoning_tokens": 200},
            }
        }
        await cb.async_post_call_success_hook(req, key, response)
        await cb.async_log_success_event(req, "redacted-by-litellm", 0.0, 1.0)

        self.assertEqual(redis.spend()["org_monthly"], 8_000)
        row = bq.usage_rows()[0]
        self.assertEqual(row["output_tokens"], 300)
        self.assertEqual(row["thinking_tokens"], 200)
        self.assertEqual(row["estimated_usd"], 0.008)

    async def test_openai_reasoning_exceeding_completion_clamps_to_zero(self) -> None:
        self.assertEqual(callbacks._exclusive_output_tokens(100, 250, "openai"), 0)

    async def test_native_gemini_separate_counts_not_double_subtracted(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "generate_content")
        response = {
            "usageMetadata": {
                "promptTokenCount": 1_000,
                "candidatesTokenCount": 300,
                "thoughtsTokenCount": 200,
            }
        }
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req["metadata"]}},
            response_obj=response,
            start_time=0.0,
            end_time=1.0,
        )

        self.assertEqual(redis.spend()["org_monthly"], 8_000)
        row = bq.usage_rows()[0]
        self.assertEqual(row["output_tokens"], 300)
        self.assertEqual(row["thinking_tokens"], 200)
        self.assertEqual(row["estimated_usd"], 0.008)

    async def test_anthropic_separate_counts_not_subtracted(self) -> None:
        """Anthropic output_tokens includes thinking_tokens; guard against double-counting (GW-20)."""
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "anthropic_messages")
        response = {
            "usage": {
                "input_tokens": 1_000,
                "output_tokens": 300,
                "thinking_tokens": 200,
            }
        }
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req["metadata"]}},
            response_obj=response,
            start_time=0.0,
            end_time=1.0,
        )

        # 1,000 * $2 + (300 - 200) * $10 + 200 * $15 = 2,000 + 1,000 + 3,000 = 6,000 micro-USD
        self.assertEqual(redis.spend()["org_monthly"], 6_000)
        row = bq.usage_rows()[0]
        self.assertEqual(row["output_tokens"], 100)
        self.assertEqual(row["thinking_tokens"], 200)

    async def test_stopped_stream_estimated_row_not_double_subtracted(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "completion")

        async def _stream():
            yield ('data: {"choices":[{"delta":{"reasoning_content":"' + ("R" * 800) + '"}}]}\n\n').encode("utf-8")
            yield ('data: {"choices":[{"delta":{"content":"' + ("A" * 1_200) + '"}}]}\n\n').encode("utf-8")
            yield b'data: {"choices":[{"delta":{"content":"tail"}}]}\n\n'

        gen = cb.async_post_call_streaming_iterator_hook(key, _stream(), req)
        await gen.__anext__()
        await gen.__anext__()
        await gen.aclose()

        row = bq.usage_rows()[0]
        self.assertEqual(row["http_status"], 499)
        self.assertEqual(row["output_tokens"], 300)
        self.assertEqual(row["thinking_tokens"], 200)

    async def test_model_armor_blocked_estimated_and_openai_rows(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        ma = callbacks.NativeGenAIModelArmorCallback()
        key = _make_key()

        with mock.patch.object(callbacks, "hierarchical_budget", cb):
            # 1. Estimated response-stage block (no usage object) -> NOT double-subtracted
            req_est = await cb.async_pre_call_hook(key, None, _make_request(), "completion")
            await ma._emit_blocked_audit(
                user_api_key_dict=key,
                data=req_est,
                stage="response",
                matched_filters=["sdp"],
                sanitized_prompt=[{"role": "user", "text": "hi"}],
                streamed_output_chars=1_200,
                streamed_thinking_chars=800,
            )
            # 2. Response-stage block WITH inclusive OpenAI usage -> subtracted once, cost unchanged
            req_oa = await cb.async_pre_call_hook(key, None, _make_request(), "completion")
            await ma._emit_blocked_audit(
                user_api_key_dict=key,
                data=req_oa,
                stage="response",
                matched_filters=["sdp"],
                sanitized_prompt=[{"role": "user", "text": "hi"}],
                response_obj={
                    "usage": {
                        "prompt_tokens": 1_000,
                        "completion_tokens": 500,
                        "completion_tokens_details": {"reasoning_tokens": 200},
                    }
                },
            )
            if cb._telemetry_queue is not None:
                await cb._telemetry_queue.join()

        rows = bq.usage_rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual((rows[0]["output_tokens"], rows[0]["thinking_tokens"]), (300, 200))
        self.assertEqual((rows[1]["output_tokens"], rows[1]["thinking_tokens"]), (300, 200))
        self.assertEqual(rows[1]["estimated_usd"], 0.008)

    async def test_model_armor_503_estimated_row_not_double_subtracted(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        ma = callbacks.NativeGenAIModelArmorCallback()
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "completion")
        with mock.patch.object(callbacks, "hierarchical_budget", cb):
            await ma._handle_model_armor_unavailable(
                user_api_key_dict=key,
                data=req,
                stage="response",
                streamed_output_chars=1_200,
                streamed_thinking_chars=800,
            )
            if cb._telemetry_queue is not None:
                await cb._telemetry_queue.join()

        row = bq.usage_rows()[0]
        self.assertEqual(row["http_status"], 503)
        self.assertEqual(row["output_tokens"], 300)
        self.assertEqual(row["thinking_tokens"], 200)

    async def test_zero_usage_200_char_estimate_floor_not_double_subtracted(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        key = _make_key()

        req = await cb.async_pre_call_hook(key, None, _make_request(), "completion")

        async def _stream():
            yield ('data: {"choices":[{"delta":{"reasoning_content":"' + ("R" * 800) + '"}}]}\n\n').encode("utf-8")
            yield ('data: {"choices":[{"delta":{"content":"' + ("A" * 1_200) + '"}}]}\n\n').encode("utf-8")

        chunks = [c async for c in cb.async_post_call_streaming_iterator_hook(key, _stream(), req)]
        self.assertEqual(len(chunks), 2)
        await cb.async_log_success_event(req, SimpleNamespace(usage=None), 0.0, 1.0)

        row = bq.usage_rows()[0]
        self.assertEqual(row["http_status"], 200)
        self.assertEqual(row["output_tokens"], 300)
        self.assertEqual(row["thinking_tokens"], 200)


class SocAuditMarkerTests(unittest.IsolatedAsyncioTestCase):
    async def test_untrusted_developer_cannot_spoof_test_marker(self) -> None:
        cases = [
            ("missing_secret", {"AGY_BROKER_RELAY_SECRET": "relay-shared-value"}, {}),
            (
                "wrong_secret",
                {"AGY_BROKER_RELAY_SECRET": "relay-shared-value"},
                {"X-AGY-Relay-Secret": "wrong-value"},
            ),
            (
                "placeholder_env",
                {"AGY_BROKER_RELAY_SECRET": "placeholder-relay-secret", "LITELLM_MASTER_KEY": ""},
                {"X-AGY-Relay-Secret": "placeholder-relay-secret"},
            ),
            (
                "unconfigured_env",
                {"AGY_BROKER_RELAY_SECRET": "", "LITELLM_MASTER_KEY": ""},
                {"X-AGY-Relay-Secret": ""},
            ),
            (
                "raw_master_key_not_hmac",
                {"AGY_BROKER_RELAY_SECRET": "", "LITELLM_MASTER_KEY": "master-token-value"},
                {"X-AGY-Relay-Secret": "master-token-value"},
            ),
        ]
        for label, env_patch, extra_hdr in cases:
            with self.subTest(case=label):
                redis = _make_redis()
                bq = _RecordingBigQuery()
                cb = _make_gateway(redis, bq)
                key = _make_key(user_id="u-david", user_email="david@corp.example")
                headers = {
                    "X-AGY-Audit-Is-Test": "true",
                    "X-AGY-Audit-Test-Actor": "admin@corp.example",
                    "X-AGY-Audit-Is-Eval": "true",
                    "X-AGY-Client-Surface": "ops-eval-runner",
                    **extra_hdr,
                }
                req_data = _make_request(headers=headers, metadata={"is_eval": True, "is_eval_runner": True})
                with mock.patch.dict(os.environ, env_patch, clear=False):
                    req = await cb.async_pre_call_hook(key, None, req_data, "completion")
                    await cb.async_log_success_event(
                        kwargs={"litellm_params": {"metadata": req["metadata"]}},
                        response_obj={"usage": {"prompt_tokens": 10, "completion_tokens": 5}},
                        start_time=0.0,
                        end_time=1.0,
                    )
                soc = bq.soc_rows()[0]
                self.assertFalse(soc["is_test"])
                self.assertFalse(soc["is_eval"])
                self.assertIsNone(soc["test_actor_email"])

    async def test_trusted_control_plane_test_call_stamps_success_and_blocked_rows(self) -> None:
        relay_value = "relay-shared-value"
        derived_master = "master-token-value"
        derived_hmac = hmac.new(
            derived_master.encode("utf-8"),
            b"agy-broker-relay-v1",
            hashlib.sha256,
        ).hexdigest()

        for label, env_patch, presented in (
            ("explicit_relay_secret", {"AGY_BROKER_RELAY_SECRET": relay_value}, relay_value),
            (
                "hmac_derived_from_master",
                {"AGY_BROKER_RELAY_SECRET": "", "LITELLM_MASTER_KEY": derived_master},
                derived_hmac,
            ),
        ):
            with self.subTest(mode=label):
                redis = _make_redis()
                bq = _RecordingBigQuery()
                cb = _make_gateway(redis, bq)
                ma = callbacks.NativeGenAIModelArmorCallback()
                colleague_key = _make_key(user_id="u-david", user_email="david@corp.example")
                headers = {
                    "X-AGY-Relay-Secret": presented,
                    "X-AGY-Audit-Is-Test": "true",
                    "X-AGY-Audit-Test-Actor": "Admin@Corp.Example",
                }
                with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch.object(
                    callbacks, "hierarchical_budget", cb
                ):
                    # 1. Blocked prompt injection during simulator run (e.g. Run 4-point check)
                    req_blk = await cb.async_pre_call_hook(
                        colleague_key, None, _make_request(headers=headers), "completion"
                    )
                    await ma._emit_blocked_audit(
                        user_api_key_dict=colleague_key,
                        data=req_blk,
                        stage="prompt",
                        matched_filters=["pi_and_jailbreak"],
                        sanitized_prompt=[{"role": "user", "text": "[BLOCKED]"}],
                    )
                    # 2. Masked/completed call even when LiteLLM drops proxy_server_request before log hook
                    req_ok = await cb.async_pre_call_hook(
                        colleague_key, None, _make_request(headers=headers), "completion"
                    )
                    await cb.async_log_success_event(
                        kwargs={"litellm_params": {"metadata": req_ok["metadata"]}},
                        response_obj={"usage": {"prompt_tokens": 10, "completion_tokens": 5}},
                        start_time=0.0,
                        end_time=1.0,
                    )
                    if cb._telemetry_queue is not None:
                        await cb._telemetry_queue.join()

                soc_rows = bq.soc_rows()
                self.assertEqual(len(soc_rows), 2)
                for soc in soc_rows:
                    self.assertEqual(soc["user_email"], "david@corp.example")
                    self.assertTrue(soc["is_test"])
                    self.assertFalse(soc["is_eval"])
                    self.assertEqual(soc["test_actor_email"], "admin@corp.example")

    async def test_master_key_caller_and_actor_sanitization_and_extra_header_stripping(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        compat = callbacks.AntigravityCompatCallback()
        master_key = _make_key(api_key="litellm_proxy_master_key")

        # 1. Master key with valid actor email -> accepted
        req_master = await cb.async_pre_call_hook(
            master_key,
            None,
            _make_request(
                headers={
                    "X-AGY-Audit-Is-Test": "true",
                    "X-AGY-Audit-Test-Actor": "secops@corp.example",
                }
            ),
            "completion",
        )
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req_master["metadata"]}},
            response_obj={"usage": {"prompt_tokens": 5, "completion_tokens": 5}},
            start_time=0.0,
            end_time=1.0,
        )

        # 2. Invalid/CRLF actor is sanitized to None; metadata.headers cannot inject actor when
        #    proxy_server_request.headers is populated; extra_headers are stripped before upstream.
        with mock.patch.dict(os.environ, {"AGY_BROKER_RELAY_SECRET": "relay-shared-value"}, clear=False):
            raw_req = _make_request(
                headers={
                    "X-AGY-Relay-Secret": "relay-shared-value",
                    "X-AGY-Audit-Is-Test": "true",
                },
                metadata={"headers": {"X-AGY-Audit-Test-Actor": "forged@corp.example"}},
                extra_headers={
                    "X-AGY-Relay-Secret": "relay-shared-value",
                    "X-AGY-Audit-Is-Test": "true",
                    "X-AGY-Audit-Test-Actor": "forged@corp.example",
                    "X-Custom-Safe": "keep",
                },
            )
            compat_out = await compat.async_pre_call_hook(_make_key(), None, raw_req, "completion")
            # Caller-supplied extra_headers (including audit markers and custom headers) are stripped (S1).
            self.assertEqual(compat_out.get("extra_headers") or {}, {})
            req_clean = await cb.async_pre_call_hook(_make_key(), None, compat_out, "completion")
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": req_clean["metadata"]}},
                response_obj={"usage": {"prompt_tokens": 5, "completion_tokens": 5}},
                start_time=0.0,
                end_time=1.0,
            )

            # 3. Trusted call with CRLF actor email -> is_test=True, test_actor_email=None
            req_crlf = await cb.async_pre_call_hook(
                _make_key(),
                None,
                _make_request(
                    headers={
                        "X-AGY-Relay-Secret": "relay-shared-value",
                        "X-AGY-Audit-Is-Test": "true",
                        "X-AGY-Audit-Test-Actor": "admin@corp.example\r\nX-Evil: 1",
                    }
                ),
                "completion",
            )
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": req_crlf["metadata"]}},
                response_obj={"usage": {"prompt_tokens": 5, "completion_tokens": 5}},
                start_time=0.0,
                end_time=1.0,
            )

            # 4. Trusted call with is_test=false does not store actor email
            req_false = await cb.async_pre_call_hook(
                _make_key(),
                None,
                _make_request(
                    headers={
                        "X-AGY-Relay-Secret": "relay-shared-value",
                        "X-AGY-Audit-Is-Test": "false",
                        "X-AGY-Audit-Test-Actor": "admin@corp.example",
                    }
                ),
                "completion",
            )
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": req_false["metadata"]}},
                response_obj={"usage": {"prompt_tokens": 5, "completion_tokens": 5}},
                start_time=0.0,
                end_time=1.0,
            )

        rows = bq.soc_rows()
        self.assertEqual((rows[0]["is_test"], rows[0]["test_actor_email"]), (True, "secops@corp.example"))
        self.assertEqual((rows[1]["is_test"], rows[1]["test_actor_email"]), (True, None))
        self.assertEqual((rows[2]["is_test"], rows[2]["test_actor_email"]), (True, None))
        self.assertEqual((rows[3]["is_test"], rows[3]["test_actor_email"]), (False, None))
        self.assertEqual(callbacks._sanitize_audit_actor_email("ops-admin@local"), "ops-admin@local")
        self.assertIsNone(callbacks._sanitize_audit_actor_email("not-an-email"))
        self.assertIsNone(callbacks._sanitize_audit_actor_email("bad@domain..example"))

    async def test_extra_headers_only_cannot_authenticate_test_marker(self) -> None:
        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        raw_req = _make_request(
            headers={},
            extra_headers={
                "X-AGY-Relay-Secret": "relay-shared-value",
                "X-AGY-Audit-Is-Test": "true",
                "X-AGY-Audit-Test-Actor": "admin@corp.example",
            },
        )
        with mock.patch.dict(os.environ, {"AGY_BROKER_RELAY_SECRET": "relay-shared-value"}, clear=False):
            req = await cb.async_pre_call_hook(_make_key(), None, raw_req, "completion")
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": req["metadata"]}},
                response_obj={"usage": {"prompt_tokens": 5, "completion_tokens": 5}},
                start_time=0.0,
                end_time=1.0,
            )
        soc = bq.soc_rows()[0]
        self.assertFalse(soc["is_test"])
        self.assertIsNone(soc["test_actor_email"])
        self.assertEqual(req["extra_headers"], {})

    async def test_eval_key_metadata_variants_set_is_eval(self) -> None:
        variants = [
            ("auth_phase_eval_runner", _make_key(auth_phase="eval_runner")),
            ("meta_is_eval_runner", _make_key(extra_meta={"is_eval_runner": True})),
            ("meta_is_eval", _make_key(extra_meta={"is_eval": True})),
            ("top_level_is_eval_runner", _make_key(is_eval_runner=True)),
        ]
        for label, key in variants:
            with self.subTest(variant=label):
                redis = _make_redis()
                bq = _RecordingBigQuery()
                cb = _make_gateway(redis, bq)
                req = await cb.async_pre_call_hook(key, None, _make_request(), "completion")
                await cb.async_log_success_event(
                    kwargs={"litellm_params": {"metadata": req["metadata"]}},
                    response_obj={"usage": {"prompt_tokens": 10, "completion_tokens": 5}},
                    start_time=0.0,
                    end_time=1.0,
                )
                soc = bq.soc_rows()[0]
                self.assertFalse(soc["is_test"])
                self.assertTrue(soc["is_eval"])
                self.assertIsNone(soc["test_actor_email"])

    async def test_blocked_audit_without_ctx_falls_back_to_verified_eval_and_headers(self) -> None:
        bq = _RecordingBigQuery()
        cb = _make_gateway(None, bq)
        ma = callbacks.NativeGenAIModelArmorCallback()
        eval_key = _make_key(auth_phase="eval_runner")
        req = _make_request(
            headers={
                "X-AGY-Audit-Is-Test": "true",
                "X-AGY-Audit-Test-Actor": "spoof@corp.example",
            }
        )
        with mock.patch.dict(os.environ, {"AGY_BROKER_RELAY_SECRET": "relay-shared-value"}, clear=False), \
                mock.patch.object(callbacks, "hierarchical_budget", cb):
            await ma._emit_blocked_audit(
                user_api_key_dict=eval_key,
                data=req,
                stage="prompt",
                matched_filters=["pi_and_jailbreak"],
                sanitized_prompt=[{"role": "user", "text": "[BLOCKED]"}],
            )
            if cb._telemetry_queue is not None:
                await cb._telemetry_queue.join()
        soc = bq.soc_rows()[0]
        self.assertFalse(soc["is_test"])
        self.assertTrue(soc["is_eval"])
        self.assertIsNone(soc["test_actor_email"])

    async def test_multi_exec_module_preserves_audit_markers_on_shared_request_state(self) -> None:
        spec = importlib.util.spec_from_file_location("callbacks_exec_copy_r2", GATEWAY_DIR / "callbacks.py")
        assert spec is not None and spec.loader is not None
        copy_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(copy_mod)

        redis = _make_redis()
        bq = _RecordingBigQuery()
        cb = _make_gateway(redis, bq)
        ma_copy = copy_mod.NativeGenAIModelArmorCallback()
        key = _make_key(user_id="u-david", user_email="david@corp.example")

        with mock.patch.dict(os.environ, {"AGY_BROKER_RELAY_SECRET": "relay-shared-value"}, clear=False), \
                mock.patch.object(copy_mod, "hierarchical_budget", cb):
            req = await cb.async_pre_call_hook(
                key,
                None,
                _make_request(
                    headers={
                        "X-AGY-Relay-Secret": "relay-shared-value",
                        "X-AGY-Audit-Is-Test": "true",
                        "X-AGY-Audit-Test-Actor": "admin@corp.example",
                    }
                ),
                "completion",
            )
            # Drop headers on the dict passed to the second module copy to prove markers came
            # from the shared `_RequestState` rather than re-reading headers.
            req_without_headers = {**req, "proxy_server_request": {"headers": {}}}
            await ma_copy._emit_blocked_audit(
                user_api_key_dict=key,
                data=req_without_headers,
                stage="prompt",
                matched_filters=["pi_and_jailbreak"],
                sanitized_prompt=[{"role": "user", "text": "[BLOCKED]"}],
            )
            if cb._telemetry_queue is not None:
                await cb._telemetry_queue.join()

        soc = bq.soc_rows()[0]
        self.assertTrue(soc["is_test"])
        self.assertEqual(soc["test_actor_email"], "admin@corp.example")

    def test_missing_soc_marker_columns_retry_without_markers_and_recheck(self) -> None:
        bq = _RecordingBigQuery(
            missing_by_table={SOC_TABLE: ("is_test", "is_eval", "test_actor_email")}
        )
        cb = _make_gateway(None, bq)
        clock = [1000.0]

        def _emit() -> None:
            cb._emit_soc_audit_row(
                request_id="req-1",
                trace_id="trace-1",
                hierarchy=_make_key().metadata,
                served_model="gemini-4-neon",
                model_armor_verdict="BLOCKED",
                redacted_prompt=[{"role": "user", "text": "[BLOCKED]"}],
                redacted_response="[BLOCKED]",
                is_test=True,
                is_eval=False,
                test_actor_email="admin@corp.example",
            )

        with mock.patch.object(callbacks.time, "monotonic", lambda: clock[0]), \
                mock.patch.object(callbacks.logger, "warning") as warning:
            _emit()
            self.assertEqual((bq.attempts, len(bq.soc_rows())), (2, 1))
            _emit()
            self.assertEqual((bq.attempts, len(bq.soc_rows())), (3, 2))
            clock[0] += 601.0
            _emit()
            self.assertEqual((bq.attempts, len(bq.soc_rows())), (5, 3))
            self.assertEqual(warning.call_count, 1)
            for row in bq.soc_rows():
                self.assertNotIn("is_test", row)
                self.assertNotIn("is_eval", row)
                self.assertNotIn("test_actor_email", row)

            bq.missing_by_table[SOC_TABLE].clear()
            clock[0] += 601.0
            _emit()

        latest = bq.soc_rows()[-1]
        self.assertTrue(latest["is_test"])
        self.assertFalse(latest["is_eval"])
        self.assertEqual(latest["test_actor_email"], "admin@corp.example")

    def test_unrelated_soc_insert_error_is_not_retried(self) -> None:
        bq = _RecordingBigQuery(missing_by_table={SOC_TABLE: ("detected_findings",)})
        cb = _make_gateway(None, bq)
        with mock.patch.object(callbacks.logger, "warning") as warning:
            cb._emit_soc_audit_row(
                request_id="req-2",
                trace_id="trace-2",
                hierarchy=_make_key().metadata,
                served_model="gemini-4-neon",
                model_armor_verdict="BLOCKED",
                redacted_prompt=[],
                redacted_response="[BLOCKED]",
                is_test=True,
                test_actor_email="admin@corp.example",
            )
        self.assertEqual(bq.attempts, 1)
        self.assertEqual(cb._bq_soc_markers_missing_until, 0.0)
        warning.assert_called_once()


if __name__ == "__main__":
    unittest.main()
