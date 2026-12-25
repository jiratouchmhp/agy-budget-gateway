"""Unit tests for Phase 2 Local Loopback Auth Helper and MDM admin settings."""

from __future__ import annotations

import asyncio
import json
import pathlib
import sys
import types
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional
from unittest import mock

import yaml


def _install_dependency_stubs() -> None:
    """Install lightweight stdlib stubs for fastapi and litellm when not installed."""
    fastapi_mod = sys.modules.get("fastapi")
    if fastapi_mod is None:
        fastapi_mod = types.ModuleType("fastapi")
        sys.modules["fastapi"] = fastapi_mod

    if not hasattr(fastapi_mod, "HTTPException"):
        class HTTPException(Exception):
            def __init__(
                self,
                status_code: int,
                detail: Any = None,
                headers: Optional[Dict[str, str]] = None,
            ) -> None:
                super().__init__(detail)
                self.status_code = status_code
                self.detail = detail
                self.headers = headers

        fastapi_mod.HTTPException = HTTPException

    if not hasattr(fastapi_mod, "FastAPI"):
        class FastAPI:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                self.title = kwargs.get("title", "")
                self.routes: List[Any] = []

            def api_route(self, path: str, methods: Optional[List[str]] = None, **kwargs: Any):
                def decorator(fn: Any) -> Any:
                    self.routes.append((path, methods or ["GET"], fn))
                    return fn

                return decorator

        fastapi_mod.FastAPI = FastAPI

    if not hasattr(fastapi_mod, "Request"):
        class Request:
            pass

        fastapi_mod.Request = Request

    if not hasattr(fastapi_mod, "Response"):
        class _StubMutableHeaders(dict):
            def __init__(self, initial: Optional[Dict[str, str]] = None) -> None:
                super().__init__(initial or {})
                self._all: List[tuple[str, str]] = list((initial or {}).items())

            def append(self, key: str, value: str) -> None:
                self._all.append((key, value))
                super().__setitem__(key, value)

            def getlist(self, key: str) -> List[str]:
                lk = key.lower()
                return [v for k, v in self._all if k.lower() == lk]

        class Response:
            def __init__(
                self,
                content: Any = None,
                status_code: int = 200,
                headers: Optional[Dict[str, str]] = None,
                media_type: Optional[str] = None,
            ) -> None:
                self.content = content
                self.status_code = status_code
                self.headers = _StubMutableHeaders(headers)
                self.media_type = media_type

        fastapi_mod.Response = Response

    responses_mod = sys.modules.get("fastapi.responses")
    if responses_mod is None:
        responses_mod = types.ModuleType("fastapi.responses")
        sys.modules["fastapi.responses"] = responses_mod

    if not hasattr(responses_mod, "JSONResponse"):
        class JSONResponse(fastapi_mod.Response):
            def __init__(
                self,
                content: Any,
                status_code: int = 200,
                headers: Optional[Dict[str, str]] = None,
            ) -> None:
                super().__init__(
                    content=content,
                    status_code=status_code,
                    headers=headers,
                    media_type="application/json",
                )
                self.body = json.dumps(content).encode("utf-8")

        responses_mod.JSONResponse = JSONResponse

    if not hasattr(responses_mod, "StreamingResponse"):
        class StreamingResponse(fastapi_mod.Response):
            def __init__(
                self,
                content: Any,
                status_code: int = 200,
                headers: Optional[Dict[str, str]] = None,
                media_type: Optional[str] = None,
            ) -> None:
                super().__init__(
                    content=content,
                    status_code=status_code,
                    headers=headers,
                    media_type=media_type,
                )
                self.body_iterator = content

        responses_mod.StreamingResponse = StreamingResponse

    if "litellm" not in sys.modules:
        sys.modules["litellm"] = types.ModuleType("litellm")
    if "litellm.integrations" not in sys.modules:
        sys.modules["litellm.integrations"] = types.ModuleType("litellm.integrations")

    custom_logger_mod = sys.modules.get("litellm.integrations.custom_logger")
    if custom_logger_mod is None:
        custom_logger_mod = types.ModuleType("litellm.integrations.custom_logger")
        sys.modules["litellm.integrations.custom_logger"] = custom_logger_mod

    if not hasattr(custom_logger_mod, "CustomLogger"):
        class CustomLogger:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                pass

        custom_logger_mod.CustomLogger = CustomLogger


_install_dependency_stubs()

HELPER_DIR = pathlib.Path(__file__).resolve().parents[1]
REPO_ROOT = HELPER_DIR.parents[1]
MDM_DIR = REPO_ROOT / "client" / "mdm"

if str(HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(HELPER_DIR))

import agy_auth_helper  # noqa: E402


class FakeRequest:
    """Minimal FastAPI Request stand-in for testing proxy_to_enterprise_gateway."""

    def __init__(
        self,
        *,
        method: str = "POST",
        headers: Optional[Dict[str, str]] = None,
        query: str = "",
        body: bytes = b"{}",
        raw_path: Optional[bytes] = None,
        url_path: str = "",
    ) -> None:
        self.method = method
        self.headers = dict(headers or {})
        self.url = SimpleNamespace(query=query, path=url_path)
        self._body = body
        self.scope = {"raw_path": raw_path} if raw_path is not None else {}

    async def body(self) -> bytes:
        return self._body


class MultiValueHeaders:
    """httpx.Headers stand-in preserving duplicate header keys like Set-Cookie."""

    def __init__(self, pairs: List[tuple[str, str]]) -> None:
        self._pairs = list(pairs)

    def multi_items(self) -> List[tuple[str, str]]:
        return list(self._pairs)

    def items(self) -> List[tuple[str, str]]:
        return list(self._pairs)

    def get(self, key: str, default: Optional[str] = None) -> Optional[str]:
        lk = key.lower()
        for k, v in self._pairs:
            if k.lower() == lk:
                return v
        return default


