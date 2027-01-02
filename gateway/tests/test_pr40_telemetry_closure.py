"""PR #40 Track 4 tests: LiteLLM Gateway Layer 1 + Layer 2 Telemetry Hardening & Local Relay."""

from __future__ import annotations

import asyncio
import base64
import gzip
import hashlib
import hmac
import json
import os
import pathlib
import re
import sys
import time
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Set, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
REPO_DIR = GATEWAY_DIR.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils  # noqa: E402

import callbacks  # noqa: E402
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _sign_es256(priv_key: Any, header: Dict[str, Any], payload: Dict[str, Any]) -> str:
    h_b64 = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    p_b64 = _b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    der_sig = priv_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = asym_utils.decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"{h_b64}.{p_b64}.{_b64url(raw_sig)}"


def _pub_jwk(priv_key: Any, *, kid: Optional[str] = None) -> Dict[str, Any]:
    nums = priv_key.public_key().public_numbers()
    jwk: Dict[str, Any] = {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64url(nums.x.to_bytes(32, "big")),
        "y": _b64url(nums.y.to_bytes(32, "big")),
    }
    if kid:
        jwk["kid"] = kid
        jwk["alg"] = "ES256"
        jwk["use"] = "sig"
    return jwk


class _FakeAsyncRedis:
    def __init__(self) -> None:
        self.kv: Dict[str, Any] = {}
        self.hashes: Dict[str, Dict[str, Any]] = {}

    async def get(self, key: str) -> Any:
        return self.kv.get(key)

    async def set(self, key: str, value: Any, ex: Optional[int] = None, nx: bool = False) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = value
        return True

    async def hget(self, key: str, field: str) -> Any:
        return self.hashes.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[str, Any]:
        return dict(self.hashes.get(key, {}))


class _FakeRequest:
    def __init__(
        self,
        *,
        url: str = "https://gw.example.com/agy-otel/v1/logs",
        method: str = "POST",
        headers: Optional[Dict[str, str]] = None,
        body: bytes = b"",
    ) -> None:
        self.url = url
        self.method = method
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}
        self._body = body

    async def body(self) -> bytes:
        return self._body


