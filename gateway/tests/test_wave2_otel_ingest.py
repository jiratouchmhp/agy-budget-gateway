"""Wave 2 hardening unit tests for `gateway/otel_ingest.py` (GW-04, GW-10, GW-11, GW-14, GW-16, GW-21, GW-23, GW-25, GW-27, C8)."""

from __future__ import annotations

import asyncio
import gzip
import importlib.util
import json
import os
import pathlib
import socket
import sys
import types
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

import callbacks  # noqa: E402
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402


def _resp_bytes(resp: Any) -> bytes:
    raw = getattr(resp, "body", None)
    if raw is None:
        raw = getattr(resp, "content", b"")
    if isinstance(raw, memoryview):
        return raw.tobytes()
    if isinstance(raw, str):
        return raw.encode("utf-8")
    return bytes(raw or b"")


def _decode_proto_varint(buf: bytes, pos: int) -> Tuple[int, int]:
    result = 0
    shift = 0
    while pos < len(buf):
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
    raise ValueError("Truncated varint")


def _decode_export_logs_response_proto(buf: bytes) -> Tuple[int, str]:
    """Decode `ExportLogsServiceResponse.partial_success` wire bytes."""
    rejected = 0
    msg = ""
    pos = 0
    while pos < len(buf):
        tag, pos = _decode_proto_varint(buf, pos)
        field_num = tag >> 3
        wire_type = tag & 0x7
        if field_num == 1 and wire_type == 2:
            length, pos = _decode_proto_varint(buf, pos)
            sub = buf[pos : pos + length]
            pos += length
            spos = 0
            while spos < len(sub):
                stag, spos = _decode_proto_varint(sub, spos)
                sfield = stag >> 3
                swire = stag & 0x7
                if sfield == 1 and swire == 0:
                    rejected, spos = _decode_proto_varint(sub, spos)
                elif sfield == 2 and swire == 2:
                    mlen, spos = _decode_proto_varint(sub, spos)
                    msg = sub[spos : spos + mlen].decode("utf-8")
                    spos += mlen
                else:
                    raise AssertionError(f"Unexpected inner field {sfield}/{swire}")
        else:
            raise AssertionError(f"Unexpected outer field {field_num}/{wire_type}")
    return rejected, msg


async def _run_asgi(
    app: Any,
    *,
    method: str = "GET",
    path: str = "/",
    query_string: bytes = b"",
    headers: Optional[List[Tuple[bytes, bytes]]] = None,
    receive_fn: Any = None,
) -> Tuple[int, Dict[str, str], bytes]:
    events: List[Dict[str, Any]] = []

    async def _default_receive() -> Dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(ev: Dict[str, Any]) -> None:
        events.append(ev)

    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": query_string,
        "headers": list(headers or []),
    }
    await app(scope, receive_fn or _default_receive, _send)
    status = int(events[0]["status"])
    hdrs = {
        k.decode("latin-1").lower(): v.decode("latin-1")
        for k, v in (events[0].get("headers") or [])
    }
    body = b"".join(ev.get("body", b"") for ev in events[1:] if ev.get("type") == "http.response.body")
    return status, hdrs, body


class _FakeRequest:
    def __init__(
        self,
        body: bytes = b"",
        headers: Optional[Dict[str, str]] = None,
        *,
        method: str = "POST",
        path: str = "/",
        query_params: str = "",
    ) -> None:
        self._body = body
        self.headers = dict(headers or {})
        self.method = method
        self.path = path
        self.query_params = query_params

    async def body(self) -> bytes:
        return self._body


class _CountingRedis:
    def __init__(
        self,
        *,
        kv: Optional[Dict[str, Any]] = None,
        hashes: Optional[Dict[str, Dict[str, Any]]] = None,
        fail_on_get: bool = False,
        fail_on_hget: bool = False,
    ) -> None:
        self.kv: Dict[str, Any] = dict(kv or {})
        self.hashes: Dict[str, Dict[str, Any]] = {k: dict(v) for k, v in (hashes or {}).items()}
        self.fail_on_get = fail_on_get
        self.fail_on_hget = fail_on_hget
        self.hgetall_calls: List[str] = []
        self.get_calls: List[str] = []
        self.published: List[Tuple[str, str]] = []

    async def get(self, key: str) -> Any:
        self.get_calls.append(key)
        if self.fail_on_get:
            raise ConnectionError("redis get failed")
        return self.kv.get(key)

    async def incr(self, key: str) -> int:
        val = int(self.kv.get(key, 0)) + 1
        self.kv[key] = str(val)
        return val

    async def hget(self, key: str, field: str) -> Any:
        if self.fail_on_hget:
            raise ConnectionError("redis hget failed")
        return self.hashes.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[str, Any]:
        self.hgetall_calls.append(key)
        if self.fail_on_hget:
            raise ConnectionError("redis hgetall failed")
        return dict(self.hashes.get(key, {}))

    async def publish(self, channel: str, message: str) -> int:
        self.published.append((channel, message))
        return 1

    async def scan_iter(self, match: str = "*"):
        prefix = match[:-1] if match.endswith("*") else match
        for key in sorted(self.hashes.keys()):
            if key.startswith(prefix):
                yield key


# Lightweight protobuf-compatible doubles for testing when `opentelemetry.proto` is absent locally.
class _FakeAnyValue:
    def __init__(self, kind: Optional[str] = None, val: Any = None) -> None:
        self._kind = kind
        self._string_value = val if kind == "string_value" else ""
        self.int_value = val if kind == "int_value" else 0
        self.bool_value = val if kind == "bool_value" else False
        self.double_value = val if kind == "double_value" else 0.0
        self.bytes_value = val if kind == "bytes_value" else b""
        self.array_value = SimpleNamespace(values=list(val or [])) if kind == "array_value" else SimpleNamespace(values=[])
        self.kvlist_value = SimpleNamespace(values=list(val or [])) if kind == "kvlist_value" else SimpleNamespace(values=[])

    @property
    def string_value(self) -> str:
        return self._string_value

    @string_value.setter
    def string_value(self, v: str) -> None:
        self._kind = "string_value"
        self._string_value = v

    def WhichOneof(self, _name: str) -> Optional[str]:
        return self._kind


class _FakeKeyValue:
    def __init__(self, key: str = "", value: Optional[_FakeAnyValue] = None) -> None:
        self.key = key
        self.value = value if value is not None else _FakeAnyValue()
        self.unknown_discarded = False

    def DiscardUnknownFields(self) -> None:
        self.unknown_discarded = True


class _FakeRepeatedKV(list):
    def add(self) -> _FakeKeyValue:
        kv = _FakeKeyValue()
        self.append(kv)
        return kv


