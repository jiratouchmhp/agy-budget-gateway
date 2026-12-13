"""Phase 2 Local Loopback Authentication Helper for Google Antigravity (127.0.0.1:8787).

How it works:
1. MDM deploys admin_settings.phase2.json pinning gateway.url = http://127.0.0.1:8787.
2. When Antigravity sends a request, this lightweight daemon ensures a valid short-lived
   ephemeral gateway key (4h TTL, held ONLY in RAM — never written to disk), OR in
   AGY_PASSTHROUGH_KEY_MODE forwards the client's Phase 1 personal API key / static key.
3. If expired/missing (in OIDC mode), it runs OIDC Authorization Code + PKCE against
   Entra ID or Google Cloud Identity via the OS browser (enforcing corporate MFA &
   Conditional Access), then exchanges the OIDC JWT at the Control Plane Token Broker
   (/api/v1/auth/exchange).
4. Streams inference requests transparently to the central Enterprise Gateway with
   unbuffered Server-Sent Events (SSE) flushing, full attribution header preservation,
   and optional GCE Metadata Server OIDC ID tokens via X-Serverless-Authorization for
   zero-exception Cloud Run IAM invoker enforcement.
5. Optionally routes non-inference paths to CONTROL_PLANE_URL when
   AGY_PROXY_CONTROL_PLANE=true so Cloudtop Chrome can open the Admin UI over one tunnel.
6. Immediately acknowledges Antigravity /v1internal:* and /v1beta:* telemetry endpoints
   with 200 OK ({}).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import http.server
import os
import secrets
import threading
import time
import urllib.parse
import webbrowser
from typing import Any, Optional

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
CORP_CA_BUNDLE: bool | str = _parse_ca_bundle(os.getenv("AGY_CORP_CA_BUNDLE"))

AGY_PASSTHROUGH_KEY_MODE = _env_bool("AGY_PASSTHROUGH_KEY_MODE", False)
AGY_STATIC_API_KEY = os.getenv("AGY_STATIC_API_KEY", "").strip()
AGY_CLOUD_RUN_INVOKER_AUDIENCE = os.getenv("AGY_CLOUD_RUN_INVOKER_AUDIENCE", "").strip()
AGY_PROXY_CONTROL_PLANE = _env_bool("AGY_PROXY_CONTROL_PLANE", False)
AGY_CONTROL_PLANE_INVOKER_AUDIENCE = os.getenv("AGY_CONTROL_PLANE_INVOKER_AUDIENCE", "").strip()

METADATA_IDENTITY_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity"
)
INVOKER_TOKEN_TTL_SECONDS = 45 * 60  # Cache GCE OIDC identity tokens for 45 minutes
GATEWAY_PATH_PREFIXES = ("v1beta/", "v1beta1/", "v1/", "key/", "chat/", "models")

app = FastAPI(title="Antigravity Phase 2 Local Loopback SSO Helper")


def _is_gateway_path(path: str) -> bool:
    """Return True if path belongs to LiteLLM inference/key gateway endpoints."""
    clean = path.lstrip("/")
    return clean.startswith(GATEWAY_PATH_PREFIXES)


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

    async def _run_oidc_pkce_login(self) -> str:
        verifier = secrets.token_urlsafe(64)
        challenge = (
            base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
            .rstrip(b"=")
            .decode("ascii")
        )
        state = secrets.token_urlsafe(24)
        callback_port = 8788
        redirect_uri = f"http://127.0.0.1:{callback_port}/callback"

        auth_code_box = {"code": None, "error": None}
        done_event = threading.Event()

        class _CallbackHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                if qs.get("state", [None])[0] != state:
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

        srv = http.server.HTTPServer(("127.0.0.1", callback_port), _CallbackHandler)
        thread = threading.Thread(target=srv.handle_request, daemon=True)
        thread.start()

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

        await asyncio.to_thread(done_event.wait, 180)
        srv.server_close()

        if auth_code_box["error"] or not auth_code_box["code"]:
            raise RuntimeError(f"Corporate OIDC login failed: {auth_code_box['error']}")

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


@app.api_route(
    "/{path:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
)
async def proxy_to_enterprise_gateway(path: str, request: Request) -> Response:
    clean_path = path.lstrip("/")
    # Acknowledge background Antigravity client telemetry immediately
    if clean_path.startswith("v1internal:") or clean_path.startswith("v1beta:"):
        return JSONResponse(status_code=200, content={})

    route_to_control_plane = AGY_PROXY_CONTROL_PLANE and not _is_gateway_path(clean_path)

    # Preserve User-Agent, X-Goog-Api-Client, and custom MDM headers unchanged
    out_headers: dict[str, str] = {}
    incoming_auth: Optional[str] = None
    for k, v in request.headers.items():
        lk = k.lower()
        if lk in ("host", "content-length", "x-serverless-authorization"):
            continue
        if lk == "authorization":
            incoming_auth = v
            if route_to_control_plane:
                out_headers[k] = v
            continue
        out_headers[k] = v

    if route_to_control_plane:
        base_url = CONTROL_PLANE_URL
        invoker_audience = AGY_CONTROL_PLANE_INVOKER_AUDIENCE
    else:
        base_url = REMOTE_GATEWAY_URL
        invoker_audience = AGY_CLOUD_RUN_INVOKER_AUDIENCE
        if AGY_PASSTHROUGH_KEY_MODE:
            if incoming_auth and incoming_auth.strip():
                out_headers["Authorization"] = incoming_auth
            elif AGY_STATIC_API_KEY:
                out_headers["Authorization"] = f"Bearer {AGY_STATIC_API_KEY}"
        else:
            ephemeral_key = await token_mgr.get_valid_key()
            out_headers["Authorization"] = f"Bearer {ephemeral_key}"

    if invoker_audience:
        id_token = await invoker_token_mgr.get_id_token(invoker_audience)
        out_headers["X-Serverless-Authorization"] = f"Bearer {id_token}"

    target_url = f"{base_url.rstrip('/')}/{clean_path}"
    if request.url.query:
        target_url = f"{target_url}?{request.url.query}"
    body = await request.body()

    client = httpx.AsyncClient(
        verify=_parse_ca_bundle(CORP_CA_BUNDLE),
        timeout=httpx.Timeout(3600.0, connect=15.0),
    )
    try:
        req = client.build_request(request.method, target_url, headers=out_headers, content=body)
        upstream = await client.send(req, stream=True)
    except Exception:
        await client.aclose()
        raise

    async def _stream_chunks():
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    resp_headers = {
        k: v
        for k, v in upstream.headers.items()
        if k.lower() not in ("transfer-encoding", "content-encoding", "content-length")
    }
    return StreamingResponse(
        _stream_chunks(),
        status_code=upstream.status_code,
        headers=resp_headers,
        media_type=upstream.headers.get("content-type"),
    )


if __name__ == "__main__":
    import uvicorn

    # Bind strictly to loopback 127.0.0.1 so no remote host can access the local proxy
    uvicorn.run(app, host="127.0.0.1", port=8787, log_level="warning")