class FakeUpstreamResponse:
    def __init__(
        self,
        chunks: List[bytes],
        status_code: int = 200,
        headers: Optional[Any] = None,
    ) -> None:
        self._chunks = chunks
        self.status_code = status_code
        if isinstance(headers, MultiValueHeaders):
            self.headers = headers
        else:
            self.headers = dict(headers or {})
        self.closed = False

    async def aiter_bytes(self):
        for chunk in self._chunks:
            yield chunk

    async def aclose(self) -> None:
        self.closed = True


class FakeHttpxClient:
    def __init__(self, upstream_resp: FakeUpstreamResponse, recorder: Dict[str, Any]) -> None:
        self._upstream = upstream_resp
        self._recorder = recorder
        self.closed = False
        self.is_closed = False

    def build_request(
        self,
        method: str,
        url: str,
        headers: Dict[str, str],
        content: Any,
    ) -> Dict[str, Any]:
        req = {"method": method, "url": url, "headers": headers, "content": content}
        self._recorder["request"] = req
        return req

    async def send(self, req: Dict[str, Any], stream: bool = False) -> FakeUpstreamResponse:
        self._recorder["stream"] = stream
        return self._upstream

    async def aclose(self) -> None:
        self.closed = True
        self.is_closed = True


class TestEphemeralTokenManager(unittest.IsolatedAsyncioTestCase):
    async def test_caches_key_and_refreshes_within_5_min_pre_expiry_window(self) -> None:
        mgr = agy_auth_helper.EphemeralTokenManager()
        clock = {"now": 10_000.0}
        login_calls = 0
        exchange_calls = 0

        async def fake_login() -> str:
            nonlocal login_calls
            login_calls += 1
            return f"oidc-jwt-{login_calls}"

        async def fake_exchange(jwt: str) -> tuple[str, int]:
            nonlocal exchange_calls
            exchange_calls += 1
            return f"sk-ephemeral-{exchange_calls}", 14_400  # 4h TTL

        with (
            mock.patch.object(agy_auth_helper.time, "time", side_effect=lambda: clock["now"]),
            mock.patch.object(mgr, "_run_oidc_pkce_login", side_effect=fake_login),
            mock.patch.object(mgr, "_exchange_at_broker", side_effect=fake_exchange),
        ):
            # 1. Cold cache -> triggers OIDC login + broker exchange
            k1 = await mgr.get_valid_key()
            self.assertEqual(k1, "sk-ephemeral-1")
            self.assertEqual(login_calls, 1)
            self.assertEqual(exchange_calls, 1)

            # 2. 301 seconds before expiry (outside 5-min pre-expiry window) -> cache hit
            clock["now"] = 10_000.0 + 14_400.0 - 301.0
            k2 = await mgr.get_valid_key()
            self.assertEqual(k2, "sk-ephemeral-1")
            self.assertEqual(login_calls, 1)
            self.assertEqual(exchange_calls, 1)

            # 3. Exactly 300 seconds before expiry (enters 5-min pre-expiry refresh window) -> refreshes
            clock["now"] = 10_000.0 + 14_400.0 - 300.0
            k3 = await mgr.get_valid_key()
            self.assertEqual(k3, "sk-ephemeral-2")
            self.assertEqual(login_calls, 2)
            self.assertEqual(exchange_calls, 2)

            # 4. Within new token's valid window -> cache hit
            clock["now"] += 600.0
            k4 = await mgr.get_valid_key()
            self.assertEqual(k4, "sk-ephemeral-2")
            self.assertEqual(login_calls, 2)
            self.assertEqual(exchange_calls, 2)

            # 5. Past expiry -> refreshes again
            clock["now"] += 20_000.0
            k5 = await mgr.get_valid_key()
            self.assertEqual(k5, "sk-ephemeral-3")
            self.assertEqual(login_calls, 3)
            self.assertEqual(exchange_calls, 3)

    async def test_single_flight_lock_prevents_duplicate_concurrent_oidc_logins(self) -> None:
        mgr = agy_auth_helper.EphemeralTokenManager()
        login_calls = 0

        async def slow_login() -> str:
            nonlocal login_calls
            login_calls += 1
            await asyncio.sleep(0.02)
            return "oidc-jwt-concurrent"

        async def fake_exchange(jwt: str) -> tuple[str, int]:
            return "sk-shared-ephemeral", 14_400

        with (
            mock.patch.object(mgr, "_run_oidc_pkce_login", side_effect=slow_login),
            mock.patch.object(mgr, "_exchange_at_broker", side_effect=fake_exchange),
        ):
            keys = await asyncio.gather(
                mgr.get_valid_key(),
                mgr.get_valid_key(),
                mgr.get_valid_key(),
                mgr.get_valid_key(),
            )

        self.assertEqual(keys, ["sk-shared-ephemeral"] * 4)
        self.assertEqual(login_calls, 1)

    async def test_exchange_at_broker_sends_bearer_jwt_and_parses_ttl(self) -> None:
        mgr = agy_auth_helper.EphemeralTokenManager()
        recorded: List[Dict[str, Any]] = []

        class FakeResp:
            def __init__(self, body: Dict[str, Any]) -> None:
                self._body = body

            def raise_for_status(self) -> None:
                return None

            def json(self) -> Dict[str, Any]:
                return self._body

        responses = [
            FakeResp({"ephemeral_key": "sk-broker-1", "ttl_seconds": 7200}),
            FakeResp({"ephemeral_key": "sk-broker-default-ttl"}),
        ]

        class FakeAsyncClient:
            def __init__(self, **kwargs: Any) -> None:
                self.kwargs = kwargs

            async def __aenter__(self) -> "FakeAsyncClient":
                return self

            async def __aexit__(self, exc_type, exc, tb) -> None:
                return None

            async def post(self, url: str, headers: Optional[Dict[str, str]] = None) -> FakeResp:
                recorded.append({"url": url, "headers": dict(headers or {}), "kwargs": self.kwargs})
                return responses.pop(0)

        fake_httpx = SimpleNamespace(AsyncClient=FakeAsyncClient)
        with mock.patch.object(agy_auth_helper, "httpx", fake_httpx):
            key1, ttl1 = await mgr._exchange_at_broker("jwt-abc")
            key2, ttl2 = await mgr._exchange_at_broker("jwt-def")

        self.assertEqual((key1, ttl1), ("sk-broker-1", 7200))
        self.assertEqual((key2, ttl2), ("sk-broker-default-ttl", 14400))
        self.assertEqual(
            recorded[0]["url"],
            f"{agy_auth_helper.CONTROL_PLANE_URL.rstrip('/')}/api/v1/auth/exchange",
        )
        self.assertEqual(recorded[0]["headers"]["Authorization"], "Bearer jwt-abc")


