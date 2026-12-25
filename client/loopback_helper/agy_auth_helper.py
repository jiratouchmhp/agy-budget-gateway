"""Phase 2 Local Loopback Authentication Helper for Google Antigravity (127.0.0.1:8787).

How it works:
1. MDM deploys admin_settings.phase2.json pinning gateway.url = http://127.0.0.1:8787.
2. When Antigravity sends a request, this lightweight daemon ensures a valid short-lived
   ephemeral gateway key (4h TTL, held ONLY in RAM — never written to disk), OR in
   AGY_PASSTHROUGH_KEY_MODE forwards the client's Phase 1 personal API key / static key
   (treating the MDM placeholder sentinel as absent and supporting x-goog-api-key).
3. If expired/missing (in OIDC mode), it runs OIDC Authorization Code + PKCE against
   Entra ID or Google Cloud Identity via the OS browser (enforcing corporate MFA &
   Conditional Access), then exchanges the OIDC JWT at the Control Plane Token Broker
   (/api/v1/auth/exchange). Cached keys are invalidated immediately on upstream HTTP 401.
4. Enforces strict loopback Host allowlist, cross-origin CSRF rejection, and path
   traversal blocking before routing between Gateway and Control Plane backends.
5. Reuses a single pooled httpx.AsyncClient via FastAPI lifespan, strips RFC 9110
   hop-by-hop headers, preserves multi-value response headers (e.g. Set-Cookie), and
   streams Server-Sent Events (SSE) unbuffered with full attribution header preservation.
6. Immediately acknowledges Antigravity /v1internal:* and /v1beta:* telemetry endpoints
   with 200 OK ({}).
"""

from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import hashlib
import http.server
import os
import secrets
import threading
import time
import urllib.parse
import webbrowser
from typing import Any, AsyncIterator, List, Optional, Tuple

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

try:
    import httpx
except ImportError:  # pragma: no cover
    httpx = None


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _parse_ca_bundle(raw: Any) -> bool | str:
    """Normalize CORP_CA_BUNDLE to a bool or CA PEM file path accepted by httpx."""
    if isinstance(raw, bool):
        return raw
    if raw is None:
        return True
    val = str(raw).strip()
    if not val or val.lower() in ("1", "true", "yes", "on"):
        return True
    if val.lower() in ("0", "false", "no", "off"):
        return False
    return val


REMOTE_GATEWAY_URL = os.getenv("AGY_REMOTE_GATEWAY_URL", "https://agy-gateway.corp.internal")
CONTROL_PLANE_URL = os.getenv("AGY_CONTROL_PLANE_URL", "https://ai-portal.corp.internal")
OIDC_AUTH_ENDPOINT = os.getenv(
    "OIDC_AUTH_ENDPOINT",
    "https://login.microsoftonline.com/TENANT_ID/oauth2/v2.0/authorize",
)
OIDC_TOKEN_ENDPOINT = os.getenv(
    "OIDC_TOKEN_ENDPOINT",
    "https://login.microsoftonline.com/TENANT_ID/oauth2/v2.0/token",
)
OIDC_CLIENT_ID = os.getenv("OIDC_CLIENT_ID", "replace-public-desktop-client-id")
OIDC_SCOPE = os.getenv("OIDC_SCOPE", "openid profile email offline_access")
OIDC_CALLBACK_PORT = int(os.getenv("AGY_OIDC_CALLBACK_PORT", "8788"))
LISTEN_PORT = int(os.getenv("AGY_LISTEN_PORT", "8787"))
CORP_CA_BUNDLE: bool | str = _parse_ca_bundle(os.getenv("AGY_CORP_CA_BUNDLE"))

AGY_PASSTHROUGH_KEY_MODE = _env_bool("AGY_PASSTHROUGH_KEY_MODE", False)
AGY_STATIC_API_KEY = os.getenv("AGY_STATIC_API_KEY", "").strip()
AGY_CLOUD_RUN_INVOKER_AUDIENCE = os.getenv("AGY_CLOUD_RUN_INVOKER_AUDIENCE", "").strip()
AGY_PROXY_CONTROL_PLANE = _env_bool("AGY_PROXY_CONTROL_PLANE", False)
AGY_CONTROL_PLANE_INVOKER_AUDIENCE = os.getenv("AGY_CONTROL_PLANE_INVOKER_AUDIENCE", "").strip()

