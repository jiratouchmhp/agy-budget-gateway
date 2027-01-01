"""Unit tests for OpenAI Codex gateway support and metered stateless /v1/responses."""

from __future__ import annotations

import ast
import json
import os
import pathlib
import re
import sys
import time
import unittest
import uuid
from types import SimpleNamespace
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from tests import test_antifraud_and_isolation as _af_tests  # noqa: E402
from tests import test_dpop_citizen_auth as _dpop_tests  # noqa: E402
from tests import test_model_armor_release1 as _ma_tests  # noqa: E402
from tests import test_r1_routes_and_mcp as _route_tests  # noqa: E402

import callbacks  # noqa: E402
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402

HTTPException = callbacks.HTTPException

CODEX_OFF_TEXT = "CODEX_DISABLED: Your admin has turned off Codex for company models."
NOT_APPROVED_TEXT = "NON_ANTIGRAVITY_CLIENT_BLOCKED: Only approved tools can use this gateway."
RESPONSES_URL = "https://gw.example.com/v1/responses"

FROM_CODEX: Dict[str, Dict[str, str]] = {
    "surface codex": {"X-AGY-Client-Surface": "codex"},
    "surface codex-cli": {"X-AGY-Client-Surface": "codex-cli"},
    "surface codex-vscode": {"X-AGY-Client-Surface": "  Codex-VSCode "},
    "UA codex_cli_rs": {"User-Agent": "codex_cli_rs/1.9.0 (linux; x86_64)"},
    "UA codex_vscode": {"User-Agent": "codex_vscode/1.9.0 vscode/1.99.0"},
    "UA codex-vscode": {"User-Agent": "codex-vscode/1.0"},
    "UA codex-cli": {"User-Agent": "codex-cli/1.9.0"},
    "UA openai-codex": {"User-Agent": "openai-codex/1.9.0"},
}