class TestProxyToEnterpriseGateway(unittest.IsolatedAsyncioTestCase):
    async def test_record_code_assist_metrics_returns_200_empty_json_immediately(self) -> None:
        req = FakeRequest(method="POST", body=b'{"metric":"ide_ping"}')

        with mock.patch.object(
            agy_auth_helper.token_mgr,
            "get_valid_key",
            side_effect=AssertionError("Telemetry must not trigger OIDC token acquisition"),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1internal:recordCodeAssistMetrics",
                req,
            )

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.content, {})
        self.assertEqual(json.loads(resp.body.decode("utf-8")), {})

    async def test_other_v1internal_endpoints_return_200_empty_json(self) -> None:
        req = FakeRequest(method="POST")
        with mock.patch.object(
            agy_auth_helper.token_mgr,
            "get_valid_key",
            side_effect=AssertionError("v1internal:* must bypass auth"),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway("v1internal:loadCodeAssist", req)

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.content, {})

    async def test_forwards_inference_request_with_ephemeral_token_and_streams_sse(self) -> None:
        recorder: Dict[str, Any] = {}
        upstream = FakeUpstreamResponse(
            chunks=[b"data: {\"delta\":\"hello\"}\n\n", b"data: [DONE]\n\n"],
            status_code=200,
            headers={
                "content-type": "text/event-stream",
                "transfer-encoding": "chunked",
                "content-encoding": "gzip",
                "content-length": "999",
                "X-AGY-Budget-Action": "downgraded",
            },
        )
        fake_client = FakeHttpxClient(upstream, recorder)

        class FakeHttpxModule:
            @staticmethod
            def Timeout(timeout: float, connect: float = 15.0) -> tuple[float, float]:
                return (timeout, connect)

            @staticmethod
            def AsyncClient(**kwargs: Any) -> FakeHttpxClient:
                recorder["client_kwargs"] = kwargs
                return fake_client

        req = FakeRequest(
            method="POST",
            query="alt=sse",
            body=b'{"contents":[{"parts":[{"text":"hi"}]}]}',
            headers={
                "Host": "127.0.0.1:8787",
                "Authorization": "Bearer local-loopback-managed-by-agy-auth-helper",
                "Content-Length": "40",
                "User-Agent": "AntigravityIDE/2.4.0",
                "X-Goog-Api-Client": "agy-cli/2.4.0",
                "X-Enterprise-Deployment": "phase2-loopback-sso",
            },
        )

        with (
            mock.patch.object(
                agy_auth_helper.token_mgr,
                "get_valid_key",
                new=mock.AsyncMock(return_value="sk-ephemeral-live"),
            ),
            mock.patch.object(agy_auth_helper, "httpx", FakeHttpxModule),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1beta/models/gemini-4-hydrogen:streamGenerateContent",
                req,
            )

            collected: List[bytes] = []
            async for chunk in resp.body_iterator:
                collected.append(chunk)

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.media_type, "text/event-stream")
        self.assertEqual(collected, [b"data: {\"delta\":\"hello\"}\n\n", b"data: [DONE]\n\n"])
        self.assertTrue(upstream.closed)
        # Pooled client stays open across requests and closes cleanly on shutdown
        self.assertFalse(fake_client.closed)
        await agy_auth_helper.close_shared_http_client()
        self.assertTrue(fake_client.closed)

        # Hop-by-hop response headers stripped & content-type not duplicated in headers; gateway headers preserved
        lower_resp_headers = {k.lower(): v for k, v in resp.headers.items()}
        self.assertNotIn("transfer-encoding", lower_resp_headers)
        self.assertNotIn("content-encoding", lower_resp_headers)
        self.assertNotIn("content-length", lower_resp_headers)
        self.assertNotIn("content-type", lower_resp_headers)
        self.assertEqual(resp.headers.get("X-AGY-Budget-Action"), "downgraded")

        # Outbound request URL and headers verified
        sent = recorder["request"]
        self.assertTrue(recorder["stream"])
        self.assertEqual(
            sent["url"],
            f"{agy_auth_helper.REMOTE_GATEWAY_URL.rstrip('/')}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse",
        )
        self.assertEqual(sent["headers"]["Authorization"], "Bearer sk-ephemeral-live")
        self.assertEqual(sent["headers"]["User-Agent"], "AntigravityIDE/2.4.0")
        self.assertEqual(sent["headers"]["X-Goog-Api-Client"], "agy-cli/2.4.0")
        self.assertEqual(sent["headers"]["X-Enterprise-Deployment"], "phase2-loopback-sso")
        self.assertNotIn("Host", sent["headers"])
        self.assertNotIn("Content-Length", sent["headers"])
        self.assertNotIn("X-Serverless-Authorization", sent["headers"])

    def _make_fake_httpx_module(self, recorder: Dict[str, Any]):
        upstream = FakeUpstreamResponse(
            chunks=[b"ok"],
            status_code=200,
            headers={"content-type": "application/json"},
        )
        fake_client = FakeHttpxClient(upstream, recorder)

        class FakeHttpxModule:
            @staticmethod
            def Timeout(timeout: float, connect: float = 15.0) -> tuple[float, float]:
                return (timeout, connect)

            @staticmethod
            def AsyncClient(**kwargs: Any) -> FakeHttpxClient:
                recorder["client_kwargs"] = kwargs
                return fake_client

        return FakeHttpxModule, upstream, fake_client

    async def test_v1beta_telemetry_endpoints_return_200_empty_json_immediately(self) -> None:
        req = FakeRequest(method="POST", body=b'{"metric":"ide_ping"}')
        with (
            mock.patch.object(agy_auth_helper, "AGY_PROXY_CONTROL_PLANE", True),
            mock.patch.object(
                agy_auth_helper.token_mgr,
                "get_valid_key",
                side_effect=AssertionError("v1beta:* telemetry must bypass OIDC auth"),
            ),
            mock.patch.object(
                agy_auth_helper.invoker_token_mgr,
                "get_id_token",
                side_effect=AssertionError("v1beta:* telemetry must bypass invoker token fetch"),
            ),
        ):
            for telemetry_path in ("v1beta:recordCodeAssistMetrics", "v1beta:loadCodeAssist"):
                resp = await agy_auth_helper.proxy_to_enterprise_gateway(telemetry_path, req)
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(resp.content, {})
                self.assertEqual(json.loads(resp.body.decode("utf-8")), {})

    async def test_passthrough_key_mode_forwards_incoming_authorization_without_oidc(self) -> None:
        recorder: Dict[str, Any] = {}
        fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
        req = FakeRequest(
            method="POST",
            headers={
                "Authorization": "Bearer sk-phase1-personal-key",
                "User-Agent": "agy-cli/2.5.0",
            },
        )
        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(agy_auth_helper, "AGY_STATIC_API_KEY", "sk-static-fallback"),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
            mock.patch.object(
                agy_auth_helper.token_mgr,
                "get_valid_key",
                side_effect=AssertionError("Passthrough mode must not trigger OIDC PKCE"),
            ),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1beta/models/gemini-4-hydrogen:streamGenerateContent",
                req,
            )
            async for _ in resp.body_iterator:
                pass

        self.assertEqual(recorder["request"]["headers"]["Authorization"], "Bearer sk-phase1-personal-key")
        self.assertEqual(recorder["request"]["headers"]["User-Agent"], "agy-cli/2.5.0")

    async def test_passthrough_key_mode_uses_static_api_key_when_incoming_auth_absent(self) -> None:
        recorder: Dict[str, Any] = {}
        fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
        req = FakeRequest(method="POST", headers={"User-Agent": "agy-cli/2.5.0"})
        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(agy_auth_helper, "AGY_STATIC_API_KEY", "sk-static-fallback"),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
            mock.patch.object(
                agy_auth_helper.token_mgr,
                "get_valid_key",
                side_effect=AssertionError("Passthrough mode must not trigger OIDC PKCE"),
            ),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway("v1/chat/completions", req)
            async for _ in resp.body_iterator:
                pass

        self.assertEqual(recorder["request"]["headers"]["Authorization"], "Bearer sk-static-fallback")

    async def test_cloud_run_invoker_audience_injects_x_serverless_authorization(self) -> None:
        recorder: Dict[str, Any] = {}
        fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
        req = FakeRequest(
            method="POST",
            headers={
                "Authorization": "Bearer sk-phase1-user",
                "X-Serverless-Authorization": "Bearer spoofed-token",
            },
        )
        invoker_mock = mock.AsyncMock(return_value="gce-oidc-id-token-gw")
        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(
                agy_auth_helper,
                "AGY_CLOUD_RUN_INVOKER_AUDIENCE",
                "https://agy-gateway-123.a.run.app",
            ),
            mock.patch.object(agy_auth_helper.invoker_token_mgr, "get_id_token", new=invoker_mock),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1beta/models/gemini-4-neon:generateContent",
                req,
            )
            async for _ in resp.body_iterator:
                pass

        invoker_mock.assert_awaited_once_with("https://agy-gateway-123.a.run.app")
        sent_headers = recorder["request"]["headers"]
        self.assertEqual(sent_headers["Authorization"], "Bearer sk-phase1-user")
        self.assertEqual(sent_headers["X-Serverless-Authorization"], "Bearer gce-oidc-id-token-gw")

    async def test_proxy_control_plane_splits_gateway_and_control_plane_paths(self) -> None:
        gw_audience = "https://agy-gateway-123.a.run.app"
        cp_audience = "https://agy-control-plane-456.a.run.app"
        gw_url = "https://gw.internal"
        cp_url = "https://cp.internal"

        async def fake_id_token(audience: str) -> str:
            return f"id-token-for-{audience}"

        gateway_paths = [
            "v1beta/models/gemini-4-hydrogen:streamGenerateContent",
            "v1beta1/projects/p/locations/global/publishers/google/models/gemini-4-neon:generateContent",
            "v1/chat/completions",
            "key/generate",
            "chat/completions",
            "models",
            "models/gemini-4-hydrogen",
        ]
        control_plane_paths = [
            "",
            "topup",
            "api/v1/budgets",
            "assets/index.js",
        ]

        with (
            mock.patch.object(agy_auth_helper, "REMOTE_GATEWAY_URL", gw_url),
            mock.patch.object(agy_auth_helper, "CONTROL_PLANE_URL", cp_url),
            mock.patch.object(agy_auth_helper, "AGY_PROXY_CONTROL_PLANE", True),
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(agy_auth_helper, "AGY_STATIC_API_KEY", "sk-gw-static"),
            mock.patch.object(agy_auth_helper, "AGY_CLOUD_RUN_INVOKER_AUDIENCE", gw_audience),
            mock.patch.object(agy_auth_helper, "AGY_CONTROL_PLANE_INVOKER_AUDIENCE", cp_audience),
            mock.patch.object(
                agy_auth_helper.invoker_token_mgr,
                "get_id_token",
                side_effect=fake_id_token,
            ),
            mock.patch.object(
                agy_auth_helper.token_mgr,
                "get_valid_key",
                side_effect=AssertionError("Control plane & passthrough must not trigger OIDC PKCE"),
            ),
        ):
            for gw_path in gateway_paths:
                recorder: Dict[str, Any] = {}
                fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
                with mock.patch.object(agy_auth_helper, "httpx", fake_httpx):
                    resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                        gw_path,
                        FakeRequest(method="POST"),
                    )
                    async for _ in resp.body_iterator:
                        pass
                self.assertEqual(recorder["request"]["url"], f"{gw_url}/{gw_path}")
                self.assertEqual(
                    recorder["request"]["headers"]["X-Serverless-Authorization"],
                    f"Bearer id-token-for-{gw_audience}",
                )
                self.assertEqual(recorder["request"]["headers"]["Authorization"], "Bearer sk-gw-static")

            for cp_path in control_plane_paths:
                recorder = {}
                fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
                req = FakeRequest(
                    method="GET",
                    headers={"Cookie": "session=abc", "Authorization": "Bearer ui-token"},
                )
                with mock.patch.object(agy_auth_helper, "httpx", fake_httpx):
                    resp = await agy_auth_helper.proxy_to_enterprise_gateway(cp_path, req)
                    async for _ in resp.body_iterator:
                        pass
                self.assertEqual(recorder["request"]["url"], f"{cp_url}/{cp_path}")
                self.assertEqual(
                    recorder["request"]["headers"]["X-Serverless-Authorization"],
                    f"Bearer id-token-for-{cp_audience}",
                )
                self.assertEqual(recorder["request"]["headers"]["Cookie"], "session=abc")
                self.assertEqual(recorder["request"]["headers"]["Authorization"], "Bearer ui-token")

    async def test_corp_ca_bundle_supports_bool_and_file_path_string(self) -> None:
        self.assertIs(agy_auth_helper._parse_ca_bundle(True), True)
        self.assertIs(agy_auth_helper._parse_ca_bundle(False), False)
        self.assertIs(agy_auth_helper._parse_ca_bundle(None), True)
        self.assertIs(agy_auth_helper._parse_ca_bundle(""), True)
        self.assertIs(agy_auth_helper._parse_ca_bundle("true"), True)
        self.assertIs(agy_auth_helper._parse_ca_bundle("false"), False)
        self.assertEqual(
            agy_auth_helper._parse_ca_bundle("/etc/ssl/certs/corp-root.pem"),
            "/etc/ssl/certs/corp-root.pem",
        )

        recorder: Dict[str, Any] = {}
        fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
        with (
            mock.patch.object(agy_auth_helper, "CORP_CA_BUNDLE", "/etc/ssl/certs/corp-root.pem"),
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1/models",
                FakeRequest(method="GET", headers={"Authorization": "Bearer sk-1"}),
            )
            async for _ in resp.body_iterator:
                pass

        self.assertEqual(recorder["client_kwargs"]["verify"], "/etc/ssl/certs/corp-root.pem")

    async def test_host_header_blocks_dns_rebinding_and_allows_loopback(self) -> None:
        recorder: Dict[str, Any] = {}
        fake_httpx, _, _ = self._make_fake_httpx_module(recorder)

        for bad_host in ("evil.attacker.com:8787", "127.0.0.1.evil.com:8787", "127.0.0.1:99999"):
            evil_req = FakeRequest(
                method="POST",
                headers={"Host": bad_host},
            )
            with mock.patch.object(agy_auth_helper, "AGY_PROXY_CONTROL_PLANE", True):
                resp = await agy_auth_helper.proxy_to_enterprise_gateway("api/v1/topups", evil_req)
            self.assertEqual(resp.status_code, 403)

        for good_host in ("127.0.0.1:8787", "localhost:8787", "127.0.0.1:18787", "localhost:18787", "[::1]:18787"):
            good_req = FakeRequest(
                method="GET",
                headers={"Host": good_host, "Authorization": "Bearer sk-ok"},
            )
            with (
                mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
                mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
            ):
                ok_resp = await agy_auth_helper.proxy_to_enterprise_gateway("v1/models", good_req)
                async for _ in ok_resp.body_iterator:
                    pass
            self.assertEqual(ok_resp.status_code, 200)

    async def test_csrf_blocks_cross_origin_and_cross_site_requests(self) -> None:
        with mock.patch.object(agy_auth_helper, "AGY_PROXY_CONTROL_PLANE", True):
            bad_origin = await agy_auth_helper.proxy_to_enterprise_gateway(
                "api/v1/topups",
                FakeRequest(
                    method="POST",
                    headers={"Host": "127.0.0.1:8787", "Origin": "https://evil.example"},
                ),
            )
            self.assertEqual(bad_origin.status_code, 403)

            bad_port_origin = await agy_auth_helper.proxy_to_enterprise_gateway(
                "api/v1/topups",
                FakeRequest(
                    method="POST",
                    headers={"Host": "127.0.0.1:8787", "Origin": "http://localhost:3000"},
                ),
            )
            self.assertEqual(bad_port_origin.status_code, 403)

            bad_sec_fetch = await agy_auth_helper.proxy_to_enterprise_gateway(
                "api/v1/budgets",
                FakeRequest(
                    method="GET",
                    headers={"Host": "localhost:8787", "Sec-Fetch-Site": "cross-site"},
                ),
            )
            self.assertEqual(bad_sec_fetch.status_code, 403)

        recorder: Dict[str, Any] = {}
        fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
        with (
            mock.patch.object(agy_auth_helper, "AGY_PROXY_CONTROL_PLANE", True),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
        ):
            for host_hdr, origin_hdr in (
                ("localhost:8787", "http://localhost:8787"),
                ("127.0.0.1:18787", "http://127.0.0.1:18787"),
            ):
                good_origin = await agy_auth_helper.proxy_to_enterprise_gateway(
                    "api/v1/topups",
                    FakeRequest(
                        method="POST",
                        headers={"Host": host_hdr, "Origin": origin_hdr},
                    ),
                )
                async for _ in good_origin.body_iterator:
                    pass
                self.assertEqual(good_origin.status_code, 200)

    async def test_path_traversal_rejected_before_backend_classification(self) -> None:
        self.assertFalse(agy_auth_helper._is_gateway_path("v1beta/../api/v1/topups"))
        self.assertFalse(agy_auth_helper._is_gateway_path("v1beta/%2e%2e/api/v1/topups"))

        for bad_path, raw_path in (
            ("v1beta/../api/v1/topups", None),
            ("v1beta/%2e%2e/api/v1/topups", None),
            ("api/v1/topups", b"/v1beta/../api/v1/topups"),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                bad_path,
                FakeRequest(method="POST", raw_path=raw_path),
            )
            self.assertEqual(resp.status_code, 400)

    async def test_passthrough_placeholder_sentinel_and_x_goog_api_key_handling(self) -> None:
        # 1. MDM placeholder key falls back to AGY_STATIC_API_KEY instead of forwarding dummy string
        recorder: Dict[str, Any] = {}
        fake_httpx, _, _ = self._make_fake_httpx_module(recorder)
        req_placeholder = FakeRequest(
            method="POST",
            headers={
                "Authorization": "Bearer local-loopback-managed-by-agy-auth-helper",
                "x-goog-api-key": "local-loopback-managed-by-agy-auth-helper",
            },
        )
        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(agy_auth_helper, "AGY_STATIC_API_KEY", "sk-real-static"),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1beta/models/gemini-4-hydrogen:generateContent", req_placeholder
            )
            async for _ in resp.body_iterator:
                pass
        self.assertEqual(recorder["request"]["headers"]["Authorization"], "Bearer sk-real-static")
        self.assertNotIn("x-goog-api-key", {k.lower() for k in recorder["request"]["headers"]})

        # 2. Passthrough accepts real x-goog-api-key, promotes to Authorization, and strips x-goog-api-key
        recorder2: Dict[str, Any] = {}
        fake_httpx2, _, _ = self._make_fake_httpx_module(recorder2)
        req_goog = FakeRequest(
            method="POST",
            headers={"x-goog-api-key": "sk-goog-virtual-key"},
        )
        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(agy_auth_helper, "AGY_STATIC_API_KEY", ""),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx2),
        ):
            resp2 = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1beta/models/gemini-4-hydrogen:generateContent", req_goog
            )
            async for _ in resp2.body_iterator:
                pass
        self.assertEqual(recorder2["request"]["headers"]["Authorization"], "Bearer sk-goog-virtual-key")
        self.assertNotIn("x-goog-api-key", {k.lower() for k in recorder2["request"]["headers"]})

        # 3. OIDC mode strips incoming x-goog-api-key to prevent conflicting dual auth headers
        recorder3: Dict[str, Any] = {}
        fake_httpx3, _, _ = self._make_fake_httpx_module(recorder3)
        req_oidc = FakeRequest(
            method="POST",
            headers={"x-goog-api-key": "sk-should-be-stripped"},
        )
        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", False),
            mock.patch.object(
                agy_auth_helper.token_mgr,
                "get_valid_key",
                new=mock.AsyncMock(return_value="sk-ephemeral-only"),
            ),
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx3),
        ):
            resp3 = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1beta/models/gemini-4-hydrogen:generateContent", req_oidc
            )
            async for _ in resp3.body_iterator:
                pass
        self.assertEqual(recorder3["request"]["headers"]["Authorization"], "Bearer sk-ephemeral-only")
        self.assertNotIn("x-goog-api-key", {k.lower() for k in recorder3["request"]["headers"]})

    async def test_pooled_client_reused_across_requests_and_closed_on_lifespan(self) -> None:
        created: List[FakeHttpxClient] = []
        recorder: Dict[str, Any] = {}

        class CountingHttpxModule:
            @staticmethod
            def Timeout(timeout: float, connect: float = 15.0) -> tuple[float, float]:
                return (timeout, connect)

            @staticmethod
            def AsyncClient(**kwargs: Any) -> FakeHttpxClient:
                client = FakeHttpxClient(
                    FakeUpstreamResponse(chunks=[b"ok"], status_code=200, headers={}),
                    recorder,
                )
                created.append(client)
                return client

        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", True),
            mock.patch.object(agy_auth_helper, "httpx", CountingHttpxModule),
        ):
            async with agy_auth_helper._lifespan(agy_auth_helper.app):
                for _ in range(2):
                    resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                        "v1/models", FakeRequest(method="GET", headers={"Authorization": "Bearer k"})
                    )
                    async for _ in resp.body_iterator:
                        pass
                self.assertEqual(len(created), 1)
                self.assertFalse(created[0].closed)
            self.assertTrue(created[0].closed)

    async def test_preserves_multi_value_set_cookie_and_strips_rfc9110_hop_by_hop_headers(self) -> None:
        recorder: Dict[str, Any] = {}
        upstream = FakeUpstreamResponse(
            chunks=[b"ok"],
            status_code=200,
            headers=MultiValueHeaders([
                ("Content-Type", "application/json"),
                ("Set-Cookie", "sid=aaa; HttpOnly"),
                ("Set-Cookie", "csrf=bbb; SameSite=Lax"),
                ("Connection", "keep-alive, X-Custom-Hop"),
                ("Keep-Alive", "timeout=5"),
                ("X-Custom-Hop", "drop-me"),
                ("Upgrade", "h2c"),
                ("Proxy-Authenticate", "Basic"),
                ("Transfer-Encoding", "chunked"),
                ("X-AGY-Budget-Action", "downgraded"),
            ]),
        )
        fake_client = FakeHttpxClient(upstream, recorder)

        class MultiHeaderHttpx:
            @staticmethod
            def Timeout(timeout: float, connect: float = 15.0) -> tuple[float, float]:
                return (timeout, connect)

            @staticmethod
            def AsyncClient(**kwargs: Any) -> FakeHttpxClient:
                return fake_client

        with (
            mock.patch.object(agy_auth_helper, "AGY_PROXY_CONTROL_PLANE", True),
            mock.patch.object(agy_auth_helper, "httpx", MultiHeaderHttpx),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "api/v1/session", FakeRequest(method="GET")
            )
            async for _ in resp.body_iterator:
                pass

        self.assertEqual(resp.media_type, "application/json")
        self.assertEqual(
            resp.headers.getlist("Set-Cookie"),
            ["sid=aaa; HttpOnly", "csrf=bbb; SameSite=Lax"],
        )
        lower_keys = {k.lower() for k in resp.headers.keys()}
        for forbidden in (
            "content-type",
            "connection",
            "keep-alive",
            "x-custom-hop",
            "upgrade",
            "proxy-authenticate",
            "transfer-encoding",
        ):
            self.assertNotIn(forbidden, lower_keys)
        self.assertEqual(resp.headers.get("X-AGY-Budget-Action"), "downgraded")

    async def test_ephemeral_token_invalidated_on_upstream_401(self) -> None:
        recorder: Dict[str, Any] = {}
        upstream_401 = FakeUpstreamResponse(chunks=[b'{"error":"expired"}'], status_code=401, headers={})
        fake_client = FakeHttpxClient(upstream_401, recorder)

        class Httpx401:
            @staticmethod
            def Timeout(timeout: float, connect: float = 15.0) -> tuple[float, float]:
                return (timeout, connect)

            @staticmethod
            def AsyncClient(**kwargs: Any) -> FakeHttpxClient:
                return fake_client

        mgr = agy_auth_helper.EphemeralTokenManager()
        mgr._ephemeral_key = "sk-stale-key"
        mgr._expires_epoch = agy_auth_helper.time.time() + 10_000

        with (
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", False),
            mock.patch.object(agy_auth_helper, "token_mgr", mgr),
            mock.patch.object(agy_auth_helper, "httpx", Httpx401),
        ):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1beta/models/gemini-4-hydrogen:generateContent",
                FakeRequest(method="POST"),
            )
            async for _ in resp.body_iterator:
                pass

        self.assertEqual(resp.status_code, 401)
        self.assertIsNone(mgr._ephemeral_key)
        self.assertEqual(mgr._expires_epoch, 0.0)

    async def test_oversized_request_body_rejected_with_413(self) -> None:
        with mock.patch.object(agy_auth_helper, "MAX_REQUEST_BODY_BYTES", 10):
            resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                "v1/models",
                FakeRequest(method="POST", body=b"01234567890", headers={"Content-Length": "11"}),
            )
        self.assertEqual(resp.status_code, 413)

    async def test_pkce_callback_server_ignores_favicon_and_captures_code(self) -> None:
        import threading
        import urllib.error
        import urllib.request

        auth_box: Dict[str, Optional[str]] = {"code": None, "error": None}
        done = threading.Event()
        srv = agy_auth_helper.EphemeralTokenManager._build_pkce_server(
            port=0,
            expected_state="state-xyz",
            auth_code_box=auth_box,
            done_event=done,
        )
        self.assertTrue(srv.allow_reuse_address)
        port = srv.server_address[1]

        def _run_srv() -> None:
            while not done.is_set():
                srv.handle_request()

        thread = threading.Thread(target=_run_srv, daemon=True)
        thread.start()
        try:
            # 1. Browser /favicon.ico request gets 404 and MUST NOT finish login
            with self.assertRaises(urllib.error.HTTPError) as err_cm:
                await asyncio.to_thread(
                    urllib.request.urlopen, f"http://127.0.0.1:{port}/favicon.ico"
                )
            self.assertEqual(err_cm.exception.code, 404)
            self.assertFalse(done.is_set())
            self.assertIsNone(auth_box["code"])

            # 2. Real /callback request captures auth code and completes login
            resp_code = await asyncio.to_thread(
                lambda: urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/callback?state=state-xyz&code=auth-code-999"
                ).status
            )
            self.assertEqual(resp_code, 200)
            self.assertTrue(done.wait(2.0))
            self.assertEqual(auth_box["code"], "auth-code-999")
            self.assertIsNone(auth_box["error"])
        finally:
            done.set()
            thread.join(timeout=2.0)
            srv.server_close()