class _FakeProtoTraceRequest:
    fail_parse = False
    last_instance: Optional["_FakeProtoTraceRequest"] = None

    def __init__(self) -> None:
        self.resource_spans: List[Any] = []
        self.unknown_discarded = False

    def DiscardUnknownFields(self) -> None:
        self.unknown_discarded = True

    def ParseFromString(self, data: bytes) -> None:
        if self.fail_parse or data == b"BAD_PROTO":
            raise ValueError("corrupt wire bytes")
        _FakeProtoTraceRequest.last_instance = self
        sp_attrs = _FakeRepeatedKV([
            _FakeKeyValue("gen_ai.tool.name", _FakeAnyValue("string_value", "read_file")),
            _FakeKeyValue("gen_ai.prompt", _FakeAnyValue("string_value", "SECRET_PROMPT_BODY")),
            _FakeKeyValue("gen_ai.completion", _FakeAnyValue("string_value", "SECRET_COMPLETION")),
            _FakeKeyValue("gen_ai.content.input", _FakeAnyValue("string_value", "SECRET_CONTENT")),
            _FakeKeyValue("gen_ai.tool.call.arguments", _FakeAnyValue("string_value", "SECRET_ARGS")),
            _FakeKeyValue("gen_ai.tool.call.result", _FakeAnyValue("string_value", "SECRET_RESULT")),
            _FakeKeyValue("enduser.id", _FakeAnyValue("string_value", "spoofed-span@example.com")),
            _FakeKeyValue("user.email", _FakeAnyValue("string_value", "spoofed@example.com")),
            _FakeKeyValue("gen_ai.response.id", _FakeAnyValue("bytes_value", b"RAW_BYTES_SECRET")),
        ])
        res_attrs = _FakeRepeatedKV([
            _FakeKeyValue("service.name", _FakeAnyValue("string_value", "copilot-cli")),
            _FakeKeyValue("enduser.id", _FakeAnyValue("string_value", "spoofed-res@example.com")),
            _FakeKeyValue("user.id", _FakeAnyValue("string_value", "spoofed-uid")),
            _FakeKeyValue("antigravity.user.email", _FakeAnyValue("string_value", "spoof@example.com")),
            _FakeKeyValue("db.statement", _FakeAnyValue("string_value", "SELECT * FROM secrets")),
        ])
        ev_bad = SimpleNamespace(name="gen_ai.content.prompt", attributes=_FakeRepeatedKV([
            _FakeKeyValue("gen_ai.prompt", _FakeAnyValue("string_value", "EVENT_SECRET"))
        ]))
        ev_ok = SimpleNamespace(name="tool.finished", attributes=_FakeRepeatedKV([
            _FakeKeyValue("gen_ai.tool.status", _FakeAnyValue("string_value", "DONE")),
            _FakeKeyValue("exception.message", _FakeAnyValue("string_value", "STACK_SECRET")),
        ]))
        span = SimpleNamespace(
            name="execute_tool read_file",
            trace_id=b"\x11" * 16,
            span_id=b"\x22" * 8,
            start_time_unix_nano=1_700_000_000_000_000_000,
            end_time_unix_nano=1_700_000_000_100_000_000,
            status=SimpleNamespace(code=1, message="SECRET_STATUS_MSG"),
            attributes=sp_attrs,
            events=[ev_bad, ev_ok],
            links=[SimpleNamespace(attributes=_FakeRepeatedKV([
                _FakeKeyValue("http.request.header.authorization", _FakeAnyValue("string_value", "Bearer xyz"))
            ]))],
        )
        self.resource_spans = [
            SimpleNamespace(
                resource=SimpleNamespace(attributes=res_attrs),
                scope_spans=[SimpleNamespace(scope=None, spans=[span])],
            )
        ]

    def SerializeToString(self) -> bytes:
        snapshot = []
        for rs in self.resource_spans:
            snapshot.append({
                "resource": {kv.key: kv.value.string_value for kv in rs.resource.attributes},
                "spans": [
                    {
                        "attrs": {kv.key: kv.value.string_value for kv in sp.attributes},
                        "status_msg": sp.status.message,
                        "events": [
                            {"name": ev.name, "attrs": {kv.key: kv.value.string_value for kv in ev.attributes}}
                            for ev in sp.events
                        ],
                        "links": [{kv.key: kv.value.string_value for kv in l.attributes} for l in sp.links],
                    }
                    for ss in rs.scope_spans
                    for sp in ss.spans
                ],
            })
        return json.dumps(snapshot, sort_keys=True).encode("utf-8")


class TestGW04PreAuthAndBodyCap(unittest.IsolatedAsyncioTestCase):
    async def test_unauthenticated_effort_request_returns_401_without_reading_body_or_redis(self) -> None:
        recv_calls = {"n": 0}
        downstream_calls = {"n": 0}
        redis = _CountingRedis()

        async def _recv() -> Dict[str, Any]:
            recv_calls["n"] += 1
            return {"type": "http.request", "body": b"{}", "more_body": False}

        async def _downstream(_scope: Any, _r: Any, send: Any) -> None:
            downstream_calls["n"] += 1
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b'{"ok":true}'})

        app = otel_ingest._AdminUiLockdownASGI(_downstream, redis_client=redis)
        for hdrs in ([], [(b"authorization", b"Bearer   ")], [(b"x-api-key", b"   ")]):
            st, resp_hdrs, raw = await _run_asgi(
                app,
                method="POST",
                path="/v1beta/models/gemini-4-neon-high:streamGenerateContent",
                query_string=b"key=qs-only-token",
                headers=hdrs,
                receive_fn=_recv,
            )
            self.assertEqual(st, 401)
            self.assertEqual(resp_hdrs.get("x-agy-error-code"), "AUTHENTICATION_REQUIRED")
            self.assertIn("www-authenticate", resp_hdrs)
            self.assertEqual(json.loads(raw)["error"]["code"], "AUTHENTICATION_REQUIRED")
        self.assertEqual(recv_calls["n"], 0)
        self.assertEqual(redis.hgetall_calls, [])
        self.assertEqual(downstream_calls["n"], 0)

    async def test_router_map_checked_before_redis_for_unknown_slug(self) -> None:
        redis = _CountingRedis()
        fake_proxy = SimpleNamespace(
            llm_router=SimpleNamespace(model_list=[{"model_name": "gemini-4-neon"}, {"model_name": "o3-mini-high"}])
        )
        downstream_paths: List[str] = []

        async def _downstream(scope: Any, _r: Any, send: Any) -> None:
            downstream_paths.append(scope["path"])
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"{}"})

        app = otel_ingest._AdminUiLockdownASGI(_downstream, redis_client=redis)
        with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy}):
            for slug in ("random-unknown-uuid-high", "o3-mini-high"):
                st, _, _ = await _run_asgi(
                    app,
                    method="POST",
                    path=f"/v1beta/models/{slug}:generateContent",
                    headers=[(b"x-goog-api-key", b"sk-test-123")],
                )
                self.assertEqual(st, 200)
        self.assertEqual(redis.hgetall_calls, [])
        self.assertEqual(len(downstream_paths), 2)

    async def test_oversized_effort_body_returns_413_via_content_length_and_streaming(self) -> None:
        redis = _CountingRedis()
        fake_proxy = SimpleNamespace(
            llm_router=SimpleNamespace(model_list=[{"model_name": "gemini-4-neon"}])
        )
        downstream_calls = {"n": 0}

        async def _downstream(_scope: Any, _r: Any, send: Any) -> None:
            downstream_calls["n"] += 1
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"{}"})

        app = otel_ingest._AdminUiLockdownASGI(_downstream, redis_client=redis)
        with (
            mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy}),
            mock.patch.object(otel_ingest, "_MAX_GENAI_EFFORT_REWRITE_BODY_BYTES", 64),
        ):
            recv_calls = {"n": 0}

            async def _never_recv() -> Dict[str, Any]:
                recv_calls["n"] += 1
                return {"type": "http.request", "body": b"x" * 100, "more_body": False}

            st_cl, hdrs_cl, _ = await _run_asgi(
                app,
                method="POST",
                path="/v1beta/models/gemini-4-neon-high:generateContent",
                headers=[(b"authorization", b"Bearer sk-test"), (b"content-length", b"65")],
                receive_fn=_never_recv,
            )
            self.assertEqual(st_cl, 413)
            self.assertEqual(hdrs_cl.get("x-agy-error-code"), "PAYLOAD_TOO_LARGE")
            self.assertEqual(recv_calls["n"], 0)

            chunk_reads = {"n": 0}
            chunks = [b"a" * 40, b"b" * 40, b"c" * 40]

            async def _chunk_recv() -> Dict[str, Any]:
                i = chunk_reads["n"]
                chunk_reads["n"] += 1
                return {"type": "http.request", "body": chunks[i], "more_body": i + 1 < len(chunks)}

            st_stream, _, _ = await _run_asgi(
                app,
                method="POST",
                path="/v1beta/models/gemini-4-neon-high:generateContent",
                headers=[(b"x-api-key", b"sk-test")],
                receive_fn=_chunk_recv,
            )
            self.assertEqual(st_stream, 413)
            self.assertEqual(chunk_reads["n"], 2)  # Stopped right when total hit 80 > 64
        self.assertEqual(downstream_calls["n"], 0)


