"""Unit tests verifying OTLP (/agy-otel/*) gateway routing in agy_auth_helper."""

from __future__ import annotations

import json
import pathlib
import sys
import types
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional
from unittest import mock


def _install_dependency_stubs() -> None:
    """Install lightweight stdlib stubs for fastapi when not installed."""
    fastapi_mod = sys.modules.get("fastapi")
    if fastapi_mod is None:
        fastapi_mod = types.ModuleType("fastapi")
        sys.modules["fastapi"] = fastapi_mod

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


_install_dependency_stubs()

HELPER_DIR = pathlib.Path(__file__).resolve().parent
if str(HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(HELPER_DIR))

import agy_auth_helper  # noqa: E402


class _FakeRequest:
    def __init__(
        self,
        *,
        method: str = "POST",
        headers: Optional[Dict[str, str]] = None,
        query: str = "",
        body: bytes = b"protobuf-payload",
        raw_path: Optional[bytes] = None,
    ) -> None:
        self.method = method
        self.headers = dict(headers or {})
        self.url = SimpleNamespace(query=query, path="")
        self._body = body
        self.scope = {"raw_path": raw_path} if raw_path is not None else {}

    async def body(self) -> bytes:
        return self._body


class _FakeUpstreamResponse:
    def __init__(self, status_code: int = 200) -> None:
        self.status_code = status_code
        self.headers = {"content-type": "application/json"}
        self.closed = False

    async def aiter_bytes(self):
        yield b"{}"

    async def aclose(self) -> None:
        self.closed = True


class _FakeHttpxClient:
    def __init__(self, recorder: Dict[str, Any]) -> None:
        self._recorder = recorder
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

    async def send(self, req: Dict[str, Any], stream: bool = False) -> _FakeUpstreamResponse:
        self._recorder["stream"] = stream
        return _FakeUpstreamResponse()

    async def aclose(self) -> None:
        self.is_closed = True


class TestOtelGatewayRouting(unittest.IsolatedAsyncioTestCase):
    def test_agy_otel_prefix_is_registered_as_gateway_path(self) -> None:
        self.assertIn("agy-otel/", agy_auth_helper.GATEWAY_PATH_PREFIXES)
        self.assertTrue(agy_auth_helper._is_gateway_path("agy-otel/v1/logs"))
        self.assertTrue(agy_auth_helper._is_gateway_path("/agy-otel/v1/traces"))
        self.assertFalse(agy_auth_helper._is_gateway_path("agy-otel/../api/v1/budgets"))
        self.assertFalse(agy_auth_helper._is_gateway_path("agy-otel/%2e%2e/api/v1/budgets"))
        self.assertFalse(agy_auth_helper._is_gateway_path("api/v1/budgets"))

    async def test_agy_otel_routes_to_gateway_not_control_plane_when_cp_proxy_enabled(self) -> None:
        gw_url = "https://gw.example.test"
        cp_url = "https://cp.example.test"
        gw_aud = "https://agy-gateway-123.a.run.app"
        cp_aud = "https://agy-cp-456.a.run.app"

        async def fake_id_token(audience: str) -> str:
            return f"id-token-for-{audience}"

        with (
            mock.patch.object(agy_auth_helper, "REMOTE_GATEWAY_URL", gw_url),
            mock.patch.object(agy_auth_helper, "CONTROL_PLANE_URL", cp_url),
            mock.patch.object(agy_auth_helper, "AGY_PROXY_CONTROL_PLANE", True),
            mock.patch.object(agy_auth_helper, "AGY_PASSTHROUGH_KEY_MODE", False),
            mock.patch.object(agy_auth_helper, "AGY_CLOUD_RUN_INVOKER_AUDIENCE", gw_aud),
            mock.patch.object(agy_auth_helper, "AGY_CONTROL_PLANE_INVOKER_AUDIENCE", cp_aud),
            mock.patch.object(
                agy_auth_helper.invoker_token_mgr,
                "get_id_token",
                side_effect=fake_id_token,
            ),
            mock.patch.object(
                agy_auth_helper.token_mgr,
                "get_valid_key",
                new=mock.AsyncMock(return_value="sk-ephemeral-otel-token"),
            ),
        ):
            for otel_path in ("agy-otel/v1/logs", "agy-otel/v1/traces"):
                recorder: Dict[str, Any] = {}

                class _FakeHttpx:
                    @staticmethod
                    def Timeout(timeout: float, connect: float = 15.0) -> tuple[float, float]:
                        return (timeout, connect)

                    @staticmethod
                    def AsyncClient(**kwargs: Any) -> _FakeHttpxClient:
                        return _FakeHttpxClient(recorder)

                with mock.patch.object(agy_auth_helper, "httpx", _FakeHttpx):
                    resp = await agy_auth_helper.proxy_to_enterprise_gateway(
                        otel_path,
                        _FakeRequest(
                            method="POST",
                            headers={
                                "Host": "127.0.0.1:8787",
                                "Content-Type": "application/x-protobuf",
                            },
                        ),
                    )
                    async for _ in resp.body_iterator:
                        pass

                self.assertEqual(resp.status_code, 200)
                self.assertEqual(recorder["request"]["url"], f"{gw_url}/{otel_path}")
                self.assertEqual(
                    recorder["request"]["headers"]["Authorization"],
                    "Bearer sk-ephemeral-otel-token",
                )
                self.assertEqual(
                    recorder["request"]["headers"]["X-Serverless-Authorization"],
                    f"Bearer id-token-for-{gw_aud}",
                )

    async def test_agy_otel_traversal_is_rejected_with_400(self) -> None:
        resp = await agy_auth_helper.proxy_to_enterprise_gateway(
            "agy-otel/../api/v1/topups",
            _FakeRequest(method="POST"),
        )
        self.assertEqual(resp.status_code, 400)


if __name__ == "__main__":
    unittest.main()