class _RecordingBQ:
    def __init__(self) -> None:
        self.inserted: List[Tuple[str, List[Dict[str, Any]]]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.inserted.append((table, list(rows)))
        return []


def _make_ctx(overrides: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    ctx: Dict[str, Any] = {
        "request_id": "req-pr40-1",
        "trace_id": "a" * 32,
        "span_id": "b" * 16,
        "hierarchy": {
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-core",
            "user_id": "u-alice",
            "user_email": "alice@corp.example",
        },
        "requested_model": "claude-sonnet-5-5",
        "served_model": "claude-sonnet-5-5",
        "budget_action": "ALLOW",
        "triggered_scope": "",
        "client_surface": "vscode",
        "client_version": "1.9.0-beta.1+42",
        "programming_language": "typescript",
        "auth_method": "citizen_dpop",
        "budget_check_ms": 2,
        "ttft_ms": None,
        "declared_tool_count": 3,
        "declared_mcp_tool_count": 1,
        "tool_schema_est_tokens": 950,
        "declared_mcp_servers": {"search_tickets": "zendesk"},
        "request_tool_results": [],
        "reserved_micro_usd": 100_000,
        "prompt_est_input_tokens": 500,
        "started_at_ms": int(time.time() * 1000) - 50,
        "now_iso": "2026-12-25T00:00:00+00:00",
        "org_tz": "UTC",
        "_settled": False,
        "_finops_emitted": False,
    }
    if overrides:
        ctx.update(overrides)
    return callbacks._RequestState(ctx)


def _terraform_tool_columns() -> Set[str]:
    text = (REPO_DIR / "infra/terraform/modules/observability/main.tf").read_text(encoding="utf-8")
    start = text.index('resource "google_bigquery_table" "tool_usage_events"')
    return set(re.findall(r'name = "(\w+)", type', text[start : text.index("\n}\n", start)]))


class TestCallbacksLayer1Hardening(unittest.IsolatedAsyncioTestCase):
    async def test_sync_post_call_hook_stashes_usage_and_tools_before_redaction(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        fake_bq = _RecordingBQ()
        cb._bq_client = fake_bq
        cb._bq_finops_table = "proj.ag_finops.inference_usage_events"
        cb._bq_tool_usage_table = "proj.ag_finops.tool_usage_events"
        cb._bq_soc_table = ""

        settled: List[int] = []

        async def _fake_settle(_ctx: Any, actual_micro_usd: int) -> bool:
            settled.append(actual_micro_usd)
            return True

        async def _fake_model_cfg(_m: str) -> None:
            return None

        cb._settle_once = _fake_settle  # type: ignore[method-assign]
        cb._get_model_config = _fake_model_cfg  # type: ignore[method-assign]

        req_data: Dict[str, Any] = {
            "metadata": {
                "_agy_ctx": _make_ctx(),
            }
        }
        anthropic_resp = {
            "content": [
                {"type": "text", "text": "Checking tickets now."},
                {
                    "type": "tool_use",
                    "id": "toolu_01XYZ",
                    "name": "search_tickets",
                    "input": {"query": "CONFIDENTIAL_SECRET_PAYLOAD"},
                },
            ],
            "usage": {
                "input_tokens": 1000,
                "output_tokens": 500,
                "cache_read_input_tokens": 2000,
                "cache_creation_input_tokens": 400,
            },
        }

        ret = await cb.async_post_call_success_hook(
            req_data, SimpleNamespace(metadata={}), anthropic_resp
        )
        self.assertIs(ret, anthropic_resp)
        self.assertIn("_agy_sync_usage", req_data["metadata"])
        self.assertIn("_agy_sync_tool_calls", req_data["metadata"])

        # Simulate LiteLLM `turn_off_message_logging: true` redacting response_obj
        await cb.async_log_success_event(req_data, "redacted-by-litellm", 0, 0)

        self.assertEqual(len(settled), 1)
        self.assertGreater(settled[0], 0)
        tables = {t: rows for t, rows in fake_bq.inserted}
        fin_row = tables["proj.ag_finops.inference_usage_events"][0]
        self.assertEqual(fin_row["input_tokens"], 1000)
        self.assertEqual(fin_row["output_tokens"], 500)
        self.assertEqual(fin_row["cached_input_tokens"], 2000)
        self.assertEqual(fin_row["tool_call_count"], 1)
        self.assertEqual(json.loads(fin_row["tool_names_json"]), ["search_tickets"])

        tool_row = tables["proj.ag_finops.tool_usage_events"][0]
        self.assertEqual(tool_row["tool_name"], "search_tickets")
        # Propagated from declared_mcp_servers despite lacking `mcp__` prefix
        self.assertEqual(tool_row["mcp_server"], "zendesk")
        self.assertEqual(tool_row["tool_category"], "mcp")
        self.assertEqual(tool_row["client_version"], "1.9.0-beta.1+42")
        self.assertEqual(tool_row["programming_language"], "typescript")
        self.assertNotIn("CONFIDENTIAL_SECRET_PAYLOAD", json.dumps(tool_row))

    def test_anthropic_tool_result_and_openai_nameless_tool_lookback(self) -> None:
        secret_out = "SECRET_DB_TOKEN_NEVER_RETAIN"
        anth_req = {
            "tools": [
                {"name": "query_crm", "server_label": "Salesforce_Prod", "input_schema": {"type": "object"}}
            ],
            "messages": [
                {"role": "user", "content": "lookup customer"},
                {
                    "role": "assistant",
                    "content": [
                        {"type": "tool_use", "id": "toolu_old", "name": "read_file", "input": {"path": "a"}}
                    ],
                },
                {
                    "role": "user",
                    "content": [{"type": "tool_result", "tool_use_id": "toolu_old", "content": "old"}],
                },
                {
                    "role": "assistant",
                    "content": [
                        {"type": "tool_use", "id": "toolu_crm_9", "name": "query_crm", "input": {"id": 1}}
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "toolu_crm_9",
                            "is_error": True,
                            "content": [{"type": "text", "text": secret_out}],
                        }
                    ],
                },
            ],
        }
        meta = callbacks._extract_request_tool_metadata(anth_req)
        self.assertEqual(meta["declared_mcp_servers"], {"query_crm": "salesforce_prod"})
        # Only trailing turn after last assistant message
        self.assertEqual(len(meta["tool_results"]), 1)
        tr = meta["tool_results"][0]
        self.assertEqual(tr["tool_name"], "query_crm")
        self.assertEqual(tr["tool_category"], "mcp")
        self.assertEqual(tr["mcp_server"], "salesforce_prod")
        self.assertEqual(tr["tool_call_id"], "toolu_crm_9")
        self.assertTrue(tr["is_error"])
        self.assertGreater(tr["result_bytes"], len(secret_out))
        self.assertGreater(tr["result_est_tokens"], 0)
        self.assertNotIn(secret_out, json.dumps(meta))

        # OpenAI role="tool" lacking `name` resolves via preceding assistant.tool_calls
        oa_req = {
            "messages": [
                {"role": "user", "content": "run tests"},
                {
                    "role": "assistant",
                    "tool_calls": [
                        {"id": "call_oa_77", "type": "function", "function": {"name": "run_command", "arguments": "{}"}}
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": "call_oa_77",
                    "content": "all 42 tests passed",
                },
            ]
        }
        oa_meta = callbacks._extract_request_tool_metadata(oa_req)
        self.assertEqual(len(oa_meta["tool_results"]), 1)
        self.assertEqual(oa_meta["tool_results"][0]["tool_name"], "run_command")
        self.assertEqual(oa_meta["tool_results"][0]["tool_category"], "terminal")
        self.assertEqual(oa_meta["tool_results"][0]["tool_call_id"], "call_oa_77")

    def test_response_tool_calls_anthropic_legacy_function_call_and_responses_api(self) -> None:
        # 1. Anthropic tool_use
        anth = {
            "content": [
                {"type": "tool_use", "id": "tu_1", "name": "edit_file", "input": {"path": "x.py"}}
            ]
        }
        res_anth = callbacks._extract_response_tool_calls(anth)
        self.assertEqual(len(res_anth), 1)
        self.assertEqual(res_anth[0]["tool_name"], "edit_file")
        self.assertEqual(res_anth[0]["tool_call_id"], "tu_1")
        self.assertGreater(res_anth[0]["arg_bytes"], 0)

        # 2. OpenAI legacy choices[*].message.function_call
        legacy = {
            "choices": [
                {"message": {"function_call": {"name": "grep_search", "arguments": '{"q":"foo"}'}}}
            ]
        }
        res_legacy = callbacks._extract_response_tool_calls(legacy)
        self.assertEqual(len(res_legacy), 1)
        self.assertEqual(res_legacy[0]["tool_name"], "grep_search")
        self.assertEqual(res_legacy[0]["tool_category"], "code_search")
        self.assertEqual(res_legacy[0]["arg_bytes"], len('{"q":"foo"}'))

        # 3. OpenAI Responses API output[*] (function_call & mcp_call)
        responses_api = {
            "output": [
                {
                    "type": "function_call",
                    "call_id": "fc_resp_1",
                    "name": "read_file",
                    "arguments": '{"path":"README.md"}',
                },
                {
                    "type": "mcp_call",
                    "id": "mc_resp_2",
                    "name": "list_issues",
                    "server_label": "linear-hq",
                    "arguments": '{"team":"ENG"}',
                },
            ]
        }
        res_resp = callbacks._extract_response_tool_calls(responses_api)
        self.assertEqual(len(res_resp), 2)
        self.assertEqual(res_resp[0]["tool_name"], "read_file")
        self.assertEqual(res_resp[0]["tool_call_id"], "fc_resp_1")
        self.assertEqual(res_resp[1]["tool_name"], "list_issues")
        self.assertEqual(res_resp[1]["tool_category"], "mcp")
        self.assertEqual(res_resp[1]["mcp_server"], "linear-hq")
        self.assertEqual(res_resp[1]["tool_call_id"], "mc_resp_2")

    def test_scan_sse_anthropic_openai_dedup_and_gemini_partial_args(self) -> None:
        # 1. Anthropic SSE content_block_start + input_json_delta
        anth_accum: Dict[int, Dict[str, Any]] = {}
        req: Dict[str, Any] = {"metadata": {}}
        callbacks._scan_sse_payload_for_tools(
            {
                "type": "content_block_start",
                "index": 1,
                "content_block": {"type": "tool_use", "id": "toolu_sse_1", "name": "write_file", "input": {}},
            },
            [],
            anth_accum,
            req,
        )
        callbacks._scan_sse_payload_for_tools(
            {
                "type": "content_block_delta",
                "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": '{"path":"a.py",'},
            },
            [],
            anth_accum,
            req,
        )
        callbacks._scan_sse_payload_for_tools(
            {
                "type": "content_block_delta",
                "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": '"content":"hi"}'},
            },
            [],
            anth_accum,
            req,
        )
        self.assertEqual(anth_accum[1]["tool_name"], "write_file")
        self.assertEqual(anth_accum[1]["tool_call_id"], "toolu_sse_1")
        self.assertEqual(anth_accum[1]["arg_bytes"], len('{"path":"a.py","content":"hi"}'))

        # 2. OpenAI delta.tool_calls + terminal message.tool_calls MUST NOT double-concatenate
        oa_accum: Dict[int, Dict[str, Any]] = {}
        callbacks._scan_sse_payload_for_tools(
            {
                "choices": [
                    {
                        "delta": {
                            "tool_calls": [
                                {"index": 0, "id": "call_1", "function": {"name": "read_file", "arguments": '{"p":'}}
                            ]
                        }
                    }
                ]
            },
            [],
            oa_accum,
            req,
        )
        callbacks._scan_sse_payload_for_tools(
            {
                "choices": [
                    {
                        "delta": {
                            "tool_calls": [{"index": 0, "function": {"arguments": '"x.py"}'}}]
                        }
                    }
                ]
            },
            [],
            oa_accum,
            req,
        )
        callbacks._scan_sse_payload_for_tools(
            {
                "choices": [
                    {
                        "message": {
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "call_1",
                                    "function": {"name": "read_file", "arguments": '{"p":"x.py"}'},
                                }
                            ]
                        }
                    }
                ]
            },
            [],
            oa_accum,
            req,
        )
        self.assertEqual(oa_accum[0]["tool_name"], "read_file")
        self.assertEqual(oa_accum[0]["arg_bytes"], len('{"p":"x.py"}'))

        # 3. Gemini partialArgs / willContinue merges into single tool call
        genai_calls: List[Dict[str, Any]] = []
        callbacks._scan_sse_payload_for_tools(
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "functionCall": {
                                        "id": "fc_g1__thought__SIG",
                                        "name": "write_file",
                                        "partialArgs": [{"jsonPath": "$.path", "stringValue": "app.py"}],
                                        "willContinue": True,
                                    }
                                }
                            ]
                        }
                    }
                ]
            },
            genai_calls,
            {},
            req,
        )
        callbacks._scan_sse_payload_for_tools(
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "functionCall": {
                                        "partialArgs": [{"jsonPath": "$.content", "stringValue": "print(1)"}],
                                        "willContinue": False,
                                    }
                                }
                            ]
                        }
                    }
                ]
            },
            genai_calls,
            {},
            req,
        )
        self.assertEqual(len(genai_calls), 1)
        self.assertEqual(genai_calls[0]["tool_name"], "write_file")
        self.assertEqual(genai_calls[0]["tool_call_id"], "fc_g1")
        self.assertGreater(genai_calls[0]["arg_bytes"], 40)

    def test_client_version_and_programming_language_header_sanitization(self) -> None:
        good_req = {
            "proxy_server_request": {
                "headers": {
                    "X-AGY-Client-Version": "1.10.2-rc.1+build7",
                    "X-AGY-Programming-Language": "TypeScript",
                }
            }
        }
        self.assertEqual(callbacks._extract_client_version(good_req), "1.10.2-rc.1+build7")
        self.assertEqual(callbacks._extract_programming_language(good_req), "typescript")

        bad_req = {
            "proxy_server_request": {
                "headers": {
                    "X-AGY-Client-Version": "1.0; DROP TABLE",
                    "X-AGY-Programming-Language": "python\r\nX-Injected: 1",
                }
            }
        }
        self.assertIsNone(callbacks._extract_client_version(bad_req))
        self.assertIsNone(callbacks._extract_programming_language(bad_req))

    async def test_499_disconnect_and_model_armor_response_block_emit_tool_results_and_schema_fields(
        self,
    ) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        fake_bq = _RecordingBQ()
        cb._bq_client = fake_bq
        cb._bq_finops_table = "proj.ag_finops.inference_usage_events"
        cb._bq_tool_usage_table = "proj.ag_finops.tool_usage_events"
        cb._bq_soc_table = "proj.ag_audit_prompts.prompt_audit_events"

        async def _fake_settle(_ctx: Any, actual_micro_usd: int = 0) -> bool:
            return True

        cb._settle_once = _fake_settle  # type: ignore[method-assign]

        inbound_res = [
            {
                "tool_name": "search_tickets",
                "tool_category": "other",
                "mcp_server": None,
                "tool_call_id": "call-in-1",
                "result_bytes": 400,
                "result_est_tokens": 100,
                "is_error": False,
            }
        ]
        req_499: Dict[str, Any] = {
            "metadata": {
                "_agy_ctx": _make_ctx(
                    {
                        "request_id": "req-499-tool",
                        "declared_tool_count": 7,
                        "tool_schema_est_tokens": 2100,
                        "request_tool_results": inbound_res,
                    }
                )
            }
        }

        async def _disconnecting_stream():
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n'
            raise asyncio.CancelledError()

        with self.assertRaises(asyncio.CancelledError):
            async for _ in cb.async_post_call_streaming_iterator_hook(
                SimpleNamespace(metadata={}), _disconnecting_stream(), req_499
            ):
                pass

        tables_499 = {t: rows for t, rows in fake_bq.inserted}
        fin_499 = tables_499["proj.ag_finops.inference_usage_events"][0]
        self.assertEqual(fin_499["http_status"], 499)
        self.assertEqual(fin_499["declared_tool_count"], 7)
        self.assertEqual(fin_499["tool_schema_est_tokens"], 2100)
        tool_499 = tables_499["proj.ag_finops.tool_usage_events"][0]
        self.assertEqual(tool_499["tool_name"], "search_tickets")
        self.assertEqual(tool_499["mcp_server"], "zendesk")
        self.assertEqual(tool_499["tool_category"], "mcp")
        self.assertEqual(tool_499["declared_tool_count"], 7)

        # Model Armor response-block path
        fake_bq.inserted.clear()
        ma = callbacks.NativeGenAIModelArmorCallback()
        req_ma: Dict[str, Any] = {
            "metadata": {
                "_agy_ctx": _make_ctx(
                    {
                        "request_id": "req-ma-resp-block",
                        "declared_tool_count": 5,
                        "tool_schema_est_tokens": 1500,
                        "request_tool_results": inbound_res,
                    }
                )
            }
        }
        old_hb = callbacks.hierarchical_budget
        try:
            callbacks.hierarchical_budget = cb
            await ma._emit_blocked_audit(
                user_api_key_dict=SimpleNamespace(metadata={}),
                data=req_ma,
                stage="response",
                matched_filters=["rai"],
                sanitized_prompt=[{"role": "user", "text": "hi"}],
            )
        finally:
            callbacks.hierarchical_budget = old_hb

        tables_ma = {t: rows for t, rows in fake_bq.inserted}
        fin_ma = tables_ma["proj.ag_finops.inference_usage_events"][0]
        self.assertEqual(fin_ma["http_status"], 400)
        self.assertEqual(fin_ma["declared_tool_count"], 5)
        self.assertEqual(fin_ma["tool_schema_est_tokens"], 1500)
        tool_ma = tables_ma["proj.ag_finops.tool_usage_events"][0]
        self.assertEqual(tool_ma["tool_name"], "search_tickets")
        self.assertEqual(tool_ma["mcp_server"], "zendesk")
        self.assertEqual(tool_ma["status"], "DONE")

    def test_billing_preserves_cache_creation_with_prompt_tokens_thinking_and_output_multiplier(
        self,
    ) -> None:
        # 1. _usage_obj_to_dict preserves thinking_tokens
        usage_obj = SimpleNamespace(
            prompt_tokens=1000,
            completion_tokens=400,
            thinking_tokens=150,
            cache_creation_input_tokens=200,
        )
        as_dict = callbacks._usage_obj_to_dict(usage_obj)
        self.assertIsNotNone(as_dict)
        assert as_dict is not None
        self.assertEqual(as_dict["thinking_tokens"], 150)

        # 2. OpenAI-shaped usage WITH cache_creation_input_tokens preserves cache creation billing
        mixed_resp = {
            "usage": {
                "prompt_tokens": 100_000,
                "completion_tokens": 10_000,
                "prompt_tokens_details": {"cached_tokens": 20_000},
                "cache_creation_input_tokens": 30_000,
            }
        }
        det = callbacks.HierarchicalBudgetCallback._extract_usage_details(mixed_resp)
        self.assertEqual(det["usage_format"], "openai")
        self.assertEqual(det["cache_creation_tokens"], 30_000)
        cost = callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
            "claude-sonnet-5-5",
            det["input_tokens"],
            det["output_tokens"],
            det["cached_tokens"],
            det["thinking_tokens"],
            pricing_override={
                "input_usd_per_1m": "2.0",
                "output_usd_per_1m": "10.0",
                "cached_input_usd_per_1m": "0.1",
                "cache_creation_input_usd_per_1m": "2.5",
            },
            usage_format=det["usage_format"],
            cache_creation_tokens=det["cache_creation_tokens"],
        )
        # billable_in=50k*2=100k; cached=20k*0.1=2k; cache_create=30k*2.5=75k; out=10k*10=100k -> 277,000
        self.assertEqual(cost, 277_000)

        # 3. Optional long_context_output_multiplier vs fallback to long_context_multiplier
        cost_split = callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
            "gemini-4-neon",
            300_000,
            10_000,
            0,
            0,
            pricing_override={
                "input_usd_per_1m": "2.0",
                "output_usd_per_1m": "10.0",
                "long_context_threshold": "200000",
                "long_context_multiplier": "2.0",
                "long_context_output_multiplier": "1.5",
            },
        )
        # in: 300k * 2.0 * 2.0 = 1,200,000; out: 10k * 10.0 * 1.5 = 150,000 -> 1,350,000
        self.assertEqual(cost_split, 1_350_000)

        cost_compat = callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
            "gemini-4-neon",
            300_000,
            10_000,
            0,
            0,
            pricing_override={
                "input_usd_per_1m": "2.0",
                "output_usd_per_1m": "10.0",
                "long_context_threshold": "200000",
                "long_context_multiplier": "2.0",
            },
        )
        # out defaults to 2.0x -> 1,200,000 + 200,000 = 1,400,000
        self.assertEqual(cost_compat, 1_400_000)

    def test_local_non_bq_relay_invoked_only_without_bq_and_is_non_fatal(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        cb._bq_client = None
        cb._bq_finops_table = ""
        cb._bq_tool_usage_table = ""

        posted: List[Dict[str, Any]] = []

        def _fake_post(url: str, json: Any = None, headers: Any = None, timeout: Any = None) -> Any:
            posted.append({"url": url, "json": json, "headers": headers, "timeout": timeout})
            return SimpleNamespace(status_code=200, json=lambda: {"persistedFinopsEvents": 1, "persistedToolUsageEvents": 1})

        env = {
            "CONTROL_PLANE_INTERNAL_URL": "http://127.0.0.1:8080",
            "AGY_BROKER_RELAY_SECRET": "relay-secret-local-123",
        }
        with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
            callbacks, "httpx", SimpleNamespace(post=_fake_post)
        ):
            cb._emit_finops_row(
                request_id="req-relay-1",
                trace_id="a" * 32,
                hierarchy=_make_ctx()["hierarchy"],
                requested_model="gemini-4-neon",
                served_model="gemini-4-neon",
                budget_action="ALLOW",
                triggered_scope="",
                tokens=(100, 0, 50, 0),
                cost_usd=0.001,
                latency_ms=10,
                http_status=200,
            )
            cb._emit_tool_usage_rows(
                request_id="req-relay-1",
                trace_id="a" * 32,
                hierarchy=_make_ctx()["hierarchy"],
                served_model="gemini-4-neon",
                client_surface="vscode",
                auth_method="citizen_dpop",
                cost_usd=0.001,
                declared_tool_count=1,
                tool_schema_est_tokens=100,
                proposed_tools=[{"tool_name": "read_file", "tool_category": "filesystem", "arg_bytes": 12}],
                tool_results=[],
            )
        self.assertEqual(len(posted), 2)
        self.assertEqual(posted[0]["url"], "http://127.0.0.1:8080/api/v1/internal/telemetry/ingest")
        self.assertEqual(posted[0]["headers"]["X-AGY-Relay-Secret"], "relay-secret-local-123")
        self.assertEqual(len(posted[0]["json"]["finopsEvents"]), 1)
        self.assertEqual(len(posted[1]["json"]["toolUsageEvents"]), 1)

        # Must NOT invoke local relay when BigQuery table IS configured
        posted.clear()
        fake_bq = _RecordingBQ()
        cb._bq_client = fake_bq
        cb._bq_finops_table = "proj.ds.inference_usage_events"
        with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
            callbacks, "httpx", SimpleNamespace(post=_fake_post)
        ):
            cb._emit_finops_row(
                request_id="req-bq-1",
                trace_id="a" * 32,
                hierarchy=_make_ctx()["hierarchy"],
                requested_model="gemini-4-neon",
                served_model="gemini-4-neon",
                budget_action="ALLOW",
                triggered_scope="",
                tokens=(100, 0, 50, 0),
                cost_usd=0.001,
                latency_ms=10,
                http_status=200,
            )
        self.assertEqual(len(posted), 0)
        self.assertEqual(len(fake_bq.inserted), 1)

        # Network errors are non-fatal
        cb._bq_client = None
        cb._bq_finops_table = ""

        def _failing_post(*_a: Any, **_kw: Any) -> Any:
            raise ConnectionError("connection refused")

        with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
            callbacks, "httpx", SimpleNamespace(post=_failing_post)
        ):
            ok = cb._relay_local_telemetry_rows(finops_events=[{"request_id": "r-fail"}])
            self.assertFalse(ok)