class TestGW10PathAllowlistAndFailFast(unittest.TestCase):
    def test_anchored_genai_3_action_allowlist(self) -> None:
        for p in (
            "/v1/models/gemini-4-neon:generateContent",
            "/v1beta/models/gemini-4-neon:streamGenerateContent",
            "/v1beta1/models/gemini-4-neon:countTokens",
            "/V1BETA1/MODELS/Gemini-4-Neon:GENERATECONTENT",
            "/v1beta/models",
            "/v1beta1/models",
        ):
            self.assertTrue(otel_ingest.is_allowed_gateway_path(p), f"Expected allowed: {p}")

        for p in (
            "/v1beta/models/gemini-4-neon:embedContent",
            "/v1beta/models/gemini-4-neon:batchEmbedContents",
            "/v1beta/models/gemini-4-neon:predict",
            "/v1beta1/models/gemini-4-neon:predictLongRunning",
            "/v1beta1/models/gemini-4-neon:generateVideos",
            "/v1beta/models/gemini-4-neon",
            "/v1beta/models/foo/bar:generateContent",
            "/v1beta/models/../../vertex_ai/bypass",
            "/agy-otlp/v1/traces",
        ):
            self.assertFalse(otel_ingest.is_allowed_gateway_path(p), f"Expected blocked: {p}")

    def test_try_register_routes_fails_fast_in_production_on_lockdown_error(self) -> None:
        class _FakeApp:
            def __init__(self) -> None:
                self.routes: List[Any] = []

            def include_router(self, router: Any) -> None:
                self.routes.extend(router.routes)

        prev_reg = otel_ingest._routes_registered
        try:
            for env_key, env_val in (("K_SERVICE", "agy-gateway-prod"), ("ENVIRONMENT", "production")):
                otel_ingest._routes_registered = False
                fake_proxy = SimpleNamespace(app=_FakeApp())
                with (
                    mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy}),
                    mock.patch.dict(os.environ, {env_key: env_val}, clear=False),
                    mock.patch.object(
                        otel_ingest, "register_admin_lockdown_middleware", side_effect=RuntimeError("boom")
                    ),
                ):
                    with self.assertRaises(RuntimeError):
                        otel_ingest.try_register_routes()
                self.assertFalse(otel_ingest._routes_registered)

                # Returning False in production also raises RuntimeError
                otel_ingest._routes_registered = False
                fake_proxy2 = SimpleNamespace(app=_FakeApp())
                with (
                    mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy2}),
                    mock.patch.dict(os.environ, {env_key: env_val}, clear=False),
                    mock.patch.object(otel_ingest, "register_admin_lockdown_middleware", return_value=False),
                ):
                    with self.assertRaises(RuntimeError):
                        otel_ingest.try_register_routes()
        finally:
            otel_ingest._routes_registered = prev_reg


class TestGW11WorkerIdSharedStateAndEpoch(unittest.IsolatedAsyncioTestCase):
    async def test_worker_id_includes_pid_and_changes_after_fork(self) -> None:
        parent_id = otel_ingest._current_worker_id()
        self.assertIn(str(os.getpid()), otel_ingest._WORKER_ID)
        self.assertEqual(parent_id, otel_ingest._WORKER_ID)

        same = await otel_ingest._handle_router_sync_message(
            json.dumps({"origin": parent_id, "reloadRouter": False})
        )
        self.assertEqual(same, {"skippedSelf": True})

        with mock.patch.object(os, "getpid", return_value=os.getpid() + 4242):
            child_id = otel_ingest._current_worker_id()
            self.assertNotEqual(child_id, parent_id)
            handled = await otel_ingest._handle_router_sync_message(
                json.dumps({"origin": parent_id, "reloadRouter": False})
            )
            self.assertNotIn("skippedSelf", handled)

    def test_multi_exec_module_shares_otel_ingest_caches(self) -> None:
        spec = importlib.util.spec_from_file_location(
            "otel_ingest_wave2_copy", str(GATEWAY_DIR / "otel_ingest.py")
        )
        assert spec is not None and spec.loader is not None
        copy_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(copy_mod)
        self.assertIn("_agy_otel_ingest_shared_state", sys.__dict__)
        self.assertIs(copy_mod._OTEL_SHARED_STATE, otel_ingest._OTEL_SHARED_STATE)
        self.assertIs(copy_mod._model_catalog_scan_cache, otel_ingest._model_catalog_scan_cache)
        self.assertIs(copy_mod._litellm_model_limits_cache, otel_ingest._litellm_model_limits_cache)
        self.assertIs(copy_mod._trace_bg_tasks, otel_ingest._trace_bg_tasks)
        self.assertIs(copy_mod._CACHE_EPOCH_STATE, otel_ingest._CACHE_EPOCH_STATE)

    async def test_cache_epoch_incremented_and_catches_missed_pubsub(self) -> None:
        redis = _CountingRedis()
        reloads = {"n": 0}
        saved_epoch = dict(otel_ingest._CACHE_EPOCH_STATE)
        otel_ingest._CACHE_EPOCH_STATE["last_seen"] = 0
        otel_ingest._CACHE_EPOCH_STATE["last_checked"] = 0.0
        try:
            router = otel_ingest.build_internal_ops_router(
                redis_client=redis,
                router_reload_fn=lambda: reloads.__setitem__("n", reloads["n"] + 1) or True,
            )
            inv_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/cache-invalidate"]
            with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-ep"}):
                res = await inv_ep(_FakeRequest(headers={"Authorization": "Bearer mk-ep"}))
            self.assertEqual(res["cacheEpoch"], 1)
            self.assertEqual(redis.kv[otel_ingest.ROUTER_CACHE_EPOCH_KEY], "1")
            self.assertEqual(json.loads(redis.published[-1][1])["epoch"], 1)

            # Simulate another worker bumping epoch while pub/sub was disconnected
            redis.kv[otel_ingest.ROUTER_CACHE_EPOCH_KEY] = "5"
            otel_ingest._model_catalog_scan_cache[999] = (9_999_999_999.0, {"stale": {}})
            synced = await otel_ingest.check_cache_epoch(
                redis_client=redis,
                force=True,
                reload_router=True,
                router_reload_fn=lambda: reloads.__setitem__("n", reloads["n"] + 1) or True,
            )
            self.assertTrue(synced)
            self.assertEqual(otel_ingest._CACHE_EPOCH_STATE["last_seen"], 5)
            self.assertNotIn(999, otel_ingest._model_catalog_scan_cache)
            self.assertGreaterEqual(reloads["n"], 1)

            # Cold boot (last_seen=None) records existing remote epoch without spurious reload
            otel_ingest._CACHE_EPOCH_STATE["last_seen"] = None
            otel_ingest._CACHE_EPOCH_STATE["last_checked"] = 0.0
            before_reloads = reloads["n"]
            cold_synced = await otel_ingest.check_cache_epoch(
                redis_client=redis,
                force=True,
                reload_router=True,
                router_reload_fn=lambda: reloads.__setitem__("n", reloads["n"] + 1) or True,
            )
            self.assertFalse(cold_synced)
            self.assertEqual(otel_ingest._CACHE_EPOCH_STATE["last_seen"], 5)
            self.assertEqual(reloads["n"], before_reloads)

            # Subsequent epoch advance reloads normally
            redis.kv[otel_ingest.ROUTER_CACHE_EPOCH_KEY] = "6"
            warm_synced = await otel_ingest.check_cache_epoch(
                redis_client=redis,
                force=True,
                reload_router=True,
                router_reload_fn=lambda: reloads.__setitem__("n", reloads["n"] + 1) or True,
            )
            self.assertTrue(warm_synced)
            self.assertEqual(otel_ingest._CACHE_EPOCH_STATE["last_seen"], 6)
            self.assertEqual(reloads["n"], before_reloads + 1)

            # Cold boot with unset epoch initializes last_seen=0 so epoch=1 triggers reload
            otel_ingest._CACHE_EPOCH_STATE["last_seen"] = None
            redis.kv.pop(otel_ingest.ROUTER_CACHE_EPOCH_KEY, None)
            self.assertFalse(await otel_ingest.check_cache_epoch(redis_client=redis, force=True))
            self.assertEqual(otel_ingest._CACHE_EPOCH_STATE["last_seen"], 0)
            redis.kv[otel_ingest.ROUTER_CACHE_EPOCH_KEY] = "1"
            self.assertTrue(await otel_ingest.check_cache_epoch(redis_client=redis, force=True))
        finally:
            otel_ingest._CACHE_EPOCH_STATE.clear()
            otel_ingest._CACHE_EPOCH_STATE.update(saved_epoch)
            otel_ingest._clear_model_catalog_scan_cache()


