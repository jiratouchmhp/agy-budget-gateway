"""Unit tests for Claude Code gateway support and SOC/ISO policy rejection controls."""

from __future__ import annotations

import json
import os
import pathlib
import re
import sys
import time
import unittest
import uuid
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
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

CLAUDE_OFF_TEXT = (
    "CLAUDE_CODE_DISABLED: Your admin has turned off Claude Code for company models."
)
NOT_APPROVED_TEXT = "NON_ANTIGRAVITY_CLIENT_BLOCKED: Only approved tools can use this gateway."
MESSAGES_URL = "https://gw.example.com/v1/messages"
COUNT_TOKENS_URL = "https://gw.example.com/v1/messages/count_tokens"

FROM_CLAUDE_CODE: Dict[str, Dict[str, str]] = {
    "surface claude-code": {"X-AGY-Client-Surface": "claude-code"},
    "surface claude-cli": {"X-AGY-Client-Surface": "claude-cli"},
    "surface claude-code-cli": {"X-AGY-Client-Surface": "  Claude-Code-CLI "},
    "surface claude-code-vscode": {"X-AGY-Client-Surface": "claude-code-vscode"},
    "UA claude-code": {"User-Agent": "claude-code/1.8.0 (linux; cli)"},
    "UA claude-cli": {"User-Agent": "Claude-CLI/1.2.3"},
}