class TestMetadataIdentityTokenManager(unittest.IsolatedAsyncioTestCase):
    async def test_fetches_and_caches_id_token_for_45_minutes_per_audience(self) -> None:
        mgr = agy_auth_helper.MetadataIdentityTokenManager()
        clock = {"now": 50_000.0}
        fetches: List[Dict[str, Any]] = []

        class FakeResp:
            def __init__(self, text: str) -> None:
                self.text = text

            def raise_for_status(self) -> None:
                return None

        class FakeAsyncClient:
            def __init__(self, **kwargs: Any) -> None:
                self.kwargs = kwargs

            async def __aenter__(self) -> "FakeAsyncClient":
                return self

            async def __aexit__(self, exc_type, exc, tb) -> None:
                return None

            async def get(self, url: str, headers: Optional[Dict[str, str]] = None) -> FakeResp:
                fetches.append({"url": url, "headers": dict(headers or {})})
                return FakeResp(f"  jwt-token-{len(fetches)}\n")

        fake_httpx = SimpleNamespace(AsyncClient=FakeAsyncClient)
        aud_gw = "https://agy-gateway-123.a.run.app"
        aud_cp = "https://agy-cp-456.a.run.app"

        with (
            mock.patch.object(agy_auth_helper, "httpx", fake_httpx),
            mock.patch.object(agy_auth_helper.time, "time", side_effect=lambda: clock["now"]),
        ):
            # 1. Cold fetch for gateway audience
            t1 = await mgr.get_id_token(aud_gw)
            self.assertEqual(t1, "jwt-token-1")
            self.assertEqual(len(fetches), 1)
            self.assertIn("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?", fetches[0]["url"])
            self.assertIn("format=full", fetches[0]["url"])
            self.assertEqual(fetches[0]["headers"], {"Metadata-Flavor": "Google"})

            # 2. Cache hit at 44m59s (2699s)
            clock["now"] = 50_000.0 + 2699.0
            self.assertEqual(await mgr.get_id_token(aud_gw), "jwt-token-1")
            self.assertEqual(len(fetches), 1)

            # 3. Separate audience fetches independently
            t_cp = await mgr.get_id_token(aud_cp)
            self.assertEqual(t_cp, "jwt-token-2")
            self.assertEqual(len(fetches), 2)

            # 4. At exactly 45m (2700s), gateway token refreshes while control-plane token stays cached
            clock["now"] = 50_000.0 + 2700.0
            self.assertEqual(await mgr.get_id_token(aud_gw), "jwt-token-3")
            self.assertEqual(len(fetches), 3)
            self.assertEqual(await mgr.get_id_token(aud_cp), "jwt-token-2")
            self.assertEqual(len(fetches), 3)

    async def test_single_flight_lock_deduplicates_concurrent_fetches(self) -> None:
        mgr = agy_auth_helper.MetadataIdentityTokenManager()
        fetch_count = 0

        async def slow_fetch(audience: str) -> str:
            nonlocal fetch_count
            fetch_count += 1
            await asyncio.sleep(0.02)
            return f"shared-token-{audience}"

        with mock.patch.object(mgr, "_fetch_from_metadata_server", side_effect=slow_fetch):
            results = await asyncio.gather(
                mgr.get_id_token("https://gw.a.run.app"),
                mgr.get_id_token("https://gw.a.run.app"),
                mgr.get_id_token("https://gw.a.run.app"),
            )

        self.assertEqual(results, ["shared-token-https://gw.a.run.app"] * 3)
        self.assertEqual(fetch_count, 1)