class TestGW14AndGW21OtlpSanitizationAndQueue(unittest.IsolatedAsyncioTestCase):
    async def test_json_and_protobuf_traces_allowlist_sanitized_and_unsanitizable_rejected(self) -> None:
        forwarded: List[Tuple[bytes, str, str]] = []
        sink = otel_ingest.OtlpToolIngestSink(bq_client=None, table_fqn="")

        async def _cap(body: bytes, ct: str, ce: str) -> None:
            forwarded.append((body, ct, ce))

        async def _auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return {
                "org_id": "org-1",
                "bu_id": "bu-1",
                "team_id": "team-1",
                "user_id": "u-real-42",
                "user_email": "alice@example.com",
            }, "citizen_dpop"

        router = otel_ingest.build_otel_router(auth_fn=_auth, sink=sink)
        traces_ep = {r.path: r.endpoint for r in router.routes}["/agy-otel/v1/traces"]

        # 1. JSON trace allowlist sanitization + user_id overwrite
        json_payload = {
            "resourceSpans": [{
                "resource": {"attributes": [
                    {"key": "service.name", "value": {"stringValue": "agy-cli"}},
                    {"key": "enduser.id", "value": {"stringValue": "spoof@example.com"}},
                    {"key": "user.id", "value": {"stringValue": "u-spoof"}},
                    {"key": "user.email", "value": {"stringValue": "spoof@example.com"}},
                    {"key": "gen_ai.prompt", "value": {"stringValue": "RES_SECRET_PROMPT"}},
                ]},
                "scopeSpans": [{
                    "spans": [{
                        "traceId": "11" * 16,
                        "spanId": "22" * 8,
                        "name": "execute_tool read_file",
                        "status": {"code": 2, "message": "SENSITIVE_ERR_MSG"},
                        "attributes": [
                            {"key": "gen_ai.tool.name", "value": {"stringValue": "read_file"}},
                            {"key": "gen_ai.prompt", "value": {"stringValue": "PROMPT_SECRET"}},
                            {"key": "gen_ai.completion", "value": {"stringValue": "COMPLETION_SECRET"}},
                            {"key": "gen_ai.content.prompt", "value": {"stringValue": "CONTENT_SECRET"}},
                            {"key": "gen_ai.tool.call.arguments", "value": {"stringValue": "ARGS_SECRET"}},
                            {"key": "gen_ai.tool.call.result", "value": {"stringValue": "RESULT_SECRET"}},
                            {"key": "enduser.id", "value": {"stringValue": "spoof-span"}},
                            {"key": "http.request.header.authorization", "value": {"stringValue": "Bearer leaked"}},
                        ],
                        "events": [
                            {"name": "gen_ai.content.prompt", "attributes": [{"key": "gen_ai.prompt", "value": {"stringValue": "EV_SECRET"}}]},
                            {"name": "ok.event", "attributes": [
                                {"key": "error.type", "value": {"stringValue": "Timeout"}},
                                {"key": "exception.message", "value": {"stringValue": "EXC_SECRET"}},
                            ]},
                        ],
                    }]
                }],
            }]
        }
        with mock.patch.object(sink, "forward_traces_to_sidecar", side_effect=_cap):
            await traces_ep(_FakeRequest(json.dumps(json_payload).encode(), {"content-type": "application/json"}))
            if otel_ingest._trace_bg_tasks:
                await asyncio.gather(*list(otel_ingest._trace_bg_tasks))

        self.assertEqual(len(forwarded), 1)
        fwd_bytes, fwd_ct, _ = forwarded[0]
        self.assertEqual(fwd_ct, "application/json")
        fwd_text = fwd_bytes.decode("utf-8")
        for secret in (
            "spoof@example.com", "u-spoof", "spoof-span", "PROMPT_SECRET",
            "COMPLETION_SECRET", "CONTENT_SECRET", "ARGS_SECRET", "RESULT_SECRET",
            "RES_SECRET_PROMPT", "SENSITIVE_ERR_MSG", "EV_SECRET", "EXC_SECRET", "Bearer leaked",
        ):
            self.assertNotIn(secret, fwd_text)
        fwd_doc = json.loads(fwd_text)
        res_map = {kv["key"]: kv["value"]["stringValue"] for kv in fwd_doc["resourceSpans"][0]["resource"]["attributes"]}
        self.assertEqual(res_map["enduser.id"], "u-real-42")
        self.assertEqual(res_map["user.id"], "u-real-42")
        self.assertEqual(res_map["service.name"], "agy-cli")
        sp_out = fwd_doc["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
        sp_map = {kv["key"]: kv["value"]["stringValue"] for kv in sp_out["attributes"]}
        self.assertEqual(sp_map, {"gen_ai.tool.name": "read_file", "enduser.id": "u-real-42"})
        self.assertEqual([e["name"] for e in sp_out["events"]], ["ok.event"])

        # 2. Protobuf parser missing -> 415, never forwarded raw
        forwarded.clear()
        with (
            mock.patch.object(otel_ingest, "trace_service_pb2", None),
            mock.patch.object(sink, "forward_traces_to_sidecar", side_effect=_cap),
        ):
            with self.assertRaises(HTTPException) as cm_415:
                await traces_ep(_FakeRequest(b"\x0a\x02hi", {"content-type": "application/x-protobuf"}))
            self.assertEqual(cm_415.exception.status_code, 415)
        self.assertEqual(forwarded, [])

        # 3. Malformed protobuf -> 400, never forwarded raw
        fake_pb2 = SimpleNamespace(ExportTraceServiceRequest=_FakeProtoTraceRequest)
        with (
            mock.patch.object(otel_ingest, "trace_service_pb2", fake_pb2),
            mock.patch.object(sink, "forward_traces_to_sidecar", side_effect=_cap),
        ):
            with self.assertRaises(HTTPException) as cm_400:
                await traces_ep(_FakeRequest(b"BAD_PROTO", {"content-type": "application/x-protobuf"}))
            self.assertEqual(cm_400.exception.status_code, 400)
        self.assertEqual(forwarded, [])

        # 4. Valid protobuf -> allowlist sanitized & user_id stamped
        raw_proto = b"RAW_UNSANITIZED_PROTO_BYTES"
        with (
            mock.patch.object(otel_ingest, "trace_service_pb2", fake_pb2),
            mock.patch.object(sink, "forward_traces_to_sidecar", side_effect=_cap),
        ):
            resp = await traces_ep(_FakeRequest(raw_proto, {"content-type": "application/x-protobuf"}))
            self.assertEqual(getattr(resp, "status_code", 200), 200)
            if otel_ingest._trace_bg_tasks:
                await asyncio.gather(*list(otel_ingest._trace_bg_tasks))
        self.assertEqual(len(forwarded), 1)
        pb_bytes, pb_ct, _ = forwarded[0]
        self.assertEqual(pb_ct, "application/x-protobuf")
        self.assertNotEqual(pb_bytes, raw_proto)
        pb_text = pb_bytes.decode("utf-8")
        for secret in (
            "SECRET_PROMPT_BODY", "SECRET_COMPLETION", "SECRET_CONTENT", "SECRET_ARGS",
            "SECRET_RESULT", "spoofed", "SELECT * FROM secrets", "EVENT_SECRET",
            "STACK_SECRET", "SECRET_STATUS_MSG", "Bearer xyz", "RAW_BYTES_SECRET",
        ):
            self.assertNotIn(secret, pb_text)
        pb_doc = json.loads(pb_text)
        self.assertEqual(pb_doc[0]["resource"]["enduser.id"], "u-real-42")
        self.assertEqual(pb_doc[0]["resource"]["user.id"], "u-real-42")
        self.assertEqual(pb_doc[0]["spans"][0]["attrs"]["enduser.id"], "u-real-42")
        self.assertEqual(pb_doc[0]["spans"][0]["attrs"]["gen_ai.tool.name"], "read_file")
        self.assertTrue(_FakeProtoTraceRequest.last_instance is not None and _FakeProtoTraceRequest.last_instance.unknown_discarded)

        # 5. Valid empty gzipped protobuf ExportTraceServiceRequest -> 200 (not 415)
        empty_gz = gzip.compress(b"")
        with (
            mock.patch.object(otel_ingest, "trace_service_pb2", None),
            mock.patch.object(sink, "forward_traces_to_sidecar", side_effect=_cap),
        ):
            resp_empty_gz = await traces_ep(
                _FakeRequest(
                    empty_gz,
                    {"content-type": "application/x-protobuf", "content-encoding": "gzip"},
                )
            )
            self.assertEqual(getattr(resp_empty_gz, "status_code", 200), 200)

    async def test_bounded_trace_queue_returns_503_and_increments_drop_counter(self) -> None:
        sink = otel_ingest.OtlpToolIngestSink(bq_client=None, table_fqn="")
        release = asyncio.Event()

        async def _stall(_b: bytes, _ct: str, _ce: str) -> None:
            await release.wait()

        async def _auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return {"org_id": "o", "bu_id": "b", "team_id": "t", "user_id": "u", "user_email": "u@example.com"}, "citizen_dpop"

        router = otel_ingest.build_otel_router(auth_fn=_auth, sink=sink)
        traces_ep = {r.path: r.endpoint for r in router.routes}["/agy-otel/v1/traces"]
        before_dropped = otel_ingest.get_trace_forward_dropped_count()
        body = b'{"resourceSpans":[]}'
        otel_ingest._OTEL_SHARED_STATE.pop("trace_forward_queue", None)
        try:
            with (
                mock.patch.object(otel_ingest, "TRACE_FORWARD_MAX_PENDING", 2),
                mock.patch.object(sink, "forward_traces_to_sidecar", side_effect=_stall),
            ):
                await traces_ep(_FakeRequest(body, {"content-type": "application/json"}))
                await traces_ep(_FakeRequest(body, {"content-type": "application/json"}))
                self.assertEqual(len(otel_ingest._trace_bg_tasks), 2)
                with self.assertRaises(HTTPException) as cm_503:
                    await traces_ep(_FakeRequest(body, {"content-type": "application/json"}))
                self.assertEqual(cm_503.exception.status_code, 503)
                self.assertEqual(len(otel_ingest._trace_bg_tasks), 2)
                self.assertEqual(otel_ingest.get_trace_forward_dropped_count(), before_dropped + 1)
                release.set()
                await asyncio.gather(*list(otel_ingest._trace_bg_tasks))
        finally:
            release.set()
            if otel_ingest._trace_bg_tasks:
                await asyncio.gather(*list(otel_ingest._trace_bg_tasks), return_exceptions=True)
            otel_ingest._OTEL_SHARED_STATE.pop("trace_forward_queue", None)
        self.assertEqual(len(otel_ingest._trace_bg_tasks), 0)

    async def test_metrics_and_traces_return_503_on_bq_failure_and_logs_encode_proto_partial_success(self) -> None:
        async def _auth(_req: Any) -> Tuple[Dict[str, str], str]:
            return {"org_id": "o", "bu_id": "b", "team_id": "t", "user_id": "u", "user_email": "u@example.com"}, "citizen_dpop"

        class _ErrBq:
            def insert_rows_json(self, _t: str, _rows: Any) -> List[Any]:
                raise RuntimeError("bq down")

        class _PartialBq:
            def insert_rows_json(self, _t: str, rows: List[Any]) -> List[Any]:
                return [{"index": 0, "errors": [{"reason": "invalid"}]} for _ in rows[:2]]

        err_sink = otel_ingest.OtlpToolIngestSink(bq_client=_ErrBq(), table_fqn="p.d.t")
        err_router = otel_ingest.build_otel_router(auth_fn=_auth, sink=err_sink)
        err_eps = {r.path: r.endpoint for r in err_router.routes}

        metrics_body = json.dumps({
            "resourceMetrics": [{
                "resource": {"attributes": []},
                "scopeMetrics": [{
                    "metrics": [{
                        "name": "gen_ai.client.tool.call.duration",
                        "unit": "s",
                        "sum": {"dataPoints": [{"asDouble": 0.2, "attributes": [{"key": "gen_ai.tool.name", "value": {"stringValue": "read_file"}}]}]},
                    }]
                }],
            }]
        }).encode("utf-8")
        with self.assertRaises(HTTPException) as cm_m:
            await err_eps["/agy-otel/v1/metrics"](_FakeRequest(metrics_body, {"content-type": "application/json"}))
        self.assertEqual(cm_m.exception.status_code, 503)

        trace_body = json.dumps({
            "resourceSpans": [{
                "resource": {"attributes": []},
                "scopeSpans": [{"spans": [{"name": "execute_tool read_file", "attributes": [{"key": "gen_ai.tool.name", "value": {"stringValue": "read_file"}}]}]}],
            }]
        }).encode("utf-8")
        with self.assertRaises(HTTPException) as cm_t:
            await err_eps["/agy-otel/v1/traces"](_FakeRequest(trace_body, {"content-type": "application/json"}))
        self.assertEqual(cm_t.exception.status_code, 503)

        # Partial BQ rejection on /agy-otel/v1/logs encodes protobuf partial_success
        partial_sink = otel_ingest.OtlpToolIngestSink(bq_client=_PartialBq(), table_fqn="p.d.t")
        partial_router = otel_ingest.build_otel_router(auth_fn=_auth, sink=partial_sink)
        logs_ep = {r.path: r.endpoint for r in partial_router.routes}["/agy-otel/v1/logs"]
        sample_records = [
            ({}, {"event_name": "antigravity.tool.execution", "attributes": {"gen_ai.tool.name": "read_file"}})
            for _ in range(3)
        ]
        with mock.patch.object(otel_ingest, "parse_otlp_logs_payload_with_stats", return_value=(sample_records, 0)):
            resp = await logs_ep(_FakeRequest(b"\x0a\x00", {"content-type": "application/x-protobuf"}))
        raw = _resp_bytes(resp)
        self.assertTrue(raw)
        rejected, err_msg = _decode_export_logs_response_proto(raw)
        self.assertEqual(rejected, 2)
        self.assertIn("2 log record(s)", err_msg)


class TestGW16ModelProbeHardening(unittest.IsolatedAsyncioTestCase):
    async def test_probe_pins_dns_blocks_params_headers_and_mismatched_vault_api_base(self) -> None:
        observed_ips: List[str] = []
        secret_calls = {"n": 0}
        orig_gai = socket.getaddrinfo

        def _rebind_gai(host: Any, port: Any, *args: Any, **kwargs: Any) -> List[Any]:
            if str(host).rstrip(".") == "rebind.example.com":
                # Underlying DNS rebinds to metadata IP during acompletion
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", int(port or 443)))]
            return orig_gai(host, port, *args, **kwargs)

        async def _fake_acomp(**kwargs: Any) -> Dict[str, Any]:
            if "rebind.example.com" in str(kwargs.get("api_base") or ""):
                infos = socket.getaddrinfo("rebind.example.com", 443, type=socket.SOCK_STREAM)
                observed_ips.extend(i[4][0] for i in infos)
            return {"model": kwargs["model"], "choices": [{"message": {"content": "OK"}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}}

        def _secret_res(ref: str, *, use_cache: bool = True) -> str:
            secret_calls["n"] += 1
            return "sk-secret-value-123"

        router = otel_ingest.build_internal_ops_router(
            acompletion_fn=_fake_acomp,
            secret_resolver=_secret_res,
            credential_resolver=lambda name: (
                {"api_key": "sk-vault", "api_base": "https://api.openai.com/v1"} if name == "vault-oa" else None
            ),
            dns_resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", p))],
        )
        probe_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/model-probe"]

        def _req(payload: Dict[str, Any]) -> _FakeRequest:
            return _FakeRequest(json.dumps(payload).encode(), {"Authorization": "Bearer mk-gw16"})

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-gw16", "GCP_PROJECT_ID": "demo-proj"}):
            # 1. DNS pinning defeats rebind to 169.254.169.254 inside acompletion
            with mock.patch.object(socket, "getaddrinfo", side_effect=_rebind_gai):
                res_pin = await probe_ep(_req({
                    "litellmParams": {"model": "openai/gpt-5", "api_base": "https://rebind.example.com/v1"},
                }))
                self.assertTrue(res_pin["ok"])
                self.assertEqual(observed_ips, ["93.184.216.34"])
                # Wrapper restored after call
                after = socket.getaddrinfo("rebind.example.com", 443)
                self.assertEqual(after[0][4][0], "169.254.169.254")

            # 2. Blocked URL/credential/arbitrary params rejected with 400
            for bad_params in (
                {"model": "openai/gpt-5", "base_url": "https://api.openai.com/v1"},
                {"model": "vertex_ai/gemini-4-neon", "vertex_credentials": "/etc/passwd"},
                {"model": "bedrock/claude", "aws_endpoint_url": "https://evil.example.com"},
                {"model": "openai/gpt-5", "vertex_api_base": "https://evil.example.com"},
                {"model": "openai/gpt-5", "mock_response": "pwned"},
                {"model": "openai/gpt-5", "unexpected_kwarg": "1"},
            ):
                res_bad = await probe_ep(_req({"litellmParams": bad_params}))
                self.assertFalse(res_bad["ok"], f"Expected blocked: {bad_params}")
                self.assertEqual(res_bad["statusCode"], 400)

            # 3. Blocked injection headers rejected
            for bad_hdrs in (
                {"Metadata-Flavor": "Google"},
                {"Authorization": "Bearer injected"},
                {"X-AGY-Admin": "true"},
                {"X-Test": "line1\r\nInjected: 1"},
            ):
                res_hdr = await probe_ep(_req({
                    "litellmParams": {"model": "openai/gpt-5", "extra_headers": bad_hdrs},
                }))
                self.assertFalse(res_hdr["ok"], f"Expected blocked header: {bad_hdrs}")
                self.assertEqual(res_hdr["statusCode"], 400)
            res_ah = await probe_ep(_req({
                "litellmParams": {"model": "openai/gpt-5", "auth_header_name": "Metadata-Flavor"},
            }))
            self.assertFalse(res_ah["ok"])
            self.assertEqual(res_ah["statusCode"], 400)

            # 4. Stored secret refused against unapproved / mismatched api_base BEFORE secret lookup
            res_evil = await probe_ep(_req({
                "litellmParams": {
                    "model": "openai/gpt-5",
                    "api_base": "https://evil.example.com/v1",
                    "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-oa/versions/latest",
                },
            }))
            self.assertFalse(res_evil["ok"])
            self.assertEqual(res_evil["errorCode"], "SECRET_API_BASE_MISMATCH")
            self.assertEqual(secret_calls["n"], 0)

            res_wrong_vendor = await probe_ep(_req({
                "litellmParams": {
                    "model": "openai/gpt-5",
                    "api_base": "https://api.anthropic.com/v1",
                    "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-oa/versions/latest",
                },
            }))
            self.assertFalse(res_wrong_vendor["ok"])
            self.assertEqual(res_wrong_vendor["errorCode"], "SECRET_API_BASE_MISMATCH")
            self.assertEqual(secret_calls["n"], 0)

            res_vault_mismatch = await probe_ep(_req({
                "litellmParams": {
                    "model": "openai/gpt-5",
                    "api_base": "https://api.openai.com/v2",
                    "litellm_credential_name": "vault-oa",
                },
            }))
            self.assertFalse(res_vault_mismatch["ok"])
            self.assertEqual(res_vault_mismatch["errorCode"], "SECRET_API_BASE_MISMATCH")

            # Caller-supplied expectedApiBase / boundApiBase cannot self-attest an arbitrary host (SF7)
            res_self_attest = await probe_ep(_req({
                "expectedApiBase": "https://evil.example.com/v1",
                "boundApiBase": "https://evil.example.com/v1",
                "litellmParams": {
                    "model": "openai/gpt-5",
                    "api_base": "https://evil.example.com/v1",
                    "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-oa/versions/latest",
                },
            }))
            self.assertFalse(res_self_attest["ok"])
            self.assertEqual(res_self_attest["errorCode"], "SECRET_API_BASE_MISMATCH")
            self.assertEqual(secret_calls["n"], 0)

            # Matching vault api_base succeeds
            res_vault_ok = await probe_ep(_req({
                "litellmParams": {
                    "model": "openai/gpt-5",
                    "api_base": "https://api.openai.com/v1",
                    "litellm_credential_name": "vault-oa",
                },
            }))
            self.assertTrue(res_vault_ok["ok"])


class TestGW23GW25GW27AndVary(unittest.IsolatedAsyncioTestCase):
    async def test_models_path_unquote_query_master_key_rejected_and_fail_closed_auth(self) -> None:
        self.assertEqual(otel_ingest.is_filtered_models_list_path("/%761/models"), "/v1/models")
        self.assertEqual(otel_ingest.is_filtered_models_list_path("/v1%62eta/models/"), "/v1beta/models")
        self.assertIsNone(otel_ingest.is_filtered_models_list_path("/v1/models/../admin"))

        async def _downstream(_s: Any, _r: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b'{"object":"list","data":[]}'})

        app = otel_ingest._AdminUiLockdownASGI(_downstream)
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-no-query"}):
            st_h, _, _ = await _run_asgi(app, method="GET", path="/health", query_string=b"key=mk-no-query")
            self.assertEqual(st_h, 403)
            st_m, _, _ = await _run_asgi(app, method="GET", path="/v1/models", query_string=b"key=mk-no-query")
            self.assertEqual(st_m, 401)
            st_ok, _, _ = await _run_asgi(
                app, method="GET", path="/health", headers=[(b"authorization", b"Bearer mk-no-query")]
            )
            self.assertEqual(st_ok, 200)

        # Fail closed on Redis errors and enforce team/cohort/SA checks
        fake_auth_checks = types.ModuleType("litellm.proxy.auth.auth_checks")

        async def _get_vk(**_kw: Any) -> Any:
            return SimpleNamespace(
                expires=None,
                user_id="u-vk",
                team_id="team-vk",
                models=["gemini-4-neon"],
                metadata={"org_id": "org-1", "bu_id": "bu-1", "team_id": "team-vk", "user_id": "u-vk", "auth_phase": "phase1_portal"},
            )

        fake_auth_checks.get_key_object = _get_vk  # type: ignore[attr-defined]
        fake_proxy = SimpleNamespace(prisma_client=object(), user_api_key_cache=None, proxy_logging_obj=None)

        with (
            mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy, "litellm.proxy.auth.auth_checks": fake_auth_checks}),
            mock.patch.object(custom_auth, "user_api_key_auth", side_effect=ValueError("delegate")),
        ):
            # Redis error during phase1 check -> 503
            r_err = _CountingRedis(fail_on_hget=True)
            with self.assertRaises(HTTPException) as cm_503:
                await otel_ingest._authenticate_models_caller(
                    _FakeRequest(headers={"authorization": "Bearer sk-vk"}), redis_client=r_err
                )
            self.assertEqual(cm_503.exception.status_code, 503)

            # Revoked team -> 403
            r_rev_team = _CountingRedis(
                hashes={"agy:ops:settings": {"allow_phase1_static_keys": "true"}},
                kv={"agy:revoked:team:team-vk": "1"},
            )
            with self.assertRaises(HTTPException) as cm_rt:
                await otel_ingest._authenticate_models_caller(
                    _FakeRequest(headers={"authorization": "Bearer sk-vk"}), redis_client=r_rev_team
                )
            self.assertEqual(cm_rt.exception.status_code, 403)

            # Expired user cohort -> 403
            r_exp = _CountingRedis(
                hashes={"agy:ops:settings": {"allow_phase1_static_keys": "true"}},
                kv={"agy:user_id:u-vk": json.dumps({"status": "active", "cohort_expires_at": "2020-01-01T00:00:00Z"})},
            )
            with self.assertRaises(HTTPException) as cm_exp:
                await otel_ingest._authenticate_models_caller(
                    _FakeRequest(headers={"authorization": "Bearer sk-vk"}), redis_client=r_exp
                )
            self.assertEqual(cm_exp.exception.status_code, 403)

            # Active VK preserves key `models` allowlist
            r_ok = _CountingRedis(
                hashes={
                    "agy:ops:settings": {"allow_phase1_static_keys": "true"},
                    "agy:model:gemini-4-neon": {"enabled": "true", "lifecycle_status": "active", "provider": "google"},
                    "agy:model:gemini-4-hydrogen": {"enabled": "true", "lifecycle_status": "active", "provider": "google"},
                },
                kv={"agy:user_id:u-vk": json.dumps({"status": "active", "team_active": True})},
            )
            h_ok = await otel_ingest._authenticate_models_caller(
                _FakeRequest(headers={"authorization": "Bearer sk-vk"}), redis_client=r_ok
            )
            self.assertEqual(h_ok["allowed_models"], ["gemini-4-neon"])

        # Workload SA empty allowed_models: [] hides all models
        async def _sa_auth(_req: Any, api_key: str = "") -> Any:
            return SimpleNamespace(
                user_id="u-sa",
                team_id="team-1",
                metadata={"org_id": "org-1", "bu_id": "bu-1", "team_id": "team-1", "user_id": "u-sa", "allowed_models": []},
            )

        with mock.patch.object(custom_auth, "user_api_key_auth", side_effect=_sa_auth):
            st_sa, body_sa = await otel_ingest._build_filtered_models_response(
                "/v1/models",
                _FakeRequest(headers={"authorization": "Bearer agy_bt_sa"}),
                is_master=False,
                redis_client=r_ok,
            )
        self.assertEqual(st_sa, 200)
        self.assertEqual(body_sa["data"], [])

    async def test_mcp_allowlist_ignores_spoofed_surface_relay_prefix_and_vary(self) -> None:
        for surface in ("", "api", "vscode", "antigravity", "copilot-cli", "curl/8.0"):
            self.assertEqual(
                otel_ingest.match_mcp_server_policy(
                    "jira-search_issues",
                    None,
                    blocked_servers=(),
                    allowed_servers={"wiki"},
                    client_surface=surface,
                ),
                ("jira", "not_allowed"),
                f"Expected MCP allowlist denial on surface={surface!r}",
            )
            self.assertIsNone(
                otel_ingest.match_mcp_server_policy(
                    "wiki-get_page",
                    None,
                    blocked_servers=(),
                    allowed_servers={"wiki"},
                    client_surface=surface,
                )
            )

        # RelayRateCounter default prefix & log text + ScimRelay retains agy:rl:scim
        seen_keys: List[str] = []

        class _Pipe:
            def set(self, k: str, *_a: Any, **_kw: Any) -> "_Pipe":
                seen_keys.append(k)
                return self

            def incr(self, _k: str) -> "_Pipe":
                return self

            def ttl(self, _k: str) -> "_Pipe":
                return self

            async def execute(self) -> List[Any]:
                return [True, 1, 60]

        counter = otel_ingest.RelayRateCounter(redis_client=SimpleNamespace(pipeline=lambda **_kw: _Pipe()))
        await counter.count("otel:abc", 60, add=True)
        self.assertEqual(seen_keys, ["agy:rl:relay:otel:abc"])
        scim = otel_ingest.ScimRelay()
        self.assertEqual(scim._counter._key_prefix, "agy:rl:scim")

        class _FailRedis:
            def pipeline(self, **_kw: Any) -> Any:
                raise ConnectionError("down")

        fail_counter = otel_ingest.RelayRateCounter(redis_client=_FailRedis())
        with self.assertLogs(otel_ingest.logger, level="WARNING") as cm_log:
            await fail_counter.count("broker:abc", 60, add=True)
        self.assertTrue(any("Relay rate limits" in m and "SCIM" not in m for m in cm_log.output))

        # Vary header preserved for relayed /setup/* responses (Wave 0 SF2)
        self.assertIn("vary", otel_ingest._SAFE_RELAY_RESPONSE_HEADERS)
        copied = otel_ingest._relay_response_headers({"vary": "X-AGY-Broker-Relay", "x-internal": "drop"})
        self.assertEqual(copied, {"vary": "X-AGY-Broker-Relay"})


