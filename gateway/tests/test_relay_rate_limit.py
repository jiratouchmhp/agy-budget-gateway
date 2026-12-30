"""Unit tests for `/agy-broker/*` rate-limit bucket isolation and `TRUSTED_PROXY_HOPS`."""

from __future__ import annotations

import json
import os
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

TESTS_DIR = pathlib.Path(__file__).resolve().parent
GATEWAY_DIR = TESTS_DIR.parent
for _p in (str(GATEWAY_DIR), str(TESTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402

import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402


def _response_bytes(resp: Any) -> bytes:
    """Read raw response bytes from either real Starlette/FastAPI `Response` or local stubs."""
    body = getattr(resp, "body", None)
    if isinstance(body, (bytes, bytearray)):
        return bytes(body)
    content = getattr(resp, "content", b"")
    if isinstance(content, (bytes, bytearray)):
        return bytes(content)
    return str(content).encode("utf-8")


class _FakePipeline:
    def __init__(self, store: "_FakeRedis") -> None:
        self._store = store
        self._ops: List[Tuple[str, Tuple[Any, ...], Dict[str, Any]]] = []

    def __getattr__(self, name: str) -> Any:
        def _queue(*args: Any, **kwargs: Any) -> "_FakePipeline":
            self._ops.append((name, args, kwargs))
            return self

        return _queue

    async def execute(self) -> List[Any]:
        return [await getattr(self._store, name)(*args, **kwargs) for name, args, kwargs in self._ops]


class _FakeRedis:
    def __init__(self) -> None:
        self.kv: Dict[str, str] = {}
        self.ttls: Dict[str, int] = {}

    def pipeline(self, transaction: bool = True) -> _FakePipeline:
        return _FakePipeline(self)

    async def set(self, key: str, value: Any, ex: Optional[int] = None, nx: bool = False) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = str(value)
        if ex is not None:
            self.ttls[key] = int(ex)
        return True

    async def incr(self, key: str) -> int:
        val = int(self.kv.get(key, "0")) + 1
        self.kv[key] = str(val)
        return val

    async def get(self, key: str) -> Optional[str]:
        return self.kv.get(key)

    async def ttl(self, key: str) -> int:
        return self.ttls.get(key, -1)


class _FakeHttpClient:
    def __init__(self) -> None:
        self.calls: List[Dict[str, Any]] = []
        self.is_closed = False

    async def request(
        self,
        method: str,
        url: str,
        headers: Optional[Dict[str, str]] = None,
        content: Optional[bytes] = None,
        timeout: Optional[float] = None,
    ) -> SimpleNamespace:
        self.calls.append({"method": method, "url": url, "headers": dict(headers or {}), "content": content})
        payload = json.dumps({"ok": True, "url": url}).encode("utf-8")
        return SimpleNamespace(
            status_code=200,
            content=payload,
            headers={"content-type": "application/json"},
        )


class _MultiHeaders:
    """Minimal Starlette-like `Headers` double supporting repeated header values via `getlist`."""

    def __init__(self, pairs: List[Tuple[str, str]]) -> None:
        self._pairs = list(pairs)

    def get(self, key: str, default: Any = None) -> Any:
        target = key.lower()
        for k, v in self._pairs:
            if k.lower() == target:
                return v
        return default

    def getlist(self, key: str) -> List[str]:
        target = key.lower()
        return [v for k, v in self._pairs if k.lower() == target]

    def items(self) -> List[Tuple[str, str]]:
        # Mirrors Starlette `Headers.items()`, which yields only the first entry per header name.
        seen = set()
        out: List[Tuple[str, str]] = []
        for k, v in self._pairs:
            lk = k.lower()
            if lk not in seen:
                seen.add(lk)
                out.append((lk, v))
        return out


def _make_request(
    method: str,
    *,
    headers: Optional[Any] = None,
    body: bytes = b"{}",
    query: str = "",
    client_host: Optional[str] = None,
) -> SimpleNamespace:
    async def _body() -> bytes:
        return body

    client = SimpleNamespace(host=client_host) if client_host else None
    return SimpleNamespace(
        method=method,
        headers={} if headers is None else headers,
        body=_body,
        query_params=query,
        client=client,
    )


class BrokerRelayRateLimitTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._saved_limits = (
            otel_ingest.BROKER_RELAY_RATE_LIMIT_PER_MIN,
            otel_ingest.BROKER_TOKEN_RATE_LIMIT_PER_MIN,
            otel_ingest.BROKER_ENROLL_RATE_LIMIT_PER_MIN,
            otel_ingest.BROKER_USAGE_RATE_LIMIT_PER_MIN,
            otel_ingest._broker_rate_counter,
        )
        self.redis = _FakeRedis()
        self.http = _FakeHttpClient()
        self.proxy = otel_ingest.BrokerRelayProxy(
            http_client=self.http,
            base_url="https://cp.example.com",
            iam_audience="",
        )
        otel_ingest._broker_rate_counter = otel_ingest.RelayRateCounter(redis_client=self.redis)
        router = otel_ingest.build_broker_relay_router(proxy=self.proxy)
        self.routes = {(r.path, m): r.endpoint for r in router.routes for m in r.methods}

    def tearDown(self) -> None:
        (
            otel_ingest.BROKER_RELAY_RATE_LIMIT_PER_MIN,
            otel_ingest.BROKER_TOKEN_RATE_LIMIT_PER_MIN,
            otel_ingest.BROKER_ENROLL_RATE_LIMIT_PER_MIN,
            otel_ingest.BROKER_USAGE_RATE_LIMIT_PER_MIN,
            otel_ingest._broker_rate_counter,
        ) = self._saved_limits

    def test_default_broker_bucket_limits(self) -> None:
        self.assertEqual(otel_ingest.BROKER_RELAY_RATE_LIMIT_PER_MIN, 600)
        self.assertEqual(otel_ingest.BROKER_TOKEN_RATE_LIMIT_PER_MIN, 3000)
        self.assertEqual(otel_ingest.BROKER_ENROLL_RATE_LIMIT_PER_MIN, 1800)
        self.assertEqual(otel_ingest.BROKER_USAGE_RATE_LIMIT_PER_MIN, 1200)

    async def test_exhausting_usage_bucket_does_not_block_token_or_enrollment(self) -> None:
        otel_ingest.BROKER_USAGE_RATE_LIMIT_PER_MIN = 2
        otel_ingest.BROKER_TOKEN_RATE_LIMIT_PER_MIN = 3
        otel_ingest.BROKER_ENROLL_RATE_LIMIT_PER_MIN = 3
        headers = {"x-forwarded-for": "203.0.113.50"}

        usage_ep = self.routes[("/agy-broker/me/usage", "GET")]
        token_ep = self.routes[("/agy-broker/token", "POST")]
        poll_ep = self.routes[("/agy-broker/device/poll", "GET")]
        start_ep = self.routes[("/agy-broker/device/start", "POST")]
        complete_ep = self.routes[("/agy-broker/device/complete", "POST")]

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("TRUSTED_PROXY_HOPS", None)
            for _ in range(2):
                resp = await usage_ep(_make_request("GET", headers=headers))
                self.assertEqual(resp.status_code, 200)
                self.assertTrue(json.loads(_response_bytes(resp))["ok"])

            with self.assertRaises(HTTPException) as cm:
                await usage_ep(_make_request("GET", headers=headers))
            self.assertEqual(cm.exception.status_code, 429)
            self.assertEqual(cm.exception.headers, {"Retry-After": "60"})

            # Sign-in token renewal stays unaffected in `broker_token`.
            tok_resp = await token_ep(_make_request("POST", headers=headers))
            self.assertEqual(tok_resp.status_code, 200)
            self.assertTrue(json.loads(_response_bytes(tok_resp))["url"].endswith("/api/v1/broker/token"))

            # Enrollment routes stay unaffected in `broker_enroll` and share that bucket.
            self.assertEqual((await start_ep(_make_request("POST", headers=headers))).status_code, 200)
            self.assertEqual((await poll_ep(_make_request("GET", headers=headers))).status_code, 200)
            self.assertEqual((await complete_ep(_make_request("POST", headers=headers))).status_code, 200)

            with self.assertRaises(HTTPException) as cm_enroll:
                await poll_ep(_make_request("GET", headers=headers))
            self.assertEqual(cm_enroll.exception.status_code, 429)

            # Even after `broker_enroll` is exhausted, `/token` still succeeds.
            self.assertEqual((await token_ep(_make_request("POST", headers=headers))).status_code, 200)

        key_prefixes = {k.split(":", 4)[3] for k in self.redis.kv}
        self.assertEqual(key_prefixes, {"broker_usage", "broker_token", "broker_enroll"})

    async def test_exhausting_general_broker_bucket_does_not_block_token_usage_or_enroll(self) -> None:
        otel_ingest.BROKER_RELAY_RATE_LIMIT_PER_MIN = 1
        otel_ingest.BROKER_TOKEN_RATE_LIMIT_PER_MIN = 2
        otel_ingest.BROKER_USAGE_RATE_LIMIT_PER_MIN = 2
        otel_ingest.BROKER_ENROLL_RATE_LIMIT_PER_MIN = 2
        headers = {"x-forwarded-for": "203.0.113.51"}

        manifest_ep = self.routes[("/agy-broker/setup/manifest", "GET")]
        jwks_ep = self.routes[("/agy-broker/jwks.json", "GET")]
        token_ep = self.routes[("/agy-broker/token", "POST")]
        usage_ep = self.routes[("/agy-broker/me/usage", "GET")]
        poll_ep = self.routes[("/agy-broker/device/poll", "GET")]

        self.assertEqual((await manifest_ep(_make_request("GET", headers=headers))).status_code, 200)
        with self.assertRaises(HTTPException) as cm:
            await jwks_ep(_make_request("GET", headers=headers))
        self.assertEqual(cm.exception.status_code, 429)

        self.assertEqual((await token_ep(_make_request("POST", headers=headers))).status_code, 200)
        self.assertEqual((await usage_ep(_make_request("GET", headers=headers))).status_code, 200)
        self.assertEqual((await poll_ep(_make_request("GET", headers=headers))).status_code, 200)

    async def test_token_bucket_enforces_own_limit_and_isolates_callers(self) -> None:
        otel_ingest.BROKER_TOKEN_RATE_LIMIT_PER_MIN = 2
        otel_ingest.BROKER_USAGE_RATE_LIMIT_PER_MIN = 2
        token_ep = self.routes[("/agy-broker/token", "POST")]
        usage_ep = self.routes[("/agy-broker/me/usage", "GET")]

        ip_a = {"x-forwarded-for": "203.0.113.60"}
        ip_b = {"x-forwarded-for": "203.0.113.61"}

        self.assertEqual((await token_ep(_make_request("POST", headers=ip_a))).status_code, 200)
        self.assertEqual((await token_ep(_make_request("POST", headers=ip_a))).status_code, 200)
        with self.assertRaises(HTTPException) as cm:
            await token_ep(_make_request("POST", headers=ip_a))
        self.assertEqual(cm.exception.status_code, 429)

        self.assertEqual((await usage_ep(_make_request("GET", headers=ip_a))).status_code, 200)
        self.assertEqual((await token_ep(_make_request("POST", headers=ip_b))).status_code, 200)

    async def test_zero_limit_disables_bucket_without_falling_back_to_general_limit(self) -> None:
        otel_ingest.BROKER_RELAY_RATE_LIMIT_PER_MIN = 1
        otel_ingest.BROKER_TOKEN_RATE_LIMIT_PER_MIN = 0
        token_ep = self.routes[("/agy-broker/token", "POST")]
        headers = {"x-forwarded-for": "203.0.113.62"}

        for _ in range(3):
            self.assertEqual((await token_ep(_make_request("POST", headers=headers))).status_code, 200)
        self.assertEqual(self.redis.kv, {})

    async def test_trusted_proxy_hops_separates_internal_lb_callers_and_blocks_spoofing(self) -> None:
        otel_ingest.BROKER_USAGE_RATE_LIMIT_PER_MIN = 1
        usage_ep = self.routes[("/agy-broker/me/usage", "GET")]

        with mock.patch.dict(os.environ, {"TRUSTED_PROXY_HOPS": "2"}, clear=False):
            # Internal VPC load balancer at 10.128.0.2; caller A is 10.20.0.5 spoofing leftmost IP.
            resp_a = await usage_ep(
                _make_request("GET", headers={"X-Forwarded-For": "10.99.0.1, 10.20.0.5, 10.128.0.2"})
            )
            self.assertEqual(resp_a.status_code, 200)
            self.assertEqual(self.http.calls[-1]["headers"]["X-Forwarded-For"], "10.20.0.5")

            # Rotating the spoofed leftmost IP still hits caller A's exhausted bucket.
            with self.assertRaises(HTTPException) as cm:
                await usage_ep(
                    _make_request("GET", headers={"X-Forwarded-For": "10.99.0.2, 10.20.0.5, 10.128.0.2"})
                )
            self.assertEqual(cm.exception.status_code, 429)

            # Caller B behind the same internal LB gets a distinct bucket and forwarded IP.
            resp_b = await usage_ep(
                _make_request("GET", headers={"X-Forwarded-For": "10.20.0.6, 10.128.0.2"})
            )
            self.assertEqual(resp_b.status_code, 200)
            self.assertEqual(self.http.calls[-1]["headers"]["X-Forwarded-For"], "10.20.0.6")

    async def test_repeated_xff_headers_preserve_hop_order_when_forwarding(self) -> None:
        token_ep = self.routes[("/agy-broker/token", "POST")]
        headers = _MultiHeaders([
            ("X-Forwarded-For", "192.0.2.9, 203.0.113.44"),
            ("X-Forwarded-For", "198.51.100.12"),
        ])
        with mock.patch.dict(os.environ, {"TRUSTED_PROXY_HOPS": "2"}, clear=False):
            resp = await token_ep(_make_request("POST", headers=headers))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.http.calls[-1]["headers"]["X-Forwarded-For"], "203.0.113.44")


class TrustedProxyHopsExtractionTests(unittest.TestCase):
    def _extract(
        self,
        xff: Any,
        *,
        hops: Optional[str] = None,
        cidrs: Optional[str] = None,
    ) -> Optional[str]:
        env_patch: Dict[str, str] = {}
        if hops is not None:
            env_patch["TRUSTED_PROXY_HOPS"] = hops
        if cidrs is not None:
            env_patch["TRUSTED_PROXY_CIDRS"] = cidrs
        headers: Any = xff if isinstance(xff, _MultiHeaders) else {"x-forwarded-for": xff}
        with mock.patch.dict(os.environ, env_patch, clear=False):
            if hops is None:
                os.environ.pop("TRUSTED_PROXY_HOPS", None)
            if cidrs is None:
                os.environ.pop("TRUSTED_PROXY_CIDRS", None)
            ip = custom_auth._extract_caller_ip(SimpleNamespace(headers=headers), headers)
        return None if ip is None else str(ip)

    def test_unset_and_non_positive_hops_keep_safe_cloud_run_default(self) -> None:
        for hops in (None, "", "0", "-2", "invalid"):
            with self.subTest(hops=hops):
                self.assertEqual(self._extract("192.0.2.1, 203.0.113.10", hops=hops), "203.0.113.10")
                self.assertEqual(self._extract("203.0.113.10, 10.0.0.8", hops=hops), "203.0.113.10")
                self.assertEqual(self._extract("10.20.0.5, 10.128.0.2", hops=hops), "10.128.0.2")
                self.assertEqual(
                    self._extract("203.0.113.10, 198.51.100.5", hops=hops, cidrs="198.51.100.5/32"),
                    "203.0.113.10",
                )

    def test_configured_hops_counts_from_right_matching_control_plane(self) -> None:
        # 1 hop: direct Cloud Run GFE ignores spoofed leftmost IP.
        self.assertEqual(self._extract("192.0.2.1, 203.0.113.10", hops="1"), "203.0.113.10")

        # 2 hops: Cloud Run + external ALB (ignores spoofed left, strips public LB IP).
        self.assertEqual(
            self._extract("192.0.2.1, 203.0.113.10, 198.51.100.250", hops="2"),
            "203.0.113.10",
        )
        # 2 hops: does not double-skip a trailing RFC1918 hop into a spoofed leftmost entry.
        self.assertEqual(
            self._extract("192.0.2.1, 198.51.100.77, 10.1.2.3", hops="2"),
            "198.51.100.77",
        )
        # 2 hops: internal VPC LB (all RFC1918) extracts real client instead of LB IP.
        self.assertEqual(
            self._extract("10.99.0.1, 10.20.0.5, 10.128.0.2", hops="2"),
            "10.20.0.5",
        )
        self.assertEqual(
            self._extract("10.20.0.5, 10.128.0.2", hops="2"),
            "10.20.0.5",
        )
        # 3 hops: Cloud Run + two trusted proxies.
        self.assertEqual(
            self._extract("192.0.2.1, 203.0.113.10, 198.51.100.2, 198.51.100.3", hops="3"),
            "203.0.113.10",
        )
        # Fewer entries than configured hops clamps to index 0; IPv4-mapped IPv6 and ports normalize.
        self.assertEqual(self._extract("203.0.113.10", hops="3"), "203.0.113.10")
        self.assertEqual(
            self._extract("[::ffff:203.0.113.10]:443, 198.51.100.2:8080", hops="2"),
            "203.0.113.10",
        )

    def test_relay_forwarded_for_fallback_honors_trusted_proxy_hops(self) -> None:
        req = SimpleNamespace(headers={"X-Forwarded-For": "10.99.0.1, 10.20.0.5, 10.128.0.2"})
        with (
            mock.patch.object(custom_auth, "_extract_caller_ip", side_effect=RuntimeError("boom")),
            mock.patch.dict(os.environ, {"TRUSTED_PROXY_HOPS": "2"}, clear=False),
        ):
            self.assertEqual(otel_ingest._extract_relay_forwarded_for(req, req.headers), "10.20.0.5")

        with (
            mock.patch.object(custom_auth, "_extract_caller_ip", side_effect=RuntimeError("boom")),
            mock.patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop("TRUSTED_PROXY_HOPS", None)
            self.assertEqual(
                otel_ingest._extract_relay_forwarded_for(
                    req, {"X-Forwarded-For": "192.0.2.1, 203.0.113.10"}
                ),
                "203.0.113.10",
            )


if __name__ == "__main__":
    unittest.main()
