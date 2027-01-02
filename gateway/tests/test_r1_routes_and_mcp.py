"""Unit tests for Release 1 gateway route closure (M8/S2), MCP matching (C2), and context caps (C6)."""

from __future__ import annotations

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
import otel_ingest  # noqa: E402


async def _run_asgi_http(
    app: Any,
    *,
    method: str = "GET",
    path: str = "/",
    headers: Optional[List[Tuple[bytes, bytes]]] = None,
    query_string: bytes = b"",
) -> Tuple[int, Dict[str, str], bytes]:
    events: List[Dict[str, Any]] = []

    async def _receive() -> Dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(event: Dict[str, Any]) -> None:
        events.append(event)

    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": query_string,
        "headers": list(headers or []),
    }
    await app(scope, _receive, _send)
    status = int(events[0]["status"])
    hdrs = {
        k.decode("latin-1").lower(): v.decode("latin-1")
        for k, v in (events[0].get("headers") or [])
    }
    body = b"".join(ev.get("body", b"") for ev in events[1:] if ev.get("type") == "http.response.body")
    return status, hdrs, body


def _resp_bytes(resp: Any) -> bytes:
    raw = getattr(resp, "body", None)
    if not raw:
        raw = getattr(resp, "content", b"")
    if isinstance(raw, memoryview):
        return raw.tobytes()
    if isinstance(raw, str):
        return raw.encode("utf-8")
    return bytes(raw or b"")


class TestRouteClosureM8AndS2(unittest.IsolatedAsyncioTestCase):
    def test_is_allowed_gateway_path_health_and_completions(self) -> None:
        for path in ("/healthz", "/health/liveliness", "/health/liveness", "/health/readiness"):
            with self.subTest(allowed_health=path):
                self.assertTrue(otel_ingest.is_allowed_gateway_path(path, is_master=False))
                self.assertTrue(otel_ingest.is_allowed_gateway_path(path, is_master=True))

        blocked_non_master_health = (
            "/health",
            "/health/",
            "/health?model=gemini-4-neon",
            "/HEALTH",
            "/health/latest",
            "/health/history",
            "/health/services",
            "/health/readiness/details",
            "/health/backlog",
            "/health/test_connection",
        )
        for path in blocked_non_master_health:
            with self.subTest(blocked_health=path):
                self.assertFalse(otel_ingest.is_allowed_gateway_path(path, is_master=False))

        for path in ("/health", "/health/", "/health?model=gemini-4-neon", "/HEALTH"):
            with self.subTest(master_health=path):
                self.assertTrue(otel_ingest.is_allowed_gateway_path(path, is_master=True))

        for path in ("/health/latest", "/health/services", "/health/readiness/details", "/health/test_connection"):
            with self.subTest(master_blocked_subhealth=path):
                self.assertFalse(otel_ingest.is_allowed_gateway_path(path, is_master=True))

        for path in ("/v1/completions", "/completions", "/v1/completions/", "/V1/COMPLETIONS"):
            with self.subTest(blocked_completions=path):
                self.assertFalse(otel_ingest.is_allowed_gateway_path(path, is_master=False))
                self.assertFalse(otel_ingest.is_allowed_gateway_path(path, is_master=True))

        for path in (
            "/v1/chat/completions",
            "/chat/completions",
            "/v1/messages",
            "/v1/embeddings",
            "/v1/models",
            "/v1beta/models/gemini-4-neon:generateContent",
        ):
            with self.subTest(preserved=path):
                self.assertTrue(otel_ingest.is_allowed_gateway_path(path, is_master=False))

    async def test_asgi_and_http_middleware_enforce_m8_and_s2(self) -> None:
        downstream_paths: List[str] = []

        async def _downstream(scope: Any, _recv: Any, send: Any) -> None:
            downstream_paths.append(str(scope.get("path", "")))
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b'{"ok":true}'})

        app = otel_ingest._AdminUiLockdownASGI(_downstream)
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "sk-master-r1-test"}):
            for method, path in (
                ("GET", "/health"),
                ("GET", "/health/latest"),
                ("GET", "/health/readiness/details"),
                ("POST", "/health/test_connection"),
                ("POST", "/v1/completions"),
                ("POST", "/completions"),
            ):
                status, hdrs, raw = await _run_asgi_http(
                    app,
                    method=method,
                    path=path,
                    headers=[(b"authorization", b"Bearer sk-dev-token")],
                )
                self.assertEqual(status, 403, f"Expected 403 for {method} {path}")
                self.assertEqual(hdrs.get("x-agy-error-code"), "ENDPOINT_NOT_ALLOWED")
                self.assertEqual(json.loads(raw.decode("utf-8"))["error"]["code"], "ENDPOINT_NOT_ALLOWED")
            self.assertEqual(downstream_paths, [])

            for path in ("/healthz", "/health/liveliness", "/health/liveness", "/health/readiness"):
                status, _, _ = await _run_asgi_http(app, method="GET", path=path)
                self.assertEqual(status, 200, f"Expected 200 for GET {path}")

            status_master, _, _ = await _run_asgi_http(
                app,
                method="GET",
                path="/health",
                headers=[(b"authorization", b"Bearer sk-master-r1-test")],
            )
            self.assertEqual(status_master, 200)

            called_next: List[str] = []

            async def _call_next(req: Any) -> Any:
                called_next.append(req.url.path)
                return SimpleNamespace(status_code=200, body=b'{"ok":true}')

            for path in ("/health", "/health/services", "/v1/completions", "/completions"):
                req = SimpleNamespace(
                    url=SimpleNamespace(path=path),
                    headers={"authorization": "Bearer sk-dev-token"},
                )
                resp = await otel_ingest.admin_ui_lockdown_middleware(req, _call_next)
                self.assertEqual(resp.status_code, 403, f"Middleware expected 403 for {path}")
                self.assertEqual(
                    json.loads(_resp_bytes(resp).decode("utf-8"))["error"]["code"],
                    "ENDPOINT_NOT_ALLOWED",
                )
            self.assertEqual(called_next, [])

            master_req = SimpleNamespace(
                url=SimpleNamespace(path="/health"),
                headers={"authorization": "Bearer sk-master-r1-test"},
            )
            master_resp = await otel_ingest.admin_ui_lockdown_middleware(master_req, _call_next)
            self.assertEqual(master_resp.status_code, 200)
            self.assertEqual(called_next, ["/health"])