class TestC8CopilotBuiltinToolMapping(unittest.TestCase):
    CANONICAL_NON_OTHER = frozenset({
        "filesystem",
        "terminal",
        "code_search",
        "web_browser",
        "mcp",
        "subagent",
        "planning",
        "hook",
        "command",
    })

    def test_all_56_chat_tools_cli_builtins_and_standard_copilot_tools_mapped_out_of_other(self) -> None:
        chat_56 = [
            "read_bash", "stop_bash", "list_bash", "view", "create", "edit", "skill", "ask_user",
            "list_canvas_capabilities", "open_canvas", "invoke_canvas_action", "sql", "session_store_sql",
            "read_agent", "list_agents", "write_agent", "grep", "task", "extensions_reload",
            "extensions_manage", "usages", "runTask", "getTaskOutput", "createAndRunTask",
            "openBrowserPage", "readPage", "screenshotPage", "navigatePage", "clickElement",
            "dragElement", "hoverElement", "typeInPage", "runPlaywrightCode", "handleDialog",
            "listAutomations", "configureAutomation", "runAutomation", "deleteAutomation",
            "addComment", "listComments", "replyToComment", "deleteComments", "resolveComments",
            "viewUnreviewedComments", "list_sessions", "get_current_session", "set_workspace",
            "create_session", "archive_chat", "get_session_context", "delete_session",
            "add_artifact_or_reference", "remove_artifact_or_reference", "list_artifacts_and_references",
            "isolate_session", "checkout_pr_session",
        ]
        cli_extra = [
            "lexical_code_search", "semantic_code_search", "run_dynamic_workflow",
            "dynamic_workflows_manage", "tool_search_tool", "write_bash", "run_in_terminal",
            "show_file", "rg", "search_code_subagent", "store_memory", "report_intent", "update_todo",
        ]
        vscode_standard = [
            "read_file", "replace_string_in_file", "multi_replace_string_in_file", "create_file",
            "file_search", "grep_search", "list_dir", "semantic_search", "run_in_terminal",
            "get_terminal_output", "get_errors", "get_changed_files", "runTests", "fetch_webpage",
            "github_repo", "copilot_readFile", "copilot_replaceString", "copilot_runInTerminal",
            "copilot_getErrors", "copilot_findFiles", "copilot_fetchWebPage",
        ]
        for tool in (*chat_56, *cli_extra, *vscode_standard):
            cat, mcp_srv = otel_ingest.classify_tool_name(tool)
            self.assertIn(cat, self.CANONICAL_NON_OTHER, f"Tool '{tool}' unexpectedly classified as '{cat}'")
            self.assertIsNone(mcp_srv, f"Built-in tool '{tool}' should not have mcp_server={mcp_srv!r}")

        # MCP-backed github-mcp-server-* stays outside COPILOT_BUILTIN_TOOLS
        for mcp_tool in ("github-mcp-server-get_copilot_space", "github-mcp-server-list_issues"):
            self.assertNotIn(mcp_tool, otel_ingest.COPILOT_BUILTIN_TOOLS)
        self.assertEqual(otel_ingest.classify_tool_name("totally_unknown_custom_xyz"), ("other", None))