class TestMdmAdminSettings(unittest.TestCase):
    CALLABLE_MODELS = {
        "gemini-helium",
        "gemini-4-hydrogen",
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-4-argon",
    }
    EXPECTED_TIERS = {
        "flashLite": ["gemini-4-hydrogen"],
        "flash": ["gemini-4-hydrogen", "gemini-helium"],
        "pro": ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"],
    }

    def test_phase1_admin_settings_valid_json(self) -> None:
        phase1_path = MDM_DIR / "admin_settings.phase1.json"
        self.assertTrue(phase1_path.is_file(), f"Missing {phase1_path}")
        cfg = json.loads(phase1_path.read_text(encoding="utf-8"))

        self.assertEqual(cfg["caCertPath"], "/etc/antigravity/corp-ca.pem")
        self.assertTrue(cfg["gateway"]["enabled"])
        self.assertTrue(cfg["gateway"]["url"].startswith("https://"))
        self.assertEqual(cfg["gateway"]["wireProtocol"], "genai")
        self.assertTrue(cfg["authControls"]["disableConsumerLogin"])
        self.assertEqual(cfg["models"]["defaultModelId"], "gemini-4-hydrogen")
        self.assertEqual({m["modelId"] for m in cfg["models"]["list"]}, self.CALLABLE_MODELS)
        self.assertEqual(cfg["models"]["tiers"], self.EXPECTED_TIERS)

    def test_phase2_admin_settings_valid_json_and_targets_loopback(self) -> None:
        phase2_path = MDM_DIR / "admin_settings.phase2.json"
        self.assertTrue(phase2_path.is_file(), f"Missing {phase2_path}")
        cfg = json.loads(phase2_path.read_text(encoding="utf-8"))

        self.assertEqual(cfg["caCertPath"], "/etc/antigravity/corp-ca.pem")
        self.assertTrue(cfg["gateway"]["enabled"])
        self.assertEqual(cfg["gateway"]["url"], "http://127.0.0.1:8787")
        self.assertEqual(cfg["gateway"]["wireProtocol"], "genai")
        self.assertTrue(cfg["gateway"].get("apiKey"))
        self.assertTrue(cfg["authControls"]["disableConsumerLogin"])
        self.assertEqual(cfg["models"]["defaultModelId"], "gemini-4-hydrogen")
        self.assertEqual({m["modelId"] for m in cfg["models"]["list"]}, self.CALLABLE_MODELS)
        self.assertEqual(cfg["models"]["tiers"], self.EXPECTED_TIERS)
        # Broker/loopback mode must omit gateway.customHeaders so system admin_settings.json
        # does not clobber the per-user X-AGY-Local-Secret in ~/.gemini/config/config.json.
        self.assertNotIn("customHeaders", cfg["gateway"])

    def test_mdm_model_lists_match_gateway_config(self) -> None:
        gateway_cfg = yaml.safe_load((REPO_ROOT / "gateway" / "config.yaml").read_text(encoding="utf-8"))
        gateway_models = {m["model_name"] for m in gateway_cfg["model_list"]}

        for filename in ("admin_settings.phase1.json", "admin_settings.phase2.json"):
            cfg = json.loads((MDM_DIR / filename).read_text(encoding="utf-8"))
            mdm_models = {m["modelId"] for m in cfg["models"]["list"]}
            self.assertIn(cfg["models"]["defaultModelId"], mdm_models)
            self.assertEqual(mdm_models, gateway_models)
            for tier_models in cfg["models"]["tiers"].values():
                self.assertTrue(set(tier_models).issubset(mdm_models))


if __name__ == "__main__":
    unittest.main()