class TestMatchMcpServerPolicyC2(unittest.TestCase):
    def test_copilot_builtin_tools_excludes_github_mcp_server(self) -> None:
        self.assertIsInstance(otel_ingest.COPILOT_BUILTIN_TOOLS, frozenset)
        for name in (
            "view",
            "create",
            "edit",
            "grep",
            "glob",
            "bash",
            "read_bash",
            "write_bash",
            "stop_bash",
            "list_bash",
            "task",
            "read_agent",
            "list_agents",
            "sql",
            "ask_user",
            "web_fetch",
            "fetch_copilot_cli_documentation",
            "store_memory",
            "report_intent",
            "skill",
            "update_todo",
            "show_file",
            "rg",
            "search_code_subagent",
            "run_in_terminal",
        ):
            self.assertIn(name, otel_ingest.COPILOT_BUILTIN_TOOLS)
        self.assertNotIn("github-mcp-server", otel_ingest.COPILOT_BUILTIN_TOOLS)
        self.assertNotIn("github-mcp-server-list_issues", otel_ingest.COPILOT_BUILTIN_TOOLS)

    def test_explicit_mcp_names_and_detected_mcp(self) -> None:
        for tool in ("mcp_jira_search_issues", "mcp__jira__search", "mcp:jira:search"):
            _, detected = otel_ingest.classify_tool_name(tool)
            self.assertEqual(
                otel_ingest.match_mcp_server_policy(
                    tool, detected, blocked_servers={"jira"}, allowed_servers=None
                ),
                ("jira", "blocked"),
            )
            self.assertEqual(
                otel_ingest.match_mcp_server_policy(
                    tool, None, blocked_servers={"jira"}, allowed_servers=None
                ),
                ("jira", "blocked"),
            )
            self.assertEqual(
                otel_ingest.match_mcp_server_policy(
                    tool, detected, blocked_servers=set(), allowed_servers={"wiki"}
                ),
                ("jira", "not_allowed"),
            )
        # Explicit detected_mcp from metadata wins and is normalized.
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "custom_fn", "JIRA", blocked_servers={"jira"}, allowed_servers=None
            ),
            ("jira", "blocked"),
        )
        # Blocklist takes precedence over allowlist.
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "mcp__jira__search", "jira", blocked_servers={"jira"}, allowed_servers={"jira"}
            ),
            ("jira", "blocked"),
        )

    def test_copilot_hyphenated_blocklist_and_longest_prefix(self) -> None:
        for surface in ("copilot-cli", "copilot-vscode", "vscode", ""):
            self.assertEqual(
                otel_ingest.match_mcp_server_policy(
                    "jira-search_issues",
                    None,
                    blocked_servers={"jira"},
                    allowed_servers=None,
                    client_surface=surface,
                ),
                ("jira", "blocked"),
            )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "jira-delete-issue", None, blocked_servers={"jira"}, allowed_servers=None
            ),
            ("jira", "blocked"),
        )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "my-jira-search", None, blocked_servers={"my-jira"}, allowed_servers=None
            ),
            ("my-jira", "blocked"),
        )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "my-jira-search", None, blocked_servers=["my", "my-jira"], allowed_servers=None
            ),
            ("my-jira", "blocked"),
        )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "Jira-Search_Issues", None, blocked_servers={"JIRA"}, allowed_servers=None
            ),
            ("jira", "blocked"),
        )
        # Namespace prefixes are stripped before prefix matching.
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "default_api:jira-search_issues", None, blocked_servers={"jira"}, allowed_servers=None
            ),
            ("jira", "blocked"),
        )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "functions.jira-search_issues", None, blocked_servers={"jira"}, allowed_servers=None
            ),
            ("jira", "blocked"),
        )
        # Exact name without hyphen does not trigger prefix match.
        self.assertIsNone(
            otel_ingest.match_mcp_server_policy(
                "jira", None, blocked_servers={"jira"}, allowed_servers=None
            )
        )
        # Blocklist beats allowlist for hyphenated names too.
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "jira-search_issues",
                None,
                blocked_servers={"jira"},
                allowed_servers={"jira"},
                client_surface="copilot-cli",
            ),
            ("jira", "blocked"),
        )

    def test_copilot_allowlist_and_empty_vs_none(self) -> None:
        self.assertIsNone(
            otel_ingest.match_mcp_server_policy(
                "my-jira-search",
                None,
                blocked_servers=(),
                allowed_servers={"my-jira"},
                client_surface="copilot-cli",
            )
        )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "jira-search_issues",
                None,
                blocked_servers=(),
                allowed_servers={"wiki"},
                client_surface="copilot-cli",
            ),
            ("jira", "not_allowed"),
        )
        self.assertIsNone(
            otel_ingest.match_mcp_server_policy(
                "wiki-read_page",
                None,
                blocked_servers=(),
                allowed_servers={"wiki"},
                client_surface="copilot-cli",
            )
        )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "github-mcp-server-list_issues",
                None,
                blocked_servers=(),
                allowed_servers={"wiki"},
                client_surface="COPILOT",
            ),
            ("github", "not_allowed"),
        )
        self.assertIsNone(
            otel_ingest.match_mcp_server_policy(
                "github-mcp-server-list_issues",
                None,
                blocked_servers=(),
                allowed_servers={"github-mcp-server"},
                client_surface="copilot-vscode",
            )
        )
        # Hyphen-prefixed MCP allowlist applies regardless of spoofable client_surface (GW-23).
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "jira-search_issues",
                None,
                blocked_servers=(),
                allowed_servers={"wiki"},
                client_surface="vscode",
            ),
            ("jira", "not_allowed"),
        )
        # Built-in Copilot tools stay allowed even with empty allowlist.
        for builtin in ("bash", "view", "create", "edit", "read_bash", "web_fetch", "task", "ask_user"):
            self.assertIsNone(
                otel_ingest.match_mcp_server_policy(
                    builtin,
                    None,
                    blocked_servers=(),
                    allowed_servers=set(),
                    client_surface="copilot-cli",
                )
            )
        # Empty allowlist denies all MCP tools; None means no allowlist.
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "jira-search_issues",
                None,
                blocked_servers=(),
                allowed_servers=set(),
                client_surface="copilot-cli",
            ),
            ("jira", "not_allowed"),
        )
        self.assertEqual(
            otel_ingest.match_mcp_server_policy(
                "mcp__wiki__read",
                "wiki",
                blocked_servers=(),
                allowed_servers=set(),
                client_surface="vscode",
            ),
            ("wiki", "not_allowed"),
        )
        self.assertIsNone(
            otel_ingest.match_mcp_server_policy(
                "jira-search_issues",
                None,
                blocked_servers=(),
                allowed_servers=None,
                client_surface="copilot-cli",
            )
        )
        self.assertIsNone(
            otel_ingest.match_mcp_server_policy(
                "mcp__wiki__read",
                "wiki",
                blocked_servers=(),
                allowed_servers=None,
                client_surface="vscode",
            )
        )

    def test_extract_request_tool_metadata_preserves_hyphens(self) -> None:
        meta = callbacks._extract_request_tool_metadata(
            {
                "tools": [
                    {"type": "function", "function": {"name": "jira-search_issues"}},
                    {"type": "function", "function": {"name": "github-mcp-server-list_issues"}},
                    {"type": "function", "function": {"name": "mcp_wiki_read"}},
                ]
            }
        )
        by_name = {item["tool_name"]: item for item in meta["declared_tools"]}
        self.assertIn("jira-search_issues", by_name)
        self.assertIsNone(by_name["jira-search_issues"]["mcp_server"])
        self.assertIn("github-mcp-server-list_issues", by_name)
        self.assertIsNone(by_name["github-mcp-server-list_issues"]["mcp_server"])
        self.assertEqual(by_name["mcp_wiki_read"]["mcp_server"], "wiki")