class TestWave2FixSharedStateFallbacks(unittest.IsolatedAsyncioTestCase):
    async def test_shutdown_and_models_auth_fall_back_to_process_shared_state(self) -> None:
        calls: List[str] = []

        async def _hb_shutdown() -> None:
            calls.append("hb")

        async def _ma_shutdown() -> None:
            calls.append("ma")

        async def _ca_shutdown() -> None:
            calls.append("ca")

        fake_hb = SimpleNamespace(shutdown=_hb_shutdown, _redis=None)
        fake_ma = SimpleNamespace(shutdown=_ma_shutdown)
        saved_gw = sys.__dict__.get("_agy_gateway_process_shared_state")
        saved_ca = sys.__dict__.get("_agy_custom_auth_shared_state")
        saved_cb_mod = sys.modules.get("callbacks")
        saved_ca_mod = sys.modules.get("custom_auth")
        try:
            sys.__dict__["_agy_gateway_process_shared_state"] = {
                **(saved_gw if isinstance(saved_gw, dict) else {}),
                "singleton_hierarchical_budget": fake_hb,
                "singleton_native_model_armor": fake_ma,
            }
            sys.__dict__["_agy_custom_auth_shared_state"] = {
                **(saved_ca if isinstance(saved_ca, dict) else {}),
                "shutdown": _ca_shutdown,
                "redis_client": None,
            }
            sys.modules["callbacks"] = None  # type: ignore[assignment]
            sys.modules["custom_auth"] = None  # type: ignore[assignment]
            await otel_ingest.shutdown_gateway_resources()
            self.assertEqual(sorted(calls), ["ca", "hb", "ma"])

            # _authenticate_models_caller discovers Redis via shared state when sys.modules["callbacks"] is None
            r_err = _CountingRedis(fail_on_hget=True)
            fake_hb._redis = r_err
            fake_auth_checks = types.ModuleType("litellm.proxy.auth.auth_checks")

            async def _get_vk(**_kw: Any) -> Any:
                return SimpleNamespace(
                    expires=None,
                    user_id="u-vk",
                    team_id="team-vk",
                    models=["gemini-4-neon"],
                    metadata={
                        "org_id": "org-1",
                        "bu_id": "bu-1",
                        "team_id": "team-vk",
                        "user_id": "u-vk",
                        "auth_phase": "phase1_portal",
                    },
                )

            fake_auth_checks.get_key_object = _get_vk  # type: ignore[attr-defined]
            fake_proxy = SimpleNamespace(prisma_client=object(), user_api_key_cache=None, proxy_logging_obj=None)
            with (
                mock.patch.dict(os.environ, {"REDIS_HOST": ""}, clear=False),
                mock.patch.dict(
                    sys.modules,
                    {
                        "litellm.proxy.proxy_server": fake_proxy,
                        "litellm.proxy.auth.auth_checks": fake_auth_checks,
                    },
                ),
            ):
                with self.assertRaises(HTTPException) as cm_503:
                    await otel_ingest._authenticate_models_caller(
                        _FakeRequest(headers={"authorization": "Bearer sk-vk"}),
                        redis_client=None,
                    )
                self.assertEqual(cm_503.exception.status_code, 503)
        finally:
            if saved_gw is None:
                sys.__dict__.pop("_agy_gateway_process_shared_state", None)
            else:
                sys.__dict__["_agy_gateway_process_shared_state"] = saved_gw
            if saved_ca is None:
                sys.__dict__.pop("_agy_custom_auth_shared_state", None)
            else:
                sys.__dict__["_agy_custom_auth_shared_state"] = saved_ca
            if saved_cb_mod is None:
                sys.modules.pop("callbacks", None)
            else:
                sys.modules["callbacks"] = saved_cb_mod
            if saved_ca_mod is None:
                sys.modules.pop("custom_auth", None)
            else:
                sys.modules["custom_auth"] = saved_ca_mod


