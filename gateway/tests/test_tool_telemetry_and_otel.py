"""Unit tests for Layer 1 (gateway wire tool extraction) & Layer 2 (Antigravity OTLP ingest)."""

from __future__ import annotations

import asyncio
import gzip
import json
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

# Reuse dependency stubs installed by test_callbacks when running outside LiteLLM container
from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

import callbacks  # noqa: E402
import otel_ingest  # noqa: E402


class _FakeRequest:
    def __init__(self, body: bytes, headers: Dict[str, str]) -> None:
        self._body = body
        self.headers = {k.lower(): v for k, v in headers.items()}

    async def body(self) -> bytes:
        return self._body


class _FakeBqClient:
    def __init__(self) -> None:
        self.inserted: List[tuple[str, List[Dict[str, Any]]]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.inserted.append((table, list(rows)))
        return []


class TestToolClassifierAndWireExtraction(unittest.TestCase):
    def test_classify_builtin_and_mcp_tools(self) -> None:
        self.assertEqual(otel_ingest.classify_tool_name("read_file"), ("filesystem", None))
        self.assertEqual(otel_ingest.classify_tool_name("run_command"), ("terminal", None))
        self.assertEqual(otel_ingest.classify_tool_name("grep_search"), ("code_search", None))
        self.assertEqual(otel_ingest.classify_tool_name("search_web"), ("web_browser", None))
        self.assertEqual(otel_ingest.classify_tool_name("invoke_subagent"), ("subagent", None))
        self.assertEqual(otel_ingest.classify_tool_name("update_steps"), ("planning", None))
        self.assertEqual(
            otel_ingest.classify_tool_name("mcp__github__list_pull_requests"),
            ("mcp", "github"),
        )
        self.assertEqual(
            otel_ingest.classify_tool_name("mcp_jira_create_issue"),
            ("mcp", "jira"),
        )
        self.assertEqual(
            otel_ingest.classify_tool_name("mcp:slack:post_message"),
            ("mcp", "slack"),
        )
        self.assertEqual(
            otel_ingest.classify_tool_name("custom_tool", "CORTEX_STEP_TYPE_MCP_TOOL"),
            ("mcp", "mcp-server"),
        )

    def test_extract_request_tool_metadata_only_reads_trailing_turn_and_never_leaks_content(self) -> None:
        secret_stdout = "TOP_SECRET_DATABASE_PASSWORD=super-secret-value"
        req = {
            "tools": [
                {
                    "functionDeclarations": [
                        {"name": "read_file", "description": "Read a file", "parameters": {"type": "object"}},
                        {"name": "mcp__github__list_prs", "description": "List GitHub PRs"},
                    ]
                }
            ],
            "contents": [
                {"role": "user", "parts": [{"text": "fix the bug"}]},
                {"role": "model", "parts": [{"functionCall": {"id": "call_old_1", "name": "read_file", "args": {"path": "/etc/passwd"}}}]},
                {
                    "role": "user",
                    "parts": [{"functionResponse": {"id": "call_old_1", "name": "read_file", "response": {"content": "old file content"}}}],
                },
                {"role": "model", "parts": [{"functionCall": {"id": "call_new_2", "name": "run_command", "args": {"cmd": "pytest"}}}]},
                {
                    "role": "user",
                    "parts": [
                        {
                            "functionResponse": {
                                "id": "call_new_2",
                                "name": "run_command",
                                "response": {"error": "exit code 1", "stdout": secret_stdout},
                            }
                        }
                    ],
                },
            ],
        }
        meta = callbacks._extract_request_tool_metadata(req)
        self.assertEqual(meta["declared_tool_count"], 2)
        self.assertEqual(meta["declared_mcp_tool_count"], 1)
        self.assertGreater(meta["tool_schema_est_tokens"], 20)
        # Must NOT re-count old turn's read_file!
        self.assertEqual(len(meta["tool_results"]), 1)
        tr = meta["tool_results"][0]
        self.assertEqual(tr["tool_name"], "run_command")
        self.assertEqual(tr["tool_category"], "terminal")
        self.assertEqual(tr["tool_call_id"], "call_new_2")
        self.assertTrue(tr["is_error"])
        self.assertGreater(tr["result_bytes"], len(secret_stdout))
        self.assertNotIn(secret_stdout, json.dumps(meta))

        # Native GenAI functionResponse omitting `id` inherits normalized id from preceding model turn (stripping __thought__)
        req_no_id = {
            "contents": [
                {"role": "model", "parts": [{"functionCall": {"id": "call_13987__thought__AY89a19SigXYZ", "name": "read_file", "args": {}}}]},
                {"role": "user", "parts": [{"functionResponse": {"name": "read_file", "response": {"content": "ok"}}}]},
            ]
        }
        meta_no_id = callbacks._extract_request_tool_metadata(req_no_id)
        self.assertEqual(len(meta_no_id["tool_results"]), 1)
        self.assertEqual(meta_no_id["tool_results"][0]["tool_call_id"], "call_13987")

    def test_extract_response_tool_calls_genai_and_openai_without_leaking_args(self) -> None:
        secret_arg = "sk-live-secret-token-never-log"
        genai_resp = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "functionCall": {
                                    "id": "fc-101__thought__BASE64SIGNATURE",
                                    "name": "mcp__github__create_issue",
                                    "args": {"body": secret_arg},
                                }
                            }
                        ]
                    }
                }
            ]
        }
        calls = callbacks._extract_response_tool_calls(genai_resp)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["tool_name"], "mcp__github__create_issue")
        self.assertEqual(calls[0]["tool_category"], "mcp")
        self.assertEqual(calls[0]["mcp_server"], "github")
        self.assertEqual(calls[0]["tool_call_id"], "fc-101")
        self.assertGreater(calls[0]["arg_bytes"], len(secret_arg))
        self.assertNotIn(secret_arg, json.dumps(calls))

        openai_resp = {
            "choices": [
                {
                    "message": {
                        "tool_calls": [
                            {
                                "id": "call_oa_1",
                                "function": {"name": "edit_file", "arguments": json.dumps({"content": secret_arg})},
                            }
                        ]
                    }
                }
            ]
        }
        oa_calls = callbacks._extract_response_tool_calls(openai_resp)
        self.assertEqual(len(oa_calls), 1)
        self.assertEqual(oa_calls[0]["tool_name"], "edit_file")
        self.assertEqual(oa_calls[0]["tool_category"], "filesystem")
        self.assertNotIn(secret_arg, json.dumps(oa_calls))

    def test_streaming_sse_captures_genai_tool_calls_and_emits_plane_a_rows(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        fake_bq = _FakeBqClient()
        cb._bq_client = fake_bq
        cb._bq_finops_table = "proj.ag_finops.inference_usage_events"
        cb._bq_tool_usage_table = "proj.ag_finops.tool_usage_events"
        cb._bq_soc_table = ""

        async def _fake_settle_once(_ctx: Any, _actual: int) -> bool:
            return True

        async def _fake_model_cfg(_model: str) -> None:
            return None

        cb._settle_once = _fake_settle_once  # type: ignore[method-assign]
        cb._get_model_config = _fake_model_cfg  # type: ignore[method-assign]

        req_data: Dict[str, Any] = {
            "metadata": {
                "_agy_ctx": callbacks._RequestState({
                    "request_id": "req-stream-1",
                    "trace_id": "a" * 32,
                    "span_id": "b" * 16,
                    "hierarchy": {
                        "org_id": "org-1",
                        "bu_id": "bu-eng",
                        "team_id": "team-core",
                        "user_id": "user-1",
                        "user_email": "alice@corp.internal",
                    },
                    "requested_model": "gemini-4-neon",
                    "served_model": "gemini-4-neon",
                    "budget_action": "ALLOW",
                    "triggered_scope": "",
                    "client_surface": "agy-cli",
                    "auth_method": "virtual_key",
                    "budget_check_ms": 3,
                    "ttft_ms": None,
                    "declared_tool_count": 4,
                    "declared_mcp_tool_count": 1,
                    "tool_schema_est_tokens": 1200,
                    "request_tool_results": [
                        {
                            "tool_name": "read_file",
                            "tool_category": "filesystem",
                            "mcp_server": None,
                            "tool_call_id": "call-prev-1",
                            "result_bytes": 4000,
                            "result_est_tokens": 1000,
                            "is_error": False,
                        }
                    ],
                    "reserved_micro_usd": 250000,
                    "started_at_ms": 1700000000000,
                    "now_iso": "2026-12-15T09:00:00+00:00",
                    "org_tz": "UTC",
                    "_settled": False,
                    "_finops_emitted": False,
                })
            }
        }

        async def _sse_source():
            chunk1 = {
                "candidates": [
                    {"content": {"parts": [{"functionCall": {"id": "call-next-2", "name": "run_command", "args": {"command": "pytest -q"}}}]}}
                ]
            }
            chunk2 = {
                "usageMetadata": {
                    "promptTokenCount": 2500,
                    "cachedContentTokenCount": 500,
                    "candidatesTokenCount": 300,
                    "thoughtsTokenCount": 100,
                }
            }
            yield f"data: {json.dumps(chunk1)}\n\n".encode("utf-8")
            yield f"data: {json.dumps(chunk2)}\n\n".encode("utf-8")

        async def _run() -> None:
            chunks = []
            async for c in cb.async_post_call_streaming_iterator_hook(
                user_api_key_dict=SimpleNamespace(metadata={}),
                response=_sse_source(),
                request_data=req_data,
            ):
                chunks.append(c)
            self.assertEqual(len(chunks), 2)
            await cb.async_log_success_event(req_data, None, 0, 0)

        asyncio.run(_run())
        tables = {t: rows for t, rows in fake_bq.inserted}
        self.assertIn("proj.ag_finops.inference_usage_events", tables)
        self.assertIn("proj.ag_finops.tool_usage_events", tables)
        fin_row = tables["proj.ag_finops.inference_usage_events"][0]
        self.assertEqual(fin_row["tool_call_count"], 1)
        self.assertEqual(json.loads(fin_row["tool_names_json"]), ["run_command"])
        self.assertEqual(fin_row["declared_tool_count"], 4)
        self.assertEqual(fin_row["tool_schema_est_tokens"], 1200)

        tool_rows = tables["proj.ag_finops.tool_usage_events"]
        self.assertEqual(len(tool_rows), 2)
        prop_row = [r for r in tool_rows if r["status"] == "PROPOSED"][0]
        res_row = [r for r in tool_rows if r["status"] == "DONE"][0]
        self.assertEqual(prop_row["tool_name"], "run_command")
        self.assertEqual(prop_row["tool_call_id"], "call-next-2")
        self.assertEqual(prop_row["telemetry_source"], "gateway_wire")
        self.assertGreater(prop_row["attributed_usd"], 0)
        self.assertEqual(res_row["tool_name"], "read_file")
        self.assertEqual(res_row["tool_call_id"], "call-prev-1")
        self.assertEqual(res_row["result_est_tokens"], 1000)
        # Ensure raw shell command argument never appears anywhere
        self.assertNotIn("pytest -q", json.dumps(tool_rows))


class TestOtlpIngestEndpoint(unittest.TestCase):
    def _sample_otlp_json_payload(self) -> Dict[str, Any]:
        return {
            "resourceLogs": [
                {
                    "resource": {
                        "attributes": [
                            {"key": "service.name", "value": {"stringValue": "antigravity"}},
                            {"key": "service.version", "value": {"stringValue": "1.5.31"}},
                            {"key": "antigravity.surface", "value": {"stringValue": "cli"}},
                            # Spoofed email must be ignored in favor of server-side auth hierarchy
                            {"key": "enduser.id", "value": {"stringValue": "spoofed@evil.com"}},
                        ]
                    },
                    "scopeLogs": [
                        {
                            "scope": {"name": "antigravity.language_server", "version": "1.5.31"},
                            "logRecords": [
                                {
                                    "timeUnixNano": "1765790000000000000",
                                    "severityNumber": 9,
                                    "severityText": "INFO",
                                    "traceId": "11" * 16,
                                    "spanId": "22" * 8,
                                    "body": {"stringValue": "antigravity.tool.execution"},
                                    "attributes": [
                                        {"key": "event.name", "value": {"stringValue": "antigravity.tool.execution"}},
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "mcp__github__list_prs"}},
                                        {"key": "gen_ai.tool.call.id", "value": {"stringValue": "call-otlp-99"}},
                                        {"key": "antigravity.step.type", "value": {"stringValue": "CORTEX_STEP_TYPE_MCP_TOOL"}},
                                        {"key": "antigravity.step.status", "value": {"stringValue": "CORTEX_STEP_STATUS_DONE"}},
                                        {"key": "antigravity.duration_ms", "value": {"intValue": "412"}},
                                        {"key": "gen_ai.conversation.id", "value": {"stringValue": "conv-abc"}},
                                        {"key": "antigravity.trajectory_id", "value": {"stringValue": "traj-abc"}},
                                        {"key": "antigravity.execution_id", "value": {"stringValue": "exec-1"}},
                                    ],
                                },
                                {
                                    "timeUnixNano": "1765790005000000000",
                                    "severityNumber": 9,
                                    "severityText": "INFO",
                                    "traceId": "11" * 16,
                                    "body": {"stringValue": "antigravity.execution.completed"},
                                    "attributes": [
                                        {"key": "event.name", "value": {"stringValue": "antigravity.execution.completed"}},
                                        {"key": "antigravity.generator_invocations", "value": {"intValue": "4"}},
                                        {"key": "antigravity.termination_reason", "value": {"stringValue": "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"}},
                                        {"key": "antigravity.duration_ms", "value": {"intValue": "5120"}},
                                    ],
                                },
                                {
                                    "timeUnixNano": "1765790006000000000",
                                    "severityNumber": 13,
                                    "severityText": "WARN",
                                    "body": {"stringValue": "antigravity.hook"},
                                    "attributes": [
                                        {"key": "event.name", "value": {"stringValue": "antigravity.hook"}},
                                        {"key": "antigravity.hook.type", "value": {"stringValue": "PreToolUse"}},
                                        {"key": "antigravity.hook.source", "value": {"stringValue": "builtin"}},
                                        {"key": "antigravity.hook.name", "value": {"stringValue": "safety-guard"}},
                                        {"key": "antigravity.hook.outcome", "value": {"stringValue": "denied"}},
                                        {"key": "antigravity.duration_ms", "value": {"intValue": "18"}},
                                    ],
                                },
                            ],
                        }
                    ],
                }
            ]
        }

    def test_otlp_logs_gzip_json_endpoint_persists_server_verified_hierarchy(self) -> None:
        fake_bq = _FakeBqClient()
        sink = otel_ingest.OtlpToolIngestSink(
            bq_client=fake_bq,
            table_fqn="proj.ag_finops.tool_usage_events",
        )

        async def _fake_auth(_req: Any):
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-core",
                "user_id": "u-alice",
                "user_email": "alice@acme.internal",
            }, "mtls_cert"

        router = otel_ingest.build_otel_router(auth_fn=_fake_auth, sink=sink)
        logs_handler = [r.endpoint for r in router.routes if r.path == "/agy-otel/v1/logs"][0]

        compressed = gzip.compress(json.dumps(self._sample_otlp_json_payload()).encode("utf-8"))
        req = _FakeRequest(
            compressed,
            {"content-type": "application/json", "content-encoding": "gzip"},
        )
        res = asyncio.run(logs_handler(req))
        self.assertEqual(res["acceptedRecords"], 3)
        self.assertEqual(res["persistedRows"], 3)

        rows = fake_bq.inserted[0][1]
        self.assertEqual(len(rows), 3)
        tool_row, turn_row, hook_row = rows
        self.assertEqual(tool_row["user_email"], "alice@acme.internal")
        self.assertEqual(tool_row["auth_method"], "mtls_cert")
        self.assertEqual(tool_row["telemetry_source"], "client_otlp")
        self.assertEqual(tool_row["tool_name"], "mcp__github__list_prs")
        self.assertEqual(tool_row["tool_category"], "mcp")
        self.assertEqual(tool_row["mcp_server"], "github")
        self.assertEqual(tool_row["tool_call_id"], "call-otlp-99")
        self.assertEqual(tool_row["duration_ms"], 412)
        self.assertEqual(tool_row["status"], "DONE")
        self.assertEqual(tool_row["client_surface"], "agy-cli")
        self.assertEqual(tool_row["client_version"], "1.5.31")
        self.assertNotIn("spoofed@evil.com", json.dumps(rows))

        self.assertEqual(turn_row["event_kind"], "agent_turn")
        self.assertEqual(turn_row["generator_invocations"], 4)
        self.assertEqual(hook_row["event_kind"], "hook_execution")
        self.assertEqual(hook_row["status"], "DENIED")

    def test_otlp_payload_size_limit_rejects_oversized_batch(self) -> None:
        huge = b"{" + (b" " * (otel_ingest.MAX_OTLP_BODY_BYTES + 10)) + b"}"
        with self.assertRaises(callbacks.HTTPException) as ctx:
            otel_ingest.parse_otlp_logs_payload(huge, "application/json")
        self.assertEqual(ctx.exception.status_code, 413)

    def test_otlp_unauthenticated_request_fails_closed_401(self) -> None:
        req = _FakeRequest(b"{}", {"content-type": "application/json"})
        with self.assertRaises(callbacks.HTTPException) as ctx:
            asyncio.run(otel_ingest._authenticate_otel_request(req))
        self.assertEqual(ctx.exception.status_code, 401)


if __name__ == "__main__":
    unittest.main()