class _FakeModelsRedis:
    def __init__(
        self,
        hashes: Dict[str, Dict[Any, Any]],
        *,
        hgetall_only: bool = False,
        fail_field: Optional[str] = None,
    ) -> None:
        self.hashes = {k: dict(v) for k, v in hashes.items()}
        self._fail_field = fail_field
        if not hgetall_only:
            self.hget = self._hget_impl  # type: ignore[method-assign]

    async def _hget_impl(self, key: str, field: str) -> Any:
        if self._fail_field and field == self._fail_field:
            raise RuntimeError("simulated redis error")
        return self.hashes.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[Any, Any]:
        return dict(self.hashes.get(key, {}))

    async def scan_iter(self, match: str = "*", count: int = 100):
        prefix = match[:-1] if match.endswith("*") else match
        for key in sorted(self.hashes.keys()):
            if key.startswith(prefix):
                yield key


class TestContextWindowCapC6(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.cost_map = {
            "vertex_ai/gemini-4-neon": {
                "max_input_tokens": 1_048_576,
                "max_output_tokens": 65_536,
                "supports_vision": True,
                "supports_function_calling": True,
            },
            "vertex_ai/small-model": {
                "max_input_tokens": 64_000,
                "max_output_tokens": 16_384,
                "supports_vision": False,
                "supports_function_calling": True,
            },
        }
        self.router = SimpleNamespace(
            model_list=[
                {"model_name": "gemini-4-neon", "litellm_params": {"model": "vertex_ai/gemini-4-neon"}},
                {"model_name": "small-model", "litellm_params": {"model": "vertex_ai/small-model"}},
            ]
        )
        otel_ingest._clear_model_catalog_scan_cache()
        otel_ingest._litellm_model_limits_cache.clear()
        self.addCleanup(otel_ingest._clear_model_catalog_scan_cache)
        self.addCleanup(otel_ingest._litellm_model_limits_cache.clear)

    def _patch_litellm(self) -> Any:
        return mock.patch.dict(
            sys.modules,
            {
                "litellm": SimpleNamespace(model_cost=self.cost_map),
                "litellm.proxy.proxy_server": SimpleNamespace(llm_router=self.router),
            },
        )

    def test_describe_catalog_model_caps_and_overrides(self) -> None:
        self.assertEqual(otel_ingest._DEFAULT_LAPTOP_CONTEXT_WINDOW_TOKENS, 250_000)
        with self._patch_litellm():
            default_dev = otel_ingest._describe_catalog_model(
                "gemini-4-neon", {}, "vertex_ai/gemini-4-neon", keep_prompt_room=True
            )
            self.assertEqual(default_dev["context_window"], 250_000)
            self.assertEqual(default_dev["max_output_tokens"], 65_536)

            small_dev = otel_ingest._describe_catalog_model(
                "small-model", {}, "vertex_ai/small-model", keep_prompt_room=True
            )
            self.assertEqual(small_dev["context_window"], 64_000)
            self.assertEqual(small_dev["max_output_tokens"], 16_384)

            override_1m = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {"context_window_tokens": "1000000"},
                "vertex_ai/gemini-4-neon",
                keep_prompt_room=True,
            )
            self.assertEqual(override_1m["context_window"], 1_000_000)

            capped_200k = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {"context_window_tokens": "1000000"},
                "vertex_ai/gemini-4-neon",
                keep_prompt_room=True,
                max_input_tokens_per_request=200_000,
            )
            self.assertEqual(capped_200k["context_window"], 170_000)

            capped_500k_override = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {"context_window_tokens": "1000000"},
                "vertex_ai/gemini-4-neon",
                keep_prompt_room=True,
                max_input_tokens_per_request=500_000,
            )
            self.assertEqual(capped_500k_override["context_window"], 425_000)

            capped_500k_default = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {},
                "vertex_ai/gemini-4-neon",
                keep_prompt_room=True,
                max_input_tokens_per_request=500_000,
            )
            self.assertEqual(capped_500k_default["context_window"], 250_000)

            tiny_cap = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {},
                "vertex_ai/gemini-4-neon",
                keep_prompt_room=True,
                max_input_tokens_per_request=1_000,
            )
            self.assertEqual(tiny_cap["context_window"], 4_096)
            self.assertEqual(tiny_cap["max_output_tokens"], 2_047)

            lower_admin_than_floor = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {"context_window_tokens": "1000"},
                "vertex_ai/gemini-4-neon",
                keep_prompt_room=True,
                max_input_tokens_per_request=2_000,
            )
            self.assertEqual(lower_admin_than_floor["context_window"], 1_000)
            self.assertEqual(lower_admin_than_floor["max_output_tokens"], 499)

            for ignored in (None, 0, -50, True, "bad"):
                res = otel_ingest._describe_catalog_model(
                    "gemini-4-neon",
                    {},
                    "vertex_ai/gemini-4-neon",
                    keep_prompt_room=True,
                    max_input_tokens_per_request=ignored,  # type: ignore[arg-type]
                )
                self.assertEqual(res["context_window"], 250_000)

            console = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {},
                "vertex_ai/gemini-4-neon",
                keep_prompt_room=False,
                max_input_tokens_per_request=200_000,
            )
            self.assertEqual(console["context_window"], 1_048_576)

    async def test_models_endpoint_applies_governance_cap_and_keeps_console_uncapped(self) -> None:
        async def _auth(_req: Any) -> Dict[str, str]:
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-core",
                "user_id": "u-1",
                "user_email": "dev@corp.example",
            }

        async def _litellm_app(_scope: Any, _recv: Any, send: Any) -> None:
            payload = json.dumps({"object": "list", "data": [{"id": "gemini-4-neon"}]}).encode("utf-8")
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": payload})

        base_hashes: Dict[str, Dict[Any, Any]] = {
            "agy:model:gemini-4-neon": {
                "enabled": "true",
                "lifecycle_status": "active",
                "provider": "google",
                "display_name": "Gemini 4 Neon",
                "context_window_tokens": "1000000",
            },
            "agy:model:small-model": {
                "enabled": "true",
                "lifecycle_status": "active",
                "provider": "google",
                "display_name": "Small Model",
                "context_window_tokens": "",
            },
            "agy:policy:org:org-acme": {"max_input_tokens_per_request": "400000"},
            "agy:policy:team:team-core": {"max_input_tokens_per_request": "200000"},
            "agy:policy:user:u-1": {"max_input_tokens_per_request": ""},
        }
        redis = _FakeModelsRedis(base_hashes)
        app = otel_ingest._AdminUiLockdownASGI(_litellm_app, redis_client=redis, auth_fn=_auth)

        with self._patch_litellm(), mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-console"}):
            st, _, raw = await _run_asgi_http(
                app, path="/v1/models", headers=[(b"authorization", b"Bearer sk-dev")]
            )
            self.assertEqual(st, 200)
            by_id = {m["id"]: m for m in json.loads(raw.decode("utf-8"))["data"]}
            self.assertEqual(by_id["gemini-4-neon"]["context_window"], 170_000)
            self.assertEqual(by_id["small-model"]["context_window"], 64_000)

            # Console master-key request still gets true un-capped limits.
            st_m, _, raw_m = await _run_asgi_http(
                app, path="/v1/models", headers=[(b"authorization", b"Bearer mk-console")]
            )
            self.assertEqual(st_m, 200)
            self.assertEqual(json.loads(raw_m.decode("utf-8"))["data"][0]["context_window"], 1_048_576)

        # hgetall-only Redis with bytes values works.
        bytes_hashes = dict(base_hashes)
        bytes_hashes["agy:policy:team:team-core"] = {b"max_input_tokens_per_request": b"100000"}
        app_hgetall = otel_ingest._AdminUiLockdownASGI(
            _litellm_app, redis_client=_FakeModelsRedis(bytes_hashes, hgetall_only=True), auth_fn=_auth
        )
        with self._patch_litellm():
            st_b, _, raw_b = await _run_asgi_http(
                app_hgetall, path="/v1/models", headers=[(b"authorization", b"Bearer sk-dev")]
            )
            self.assertEqual(st_b, 200)
            by_id_b = {m["id"]: m for m in json.loads(raw_b.decode("utf-8"))["data"]}
            self.assertEqual(by_id_b["gemini-4-neon"]["context_window"], 85_000)

        # Best-effort lookup falls back cleanly if reading max_input_tokens_per_request fails.
        no_override_hashes = dict(base_hashes)
        no_override_hashes["agy:model:gemini-4-neon"] = {
            **base_hashes["agy:model:gemini-4-neon"],
            "context_window_tokens": "",
        }
        app_err = otel_ingest._AdminUiLockdownASGI(
            _litellm_app,
            redis_client=_FakeModelsRedis(no_override_hashes, fail_field="max_input_tokens_per_request"),
            auth_fn=_auth,
        )
        otel_ingest._clear_model_catalog_scan_cache()
        with self._patch_litellm():
            st_e, _, raw_e = await _run_asgi_http(
                app_err, path="/v1/models", headers=[(b"authorization", b"Bearer sk-dev")]
            )
            self.assertEqual(st_e, 200)
            by_id_e = {m["id"]: m for m in json.loads(raw_e.decode("utf-8"))["data"]}
            self.assertEqual(by_id_e["gemini-4-neon"]["context_window"], 250_000)


if __name__ == "__main__":
    unittest.main()