class TestWave3SetupSignatureRelay(unittest.IsolatedAsyncioTestCase):
    async def test_setup_checksums_signature_routes_relayed_verbatim(self) -> None:
        raw_sig = bytes((i * 7 + 128) & 0xFF for i in range(64))
        calls: List[Dict[str, Any]] = []

        class _FakeHttpClient:
            async def request(
                self,
                method: str,
                url: str,
                headers: Optional[Dict[str, str]] = None,
                **_kw: Any,
            ) -> Any:
                calls.append({"method": method, "url": url, "headers": dict(headers or {})})
                return SimpleNamespace(
                    status_code=200,
                    content=b"" if method == "HEAD" else raw_sig,
                    headers={
                        "Content-Type": "application/octet-stream",
                        "Content-Length": str(len(raw_sig)),
                        "Cache-Control": "private, no-store",
                        "Vary": "X-AGY-Broker-Relay",
                        "X-Content-Type-Options": "nosniff",
                        "X-Internal-Leak": "drop-me",
                    },
                )

        proxy = otel_ingest.BrokerRelayProxy(
            http_client=_FakeHttpClient(),
            base_url="https://control-plane.internal",
            iam_audience="",
        )
        router = otel_ingest.build_broker_relay_router(proxy=proxy)
        route_map = {(r.path, m): r.endpoint for r in router.routes for m in r.methods}

        cases = (
            ("/agy-broker/setup/checksums.txt.sig", "/api/v1/setup/checksums.txt.sig"),
            ("/agy-broker/setup/SHA256SUMS.sig", "/api/v1/setup/SHA256SUMS.sig"),
        )
        with mock.patch.dict(
            os.environ,
            {"AGY_BROKER_RELAY_SECRET": "relay-secret-wave3-test", "CONTROL_PLANE_IAP_SIGNED_JWT": ""},
            clear=False,
        ):
            for public_path, upstream_path in cases:
                self.assertFalse(otel_ingest.is_blocked_public_admin_path(public_path))
                self.assertTrue(otel_ingest.is_allowed_gateway_path(public_path))
                for method in ("GET", "HEAD"):
                    self.assertIn((public_path, method), route_map)
                    req = _FakeRequest(
                        method=method,
                        path=public_path,
                        headers={"Cookie": "must-not-forward=1"},
                    )
                    req.url = f"https://gw.example.com{public_path}"  # type: ignore[attr-defined]
                    req.client = SimpleNamespace(host="198.51.100.77")  # type: ignore[attr-defined]
                    resp = await route_map[(public_path, method)](req)
                    self.assertEqual(resp.status_code, 200)
                    self.assertEqual(resp.media_type, "application/octet-stream")
                    resp_headers = {k.lower(): v for k, v in (resp.headers or {}).items()}
                    self.assertEqual(resp_headers.get("cache-control"), "private, no-store")
                    self.assertEqual(resp_headers.get("vary"), "X-AGY-Broker-Relay")
                    self.assertEqual(resp_headers.get("x-content-type-options"), "nosniff")
                    self.assertNotIn("x-internal-leak", resp_headers)
                    if "content-type" in resp_headers:
                        self.assertEqual(resp_headers["content-type"], "application/octet-stream")
                    self.assertEqual(_resp_bytes(resp), b"" if method == "HEAD" else raw_sig)

                    last = calls[-1]
                    self.assertEqual(last["method"], method)
                    self.assertEqual(last["url"], f"https://control-plane.internal{upstream_path}")
                    self.assertIn(last["headers"].get("X-AGY-Broker-Relay"), ("true", "1"))
                    self.assertEqual(last["headers"].get("X-AGY-Relay-Secret"), "relay-secret-wave3-test")
                    self.assertNotIn("Cookie", last["headers"])


if __name__ == "__main__":
    unittest.main()