MAX_REQUEST_BODY_BYTES = int(os.getenv("AGY_MAX_REQUEST_BODY_BYTES", str(64 * 1024 * 1024)))
STREAM_BODY_THRESHOLD_BYTES = int(
    os.getenv("AGY_STREAM_BODY_THRESHOLD_BYTES", str(2 * 1024 * 1024))
)

METADATA_IDENTITY_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity"
)
INVOKER_TOKEN_TTL_SECONDS = 45 * 60  # Cache GCE OIDC identity tokens for 45 minutes
GATEWAY_PATH_PREFIXES = ("v1beta/", "v1beta1/", "v1/", "agy-otel/", "key/", "chat/", "models")

# Placeholder apiKey strings injected by MDM phase2 config that must never be forwarded upstream
PLACEHOLDER_API_KEYS = frozenset({
    "local-loopback-managed-by-agy-auth-helper",
})

# RFC 9110 hop-by-hop + payload-framing headers stripped on proxy boundaries
HOP_BY_HOP_HEADERS = frozenset({
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-encoding",
    "content-length",
})

STATE_CHANGING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

_http_client_lock = asyncio.Lock()
_shared_http_client: Any = None
_shared_http_client_key: Optional[Tuple[int, bool | str]] = None


class _PayloadTooLargeError(Exception):
    """Raised when an inbound request body exceeds MAX_REQUEST_BODY_BYTES."""


class _ReusableHTTPServer(http.server.HTTPServer):
    allow_reuse_address = True


def _parse_loopback_host(host_header: str) -> Optional[Tuple[str, Optional[int]]]:
    """Parse a Host/netloc header and return (host, port) iff it is strictly loopback.

    Allows loopback addresses (127.0.0.1, localhost, [::1]) on any valid TCP port
    so SSH/IAP local port-forwarding (e.g. `-L 18787:127.0.0.1:8787`) works while
    still rejecting all DNS-rebinding hostnames.
    """
    raw = host_header.strip().lower()
    if not raw:
        return None
    if raw.startswith("[::1]"):
        rest = raw[5:]
        host = "[::1]"
    elif raw == "127.0.0.1" or raw.startswith("127.0.0.1:"):
        rest = raw[len("127.0.0.1"):]
        host = "127.0.0.1"
    elif raw == "localhost" or raw.startswith("localhost:"):
        rest = raw[len("localhost"):]
        host = "localhost"
    else:
        return None

    if not rest:
        return host, None
    if not rest.startswith(":"):
        return None
    port_str = rest[1:]
    if not port_str.isdigit():
        return None
    port = int(port_str)
    if not (1 <= port <= 65535):
        return None
    return host, port


def _allowed_loopback_hosts() -> frozenset[str]:
    port = str(LISTEN_PORT)
    return frozenset({
        "127.0.0.1",
        f"127.0.0.1:{port}",
        "localhost",
        f"localhost:{port}",
        "[::1]",
        f"[::1]:{port}",
    })


def _is_allowed_loopback_host(host_header: str) -> bool:
    return _parse_loopback_host(host_header) is not None


def _is_allowed_loopback_origin(origin_header: str, request_host: str = "") -> bool:
    raw = origin_header.strip()
    if not raw or raw.lower() == "null":
        return False
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme.lower() != "http":
        return False
    if parsed.path not in ("", "/") or parsed.params or parsed.query or parsed.fragment:
        return False
    origin_parsed = _parse_loopback_host(parsed.netloc)
    if origin_parsed is None:
        return False
    origin_port = origin_parsed[1] if origin_parsed[1] is not None else 80
    if request_host:
        req_parsed = _parse_loopback_host(request_host)
        if req_parsed is None:
            return False
        req_port = req_parsed[1] if req_parsed[1] is not None else 80
        return origin_port == req_port
    return origin_port == LISTEN_PORT