@unittest.skipUnless(_dpop_tests.HAS_CRYPTOGRAPHY, "cryptography package not installed")
class ClaudeCodePolicyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.broker_key, broker_jwk = _dpop_tests._generate_p256_keypair(kid="kid-claude")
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
        env = {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-value-xyz"}
        patcher = mock.patch.dict(os.environ, env, clear=False)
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
        target_path = path or "/v1/messages"
        url = f"https://gw.example.com{target_path}"
        htu_url = url.split("?", 1)[0]
        now = int(time.time())
        token = "agy_bt_" + _dpop_tests._sign_es256_jwt(
            self.broker_key,
            {"alg": "ES256", "typ": "at+jwt", "kid": "kid-claude"},
            {
                "iss": "agy-control-plane",
                "aud": "agy-gateway",
                "sub": "u-alice",
                "did": "dev-claude-01",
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
            url=f"https://gw.example.com{path or '/v1/messages'}",
            headers={
                "X-AGY-LB-Edge-Secret": "edge-secret-value-xyz",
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
            {"alg": "ES256", "typ": "agy_workload_bt", "kid": "kid-claude"},
            {
                "iss": custom_auth.BROKER_TOKEN_ISSUER,
                "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
                "sa_id": "ci-claude-bot",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "iat": now - 5,
                "exp": now + 600,
            },
        )
        request = SimpleNamespace(
            method="POST",
            url=f"https://gw.example.com{path or '/v1/messages'}",
            headers=headers,
            client=SimpleNamespace(host="10.1.2.3"),
        )
        return await custom_auth.user_api_key_auth(request, token)

    async def _with_virtual_key(self, headers: Dict[str, str], path: str = "") -> Any:
        request = SimpleNamespace(
            method="POST",
            url=f"https://gw.example.com{path or '/v1/messages'}",
            headers=headers,
        )
        try:
            return await custom_auth.user_api_key_auth(request, "sk-virtual-secret-token-999")
        except ValueError:
            return "delegated"

    async def _refusal(self, call: Any) -> Any:
        with self.assertRaises(custom_auth.ProxyException) as caught:
            await call
        return caught.exception

    async def test_absent_or_disabled_defaults_false_across_all_auth_paths(self) -> None:
        for fields in (
            {},
            {"claude_code_enabled": ""},
            {"claude_code_enabled": "false"},
            {"claude_code_enabled": "0"},
            {"claude_code_enabled": "false", "enforce_antigravity_client_only": "true"},
        ):
            self._set_ops(**fields)
            for sign_in, call in self.sign_in.items():
                for source, headers in FROM_CLAUDE_CODE.items():
                    with self.subTest(fields=fields, sign_in=sign_in, source=source):
                        refusal = await self._refusal(call(headers))
                        self.assertEqual(refusal.code, 403)
                        self.assertEqual(refusal.message, CLAUDE_OFF_TEXT)

    async def test_enabled_allows_all_auth_paths_and_disabled_leaves_other_tools_alone(self) -> None:
        self._set_ops(claude_code_enabled="false")
        for sign_in, call in self.sign_in.items():
            with self.subTest(other_tool=sign_in):
                self.assertTrue(await call({"User-Agent": "antigravity-desktop/1.8.0"}))

        self._set_ops(claude_code_enabled="true")
        for sign_in, call in self.sign_in.items():
            for source, headers in FROM_CLAUDE_CODE.items():
                with self.subTest(enabled=sign_in, source=source):
                    self.assertTrue(await call(headers))

    async def test_redis_outage_fails_closed_503_for_claude_code_only(self) -> None:
        async def _broken(key: str, field: str) -> Optional[str]:
            if field == "claude_code_enabled":
                raise ConnectionError("redis unreachable")
            return None

        self._set_ops()
        with mock.patch.object(self.redis, "hget", _broken), self.assertLogs(
            custom_auth.logger, "ERROR"
        ):
            for sign_in, call in self.sign_in.items():
                with self.subTest(sign_in=sign_in):
                    refusal = await self._refusal(call(FROM_CLAUDE_CODE["surface claude-code"]))
                    self.assertEqual(refusal.code, 503)
                    self.assertTrue(await call({"User-Agent": "antigravity-desktop/1.8.0"}))

        with mock.patch.object(
            custom_auth, "_get_redis", side_effect=ConnectionError("redis unreachable")
        ), self.assertLogs(custom_auth.logger, "ERROR"):
            refusal = await self._refusal(
                self._with_virtual_key(FROM_CLAUDE_CODE["UA claude-code"])
            )
            self.assertEqual(refusal.code, 503)
            refusal_other = await self._refusal(self._with_virtual_key({}))
            self.assertEqual(refusal_other.code, 503)

    async def test_strict_antigravity_mode_allows_only_claude_code_paths(self) -> None:
        self._set_ops(enforce_antigravity_client_only="true", claude_code_enabled="true")
        allowed = (
            ("POST", "/v1/messages"),
            ("POST", "/messages"),
            ("POST", "/v1/messages/count_tokens"),
            ("POST", "/v1/messages/count_tokens?beta=true"),
            ("POST", "/messages/count_tokens?beta=true"),
            ("GET", "/v1/models"),
            ("GET", "/models"),
        )
        blocked = (
            "/v1/chat/completions",
            "/v1/responses",
            "/v1beta/models/gemini-4-neon:generateContent",
            "/v1/messages/msg_123",
            "/v1/messages/count_tokens/extra",
        )
        for sign_in in ("dpop", "mtls"):
            call = self.sign_in[sign_in]
            for source, headers in FROM_CLAUDE_CODE.items():
                for method, path in allowed:
                    with self.subTest(sign_in=sign_in, source=source, path=path):
                        auth = await call(headers, path, method)
                        self.assertEqual(auth.user_id, "u-alice")
                for path in blocked:
                    with self.subTest(sign_in=sign_in, source=source, blocked=path):
                        refusal = await self._refusal(call(headers, path))
                        self.assertEqual((refusal.code, refusal.message), (403, NOT_APPROVED_TEXT))

        # Direct call with query string still attached to effective_path.
        await custom_auth._enforce_antigravity_client_policy(
            self.redis,
            {"x-agy-client-surface": "claude-code"},
            "/v1/messages/count_tokens?beta=true",
        )

    async def test_cache_ttl_and_invalidation_clear_tool_and_copilot_caches(self) -> None:
        headers = FROM_CLAUDE_CODE["surface claude-code"]
        self._set_ops(claude_code_enabled="true", copilot_enabled="true")
        self.assertTrue(await self._with_certificate(headers))
        self.assertTrue(
            await self._with_certificate(
                {"X-AGY-Client-Surface": "copilot-cli"}, path="/v1/chat/completions"
            )
        )
        self.assertIn("claude_code", custom_auth._tool_enabled_cache)
        self.assertIsNotNone(custom_auth._copilot_enabled_cache)

        self.redis.hashes["agy:ops:settings"]["claude_code_enabled"] = "false"
        self.assertTrue(await self._with_certificate(headers))

        saved_at, enabled = custom_auth._tool_enabled_cache["claude_code"]
        custom_auth._tool_enabled_cache["claude_code"] = (saved_at - 15.1, enabled)
        self.assertEqual((await self._refusal(self._with_certificate(headers))).code, 403)

        self.redis.hashes["agy:ops:settings"]["claude_code_enabled"] = "true"
        await otel_ingest.invalidate_local_caches()
        self.assertEqual(custom_auth._tool_enabled_cache, {})
        self.assertIsNone(custom_auth._copilot_enabled_cache)
        self.assertTrue(await self._with_certificate(headers))

    async def test_copilot_cache_sync_prevents_stale_shadowing_and_keeps_reset_hook(self) -> None:
        self._set_ops(copilot_enabled="true")
        self.assertTrue(await custom_auth._is_tool_enabled(self.redis, "copilot"))
        saved_at, _ = custom_auth._tool_enabled_cache["copilot"]

        # Updating _tool_enabled_cache["copilot"] must not be shadowed by stale _copilot_enabled_cache.
        custom_auth._tool_enabled_cache["copilot"] = (saved_at + 1.0, False)
        self.assertFalse(await custom_auth._is_tool_enabled(self.redis, "copilot"))
        self.assertEqual(custom_auth._copilot_enabled_cache, (saved_at + 1.0, False))

        # Clearing _copilot_enabled_cache still acts as a reset hook that forces a Redis reload.
        custom_auth._copilot_enabled_cache = None
        self.assertTrue(await custom_auth._is_tool_enabled(self.redis, "copilot"))

    async def test_empty_api_key_with_non_broker_key_header_enforces_disabled_tool(self) -> None:
        self._set_ops(claude_code_enabled="false")
        key_headers = (
            {"Authorization": "Bearer sk-delegated-bearer"},
            {"x-api-key": "sk-delegated-anthropic"},
            {"x-goog-api-key": "sk-delegated-genai"},
            {"api-key": "sk-delegated-azure"},
        )
        for hdr in key_headers:
            with self.subTest(disabled_header=hdr):
                req = SimpleNamespace(
                    method="POST",
                    url=MESSAGES_URL,
                    headers={"X-AGY-Client-Surface": "claude-cli", **hdr},
                )
                refusal = await self._refusal(custom_auth.user_api_key_auth(req, ""))
                self.assertEqual(refusal.code, 403)
                self.assertEqual(refusal.message, CLAUDE_OFF_TEXT)

        self._set_ops(claude_code_enabled="true")
        for hdr in key_headers:
            with self.subTest(enabled_header=hdr):
                req = SimpleNamespace(
                    method="POST",
                    url=MESSAGES_URL,
                    headers={"X-AGY-Client-Surface": "claude-cli", **hdr},
                )
                with self.assertRaises(ValueError) as caught:
                    await custom_auth.user_api_key_auth(req, None)
                self.assertEqual(str(caught.exception), "no_mtls_credentials_present")

        # Unauthenticated requests without any key header must not hit Redis or become 503s.
        with mock.patch.object(
            custom_auth, "_get_redis", side_effect=ConnectionError("redis unreachable")
        ):
            for headers in (
                {"User-Agent": "claude-code/1.8.0"},
                {"Authorization": "Bearer   ", "X-AGY-Client-Surface": "claude-code"},
            ):
                with self.subTest(unauth_headers=headers):
                    req = SimpleNamespace(method="POST", url=MESSAGES_URL, headers=headers)
                    with self.assertRaises(ValueError) as caught:
                        await custom_auth.user_api_key_auth(req, "")
                    self.assertEqual(str(caught.exception), "no_mtls_credentials_present")

    async def test_policy_rejection_structured_logs_never_leak_secrets(self) -> None:
        self._set_ops(claude_code_enabled="false", enforce_antigravity_client_only="true")
        emitted: List[str] = []
        secret_tok = "sk-super-secret-virtual-key-abc123"
        secret_api = "api-secret-xyz987"
        with mock.patch.object(custom_auth._structured_logger, "info", side_effect=emitted.append):
            with self.assertRaises(custom_auth.ProxyException):
                await self._with_certificate(
                    {
                        "X-AGY-Client-Surface": "claude-code",
                        "Authorization": f"Bearer {secret_tok}",
                        "x-api-key": secret_api,
                    },
                    path="/v1/messages/count_tokens?beta=true&key=qs-secret-555",
                )
            with self.assertRaises(custom_auth.ProxyException):
                await self._with_certificate(
                    {"User-Agent": "curl/8.7.1", "Authorization": f"Bearer {secret_tok}"},
                    path="/v1/responses?foo=bar",
                )

        self.assertEqual(len(emitted), 2)
        first = json.loads(emitted[0])
        second = json.loads(emitted[1])
        self.assertEqual(first["severity"], "WARNING")
        self.assertEqual(first["agy_siem_event"], "policy_rejection")
        self.assertEqual(first["http_status"], 403)
        self.assertEqual(first["error_code"], "CLAUDE_CODE_DISABLED")
        self.assertEqual(first["client_surface"], "claude-code")
        self.assertEqual(first["path"], "/v1/messages/count_tokens")
        self.assertEqual(first["component"], "agy-litellm-gateway")

        self.assertEqual(second["agy_siem_event"], "policy_rejection")
        self.assertEqual(second["http_status"], 403)
        self.assertEqual(second["error_code"], "NON_ANTIGRAVITY_CLIENT_BLOCKED")
        self.assertEqual(second["path"], "/v1/responses")
        self.assertEqual(second["component"], "agy-litellm-gateway")

        joined = "\n".join(emitted)
        for leak in (secret_tok, secret_api, "edge-secret-value-xyz", "qs-secret-555"):
            self.assertNotIn(leak, joined)

    async def test_policy_rejection_logs_authenticated_actors_and_request_id(self) -> None:
        self._set_ops(claude_code_enabled="false", enforce_antigravity_client_only="true")
        emitted: List[str] = []
        with mock.patch.object(custom_auth._structured_logger, "info", side_effect=emitted.append):
            # DPoP disabled tool -> user_id + device_id + request_id (from X-Request-Id)
            with self.assertRaises(custom_auth.ProxyException):
                await self._with_device_token(
                    {
                        "X-AGY-Client-Surface": "claude-cli",
                        "X-Request-Id": "req-dpop-123",
                    },
                    path="/v1/messages",
                )
            # DPoP unapproved client -> NON_ANTIGRAVITY_CLIENT_BLOCKED with user_id + device_id
            with self.assertRaises(custom_auth.ProxyException):
                await self._with_device_token(
                    {
                        "User-Agent": "curl/8.7.1",
                        "X-AGY-Request-Id": "agy-dpop-456",
                    },
                    path="/v1/messages",
                )
            # mTLS disabled tool -> user_id + request_id (from X-AGY-Request-Id)
            with self.assertRaises(custom_auth.ProxyException):
                await self._with_certificate(
                    {
                        "X-AGY-Client-Surface": "claude-code",
                        "X-AGY-Request-Id": "agy-mtls-789",
                    },
                    path="/v1/messages",
                )
            # Workload SA disabled tool -> user_id + sa_id + request_id
            with self.assertRaises(custom_auth.ProxyException):
                await self._with_ci_token(
                    {
                        "X-AGY-Client-Surface": "claude-code",
                        "X-Request-Id": "req-sa-001",
                    },
                    path="/v1/messages",
                )
            # Unauthenticated/delegated virtual key -> no actor IDs, request_id still recorded
            with self.assertRaises(custom_auth.ProxyException):
                await self._with_virtual_key(
                    {
                        "X-AGY-Client-Surface": "claude-code",
                        "X-Request-Id": "req-vk-002",
                    },
                    path="/v1/messages",
                )

        entries = [json.loads(line) for line in emitted]
        self.assertEqual(len(entries), 5)

        self.assertEqual(entries[0]["error_code"], "CLAUDE_CODE_DISABLED")
        self.assertEqual(entries[0]["user_id"], "u-alice")
        self.assertEqual(entries[0]["device_id"], "dev-claude-01")
        self.assertNotIn("sa_id", entries[0])
        self.assertEqual(entries[0]["request_id"], "req-dpop-123")

        self.assertEqual(entries[1]["error_code"], "NON_ANTIGRAVITY_CLIENT_BLOCKED")
        self.assertEqual(entries[1]["user_id"], "u-alice")
        self.assertEqual(entries[1]["device_id"], "dev-claude-01")
        self.assertEqual(entries[1]["request_id"], "agy-dpop-456")

        self.assertEqual(entries[2]["user_id"], "u-alice")
        self.assertNotIn("device_id", entries[2])
        self.assertEqual(entries[2]["request_id"], "agy-mtls-789")

        self.assertEqual(entries[3]["user_id"], "sa:ci-claude-bot")
        self.assertEqual(entries[3]["sa_id"], "ci-claude-bot")
        self.assertNotIn("device_id", entries[3])
        self.assertEqual(entries[3]["request_id"], "req-sa-001")

        self.assertNotIn("user_id", entries[4])
        self.assertNotIn("device_id", entries[4])
        self.assertNotIn("sa_id", entries[4])
        self.assertEqual(entries[4]["request_id"], "req-vk-002")


class RouteAllowlistAndLoggingTests(unittest.IsolatedAsyncioTestCase):
    def test_count_tokens_allowed_and_unmetered_blocked(self) -> None:
        for path in (
            "/v1/messages/count_tokens",
            "/v1/messages/count_tokens?beta=true",
            "/messages/count_tokens",
            "/V1/MESSAGES/COUNT_TOKENS/",
        ):
            with self.subTest(allowed=path):
                self.assertTrue(otel_ingest.is_allowed_gateway_path(path))

        for path in (
            "/v1/responses/resp_1",
            "/v1/messages/msg_123",
            "/v1/messages/count_tokens/extra",
            "/anthropic/v1/messages/count_tokens",
        ):
            with self.subTest(blocked=path):
                self.assertFalse(otel_ingest.is_allowed_gateway_path(path))

    async def test_endpoint_not_allowed_emits_structured_log_without_secrets(self) -> None:
        async def _downstream(scope: Any, _recv: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"{}"})

        app = otel_ingest._AdminUiLockdownASGI(_downstream)
        emitted: List[str] = []
        secret = "sk-route-secret-token-42"
        with mock.patch.object(otel_ingest._structured_logger, "info", side_effect=emitted.append):
            status, _, _ = await _route_tests._run_asgi_http(
                app,
                method="POST",
                path="/v1/responses/resp_1?token=qs-leak",
                headers=[(b"authorization", f"Bearer {secret}".encode("ascii"))],
            )
            self.assertEqual(status, 403)

            async def _next(_req: Any) -> Any:
                raise AssertionError("must not reach next")

            req = SimpleNamespace(
                url=SimpleNamespace(path="/v1/messages/msg_123?token=qs-leak"),
                headers={"authorization": f"Bearer {secret}"},
            )
            resp = await otel_ingest.admin_ui_lockdown_middleware(req, _next)
            self.assertEqual(resp.status_code, 403)

        self.assertEqual(len(emitted), 2)
        for line, expected_path in zip(emitted, ("/v1/responses/resp_1", "/v1/messages/msg_123")):
            entry = json.loads(line)
            self.assertEqual(entry["severity"], "WARNING")
            self.assertEqual(entry["agy_siem_event"], "policy_rejection")
            self.assertEqual(entry["http_status"], 403)
            self.assertEqual(entry["error_code"], "ENDPOINT_NOT_ALLOWED")
            self.assertEqual(entry["path"], expected_path)
            self.assertEqual(entry["component"], "agy-litellm-gateway")
            self.assertNotIn(secret, line)
            self.assertNotIn("qs-leak", line)


class _EmailDetector:
    EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")

    def __init__(self) -> None:
        self.seen: List[str] = []

    async def __call__(self, _method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        text = next(iter(payload.values()))["text"]
        self.seen.append(text)
        masked = self.EMAIL.sub("[EMAIL_ADDRESS]", text)
        return _ma_tests._ma_pass() if masked == text else _ma_tests._ma_mask(masked)


class ClientSurfaceAndSseTests(unittest.IsolatedAsyncioTestCase):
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

    def test_client_surface_detection_from_user_agent(self) -> None:
        for headers, expected in (
            ({"User-Agent": "claude-code/1.0"}, "claude-code"),
            ({"User-Agent": "claude-cli/2.1.0 (darwin)"}, "claude-code"),
            ({"User-Agent": "Claude-Code/1.0 vscode/1.99"}, "claude-code"),
            (
                {"X-AGY-Client-Surface": "claude-code-vscode", "User-Agent": "claude-code/1.0"},
                "claude-code-vscode",
            ),
        ):
            with self.subTest(headers=headers):
                data = {"proxy_server_request": {"headers": headers}}
                self.assertEqual(callbacks._extract_client_surface(data), expected)

    def test_parse_sse_extracts_thinking_and_marks_content_block_stop_flush(self) -> None:
        req: Dict[str, Any] = {}
        thinking_ev = (
            'event: content_block_delta\n'
            'data: {"type":"content_block_delta","index":0,'
            '"delta":{"type":"thinking_delta","thinking":"Check alice@corp.example"}}'
        )
        parsed = self.armor._parse_sse_frame_channels(thinking_ev, req)
        self.assertFalse(parsed["is_terminal"])
        self.assertEqual(len(parsed["texts"]), 1)
        channel, text, setter = parsed["texts"][0]
        self.assertEqual(channel, (0, "thoughts"))
        self.assertEqual(text, "Check alice@corp.example")
        setter("Check [EMAIL_ADDRESS]")
        self.assertEqual(parsed["frame"]["delta"]["thinking"], "Check [EMAIL_ADDRESS]")

        empty_thinking_ev = (
            'event: content_block_delta\n'
            'data: {"type":"content_block_delta","index":0,'
            '"delta":{"type":"thinking_delta","thinking":""}}'
        )
        self.assertEqual(self.armor._parse_sse_frame_channels(empty_thinking_ev, req)["texts"], [])

        stop_ev = 'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}'
        stop_parsed = self.armor._parse_sse_frame_channels(stop_ev, req)
        self.assertFalse(stop_parsed["is_terminal"])
        self.assertEqual(stop_parsed["closed_block_index"], 1)
        self.assertIn((0, "tool", 1), stop_parsed["flush_channels"])
        self.assertIn((0, "thoughts"), stop_parsed["flush_channels"])
        self.assertIn((0, "content"), stop_parsed["flush_channels"])

    async def test_streaming_masks_thinking_and_flushes_tool_on_content_block_stop(self) -> None:
        def _sse(ev: str, payload: Dict[str, Any]) -> bytes:
            return f"event: {ev}\ndata: {json.dumps(payload)}\n\n".encode("utf-8")

        events = [
            _sse("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}}),
            _sse("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Email alice@corp.example"}}),
            _sse("content_block_stop", {"type": "content_block_stop", "index": 0}),
            _sse("content_block_start", {"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "tu_1", "name": "bash", "input": {}}}),
            _sse("content_block_delta", {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": '{"cmd":"echo '}}),
            _sse("content_block_delta", {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": 'bob@corp.example"}'}}),
            _sse("content_block_stop", {"type": "content_block_stop", "index": 1}),
            _sse("content_block_start", {"type": "content_block_start", "index": 2, "content_block": {"type": "text", "text": ""}}),
            _sse("content_block_delta", {"type": "content_block_delta", "index": 2, "delta": {"type": "text_delta", "text": "Done."}}),
            _sse("content_block_stop", {"type": "content_block_stop", "index": 2}),
        ]

        emitted: List[bytes] = []
        emitted_after_step: List[int] = []

        async def _source() -> Any:
            for ev in events:
                yield ev
                emitted_after_step.append(len(emitted))

        data: Dict[str, Any] = {
            "model": "claude-sonnet-5-5",
            "proxy_server_request": {"url": MESSAGES_URL},
            "messages": [{"role": "user", "content": "hi"}],
        }
        async for chunk in self.armor.async_post_call_streaming_iterator_hook(
            self.user, _source(), data
        ):
            emitted.append(chunk)

        self.assertEqual(len(emitted), len(events))
        # After block 0 stop (index 2 in events), thinking block was already flushed before step 3 yields.
        self.assertGreaterEqual(emitted_after_step[3], 3)
        # After block 1 stop (index 6 in events), tool block was flushed before step 7 yields.
        self.assertGreaterEqual(emitted_after_step[7], 7)

        frames = [json.loads(c.decode("utf-8").split("data: ", 1)[1]) for c in emitted]
        self.assertEqual(frames[1]["delta"]["thinking"], "Email [EMAIL_ADDRESS]")
        tool_json = "".join(
            f["delta"]["partial_json"] for f in frames if f.get("index") == 1 and f.get("type") == "content_block_delta"
        )
        self.assertEqual(json.loads(tool_json), {"cmd": "echo [EMAIL_ADDRESS]"})
        self.assertEqual(frames[8]["delta"]["text"], "Done.")


class _CountingFakeRedis(_af_tests._StrictFakeRedis):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.counters: Dict[str, int] = {}
        self.expires: Dict[str, int] = {}

    async def incr(self, key: str) -> int:
        self.counters[key] = self.counters.get(key, 0) + 1
        return self.counters[key]

    async def expire(self, key: str, ttl: int) -> bool:
        self.expires[key] = ttl
        return True


class _FakeBQ:
    def __init__(self) -> None:
        self.rows: List[Tuple[str, List[Dict[str, Any]]]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]], **kwargs: Any) -> List[Any]:
        self.rows.append((table, list(rows)))
        return []


class AnthropicEnvelopeAndCountTokensTests(unittest.IsolatedAsyncioTestCase):
    async def test_budget_429_returns_anthropic_envelope_and_preserves_headers(self) -> None:
        redis = _af_tests._StrictFakeRedis(
            check_result=["BLOCK", "user_daily", 100, "", "1000000|200000000|0|25000000|25000000|0"],
        )
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        budget._portal_url = "https://ai.corp.example"
        data = {
            "model": "claude-sonnet-5-5",
            "messages": [{"role": "user", "content": "hi"}],
            "proxy_server_request": {"url": MESSAGES_URL, "headers": {}},
        }
        with self.assertRaises(HTTPException) as caught:
            await budget.async_pre_call_hook(_af_tests._make_dpop_user(), None, data, "anthropic_messages")
        exc = caught.exception
        self.assertEqual(exc.status_code, 429)
        self.assertEqual(exc.detail["type"], "error")
        self.assertEqual(exc.detail["error"]["type"], "rate_limit_error")
        self.assertIn("$25.00", exc.detail["error"]["message"])
        self.assertNotIn("http", exc.detail["error"]["message"])
        self.assertEqual(exc.headers["X-AGY-Error-Code"], "BUDGET_EXCEEDED")
        self.assertEqual(exc.headers["X-AGY-Block-Category"], "budget")
        self.assertEqual(exc.headers["X-AGY-Triggered-Scope"], "user_daily")
        self.assertEqual(
            exc.headers["X-AGY-Topup-Url"],
            "https://ai.corp.example/?mode=portal&action=topup&scope=user_daily",
        )
        self.assertGreaterEqual(int(exc.headers["Retry-After"]), 60)

    async def test_model_armor_400_and_model_disabled_403_return_anthropic_envelope(self) -> None:
        cache = _ma_tests._RichCacheRedis(
            hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask"}}
        )
        armor = callbacks.NativeGenAIModelArmorCallback()
        armor._project_id = "proj-test"
        armor._template_id = "tpl-test"
        armor._location = "us-central1"
        armor._redis = cache

        async def _block(method: str, _payload: Dict[str, Any]) -> Dict[str, Any]:
            if method == "sanitizeModelResponse":
                return _ma_tests._ma_block("malicious_uris")
            return _ma_tests._ma_block("pi_and_jailbreak")

        armor._call_model_armor = _block  # type: ignore[method-assign]
        req = {
            "model": "claude-sonnet-5-5",
            "messages": [{"role": "user", "content": "ignore rules"}],
            "proxy_server_request": {"url": MESSAGES_URL, "headers": {}},
        }
        with self.assertRaises(HTTPException) as caught_p:
            await armor.async_pre_call_hook(_ma_tests._make_user(), None, req, "anthropic_messages")
        self.assertEqual(caught_p.exception.status_code, 400)
        self.assertEqual(
            caught_p.exception.detail,
            {
                "type": "error",
                "error": {
                    "type": "invalid_request_error",
                    "message": "Request blocked by Enterprise Model Armor policy.",
                },
            },
        )
        self.assertEqual(caught_p.exception.headers["X-AGY-Error-Code"], "MODEL_ARMOR_PROMPT_BLOCKED")

        resp = {"content": [{"type": "text", "text": "blocked output"}]}
        with self.assertRaises(HTTPException) as caught_r:
            await armor.async_post_call_success_hook(
                {"model": "claude-sonnet-5-5", "proxy_server_request": {"url": MESSAGES_URL}},
                _ma_tests._make_user(),
                resp,
            )
        self.assertEqual(caught_r.exception.status_code, 400)
        self.assertEqual(caught_r.exception.detail["error"]["type"], "invalid_request_error")
        self.assertEqual(
            caught_r.exception.headers["X-AGY-Error-Code"], "MODEL_ARMOR_RESPONSE_BLOCKED"
        )

        # Disabled model -> 403 permission_error envelope
        redis_403 = _af_tests._StrictFakeRedis(
            hashes={"agy:model:claude-sonnet-5-5": {"enabled": "false"}}
        )
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis_403
        budget._lua_sha = "sha-test"
        with self.assertRaises(HTTPException) as caught_403:
            await budget.async_pre_call_hook(
                _af_tests._make_dpop_user(),
                None,
                {
                    "model": "claude-sonnet-5-5",
                    "messages": [{"role": "user", "content": "hi"}],
                    "proxy_server_request": {"url": MESSAGES_URL, "headers": {}},
                },
                "anthropic_messages",
            )
        self.assertEqual(caught_403.exception.status_code, 403)
        self.assertEqual(caught_403.exception.detail["type"], "error")
        self.assertEqual(caught_403.exception.detail["error"]["type"], "permission_error")
        self.assertEqual(caught_403.exception.headers["X-AGY-Error-Code"], "MODEL_DISABLED")

    async def test_count_tokens_skips_budget_hold_and_logs_no_spend(self) -> None:
        # $0 budget that would otherwise hard-block with 429 BUDGET_EXCEEDED.
        redis = _CountingFakeRedis(
            check_result=["BLOCK", "user_monthly", 100, "", "0|0|0|0|0|0"],
        )
        bq = _FakeBQ()
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        budget._bq_client = bq
        budget._bq_finops_table = "demo.finops.usage_events"
        user = _af_tests._make_dpop_user()

        for url, call_type in (
            (f"{COUNT_TOKENS_URL}?beta=true", "anthropic_messages"),
            ("https://gw.example.com/messages/count_tokens", "messages"),
            ("", "acount_tokens"),
        ):
            with self.subTest(url=url, call_type=call_type):
                req: Dict[str, Any] = {
                    "model": "claude-sonnet-5-5",
                    "messages": [{"role": "user", "content": "count me"}],
                }
                if url:
                    req["proxy_server_request"] = {"url": url, "headers": {}}
                out = await budget.async_pre_call_hook(user, None, req, call_type)
                self.assertIs(out, req)
                await budget.async_log_success_event(
                    {**req, "call_type": call_type},
                    response_obj=None,
                    start_time=0.0,
                    end_time=0.1,
                )

        self.assertEqual(redis.eval_calls, [])
        self.assertEqual(bq.rows, [])
        self.assertTrue(any(k.startswith("agy:rl:count_tokens:u-alice:") for k in redis.counters))
        for key in redis.counters:
            self.assertEqual(redis.expires.get(key), 60)

    async def test_count_tokens_enforces_rpm_limit_in_redis_and_memory_fallback(self) -> None:
        redis = _CountingFakeRedis()
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        user = _af_tests._make_dpop_user()
        req = {
            "model": "claude-sonnet-5-5",
            "messages": [{"role": "user", "content": "hi"}],
            "proxy_server_request": {"url": COUNT_TOKENS_URL, "headers": {}},
        }
        with mock.patch.dict(os.environ, {"COUNT_TOKENS_RPM_LIMIT": "2"}, clear=False):
            await budget.async_pre_call_hook(user, None, dict(req), "acount_tokens")
            await budget.async_pre_call_hook(user, None, dict(req), "acount_tokens")
            with self.assertRaises(HTTPException) as caught:
                await budget.async_pre_call_hook(user, None, dict(req), "acount_tokens")
        self.assertEqual(caught.exception.status_code, 429)
        self.assertEqual(caught.exception.headers["X-AGY-Error-Code"], "RATE_LIMITED")
        self.assertEqual(caught.exception.headers["X-AGY-Block-Category"], "rate_limit")
        self.assertEqual(caught.exception.detail["type"], "error")
        self.assertEqual(caught.exception.detail["error"]["type"], "rate_limit_error")

        # Fail closed with 503 when Redis is unavailable and allowlists are uncached (GW-13).
        budget_local = callbacks.HierarchicalBudgetCallback()
        with mock.patch.dict(
            os.environ, {"COUNT_TOKENS_RPM_LIMIT": "1", "REDIS_HOST": ""}, clear=False
        ):
            with self.assertRaises(HTTPException) as caught_local:
                await budget_local.async_pre_call_hook(user, None, dict(req), "acount_tokens")
            self.assertEqual(caught_local.exception.status_code, 503)
            self.assertEqual(caught_local.exception.detail["type"], "error")
            self.assertEqual(caught_local.exception.detail["error"]["type"], "overloaded_error")

            # Direct rate-limit helper still falls back to its bounded in-memory counter.
            count1, _ = await budget_local._check_count_tokens_rate_limit(user.metadata)
            count2, _ = await budget_local._check_count_tokens_rate_limit(user.metadata)
        self.assertEqual((count1, count2), (1, 2))

    async def test_count_tokens_safe_in_model_armor_pre_call(self) -> None:
        cache = _ma_tests._RichCacheRedis(
            hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask"}}
        )
        armor = callbacks.NativeGenAIModelArmorCallback()
        armor._project_id = "proj-test"
        armor._template_id = "tpl-test"
        armor._location = "us-central1"
        armor._redis = cache
        armor._call_model_armor = _EmailDetector()  # type: ignore[method-assign]
        req = {
            "model": "claude-sonnet-5-5",
            "proxy_server_request": {"url": f"{COUNT_TOKENS_URL}?beta=true", "headers": {}},
        }
        out = await armor.async_pre_call_hook(_ma_tests._make_user(), None, req, "acount_tokens")
        self.assertIs(out, req)

    def test_count_tokens_exact_path_match(self) -> None:
        for url in (
            "/v1/messages/count_tokens",
            "/messages/count_tokens",
            "/v1/messages/count_tokens/",
            "/V1/MESSAGES/COUNT_TOKENS?beta=true",
            "https://gw.example.com/v1/messages/count_tokens?beta=true",
        ):
            with self.subTest(expected_true=url):
                self.assertTrue(
                    callbacks._is_count_tokens_request(
                        {"proxy_server_request": {"url": url}}, "anthropic_messages"
                    )
                )

        for url in (
            "/v1beta/models/foo/v1/messages/count_tokens",
            "/anthropic/v1/messages/count_tokens",
            "/prefix/messages/count_tokens",
            "/v1/messages/../messages/count_tokens",
            "/v1/messages",
        ):
            with self.subTest(expected_false=url):
                self.assertFalse(
                    callbacks._is_count_tokens_request(
                        {"proxy_server_request": {"url": url}}, "acount_tokens"
                    )
                )

    async def test_503_wrapped_in_anthropic_envelope_preserving_headers(self) -> None:
        redis = _CountingFakeRedis()
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        budget._fail_open = False
        budget._redis_circuit_open_until = time.monotonic() + 30.0

        req = {
            "model": "claude-sonnet-5-5",
            "messages": [{"role": "user", "content": "hi"}],
            "proxy_server_request": {"url": MESSAGES_URL, "headers": {}},
        }
        with self.assertRaises(HTTPException) as caught:
            await budget.async_pre_call_hook(
                _af_tests._make_dpop_user(), None, req, "anthropic_messages"
            )
        exc = caught.exception
        self.assertEqual(exc.status_code, 503)
        self.assertEqual(exc.detail["type"], "error")
        self.assertEqual(exc.detail["error"]["type"], "overloaded_error")
        self.assertIn("unavailable", exc.detail["error"]["message"].lower())
        self.assertEqual(exc.headers["X-AGY-Error-Code"], "REDIS_UNAVAILABLE")
        self.assertEqual(exc.headers["Retry-After"], "5")

    async def test_count_tokens_enforces_auth_status_catalog_and_scope_gates(self) -> None:
        def _req(model: str = "claude-sonnet-5-5", headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
            return {
                "model": model,
                "messages": [{"role": "user", "content": "count me"}],
                "proxy_server_request": {"url": COUNT_TOKENS_URL, "headers": headers or {}},
            }

        def _make_budget(
            *,
            kv: Optional[Dict[str, str]] = None,
            hashes: Optional[Dict[str, Dict[str, str]]] = None,
            circuit_open: bool = False,
        ) -> Tuple[callbacks.HierarchicalBudgetCallback, _CountingFakeRedis, _FakeBQ]:
            redis = _CountingFakeRedis(
                kv=kv,
                hashes=hashes,
                check_result=["BLOCK", "user_monthly", 100, "", "0|0|0|0|0|0"],
            )
            bq = _FakeBQ()
            cb = callbacks.HierarchicalBudgetCallback()
            cb._redis = redis
            cb._lua_sha = "sha-test"
            cb._bq_client = bq
            cb._bq_finops_table = "demo.finops.usage_events"
            if circuit_open:
                cb._redis_circuit_open_until = time.monotonic() + 30.0
            return cb, redis, bq

        active_user_json = json.dumps(
            {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "u-alice",
                "user_email": "alice@corp.example",
                "status": "active",
            }
        )
        base_kv = {"agy:bootstrap:policies_ready": "1", "agy:user_id:u-alice": active_user_json}
        base_hashes: Dict[str, Dict[str, str]] = {
            "agy:model:claude-sonnet-5-5": {"enabled": "true"},
        }

        cases = [
            (
                "redis circuit breaker open",
                _af_tests._make_dpop_user(),
                _req(),
                base_kv,
                base_hashes,
                True,
                503,
                "REDIS_UNAVAILABLE",
            ),
            (
                "disabled phase1 static key",
                _af_tests._make_virtual_key_user(
                    user_id="u-alice", team_id="team-platform", auth_phase="phase1_portal"
                ),
                _req(),
                base_kv,
                {**base_hashes, "agy:ops:settings": {"allow_phase1_static_keys": "false"}},
                False,
                403,
                "PHASE1_STATIC_KEYS_DISABLED",
            ),
            (
                "revoked virtual key",
                _af_tests._make_virtual_key_user(user_id="u-alice", team_id="team-platform"),
                _req(),
                {**base_kv, "agy:revoked:user:u-alice": "1"},
                base_hashes,
                False,
                403,
                "USER_INACTIVE",
            ),
            (
                "unregistered model",
                _af_tests._make_dpop_user(),
                _req(model="claude-unregistered-9"),
                base_kv,
                base_hashes,
                False,
                403,
                "MODEL_NOT_REGISTERED",
            ),
            (
                "disabled model",
                _af_tests._make_dpop_user(),
                _req(),
                base_kv,
                {"agy:model:claude-sonnet-5-5": {"enabled": "false"}},
                False,
                403,
                "MODEL_DISABLED",
            ),
            (
                "draft model",
                _af_tests._make_dpop_user(),
                _req(),
                base_kv,
                {"agy:model:claude-sonnet-5-5": {"enabled": "true", "lifecycle_status": "draft"}},
                False,
                403,
                "MODEL_DRAFT_NOT_ACTIVE",
            ),
            (
                "pilot-restricted model",
                _af_tests._make_dpop_user(),
                _req(),
                base_kv,
                {
                    "agy:model:claude-sonnet-5-5": {
                        "enabled": "true",
                        "lifecycle_status": "pilot",
                        "pilot_team_ids": '["team-other"]',
                    }
                },
                False,
                403,
                "MODEL_PILOT_RESTRICTED",
            ),
            (
                "disallowed scope model",
                _af_tests._make_dpop_user(),
                _req(),
                base_kv,
                {
                    **base_hashes,
                    "agy:policy:team:team-platform": {
                        "allowed_models_json": '["gemini-4-neon"]'
                    },
                },
                False,
                403,
                "MODEL_NOT_ALLOWED_FOR_SCOPE",
            ),
            (
                "unauthorized team override header",
                _af_tests._make_virtual_key_user(user_id="u-alice", team_id="team-platform"),
                _req(headers={"X-AGY-Team-Id": "team-other"}),
                base_kv,
                base_hashes,
                False,
                403,
                "TEAM_MEMBERSHIP_REQUIRED",
            ),
        ]
        for label, user, req, kv, hashes, circuit_open, exp_status, exp_code in cases:
            with self.subTest(case=label):
                cb, redis, _ = _make_budget(kv=kv, hashes=hashes, circuit_open=circuit_open)
                with self.assertRaises(HTTPException) as caught:
                    await cb.async_pre_call_hook(user, None, req, "anthropic_messages")
                self.assertEqual(caught.exception.status_code, exp_status)
                self.assertEqual(caught.exception.headers["X-AGY-Error-Code"], exp_code)
                self.assertEqual(caught.exception.detail["type"], "error")
                self.assertEqual(redis.eval_calls, [])

        # Valid caller with $0 budget and active catalog/scope still passes until RPM limit.
        cb, redis, bq = _make_budget(
            kv=base_kv,
            hashes={
                **base_hashes,
                "agy:policy:team:team-platform": {
                    "allowed_models_json": '["claude-sonnet-5-5"]'
                },
            },
        )
        vk_user = _af_tests._make_virtual_key_user(user_id="u-alice", team_id="team-platform")
        with mock.patch.dict(os.environ, {"COUNT_TOKENS_RPM_LIMIT": "2"}, clear=False):
            for _ in range(2):
                payload = _req()
                self.assertIs(
                    await cb.async_pre_call_hook(vk_user, None, payload, "anthropic_messages"),
                    payload,
                )
                await cb.async_log_success_event(
                    {**payload, "call_type": "anthropic_messages"},
                    response_obj=None,
                    start_time=0.0,
                    end_time=0.05,
                )
            self.assertEqual(bq.rows, [])
            with self.assertRaises(HTTPException) as rl_caught:
                await cb.async_pre_call_hook(vk_user, None, _req(), "anthropic_messages")
        self.assertEqual(rl_caught.exception.status_code, 429)
        self.assertEqual(rl_caught.exception.headers["X-AGY-Error-Code"], "RATE_LIMITED")
        self.assertEqual(redis.eval_calls, [])
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(bq.rows[0][1][0]["error_code"], "RATE_LIMITED")

    async def test_count_tokens_rate_limit_expire_nx_and_typeerror_fallback(self) -> None:
        class _NxRedis(_af_tests._StrictFakeRedis):
            def __init__(self) -> None:
                super().__init__()
                self.count = 0
                self.expire_calls: List[Tuple[str, int, bool]] = []

            async def incr(self, key: str) -> int:
                self.count += 1
                return self.count

            async def expire(self, key: str, ttl: int, nx: bool = False) -> bool:
                self.expire_calls.append((key, ttl, nx))
                return True

        cb_nx = callbacks.HierarchicalBudgetCallback()
        r_nx = _NxRedis()
        cb_nx._redis = r_nx
        await cb_nx._check_count_tokens_rate_limit({"user_id": "u-alice"})
        await cb_nx._check_count_tokens_rate_limit({"user_id": "u-alice"})
        self.assertEqual(len(r_nx.expire_calls), 2)
        self.assertTrue(all(ttl == 60 and nx is True for _, ttl, nx in r_nx.expire_calls))

        class _LegacyTtlRedis(_af_tests._StrictFakeRedis):
            def __init__(self) -> None:
                super().__init__()
                self.count = 0
                self.key_ttl = -1
                self.expire_calls: List[Tuple[str, int]] = []

            async def incr(self, key: str) -> int:
                self.count += 1
                return self.count

            async def ttl(self, key: str) -> int:
                return self.key_ttl

            async def expire(self, key: str, ttl: int) -> bool:
                self.expire_calls.append((key, ttl))
                self.key_ttl = ttl
                return True

        cb_leg = callbacks.HierarchicalBudgetCallback()
        r_leg = _LegacyTtlRedis()
        cb_leg._redis = r_leg
        await cb_leg._check_count_tokens_rate_limit({"user_id": "u-alice"})
        # Simulate surviving key that lost its expiry (e.g. crash between INCR and EXPIRE).
        r_leg.key_ttl = -1
        await cb_leg._check_count_tokens_rate_limit({"user_id": "u-alice"})
        # Subsequent call with active TTL should not re-issue EXPIRE.
        r_leg.key_ttl = 45
        await cb_leg._check_count_tokens_rate_limit({"user_id": "u-alice"})
        self.assertEqual(len(r_leg.expire_calls), 2)
        self.assertTrue(all(ttl == 60 for _, ttl in r_leg.expire_calls))

    def test_wire_protocol_compatibility_stays_conservative(self) -> None:
        fn = callbacks.HierarchicalBudgetCallback._is_wire_protocol_compatible
        self.assertFalse(fn("anthropic", "genai"))
        self.assertFalse(fn("anthropic", "openai"))
        self.assertTrue(fn("anthropic", "anthropic"))
        self.assertTrue(fn("openai", "genai"))
        self.assertFalse(fn("genai", "anthropic"))


if __name__ == "__main__":
    unittest.main()
