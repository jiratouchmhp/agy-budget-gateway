"""Wave 3 Gateway Tests: Repo/Project/Workflow/Session Attribution, Shadow Enforcement Mode,
Custom Fiscal Billing Cycle Day, and Model Armor 128-Char Sliding Overlap + Structured SSE Error Frame.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import gzip
import json
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
TESTS_DIR = pathlib.Path(__file__).resolve().parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402

import callbacks  # noqa: E402
import otel_ingest  # noqa: E402


# ---------------------------------------------------------------------------
# Shared test doubles
# ---------------------------------------------------------------------------
class _Wave3FakeRedis:
    """In-memory async Redis supporting hashes, kv, lists, and Lua stub responses."""

    def __init__(
        self,
        *,
        check_result: Optional[List[Any]] = None,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        kv: Optional[Dict[str, str]] = None,
    ) -> None:
        self.check_result = list(check_result) if check_result is not None else ["ALLOW", "", 10, ""]
        self.hashes: Dict[str, Dict[str, str]] = {
            k: dict(v) for k, v in (hashes or {}).items()
        }
        self.kv: Dict[str, str] = dict(kv or {})
        self.lists: Dict[str, List[str]] = {}
        self.eval_calls: List[Dict[str, Any]] = []

    async def script_load(self, _src: str) -> str:
        return "wave3-sha"

    async def get(self, key: str) -> Optional[str]:
        return self.kv.get(key)

    async def set(
        self,
        key: str,
        value: str,
        ex: Optional[int] = None,
        nx: bool = False,
    ) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = str(value)
        return True

    async def incrby(self, key: str, amount: int) -> int:
        nxt = int(self.kv.get(key, "0")) + int(amount)
        self.kv[key] = str(nxt)
        return nxt

    async def expire(self, _key: str, _ttl: int) -> int:
        return 1

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def lpush(self, key: str, value: str) -> int:
        lst = self.lists.setdefault(key, [])
        lst.insert(0, value)
        return len(lst)

    async def ltrim(self, key: str, start: int, end: int) -> bool:
        if key in self.lists:
            self.lists[key] = self.lists[key][start : end + 1]
        return True

    async def evalsha(self, sha: str, numkeys: int, *args: Any) -> List[Any]:
        keys = list(args[:numkeys])
        argv = list(args[numkeys:])
        self.eval_calls.append({"sha": sha, "numkeys": numkeys, "keys": keys, "argv": argv})
        if argv and argv[0] == "SETTLE":
            return ["OK"]
        return list(self.check_result)


class _FakeBQClient:
    def __init__(self) -> None:
        self.inserts: List[Dict[str, Any]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.inserts.append({"table": table, "rows": list(rows)})
        return []


class _FakeOtlpRequest:
    def __init__(self, body: bytes, headers: Dict[str, str]) -> None:
        self._body = body
        self.headers = {k.lower(): v for k, v in headers.items()}

    async def body(self) -> bytes:
        return self._body


def _make_user_key(
    *,
    user_id: str = "u-alice",
    email: str = "alice@corp.internal",
    team_id: str = "team-platform",
    bu_id: str = "bu-eng",
    org_id: str = "org-acme",
    auth_phase: str = "citizen_dpop",
    api_key: str = "dpop:dev-1234",
    client_surface: Optional[str] = None,
) -> SimpleNamespace:
    meta: Dict[str, Any] = {
        "org_id": org_id,
        "bu_id": bu_id,
        "team_id": team_id,
        "user_id": user_id,
        "user_email": email,
        "auth_phase": auth_phase,
    }
    if client_surface is not None:
        meta["client_surface"] = client_surface
    return SimpleNamespace(
        api_key=api_key,
        user_id=user_id,
        team_id=team_id,
        metadata=meta,
    )


def _make_budget_cb(
    fake_redis: _Wave3FakeRedis,
    *,
    bq: Optional[_FakeBQClient] = None,
) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = fake_redis
    cb._lua_sha = "wave3-sha"
    cb._bq_client = bq
    cb._bq_finops_table = "demo.ag_finops.inference_usage_events" if bq is not None else ""
    cb._bq_tool_usage_table = "demo.ag_finops.tool_usage_events" if bq is not None else ""
    cb._bq_soc_table = "demo.ag_audit_prompts.prompt_audit_events" if bq is not None else ""
    return cb


def _ma_pass() -> Dict[str, Any]:
    return {
        "sanitizationResult": {
            "invocationResult": "SUCCESS",
            "filterMatchState": "NO_MATCH_FOUND",
            "filterResults": {},
        }
    }


def _ma_mask(masked_text: str, info_types: Optional[List[str]] = None) -> Dict[str, Any]:
    return {
        "sanitizationResult": {
            "invocationResult": "SUCCESS",
            "filterMatchState": "MATCH_FOUND",
            "filterResults": {
                "sdp": {
                    "sdpFilterResult": {
                        "deidentifyResult": {
                            "matchState": "MATCH_FOUND",
                            "data": {"text": masked_text},
                            "infoTypes": info_types or ["US_SOCIAL_SECURITY_NUMBER"],
                        }
                    }
                }
            },
        }
    }


def _ma_block(filter_name: str = "sdp") -> Dict[str, Any]:
    if filter_name == "sdp":
        return {
            "sanitizationResult": {
                "invocationResult": "SUCCESS",
                "filterMatchState": "MATCH_FOUND",
                "filterResults": {
                    "sdp": {
                        "sdpFilterResult": {
                            "inspectResult": {"matchState": "MATCH_FOUND"}
                        }
                    }
                },
            }
        }
    return {
        "sanitizationResult": {
            "invocationResult": "SUCCESS",
            "filterMatchState": "MATCH_FOUND",
            "filterResults": {
                filter_name: {f"{filter_name}FilterResult": {"matchState": "MATCH_FOUND"}}
            },
        }
    }


# ---------------------------------------------------------------------------
# 1. Repo / Project / Workflow / Session Attribution Tests
# ---------------------------------------------------------------------------
class AttributionHeaderExtractionAndPersistenceTests(unittest.IsolatedAsyncioTestCase):
    def test_extract_attribution_headers_case_insensitive_and_sources(self) -> None:
        # From proxy_server_request.headers (mixed case)
        req_proxy = {
            "proxy_server_request": {
                "headers": {
                    "x-agy-repo": "  acme-corp/payments-api.v2  ",
                    "X-AGY-PROJECT": "finops:q4_migration-1",
                    "x-AGY-Workflow": "BACKGROUND_SUBAGENT",
                    "X-AGY-Conversation-Id": "conv:2026-12-22_abc.99",
                }
            }
        }
        res = callbacks._extract_attribution_headers(req_proxy)
        self.assertEqual(res["repo_slug"], "acme-corp/payments-api.v2")
        self.assertEqual(res["project_tag"], "finops:q4_migration-1")
        self.assertEqual(res["workflow_type"], "background_subagent")
        self.assertEqual(res["conversation_id"], "conv:2026-12-22_abc.99")

        # From metadata.headers + X-AGY-Session-Id fallback when Conversation-Id absent
        req_meta = {
            "metadata": {
                "headers": {
                    "X-AGY-Repo": "/org/sub/service/",
                    "x-agy-project": "proj-alpha",
                    "X-AGY-Workflow": "api",
                    "X-AGY-Session-Id": "sess-987654",
                }
            }
        }
        res_meta = callbacks._extract_attribution_headers(req_meta)
        self.assertEqual(res_meta["repo_slug"], "org/sub/service")
        self.assertEqual(res_meta["project_tag"], "proj-alpha")
        self.assertEqual(res_meta["workflow_type"], "api")
        self.assertEqual(res_meta["conversation_id"], "sess-987654")

    def test_extract_attribution_headers_defaults_and_ci_workload_workflow(self) -> None:
        # Default workflow is interactive_ide
        res_default = callbacks._extract_attribution_headers({})
        self.assertIsNone(res_default["repo_slug"])
        self.assertIsNone(res_default["project_tag"])
        self.assertEqual(res_default["workflow_type"], "interactive_ide")
        self.assertIsNone(res_default["conversation_id"])

        # ci_workload surface defaults workflow_type to ci_agent
        res_ci = callbacks._extract_attribution_headers(
            {"proxy_server_request": {"headers": {"X-AGY-Client-Surface": "ci_workload"}}}
        )
        self.assertEqual(res_ci["workflow_type"], "ci_agent")

        res_ci_arg = callbacks._extract_attribution_headers({}, client_surface="ci_workload")
        self.assertEqual(res_ci_arg["workflow_type"], "ci_agent")

        # Explicit valid workflow overrides default even for ci_workload
        res_ci_override = callbacks._extract_attribution_headers(
            {"metadata": {"headers": {"X-AGY-Workflow": "api"}}},
            client_surface="ci_workload",
        )
        self.assertEqual(res_ci_override["workflow_type"], "api")

    def test_extract_attribution_headers_sanitizes_injections_and_length_bounds(self) -> None:
        # Injection payloads MUST be rejected to None (and workflow falls back to safe default)
        evil_req = {
            "proxy_server_request": {
                "headers": {
                    "X-AGY-Repo": "acme/repo'; DROP TABLE inference_usage_events;--",
                    "X-AGY-Project": "proj\r\nX-Injected: true",
                    "X-AGY-Workflow": "interactive_ide; rm -rf /",
                    "X-AGY-Conversation-Id": "<script>alert(1)</script>",
                }
            }
        }
        res_evil = callbacks._extract_attribution_headers(evil_req)
        self.assertIsNone(res_evil["repo_slug"])
        self.assertIsNone(res_evil["project_tag"])
        self.assertEqual(res_evil["workflow_type"], "interactive_ide")
        self.assertIsNone(res_evil["conversation_id"])

        # Path traversal and control characters rejected
        traversal_req = {
            "metadata": {
                "headers": {
                    "X-AGY-Repo": "../../etc/passwd",
                    "X-AGY-Project": "proj\x00bad",
                    "X-AGY-Session-Id": "sess\twith\ntabs",
                }
            }
        }
        res_trav = callbacks._extract_attribution_headers(traversal_req)
        self.assertIsNone(res_trav["repo_slug"])
        self.assertIsNone(res_trav["project_tag"])
        self.assertIsNone(res_trav["conversation_id"])

        # Overly long valid-charset tokens are bounded cleanly to 128 / 64 / 128
        long_req = {
            "proxy_server_request": {
                "headers": {
                    "X-AGY-Repo": "org/" + ("r" * 200),
                    "X-AGY-Project": "p" * 120,
                    "X-AGY-Conversation-Id": "c" * 200,
                }
            }
        }
        res_long = callbacks._extract_attribution_headers(long_req)
        self.assertEqual(len(res_long["repo_slug"] or ""), 128)
        self.assertEqual(len(res_long["project_tag"] or ""), 64)
        self.assertEqual(len(res_long["conversation_id"] or ""), 128)

    async def test_attribution_persisted_to_finops_bq_tool_rows_and_structured_logs(self) -> None:
        fake_redis = _Wave3FakeRedis(check_result=["ALLOW", "", 15, ""])
        fake_bq = _FakeBQClient()
        cb = _make_budget_cb(fake_redis, bq=fake_bq)
        user = _make_user_key(auth_phase="ci_workload", api_key="sa:ci-bot", client_surface="ci_workload")

        req_data: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "Run CI check"}]}],
            "proxy_server_request": {
                "headers": {
                    "X-AGY-Repo": "acme/checkout-service",
                    "X-AGY-Project": "payments:pci-2026",
                    "X-AGY-Conversation-Id": "ci-run-44881",
                }
            },
        }
        out = await cb.async_pre_call_hook(user, None, req_data, "generate_content")
        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["repo_slug"], "acme/checkout-service")
        self.assertEqual(ctx["project_tag"], "payments:pci-2026")
        self.assertEqual(ctx["workflow_type"], "ci_agent")  # auto-defaulted from ci_workload!
        self.assertEqual(ctx["conversation_id"], "ci-run-44881")

        response_obj = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"functionCall": {"id": "fc-1", "name": "run_command", "args": {"cmd": "pytest"}}}
                        ]
                    }
                }
            ],
            "usageMetadata": {
                "promptTokenCount": 1000,
                "candidatesTokenCount": 200,
            },
        }
        captured_logs: List[Dict[str, Any]] = []
        orig_log = callbacks._structured_logger.info

        def _capture_info(msg: str, *args: Any, **kwargs: Any) -> None:
            try:
                captured_logs.append(json.loads(msg))
            except Exception:
                pass
            orig_log(msg, *args, **kwargs)

        with mock.patch.object(callbacks._structured_logger, "info", side_effect=_capture_info):
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": out["metadata"]}},
                response_obj=response_obj,
                start_time=0.0,
                end_time=1.0,
            )

        finops_rows = [
            r for ins in fake_bq.inserts if "inference_usage_events" in ins["table"] for r in ins["rows"]
        ]
        tool_rows = [
            r for ins in fake_bq.inserts if "tool_usage_events" in ins["table"] for r in ins["rows"]
        ]
        self.assertEqual(len(finops_rows), 1)
        self.assertEqual(finops_rows[0]["repo_slug"], "acme/checkout-service")
        self.assertEqual(finops_rows[0]["project_tag"], "payments:pci-2026")
        self.assertEqual(finops_rows[0]["workflow_type"], "ci_agent")
        self.assertEqual(finops_rows[0]["conversation_id"], "ci-run-44881")

        self.assertEqual(len(tool_rows), 1)
        self.assertEqual(tool_rows[0]["repo_slug"], "acme/checkout-service")
        self.assertEqual(tool_rows[0]["project_tag"], "payments:pci-2026")
        self.assertEqual(tool_rows[0]["workflow_type"], "ci_agent")
        self.assertEqual(tool_rows[0]["conversation_id"], "ci-run-44881")

        completed_logs = [lg for lg in captured_logs if lg.get("message") == "Gateway inference completed"]
        self.assertEqual(len(completed_logs), 1)
        self.assertEqual(completed_logs[0]["repo_slug"], "acme/checkout-service")
        self.assertEqual(completed_logs[0]["project_tag"], "payments:pci-2026")
        self.assertEqual(completed_logs[0]["workflow_type"], "ci_agent")
        self.assertEqual(completed_logs[0]["conversation_id"], "ci-run-44881")

    def test_otel_ingest_persists_sanitized_attribution_from_headers_and_attributes(self) -> None:
        fake_bq = _FakeBQClient()
        sink = otel_ingest.OtlpToolIngestSink(
            bq_client=fake_bq,
            table_fqn="demo.ag_finops.tool_usage_events",
        )

        async def _fake_auth(_req: Any):
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-core",
                "user_id": "u-alice",
                "user_email": "alice@corp.internal",
            }, "mtls_cert"

        router = otel_ingest.build_otel_router(auth_fn=_fake_auth, sink=sink)
        logs_handler = [r.endpoint for r in router.routes if r.path == "/agy-otel/v1/logs"][0]

        payload = {
            "resourceLogs": [
                {
                    "resource": {
                        "attributes": [
                            {"key": "antigravity.surface", "value": {"stringValue": "vscode"}},
                        ]
                    },
                    "scopeLogs": [
                        {
                            "logRecords": [
                                {
                                    "timeUnixNano": "1765790000000000000",
                                    "body": {"stringValue": "antigravity.tool.execution"},
                                    "attributes": [
                                        {"key": "event.name", "value": {"stringValue": "antigravity.tool.execution"}},
                                        {"key": "gen_ai.tool.name", "value": {"stringValue": "read_file"}},
                                    ],
                                }
                            ]
                        }
                    ],
                }
            ]
        }
        compressed = gzip.compress(json.dumps(payload).encode("utf-8"))
        req = _FakeOtlpRequest(
            compressed,
            {
                "content-type": "application/json",
                "content-encoding": "gzip",
                "X-AGY-Repo": "acme/frontend-web",
                "X-AGY-Project": "launch:wave3",
                "X-AGY-Workflow": "background_subagent",
                "X-AGY-Session-Id": "sess-otlp-777",
            },
        )
        res = asyncio.run(logs_handler(req))
        self.assertEqual(res["persistedRows"], 1)
        row = fake_bq.inserts[0]["rows"][0]
        self.assertEqual(row["repo_slug"], "acme/frontend-web")
        self.assertEqual(row["project_tag"], "launch:wave3")
        self.assertEqual(row["workflow_type"], "background_subagent")
        self.assertEqual(row["conversation_id"], "sess-otlp-777")

        # Verify injection payloads on OTLP headers are rejected cleanly
        req_bad = _FakeOtlpRequest(
            compressed,
            {
                "content-type": "application/json",
                "content-encoding": "gzip",
                "X-AGY-Repo": "../../etc/passwd",
                "X-AGY-Project": "bad; DROP TABLE",
                "X-AGY-Workflow": "not_allowed",
                "X-AGY-Conversation-Id": "conv\r\nInjected: 1",
            },
        )
        res_bad = asyncio.run(logs_handler(req_bad))
        self.assertEqual(res_bad["persistedRows"], 1)
        bad_row = fake_bq.inserts[1]["rows"][0]
        self.assertIsNone(bad_row["repo_slug"])
        self.assertIsNone(bad_row["project_tag"])
        self.assertEqual(bad_row["workflow_type"], "interactive_ide")
        self.assertIsNone(bad_row["conversation_id"])

    async def test_attribution_persisted_on_429_policy_rejection_finops_row(self) -> None:
        fake_redis = _Wave3FakeRedis(check_result=["BLOCK", "user_monthly", 101, ""])
        fake_bq = _FakeBQClient()
        cb = _make_budget_cb(fake_redis, bq=fake_bq)
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_user_key(),
                None,
                {
                    "model": "gemini-4-neon",
                    "metadata": {
                        "headers": {
                            "X-AGY-Repo": "acme/billing-core",
                            "X-AGY-Project": "finops-2026",
                            "X-AGY-Workflow": "api",
                            "X-AGY-Conversation-Id": "conv-rej-42",
                        }
                    },
                },
                "generate_content",
            )
        self.assertEqual(cm.exception.status_code, 429)
        finops_row = fake_bq.inserts[0]["rows"][0]
        self.assertEqual(finops_row["http_status"], 429)
        self.assertEqual(finops_row["repo_slug"], "acme/billing-core")
        self.assertEqual(finops_row["project_tag"], "finops-2026")
        self.assertEqual(finops_row["workflow_type"], "api")
        self.assertEqual(finops_row["conversation_id"], "conv-rej-42")


# ---------------------------------------------------------------------------
# 2. Shadow / Dry-Run Budget Enforcement Mode Tests
# ---------------------------------------------------------------------------
class ShadowEnforcementModeTests(unittest.IsolatedAsyncioTestCase):
    async def test_shadow_mode_suppresses_block_429_attaches_header_and_logs_shadow_block(self) -> None:
        fake_redis = _Wave3FakeRedis(
            check_result=["ALLOW", "", 105, "", "", "", 0, "SHADOW_BLOCK", "team_monthly", "", ""],
            hashes={
                "agy:policy:team:team-platform": {
                    "limit_micro_usd": "50000000",
                    "enforcement_mode": "shadow",
                }
            },
        )
        fake_bq = _FakeBQClient()
        cb = _make_budget_cb(fake_redis, bq=fake_bq)
        user = _make_user_key()

        req_data: Dict[str, Any] = {
            "model": "claude-opus-5-5",
            "messages": [{"role": "user", "content": "Review architecture"}],
        }
        # Must NOT raise HTTP 429 and must NOT rewrite model
        out = await cb.async_pre_call_hook(user, None, req_data, "completion")
        self.assertEqual(out["model"], "claude-opus-5-5")

        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["shadow_decision"], "SHADOW_BLOCK")
        self.assertEqual(ctx["budget_action"], "SHADOW_BLOCK")
        self.assertEqual(ctx["served_model"], "claude-opus-5-5")
        self.assertEqual(ctx["triggered_scope"], "team_monthly")
        self.assertFalse(ctx["downgraded"])
        self.assertGreater(ctx["reserved_micro_usd"], 0)  # Lua committed inflight on ALLOW + shadow_action

        # Response headers emit X-AGY-Shadow-Decision: SHADOW_BLOCK
        headers = await cb.async_post_call_response_headers_hook(out, user, None)
        self.assertEqual(headers["X-AGY-Shadow-Decision"], "SHADOW_BLOCK")
        self.assertEqual(headers["X-AGY-Triggered-Scope"], "team_monthly")
        self.assertEqual(headers["X-AGY-Budget-Action"], "allowed")
        self.assertEqual(headers["X-AGY-Requested-Model"], "claude-opus-5-5")
        self.assertEqual(headers["X-AGY-Served-Model"], "claude-opus-5-5")

        # FinOps BQ row & structured log record SHADOW_BLOCK and settle actual spend
        captured_logs: List[Dict[str, Any]] = []
        orig_log = callbacks._structured_logger.info

        def _cap(msg: str, *args: Any, **kwargs: Any) -> None:
            try:
                captured_logs.append(json.loads(msg))
            except Exception:
                pass
            orig_log(msg, *args, **kwargs)

        with mock.patch.object(callbacks._structured_logger, "info", side_effect=_cap):
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": out["metadata"]}},
                response_obj={"usage": {"prompt_tokens": 1000, "completion_tokens": 500}},
                start_time=0.0,
                end_time=1.0,
            )

        finops_rows = [
            r for ins in fake_bq.inserts if "inference_usage_events" in ins["table"] for r in ins["rows"]
        ]
        self.assertEqual(len(finops_rows), 1)
        self.assertEqual(finops_rows[0]["budget_action"], "SHADOW_BLOCK")
        self.assertEqual(finops_rows[0]["triggered_scope"], "team_monthly")
        self.assertEqual(finops_rows[0]["served_model"], "claude-opus-5-5")
        self.assertEqual(finops_rows[0]["http_status"], 200)

        completed_logs = [lg for lg in captured_logs if lg.get("message") == "Gateway inference completed"]
        self.assertEqual(completed_logs[0]["budget_action"], "SHADOW_BLOCK")
        self.assertEqual(completed_logs[0]["shadow_decision"], "SHADOW_BLOCK")

        # Verify SETTLE still ran with actual spend > 0 and matching reserved amount
        settle_calls = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        self.assertEqual(settle_calls[0]["argv"][1], str(ctx["reserved_micro_usd"]))
        self.assertGreater(int(settle_calls[0]["argv"][2]), 0)

    async def test_shadow_mode_suppresses_downgrade_rewrite_and_logs_shadow_downgrade(self) -> None:
        fake_redis = _Wave3FakeRedis(
            check_result=["ALLOW", "", 93, "", "", "", 0, "SHADOW_DOWNGRADE", "bu_monthly", "", ""],
            hashes={
                "agy:policy:bu:bu-eng": {
                    "limit_micro_usd": "100000000",
                    "enforcement_mode": "shadow",
                }
            },
        )
        fake_bq = _FakeBQClient()
        cb = _make_budget_cb(fake_redis, bq=fake_bq)
        user = _make_user_key()

        req_data: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "Draft RFC"}]}],
        }
        out = await cb.async_pre_call_hook(user, None, req_data, "generate_content")

        # Model MUST NOT be rewritten to gemini-4-hydrogen
        self.assertEqual(out["model"], "gemini-4-neon")
        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["shadow_decision"], "SHADOW_DOWNGRADE")
        self.assertEqual(ctx["budget_action"], "SHADOW_DOWNGRADE")
        self.assertEqual(ctx["served_model"], "gemini-4-neon")
        self.assertFalse(ctx["downgraded"])

        headers = await cb.async_post_call_response_headers_hook(out, user, None)
        self.assertEqual(headers["X-AGY-Shadow-Decision"], "SHADOW_DOWNGRADE")
        self.assertEqual(headers["X-AGY-Triggered-Scope"], "bu_monthly")
        self.assertEqual(headers["X-AGY-Budget-Action"], "allowed")
        self.assertEqual(headers["X-AGY-Served-Model"], "gemini-4-neon")

        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": out["metadata"]}},
            response_obj={"usageMetadata": {"promptTokenCount": 500, "candidatesTokenCount": 100}},
            start_time=0.0,
            end_time=1.0,
        )
        finops_rows = [
            r for ins in fake_bq.inserts if "inference_usage_events" in ins["table"] for r in ins["rows"]
        ]
        self.assertEqual(len(finops_rows), 1)
        self.assertEqual(finops_rows[0]["budget_action"], "SHADOW_DOWNGRADE")
        self.assertEqual(finops_rows[0]["served_model"], "gemini-4-neon")

    async def test_enforce_mode_remains_strict_even_when_other_scope_is_shadow(self) -> None:
        # user_monthly is shadow, but org_monthly (the triggering scope) is enforce -> MUST 429!
        fake_redis = _Wave3FakeRedis(
            check_result=["BLOCK", "org_monthly", 102, ""],
            hashes={
                "agy:policy:user:u-alice": {"enforcement_mode": "shadow"},
                "agy:policy:org:org-acme": {"enforcement_mode": "enforce"},
            },
        )
        cb = _make_budget_cb(fake_redis)
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_user_key(),
                None,
                {"model": "gemini-4-neon"},
                "generate_content",
            )
        self.assertEqual(cm.exception.status_code, 429)

    async def test_shadow_mode_on_user_daily_and_rate_limit_block(self) -> None:
        # 1. user_daily policy in shadow mode returns ALLOW + native shadow_action/shadow_scope from Lua (GW-13)
        fake_redis_daily = _Wave3FakeRedis(
            check_result=["ALLOW", "", 110, "", "", "", 0, "SHADOW_BLOCK", "user_daily", "", ""],
            hashes={"agy:policy:user_daily:u-alice": {"enforcement_mode": "shadow"}},
        )
        cb_daily = _make_budget_cb(fake_redis_daily)
        user = _make_user_key()
        out_daily = await cb_daily.async_pre_call_hook(
            user, None, {"model": "gemini-4-neon"}, "generate_content"
        )
        self.assertEqual(out_daily["metadata"]["_agy_ctx"]["shadow_decision"], "SHADOW_BLOCK")
        hdrs_daily = await cb_daily.async_post_call_response_headers_hook(out_daily, user, None)
        self.assertEqual(hdrs_daily["X-AGY-Shadow-Decision"], "SHADOW_BLOCK")

        # 2. Rate-limit BLOCK is ALWAYS enforced with HTTP 429 even when the scope is in shadow mode
        fake_redis_rl = _Wave3FakeRedis(
            check_result=["BLOCK", "team_monthly", 100, "", "", "RATE_LIMIT_RPM", 25],
            hashes={"agy:policy:team:team-platform": {"enforcement_mode": "shadow"}},
        )
        cb_rl = _make_budget_cb(fake_redis_rl)
        with self.assertRaises(HTTPException) as cm_rl:
            await cb_rl.async_pre_call_hook(
                user, None, {"model": "gemini-4-neon"}, "generate_content"
            )
        self.assertEqual(cm_rl.exception.status_code, 429)
        self.assertIn("RATE_LIMIT_RPM", str(cm_rl.exception.detail))


# ---------------------------------------------------------------------------
# 3. Custom Fiscal Billing Cycle Day Tests
# ---------------------------------------------------------------------------
class CustomBillingCycleDayTests(unittest.IsolatedAsyncioTestCase):
    def test_billing_cycle_start_day_15_across_day_10_day_20_day_1_and_year_rollover(self) -> None:
        utc = dt.timezone.utc

        # Day 10 (< 15): belongs to previous cycle (2026-02), resets on 2026-03-15 (5 days away)
        ts_day10 = dt.datetime(2026, 3, 10, 0, 0, 0, tzinfo=utc)
        day10_k, month10_k = callbacks._current_period_keys(ts_day10, utc, billing_cycle_start_day=15)
        self.assertEqual(day10_k, "2026-03-10")
        self.assertEqual(month10_k, "2026-02-d15")
        self.assertEqual(
            callbacks._seconds_until_month_reset(ts_day10, utc, billing_cycle_start_day=15),
            5 * 86400,
        )

        # Day 20 (>= 15): belongs to current cycle (2026-03), resets on 2026-04-15 (26 days away)
        ts_day20 = dt.datetime(2026, 3, 20, 0, 0, 0, tzinfo=utc)
        day20_k, month20_k = callbacks._current_period_keys(ts_day20, utc, billing_cycle_start_day=15)
        self.assertEqual(day20_k, "2026-03-20")
        self.assertEqual(month20_k, "2026-03-d15")
        self.assertEqual(
            callbacks._seconds_until_month_reset(ts_day20, utc, billing_cycle_start_day=15),
            26 * 86400,
        )

        # Day 1 (< 15): belongs to previous cycle (2026-02), resets on 2026-03-15 (14 days away)
        ts_day1 = dt.datetime(2026, 3, 1, 0, 0, 0, tzinfo=utc)
        day1_k, month1_k = callbacks._current_period_keys(ts_day1, utc, billing_cycle_start_day=15)
        self.assertEqual(day1_k, "2026-03-01")
        self.assertEqual(month1_k, "2026-02-d15")
        self.assertEqual(
            callbacks._seconds_until_month_reset(ts_day1, utc, billing_cycle_start_day=15),
            14 * 86400,
        )

        # Exact cycle start boundary Day 15 (>= 15): starts new cycle 2026-03, resets 2026-04-15 (31 days)
        ts_day15 = dt.datetime(2026, 3, 15, 0, 0, 0, tzinfo=utc)
        _, month15_k = callbacks._current_period_keys(ts_day15, utc, billing_cycle_start_day=15)
        self.assertEqual(month15_k, "2026-03-d15")
        self.assertEqual(
            callbacks._seconds_until_month_reset(ts_day15, utc, billing_cycle_start_day=15),
            31 * 86400,
        )

        # Year rollover backwards: Jan 10 (< 15) belongs to 2025-12, resets Jan 15 (5 days)
        ts_jan10 = dt.datetime(2026, 1, 10, 0, 0, 0, tzinfo=utc)
        _, month_jan10 = callbacks._current_period_keys(ts_jan10, utc, billing_cycle_start_day=15)
        self.assertEqual(month_jan10, "2025-12-d15")
        self.assertEqual(
            callbacks._seconds_until_month_reset(ts_jan10, utc, billing_cycle_start_day=15),
            5 * 86400,
        )

        # Year rollover forwards: Dec 20 (>= 15) belongs to 2026-12, resets Jan 15 next year (26 days)
        ts_dec20 = dt.datetime(2026, 12, 20, 0, 0, 0, tzinfo=utc)
        _, month_dec20 = callbacks._current_period_keys(ts_dec20, utc, billing_cycle_start_day=15)
        self.assertEqual(month_dec20, "2026-12-d15")
        self.assertEqual(
            callbacks._seconds_until_month_reset(ts_dec20, utc, billing_cycle_start_day=15),
            26 * 86400,
        )

    def test_billing_cycle_start_day_1_and_invalid_values_match_calendar_months(self) -> None:
        utc = dt.timezone.utc
        for ts, expected_month, expected_reset_days in (
            (dt.datetime(2026, 3, 1, 0, 0, 0, tzinfo=utc), "2026-03", 31),
            (dt.datetime(2026, 3, 10, 0, 0, 0, tzinfo=utc), "2026-03", 22),
            (dt.datetime(2026, 3, 20, 0, 0, 0, tzinfo=utc), "2026-03", 12),
            (dt.datetime(2026, 12, 20, 0, 0, 0, tzinfo=utc), "2026-12", 12),
        ):
            for bad_or_default in (1, 0, 29, 31, -5, "invalid"):
                _, mk = callbacks._current_period_keys(ts, utc, billing_cycle_start_day=bad_or_default)  # type: ignore[arg-type]
                self.assertEqual(mk, expected_month)
                secs = callbacks._seconds_until_month_reset(ts, utc, billing_cycle_start_day=bad_or_default)  # type: ignore[arg-type]
                self.assertEqual(secs, expected_reset_days * 86400)

    async def test_pre_call_settle_and_429_retry_after_honor_redis_billing_cycle_start_day(self) -> None:
        # Freeze "now" to 2026-03-10 00:00:00 UTC with billing_cycle_start_day=15 in agy:ops:settings
        fixed_now = dt.datetime(2026, 3, 10, 0, 0, 0, tzinfo=dt.timezone.utc)

        class _FixedDateTime(dt.datetime):
            @classmethod
            def now(cls, tz: Any = None) -> dt.datetime:
                return fixed_now if tz is None else fixed_now.astimezone(tz)

        # 1. Allowed request: both CHECK_AND_RESERVE and SETTLE use 2026-02 monthly keys!
        fake_redis_ok = _Wave3FakeRedis(
            check_result=["ALLOW", "", 20, ""],
            hashes={"agy:ops:settings": {"billing_cycle_start_day": "15"}},
        )
        cb_ok = _make_budget_cb(fake_redis_ok)
        user = _make_user_key()
        with mock.patch.object(callbacks.dt, "datetime", _FixedDateTime):
            out = await cb_ok.async_pre_call_hook(
                user, None, {"model": "gemini-4-hydrogen"}, "generate_content"
            )
            await cb_ok.async_log_success_event(
                kwargs={"litellm_params": {"metadata": out["metadata"]}},
                response_obj={"usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 50}},
                start_time=0.0,
                end_time=1.0,
            )

        check_keys = fake_redis_ok.eval_calls[0]["keys"]
        settle_keys = fake_redis_ok.eval_calls[1]["keys"]
        self.assertIn("agy:spend:user_daily:u-alice:2026-03-10", check_keys)
        self.assertIn("agy:spend:user_monthly:u-alice:2026-02-d15", check_keys)
        self.assertIn("agy:spend:org_monthly:org-acme:2026-02-d15", check_keys)
        self.assertIn("agy:spend:user_monthly:u-alice:2026-02-d15", settle_keys)
        self.assertIn("agy:spend:org_monthly:org-acme:2026-02-d15", settle_keys)

        # 2. Blocked request on 2026-03-10 -> Retry-After == 5 days (until 2026-03-15 00:00:00 UTC)
        fake_redis_blk = _Wave3FakeRedis(
            check_result=["BLOCK", "user_monthly", 101, ""],
            hashes={"agy:ops:settings": {"billing_cycle_start_day": "15"}},
        )
        cb_blk = _make_budget_cb(fake_redis_blk)
        with mock.patch.object(callbacks.dt, "datetime", _FixedDateTime):
            with self.assertRaises(HTTPException) as cm:
                await cb_blk.async_pre_call_hook(
                    user, None, {"model": "gemini-4-hydrogen"}, "generate_content"
                )
        self.assertEqual(cm.exception.status_code, 429)
        self.assertEqual(cm.exception.headers["Retry-After"], str(5 * 86400))


# ---------------------------------------------------------------------------
# 4. Model Armor 128-Char Sliding Overlap Window + Structured SSE Error Frame Tests
# ---------------------------------------------------------------------------
class ModelArmorOverlapAndStructuredSseErrorTests(unittest.IsolatedAsyncioTestCase):
    def _make_ma(self, handler: Any) -> callbacks.NativeGenAIModelArmorCallback:
        ma = callbacks.NativeGenAIModelArmorCallback()
        ma._project_id = "demo-proj"
        ma._location = "asia-southeast1"
        ma._template_id = "tpl-wave3"
        ma._enabled = True
        ma._fail_on_error = True
        ma._redis = _Wave3FakeRedis()
        ma._call_model_armor = handler  # type: ignore[method-assign]
        return ma

    async def test_128_char_sliding_overlap_catches_and_masks_split_pii_without_duplication(self) -> None:
        scanned_texts: List[str] = []

        async def _ma_handler(_method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            txt = str((payload.get("modelResponseData") or {}).get("text") or "")
            scanned_texts.append(txt)
            if "123-45-6789" in txt:
                return _ma_mask(txt.replace("123-45-6789", "[US_SOCIAL_SECURITY_NUMBER]"))
            return _ma_pass()

        ma = self._make_ma(_ma_handler)
        ma._sse_scan_window_chars = 1024
        ma._sse_overlap_chars = 128

        # Window 1: 1,030 chars ending with first half of SSN ("123-45"), no sentence punctuation
        prefix_body = ("A" * 1018) + "SSN is 123-45"  # 1,031 chars (>= 1024 -> triggers flush #1)
        # Window 2: starts with second half of SSN ("-6789")
        suffix_body = "-6789 is confidential."

        async def _split_pii_stream():
            f1 = json.dumps({"candidates": [{"content": {"parts": [{"text": prefix_body}]}}]})
            f2 = json.dumps({"candidates": [{"content": {"parts": [{"text": suffix_body}]}}]})
            yield f"data: {f1}\n\n".encode("utf-8")
            yield f"data: {f2}\n\n".encode("utf-8")

        req_data: Dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": "show data"}]}],
            "proxy_server_request": {
                "url": "/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse"
            },
        }
        chunks = [
            c
            async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user_key(), _split_pii_stream(), req_data
            )
        ]

        # Exactly 2 Model Armor scans: Window 1 saw prefix only; Window 2 saw 128-char tail + suffix!
        self.assertEqual(len(scanned_texts), 2)
        self.assertNotIn("123-45-6789", scanned_texts[0])
        self.assertEqual(len(scanned_texts[1]), 128 + len(suffix_body))
        self.assertIn("123-45-6789", scanned_texts[1])

        # Verify Window 2 emitted masked output WITHOUT emitting "-6789" and WITHOUT duplicating "A"*115
        self.assertEqual(len(chunks), 2)
        frame2_obj = json.loads(chunks[1].decode("utf-8").split("data: ", 1)[1].strip())
        frame2_text = frame2_obj["candidates"][0]["content"]["parts"][0]["text"]
        self.assertEqual(frame2_text, "[US_SOCIAL_SECURITY_NUMBER] is confidential.")
        self.assertNotIn("-6789", frame2_text)
        self.assertEqual(req_data["metadata"]["_agy_model_armor"]["verdict"], "MASKED")
        self.assertEqual(
            req_data["metadata"]["_agy_model_armor"]["sanitized_response"],
            prefix_body + "[US_SOCIAL_SECURITY_NUMBER] is confidential.",
        )

    async def test_mid_stream_block_via_overlap_emits_structured_sse_error_frame_and_closes_cleanly(self) -> None:
        scanned_texts: List[str] = []

        async def _ma_block_split_secret(_method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            txt = str((payload.get("modelResponseData") or {}).get("text") or "")
            scanned_texts.append(txt)
            if "SECRET_TOKEN_9999" in txt:
                return _ma_block("sdp")
            return _ma_pass()

        ma = self._make_ma(_ma_block_split_secret)
        ma._sse_scan_window_chars = 1024
        ma._sse_overlap_chars = 128

        fake_redis = _Wave3FakeRedis(check_result=["ALLOW", "", 10, ""])
        fake_bq = _FakeBQClient()
        budget_cb = _make_budget_cb(fake_redis, bq=fake_bq)
        user = _make_user_key()

        req_data = await budget_cb.async_pre_call_hook(
            user,
            None,
            {
                "model": "gemini-4-hydrogen",
                "contents": [{"role": "user", "parts": [{"text": "stream response"}]}],
                "proxy_server_request": {
                    "url": "/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse",
                    "headers": {"X-AGY-Repo": "acme/secrets-test"},
                },
            },
            "generate_content",
        )

        # Window 1 flushes cleanly (>= 1024 chars, ends with "SECRET_TOK"), streaming begins
        chunk1_text = ("B" * 1020) + "SECRET_TOK"
        # Window 2 completes "SECRET_TOKEN_9999" across the boundary -> triggers BLOCKED mid-stream!
        chunk2_text = "EN_9999 leaked here."
        chunk3_text = "This trailing chunk must never be yielded."

        async def _mid_stream_block_source():
            for txt in (chunk1_text, chunk2_text, chunk3_text):
                frame = json.dumps({"candidates": [{"content": {"parts": [{"text": txt}]}}]})
                yield f"data: {frame}\n\n".encode("utf-8")

        with mock.patch.object(callbacks, "hierarchical_budget", budget_cb):
            emitted = [
                c
                async for c in ma.async_post_call_streaming_iterator_hook(
                    user, _mid_stream_block_source(), req_data
                )
            ]

        # Must NOT raise unhandled mid-stream HTTPException; yields chunk 1 + clean structured SSE error frame
        self.assertEqual(len(scanned_texts), 2)
        self.assertIn("SECRET_TOKEN_9999", scanned_texts[1])
        self.assertEqual(len(emitted), 2)
        self.assertIn(b"SECRET_TOK", emitted[0])
        self.assertEqual(
            emitted[1],
            b'data: {"error":{"code":"MODEL_ARMOR_RESPONSE_BLOCKED","message":"Response blocked by Model Armor policy"}}\n\n',
        )
        # Verify chunk 2 & 3 never reached the client
        joined = b"".join(emitted).decode("utf-8")
        self.assertNotIn("EN_9999", joined)
        self.assertNotIn("trailing chunk", joined)

        # Verify Plane A 400 FinOps row (with repo_slug!) + Plane B SOC BLOCKED row + inflight settled
        finops_rows = [
            r for ins in fake_bq.inserts if "inference_usage_events" in ins["table"] for r in ins["rows"]
        ]
        soc_rows = [
            r for ins in fake_bq.inserts if "prompt_audit_events" in ins["table"] for r in ins["rows"]
        ]
        self.assertEqual(len(finops_rows), 1)
        self.assertEqual(finops_rows[0]["http_status"], 400)
        self.assertEqual(finops_rows[0]["error_code"], "MODEL_ARMOR_RESPONSE_BLOCKED")
        self.assertEqual(finops_rows[0]["repo_slug"], "acme/secrets-test")
        self.assertEqual(len(soc_rows), 1)
        self.assertEqual(soc_rows[0]["model_armor_verdict"], "BLOCKED")
        settle_calls = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)

        # Calling async_log_success_event afterwards must NOT overwrite with a duplicate 200 FinOps row
        await budget_cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req_data["metadata"]}},
            response_obj=None,
            start_time=0.0,
            end_time=1.0,
        )
        finops_rows_after = [
            r for ins in fake_bq.inserts if "inference_usage_events" in ins["table"] for r in ins["rows"]
        ]
        self.assertEqual(len(finops_rows_after), 1)

    async def test_multi_window_pass_stream_retains_128_char_overlap_without_duplicating_output(self) -> None:
        scanned: List[str] = []

        async def _pass_handler(_method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            scanned.append(str((payload.get("modelResponseData") or {}).get("text") or ""))
            return _ma_pass()

        ma = self._make_ma(_pass_handler)
        ma._sse_scan_window_chars = 200
        ma._sse_overlap_chars = 128

        w1 = "".join(f"{i:03d}-" for i in range(55))  # 220 chars (>= 200 -> flush #1)
        w2 = "second window clean text"

        async def _pass_stream():
            for txt in (w1, w2):
                frame = json.dumps({"candidates": [{"content": {"parts": [{"text": txt}]}}]})
                yield f"data: {frame}\n\n"  # Also verify str-mode SSE streams

        req_data: Dict[str, Any] = {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}
        emitted = [
            c
            async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user_key(), _pass_stream(), req_data
            )
        ]

        self.assertEqual(len(scanned), 2)
        self.assertEqual(scanned[0], w1)
        self.assertEqual(scanned[1], w1[-128:] + w2)
        self.assertEqual(len(emitted), 2)
        self.assertEqual(req_data["metadata"]["_agy_model_armor"]["sanitized_response"], w1 + w2)

    async def test_pre_first_chunk_block_still_raises_400_while_str_mid_stream_block_emits_error_frame(self) -> None:
        # 1. First chunk blocked before any content streamed -> raises HTTP 400
        ma_first = self._make_ma(lambda _m, _p: asyncio.sleep(0, result=_ma_block("rai")))

        async def _first_bad_stream():
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"bad first chunk."}]}}]}\n\n'

        with self.assertRaises(HTTPException) as cm:
            async for _ in ma_first.async_post_call_streaming_iterator_hook(
                _make_user_key(),
                _first_bad_stream(),
                {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            ):
                pass
        self.assertEqual(cm.exception.status_code, 400)

        # 2. Second chunk blocked on str-mode SSE stream after first sentence streamed -> clean SSE error frame
        responses = [_ma_pass(), _ma_block("rai")]

        async def _two_step(_m: str, _p: Dict[str, Any]) -> Dict[str, Any]:
            return responses.pop(0)

        ma_mid = self._make_ma(_two_step)

        async def _str_mid_bad_stream():
            yield 'data: {"candidates":[{"content":{"parts":[{"text":"Safe first sentence."}]}}]}\n\n'
            yield 'data: {"candidates":[{"content":{"parts":[{"text":"Blocked second sentence."}]}}]}\n\n'

        out_str = [
            c
            async for c in ma_mid.async_post_call_streaming_iterator_hook(
                _make_user_key(),
                _str_mid_bad_stream(),
                {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            )
        ]
        self.assertEqual(len(out_str), 2)
        self.assertIn("Safe first sentence.", out_str[0])
        self.assertEqual(
            out_str[1],
            'data: {"error":{"code":"MODEL_ARMOR_RESPONSE_BLOCKED","message":"Response blocked by Model Armor policy"}}\n\n',
        )


if __name__ == "__main__":
    unittest.main()