class TestOtelAndCustomAuthHardening(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.broker_priv = ec.generate_private_key(ec.SECP256R1())
        self.device_priv = ec.generate_private_key(ec.SECP256R1())
        self.device_jwk = _pub_jwk(self.device_priv)
        self.device_jkt = custom_auth.compute_jwk_thumbprint(self.device_jwk)
        self.fake_redis = _FakeAsyncRedis()
        self.fake_redis.kv[custom_auth.BROKER_JWKS_REDIS_KEY] = json.dumps(
            {"keys": [_pub_jwk(self.broker_priv, kid="k-pr40")]}
        )
        self.fake_redis.kv["agy:user_id:u-alice"] = json.dumps(
            {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-core",
                "user_id": "u-alice",
                "user_email": "alice@corp.example",
                "status": "active",
                "team_active": True,
            }
        )
        custom_auth._reset_caches_for_tests(self.fake_redis)

    def tearDown(self) -> None:
        custom_auth._reset_caches_for_tests(None)

    def _mint_token_and_dpop(self, *, htu: str, method: str = "POST") -> Tuple[str, str]:
        now = int(time.time())
        jwt_str = _sign_es256(
            self.broker_priv,
            {"alg": "ES256", "typ": "at+jwt", "kid": "k-pr40"},
            {
                "iss": custom_auth.BROKER_TOKEN_ISSUER,
                "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
                "sub": "u-alice",
                "did": "dev-pr40-1",
                "email": "alice@corp.example",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-core",
                "cnf": {"jkt": self.device_jkt},
                "iat": now,
                "exp": now + 600,
            },
        )
        token = f"{custom_auth.BROKER_TOKEN_PREFIX}{jwt_str}"
        ath = _b64url(hashlib.sha256(token.encode("utf-8")).digest())
        dpop = _sign_es256(
            self.device_priv,
            {"alg": "ES256", "typ": "dpop+jwt", "jwk": self.device_jwk},
            {
                "jti": f"jti-{time.time_ns()}",
                "htm": method,
                "htu": htu,
                "ath": ath,
                "iat": now,
            },
        )
        return token, dpop

    async def test_otel_exempt_from_ua_check_and_accepts_rfc9449_dpop_scheme(self) -> None:
        self.fake_redis.hashes["agy:ops:settings"] = {
            "enforce_antigravity_client_only": "true",
        }
        htu_logs = "https://gw.example.com/agy-otel/v1/logs"
        token, dpop = self._mint_token_and_dpop(htu=htu_logs)

        # Standard OTel SDK User-Agent + RFC 9449 `Authorization: DPoP <token>` on /agy-otel/v1/logs -> ALLOWED
        req = _FakeRequest(
            url=htu_logs,
            method="POST",
            headers={
                "Authorization": f"DPoP {token}",
                "DPoP": dpop,
                "User-Agent": "OTel-OTLP-Exporter-Go/1.34.0",
            },
        )
        hierarchy, auth_method = await otel_ingest._authenticate_otel_request(req)
        self.assertEqual(auth_method, "citizen_dpop")
        self.assertEqual(hierarchy["user_email"], "alice@corp.example")

        # Non-OTel path with non-Antigravity UA is STILL blocked (403)
        htu_llm = "https://gw.example.com/v1beta/models/gemini-4-neon:generateContent"
        token2, dpop2 = self._mint_token_and_dpop(htu=htu_llm)
        req_blocked = _FakeRequest(
            url=htu_llm,
            method="POST",
            headers={
                "Authorization": f"DPoP {token2}",
                "DPoP": dpop2,
                "User-Agent": "OTel-OTLP-Exporter-Go/1.34.0",
            },
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_ua:
            await custom_auth.user_api_key_auth(req_blocked)
        self.assertEqual(cm_ua.exception.code, 403)

        # Revoked user on /agy-otel/ is STILL fail-closed (401)
        self.fake_redis.kv["agy:revoked:user:u-alice"] = "1"
        token3, dpop3 = self._mint_token_and_dpop(htu=htu_logs)
        req_rev = _FakeRequest(
            url=htu_logs,
            method="POST",
            headers={"Authorization": f"DPoP {token3}", "DPoP": dpop3},
        )
        with self.assertRaises(callbacks.HTTPException) as cm_rev:
            await otel_ingest._authenticate_otel_request(req_rev)
        self.assertEqual(cm_rev.exception.status_code, 401)

    def test_otlp_v15_event_name_expanded_events_kvlist_and_hook_warn_ok_fix(self) -> None:
        payload = {
            "resourceLogs": [
                {
                    "resource": {
                        "attributes": [
                            {"key": "antigravity.surface", "value": {"stringValue": "vscode"}},
                            {"key": "service.version", "value": {"stringValue": "2.1.0"}},
                        ]
                    },
                    "scopeLogs": [
                        {
                            "logRecords": [
                                {
                                    "timeUnixNano": "1765790000000000000",
                                    "severityNumber": 9,
                                    "severityText": "INFO",
                                    "eventName": "gen_ai.client.tool.call",
                                    "body": {"stringValue": "tool finished"},
                                    "attributes": [
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "query_sql"}},
                                        {"key": "mcp.server.name", "value": {"stringValue": "BigQuery-Prod"}},
                                        {"key": "gen_ai.response.model", "value": {"stringValue": "gemini-4-neon"}},
                                        {"key": "gen_ai.tool.arg_bytes", "value": {"intValue": "256"}},
                                        {"key": "gen_ai.tool.result_bytes", "value": {"intValue": "1024"}},
                                        {"key": "gen_ai.client.operation.duration", "value": {"doubleValue": 0.425}},
                                        {
                                            "key": "extra.meta",
                                            "value": {
                                                "kvlistValue": {
                                                    "values": [{"key": "region", "value": {"stringValue": "us"}}]
                                                }
                                            },
                                        },
                                    ],
                                },
                                {
                                    "timeUnixNano": "1765790001000000000",
                                    "severityNumber": 9,
                                    "severityText": "INFO",
                                    "eventName": "agy.tool.execution",
                                    "attributes": [
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "run_command"}},
                                        {"key": "error.code", "value": {"stringValue": "EACCES"}},
                                        {"key": "antigravity.arg_bytes", "value": {"intValue": "40"}},
                                        {"key": "antigravity.result_bytes", "value": {"intValue": "80"}},
                                    ],
                                },
                                {
                                    "timeUnixNano": "1765790002000000000",
                                    "severityNumber": 13,
                                    "severityText": "WARN",
                                    "body": {"stringValue": "antigravity.hook"},
                                    "attributes": [
                                        {"key": "event.name", "value": {"stringValue": "antigravity.hook"}},
                                        {"key": "antigravity.hook.type", "value": {"stringValue": "PreToolUse"}},
                                        {"key": "antigravity.hook.name", "value": {"stringValue": "warn-only"}},
                                        {"key": "antigravity.hook.outcome", "value": {"stringValue": "ok"}},
                                    ],
                                },
                                {
                                    "timeUnixNano": "1765790003000000000",
                                    "severityNumber": 13,
                                    "severityText": "WARN",
                                    "body": {"stringValue": "antigravity.hook"},
                                    "attributes": [
                                        {"key": "event.name", "value": {"stringValue": "antigravity.hook"}},
                                        {"key": "antigravity.hook.type", "value": {"stringValue": "PreToolUse"}},
                                        {"key": "antigravity.hook.name", "value": {"stringValue": "hard-block"}},
                                    ],
                                },
                            ]
                        }
                    ],
                }
            ]
        }
        records, truncated = otel_ingest.parse_otlp_logs_payload_with_stats(
            json.dumps(payload).encode("utf-8"), "application/json"
        )
        self.assertEqual(truncated, 0)
        self.assertEqual(records[0][1]["event_name"], "gen_ai.client.tool.call")
        self.assertEqual(records[0][1]["attributes"]["extra.meta"], {"region": "us"})

        rows = otel_ingest.build_tool_rows_from_otlp_records(
            records, hierarchy=_make_ctx()["hierarchy"], auth_method="citizen_dpop"
        )
        self.assertEqual(len(rows), 4)
        r0, r1, r_warn_ok, r_warn_implicit = rows

        self.assertEqual(r0["tool_name"], "query_sql")
        self.assertEqual(r0["tool_category"], "mcp")
        self.assertEqual(r0["mcp_server"], "bigquery-prod")
        self.assertEqual(r0["served_model"], "gemini-4-neon")
        self.assertEqual(r0["arg_bytes"], 256)
        self.assertEqual(r0["result_bytes"], 1024)
        self.assertEqual(r0["result_est_tokens"], 256)
        self.assertEqual(r0["duration_ms"], 425)

        self.assertEqual(r1["tool_name"], "run_command")
        self.assertEqual(r1["error_code"], "EACCES")
        self.assertEqual(r1["status"], "ERROR")
        self.assertEqual(r1["arg_bytes"], 40)
        self.assertEqual(r1["result_bytes"], 80)

        # WARN severity does NOT override explicit outcome == "ok" to DENIED
        self.assertEqual(r_warn_ok["status"], "DONE")
        # WARN severity with no explicit outcome still maps to DENIED
        self.assertEqual(r_warn_implicit["status"], "DENIED")

        # Verify all emitted keys match Terraform tool_usage_events schema
        tf_cols = _terraform_tool_columns()
        for row in rows:
            self.assertEqual(sorted(set(row.keys()) - tf_cols), [])

    async def test_otlp_metrics_endpoint_gzip_and_extraction_returns_200_empty_dict(self) -> None:
        fake_bq = _RecordingBQ()
        sink = otel_ingest.OtlpToolIngestSink(
            bq_client=fake_bq, table_fqn="proj.ag_finops.tool_usage_events"
        )

        async def _ok_auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return _make_ctx()["hierarchy"], "citizen_dpop"

        router = otel_ingest.build_otel_router(auth_fn=_ok_auth, sink=sink)
        metrics_ep = [r.endpoint for r in router.routes if r.path == "/agy-otel/v1/metrics"][0]

        metrics_payload = {
            "resourceMetrics": [
                {
                    "resource": {
                        "attributes": [
                            {"key": "antigravity.surface", "value": {"stringValue": "cli"}}
                        ]
                    },
                    "scopeMetrics": [
                        {
                            "metrics": [
                                {
                                    "name": "gen_ai.client.tool.call.duration",
                                    "unit": "s",
                                    "histogram": {
                                        "dataPoints": [
                                            {
                                                "timeUnixNano": "1765790000000000000",
                                                "count": 2,
                                                "sum": 0.5,
                                                "attributes": [
                                                    {"key": "gen_ai.tool.name", "value": {"stringValue": "read_file"}},
                                                    {"key": "gen_ai.response.model", "value": {"stringValue": "gemini-4-hydrogen"}},
                                                ],
                                            }
                                        ]
                                    },
                                },
                                {
                                    "name": "process.cpu.usage",
                                    "unit": "1",
                                    "gauge": {"dataPoints": [{"asDouble": 0.4, "attributes": []}]},
                                },
                            ]
                        }
                    ],
                }
            ]
        }
        compressed = gzip.compress(json.dumps(metrics_payload).encode("utf-8"))
        res = await metrics_ep(
            _FakeRequest(
                url="https://gw.example.com/agy-otel/v1/metrics",
                headers={"content-type": "application/json", "content-encoding": "gzip"},
                body=compressed,
            )
        )
        self.assertEqual(res, {})
        self.assertEqual(len(fake_bq.inserted), 1)
        m_rows = fake_bq.inserted[0][1]
        self.assertEqual(len(m_rows), 1)
        self.assertEqual(m_rows[0]["tool_name"], "read_file")
        self.assertEqual(m_rows[0]["duration_ms"], 250)
        self.assertEqual(m_rows[0]["served_model"], "gemini-4-hydrogen")
        self.assertEqual(sorted(set(m_rows[0].keys()) - _terraform_tool_columns()), [])

    async def test_otlp_traces_extracts_tool_spans_and_strips_spoofed_enduser_id(self) -> None:
        fake_bq = _RecordingBQ()
        sink = otel_ingest.OtlpToolIngestSink(
            bq_client=fake_bq, table_fqn="proj.ag_finops.tool_usage_events"
        )
        forwarded: List[Tuple[bytes, str, str]] = []

        async def _capture_fwd(body: bytes, ct: str, ce: str) -> None:
            forwarded.append((body, ct, ce))

        async def _ok_auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return _make_ctx()["hierarchy"], "citizen_dpop"

        router = otel_ingest.build_otel_router(auth_fn=_ok_auth, sink=sink)
        traces_ep = [r.endpoint for r in router.routes if r.path == "/agy-otel/v1/traces"][0]

        trace_payload = {
            "resourceSpans": [
                {
                    "resource": {
                        "attributes": [
                            {"key": "enduser.id", "value": {"stringValue": "spoofed@evil.example"}},
                            {"key": "antigravity.surface", "value": {"stringValue": "vscode"}},
                        ]
                    },
                    "scopeSpans": [
                        {
                            "spans": [
                                {
                                    "traceId": "11" * 16,
                                    "spanId": "22" * 8,
                                    "name": "execute_tool run_command",
                                    "startTimeUnixNano": "1765790000000000000",
                                    "endTimeUnixNano": "1765790000350000000",
                                    "status": {"code": 1},
                                    "attributes": [
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "run_command"}},
                                        {"key": "gen_ai.tool.call.id", "value": {"stringValue": "call-tr-1"}},
                                        {"key": "enduser.id", "value": {"stringValue": "spoofed-span@evil.example"}},
                                    ],
                                }
                            ]
                        }
                    ],
                }
            ]
        }

        with mock.patch.object(sink, "forward_traces_to_sidecar", side_effect=_capture_fwd):
            res = await traces_ep(
                _FakeRequest(
                    url="https://gw.example.com/agy-otel/v1/traces",
                    headers={"content-type": "application/json"},
                    body=json.dumps(trace_payload).encode("utf-8"),
                )
            )
            self.assertEqual(res, {"partialSuccess": {}})
            if otel_ingest._trace_bg_tasks:
                await asyncio.gather(*list(otel_ingest._trace_bg_tasks))

        # Tool row persisted with server-verified identity
        self.assertEqual(len(fake_bq.inserted), 1)
        sp_row = fake_bq.inserted[0][1][0]
        self.assertEqual(sp_row["tool_name"], "run_command")
        self.assertEqual(sp_row["tool_category"], "terminal")
        self.assertEqual(sp_row["duration_ms"], 350)
        self.assertEqual(sp_row["user_email"], "alice@corp.example")
        self.assertEqual(sorted(set(sp_row.keys()) - _terraform_tool_columns()), [])

        # Forwarded JSON replaced spoofed enduser.id with authenticated user_id everywhere (GW-14)
        self.assertEqual(len(forwarded), 1)
        fwd_str = forwarded[0][0].decode("utf-8")
        self.assertNotIn("spoofed@evil.example", fwd_str)
        self.assertNotIn("spoofed-span@evil.example", fwd_str)
        fwd_obj = json.loads(fwd_str)
        res_attrs = {
            a["key"]: a["value"].get("stringValue")
            for a in fwd_obj["resourceSpans"][0]["resource"]["attributes"]
        }
        self.assertEqual(res_attrs.get("enduser.id"), "u-alice")
        self.assertEqual(res_attrs.get("user.id"), "u-alice")
        span_attrs = {
            a["key"]: a["value"].get("stringValue")
            for a in fwd_obj["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["attributes"]
        }
        self.assertEqual(span_attrs.get("enduser.id"), "u-alice")

    async def test_otlp_logs_relays_to_control_plane_when_bq_unset_and_reports_persisted_rows(
        self,
    ) -> None:
        sink = otel_ingest.OtlpToolIngestSink(bq_client=None, table_fqn="")

        async def _ok_auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return _make_ctx()["hierarchy"], "citizen_dpop"

        router = otel_ingest.build_otel_router(auth_fn=_ok_auth, sink=sink)
        logs_ep = [r.endpoint for r in router.routes if r.path == "/agy-otel/v1/logs"][0]

        captured: List[Dict[str, Any]] = []

        def _fake_post(url: str, json: Any = None, headers: Any = None, timeout: Any = None) -> Any:
            captured.append({"url": url, "json": json, "headers": headers, "timeout": timeout})
            return SimpleNamespace(
                status_code=200,
                json=lambda: {"persistedToolUsageEvents": len(json.get("toolUsageEvents") or [])},
            )

        payload = {
            "resourceLogs": [
                {
                    "resource": {"attributes": []},
                    "scopeLogs": [
                        {
                            "logRecords": [
                                {
                                    "eventName": "antigravity.tool.execution",
                                    "attributes": [
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "read_file"}}
                                    ],
                                },
                                {
                                    "eventName": "antigravity.tool.execution",
                                    "attributes": [
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "edit_file"}}
                                    ],
                                },
                            ]
                        }
                    ],
                }
            ]
        }

        expected_hmac = hmac.new(
            b"master-key-local", b"agy-broker-relay-v1", hashlib.sha256
        ).hexdigest()
        with mock.patch.dict(
            os.environ,
            {
                "BQ_TOOL_USAGE_TABLE": "",
                "BQ_FINOPS_TABLE": "",
                "CONTROL_PLANE_INTERNAL_URL": "http://127.0.0.1:8080",
                "AGY_BROKER_RELAY_SECRET": "",
                "LITELLM_MASTER_KEY": "master-key-local",
            },
            clear=False,
        ), mock.patch.object(otel_ingest, "httpx", SimpleNamespace(post=_fake_post)):
            res = await logs_ep(
                _FakeRequest(
                    url="https://gw.example.com/agy-otel/v1/logs",
                    headers={"content-type": "application/json"},
                    body=json.dumps(payload).encode("utf-8"),
                )
            )

        self.assertEqual(res["acceptedRecords"], 2)
        self.assertEqual(res["persistedRows"], 2)
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0]["url"], "http://127.0.0.1:8080/api/v1/internal/telemetry/ingest")
        self.assertEqual(captured[0]["headers"]["X-AGY-Relay-Secret"], expected_hmac)
        self.assertEqual(len(captured[0]["json"]["toolUsageEvents"]), 2)

    async def test_otlp_logs_propagates_client_version_surface_and_language_headers(self) -> None:
        fake_bq = _RecordingBQ()
        sink = otel_ingest.OtlpToolIngestSink(
            bq_client=fake_bq, table_fqn="proj.ag_finops.tool_usage_events"
        )

        async def _ok_auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return _make_ctx()["hierarchy"], "citizen_dpop"

        router = otel_ingest.build_otel_router(auth_fn=_ok_auth, sink=sink)
        logs_ep = [r.endpoint for r in router.routes if r.path == "/agy-otel/v1/logs"][0]

        payload = {
            "resourceLogs": [
                {
                    "resource": {"attributes": []},
                    "scopeLogs": [
                        {
                            "logRecords": [
                                {
                                    "eventName": "gen_ai.tool.call",
                                    "attributes": [
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "read_file"}}
                                    ],
                                }
                            ]
                        }
                    ],
                }
            ]
        }
        res = await logs_ep(
            _FakeRequest(
                url="https://gw.example.com/agy-otel/v1/logs",
                headers={
                    "content-type": "application/json",
                    "X-AGY-Client-Version": "1.11.0+pr40",
                    "X-AGY-Client-Surface": "antigravity-ide",
                    "X-AGY-Programming-Language": "TypeScript",
                    "X-AGY-Repo": "acme/web-portal",
                    "X-AGY-Project": "core:ui",
                    "X-AGY-Workflow": "interactive_ide",
                    "X-AGY-Conversation-Id": "agy-vsix-conv-1",
                },
                body=json.dumps(payload).encode("utf-8"),
            )
        )
        self.assertEqual(res["persistedRows"], 1)
        row = fake_bq.inserted[0][1][0]
        self.assertEqual(row["client_version"], "1.11.0+pr40")
        self.assertEqual(row["client_surface"], "antigravity-ide")
        self.assertEqual(row["programming_language"], "typescript")
        self.assertEqual(row["repo_slug"], "acme/web-portal")
        self.assertEqual(row["project_tag"], "core:ui")
        self.assertEqual(row["conversation_id"], "agy-vsix-conv-1")
        self.assertEqual(sorted(set(row.keys()) - _terraform_tool_columns()), [])

    async def test_model_armor_unavailable_relays_finops_when_bq_unset(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        cb._bq_client = None
        cb._bq_finops_table = ""
        cb._bq_tool_usage_table = ""

        async def _fake_settle(_ctx: Any, actual_micro_usd: int = 0) -> bool:
            return True

        cb._settle_once = _fake_settle  # type: ignore[method-assign]

        posted: List[Dict[str, Any]] = []

        def _fake_post(url: str, json: Any = None, headers: Any = None, timeout: Any = None) -> Any:
            posted.append({"url": url, "json": json, "headers": headers})
            return SimpleNamespace(status_code=200)

        ma = callbacks.NativeGenAIModelArmorCallback()
        req_ma: Dict[str, Any] = {
            "metadata": {
                "_agy_ctx": _make_ctx({"request_id": "req-ma-503-relay"}),
            }
        }
        old_hb = callbacks.hierarchical_budget
        try:
            callbacks.hierarchical_budget = cb
            with mock.patch.dict(
                os.environ,
                {
                    "CONTROL_PLANE_INTERNAL_URL": "http://127.0.0.1:8080",
                    "AGY_BROKER_RELAY_SECRET": "relay-secret-ma-503",
                },
                clear=False,
            ), mock.patch.object(callbacks, "httpx", SimpleNamespace(post=_fake_post)):
                await ma._handle_model_armor_unavailable(
                    user_api_key_dict=SimpleNamespace(metadata={}),
                    data=req_ma,
                    stage="prompt",
                )
                await asyncio.sleep(0.05)
        finally:
            callbacks.hierarchical_budget = old_hb

        self.assertEqual(len(posted), 1)
        self.assertEqual(posted[0]["json"]["finopsEvents"][0]["request_id"], "req-ma-503-relay")
        self.assertEqual(posted[0]["json"]["finopsEvents"][0]["http_status"], 503)


if __name__ == "__main__":
    unittest.main()