class _EmailDetector:
    EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")

    def __init__(self) -> None:
        self.seen: List[str] = []

    async def __call__(self, _method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        text = next(iter(payload.values()))["text"]
        self.seen.append(text)
        masked = self.EMAIL.sub("[EMAIL_ADDRESS]", text)
        return _ma_tests._ma_pass() if masked == text else _ma_tests._ma_mask(masked)


class _FakeBQ:
    def __init__(self) -> None:
        self.rows: List[Dict[str, Any]] = []

    def insert_rows_json(self, _table: str, rows: List[Dict[str, Any]], **_kwargs: Any) -> List[Any]:
        self.rows.extend(rows)
        return []


def _sse_bytes(event_name: str, payload: Dict[str, Any]) -> bytes:
    return f"event: {event_name}\ndata: {json.dumps(payload)}\n\n".encode("utf-8")


async def _aiter(items: List[Any]) -> AsyncIterator[Any]:
    for item in items:
        yield item


@unittest.skipUnless(_dpop_tests.HAS_CRYPTOGRAPHY, "cryptography package not installed")
class CodexPolicyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.broker_key, broker_jwk = _dpop_tests._generate_p256_keypair(kid="kid-codex")
        self.device_key, self.device_jwk = _dpop_tests._generate_p256_keypair()
        user = json.dumps(
            {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "u-alice",
                "user_email": "alice@corp.example",
                "status": "active",
            }
        )
        self.redis = _dpop_tests.FakeAsyncRedis(
            initial={
                "agy:broker:jwks": json.dumps({"keys": [broker_jwk]}),
                "agy:user_id:u-alice": user,
                "agy:user_email:alice@corp.example": user,
            }
        )
        custom_auth._reset_caches_for_tests(self.redis)
        patcher = mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-value-codex"},
            clear=False,
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(custom_auth._reset_caches_for_tests, None)
        self.sign_in = {
            "dpop": self._with_device_token,
            "mtls": self._with_certificate,
            "workload_sa": self._with_ci_token,
            "virtual_key": self._with_virtual_key,
        }

    def _set_ops(self, **fields: str) -> None:
        self.redis.hashes["agy:ops:settings"] = dict(fields)
        custom_auth._reset_caches_for_tests(self.redis)

    async def _with_device_token(
        self, headers: Dict[str, str], path: str = "", method: str = "POST"
    ) -> Any:
        target_path = path or "/v1/responses"
        url = f"https://gw.example.com{target_path}"
        htu_url = url.split("?", 1)[0]
        now = int(time.time())
        token = "agy_bt_" + _dpop_tests._sign_es256_jwt(
            self.broker_key,
            {"alg": "ES256", "typ": "at+jwt", "kid": "kid-codex"},
            {
                "iss": "agy-control-plane",
                "aud": "agy-gateway",
                "sub": "u-alice",
                "did": "dev-codex-01",
                "email": "alice@corp.example",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "cnf": {"jkt": custom_auth.compute_jwk_thumbprint(self.device_jwk)},
                "iat": now,
                "exp": now + 600,
            },
        )
        proof = _dpop_tests._sign_es256_jwt(
            self.device_key,
            {"alg": "ES256", "typ": "dpop+jwt", "jwk": self.device_jwk},
            {
                "jti": str(uuid.uuid4()),
                "htm": method,
                "htu": htu_url,
                "iat": now,
                "ath": _dpop_tests._compute_ath(token),
            },
        )
        request = SimpleNamespace(method=method, url=url, headers={"DPoP": proof, **headers})
        return await custom_auth.user_api_key_auth(request, token)

    async def _with_certificate(
        self, headers: Dict[str, str], path: str = "", method: str = "POST"
    ) -> Any:
        request = SimpleNamespace(
            method=method,
            url=f"https://gw.example.com{path or '/v1/responses'}",
            headers={
                "X-AGY-LB-Edge-Secret": "edge-secret-value-codex",
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-Subject-Dn": "CN=alice@corp.example,O=Corp",
                **headers,
            },
        )
        return await custom_auth.user_api_key_auth(request, custom_auth.MTLS_SENTINEL_API_KEY)

    async def _with_ci_token(self, headers: Dict[str, str], path: str = "") -> Any:
        now = int(time.time())
        token = "agy_bt_" + _dpop_tests._sign_es256_jwt(
            self.broker_key,
            {"alg": "ES256", "typ": "agy_workload_bt", "kid": "kid-codex"},
            {
                "iss": custom_auth.BROKER_TOKEN_ISSUER,
                "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
                "sa_id": "ci-codex-bot",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "iat": now - 5,
                "exp": now + 600,
            },
        )
        request = SimpleNamespace(
            method="POST",
            url=f"https://gw.example.com{path or '/v1/responses'}",
            headers=headers,
            client=SimpleNamespace(host="10.1.2.3"),
        )
        return await custom_auth.user_api_key_auth(request, token)

    async def _with_virtual_key(self, headers: Dict[str, str], path: str = "") -> Any:
        request = SimpleNamespace(
            method="POST",
            url=f"https://gw.example.com{path or '/v1/responses'}",
            headers=headers,
        )
        try:
            return await custom_auth.user_api_key_auth(request, "sk-virtual-secret-codex-999")
        except ValueError:
            return "delegated"

    async def _refusal(self, call: Any) -> Any:
        with self.assertRaises(custom_auth.ProxyException) as caught:
            await call
        return caught.exception

    async def test_absent_or_disabled_defaults_false_across_all_auth_paths(self) -> None:
        for fields in (
            {},
            {"codex_enabled": ""},
            {"codex_enabled": "false"},
            {"codex_enabled": "0"},
            {"codex_enabled": "false", "enforce_antigravity_client_only": "true"},
        ):
            self._set_ops(**fields)
            for sign_in, call in self.sign_in.items():
                for source, headers in FROM_CODEX.items():
                    with self.subTest(fields=fields, sign_in=sign_in, source=source):
                        refusal = await self._refusal(call(headers))
                        self.assertEqual(refusal.code, 403)
                        self.assertEqual(refusal.message, CODEX_OFF_TEXT)

    async def test_empty_api_key_with_delegated_header_enforces_codex_disabled(self) -> None:
        self._set_ops(codex_enabled="false")
        for key_hdr in (
            {"Authorization": "Bearer sk-delegated-codex"},
            {"x-api-key": "sk-delegated-codex"},
            {"x-goog-api-key": "sk-delegated-codex"},
            {"api-key": "sk-delegated-codex"},
        ):
            with self.subTest(key_hdr=key_hdr):
                req = SimpleNamespace(
                    method="POST",
                    url=RESPONSES_URL,
                    headers={"User-Agent": "codex_cli_rs/1.9.0", **key_hdr},
                )
                refusal = await self._refusal(custom_auth.user_api_key_auth(req, ""))
                self.assertEqual((refusal.code, refusal.message), (403, CODEX_OFF_TEXT))

    async def test_enabled_allows_all_auth_paths_and_leaves_other_tools_unaffected(self) -> None:
        self._set_ops(codex_enabled="false")
        for sign_in, call in self.sign_in.items():
            with self.subTest(other_tool=sign_in):
                self.assertTrue(await call({"User-Agent": "antigravity-desktop/1.9.0"}))

        self._set_ops(codex_enabled="true")
        for sign_in, call in self.sign_in.items():
            for source, headers in FROM_CODEX.items():
                with self.subTest(enabled=sign_in, source=source):
                    self.assertTrue(await call(headers))

    async def test_redis_error_fails_closed_503_for_codex_only(self) -> None:
        async def _broken(_key: str, field: str) -> Optional[str]:
            if field == "codex_enabled":
                raise ConnectionError("redis down")
            return None

        self._set_ops()
        with mock.patch.object(self.redis, "hget", _broken), self.assertLogs(
            custom_auth.logger, "ERROR"
        ):
            for sign_in, call in self.sign_in.items():
                with self.subTest(sign_in=sign_in):
                    refusal = await self._refusal(call(FROM_CODEX["surface codex-cli"]))
                    self.assertEqual(refusal.code, 503)
                    self.assertTrue(await call({"User-Agent": "antigravity-desktop/1.9.0"}))

    async def test_strict_antigravity_mode_allows_only_codex_paths(self) -> None:
        self._set_ops(enforce_antigravity_client_only="true", codex_enabled="true")
        allowed = (
            ("POST", "/v1/responses"),
            ("POST", "/responses"),
            ("POST", "/v1/responses?foo=bar"),
            ("GET", "/v1/models"),
            ("GET", "/models"),
        )
        blocked = (
            "/v1/chat/completions",
            "/v1/messages",
            "/v1/responses/resp_123",
            "/v1beta/models/gemini-4-neon:generateContent",
        )
        for sign_in in ("dpop", "mtls"):
            call = self.sign_in[sign_in]
            for source, headers in FROM_CODEX.items():
                for method, path in allowed:
                    with self.subTest(sign_in=sign_in, source=source, path=path):
                        auth = await call(headers, path, method)
                        self.assertEqual(auth.user_id, "u-alice")
                for path in blocked:
                    with self.subTest(sign_in=sign_in, source=source, blocked=path):
                        refusal = await self._refusal(call(headers, path))
                        self.assertEqual((refusal.code, refusal.message), (403, NOT_APPROVED_TEXT))

    async def test_policy_rejection_logs_include_actor_ids_and_request_id(self) -> None:
        self._set_ops(codex_enabled="false")
        emitted: List[str] = []
        with mock.patch.object(custom_auth._structured_logger, "info", side_effect=emitted.append):
            await self._refusal(
                self._with_device_token(
                    {"User-Agent": "codex_cli_rs/1.9.0", "X-Request-Id": "req-codex-dpop"}
                )
            )
            await self._refusal(
                self._with_certificate(
                    {"X-AGY-Client-Surface": "codex-vscode", "X-Request-Id": "req-codex-mtls"}
                )
            )
            await self._refusal(
                self._with_ci_token(
                    {"X-AGY-Client-Surface": "codex-cli", "X-Request-Id": "req-codex-sa"}
                )
            )
            await self._refusal(
                self._with_virtual_key(
                    {"X-AGY-Client-Surface": "codex", "X-Request-Id": "req-codex-vk"}
                )
            )

        entries = [json.loads(line) for line in emitted]
        self.assertEqual(len(entries), 4)
        for entry in entries:
            self.assertEqual(entry["agy_siem_event"], "policy_rejection")
            self.assertEqual(entry["http_status"], 403)
            self.assertEqual(entry["error_code"], "CODEX_DISABLED")
        self.assertEqual(entries[0]["user_id"], "u-alice")
        self.assertEqual(entries[0]["device_id"], "dev-codex-01")
        self.assertEqual(entries[0]["client_surface"], "codex")
        self.assertEqual(entries[0]["request_id"], "req-codex-dpop")
        self.assertEqual(entries[1]["user_id"], "u-alice")
        self.assertEqual(entries[1]["client_surface"], "codex-vscode")
        self.assertEqual(entries[1]["request_id"], "req-codex-mtls")
        self.assertEqual(entries[2]["sa_id"], "ci-codex-bot")
        self.assertEqual(entries[2]["request_id"], "req-codex-sa")
        self.assertEqual(entries[3]["request_id"], "req-codex-vk")


class ResponsesRouteGuardTests(unittest.IsolatedAsyncioTestCase):
    async def test_post_allowed_while_subpaths_other_methods_and_websocket_blocked(self) -> None:
        reached: List[Tuple[str, str]] = []

        async def _downstream(scope: Any, _recv: Any, send: Any) -> None:
            reached.append((str(scope.get("method", "")), str(scope.get("path", ""))))
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b'{"ok":true}'})

        app = otel_ingest._AdminUiLockdownASGI(_downstream)

        for path in ("/v1/responses", "/responses", "/v1/responses/"):
            self.assertTrue(otel_ingest.is_allowed_gateway_path(path))
            st, _, _ = await _route_tests._run_asgi_http(app, method="POST", path=path)
            self.assertEqual(st, 200, path)

        for path in ("/v1/responses/resp_123", "/responses/resp_123", "/v1/responses/resp_1/cancel"):
            self.assertFalse(otel_ingest.is_allowed_gateway_path(path))
            st, hdrs, _ = await _route_tests._run_asgi_http(app, method="POST", path=path)
            self.assertEqual(st, 403, path)
            self.assertEqual(hdrs.get("x-agy-error-code"), "ENDPOINT_NOT_ALLOWED")

        emitted: List[str] = []
        with mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append):
            for method in ("GET", "DELETE", "PUT", "PATCH", "HEAD", "OPTIONS"):
                for path in ("/v1/responses", "/responses"):
                    st, hdrs, _ = await _route_tests._run_asgi_http(app, method=method, path=path)
                    self.assertEqual(st, 405, f"{method} {path}")
                    self.assertEqual(hdrs.get("allow"), "POST")
                    self.assertEqual(hdrs.get("x-agy-error-code"), "METHOD_NOT_ALLOWED")

            # HTTP WebSocket upgrade header (including duplicate Upgrade headers) -> 426
            st_ws, hdrs_ws, _ = await _route_tests._run_asgi_http(
                app,
                method="GET",
                path="/v1/responses?token=secret-qs",
                headers=[(b"upgrade", b"h2c"), (b"upgrade", b"WebSocket")],
            )
            self.assertEqual(st_ws, 426)
            self.assertEqual(hdrs_ws.get("x-agy-error-code"), "WEBSOCKET_NOT_ALLOWED")

            # Native ASGI websocket scope -> closed fail-closed with code 1008 for ALL paths
            async def _ws_recv() -> Dict[str, Any]:
                return {"type": "websocket.connect"}

            for ws_path, expected_logged_path in (
                ("/v1/responses?k=v", "/v1/responses"),
                ("/v1/realtime?token=ws-secret-qs", "/v1/realtime"),
                ("/v1/responses/resp_1", "/v1/responses/resp_1"),
                ("/v1/chat/completions\r\n?x=1", "/v1/chat/completions"),
            ):
                ws_events: List[Dict[str, Any]] = []

                async def _ws_send(msg: Dict[str, Any], sink: List[Dict[str, Any]] = ws_events) -> None:
                    sink.append(msg)

                await app({"type": "websocket", "path": ws_path, "headers": []}, _ws_recv, _ws_send)
                self.assertEqual(
                    ws_events,
                    [{"type": "websocket.close", "code": 1008, "reason": "WEBSOCKET_NOT_ALLOWED"}],
                    ws_path,
                )
                last_entry = json.loads(emitted[-1])
                self.assertEqual(last_entry["agy_siem_event"], "policy_rejection")
                self.assertEqual(last_entry["http_status"], 426)
                self.assertEqual(last_entry["error_code"], "WEBSOCKET_NOT_ALLOWED")
                self.assertEqual(last_entry["path"], expected_logged_path)

        # Verify HTTP middleware parity
        async def _next(_req: Any) -> Any:
            return SimpleNamespace(status_code=200)

        mw_post = await otel_ingest.admin_ui_lockdown_middleware(
            SimpleNamespace(method="POST", url=SimpleNamespace(path="/v1/responses"), headers={}),
            _next,
        )
        self.assertEqual(mw_post.status_code, 200)

        for disallowed_method in ("GET", "OPTIONS"):
            mw_bad = await otel_ingest.admin_ui_lockdown_middleware(
                SimpleNamespace(method=disallowed_method, url=SimpleNamespace(path="/v1/responses"), headers={}),
                _next,
            )
            self.assertEqual(mw_bad.status_code, 405, disallowed_method)
            self.assertEqual(mw_bad.headers["Allow"], "POST")
            self.assertEqual(mw_bad.headers["X-AGY-Error-Code"], "METHOD_NOT_ALLOWED")

        mw_ws = await otel_ingest.admin_ui_lockdown_middleware(
            SimpleNamespace(
                method="GET",
                url=SimpleNamespace(path="/v1/responses"),
                headers={"Upgrade": "websocket"},
            ),
            _next,
        )
        self.assertEqual(mw_ws.status_code, 426)
        self.assertEqual(mw_ws.headers["X-AGY-Error-Code"], "WEBSOCKET_NOT_ALLOWED")

        log_entries = [json.loads(line) for line in emitted]
        self.assertTrue(any(e["error_code"] == "METHOD_NOT_ALLOWED" for e in log_entries))
        self.assertTrue(any(e["error_code"] == "WEBSOCKET_NOT_ALLOWED" for e in log_entries))
        self.assertFalse(any("secret-qs" in line for line in emitted))
        self.assertFalse(any("ws-secret-qs" in line for line in emitted))
        self.assertEqual(len(reached), 3)