def _has_path_traversal(raw_path: str) -> bool:
    """Return True if raw_path (or any percent-decoded form) contains traversal segments."""
    candidate = raw_path
    for _ in range(3):
        if "\\" in candidate or "\x00" in candidate:
            return True
        segments = candidate.split("/")
        if any(seg in ("..", ".") for seg in segments):
            return True
        decoded = urllib.parse.unquote(candidate)
        if decoded == candidate:
            break
        candidate = decoded
    return False


def _is_gateway_path(path: str) -> bool:
    """Return True if path belongs to LiteLLM inference/key gateway endpoints."""
    if _has_path_traversal(path):
        return False
    clean = path.lstrip("/")
    return clean.startswith(GATEWAY_PATH_PREFIXES)


def _extract_raw_token(auth_header: Optional[str]) -> str:
    if not auth_header:
        return ""
    val = auth_header.strip()
    if not val:
        return ""
    parts = val.split(None, 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return val


def _is_placeholder_key(token: str) -> bool:
    return not token or token.strip().lower() in PLACEHOLDER_API_KEYS


def _parse_connection_header_tokens(headers_iterable: Any) -> set[str]:
    """Collect extra hop-by-hop header names declared in Connection: headers (RFC 9110)."""
    extra: set[str] = set()
    for k, v in headers_iterable:
        if k.lower() == "connection":
            for tok in str(v).split(","):
                name = tok.strip().lower()
                if name:
                    extra.add(name)
    return extra


def _iter_header_pairs(headers_obj: Any) -> List[Tuple[str, str]]:
    """Return all (key, value) pairs preserving duplicate keys (e.g. Set-Cookie)."""
    if hasattr(headers_obj, "multi_items"):
        return [(str(k), str(v)) for k, v in headers_obj.multi_items()]
    if hasattr(headers_obj, "raw"):
        return [
            (k.decode("latin-1") if isinstance(k, bytes) else str(k),
             v.decode("latin-1") if isinstance(v, bytes) else str(v))
            for k, v in headers_obj.raw
        ]
    return [(str(k), str(v)) for k, v in headers_obj.items()]


async def get_shared_http_client() -> Any:
    """Return a pooled httpx.AsyncClient, recreating cleanly if CA/httpx changes."""
    global _shared_http_client, _shared_http_client_key

    verify_cfg = _parse_ca_bundle(CORP_CA_BUNDLE)
    desired_key = (id(httpx), verify_cfg)
    if (
        _shared_http_client is not None
        and _shared_http_client_key == desired_key
        and not getattr(_shared_http_client, "is_closed", False)
    ):
        return _shared_http_client

    async with _http_client_lock:
        verify_cfg = _parse_ca_bundle(CORP_CA_BUNDLE)
        desired_key = (id(httpx), verify_cfg)
        if (
            _shared_http_client is not None
            and _shared_http_client_key == desired_key
            and not getattr(_shared_http_client, "is_closed", False)
        ):
            return _shared_http_client

        old_client = _shared_http_client
        _shared_http_client = None
        _shared_http_client_key = None
        if old_client is not None:
            try:
                await old_client.aclose()
            except Exception:
                pass

        if httpx is None:
            raise RuntimeError("httpx package is not installed")

        _shared_http_client = httpx.AsyncClient(
            verify=verify_cfg,
            timeout=httpx.Timeout(3600.0, connect=15.0),
        )
        _shared_http_client_key = desired_key
        return _shared_http_client


async def close_shared_http_client() -> None:
    """Close and reset the pooled httpx.AsyncClient."""
    global _shared_http_client, _shared_http_client_key
    async with _http_client_lock:
        client = _shared_http_client
        _shared_http_client = None
        _shared_http_client_key = None
    if client is not None:
        try:
            await client.aclose()
        except Exception:
            pass


@asynccontextmanager
async def _lifespan(_app: FastAPI) -> AsyncIterator[None]:
    if httpx is not None:
        await get_shared_http_client()
    try:
        yield
    finally:
        await close_shared_http_client()


app = FastAPI(title="Antigravity Phase 2 Local Loopback SSO Helper", lifespan=_lifespan)


class MetadataIdentityTokenManager:
    """Fetches and caches Google OIDC identity tokens from GCE Metadata Server."""

    def __init__(self, ttl_seconds: int = INVOKER_TOKEN_TTL_SECONDS) -> None:
        self._ttl_seconds = ttl_seconds
        self._lock = asyncio.Lock()
        self._cache: dict[str, tuple[str, float]] = {}

    async def get_id_token(self, audience: str) -> str:
        cached = self._cache.get(audience)
        if cached and time.time() < cached[1]:
            return cached[0]

        async with self._lock:
            cached = self._cache.get(audience)
            if cached and time.time() < cached[1]:
                return cached[0]

            token = await self._fetch_from_metadata_server(audience)
            self._cache[audience] = (token, time.time() + self._ttl_seconds)
            return token

    async def _fetch_from_metadata_server(self, audience: str) -> str:
        qs = urllib.parse.urlencode({"audience": audience, "format": "full"})
        url = f"{METADATA_IDENTITY_URL}?{qs}"
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(url, headers={"Metadata-Flavor": "Google"})
            resp.raise_for_status()
            token = resp.text.strip()
            if not token:
                raise RuntimeError(f"Empty GCE OIDC identity token for audience: {audience}")
            return token


class EphemeralTokenManager:
    """In-memory short-lived token cache with single-flight OIDC PKCE login lock."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._ephemeral_key: Optional[str] = None
        self._expires_epoch: float = 0.0

    async def invalidate(self, failed_key: Optional[str] = None) -> None:
        """Clear cached ephemeral key (e.g. after upstream HTTP 401)."""
        async with self._lock:
            if failed_key is None or self._ephemeral_key == failed_key:
                self._ephemeral_key = None
                self._expires_epoch = 0.0

    async def get_valid_key(self) -> str:
        # Refresh 5 minutes before expiry to avoid interrupting long agent turns
        if self._ephemeral_key and time.time() < (self._expires_epoch - 300):
            return self._ephemeral_key

        async with self._lock:
            if self._ephemeral_key and time.time() < (self._expires_epoch - 300):
                return self._ephemeral_key

            oidc_id_token = await self._run_oidc_pkce_login()
            key, ttl_sec = await self._exchange_at_broker(oidc_id_token)
            self._ephemeral_key = key
            self._expires_epoch = time.time() + ttl_sec
            return key

    @staticmethod
    def _build_pkce_server(
        *,
        port: int,
        expected_state: str,
        auth_code_box: dict[str, Optional[str]],
        done_event: threading.Event,
    ) -> _ReusableHTTPServer:
        class _CallbackHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path != "/callback":
                    self.send_response(404)
                    self.send_header("Content-Type", "text/plain")
                    self.end_headers()
                    self.wfile.write(b"Not Found")
                    return

                qs = urllib.parse.parse_qs(parsed.query)
                if qs.get("state", [None])[0] != expected_state:
                    auth_code_box["error"] = "OIDC state mismatch"
                elif "code" in qs:
                    auth_code_box["code"] = qs["code"][0]
                else:
                    auth_code_box["error"] = qs.get("error", ["unknown_error"])[0]
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(
                    b"<html><body><h3>Antigravity Corporate SSO Complete</h3>"
                    b"<p>You may close this window and return to your IDE/CLI.</p></body></html>"
                )
                done_event.set()

            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

        srv = _ReusableHTTPServer(("127.0.0.1", port), _CallbackHandler)
        srv.timeout = 0.5
        return srv

    async def _run_oidc_pkce_login(
        self,
        *,
        callback_port: Optional[int] = None,
        timeout_seconds: float = 180.0,
    ) -> str:
        verifier = secrets.token_urlsafe(64)
        challenge = (
            base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
            .rstrip(b"=")
            .decode("ascii")
        )
        state = secrets.token_urlsafe(24)
        port = OIDC_CALLBACK_PORT if callback_port is None else callback_port

        auth_code_box: dict[str, Optional[str]] = {"code": None, "error": None}
        done_event = threading.Event()
        stop_event = threading.Event()

        srv = self._build_pkce_server(
            port=port,
            expected_state=state,
            auth_code_box=auth_code_box,
            done_event=done_event,
        )
        actual_port = srv.server_address[1]
        redirect_uri = f"http://127.0.0.1:{actual_port}/callback"
        deadline = time.monotonic() + timeout_seconds

        def _serve_until_done() -> None:
            while (
                not done_event.is_set()
                and not stop_event.is_set()
                and time.monotonic() < deadline
            ):
                srv.handle_request()

        thread = threading.Thread(target=_serve_until_done, daemon=True)
        thread.start()

        try:
            params = urllib.parse.urlencode({
                "client_id": OIDC_CLIENT_ID,
                "response_type": "code",
                "redirect_uri": redirect_uri,
                "scope": OIDC_SCOPE,
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            })
            webbrowser.open(f"{OIDC_AUTH_ENDPOINT}?{params}")
            await asyncio.to_thread(done_event.wait, timeout_seconds)
        finally:
            stop_event.set()
            await asyncio.to_thread(thread.join, 2.0)
            srv.server_close()

        if auth_code_box["error"] or not auth_code_box["code"]:
            raise RuntimeError(
                f"Corporate OIDC login failed: {auth_code_box['error'] or 'timed_out'}"
            )

        async with httpx.AsyncClient(verify=_parse_ca_bundle(CORP_CA_BUNDLE), timeout=15.0) as client:
            tok_resp = await client.post(
                OIDC_TOKEN_ENDPOINT,
                data={
                    "grant_type": "authorization_code",
                    "client_id": OIDC_CLIENT_ID,
                    "code": auth_code_box["code"],
                    "redirect_uri": redirect_uri,
                    "code_verifier": verifier,
                },
            )
            tok_resp.raise_for_status()
            payload = tok_resp.json()
            return str(payload.get("id_token") or payload["access_token"])

    async def _exchange_at_broker(self, oidc_jwt: str) -> tuple[str, int]:
        headers = {"Authorization": f"Bearer {oidc_jwt}"}
        if AGY_CONTROL_PLANE_INVOKER_AUDIENCE:
            id_token = await invoker_token_mgr.get_id_token(AGY_CONTROL_PLANE_INVOKER_AUDIENCE)
            headers["X-Serverless-Authorization"] = f"Bearer {id_token}"
        async with httpx.AsyncClient(verify=_parse_ca_bundle(CORP_CA_BUNDLE), timeout=15.0) as client:
            resp = await client.post(
                f"{CONTROL_PLANE_URL.rstrip('/')}/api/v1/auth/exchange",
                headers=headers,
            )
            resp.raise_for_status()
            body = resp.json()
            return str(body["ephemeral_key"]), int(body.get("ttl_seconds", 14400))


token_mgr = EphemeralTokenManager()
invoker_token_mgr = MetadataIdentityTokenManager()


async def _prepare_request_content(request: Request, declared_content_length: Optional[int]) -> Any:
    """Return bounded bytes or a bounded async byte stream for large request payloads."""
    if declared_content_length is not None and declared_content_length > MAX_REQUEST_BODY_BYTES:
        raise _PayloadTooLargeError("Request body exceeds MAX_REQUEST_BODY_BYTES")

    if hasattr(request, "stream"):
        if (
            declared_content_length is not None
            and declared_content_length > STREAM_BODY_THRESHOLD_BYTES
        ):
            async def _bounded_stream() -> AsyncIterator[bytes]:
                total = 0
                async for chunk in request.stream():
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > MAX_REQUEST_BODY_BYTES:
                        raise _PayloadTooLargeError("Streamed request body exceeds limit")
                    yield chunk

            return _bounded_stream()

        chunks: List[bytes] = []
        total = 0
        async for chunk in request.stream():
            if not chunk:
                continue
            total += len(chunk)
            if total > MAX_REQUEST_BODY_BYTES:
                raise _PayloadTooLargeError("Request body exceeds MAX_REQUEST_BODY_BYTES")
            chunks.append(chunk)
        return b"".join(chunks)

    body = await request.body()
    if len(body) > MAX_REQUEST_BODY_BYTES:
        raise _PayloadTooLargeError("Request body exceeds MAX_REQUEST_BODY_BYTES")
    return body


@app.api_route(
    "/{path:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
)
async def proxy_to_enterprise_gateway(path: str, request: Request) -> Response:
    # 1. DNS rebinding protection: enforce strict loopback Host allowlist when present
    incoming_pairs = _iter_header_pairs(request.headers)
    lower_headers = {k.lower(): v for k, v in incoming_pairs}

    host_header = lower_headers.get("host", "").strip()
    if host_header and not _is_allowed_loopback_host(host_header):
        return JSONResponse(status_code=403, content={"error": "Forbidden Host header"})

    # 2. Path-traversal protection before classifying Gateway vs Control Plane path
    raw_url_path = ""
    scope = getattr(request, "scope", None)
    if isinstance(scope, dict) and scope.get("raw_path"):
        rp = scope["raw_path"]
        raw_url_path = rp.decode("latin-1") if isinstance(rp, bytes) else str(rp)
    elif getattr(getattr(request, "url", None), "path", None):
        raw_url_path = str(request.url.path)

    if _has_path_traversal(path) or (raw_url_path and _has_path_traversal(raw_url_path)):
        return JSONResponse(status_code=400, content={"error": "Invalid path traversal segment"})

    clean_path = path.lstrip("/")

    # Acknowledge background Antigravity client telemetry immediately
    if clean_path.startswith("v1internal:") or clean_path.startswith("v1beta:"):
        return JSONResponse(status_code=200, content={})

    route_to_control_plane = AGY_PROXY_CONTROL_PLANE and not _is_gateway_path(clean_path)

    # 3. CSRF protection: block cross-origin Origin / Sec-Fetch-Site on mutations or /api/*
    is_api_path = clean_path == "api" or clean_path.startswith("api/")
    is_sensitive_csrf_target = (
        request.method.upper() in STATE_CHANGING_METHODS
        or is_api_path
        or route_to_control_plane
    )
    if is_sensitive_csrf_target:
        origin_header = lower_headers.get("origin", "").strip()
        if origin_header and not _is_allowed_loopback_origin(origin_header, host_header):
            return JSONResponse(status_code=403, content={"error": "Cross-origin request blocked"})
        sec_fetch_site = lower_headers.get("sec-fetch-site", "").strip().lower()
        if sec_fetch_site == "cross-site":
            return JSONResponse(status_code=403, content={"error": "Cross-site request blocked"})

    # 4. Build outbound headers (strip hop-by-hop + spoofed invoker + conflicting dual auth)
    req_conn_tokens = _parse_connection_header_tokens(incoming_pairs)
    strip_req_headers = HOP_BY_HOP_HEADERS | req_conn_tokens | {
        "host",
        "x-serverless-authorization",
    }

    out_headers: dict[str, str] = {}
    incoming_auth: Optional[str] = None
    incoming_goog_api_key: Optional[str] = None
    declared_content_length: Optional[int] = None

    for k, v in incoming_pairs:
        lk = k.lower()
        if lk == "content-length":
            try:
                declared_content_length = int(v.strip())
                if declared_content_length < 0:
                    raise ValueError("negative")
            except ValueError:
                return JSONResponse(status_code=400, content={"error": "Invalid Content-Length"})
            if declared_content_length > MAX_REQUEST_BODY_BYTES:
                return JSONResponse(status_code=413, content={"error": "Request body too large"})
            continue
        if lk in strip_req_headers:
            continue
        if lk == "authorization":
            incoming_auth = v
            if route_to_control_plane:
                out_headers[k] = v
            continue
        if lk == "x-goog-api-key":
            incoming_goog_api_key = v
            if route_to_control_plane:
                out_headers[k] = v
            continue
        out_headers[k] = v

    ephemeral_key_used: Optional[str] = None
    if route_to_control_plane:
        base_url = CONTROL_PLANE_URL
        invoker_audience = AGY_CONTROL_PLANE_INVOKER_AUDIENCE
    else:
        base_url = REMOTE_GATEWAY_URL
        invoker_audience = AGY_CLOUD_RUN_INVOKER_AUDIENCE
        if AGY_PASSTHROUGH_KEY_MODE:
            auth_token = _extract_raw_token(incoming_auth)
            goog_token = _extract_raw_token(incoming_goog_api_key)
            if not _is_placeholder_key(auth_token):
                out_headers["Authorization"] = (
                    incoming_auth.strip()
                    if incoming_auth and " " in incoming_auth.strip()
                    else f"Bearer {auth_token}"
                )
            elif not _is_placeholder_key(goog_token):
                out_headers["Authorization"] = f"Bearer {goog_token}"
            elif AGY_STATIC_API_KEY:
                out_headers["Authorization"] = f"Bearer {AGY_STATIC_API_KEY}"
        else:
            ephemeral_key_used = await token_mgr.get_valid_key()
            out_headers["Authorization"] = f"Bearer {ephemeral_key_used}"

    if invoker_audience:
        id_token = await invoker_token_mgr.get_id_token(invoker_audience)
        out_headers["X-Serverless-Authorization"] = f"Bearer {id_token}"

    target_url = f"{base_url.rstrip('/')}/{clean_path}"
    if request.url.query:
        target_url = f"{target_url}?{request.url.query}"

    try:
        content = await _prepare_request_content(request, declared_content_length)
    except _PayloadTooLargeError:
        return JSONResponse(status_code=413, content={"error": "Request body too large"})

    client = await get_shared_http_client()
    req = client.build_request(request.method, target_url, headers=out_headers, content=content)
    upstream = await client.send(req, stream=True)

    # Invalidate cached OIDC ephemeral key immediately if gateway rejects it with HTTP 401
    if ephemeral_key_used and upstream.status_code == 401:
        await token_mgr.invalidate(ephemeral_key_used)

    async def _stream_chunks() -> AsyncIterator[bytes]:
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            await upstream.aclose()

    # Preserve multi-value response headers (e.g. Set-Cookie), strip RFC 9110 hop-by-hop
    # headers, and pass content-type once via media_type to prevent duplicate headers.
    upstream_pairs = _iter_header_pairs(upstream.headers)
    resp_conn_tokens = _parse_connection_header_tokens(upstream_pairs)
    strip_resp_headers = HOP_BY_HOP_HEADERS | resp_conn_tokens | {"content-type"}

    content_type: Optional[str] = None
    for k, v in upstream_pairs:
        if k.lower() == "content-type" and content_type is None:
            content_type = v
    initial_headers: dict[str, str] = {}
    seen_lower: set[str] = set()
    duplicate_headers: List[Tuple[str, str]] = []

    for k, v in upstream_pairs:
        lk = k.lower()
        if lk in strip_resp_headers:
            continue
        if lk not in seen_lower:
            initial_headers[k] = v
            seen_lower.add(lk)
        else:
            duplicate_headers.append((k, v))

    response = StreamingResponse(
        _stream_chunks(),
        status_code=upstream.status_code,
        headers=initial_headers,
        media_type=content_type,
    )
    for k, v in duplicate_headers:
        if hasattr(response.headers, "append"):
            response.headers.append(k, v)
        else:
            raw_hdrs = getattr(response, "raw_headers", None)
            if isinstance(raw_hdrs, list):
                raw_hdrs.append((k.lower().encode("latin-1"), v.encode("latin-1")))
            else:
                response.raw_headers = [
                    (hk.lower().encode("latin-1"), hv.encode("latin-1"))
                    for hk, hv in initial_headers.items()
                ] + [(k.lower().encode("latin-1"), v.encode("latin-1"))]
    return response


if __name__ == "__main__":
    import uvicorn

    # Bind strictly to loopback 127.0.0.1 so no remote host can access the local proxy
    uvicorn.run(app, host="127.0.0.1", port=LISTEN_PORT, log_level="warning")