class ResponsesStatelessAndBudgetTests(unittest.IsolatedAsyncioTestCase):
    def _make_budget(self, redis: Any) -> Tuple[callbacks.HierarchicalBudgetCallback, _FakeBQ]:
        bq = _FakeBQ()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = redis
        cb._lua_sha = "sha-test"
        cb._bq_client = bq
        cb._bq_finops_table = "demo.finops.usage_events"
        return cb, bq

    async def test_stateless_guard_rejects_previous_response_id_and_background_and_forces_store_false(
        self,
    ) -> None:
        redis = _af_tests._StrictFakeRedis()
        cb, bq = self._make_budget(redis)
        user = _af_tests._make_dpop_user()

        req_prev = {
            "model": "gpt-6.2-sol",
            "input": "continue",
            "previous_response_id": "resp_abc123",
            "reasoning": {"effort": "high"},
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        with self.assertRaises(HTTPException) as caught_prev:
            await cb.async_pre_call_hook(user, None, req_prev, "aresponses")
        self.assertEqual(caught_prev.exception.status_code, 400)
        self.assertEqual(caught_prev.exception.headers["X-AGY-Error-Code"], "UNSUPPORTED_PARAMETER")
        self.assertEqual(caught_prev.exception.headers["X-AGY-Block-Category"], "system")
        self.assertEqual(caught_prev.exception.headers["X-AGY-Triggered-Scope"], "request_validation")

        for bg_val in (True, "true", "TRUE", "1", "yes"):
            with self.subTest(background=bg_val):
                req_bg = {
                    "model": "gpt-6.2-sol",
                    "input": "run later",
                    "background": bg_val,
                    "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
                }
                with self.assertRaises(HTTPException) as caught_bg:
                    await cb.async_pre_call_hook(user, None, req_bg, "aresponses")
                self.assertEqual(caught_bg.exception.status_code, 400)
                self.assertEqual(caught_bg.exception.headers["X-AGY-Error-Code"], "UNSUPPORTED_PARAMETER")

        self.assertEqual(redis.eval_calls, [])
        self.assertGreaterEqual(len(bq.rows), 6)
        self.assertEqual(bq.rows[0]["effort"], "high")
        self.assertEqual(bq.rows[0]["error_code"], "UNSUPPORTED_PARAMETER")

        # Valid stateless request forces store=False and does not inject stream_options
        req_ok = {
            "model": "gpt-6.2-sol",
            "instructions": "Be concise.",
            "input": "hello",
            "store": True,
            "previous_response_id": "",
            "background": False,
            "stream": True,
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        out = await cb.async_pre_call_hook(user, None, req_ok, "aresponses")
        self.assertIs(out["store"], False)
        self.assertNotIn("stream_options", out)
        self.assertEqual(out["metadata"]["_agy_ctx"]["request_wire_protocol"], "openai_responses")

    async def test_budget_429_returns_openai_error_envelope_with_agy_headers(self) -> None:
        redis = _af_tests._StrictFakeRedis(
            check_result=["BLOCK", "user_monthly", 100, "", "1000000|1000000|0|0|0|0"]
        )
        cb, _ = self._make_budget(redis)
        req = {
            "model": "gpt-6.2-sol",
            "input": "hi",
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        with self.assertRaises(HTTPException) as caught:
            await cb.async_pre_call_hook(_af_tests._make_dpop_user(), None, req, "aresponses")
        self.assertEqual(caught.exception.status_code, 429)
        self.assertIsInstance(caught.exception.detail, dict)
        self.assertEqual(caught.exception.detail["error"]["type"], "rate_limit_error")
        self.assertEqual(caught.exception.detail["error"]["code"], "BUDGET_EXCEEDED")
        self.assertTrue(caught.exception.detail["error"]["message"])
        self.assertEqual(caught.exception.headers["X-AGY-Error-Code"], "BUDGET_EXCEEDED")
        self.assertEqual(caught.exception.headers["X-AGY-Block-Category"], "budget")

    async def test_flat_tools_counting_and_mcp_governance(self) -> None:
        data = {
            "model": "gpt-6.2-sol",
            "input": "check repo",
            "tools": [
                {"type": "function", "name": "read_file", "parameters": {"type": "object"}},
                {"type": "function", "function": {"name": "write_file", "parameters": {"type": "object"}}},
                {"type": "function", "name": "mcp__github__list_issues", "parameters": {"type": "object"}},
            ],
        }
        meta = callbacks._extract_request_tool_metadata(data)
        self.assertEqual(meta["declared_tool_count"], 3)
        self.assertEqual(meta["declared_mcp_tool_count"], 1)
        self.assertGreater(meta["tool_schema_est_tokens"], 0)
        self.assertEqual(meta["declared_mcp_servers"].get("mcp__github__list_issues"), "github")

        # Blocked MCP server on flat tool
        redis_block = _af_tests._StrictFakeRedis(
            hashes={"agy:policy:org:org-acme": {"blocked_mcp_servers": json.dumps(["github"])}}
        )
        cb_block, _ = self._make_budget(redis_block)
        with self.assertRaises(HTTPException) as caught_blk:
            await cb_block.async_pre_call_hook(
                _af_tests._make_dpop_user(),
                None,
                {
                    "model": "gpt-6.2-sol",
                    "input": "list issues",
                    "tools": [{"type": "function", "name": "mcp__github__list_issues"}],
                    "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
                },
                "aresponses",
            )
        self.assertEqual(caught_blk.exception.status_code, 403)
        self.assertEqual(caught_blk.exception.headers["X-AGY-Error-Code"], "MCP_SERVER_BLOCKED")

        # Allowlist rejects unlisted MCP server and permits listed server
        redis_allow = _af_tests._StrictFakeRedis(
            hashes={"agy:policy:org:org-acme": {"allowed_mcp_servers": json.dumps(["jira"])}}
        )
        cb_allow, _ = self._make_budget(redis_allow)
        with self.assertRaises(HTTPException) as caught_allow:
            await cb_allow.async_pre_call_hook(
                _af_tests._make_dpop_user(),
                None,
                {
                    "model": "gpt-6.2-sol",
                    "input": "list issues",
                    "tools": [{"type": "function", "name": "mcp__github__list_issues"}],
                    "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
                },
                "aresponses",
            )
        self.assertEqual(caught_allow.exception.status_code, 403)
        self.assertEqual(caught_allow.exception.headers["X-AGY-Error-Code"], "MCP_SERVER_BLOCKED")

        ok_out = await cb_allow.async_pre_call_hook(
            _af_tests._make_dpop_user(),
            None,
            {
                "model": "gpt-6.2-sol",
                "input": "get ticket",
                "tools": [{"type": "function", "name": "mcp__jira__get_issue"}],
                "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
            },
            "aresponses",
        )
        self.assertEqual(ok_out["metadata"]["_agy_ctx"]["declared_tool_count"], 1)

    async def test_precall_token_estimate_includes_instructions_input_and_tools(self) -> None:
        base = {"model": "gpt-6.2-sol", "input": "x" * 400}
        with_inst = {**base, "instructions": "y" * 800}
        with_tools = {**with_inst, "tools": [{"type": "function", "name": "run", "description": "z" * 1200}]}

        b_base = callbacks.HierarchicalBudgetCallback._measure_prompt_payload_bytes(base)
        b_inst = callbacks.HierarchicalBudgetCallback._measure_prompt_payload_bytes(with_inst)
        b_tools = callbacks.HierarchicalBudgetCallback._measure_prompt_payload_bytes(with_tools)
        self.assertGreater(b_inst, b_base + 700)
        self.assertGreater(b_tools, b_inst + 1100)

    async def test_reasoning_max_normalized_for_gemini4_deployment(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        kwargs = {"model": "vertex_ai/gemini-4-neon", "reasoning": {"effort": "max"}}
        adapted = await compat.async_pre_call_deployment_hook(kwargs, "aresponses")
        self.assertIsNotNone(adapted)
        self.assertEqual(adapted["reasoning"]["effort"], "xhigh")
        self.assertEqual(kwargs["reasoning"]["effort"], "max")

    async def test_percent_encoded_path_numeric_background_call_types_and_fail_open_ctx(self) -> None:
        # SF3: percent-encoded paths and responses_api/aresponses_api call_types
        for url in (
            "https://gw.example.com/v1/%72esponses",
            "https://gw.example.com/v1/responses%2F",
            "https://gw.example.com/v1//%72esponses//?x=1",
            "https://gw.example.com/%72esponses",
        ):
            with self.subTest(url=url):
                self.assertTrue(callbacks._is_responses_request({"proxy_server_request": {"url": url}}))
        self.assertFalse(
            callbacks._is_responses_request({"proxy_server_request": {"path": "/v1/%2e%2e/responses"}})
        )
        for ct in ("responses", "aresponses", "responses_api", "aresponses_api"):
            self.assertTrue(callbacks._is_responses_request({}, ct), ct)
        self.assertFalse(callbacks._is_responses_request({}, "acompletion"))

        # SF3: numeric background != 0 rejected even via percent-encoded URL; 0 allowed
        redis = _af_tests._StrictFakeRedis()
        cb, _ = self._make_budget(redis)
        user = _af_tests._make_dpop_user()
        for bg_val in (1, -1, 0.5):
            with self.subTest(background=bg_val):
                req_bg = {
                    "model": "gpt-6.2-sol",
                    "input": "run later",
                    "background": bg_val,
                    "proxy_server_request": {"url": "https://gw.example.com/v1/%72esponses", "headers": {}},
                }
                with self.assertRaises(HTTPException) as caught:
                    await cb.async_pre_call_hook(user, None, req_bg, "")
                self.assertEqual(caught.exception.status_code, 400)
                self.assertEqual(caught.exception.headers["X-AGY-Error-Code"], "UNSUPPORTED_PARAMETER")

        req_zero = {
            "model": "gpt-6.2-sol",
            "input": "ok",
            "background": 0,
            "store": True,
            "proxy_server_request": {"url": "https://gw.example.com/v1/responses%2F", "headers": {}},
        }
        out_zero = await cb.async_pre_call_hook(user, None, req_zero, "")
        self.assertIs(out_zero["store"], False)

        # SF5: _build_fail_open_ctx populates request_wire_protocol
        now_utc = callbacks.dt.datetime.now(callbacks.dt.timezone.utc)
        hierarchy = {"org_id": "org-acme", "bu_id": "bu-eng", "team_id": "team-platform", "user_id": "u-alice"}
        fo_ctx = cb._build_fail_open_ctx(
            data={"model": "claude-sonnet-5-5", "input": "hi"},
            request_id="req-fo-1",
            trace_id="t-1",
            span_id="s-1",
            hierarchy=hierarchy,
            requested_model="claude-sonnet-5-5",
            client_surface="codex-cli",
            client_ip_hash=None,
            auth_method="dpop",
            budget_check_ms=1,
            now_utc=now_utc,
            model_cfg={"wire_protocol": "anthropic"},
            call_type="aresponses_api",
        )
        self.assertEqual(fo_ctx["request_wire_protocol"], "openai_responses")
        self.assertEqual(fo_ctx["wire_protocol"], "anthropic")

        fo_ctx_path = cb._build_fail_open_ctx(
            data={"model": "claude-sonnet-5-5", "proxy_server_request": {"url": "https://gw.example.com/v1/%72esponses"}},
            request_id="req-fo-2",
            trace_id="t-2",
            span_id="s-2",
            hierarchy=hierarchy,
            requested_model="claude-sonnet-5-5",
            client_surface="codex-cli",
            client_ip_hash=None,
            auth_method="dpop",
            budget_check_ms=1,
            now_utc=now_utc,
            model_cfg={"wire_protocol": "anthropic"},
        )
        self.assertEqual(fo_ctx_path["request_wire_protocol"], "openai_responses")

        # End-to-end Redis circuit-open fail-open preserves request_wire_protocol via call_type
        cb._fail_open = True
        cb._ops_cache = (time.monotonic() + 60.0, {"fail_closed_on_redis_error": "false"})
        cb._redis_circuit_open_until = time.monotonic() + 60.0
        fo_req: Dict[str, Any] = {"model": "claude-sonnet-5-5", "input": "hi", "store": True}
        fo_out = await cb.async_pre_call_hook(user, None, fo_req, "aresponses_api")
        self.assertIs(fo_out["store"], False)
        self.assertEqual(fo_out["metadata"]["_agy_ctx"]["request_wire_protocol"], "openai_responses")


class ResponsesModelArmorAndMeteringTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.detector = _EmailDetector()
        self.cache = _ma_tests._RichCacheRedis(
            hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask"}}
        )
        self.armor = callbacks.NativeGenAIModelArmorCallback()
        self.armor._project_id = "proj-test"
        self.armor._template_id = "tpl-test"
        self.armor._location = "us-central1"
        self.armor._redis = self.cache
        self.armor._call_model_armor = self.detector  # type: ignore[method-assign]
        self.user = _ma_tests._make_user()

    async def test_logprobs_stripped_in_enforce_mode_and_prompt_scanned_without_duplicates(self) -> None:
        # String input + instructions
        req_str: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "instructions": "System owner admin@corp.example",
            "input": "Hello alice@corp.example",
            "logprobs": True,
            "top_logprobs": 5,
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        items_str = self.armor._extract_prompt_scan_items(req_str)
        self.assertEqual(len(items_str), 2)
        await self.armor.async_pre_call_hook(self.user, None, req_str, "aresponses")
        self.assertNotIn("logprobs", req_str)
        self.assertNotIn("top_logprobs", req_str)
        self.assertEqual(req_str["instructions"], "System owner [EMAIL_ADDRESS]")
        self.assertEqual(req_str["input"], "Hello [EMAIL_ADDRESS]")

        # Structured input list with messages, function_call, function_call_output
        req_list: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "instructions": "Follow rules",
            "input": [
                {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "Dev rule"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Earlier u1@corp.example"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Sure"}]},
                {"type": "function_call", "name": "lookup", "arguments": '{"email":"fc@corp.example"}'},
                {"type": "function_call_output", "call_id": "c1", "output": "Found fco@corp.example"},
            ],
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        items = self.armor._extract_prompt_scan_items(req_list)
        self.assertEqual(len(items), 6)
        by_text = {it["text"]: it for it in items}
        self.assertTrue(by_text["Follow rules"]["is_system"])
        self.assertTrue(by_text["Dev rule"]["is_system"])
        self.assertTrue(by_text["Earlier u1@corp.example"]["is_prior_turn"])
        self.assertTrue(by_text["Sure"]["is_prior_turn"])
        self.assertFalse(by_text['{"email":"fc@corp.example"}']["is_prior_turn"])
        self.assertFalse(by_text["Found fco@corp.example"]["is_prior_turn"])
        self.assertTrue(by_text["Found fco@corp.example"]["is_tool_result"])

        await self.armor.async_pre_call_hook(self.user, None, req_list, "aresponses")
        self.assertEqual(req_list["input"][3]["arguments"], '{"email":"[EMAIL_ADDRESS]"}')
        self.assertEqual(req_list["input"][4]["output"], "Found [EMAIL_ADDRESS]")

    async def test_streaming_sse_scans_all_responses_event_types(self) -> None:
        events = [
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": "Hi alice@corp.example."}),
            _sse_bytes("response.refusal.delta", {"type": "response.refusal.delta", "delta": "No bob@corp.example."}),
            _sse_bytes("response.reasoning_summary_text.delta", {"type": "response.reasoning_summary_text.delta", "delta": "Think carol@corp.example"}),
            _sse_bytes("response.function_call_arguments.delta", {"type": "response.function_call_arguments.delta", "item_id": "fc_1", "delta": '{"to":"dave@'}),
            _sse_bytes("response.function_call_arguments.delta", {"type": "response.function_call_arguments.delta", "item_id": "fc_1", "delta": 'corp.example"}'}),
            _sse_bytes("response.function_call_arguments.done", {"type": "response.function_call_arguments.done", "item_id": "fc_1", "arguments": '{"to":"dave@corp.example"}'}),
            _sse_bytes(
                "response.output_item.done",
                {
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {
                        "type": "function_call",
                        "id": "fc_1",
                        "name": "send",
                        "arguments": '{"to":"erin@corp.example"}',
                    },
                },
            ),
            _sse_bytes(
                "response.completed",
                {
                    "type": "response.completed",
                    "response": {
                        "usage": {"input_tokens": 120, "output_tokens": 30},
                        "output": [
                            {
                                "type": "message",
                                "content": [{"type": "output_text", "text": "Final frank@corp.example"}],
                            }
                        ],
                    },
                },
            ),
        ]
        req: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "input": "hi",
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        out_chunks = [
            c async for c in self.armor.async_post_call_streaming_iterator_hook(self.user, _aiter(events), req)
        ]
        joined = b"".join(out_chunks).decode("utf-8")
        for leaked in (
            "alice@corp.example",
            "bob@corp.example",
            "carol@corp.example",
            "dave@corp.example",
            "erin@corp.example",
            "frank@corp.example",
        ):
            self.assertNotIn(leaked, joined)
        self.assertIn("[EMAIL_ADDRESS]", joined)
        self.assertEqual(req["metadata"]["_agy_stream_usage"]["input_tokens"], 120)
        self.assertEqual(req["metadata"]["_agy_stream_usage"]["output_tokens"], 30)

    async def test_non_stream_responses_output_scan_and_text_extraction(self) -> None:
        resp_dict = {
            "id": "resp_1",
            "output": [
                {
                    "type": "message",
                    "content": [
                        {"type": "output_text", "text": "Reach grace@corp.example"},
                        {"type": "refusal", "refusal": "Cannot email heidi@corp.example"},
                    ],
                },
                {"type": "function_call", "name": "mail", "arguments": '{"to":"ivan@corp.example"}'},
            ],
            "output_text": "Reach grace@corp.example",
        }
        req = {"model": "gpt-6.2-sol", "proxy_server_request": {"url": RESPONSES_URL}}
        await self.armor.async_post_call_success_hook(req, self.user, resp_dict)
        self.assertEqual(resp_dict["output"][0]["content"][0]["text"], "Reach [EMAIL_ADDRESS]")
        self.assertEqual(resp_dict["output"][0]["content"][1]["refusal"], "Cannot email [EMAIL_ADDRESS]")
        self.assertEqual(json.loads(resp_dict["output"][1]["arguments"]), {"to": "[EMAIL_ADDRESS]"})
        self.assertEqual(resp_dict["output_text"], "Reach [EMAIL_ADDRESS]")
        self.assertEqual(
            callbacks.HierarchicalBudgetCallback._extract_response_text(resp_dict),
            "Reach [EMAIL_ADDRESS]",
        )
        # Also verify object with read-only output_text property does not raise
        class _RespObj:
            def __init__(self) -> None:
                self.output = [
                    SimpleNamespace(
                        type="message",
                        content=[SimpleNamespace(type="output_text", text="Obj judy@corp.example")],
                    )
                ]

            @property
            def output_text(self) -> str:
                return self.output[0].content[0].text

        obj = _RespObj()
        await self.armor.async_post_call_success_hook(req, self.user, obj)
        self.assertEqual(obj.output_text, "Obj [EMAIL_ADDRESS]")
        self.assertEqual(
            callbacks.HierarchicalBudgetCallback._extract_response_text({"output": [{"content": [{"text": "only output"}]}]}),
            "only output",
        )

    async def test_usage_chars_tools_surface_and_ast_effort_check(self) -> None:
        # _merge_stream_usage reads frame.response.usage
        req: Dict[str, Any] = {"metadata": {}}
        callbacks._merge_stream_usage(
            req,
            {"type": "response.completed", "response": {"usage": {"input_tokens": 50, "output_tokens": 25}}},
        )
        self.assertEqual(req["metadata"]["_agy_stream_usage"], {"input_tokens": 50, "output_tokens": 25})

        # _extract_usage_details classifies bare input_tokens/output_tokens as openai for openai_responses
        bare = {"usage": {"input_tokens": 500, "output_tokens": 100}}
        d_resp = callbacks.HierarchicalBudgetCallback._extract_usage_details(
            bare, wire_protocol="openai_responses"
        )
        self.assertEqual(d_resp["usage_format"], "openai")
        self.assertEqual((d_resp["input_tokens"], d_resp["output_tokens"]), (500, 100))

        d_anth = callbacks.HierarchicalBudgetCallback._extract_usage_details(bare)
        self.assertEqual(d_anth["usage_format"], "anthropic")

        detailed = {
            "usage": {
                "input_tokens": 1000,
                "output_tokens": 200,
                "input_tokens_details": {"cached_tokens": 400},
                "output_tokens_details": {"reasoning_tokens": 80},
            }
        }
        d_det = callbacks.HierarchicalBudgetCallback._extract_usage_details(
            detailed, wire_protocol="openai_responses"
        )
        self.assertEqual(d_det["usage_format"], "openai")
        self.assertEqual((d_det["cached_tokens"], d_det["thinking_tokens"]), (400, 80))

        # Wire protocol inference & compatibility
        self.assertEqual(
            callbacks.HierarchicalBudgetCallback._infer_request_wire_protocol(
                {"proxy_server_request": {"url": RESPONSES_URL}}, "", None
            ),
            "openai_responses",
        )
        self.assertEqual(
            callbacks.HierarchicalBudgetCallback._infer_request_wire_protocol({}, "aresponses", None),
            "openai_responses",
        )
        self.assertTrue(callbacks.HierarchicalBudgetCallback._is_wire_protocol_compatible("openai_responses", "genai"))
        self.assertTrue(callbacks.HierarchicalBudgetCallback._is_wire_protocol_compatible("openai_responses", "anthropic"))

        # _count_frame_chars_breakdown
        cnt = callbacks.HierarchicalBudgetCallback._count_frame_chars_breakdown
        self.assertEqual(cnt({"type": "response.output_text.delta", "delta": "hello"}), (5, 0))
        self.assertEqual(cnt({"type": "response.refusal.delta", "delta": "nope"}), (4, 0))
        self.assertEqual(cnt({"type": "response.function_call_arguments.delta", "delta": '{"a":1}'}), (7, 0))
        self.assertEqual(cnt({"type": "response.reasoning_summary_text.delta", "delta": "think"}), (0, 5))

        # _scan_sse_payload_for_tools deduplicates added + done by id/call_id
        genai_calls: List[Dict[str, Any]] = []
        accum: Dict[int, Dict[str, Any]] = {}
        callbacks._scan_sse_payload_for_tools(
            {
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "shell", "arguments": ""},
            },
            genai_calls,
            accum,
            req,
        )
        callbacks._scan_sse_payload_for_tools(
            {
                "type": "response.function_call_arguments.delta",
                "output_index": 0,
                "item_id": "fc_1",
                "delta": '{"cmd":"ls"}',
            },
            genai_calls,
            accum,
            req,
        )
        callbacks._scan_sse_payload_for_tools(
            {
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "shell", "arguments": '{"cmd":"ls"}'},
            },
            genai_calls,
            accum,
            req,
        )
        self.assertEqual(len(accum), 1)
        self.assertEqual(accum[0]["tool_name"], "shell")
        self.assertEqual(accum[0]["tool_call_id"], "call_1")
        self.assertEqual(accum[0]["arg_bytes"], len('{"cmd":"ls"}'))

        # UA detection for codex-cli / codex-vscode (including VS Code precedence)
        for headers, expected in (
            ({"User-Agent": "codex_vscode/1.9.0 vscode/1.99"}, "codex-vscode"),
            ({"User-Agent": "codex-vscode/1.9.0"}, "codex-vscode"),
            ({"User-Agent": "codex_cli_rs/1.9.0 (linux)"}, "codex-cli"),
            ({"User-Agent": "codex-cli/1.9.0"}, "codex-cli"),
            ({"User-Agent": "openai-codex/1.9.0"}, "codex-cli"),
            ({"X-AGY-Client-Surface": "codex-vscode", "User-Agent": "codex_cli_rs/1.9.0"}, "codex-vscode"),
        ):
            with self.subTest(headers=headers):
                self.assertEqual(
                    callbacks._extract_client_surface({"proxy_server_request": {"headers": headers}}),
                    expected,
                )

        # Mirror test_eval_runner.py AST check: every FinOps/rejection telemetry call passes effort=
        tree = ast.parse((GATEWAY_DIR / "callbacks.py").read_text(encoding="utf-8"))
        missing = [
            node.lineno
            for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in ("_emit_finops_row", "_emit_policy_rejection_telemetry")
            and "effort" not in {k.arg for k in node.keywords}
        ]
        self.assertEqual(missing, [])

    async def test_non_sse_dict_chunks_keepalive_and_end_to_end_usage_format(self) -> None:
        req: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "input": "hi",
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        dict_chunks = [
            {"type": "response.output_text.delta", "delta": "Ping mallory@corp.example"},
            {
                "type": "response.completed",
                "response": {
                    "output": [
                        {"type": "message", "content": [{"type": "output_text", "text": "Done nina@corp.example"}]}
                    ]
                },
            },
        ]
        out_dicts = [
            c
            async for c in self.armor.async_post_call_streaming_iterator_hook(
                self.user, _aiter(dict_chunks), req
            )
        ]
        self.assertEqual(out_dicts[0]["delta"], "Ping [EMAIL_ADDRESS]")
        self.assertEqual(
            out_dicts[1]["response"]["output"][0]["content"][0]["text"],
            "Done [EMAIL_ADDRESS]",
        )

        # Keepalive on held Responses SSE tool-call delta (bytes and str)
        held_ev = _sse_bytes(
            "response.function_call_arguments.delta",
            {"type": "response.function_call_arguments.delta", "item_id": "fc_ka", "delta": '{"a":'},
        )
        now_box = [0.0]

        async def _delayed_stream(item: Any) -> AsyncIterator[Any]:
            now_box[0] = callbacks.STREAM_KEEPALIVE_SEC + 1.0
            yield item

        with mock.patch.object(callbacks.time, "monotonic", side_effect=lambda: now_box[0]):
            ka_bytes = [
                c
                async for c in self.armor.async_post_call_streaming_iterator_hook(
                    self.user, _delayed_stream(held_ev), dict(req)
                )
            ]
        self.assertIn(b": keepalive\n\n", ka_bytes)

        now_box[0] = 0.0
        with mock.patch.object(callbacks.time, "monotonic", side_effect=lambda: now_box[0]):
            ka_str = [
                c
                async for c in self.armor.async_post_call_streaming_iterator_hook(
                    self.user, _delayed_stream(held_ev.decode("utf-8")), dict(req)
                )
            ]
        self.assertIn(": keepalive\n\n", ka_str)

        # End-to-end async_log_success_event classifies bare Responses usage as openai
        redis = _af_tests._StrictFakeRedis(
            hashes={"agy:model:claude-sonnet-5-5": {"enabled": "true", "wire_protocol": "anthropic"}}
        )
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = redis
        cb._lua_sha = "sha-test"
        pre_req: Dict[str, Any] = {
            "model": "claude-sonnet-5-5",
            "input": "hello",
            "proxy_server_request": {"url": RESPONSES_URL, "headers": {}},
        }
        await cb.async_pre_call_hook(_af_tests._make_dpop_user(), None, pre_req, "aresponses")
        seen_formats: List[str] = []
        orig_compute = cb._compute_cost_micro_usd

        def _spy_compute(*args: Any, **kwargs: Any) -> int:
            seen_formats.append(str(kwargs.get("usage_format")))
            return orig_compute(*args, **kwargs)

        with mock.patch.object(cb, "_compute_cost_micro_usd", side_effect=_spy_compute):
            await cb.async_log_success_event(
                pre_req,
                {"usage": {"input_tokens": 1000, "output_tokens": 200}},
                0.0,
                1.0,
            )
        self.assertEqual(seen_formats, ["openai"])

    async def test_include_logprobs_stripped_in_enforce_mode_only(self) -> None:
        # Blocker #3: drop include completely when only message.output_text.logprobs
        req_only: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "input": "hello",
            "include": ["  Message.Output_Text.Logprobs "],
            "proxy_server_request": {"url": RESPONSES_URL},
        }
        await self.armor.async_pre_call_hook(self.user, None, req_only, "aresponses")
        self.assertNotIn("include", req_only)

        # Keep sibling include entries intact
        req_mixed: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "input": "hello",
            "include": ["reasoning.encrypted_content", "message.output_text.logprobs"],
            "proxy_server_request": {"url": RESPONSES_URL},
        }
        await self.armor.async_pre_call_hook(self.user, None, req_mixed, "aresponses")
        self.assertEqual(req_mixed["include"], ["reasoning.encrypted_content"])

        # Preserve in observe_only mode
        self.cache.hashes["agy:ops:settings"]["model_armor_mode"] = "observe_only"
        self.armor._ops_cache = None
        req_obs: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "input": "hello",
            "include": ["message.output_text.logprobs"],
            "proxy_server_request": {"url": RESPONSES_URL},
        }
        await self.armor.async_pre_call_hook(self.user, None, req_obs, "aresponses")
        self.assertEqual(req_obs["include"], ["message.output_text.logprobs"])

    async def test_content_part_and_reasoning_summary_part_dict_and_object_scanning(self) -> None:
        # Blocker #2: flush channels and SSE scanning/mutation
        req: Dict[str, Any] = {"model": "gpt-6.2-sol", "proxy_server_request": {"url": RESPONSES_URL}}
        ch_cp = self.armor._parse_sse_frame_channels(
            'event: response.content_part.done\ndata: {"type":"response.content_part.done","part":{"type":"output_text","text":"ok"}}',
            req,
        )
        self.assertEqual(ch_cp["flush_channels"], [(0, "content")])
        ch_rs = self.armor._parse_sse_frame_channels(
            'event: response.reasoning_summary_part.done\ndata: {"type":"response.reasoning_summary_part.done","part":{"type":"summary_text","text":"ok"}}',
            req,
        )
        self.assertEqual(ch_rs["flush_channels"], [(0, "thoughts")])

        events = [
            _sse_bytes(
                "response.content_part.added",
                {"type": "response.content_part.added", "part": {"type": "output_text", "text": "Init cp-add@corp.example"}},
            ),
            _sse_bytes(
                "response.content_part.added",
                {"type": "response.content_part.added", "part": {"type": "refusal", "refusal": "Ref cp-add-ref@corp.example"}},
            ),
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": "Split cp-"}),
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": "delta@corp.example"}),
            _sse_bytes(
                "response.content_part.done",
                {"type": "response.content_part.done", "part": {"type": "output_text", "text": "Done cp-done@corp.example"}},
            ),
            _sse_bytes(
                "response.content_part.done",
                {"type": "response.content_part.done", "part": {"type": "refusal", "refusal": "Done cp-ref@corp.example"}},
            ),
            _sse_bytes(
                "response.reasoning_summary_part.added",
                {"type": "response.reasoning_summary_part.added", "part": {"type": "summary_text", "text": "Init rs-add@corp.example"}},
            ),
            _sse_bytes("response.reasoning_summary_text.delta", {"type": "response.reasoning_summary_text.delta", "delta": "Think rs-delta@corp.example"}),
            _sse_bytes(
                "response.reasoning_summary_part.done",
                {"type": "response.reasoning_summary_part.done", "part": {"type": "summary_text", "text": "Done rs-done@corp.example"}},
            ),
        ]
        out_chunks = [
            c async for c in self.armor.async_post_call_streaming_iterator_hook(self.user, _aiter(events), dict(req))
        ]
        joined = b"".join(out_chunks).decode("utf-8")
        for leaked in (
            "cp-add@corp.example",
            "cp-add-ref@corp.example",
            "cp-delta@corp.example",
            "cp-done@corp.example",
            "cp-ref@corp.example",
            "rs-add@corp.example",
            "rs-delta@corp.example",
            "rs-done@corp.example",
        ):
            self.assertNotIn(leaked, joined)

        # Object frame/part scanning via _sanitize_sse_structured_tools & _sanitize_non_native_response
        ma_state = self.armor._ensure_ma_state(dict(req))
        obj_cp_done = SimpleNamespace(
            type="response.content_part.done",
            part=SimpleNamespace(type="output_text", text="Obj t@corp.example", refusal="Obj r@corp.example"),
        )
        self.assertTrue(await self.armor._sanitize_sse_structured_tools(obj_cp_done, ma_state))
        self.assertEqual(obj_cp_done.part.text, "Obj [EMAIL_ADDRESS]")
        self.assertEqual(obj_cp_done.part.refusal, "Obj [EMAIL_ADDRESS]")

        obj_rs_done = SimpleNamespace(
            type="response.reasoning_summary_part.done",
            part=SimpleNamespace(type="summary_text", text="Obj rs@corp.example"),
        )
        mut_rs, _ = await self.armor._sanitize_non_native_response(obj_rs_done, ma_state)
        self.assertTrue(mut_rs)
        self.assertEqual(obj_rs_done.part.text, "Obj [EMAIL_ADDRESS]")

        obj_cp_added = SimpleNamespace(
            type="response.content_part.added",
            part=SimpleNamespace(type="output_text", text="Obj add@corp.example"),
        )
        self.assertTrue(await self.armor._sanitize_sse_structured_tools(obj_cp_added, ma_state))
        self.assertEqual(obj_cp_added.part.text, "Obj [EMAIL_ADDRESS]")

    async def test_sf1_extended_responses_prompt_and_output_items_and_events(self) -> None:
        # Prompt scanning & in-place mutation
        req: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "input": [
                {"type": "custom_tool_call", "name": "apply_patch", "input": "patch ct-in@corp.example"},
                {"type": "custom_tool_call_output", "call_id": "c1", "output": "ok ct-out@corp.example"},
                {
                    "type": "mcp_call",
                    "name": "search",
                    "arguments": '{"q":"mcp-arg@corp.example"}',
                    "output": "res mcp-out@corp.example",
                },
                {
                    "type": "local_shell_call",
                    "action": {"type": "exec", "command": ["bash", "-lc", "echo lsc@corp.example"]},
                },
                {"type": "local_shell_call_output", "call_id": "s1", "output": "out lsco@corp.example"},
                {
                    "type": "reasoning",
                    "summary": [{"type": "summary_text", "text": "sum rsum@corp.example"}],
                    "content": [{"type": "reasoning_text", "text": "raw rcnt@corp.example"}],
                },
            ],
            "proxy_server_request": {"url": RESPONSES_URL},
        }
        items = self.armor._extract_prompt_scan_items(req)
        by_text = {it["text"]: it for it in items}
        self.assertTrue(by_text["ok ct-out@corp.example"]["is_tool_result"])
        self.assertTrue(by_text["out lsco@corp.example"]["is_tool_result"])
        self.assertTrue(by_text["res mcp-out@corp.example"]["is_tool_result"])
        self.assertFalse(by_text["patch ct-in@corp.example"]["is_tool_result"])
        self.assertFalse(by_text['{"q":"mcp-arg@corp.example"}']["is_tool_result"])
        self.assertEqual(by_text["raw rcnt@corp.example"]["role"], "assistant")

        await self.armor.async_pre_call_hook(self.user, None, req, "aresponses")
        self.assertEqual(req["input"][0]["input"], "patch [EMAIL_ADDRESS]")
        self.assertEqual(req["input"][1]["output"], "ok [EMAIL_ADDRESS]")
        self.assertEqual(req["input"][2]["arguments"], '{"q":"[EMAIL_ADDRESS]"}')
        self.assertEqual(req["input"][2]["output"], "res [EMAIL_ADDRESS]")
        self.assertEqual(req["input"][3]["action"]["command"][2], "echo [EMAIL_ADDRESS]")
        self.assertEqual(req["input"][4]["output"], "out [EMAIL_ADDRESS]")
        self.assertEqual(req["input"][5]["summary"][0]["text"], "sum [EMAIL_ADDRESS]")
        self.assertEqual(req["input"][5]["content"][0]["text"], "raw [EMAIL_ADDRESS]")

        # Streaming SSE for mcp_call_arguments, custom_tool_call_input, reasoning_text & output_item.done
        events = [
            _sse_bytes("response.mcp_call_arguments.delta", {"type": "response.mcp_call_arguments.delta", "item_id": "mc_1", "delta": '{"to":"mc-d@'}),
            _sse_bytes("response.mcp_call_arguments.delta", {"type": "response.mcp_call_arguments.delta", "item_id": "mc_1", "delta": 'corp.example"}'}),
            _sse_bytes("response.mcp_call_arguments.done", {"type": "response.mcp_call_arguments.done", "item_id": "mc_1", "arguments": '{"to":"mc-done@corp.example"}'}),
            _sse_bytes("response.custom_tool_call_input.delta", {"type": "response.custom_tool_call_input.delta", "item_id": "ct_1", "delta": "send ct-d@"}),
            _sse_bytes("response.custom_tool_call_input.delta", {"type": "response.custom_tool_call_input.delta", "item_id": "ct_1", "delta": "corp.example"}),
            _sse_bytes("response.custom_tool_call_input.done", {"type": "response.custom_tool_call_input.done", "item_id": "ct_1", "input": "send ct-done@corp.example"}),
            _sse_bytes("response.reasoning_text.delta", {"type": "response.reasoning_text.delta", "delta": "think rt-d@"}),
            _sse_bytes("response.reasoning_text.delta", {"type": "response.reasoning_text.delta", "delta": "corp.example"}),
            _sse_bytes("response.reasoning_text.done", {"type": "response.reasoning_text.done", "text": "think rt-done@corp.example"}),
            _sse_bytes(
                "response.output_item.done",
                {"type": "response.output_item.done", "item": {"type": "custom_tool_call", "id": "ct_1", "input": "item ct-item@corp.example"}},
            ),
            _sse_bytes(
                "response.output_item.done",
                {"type": "response.output_item.done", "item": {"type": "local_shell_call", "id": "ls_1", "action": {"type": "exec", "command": ["echo", "ls-item@corp.example"]}}},
            ),
            _sse_bytes(
                "response.output_item.done",
                {"type": "response.output_item.done", "item": {"type": "reasoning", "summary": [{"text": "rs@corp.example"}], "content": [{"text": "rc@corp.example"}]}},
            ),
        ]
        stream_req: Dict[str, Any] = {"model": "gpt-6.2-sol", "proxy_server_request": {"url": RESPONSES_URL}}
        out_chunks = [
            c async for c in self.armor.async_post_call_streaming_iterator_hook(self.user, _aiter(events), stream_req)
        ]
        joined = b"".join(out_chunks).decode("utf-8")
        for leaked in (
            "mc-d@corp.example",
            "mc-done@corp.example",
            "ct-d@corp.example",
            "ct-done@corp.example",
            "rt-d@corp.example",
            "rt-done@corp.example",
            "ct-item@corp.example",
            "ls-item@corp.example",
            "rs@corp.example",
            "rc@corp.example",
        ):
            self.assertNotIn(leaked, joined)

        # Non-stream output items (including action string list and reasoning.content)
        resp_obj = {
            "output": [
                {"type": "custom_tool_call", "input": "ns ct@corp.example"},
                {"type": "local_shell_call", "action": {"command": ["echo", "ns-cmd@corp.example"]}},
                {"type": "local_shell_call", "action": ["echo", "ns-list@corp.example"]},
                {"type": "reasoning", "summary": [{"text": "ns-sum@corp.example"}], "content": [{"text": "ns-cnt@corp.example"}]},
            ]
        }
        await self.armor.async_post_call_success_hook(stream_req, self.user, resp_obj)
        self.assertEqual(resp_obj["output"][0]["input"], "ns [EMAIL_ADDRESS]")
        self.assertEqual(resp_obj["output"][1]["action"]["command"], ["echo", "[EMAIL_ADDRESS]"])
        self.assertEqual(resp_obj["output"][2]["action"], ["echo", "[EMAIL_ADDRESS]"])
        self.assertEqual(resp_obj["output"][3]["summary"][0]["text"], "[EMAIL_ADDRESS]")
        self.assertEqual(resp_obj["output"][3]["content"][0]["text"], "[EMAIL_ADDRESS]")

    async def test_sf2_non_sse_responses_events_buffered_sliding_window_scan(self) -> None:
        req: Dict[str, Any] = {"model": "gpt-6.2-sol", "proxy_server_request": {"url": RESPONSES_URL}}

        # Dict events: email split across 2 deltas
        dict_stream = [
            {"type": "response.output_text.delta", "delta": "Reach split-dict@"},
            {"type": "response.output_text.delta", "delta": "corp.example today"},
            {"type": "response.output_text.done", "text": "Reach split-dict@corp.example today"},
        ]
        out_dicts = [
            c async for c in self.armor.async_post_call_streaming_iterator_hook(self.user, _aiter(dict_stream), dict(req))
        ]
        self.assertEqual(out_dicts[0]["delta"] + out_dicts[1]["delta"], "Reach [EMAIL_ADDRESS] today")
        self.assertEqual(out_dicts[2]["text"], "Reach [EMAIL_ADDRESS] today")

        # Object events: split across 2 deltas for output_text, reasoning_text, mcp_call_arguments, custom_tool_call_input
        obj_stream = [
            SimpleNamespace(type="response.output_text.delta", delta="Mail split-obj@"),
            SimpleNamespace(type="response.output_text.delta", delta="corp.example now"),
            SimpleNamespace(type="response.reasoning_text.delta", delta="Think split-rt@"),
            SimpleNamespace(type="response.reasoning_text.delta", delta="corp.example"),
            SimpleNamespace(type="response.mcp_call_arguments.delta", item_id="m1", delta='{"u":"split-mcp@'),
            SimpleNamespace(type="response.mcp_call_arguments.delta", item_id="m1", delta='corp.example"}'),
            SimpleNamespace(type="response.custom_tool_call_input.delta", item_id="c1", delta="run split-ct@"),
            SimpleNamespace(type="response.custom_tool_call_input.delta", item_id="c1", delta="corp.example"),
            SimpleNamespace(
                type="response.completed",
                response=SimpleNamespace(
                    output=[SimpleNamespace(type="message", content=[SimpleNamespace(type="output_text", text="End done@corp.example")])],
                    output_text="End done@corp.example",
                ),
            ),
        ]
        now_box = [0.0]

        async def _slow_objs() -> AsyncIterator[Any]:
            for idx, ev in enumerate(obj_stream):
                if idx == 0:
                    now_box[0] = callbacks.STREAM_KEEPALIVE_SEC + 2.0
                yield ev

        with mock.patch.object(callbacks.time, "monotonic", side_effect=lambda: now_box[0]):
            out_objs = [
                c async for c in self.armor.async_post_call_streaming_iterator_hook(self.user, _slow_objs(), dict(req))
            ]
        self.assertEqual(len(out_objs), len(obj_stream))
        self.assertEqual(out_objs[0].delta + out_objs[1].delta, "Mail [EMAIL_ADDRESS] now")
        self.assertEqual(out_objs[2].delta + out_objs[3].delta, "Think [EMAIL_ADDRESS]")
        self.assertEqual(out_objs[4].delta + out_objs[5].delta, '{"u": "[EMAIL_ADDRESS]"}')
        self.assertEqual(out_objs[6].delta + out_objs[7].delta, "run [EMAIL_ADDRESS]")
        self.assertEqual(out_objs[8].response.output_text, "End [EMAIL_ADDRESS]")


if __name__ == "__main__":
    unittest.main()
