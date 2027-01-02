"""
LiteLLM OSS Custom Auth Handler for Enterprise Workstation mTLS Certificates
and Zero-Exposure ES256 + RFC 9449 DPoP Broker Access Tokens (`agy_bt_...`).

Wired in `gateway/config.yaml` via:
  general_settings:
    custom_auth: custom_auth.user_api_key_auth
    custom_auth_settings:
      mode: "auto"

How it works (zero static API keys, zero Google login on developer laptops):
1. Corporate MDM Workstation mTLS (`mtls-workstation-managed`):
   GCP Application Load Balancer terminates mTLS against Certificate Manager
   `TrustConfig` (`REJECT_INVALID`), strips spoof headers, and injects
   `X-Client-Cert-*` + `X-AGY-LB-Edge-Secret`. This handler validates the edge
   secret and verified leaf SAN/DN email against Redis `agy:user_email:<email>`.
2. Zero-Exposure Broker / Citizen DPoP Auth (`agy_bt_<es256-jwt>` + `DPoP` header):
   Verifies short-lived ES256 device-bound access tokens against Control Plane
   JWKS (`agy:broker:jwks`, 60s cache + 1x cache-miss reload + optional
   `BROKER_JWKS_JSON` fallback), validates per-request RFC 9449 ES256 DPoP
   proof (`typ=dpop+jwt`, `cnf.jkt` RFC 7638 thumbprint match, `htm`, `htu` path,
   `ath`, `iat` +-120s, Redis `SET NX EX 300` anti-replay), checks instant Redis
   device revocation (`agy:revoked:device:<did>`), live user status/cohort expiry/
   velocity limits (`agy:user_id:<sub>`), managed tool switches
   (`agy:ops:settings.copilot_enabled`, `agy:ops:settings.claude_code_enabled`),
   and optional "approved tools only" enforcement
   (`agy:ops:settings.enforce_antigravity_client_only`).
3. Standard LiteLLM virtual keys (`sk-...`, e.g., Phase 1 testing when enabled,
   Phase 2 loopback keys, or Control Plane model probes) raise `ValueError`,
   telling LiteLLM `mode: "auto"` to fall back cleanly to built-in virtual key auth.
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import hashlib
import hmac
import inspect
import ipaddress
import json
import logging
import math
import os
import re
import sys
import tempfile
import time
import types
import weakref
from typing import Any, Dict, List, Mapping, Optional, Tuple
from urllib.parse import unquote, urlparse

logger = logging.getLogger("agy.gateway.custom_auth")

_structured_logger = logging.getLogger("agy.gateway.structured")
if not _structured_logger.handlers:
    _structured_handler = logging.StreamHandler(sys.stdout)
    _structured_handler.setFormatter(logging.Formatter("%(message)s"))
    _structured_logger.addHandler(_structured_handler)
    _structured_logger.setLevel(logging.INFO)
    _structured_logger.propagate = False


def _log_structured(severity: str, message: str, **fields: Any) -> None:
    """Emit a single-line JSON structured log matching `callbacks._log_structured`."""
    payload: Dict[str, Any] = {
        "severity": str(severity or "INFO").upper(),
        "message": message,
        "component": "agy-litellm-gateway",
    }
    for k, v in fields.items():
        if v is not None:
            payload[k] = v
    try:
        _structured_logger.info(json.dumps(payload, default=str, ensure_ascii=False))
    except Exception:
        pass

try:
    import redis.asyncio as aioredis
except ImportError:  # pragma: no cover
    aioredis = None  # type: ignore[assignment]

try:
    from cryptography import x509
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils
    from cryptography.x509.oid import ExtensionOID, NameOID
except ImportError:  # pragma: no cover
    x509 = None  # type: ignore[assignment]
    InvalidSignature = Exception  # type: ignore[assignment,misc]
    hashes = None  # type: ignore[assignment]
    ec = None  # type: ignore[assignment]
    asym_utils = None  # type: ignore[assignment]
    ExtensionOID = None  # type: ignore[assignment]
    NameOID = None  # type: ignore[assignment]

try:
    from litellm.proxy._types import ProxyException, UserAPIKeyAuth
except ImportError:  # pragma: no cover - local unit-test fallback outside LiteLLM image

    class ProxyException(Exception):  # type: ignore[no-redef]
        def __init__(
            self,
            message: str,
            type: str,
            param: Optional[str],
            code: int = 401,
            headers: Optional[Dict[str, str]] = None,
        ) -> None:
            super().__init__(message)
            self.message = message
            self.type = type
            self.param = param
            self.code = code
            self.headers = headers

    class UserAPIKeyAuth:  # type: ignore[no-redef]
        def __init__(
            self,
            api_key: Optional[str] = None,
            user_id: Optional[str] = None,
            team_id: Optional[str] = None,
            metadata: Optional[Dict[str, Any]] = None,
            **kwargs: Any,
        ) -> None:
            self.api_key = api_key
            self.user_id = user_id
            self.team_id = team_id
            self.metadata = metadata or {}
            for k, v in kwargs.items():
                setattr(self, k, v)


MTLS_SENTINEL_API_KEY = "mtls-workstation-managed"
BROKER_TOKEN_PREFIX = "agy_bt_"
WORKLOAD_TOKEN_TYP = "agy_workload_bt"
BROKER_TOKEN_ISSUER = "agy-control-plane"
BROKER_TOKEN_AUDIENCE = "agy-gateway"
BROKER_JWKS_REDIS_KEY = "agy:broker:jwks"

_SAFE_SA_ID_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,128}$")
_INTERNAL_PROXY_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)

DPOP_HEADER = "dpop"
DPOP_CLOCK_SKEW_SEC = 120
DPOP_JTI_TTL_SEC = 300
TOKEN_EXP_CLOCK_SKEW_SEC = 10
MAX_TOKEN_LIFETIME_SEC = 3600
MAX_IDENTITY_CACHE_ENTRIES = 4096

ANTIGRAVITY_ALLOWED_PATH_PREFIXES: Tuple[str, ...] = (
    "/v1beta/",
    "/v1beta1/",
    "/v1internal:",
    "/agy-otel/",
    "/v1/models",
    "/models",
)
ANTIGRAVITY_CLIENT_INDICATORS: Tuple[str, ...] = (
    "antigravity",
    "agy",
    "jetski",
    "google-genai",
    "gl-go",
)

CLIENT_SURFACE_HEADER = "x-agy-client-surface"
COPILOT_CLIENT_SURFACES: Tuple[str, ...] = ("copilot-vscode", "copilot-cli")
COPILOT_USER_AGENT_INDICATORS: Tuple[str, ...] = ("copilot-agent-runtime", "githubcopilot")
COPILOT_ALLOWED_PATHS: Tuple[str, ...] = (
    "/v1/chat/completions",
    "/chat/completions",
    "/v1/models",
    "/models",
)
CLAUDE_CODE_CLIENT_SURFACES: Tuple[str, ...] = (
    "claude-code",
    "claude-cli",
    "claude-code-cli",
    "claude-code-vscode",
)
CLAUDE_CODE_USER_AGENT_INDICATORS: Tuple[str, ...] = ("claude-code", "claude-cli")
CLAUDE_CODE_ALLOWED_PATHS: Tuple[str, ...] = (
    "/v1/messages",
    "/messages",
    "/v1/messages/count_tokens",
    "/messages/count_tokens",
    "/v1/models",
    "/models",
)
CODEX_CLIENT_SURFACES: Tuple[str, ...] = ("codex", "codex-cli", "codex-vscode")
CODEX_USER_AGENT_INDICATORS: Tuple[str, ...] = (
    "codex_cli_rs",
    "codex_vscode",
    "codex-vscode",
    "codex-cli",
    "openai-codex",
)
CODEX_ALLOWED_PATHS: Tuple[str, ...] = (
    "/v1/responses",
    "/responses",
    "/v1/models",
    "/models",
)

_TOOL_SWITCH_CONFIG: Dict[str, Dict[str, Any]] = {
    "copilot": {
        "surfaces": COPILOT_CLIENT_SURFACES,
        "ua_indicators": COPILOT_USER_AGENT_INDICATORS,
        "redis_field": "copilot_enabled",
        "default_when_absent": "legacy_not_strict",
        "allowed_paths": COPILOT_ALLOWED_PATHS,
        "error_code": "COPILOT_DISABLED",
        "message": "COPILOT_DISABLED: Your admin has turned off GitHub Copilot for company models.",
    },
    "claude_code": {
        "surfaces": CLAUDE_CODE_CLIENT_SURFACES,
        "ua_indicators": CLAUDE_CODE_USER_AGENT_INDICATORS,
        "redis_field": "claude_code_enabled",
        "default_when_absent": False,
        "allowed_paths": CLAUDE_CODE_ALLOWED_PATHS,
        "error_code": "CLAUDE_CODE_DISABLED",
        "message": "CLAUDE_CODE_DISABLED: Your admin has turned off Claude Code for company models.",
    },
    "codex": {
        "surfaces": CODEX_CLIENT_SURFACES,
        "ua_indicators": CODEX_USER_AGENT_INDICATORS,
        "redis_field": "codex_enabled",
        "default_when_absent": False,
        "allowed_paths": CODEX_ALLOWED_PATHS,
        "error_code": "CODEX_DISABLED",
        "message": "CODEX_DISABLED: Your admin has turned off Codex for company models.",
    },
}

EDGE_SECRET_HEADER = "x-agy-lb-edge-secret"
TEAM_OVERRIDE_HEADER = "x-agy-team-id"
CERT_PRESENT_HEADER = "x-client-cert-present"
CERT_VERIFIED_HEADER = "x-client-cert-chain-verified"
CERT_LEAF_HEADER = "x-client-cert-leaf"
CERT_SUBJECT_DN_HEADER = "x-client-cert-subject-dn"
CERT_URI_SANS_HEADER = "x-client-cert-uri-sans"
CERT_FINGERPRINT_HEADER = "x-client-cert-sha256-fingerprint"

_BASE64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_EMAIL_RE = re.compile(r"^[^\s@,;\"'<>]+@[^\s@,;\"'<>]+\.[^\s@,;\"'<>]+$")
_DN_ATTR_RE = re.compile(
    r"(?:^|[,/])\s*(emailAddress|E|CN)\s*=\s*([^,/]+)",
    re.IGNORECASE,
)

# Short in-process caches
_IDENTITY_CACHE_TTL_SEC = float(os.getenv("MTLS_IDENTITY_CACHE_TTL_SEC", "5"))
_JWKS_CACHE_TTL_SEC = float(os.getenv("BROKER_JWKS_CACHE_TTL_SEC", "60"))
_JWKS_REFRESH_COOLDOWN_SEC = max(1.0, float(os.getenv("BROKER_JWKS_REFRESH_COOLDOWN_SEC", "5")))
_OPS_SETTINGS_CACHE_TTL_SEC = float(os.getenv("BROKER_OPS_SETTINGS_CACHE_TTL_SEC", "15"))

# LiteLLM Proxy may load `custom_auth.py` via `importlib.util.spec_from_file_location`
# + `exec_module` outside `sys.modules["custom_auth"]`. Anchor all mutable caches, locks,
# cooldown timestamps, and the shared Redis client in `sys.__dict__` so every module
# instance in the worker process shares one connection pool and invalidation view.
_PROCESS_SHARED_STATE: Dict[str, Any] = sys.__dict__.setdefault(
    "_agy_custom_auth_shared_state",
    {},
)
_SHARED_SCALAR_SPECS: Dict[str, Tuple[str, Any]] = {
    "_jwks_cache": ("jwks_cache", None),
    "_enforce_client_cache": ("enforce_client_cache", None),
    "_broker_enabled_cache": ("broker_enabled_cache", None),
    "_copilot_enabled_cache": ("copilot_enabled_cache", None),
    "_copilot_cache_synced": ("copilot_cache_synced", None),
    "_redis_client": ("redis_client", None),
    "_temp_ca_path": ("temp_ca_path", None),
    "_jwks_last_force_refresh_mono": ("jwks_last_force_refresh_mono", None),
}
for _attr_name, (_state_key, _default_val) in _SHARED_SCALAR_SPECS.items():
    _PROCESS_SHARED_STATE.setdefault(_state_key, _default_val)
    globals().pop(_attr_name, None)

_identity_cache: Dict[str, Tuple[float, Optional[Dict[str, Any]]]] = _PROCESS_SHARED_STATE.setdefault(
    "identity_cache",
    {},
)
_tool_enabled_cache: Dict[str, Tuple[float, bool]] = _PROCESS_SHARED_STATE.setdefault(
    "tool_enabled_cache",
    {},
)
_redis_lock: asyncio.Lock = _PROCESS_SHARED_STATE.setdefault("redis_lock", asyncio.Lock())
_jwks_refresh_lock: asyncio.Lock = _PROCESS_SHARED_STATE.setdefault(
    "jwks_refresh_lock",
    asyncio.Lock(),
)
_MODULE_GLOBALS: List[Dict[str, Any]] = _PROCESS_SHARED_STATE.setdefault("module_globals", [])
_THIS_GLOBALS = globals()
if not any(g is _THIS_GLOBALS for g in _MODULE_GLOBALS):
    _MODULE_GLOBALS.append(_THIS_GLOBALS)


def _sync_shared_scalar_from_modules(attr_name: str, state_key: str) -> None:
    """Drain any direct attribute assignment made on an unhooked `exec_module` copy."""
    for mod_dict in _MODULE_GLOBALS:
        if attr_name in mod_dict:
            val = mod_dict.pop(attr_name)
            _PROCESS_SHARED_STATE[state_key] = val
            if state_key == "jwks_cache" and val is None:
                _PROCESS_SHARED_STATE["jwks_last_force_refresh_mono"] = None


def _get_shared_scalar(attr_name: str) -> Any:
    state_key, default_val = _SHARED_SCALAR_SPECS[attr_name]
    _sync_shared_scalar_from_modules(attr_name, state_key)
    return _PROCESS_SHARED_STATE.get(state_key, default_val)


def _set_shared_scalar(attr_name: str, value: Any) -> None:
    state_key, _ = _SHARED_SCALAR_SPECS[attr_name]
    for mod_dict in _MODULE_GLOBALS:
        mod_dict.pop(attr_name, None)
    _PROCESS_SHARED_STATE[state_key] = value
    if state_key == "jwks_cache" and value is None:
        _PROCESS_SHARED_STATE["jwks_last_force_refresh_mono"] = None


def _get_loop_lock(state_key: str, fallback_key: str) -> asyncio.Lock:
    """Return a shared `asyncio.Lock` scoped to the active event loop in `_PROCESS_SHARED_STATE`."""
    locks_map = _PROCESS_SHARED_STATE.setdefault(state_key, weakref.WeakKeyDictionary())
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return _PROCESS_SHARED_STATE.setdefault(fallback_key, asyncio.Lock())
    lock = locks_map.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        locks_map[loop] = lock
    return lock


def invalidate_caches() -> None:
    """Clear all process-shared identity, JWKS, cooldown, and ops-settings caches."""
    _identity_cache.clear()
    _tool_enabled_cache.clear()
    _set_shared_scalar("_jwks_cache", None)
    _set_shared_scalar("_jwks_last_force_refresh_mono", None)
    _set_shared_scalar("_enforce_client_cache", None)
    _set_shared_scalar("_broker_enabled_cache", None)
    _set_shared_scalar("_copilot_enabled_cache", None)
    _set_shared_scalar("_copilot_cache_synced", None)


def _reset_caches_for_tests(redis_override: Any = None) -> None:
    """Reset module caches (and optionally inject a mock async Redis client) for unit tests."""
    invalidate_caches()
    _set_shared_scalar("_redis_client", redis_override)


def _cleanup_temp_ca() -> None:
    """Remove any temporary inline Redis CA PEM file created by this module."""
    path = _get_shared_scalar("_temp_ca_path")
    _set_shared_scalar("_temp_ca_path", None)
    if path and os.path.isfile(path):
        try:
            os.unlink(path)
        except OSError:
            pass


async def shutdown() -> None:
    """Cleanly close the module Redis client and delete temporary CA files on shutdown."""
    client = _get_shared_scalar("_redis_client")
    _set_shared_scalar("_redis_client", None)
    if client is not None:
        close_fn = getattr(client, "aclose", None) or getattr(client, "close", None)
        if callable(close_fn):
            try:
                res = close_fn()
                if asyncio.iscoroutine(res):
                    await res
            except Exception:
                pass
    _cleanup_temp_ca()


_PROCESS_SHARED_STATE["invalidate_caches"] = invalidate_caches
_PROCESS_SHARED_STATE["reset_hook"] = invalidate_caches
_PROCESS_SHARED_STATE["shutdown"] = shutdown


def _hash_identifier(value: str, *, length: int = 24) -> str:
    """Return a deterministic lowercase SHA-256 hex digest prefix to prevent truncation collisions."""
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:length]


def _is_production_env() -> bool:
    """Return True when running on Cloud Run or with an explicit production environment flag."""
    if (os.getenv("K_SERVICE") or "").strip():
        return True
    for var in ("NODE_ENV", "ENV", "ENVIRONMENT"):
        if (os.getenv(var) or "").strip().lower() in ("prod", "production"):
            return True
    return False


def _allow_unconfigured_public_host() -> bool:
    return (os.getenv("AGY_ALLOW_UNCONFIGURED_PUBLIC_HOST") or "").strip().lower() == "true"


def _has_verified_edge_secret(headers: Mapping[str, str]) -> bool:
    expected = (os.getenv("MTLS_EDGE_SECRET") or "").strip()
    presented = str(headers.get(EDGE_SECRET_HEADER) or "")
    return bool(expected and presented and hmac.compare_digest(presented, expected))


def _is_explicit_false(val: Any) -> bool:
    """Return True when a Redis/JSON boolean flag is explicitly false (`False`, `'false'`, `'0'`, `0`)."""
    if val is False:
        return True
    if isinstance(val, (bytes, bytearray)):
        val = val.decode("utf-8", errors="replace")
    if isinstance(val, str):
        return val.strip().lower() in ("false", "0")
    if isinstance(val, int) and not isinstance(val, bool):
        return val == 0
    return False


def _decode_header_part(raw: Any) -> str:
    if isinstance(raw, (bytes, bytearray)):
        return raw.decode("latin-1")
    return str(raw)


def _normalize_headers(request: Any) -> Dict[str, str]:
    raw_headers = getattr(request, "headers", None)
    if raw_headers is None and isinstance(request, Mapping):
        raw_headers = request
    if raw_headers is None:
        return {}

    multi_items = getattr(raw_headers, "multi_items", None)
    if callable(multi_items):
        pairs = multi_items()
    elif isinstance(raw_headers, (list, tuple)):
        pairs = raw_headers
    else:
        pairs = raw_headers.items()

    out: Dict[str, str] = {}
    xff_parts: List[str] = []
    for raw_k, raw_v in pairs:
        name = _decode_header_part(raw_k).strip().lower()
        val = _decode_header_part(raw_v).strip()
        if not name:
            continue
        if name == "x-forwarded-for":
            if val:
                xff_parts.append(val)
            elif name not in out:
                out[name] = ""
            continue
        if name in out:
            continue
        out[name] = val

    if xff_parts:
        out["x-forwarded-for"] = ", ".join(xff_parts)

    # Also support header containers exposing `getlist` without `multi_items`.
    if not callable(multi_items):
        getlist = getattr(raw_headers, "getlist", None)
        if callable(getlist):
            listed = [
                _decode_header_part(v).strip()
                for v in getlist("x-forwarded-for")
                if _decode_header_part(v).strip()
            ]
            if listed:
                out["x-forwarded-for"] = ", ".join(listed)
    return out


def _is_valid_email(value: str) -> bool:
    return bool(value and _EMAIL_RE.match(value.strip()))


def parse_rfc9440_leaf_cert(raw_header: str) -> Tuple[Optional[str], Optional[str]]:
    """
    Parse GCP ALB `{client_cert_leaf}` (RFC 9440 `:BASE64_DER:`) or PEM certificate.
    Returns `(normalized_email, sha256_fingerprint_hex)`.
    """
    raw = (raw_header or "").strip()
    if not raw or x509 is None:
        return None, None

    try:
        if "BEGIN CERTIFICATE" in raw:
            cert = x509.load_pem_x509_certificate(raw.encode("utf-8"))
        else:
            b64_payload = raw[1:-1] if (raw.startswith(":") and raw.endswith(":") and len(raw) > 2) else raw
            b64_payload = b64_payload.strip()
            # Tolerate missing trailing padding
            pad = (-len(b64_payload)) % 4
            der_bytes = base64.b64decode(b64_payload + ("=" * pad))
            cert = x509.load_der_x509_certificate(der_bytes)
    except Exception as exc:
        logger.warning("Failed to parse X-Client-Cert-Leaf certificate: %s", exc)
        return None, None

    fingerprint: Optional[str] = None
    if hashes is not None:
        try:
            fingerprint = cert.fingerprint(hashes.SHA256()).hex()
        except Exception:
            fingerprint = hashlib.sha256(raw.encode("utf-8")).hexdigest()

    # 1. SAN RFC822Name (standard corporate ADCS / Jamf / Intune / SCEP email SAN)
    try:
        san_ext = cert.extensions.get_extension_for_oid(ExtensionOID.SUBJECT_ALTERNATIVE_NAME)
        san_val = san_ext.value
        for email_candidate in san_val.get_values_for_type(x509.RFC822Name):
            cleaned = str(email_candidate).strip().lower()
            if _is_valid_email(cleaned):
                return cleaned, fingerprint
        # 2. SAN UniformResourceIdentifier (`mailto:alice@corp.com`)
        for uri in san_val.get_values_for_type(x509.UniformResourceIdentifier):
            uri_s = str(uri).strip()
            if uri_s.lower().startswith("mailto:"):
                cleaned = uri_s[7:].strip().lower()
                if _is_valid_email(cleaned):
                    return cleaned, fingerprint
    except Exception:
        pass

    # 3. Subject emailAddress OID
    try:
        for attr in cert.subject.get_attributes_for_oid(NameOID.EMAIL_ADDRESS):
            cleaned = str(attr.value).strip().lower()
            if _is_valid_email(cleaned):
                return cleaned, fingerprint
    except Exception:
        pass

    # 4. Subject Common Name (only if CN is an email address)
    try:
        for attr in cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME):
            cleaned = str(attr.value).strip().lower()
            if _is_valid_email(cleaned):
                return cleaned, fingerprint
    except Exception:
        pass

    return None, fingerprint


def extract_email_from_dn_and_uris(subject_dn: str, uri_sans: str) -> Optional[str]:
    """Fallback corporate email extractor from GCP ALB `{client_cert_uri_sans}` and `{client_cert_subject_dn}`."""
    if uri_sans:
        for token in uri_sans.split(","):
            t = token.strip()
            if t.lower().startswith("mailto:"):
                candidate = t[7:].strip().lower()
                if _is_valid_email(candidate):
                    return candidate

    if subject_dn:
        cn_fallback: Optional[str] = None
        for match in _DN_ATTR_RE.finditer(subject_dn):
            attr_name = match.group(1).lower()
            val = match.group(2).strip().strip('"').lower()
            if not _is_valid_email(val):
                continue
            if attr_name in ("emailaddress", "e"):
                return val
            if attr_name == "cn" and cn_fallback is None:
                cn_fallback = val
        if cn_fallback:
            return cn_fallback

    return None


def _resolve_redis_ca_cert_path() -> Optional[str]:
    ca_path = (os.getenv("REDIS_CA_CERT_PATH") or os.getenv("REDIS_SSL_CA_CERTS") or "").strip()
    if ca_path:
        return ca_path
    inline_ca = (os.getenv("REDIS_CA_CERT") or "").strip()
    if not inline_ca:
        return None
    cached_ca_path = _get_shared_scalar("_temp_ca_path")
    if cached_ca_path and os.path.isfile(cached_ca_path):
        return cached_ca_path
    pem_text = inline_ca.replace("\\r\\n", "\n").replace("\\n", "\n")
    if not pem_text.endswith("\n"):
        pem_text += "\n"
    fd, tmp_path = tempfile.mkstemp(prefix="agy-mtls-redis-ca-", suffix=".pem")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(pem_text)
    os.chmod(tmp_path, 0o600)
    _set_shared_scalar("_temp_ca_path", tmp_path)
    return tmp_path


async def _get_redis() -> Any:
    client = _get_shared_scalar("_redis_client")
    if client is not None:
        return client
    async with _get_loop_lock("redis_locks", "redis_lock"):
        client = _get_shared_scalar("_redis_client")
        if client is not None:
            return client
        if aioredis is None:
            raise RuntimeError("redis.asyncio package is not installed")
        host = os.getenv("REDIS_HOST", "127.0.0.1")
        port = int(os.getenv("REDIS_PORT", "6379"))
        password = os.getenv("REDIS_PASSWORD") or None
        use_ssl = os.getenv("REDIS_SSL", "true").lower() == "true"
        kwargs: Dict[str, Any] = {
            "host": host,
            "port": port,
            "password": password,
            "ssl": use_ssl,
            "protocol": 2,
            "decode_responses": True,
            "socket_connect_timeout": 2,
            "socket_timeout": 2,
        }
        if use_ssl:
            ca_path = _resolve_redis_ca_cert_path()
            if ca_path:
                kwargs["ssl_ca_certs"] = ca_path
                kwargs["ssl_cert_reqs"] = "required"
        client = aioredis.Redis(**kwargs)
        _set_shared_scalar("_redis_client", client)
        return client


async def _lookup_redis_user_json(redis_key: str) -> Optional[Dict[str, Any]]:
    now = time.monotonic()
    cached = _identity_cache.get(redis_key)
    if cached is not None and (now - cached[0]) < _IDENTITY_CACHE_TTL_SEC:
        # Promote entry for LRU eviction ordering
        _identity_cache.pop(redis_key, None)
        _identity_cache[redis_key] = cached
        return cached[1]

    r = await _get_redis()
    raw = await r.get(redis_key)
    record: Optional[Dict[str, Any]] = None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str) and raw.strip():
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            record = parsed
    elif isinstance(raw, dict):
        record = raw

    if redis_key in _identity_cache:
        _identity_cache.pop(redis_key, None)
    elif len(_identity_cache) >= MAX_IDENTITY_CACHE_ENTRIES:
        overflow = len(_identity_cache) - MAX_IDENTITY_CACHE_ENTRIES + 1
        for stale_key in list(_identity_cache.keys())[:overflow]:
            _identity_cache.pop(stale_key, None)
    _identity_cache[redis_key] = (now, record)
    return record


async def _lookup_user_by_email(email: str) -> Optional[Dict[str, Any]]:
    return await _lookup_redis_user_json(f"agy:user_email:{email}")


async def _lookup_user_by_id(user_id: str) -> Optional[Dict[str, Any]]:
    return await _lookup_redis_user_json(f"agy:user_id:{user_id}")


def _opt_positive_int(val: Any) -> Optional[int]:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = int(val)
        return n if n > 0 else None
    except (TypeError, ValueError):
        return None


def _parse_string_list_any(raw: Any) -> Optional[List[str]]:
    """Parse an optional string list (list, JSON string array, or comma-separated string).

    Returns None when unset/null, or a deduplicated list of non-empty strings.
    """
    if raw is None:
        return None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    parsed: Any = raw
    if isinstance(raw, str):
        trimmed = raw.strip()
        if not trimmed or trimmed.lower() in ("null", "none"):
            return None
        if trimmed.startswith("["):
            try:
                parsed = json.loads(trimmed)
            except Exception:
                return None
        else:
            parsed = [part.strip() for part in trimmed.split(",") if part.strip()]
    if not isinstance(parsed, list):
        return None
    out: List[str] = []
    for item in parsed:
        s = str(item or "").strip()
        if s and s not in out:
            out.append(s)
    return out


def _parse_team_bu_map(raw: Any) -> Dict[str, str]:
    """Parse optional `team_bu_map` (`{team_id: bu_id}`) from a Redis user record."""
    if raw is None:
        return {}
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    parsed: Any = raw
    if isinstance(raw, str):
        trimmed = raw.strip()
        if not trimmed or trimmed.lower() in ("null", "none", "{}"):
            return {}
        try:
            parsed = json.loads(trimmed)
        except Exception:
            return {}
    if not isinstance(parsed, Mapping):
        return {}
    out: Dict[str, str] = {}
    for k, v in parsed.items():
        tk = str(k or "").strip()
        bv = str(v or "").strip()
        if tk and bv:
            out[tk] = bv
    return out


def _resolve_active_team_and_bu(
    record: Mapping[str, Any],
    headers: Mapping[str, str],
    primary_team_id: str,
    primary_bu_id: str,
) -> Tuple[str, str, List[str], Dict[str, str]]:
    """Validate optional `X-AGY-Team-Id` against `[primary_team_id, *secondary_team_ids]`.

    Returns `(effective_team_id, effective_bu_id, secondary_team_ids, team_bu_map)`.
    Never modifies `user_id` so personal daily/monthly caps remain unified per person.
    """
    raw_sec = _parse_string_list_any(
        record.get("secondary_team_ids")
        if record.get("secondary_team_ids") is not None
        else record.get("secondary_team_ids_json")
    )
    secondary_team_ids = [t for t in (raw_sec or []) if t and t != primary_team_id]
    team_bu_map = _parse_team_bu_map(
        record.get("team_bu_map")
        if record.get("team_bu_map") is not None
        else record.get("team_bu_map_json")
    )
    authorized_teams = [primary_team_id] + secondary_team_ids

    requested_team = str(headers.get(TEAM_OVERRIDE_HEADER) or "").strip()
    if requested_team:
        if requested_team not in authorized_teams:
            raise ProxyException(
                message=(
                    f"TEAM_MEMBERSHIP_REQUIRED: User is not an authorized member of "
                    f"team '{requested_team}'."
                ),
                type="auth_error",
                param=TEAM_OVERRIDE_HEADER,
                code=403,
            )
        effective_team_id = requested_team
        effective_bu_id = team_bu_map.get(requested_team) or primary_bu_id
    else:
        effective_team_id = primary_team_id
        effective_bu_id = primary_bu_id

    return effective_team_id, effective_bu_id, secondary_team_ids, team_bu_map


async def _check_team_not_revoked_in_redis(r: Any, team_id: str, *, param: str) -> None:
    """Reject calls targeting a deactivated/revoked team."""
    if not team_id or r is None:
        return
    try:
        revoked_team = await r.get(f"agy:revoked:team:{team_id}")
    except Exception as exc:
        logger.exception("Redis team revocation lookup failed for team '%s': %s", team_id, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc
    if isinstance(revoked_team, bytes):
        revoked_team = revoked_team.decode("utf-8", errors="replace")
    if revoked_team is not None and str(revoked_team).strip().lower() not in ("", "0", "false"):
        raise ProxyException(
            message=f"TEAM_INACTIVE: Team '{team_id}' has been deactivated.",
            type="auth_error",
            param=param,
            code=403,
        )


def _decode_redis_text(raw: Any) -> str:
    if raw is None:
        return ""
    if isinstance(raw, bytes):
        return raw.decode("utf-8", errors="replace")
    return str(raw)


def _get_mapping_field(mapping: Mapping[Any, Any], field: str) -> Any:
    if field in mapping:
        return mapping[field]
    encoded = field.encode("utf-8")
    if encoded in mapping:
        return mapping[encoded]
    return None


def _evaluate_team_policy_denial(
    team_id: str,
    team_pol: Any,
    now: float,
) -> Optional[Tuple[str, str]]:
    """Return `(error_code, message)` when `agy:policy:team:<teamId>` is inactive or expired."""
    if not isinstance(team_pol, Mapping) or not team_pol:
        return None
    raw_ta = _decode_redis_text(_get_mapping_field(team_pol, "team_active")).strip().lower()
    raw_ts = _decode_redis_text(_get_mapping_field(team_pol, "status")).strip().lower()
    if raw_ta in ("false", "0") or raw_ts in ("inactive", "suspended", "disabled"):
        return ("TEAM_INACTIVE", f"TEAM_INACTIVE: Team '{team_id}' is inactive.")
    raw_team_exp = _decode_redis_text(_get_mapping_field(team_pol, "cohort_expires_at")).strip()
    if not raw_team_exp:
        raw_team_exp = _decode_redis_text(_get_mapping_field(team_pol, "expires_at")).strip()
    if raw_team_exp:
        parsed_team_exp = _parse_cohort_expiry_epoch(raw_team_exp)
        if parsed_team_exp is None or parsed_team_exp <= now:
            return (
                "COHORT_EXPIRED",
                f"COHORT_EXPIRED: Team '{team_id}' cohort access period has expired.",
            )
    return None


async def _check_team_policy_not_expired(
    r: Any,
    team_id: str,
    *,
    param: str,
    now: Optional[float] = None,
) -> None:
    """Reject calls targeting a team marked inactive or expired in `agy:policy:team:<teamId>`.

    Missing or empty optional hashes are allowed (matching workload SA auth) so minimal
    stubs or not-yet-synced caches do not falsely reject active teams.
    """
    if not team_id or r is None:
        return
    hgetall_fn = getattr(r, "hgetall", None)
    if not callable(hgetall_fn):
        return
    try:
        team_pol = await hgetall_fn(f"agy:policy:team:{team_id}")
    except Exception as exc:
        logger.exception("Redis team policy lookup failed for team '%s': %s", team_id, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc
    denial = _evaluate_team_policy_denial(team_id, team_pol, time.time() if now is None else now)
    if denial is not None:
        _, message = denial
        raise ProxyException(
            message=message,
            type="auth_error",
            param=param,
            code=403,
        )


def _is_numeric_timestamp(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def _validate_broker_token_timestamps(
    tok_payload: Mapping[str, Any],
    now: float,
    *,
    label: str,
) -> Tuple[float, float]:
    """Validate required `iat`/`exp`, lifetime bounds, future `iat`, and optional `nbf`."""
    iat = tok_payload.get("iat")
    exp = tok_payload.get("exp")
    if not _is_numeric_timestamp(iat) or not _is_numeric_timestamp(exp):
        raise ProxyException(
            message=f"{label} missing valid iat/exp timestamps.",
            type="auth_error",
            param="authorization",
            code=401,
        )
    iat_f = float(iat)
    exp_f = float(exp)
    if now > exp_f + TOKEN_EXP_CLOCK_SKEW_SEC:
        raise ProxyException(
            message=f"{label} has expired.",
            type="auth_error",
            param="authorization",
            code=401,
        )
    if exp_f <= iat_f or (exp_f - iat_f) > MAX_TOKEN_LIFETIME_SEC:
        raise ProxyException(
            message=f"{label} lifetime exceeds maximum allowed duration.",
            type="auth_error",
            param="authorization",
            code=401,
        )
    if iat_f > now + TOKEN_EXP_CLOCK_SKEW_SEC:
        raise ProxyException(
            message=f"{label} iat timestamp is in the future.",
            type="auth_error",
            param="authorization",
            code=401,
        )
    if "nbf" in tok_payload and tok_payload.get("nbf") is not None:
        nbf = tok_payload.get("nbf")
        if not _is_numeric_timestamp(nbf):
            raise ProxyException(
                message=f"{label} contains invalid nbf timestamp.",
                type="auth_error",
                param="authorization",
                code=401,
            )
        if float(nbf) > now + TOKEN_EXP_CLOCK_SKEW_SEC:
            raise ProxyException(
                message=f"{label} is not yet valid (nbf).",
                type="auth_error",
                param="authorization",
                code=401,
            )
    return iat_f, exp_f


def _parse_cohort_expiry_epoch(raw: Any) -> Optional[float]:
    """Parse unix seconds, unix ms, or ISO-8601 string into unix epoch seconds."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        v = float(raw)
        if v <= 0:
            return None
        return v / 1000.0 if v > 1e12 else v
    s = str(raw).strip()
    if not s:
        return None
    try:
        v = float(s)
        if v <= 0:
            return None
        return v / 1000.0 if v > 1e12 else v
    except ValueError:
        pass
    try:
        parsed_dt = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        if parsed_dt.tzinfo is None:
            parsed_dt = parsed_dt.replace(tzinfo=dt.timezone.utc)
        return parsed_dt.timestamp()
    except ValueError:
        return None


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    if not isinstance(segment, str) or not segment or not _BASE64URL_RE.match(segment):
        raise ValueError("Invalid base64url segment")
    pad = (-len(segment)) % 4
    return base64.urlsafe_b64decode(segment + ("=" * pad))


def validate_p256_public_jwk(raw: Any) -> Tuple[Dict[str, str], Any]:
    """
    Validate an EC P-256 public JWK (strictly rejecting private parameter `d`)
    and construct its `cryptography` `EllipticCurvePublicKey`.
    """
    if ec is None or hashes is None or asym_utils is None:
        raise RuntimeError("cryptography package is required for ES256 DPoP verification")
    if not isinstance(raw, Mapping):
        raise ValueError("JWK must be a JSON object")
    if "d" in raw and raw.get("d") is not None:
        raise ValueError("Private key parameter 'd' is forbidden in public JWK")
    if raw.get("kty") != "EC" or raw.get("crv") != "P-256":
        raise ValueError("JWK must use kty='EC' and crv='P-256'")
    x = raw.get("x")
    y = raw.get("y")
    if not isinstance(x, str) or not isinstance(y, str):
        raise ValueError("JWK x and y coordinates must be base64url strings")
    x_bytes = _b64url_decode(x)
    y_bytes = _b64url_decode(y)
    if len(x_bytes) != 32 or len(y_bytes) != 32:
        raise ValueError("P-256 JWK x and y coordinates must decode to exactly 32 bytes")
    x_int = int.from_bytes(x_bytes, "big")
    y_int = int.from_bytes(y_bytes, "big")
    pub_key = ec.EllipticCurvePublicNumbers(x_int, y_int, ec.SECP256R1()).public_key()
    return {"kty": "EC", "crv": "P-256", "x": x, "y": y}, pub_key


def compute_jwk_thumbprint(jwk: Mapping[str, Any]) -> str:
    """
    Compute RFC 7638 SHA-256 JWK thumbprint for a P-256 EC public key:
      base64url(SHA-256('{"crv":"P-256","kty":"EC","x":"<x>","y":"<y>"}'))
    """
    normalized, _ = validate_p256_public_jwk(jwk)
    canonical = json.dumps(
        {
            "crv": normalized["crv"],
            "kty": normalized["kty"],
            "x": normalized["x"],
            "y": normalized["y"],
        },
        separators=(",", ":"),
    )
    return _b64url_encode(hashlib.sha256(canonical.encode("utf-8")).digest())


def _parse_jws_parts(compact_jws: str) -> Tuple[str, str, bytes, Dict[str, Any], Dict[str, Any]]:
    if not isinstance(compact_jws, str) or not compact_jws.strip():
        raise ValueError("Empty JWS")
    parts = compact_jws.strip().split(".")
    if len(parts) != 3 or any(not p for p in parts):
        raise ValueError("JWS must have exactly 3 dot-separated segments")
    header_b64, payload_b64, sig_b64 = parts
    header_bytes = _b64url_decode(header_b64)
    payload_bytes = _b64url_decode(payload_b64)
    sig_bytes = _b64url_decode(sig_b64)
    header = json.loads(header_bytes.decode("utf-8"))
    payload = json.loads(payload_bytes.decode("utf-8"))
    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise ValueError("JWS header and payload must be JSON objects")
    return header_b64, payload_b64, sig_bytes, header, payload


def verify_es256_jws(compact_jws: str, public_key: Any) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Verify an ES256 compact JWS using pure `cryptography` (converting IEEE P1363
    64-byte `r || s` signature to ASN.1 DER via `encode_dss_signature`).
    """
    if ec is None or hashes is None or asym_utils is None:
        raise RuntimeError("cryptography package is required for ES256 JWS verification")
    header_b64, payload_b64, sig_bytes, header, payload = _parse_jws_parts(compact_jws)
    if header.get("alg") != "ES256":
        raise ValueError("JWS alg must be ES256")
    if len(sig_bytes) != 64:
        raise ValueError("ES256 signature must be exactly 64 bytes (IEEE P1363 r||s)")
    r = int.from_bytes(sig_bytes[:32], "big")
    s = int.from_bytes(sig_bytes[32:], "big")
    if r <= 0 or s <= 0:
        raise ValueError("Invalid ES256 signature components")
    der_sig = asym_utils.encode_dss_signature(r, s)
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    try:
        public_key.verify(der_sig, signing_input, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature as exc:
        raise ValueError("ES256 signature verification failed") from exc
    return header, payload


def _parse_jwks_payload(raw_jwks: Any) -> Dict[str, Any]:
    if isinstance(raw_jwks, bytes):
        raw_jwks = raw_jwks.decode("utf-8", errors="replace")
    if isinstance(raw_jwks, str):
        parsed = json.loads(raw_jwks)
    elif isinstance(raw_jwks, Mapping):
        parsed = dict(raw_jwks)
    else:
        return {}

    keys_list = parsed.get("keys") if isinstance(parsed, Mapping) else None
    if not isinstance(keys_list, list):
        return {}

    keys_by_kid: Dict[str, Any] = {}
    for entry in keys_list:
        if not isinstance(entry, Mapping):
            continue
        kid = entry.get("kid")
        if not isinstance(kid, str) or not kid.strip():
            continue
        alg = entry.get("alg")
        if alg is not None and alg != "" and alg != "ES256":
            continue
        use = entry.get("use")
        if use is not None and use != "" and use != "sig":
            continue
        try:
            _, pub_key = validate_p256_public_jwk(entry)
            keys_by_kid[kid.strip()] = pub_key
        except Exception as exc:
            logger.warning("Skipping invalid JWKS entry for kid '%s': %s", kid, exc)
    return keys_by_kid


async def _fetch_broker_jwks_http_fallback() -> Optional[str]:
    """Fail-safe HTTP(S) JWKS fallback to Control Plane if Redis `agy:broker:jwks` is missing."""
    if not (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip():
        return None
    try:
        import otel_ingest  # type: ignore[import-not-found]

        relay = getattr(otel_ingest, "_default_broker_relay", None)
        fetcher = getattr(relay, "fetch_broker_jwks_json", None)
        if callable(fetcher):
            return await fetcher()
    except Exception as exc:
        logger.warning("Broker HTTP JWKS fallback failed: %s", exc)
    return None


async def _load_broker_jwks(
    *,
    force_refresh: bool = False,
    missing_kid: Optional[str] = None,
) -> Dict[str, Any]:
    """Fetch and cache Control Plane ES256 public JWKS with single-flight lock and refresh cooldown."""
    now_mono = time.monotonic()
    cached = _get_shared_scalar("_jwks_cache")
    if (
        not force_refresh
        and cached is not None
        and (now_mono - cached[0]) < _JWKS_CACHE_TTL_SEC
    ):
        return cached[1]

    async with _get_loop_lock("jwks_locks", "jwks_refresh_lock"):
        now_mono = time.monotonic()
        cached = _get_shared_scalar("_jwks_cache")
        if not force_refresh:
            if cached is not None and (now_mono - cached[0]) < _JWKS_CACHE_TTL_SEC:
                return cached[1]
        else:
            if missing_kid and cached is not None and missing_kid in cached[1]:
                return cached[1]
            last_force = _get_shared_scalar("_jwks_last_force_refresh_mono")
            if (
                cached is not None
                and last_force is not None
                and (now_mono - float(last_force)) < _JWKS_REFRESH_COOLDOWN_SEC
            ):
                return cached[1]

        env_jwks = (os.getenv("BROKER_JWKS_JSON") or "").strip()
        raw_jwks: Any = None
        redis_err: Optional[Exception] = None
        try:
            try:
                r = await _get_redis()
                raw_jwks = await r.get(BROKER_JWKS_REDIS_KEY)
            except Exception as exc:
                redis_err = exc

            if raw_jwks is None or (isinstance(raw_jwks, (str, bytes)) and not raw_jwks.strip()):
                if env_jwks:
                    raw_jwks = env_jwks
                else:
                    http_jwks = await _fetch_broker_jwks_http_fallback()
                    if http_jwks:
                        raw_jwks = http_jwks
                    elif redis_err is not None:
                        logger.exception(
                            "Redis JWKS lookup failed (%s): %s", BROKER_JWKS_REDIS_KEY, redis_err
                        )
                        raise ProxyException(
                            message="Broker JWKS store is temporarily unavailable (fail-closed).",
                            type="service_unavailable",
                            param=None,
                            code=503,
                        ) from redis_err
        finally:
            if force_refresh:
                _set_shared_scalar("_jwks_last_force_refresh_mono", time.monotonic())

        keys_by_kid: Dict[str, Any] = {}
        if raw_jwks is not None:
            try:
                keys_by_kid = _parse_jwks_payload(raw_jwks)
            except Exception as exc:
                logger.warning("Failed to parse broker JWKS payload: %s", exc)
                keys_by_kid = {}

        _set_shared_scalar("_jwks_cache", (time.monotonic(), keys_by_kid))
        return keys_by_kid


async def _get_broker_signing_key(kid: str) -> Any:
    """Resolve ES256 public key for `kid`, with single-flight cooldown-guarded reload on miss."""
    keys_by_kid = await _load_broker_jwks(force_refresh=False)
    pub_key = keys_by_kid.get(kid)
    if pub_key is not None:
        return pub_key
    # Single-flight 1x cache-miss reload for seamless Control Plane key rotation,
    # rate-limited by `_JWKS_REFRESH_COOLDOWN_SEC` against unknown-kid refresh storms.
    keys_by_kid = await _load_broker_jwks(force_refresh=True, missing_kid=kid)
    return keys_by_kid.get(kid)


def _normalize_url_path(path: str) -> str:
    cleaned = (path or "").strip()
    if not cleaned:
        return "/"
    if not cleaned.startswith("/"):
        cleaned = "/" + cleaned
    return cleaned.rstrip("/") if len(cleaned) > 1 else cleaned


def _extract_request_path(request: Any) -> Optional[str]:
    scope = getattr(request, "scope", None)
    if isinstance(scope, Mapping):
        orig_path = scope.get("_agy_original_path")
        if isinstance(orig_path, str) and orig_path.strip():
            return _normalize_url_path(orig_path)
    raw_url = getattr(request, "url", None)
    if raw_url is not None:
        path_attr = getattr(raw_url, "path", None)
        if isinstance(path_attr, str) and path_attr.strip():
            return _normalize_url_path(path_attr)
        raw_str = str(raw_url).strip()
        if raw_str:
            return _normalize_url_path(urlparse(raw_str).path)
    raw_path = getattr(request, "path", None)
    if isinstance(raw_path, str) and raw_path.strip():
        return _normalize_url_path(urlparse(raw_path.strip()).path)
    if isinstance(scope, Mapping):
        scope_path = scope.get("path")
        if isinstance(scope_path, str) and scope_path.strip():
            return _normalize_url_path(scope_path)
    return None


async def _is_strict_antigravity_client_enforced(r: Any) -> bool:
    """Read `agy:ops:settings.enforce_antigravity_client_only` from Redis (15s TTL cache, fail-closed)."""
    now_mono = time.monotonic()
    cached = _get_shared_scalar("_enforce_client_cache")
    if cached is not None and (now_mono - cached[0]) < _OPS_SETTINGS_CACHE_TTL_SEC:
        return cached[1]

    enforced = False
    if hasattr(r, "hget"):
        try:
            raw_val = await r.hget("agy:ops:settings", "enforce_antigravity_client_only")
            if isinstance(raw_val, bytes):
                raw_val = raw_val.decode("utf-8", errors="replace")
            enforced = str(raw_val or "").strip().lower() == "true"
        except Exception as exc:
            logger.exception(
                "Failed to read agy:ops:settings.enforce_antigravity_client_only (fail-closed): %s",
                exc,
            )
            raise ProxyException(
                message="Enterprise policy store is temporarily unavailable (fail-closed).",
                type="service_unavailable",
                param=None,
                code=503,
            ) from exc

    _set_shared_scalar("_enforce_client_cache", (now_mono, enforced))
    return enforced


async def _is_zero_exposure_broker_enabled(r: Any) -> bool:
    """Read `agy:ops:settings.zero_exposure_broker_enabled` from Redis (15s TTL cache, fail-closed)."""
    now_mono = time.monotonic()
    cached = _get_shared_scalar("_broker_enabled_cache")
    if cached is not None and (now_mono - cached[0]) < _OPS_SETTINGS_CACHE_TTL_SEC:
        return cached[1]

    enabled = True
    if hasattr(r, "hget"):
        try:
            raw_val = await r.hget("agy:ops:settings", "zero_exposure_broker_enabled")
            if isinstance(raw_val, bytes):
                raw_val = raw_val.decode("utf-8", errors="replace")
            cleaned = str(raw_val or "").strip().lower()
            if cleaned in ("false", "0", "no", "off"):
                enabled = False
        except Exception as exc:
            logger.exception(
                "Failed to read agy:ops:settings.zero_exposure_broker_enabled (fail-closed): %s",
                exc,
            )
            raise ProxyException(
                message="Enterprise policy store is temporarily unavailable (fail-closed).",
                type="service_unavailable",
                param=None,
                code=503,
            ) from exc

    _set_shared_scalar("_broker_enabled_cache", (now_mono, enabled))
    return enabled


def _safe_client_surface_for_log(
    headers: Optional[Mapping[str, str]],
    tool_id: Optional[str] = None,
) -> str:
    """Return a bounded, sanitized client surface identifier for SIEM policy logs."""
    if headers:
        for k, v in headers.items():
            if str(k).lower() == CLIENT_SURFACE_HEADER:
                raw_surface = str(v or "").strip().lower()
                if raw_surface:
                    cleaned = re.sub(r"[^a-z0-9._-]", "-", raw_surface)[:48]
                    if cleaned:
                        return cleaned
                break
    if tool_id == "claude_code":
        return "claude-code"
    if tool_id == "copilot":
        return "copilot"
    if tool_id == "codex":
        return "codex"
    return "unknown"


def _safe_path_for_log(path: Optional[str]) -> str:
    """Strip query strings and control characters before logging a request path."""
    if not path:
        return ""
    cleaned = str(path).split("?", 1)[0]
    cleaned = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", cleaned)
    return cleaned[:256]


def _safe_actor_id_for_log(value: Optional[str]) -> Optional[str]:
    """Return a bounded, control-char-free actor identifier for SIEM policy logs."""
    if value is None:
        return None
    cleaned = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", str(value)).strip()
    return cleaned[:128] or None


def _safe_request_id_for_log(headers: Optional[Mapping[str, str]]) -> Optional[str]:
    """Extract and sanitize `x-request-id` / `x-agy-request-id` for SIEM policy logs."""
    if not headers:
        return None
    lower_headers = {str(k).lower(): v for k, v in headers.items()}
    for hdr_name in ("x-request-id", "x-agy-request-id"):
        raw = lower_headers.get(hdr_name)
        if raw is not None:
            cleaned = re.sub(r"[^A-Za-z0-9._:-]", "", str(raw).strip())[:128]
            if cleaned:
                return cleaned
    return None


async def _is_tool_enabled(r: Any, tool_id: str) -> bool:
    """Read a managed tool switch from `agy:ops:settings` (15s TTL cache, fail-closed 503)."""
    cfg = _TOOL_SWITCH_CONFIG.get(tool_id)
    if cfg is None:
        return False

    now_mono = time.monotonic()
    if tool_id == "copilot":
        t_cached = _tool_enabled_cache.get("copilot")
        c_cached = _get_shared_scalar("_copilot_enabled_cache")
        synced = _get_shared_scalar("_copilot_cache_synced")
        t_changed = t_cached != synced
        c_changed = c_cached != synced
        if t_changed and not c_changed:
            cached = t_cached
        elif c_changed and not t_changed:
            cached = c_cached
        elif t_cached is None or c_cached is None:
            cached = t_cached if t_changed else (c_cached if c_changed else None)
        else:
            cached = t_cached if t_cached[0] >= c_cached[0] else c_cached
        if cached is None:
            _tool_enabled_cache.pop("copilot", None)
        else:
            _tool_enabled_cache["copilot"] = cached
        _set_shared_scalar("_copilot_enabled_cache", cached)
        _set_shared_scalar("_copilot_cache_synced", cached)
    else:
        cached = _tool_enabled_cache.get(tool_id)

    if cached is not None and (now_mono - cached[0]) < _OPS_SETTINGS_CACHE_TTL_SEC:
        return cached[1]

    redis_field = str(cfg["redis_field"])
    default_spec = cfg["default_when_absent"]
    enabled = True if default_spec == "legacy_not_strict" else bool(default_spec)
    if hasattr(r, "hget"):
        try:
            raw_val = await r.hget("agy:ops:settings", redis_field)
            if isinstance(raw_val, bytes):
                raw_val = raw_val.decode("utf-8", errors="replace")
            cleaned = str(raw_val or "").strip().lower()
            if cleaned:
                if default_spec is False:
                    enabled = cleaned in ("true", "1", "yes", "on")
                else:
                    enabled = cleaned not in ("false", "0", "no", "off")
            elif default_spec == "legacy_not_strict":
                enabled = not await _is_strict_antigravity_client_enforced(r)
            else:
                enabled = bool(default_spec)
        except ProxyException:
            raise
        except Exception as exc:
            logger.exception(
                "Failed to read agy:ops:settings.%s (fail-closed): %s",
                redis_field,
                exc,
            )
            raise ProxyException(
                message="Enterprise policy store is temporarily unavailable (fail-closed).",
                type="service_unavailable",
                param=None,
                code=503,
            ) from exc

    entry = (now_mono, enabled)
    _tool_enabled_cache[tool_id] = entry
    if tool_id == "copilot":
        _set_shared_scalar("_copilot_enabled_cache", entry)
        _set_shared_scalar("_copilot_cache_synced", entry)
    return enabled


async def _is_copilot_enabled(r: Any) -> bool:
    """Read `agy:ops:settings.copilot_enabled` from Redis (15s TTL cache, fail-closed).

    A console from before this switch leaves it out. Then Copilot is on, but not while that console
    lets only Antigravity in.
    """
    return await _is_tool_enabled(r, "copilot")


def _detect_all_managed_tools(headers: Mapping[str, str]) -> List[str]:
    """Return every distinct managed tool signaled by `X-AGY-Client-Surface` or `User-Agent`."""
    surface = ""
    user_agent = ""
    for k, v in headers.items():
        kl = str(k).lower()
        if kl == CLIENT_SURFACE_HEADER:
            surface = str(v or "").strip().lower()
        elif kl == "user-agent":
            user_agent = str(v or "").lower()
    detected: List[str] = []
    if surface:
        for tool_id, cfg in _TOOL_SWITCH_CONFIG.items():
            if surface in cfg["surfaces"] and tool_id not in detected:
                detected.append(tool_id)
    if user_agent:
        for tool_id, cfg in _TOOL_SWITCH_CONFIG.items():
            if any(ind in user_agent for ind in cfg["ua_indicators"]) and tool_id not in detected:
                detected.append(tool_id)
    return detected


def _detect_managed_tool(headers: Mapping[str, str]) -> Optional[str]:
    """Identify a managed third-party tool (`copilot`, `claude_code`, or `codex`) by header or User-Agent."""
    detected = _detect_all_managed_tools(headers)
    return detected[0] if detected else None


def _is_copilot_request(headers: Mapping[str, str]) -> bool:
    """True when the request says it comes from GitHub Copilot, by header or by user agent."""
    return _detect_managed_tool(headers) == "copilot"


async def _refuse_disabled_tool(
    r: Any,
    tool_id: str,
    headers: Optional[Mapping[str, str]] = None,
    path: Optional[str] = None,
    *,
    user_id: Optional[str] = None,
    device_id: Optional[str] = None,
    sa_id: Optional[str] = None,
) -> None:
    """Raise HTTP 403 and emit a structured policy_rejection log when a managed tool is disabled."""
    cfg = _TOOL_SWITCH_CONFIG.get(tool_id)
    if cfg is None:
        return
    if not await _is_tool_enabled(r, tool_id):
        error_code = str(cfg["error_code"])
        _log_structured(
            "WARNING",
            f"Blocked disabled managed tool '{tool_id}'",
            agy_siem_event="policy_rejection",
            http_status=403,
            error_code=error_code,
            client_surface=_safe_client_surface_for_log(headers, tool_id=tool_id),
            path=_safe_path_for_log(path),
            user_id=_safe_actor_id_for_log(user_id),
            device_id=_safe_actor_id_for_log(device_id),
            sa_id=_safe_actor_id_for_log(sa_id),
            request_id=_safe_request_id_for_log(headers),
        )
        raise ProxyException(
            message=str(cfg["message"]),
            type="auth_error",
            param=CLIENT_SURFACE_HEADER,
            code=403,
        )


async def _refuse_copilot_when_switched_off(
    r: Any,
    headers: Optional[Mapping[str, str]] = None,
    path: Optional[str] = None,
    *,
    user_id: Optional[str] = None,
    device_id: Optional[str] = None,
    sa_id: Optional[str] = None,
) -> None:
    await _refuse_disabled_tool(
        r,
        "copilot",
        headers=headers,
        path=path,
        user_id=user_id,
        device_id=device_id,
        sa_id=sa_id,
    )


def _normalize_scheme_and_netloc(scheme: str, netloc: str) -> Tuple[str, str]:
    s = (scheme or "").strip().lower()
    nl = (netloc or "").strip().lower()
    if s == "https" and nl.endswith(":443"):
        nl = nl[:-4]
    elif s == "http" and nl.endswith(":80"):
        nl = nl[:-3]
    return s, nl


def _is_loopback_netloc(netloc: str) -> bool:
    host = (netloc or "").strip().lower()
    if host.startswith("["):
        end = host.find("]")
        host = host[1:end] if end > 1 else host
    elif ":" in host:
        host = host.rsplit(":", 1)[0]
    return host in ("localhost", "127.0.0.1", "::1", "0.0.0.0")


def _validate_dpop_htu_origin(
    parsed_htu: Any,
    request: Any,
    headers: Mapping[str, str],
) -> None:
    """Validate RFC 9449 `htu` scheme, host (`netloc`), and absence of query/fragment."""
    if parsed_htu.query or parsed_htu.fragment:
        raise ProxyException(
            message="DPoP htu must not include query parameters or fragments.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    htu_scheme, htu_netloc = _normalize_scheme_and_netloc(parsed_htu.scheme, parsed_htu.netloc)
    is_prod = _is_production_env()
    public_host_env = (os.getenv("GATEWAY_PUBLIC_HOST") or "").strip()
    if public_host_env:
        candidate = public_host_env if "://" in public_host_env else f"https://{public_host_env}"
        parsed_pub = urlparse(candidate)
        exp_scheme, exp_netloc = _normalize_scheme_and_netloc(
            parsed_pub.scheme or "https", parsed_pub.netloc
        )
        if is_prod and (exp_scheme != "https" or htu_scheme != "https"):
            logger.error(
                "Rejected DPoP htu with non-HTTPS scheme in production (expected=%s, got=%s).",
                exp_scheme,
                htu_scheme,
            )
            raise ProxyException(
                message="DPoP htu must use https scheme in production.",
                type="auth_error",
                param="dpop",
                code=401,
            )
        if not exp_netloc or htu_netloc != exp_netloc or htu_scheme != exp_scheme:
            raise ProxyException(
                message="DPoP htu scheme or host does not match GATEWAY_PUBLIC_HOST.",
                type="auth_error",
                param="dpop",
                code=401,
            )
        return

    if is_prod and not _allow_unconfigured_public_host():
        logger.error(
            "GATEWAY_PUBLIC_HOST is unset in production; rejecting DPoP request (fail-closed). "
            "Configure GATEWAY_PUBLIC_HOST (or set AGY_ALLOW_UNCONFIGURED_PUBLIC_HOST=true only "
            "for controlled non-production overrides)."
        )
        raise ProxyException(
            message="Gateway public host is not configured for DPoP validation (fail-closed).",
            type="service_unavailable",
            param="dpop",
            code=503,
        )

    if is_prod and htu_scheme != "https":
        raise ProxyException(
            message="DPoP htu must use https scheme in production.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    # Ignore untrusted leftmost `X-Forwarded-Host` (GFE passes client-supplied values through).
    # In production, never trust `X-Forwarded-Host`; outside production, only honor it when
    # authenticated by the load balancer's `MTLS_EDGE_SECRET`.
    xfh = ""
    if not is_prod and _has_verified_edge_secret(headers):
        xfh_parts = [p.strip() for p in str(headers.get("x-forwarded-host") or "").split(",") if p.strip()]
        if xfh_parts:
            xfh = xfh_parts[-1]
    host_hdr = str(headers.get("host") or "").strip()
    req_host = xfh or host_hdr
    xfp = str(headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()

    raw_url = getattr(request, "url", None)
    url_scheme = ""
    url_netloc = ""
    if raw_url is not None:
        raw_url_str = str(raw_url).strip()
        if raw_url_str and "://" in raw_url_str:
            parsed_req_url = urlparse(raw_url_str)
            url_scheme, url_netloc = _normalize_scheme_and_netloc(
                parsed_req_url.scheme, parsed_req_url.netloc
            )

    if req_host:
        exp_scheme = xfp if xfp in ("http", "https") else (
            url_scheme if (url_scheme in ("http", "https") and not _is_loopback_netloc(url_netloc)) else htu_scheme
        )
        norm_exp_scheme, norm_exp_netloc = _normalize_scheme_and_netloc(exp_scheme, req_host)
        if htu_netloc != norm_exp_netloc:
            raise ProxyException(
                message="DPoP htu host does not match request Host/X-Forwarded-Host.",
                type="auth_error",
                param="dpop",
                code=401,
            )
        if xfp in ("http", "https") and htu_scheme != xfp:
            raise ProxyException(
                message="DPoP htu scheme does not match X-Forwarded-Proto.",
                type="auth_error",
                param="dpop",
                code=401,
            )
        if (
            not xfp
            and url_scheme in ("http", "https")
            and not _is_loopback_netloc(url_netloc)
            and htu_scheme != norm_exp_scheme
        ):
            raise ProxyException(
                message="DPoP htu scheme does not match request URL scheme.",
                type="auth_error",
                param="dpop",
                code=401,
            )
        return

    if is_prod and not req_host and (not url_netloc or _is_loopback_netloc(url_netloc)):
        raise ProxyException(
            message="DPoP htu host cannot be verified in production without Host header.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    if url_netloc and not _is_loopback_netloc(url_netloc):
        if htu_netloc != url_netloc or htu_scheme != url_scheme:
            raise ProxyException(
                message="DPoP htu scheme or host does not match request URL.",
                type="auth_error",
                param="dpop",
                code=401,
            )
    elif xfp in ("http", "https") and htu_scheme != xfp:
        raise ProxyException(
            message="DPoP htu scheme does not match X-Forwarded-Proto.",
            type="auth_error",
            param="dpop",
            code=401,
        )


async def _check_user_revoked_in_redis(
    r: Any,
    user_id: str,
    *,
    param: str,
    email: Optional[str] = None,
) -> None:
    """Check `agy:revoked:user:<userId>` directly in Redis, bypassing the 5s `_identity_cache`."""
    uid = str(user_id or "").strip()
    if not uid:
        return
    try:
        revoked_val = await r.get(f"agy:revoked:user:{uid}")
    except Exception as exc:
        logger.exception("Redis user revocation lookup failed for user '%s': %s", uid, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc
    if isinstance(revoked_val, bytes):
        revoked_val = revoked_val.decode("utf-8", errors="replace")
    if revoked_val is not None and str(revoked_val).strip().lower() not in ("", "0", "false"):
        _identity_cache.pop(f"agy:user_id:{uid}", None)
        if email:
            _identity_cache.pop(f"agy:user_email:{email.strip().lower()}", None)
        raise ProxyException(
            message="USER_REVOKED: This user account has been revoked.",
            type="auth_error",
            param=param,
            code=401,
        )


async def _check_device_revoked_in_redis(r: Any, device_id: str) -> None:
    """Check `agy:revoked:device:<did>` directly in Redis (fail-closed)."""
    did = str(device_id or "").strip()
    if not did:
        return
    try:
        revoked_val = await r.get(f"agy:revoked:device:{did}")
    except Exception as exc:
        logger.exception("Redis device revocation lookup failed for device '%s': %s", _hash_identifier(did), exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc
    if isinstance(revoked_val, bytes):
        revoked_val = revoked_val.decode("utf-8", errors="replace")
    if revoked_val is not None and str(revoked_val).strip().lower() not in ("", "0", "false"):
        raise ProxyException(
            message="DEVICE_REVOKED: This enrolled device has been revoked.",
            type="auth_error",
            param="authorization",
            code=401,
        )


async def _check_cert_revoked_in_redis(r: Any, fingerprints: List[Optional[str]]) -> None:
    """Check `agy:revoked:cert:<fingerprint>` directly in Redis (fail-closed)."""
    seen: List[str] = []
    for raw_fp in fingerprints:
        norm = str(raw_fp or "").strip().replace(":", "").lower()
        if norm and norm not in seen:
            seen.append(norm)
    for norm_fp in seen:
        try:
            revoked_val = await r.get(f"agy:revoked:cert:{norm_fp}")
        except Exception as exc:
            logger.exception(
                "Redis cert revocation lookup failed for cert '%s': %s",
                _hash_identifier(norm_fp),
                exc,
            )
            raise ProxyException(
                message="Enterprise identity directory is temporarily unavailable (fail-closed).",
                type="service_unavailable",
                param=None,
                code=503,
            ) from exc
        if isinstance(revoked_val, bytes):
            revoked_val = revoked_val.decode("utf-8", errors="replace")
        if revoked_val is not None and str(revoked_val).strip().lower() not in ("", "0", "false"):
            raise ProxyException(
                message="CERT_REVOKED: This workstation client certificate has been revoked.",
                type="auth_error",
                param="client_certificate",
                code=401,
            )


def _clean_policy_path(effective_path: Optional[str]) -> Optional[str]:
    if not isinstance(effective_path, str):
        return None
    cleaned = effective_path.split("?", 1)[0].strip()
    if not cleaned:
        return ""
    if len(cleaned) > 1:
        cleaned = cleaned.rstrip("/")
    if "//" in cleaned or ".." in cleaned.split("/") or "\\" in cleaned:
        return None
    decoded = unquote(cleaned)
    if "//" in decoded or ".." in decoded.split("/") or "\\" in decoded:
        return None
    return cleaned


def _is_antigravity_allowed_path(clean_path: str) -> bool:
    for prefix in ANTIGRAVITY_ALLOWED_PATH_PREFIXES:
        if prefix in ("/v1/models", "/models"):
            if clean_path == prefix or clean_path.startswith(prefix + "/"):
                return True
        elif clean_path.startswith(prefix):
            return True
    return False


def _normalize_token_tool_id(raw_tool_id: Any) -> Optional[str]:
    """Normalize an optional broker JWT `tool_id` claim; fail closed on invalid/unknown values."""
    if raw_tool_id is None:
        return None
    if not isinstance(raw_tool_id, str):
        raise ProxyException(
            message="TOKEN_TOOL_MISMATCH: Broker token contains an invalid tool_id claim.",
            type="auth_error",
            param="authorization",
            code=403,
        )
    cleaned = raw_tool_id.strip().lower()
    if not cleaned:
        raise ProxyException(
            message="TOKEN_TOOL_MISMATCH: Broker token tool_id claim must not be empty.",
            type="auth_error",
            param="authorization",
            code=403,
        )
    if cleaned in _TOOL_SWITCH_CONFIG:
        return cleaned
    for tool_id, cfg in _TOOL_SWITCH_CONFIG.items():
        if cleaned == tool_id.replace("_", "-") or cleaned in cfg["surfaces"]:
            return tool_id
    if cleaned in ("antigravity", "agy", "jetski"):
        return "antigravity"
    raise ProxyException(
        message="TOKEN_TOOL_MISMATCH: Broker token tool_id is not recognized.",
        type="auth_error",
        param="authorization",
        code=403,
    )


def _is_master_api_key(candidate: str) -> bool:
    cleaned = (candidate or "").strip()
    if cleaned.lower().startswith("bearer "):
        cleaned = cleaned[7:].strip()
    if not cleaned:
        return False
    master_key = (os.getenv("LITELLM_MASTER_KEY") or "").strip()
    if not master_key:
        proxy_server = sys.modules.get("litellm.proxy.proxy_server")
        if proxy_server is not None:
            master_key = str(getattr(proxy_server, "master_key", "") or "").strip()
    if not master_key:
        return False
    return hmac.compare_digest(cleaned.encode("utf-8"), master_key.encode("utf-8"))


def _raise_policy_rejection(
    *,
    error_code: str,
    message: str,
    log_message: str,
    param: str,
    headers: Mapping[str, str],
    clean_path: Optional[str],
    tool_id: Optional[str] = None,
    user_id: Optional[str] = None,
    device_id: Optional[str] = None,
    sa_id: Optional[str] = None,
) -> None:
    _log_structured(
        "WARNING",
        log_message,
        agy_siem_event="policy_rejection",
        http_status=403,
        error_code=error_code,
        client_surface=_safe_client_surface_for_log(headers, tool_id=tool_id),
        path=_safe_path_for_log(clean_path),
        user_id=_safe_actor_id_for_log(user_id),
        device_id=_safe_actor_id_for_log(device_id),
        sa_id=_safe_actor_id_for_log(sa_id),
        request_id=_safe_request_id_for_log(headers),
    )
    raise ProxyException(
        message=message,
        type="auth_error",
        param=param,
        code=403,
    )


async def _enforce_managed_tool_policy(
    r: Any,
    headers: Mapping[str, str],
    clean_path: Optional[str],
    *,
    user_id: Optional[str] = None,
    device_id: Optional[str] = None,
    sa_id: Optional[str] = None,
    token_tool_id: Optional[str] = None,
) -> Optional[str]:
    """Enforce managed tool switches, header consistency, `allowed_paths`, and optional `tool_id` binding."""
    detected_tools = _detect_all_managed_tools(headers)
    for tool_id in detected_tools:
        await _refuse_disabled_tool(
            r,
            tool_id,
            headers=headers,
            path=clean_path,
            user_id=user_id,
            device_id=device_id,
            sa_id=sa_id,
        )

    if len(detected_tools) > 1:
        _raise_policy_rejection(
            error_code="CLIENT_TOOL_MISMATCH",
            message="CLIENT_TOOL_MISMATCH: Conflicting client tool identifiers in request headers.",
            log_message="Blocked request with conflicting managed tool signals",
            param=CLIENT_SURFACE_HEADER,
            headers=headers,
            clean_path=clean_path,
            tool_id=detected_tools[0],
            user_id=user_id,
            device_id=device_id,
            sa_id=sa_id,
        )

    managed_tool = detected_tools[0] if detected_tools else None
    is_otel_path = bool(clean_path and clean_path.startswith("/agy-otel/"))

    if token_tool_id is not None:
        if token_tool_id in _TOOL_SWITCH_CONFIG and token_tool_id not in detected_tools:
            await _refuse_disabled_tool(
                r,
                token_tool_id,
                headers=headers,
                path=clean_path,
                user_id=user_id,
                device_id=device_id,
                sa_id=sa_id,
            )
        surface = ""
        user_agent = ""
        for k, v in headers.items():
            kl = str(k).lower()
            if kl == CLIENT_SURFACE_HEADER:
                surface = str(v or "").strip().lower()
            elif kl == "user-agent":
                user_agent = str(v or "").lower()

        if token_tool_id == "antigravity":
            surface_ok = (
                not surface
                or surface in ("desktop", "vscode", "cli", "hub", "acp")
                or any(ind in surface for ind in ANTIGRAVITY_CLIENT_INDICATORS)
            )
            path_ok = clean_path is not None and _is_antigravity_allowed_path(clean_path)
            if managed_tool is not None or not surface_ok or not path_ok:
                _raise_policy_rejection(
                    error_code="TOKEN_TOOL_MISMATCH",
                    message="TOKEN_TOOL_MISMATCH: Broker token is bound to Antigravity and cannot be used for this tool or endpoint.",
                    log_message="Blocked broker token tool_id mismatch (antigravity)",
                    param="authorization",
                    headers=headers,
                    clean_path=clean_path,
                    tool_id=managed_tool or token_tool_id,
                    user_id=user_id,
                    device_id=device_id,
                    sa_id=sa_id,
                )
        else:
            cfg = _TOOL_SWITCH_CONFIG[token_tool_id]
            allowed_surfaces = set(cfg["surfaces"]) | {
                token_tool_id,
                token_tool_id.replace("_", "-"),
            }
            surface_ok = not surface or surface in allowed_surfaces
            ua_claims_agy = managed_tool is None and any(
                ind in user_agent for ind in ANTIGRAVITY_CLIENT_INDICATORS
            )
            path_ok = is_otel_path or (clean_path is not None and clean_path in cfg["allowed_paths"])
            if (
                (managed_tool is not None and managed_tool != token_tool_id)
                or not surface_ok
                or ua_claims_agy
                or not path_ok
            ):
                _raise_policy_rejection(
                    error_code="TOKEN_TOOL_MISMATCH",
                    message=f"TOKEN_TOOL_MISMATCH: Broker token is bound to '{token_tool_id}' and cannot be used for this tool or endpoint.",
                    log_message=f"Blocked broker token tool_id mismatch ({token_tool_id})",
                    param="authorization",
                    headers=headers,
                    clean_path=clean_path,
                    tool_id=managed_tool or token_tool_id,
                    user_id=user_id,
                    device_id=device_id,
                    sa_id=sa_id,
                )

    if managed_tool is not None and not is_otel_path:
        if clean_path is None or clean_path not in _TOOL_SWITCH_CONFIG[managed_tool]["allowed_paths"]:
            _raise_policy_rejection(
                error_code="NON_ANTIGRAVITY_CLIENT_BLOCKED",
                message="NON_ANTIGRAVITY_CLIENT_BLOCKED: Only approved tools can use this gateway.",
                log_message="Blocked unapproved client or disallowed client path",
                param="user-agent",
                headers=headers,
                clean_path=clean_path,
                tool_id=managed_tool,
                user_id=user_id,
                device_id=device_id,
                sa_id=sa_id,
            )

    return managed_tool


async def _enforce_antigravity_client_policy(
    r: Any,
    headers: Dict[str, str],
    effective_path: Optional[str],
    *,
    user_id: Optional[str] = None,
    device_id: Optional[str] = None,
    sa_id: Optional[str] = None,
    token_tool_id: Optional[str] = None,
) -> None:
    """
    Enforce managed tool switches, `allowed_paths`, header consistency, optional `tool_id` binding,
    and "approved tools only" consistently across DPoP, mTLS, and delegated virtual keys.

    - Managed tool switch (`copilot_enabled`, `claude_code_enabled`, `codex_enabled`) off: refused in every mode.
    - Detected managed tool `allowed_paths` and conflicting surface/UA signals: enforced in every mode.
    - `agy:ops:settings.enforce_antigravity_client_only` on: only Antigravity may call the gateway,
      plus enabled managed tools on their configured `allowed_paths` (`COPILOT_ALLOWED_PATHS`,
      `CLAUDE_CODE_ALLOWED_PATHS`, `CODEX_ALLOWED_PATHS`), failing closed when `clean_path is None`.
    """
    clean_path = _clean_policy_path(effective_path)
    managed_tool = await _enforce_managed_tool_policy(
        r,
        headers,
        clean_path,
        user_id=user_id,
        device_id=device_id,
        sa_id=sa_id,
        token_tool_id=token_tool_id,
    )
    if not await _is_strict_antigravity_client_enforced(r):
        return
    # Strongly authenticated OTLP telemetry ingestion (`/agy-otel/*`) is exempt from User-Agent
    # rejection because standard OpenTelemetry HTTP exporters emit SDK-default User-Agents while
    # full DPoP/mTLS/CI auth, revocation, cohort, and rate-limit checks remain enforced.
    if clean_path is not None and clean_path.startswith("/agy-otel/"):
        return
    if managed_tool is not None and clean_path in _TOOL_SWITCH_CONFIG[managed_tool]["allowed_paths"]:
        return
    path_allowed = False if clean_path is None else _is_antigravity_allowed_path(clean_path)
    client_signal = (
        f"{headers.get('user-agent', '')} {headers.get('x-goog-api-client', '')}"
    ).lower()
    client_allowed = managed_tool is None and any(
        ind in client_signal for ind in ANTIGRAVITY_CLIENT_INDICATORS
    )
    if not path_allowed or not client_allowed:
        _raise_policy_rejection(
            error_code="NON_ANTIGRAVITY_CLIENT_BLOCKED",
            message="NON_ANTIGRAVITY_CLIENT_BLOCKED: Only approved tools can use this gateway.",
            log_message="Blocked unapproved client or disallowed client path",
            param="user-agent",
            headers=headers,
            clean_path=clean_path,
            tool_id=managed_tool,
            user_id=user_id,
            device_id=device_id,
            sa_id=sa_id,
        )


_EXEMPT_INTERNAL_VK_AUTH_PHASES = frozenset({"eval_runner", "model_preflight"})


def _is_truthy_metadata_flag(raw: Any) -> bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, int):
        return raw == 1
    if isinstance(raw, str):
        return raw.strip().lower() in ("true", "1")
    return False


async def _is_verified_internal_service_vk(raw_token: str) -> bool:
    """Return True only when `raw_token` resolves to an active, unexpired LiteLLM virtual key
    whose server-side metadata marks it as `eval_runner` or `model_preflight`.

    Never inspects spoofable request headers (such as `X-AGY-Client-Surface`).
    Fails closed (`False`) whenever LiteLLM key metadata cannot be verified.
    """
    candidate = str(raw_token or "").strip()
    if candidate.lower().startswith("bearer "):
        candidate = candidate[7:].strip()
    if not candidate:
        return False
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    if proxy_server is None:
        return False
    prisma_client = getattr(proxy_server, "prisma_client", None)
    user_api_key_cache = getattr(proxy_server, "user_api_key_cache", None)
    if prisma_client is None and user_api_key_cache is None:
        return False
    proxy_logging_obj = getattr(proxy_server, "proxy_logging_obj", None)
    hashed = hashlib.sha256(candidate.encode("utf-8")).hexdigest()
    try:
        from litellm.proxy.auth.auth_checks import get_key_object  # type: ignore[import-not-found]

        sig = inspect.signature(get_key_object)
        call_kwargs: Dict[str, Any] = {
            "hashed_token": hashed,
            "prisma_client": prisma_client,
            "user_api_key_cache": user_api_key_cache,
            "parent_otel_span": None,
            "proxy_logging_obj": proxy_logging_obj,
        }
        filtered = {k: v for k, v in call_kwargs.items() if k in sig.parameters}
        key_obj = get_key_object(**filtered)
        if inspect.isawaitable(key_obj):
            key_obj = await key_obj
    except Exception:
        return False
    if key_obj is None:
        return False
    is_map = isinstance(key_obj, Mapping)
    blocked = key_obj.get("blocked") if is_map else getattr(key_obj, "blocked", None)
    if _is_truthy_metadata_flag(blocked):
        return False
    expires = key_obj.get("expires") if is_map else getattr(key_obj, "expires", None)
    if expires is not None:
        exp_dt: Optional[dt.datetime] = None
        if isinstance(expires, dt.datetime):
            exp_dt = expires if expires.tzinfo else expires.replace(tzinfo=dt.timezone.utc)
        elif isinstance(expires, str):
            exp_str = expires.strip()
            if exp_str:
                try:
                    parsed_exp = dt.datetime.fromisoformat(exp_str.replace("Z", "+00:00"))
                    exp_dt = parsed_exp if parsed_exp.tzinfo else parsed_exp.replace(tzinfo=dt.timezone.utc)
                except ValueError:
                    return False
        else:
            return False
        if exp_dt is not None and exp_dt <= dt.datetime.now(dt.timezone.utc):
            return False
    meta = (key_obj.get("metadata") if is_map else getattr(key_obj, "metadata", None)) or {}
    auth_phase = (
        str(meta.get("auth_phase") or "").strip().lower()
        if isinstance(meta, Mapping)
        else ""
    )
    if auth_phase in _EXEMPT_INTERNAL_VK_AUTH_PHASES:
        return True
    top_eval = key_obj.get("is_eval_runner") if is_map else getattr(key_obj, "is_eval_runner", None)
    if _is_truthy_metadata_flag(top_eval):
        return True
    if isinstance(meta, Mapping) and (
        _is_truthy_metadata_flag(meta.get("is_eval_runner"))
        or _is_truthy_metadata_flag(meta.get("is_eval_key"))
    ):
        return True
    return False


def _strip_ip_port(candidate: str) -> str:
    """Normalize an IP / X-Forwarded-For token (stripping quotes, brackets, and optional :port)."""
    s = str(candidate or "").strip().strip('"').strip("'")
    if not s:
        return ""
    if s.startswith("["):
        end_bracket = s.find("]")
        if end_bracket > 1:
            return s[1:end_bracket]
    if s.count(":") == 1:
        host_part, port_part = s.split(":", 1)
        if port_part.isdigit():
            s = host_part
    return s.strip()


def _is_trusted_proxy_ip(raw_ip: str) -> bool:
    """Return True if an IP belongs to RFC1918/loopback/link-local/CGNAT or TRUSTED_PROXY_CIDRS."""
    cleaned = raw_ip.strip().strip("[]")
    if not cleaned:
        return False
    try:
        ip = ipaddress.ip_address(cleaned)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_unspecified or ip.is_multicast:
        return True
    for net in _INTERNAL_PROXY_NETWORKS:
        if ip.version == net.version and ip in net:
            return True
    extra_cidrs = (os.getenv("TRUSTED_PROXY_CIDRS") or "").strip()
    if extra_cidrs:
        for cidr in extra_cidrs.split(","):
            cidr_s = cidr.strip()
            if not cidr_s:
                continue
            try:
                net = ipaddress.ip_network(cidr_s, strict=False)
                if ip.version == net.version and ip in net:
                    return True
            except ValueError:
                continue
    return False


def _read_xff_header(headers: Optional[Mapping[str, str]]) -> str:
    """Read `X-Forwarded-For` case-insensitively, preserving order across repeated headers."""
    if not headers:
        return ""
    getlist = getattr(headers, "getlist", None)
    if callable(getlist):
        values = [str(v).strip() for v in getlist("x-forwarded-for") if str(v or "").strip()]
        if values:
            return ", ".join(values)
    multi_items = getattr(headers, "multi_items", None)
    pairs = multi_items() if callable(multi_items) else headers.items()
    values = [
        str(v).strip()
        for k, v in pairs
        if str(k).strip().lower() == "x-forwarded-for" and str(v or "").strip()
    ]
    return ", ".join(values)


def _extract_caller_ip(
    request: Any,
    headers: Mapping[str, str],
) -> Optional[Any]:
    """Extract normalized caller IP (`IPv4Address`/`IPv6Address`) from X-Forwarded-For or client host."""
    raw_ip = ""
    raw_hops = (os.getenv("TRUSTED_PROXY_HOPS") or "").strip()
    configured_hops: Optional[int] = None
    if raw_hops:
        try:
            parsed_hops = int(raw_hops)
            if parsed_hops >= 1:
                configured_hops = min(10, parsed_hops)
        except ValueError:
            configured_hops = None

    raw_req_headers = getattr(request, "headers", None)
    if raw_req_headers is not None and (
        callable(getattr(raw_req_headers, "getlist", None))
        or callable(getattr(raw_req_headers, "multi_items", None))
    ):
        xff = _read_xff_header(raw_req_headers) or _read_xff_header(headers)
    else:
        xff = _read_xff_header(headers)
    if xff:
        candidates: List[str] = []
        for raw_tok in xff.split(","):
            cleaned = _strip_ip_port(raw_tok)
            if not cleaned:
                continue
            try:
                ipaddress.ip_address(cleaned)
                candidates.append(cleaned)
            except ValueError:
                continue
        if candidates:
            if configured_hops is not None:
                # Match Control Plane / Terraform `TRUSTED_PROXY_HOPS` (1 = direct Cloud Run GFE,
                # 2 = Cloud Run behind one additional external or internal load balancer). Count
                # strictly from the right across validated entries so spoofed leftmost entries
                # are ignored and internal load balancer hops do not collapse all callers to one IP.
                raw_ip = candidates[max(0, len(candidates) - configured_hops)]
            else:
                # Unset (or 0): safe default for direct Cloud Run — walk right-to-left skipping
                # internal proxy ranges and `TRUSTED_PROXY_CIDRS`, falling back to rightmost.
                for ip_str in reversed(candidates):
                    if _is_trusted_proxy_ip(ip_str):
                        continue
                    raw_ip = ip_str
                    break
                if not raw_ip:
                    raw_ip = candidates[-1]

    if not raw_ip and not raw_hops and headers:
        for alt_hdr in ("x-real-ip", "x-envoy-external-address"):
            cand = _strip_ip_port(headers.get(alt_hdr, ""))
            if cand:
                raw_ip = cand
                break

    if not raw_ip:
        client = getattr(request, "client", None)
        if client is not None:
            host_attr = getattr(client, "host", None)
            if isinstance(host_attr, str) and host_attr.strip():
                raw_ip = _strip_ip_port(host_attr)
            elif isinstance(client, (tuple, list)) and client:
                raw_ip = _strip_ip_port(str(client[0]))
            elif isinstance(client, Mapping) and client.get("host"):
                raw_ip = _strip_ip_port(str(client["host"]))
            elif isinstance(client, str):
                raw_ip = _strip_ip_port(client)
        if not raw_ip:
            client_host = getattr(request, "client_host", None)
            if isinstance(client_host, str) and client_host.strip():
                raw_ip = _strip_ip_port(client_host)

    if not raw_ip:
        return None
    try:
        parsed_ip = ipaddress.ip_address(raw_ip)
    except ValueError:
        return None
    if isinstance(parsed_ip, ipaddress.IPv6Address) and parsed_ip.ipv4_mapped is not None:
        return parsed_ip.ipv4_mapped
    return parsed_ip


def _enforce_workload_allowed_cidrs(
    raw_cidrs: Any,
    request: Any,
    headers: Mapping[str, str],
) -> None:
    """Enforce optional `allowed_cidrs` claim on headless CI/CD workload tokens (fail-closed)."""
    if raw_cidrs is None:
        return
    cidr_items: List[str] = []
    if isinstance(raw_cidrs, str):
        trimmed = raw_cidrs.strip()
        if not trimmed:
            return
        if trimmed.startswith("["):
            try:
                parsed = json.loads(trimmed)
            except Exception as exc:
                raise ProxyException(
                    message="WORKLOAD_CIDR_INVALID: Malformed allowed_cidrs JSON claim.",
                    type="auth_error",
                    param="authorization",
                    code=403,
                ) from exc
            if not isinstance(parsed, list):
                raise ProxyException(
                    message="WORKLOAD_CIDR_INVALID: allowed_cidrs claim must be a list of CIDRs.",
                    type="auth_error",
                    param="authorization",
                    code=403,
                )
            cidr_items = [str(item).strip() for item in parsed if str(item or "").strip()]
        else:
            cidr_items = [part.strip() for part in trimmed.split(",") if part.strip()]
    elif isinstance(raw_cidrs, (list, tuple)):
        cidr_items = [str(item).strip() for item in raw_cidrs if str(item or "").strip()]
    else:
        raise ProxyException(
            message="WORKLOAD_CIDR_INVALID: allowed_cidrs claim must be a list of CIDR strings.",
            type="auth_error",
            param="authorization",
            code=403,
        )

    if not cidr_items:
        return

    networks: List[Any] = []
    for cidr_str in cidr_items:
        try:
            networks.append(ipaddress.ip_network(cidr_str, strict=False))
        except ValueError as exc:
            raise ProxyException(
                message=f"WORKLOAD_CIDR_INVALID: Invalid CIDR '{cidr_str}' in workload token.",
                type="auth_error",
                param="authorization",
                code=403,
            ) from exc

    caller_ip = _extract_caller_ip(request, headers)
    if caller_ip is None:
        raise ProxyException(
            message="WORKLOAD_CIDR_DENIED: Caller IP could not be resolved to verify allowed_cidrs.",
            type="auth_error",
            param="x-forwarded-for",
            code=403,
        )

    if not any(caller_ip.version == net.version and caller_ip in net for net in networks):
        raise ProxyException(
            message=f"WORKLOAD_CIDR_DENIED: Caller IP '{caller_ip}' is outside workload allowed_cidrs.",
            type="auth_error",
            param="x-forwarded-for",
            code=403,
        )


async def _authenticate_workload_broker_token(
    request: Any,
    headers: Dict[str, str],
    compact_jwt: str,
    tok_hdr: Dict[str, Any],
) -> UserAPIKeyAuth:
    """
    Authenticate a CI/CD headless workload ES256 broker token (`agy_bt_<jwt>` with
    `typ == "agy_workload_bt"` and `sa_id` claim; no interactive DPoP header required).

    Verifies ES256 signature against multi-key Control Plane JWKS, `iss`, `aud` (when present),
    `exp`, optional `allowed_cidrs` caller IP allowlist, and instant Redis revocation
    (`agy:revoked:sa:<sa_id>`). Maps cleanly to `UserAPIKeyAuth` with `user_id = f"sa:{sa_id}"`
    and `metadata["client_surface"] = "ci_workload"`.
    """
    kid = tok_hdr.get("kid")
    if not isinstance(kid, str) or not kid.strip():
        raise ProxyException(
            message="Workload broker token missing signing key identifier (kid).",
            type="auth_error",
            param="authorization",
            code=401,
        )

    signing_key = await _get_broker_signing_key(kid.strip())
    if signing_key is None:
        raise ProxyException(
            message=f"Unknown broker signing key '{kid.strip()}'.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    try:
        _, tok_payload = verify_es256_jws(compact_jwt, signing_key)
    except Exception as exc:
        raise ProxyException(
            message="Invalid workload broker token signature.",
            type="auth_error",
            param="authorization",
            code=401,
        ) from exc

    if tok_payload.get("iss") != BROKER_TOKEN_ISSUER:
        raise ProxyException(
            message="Invalid workload broker token issuer.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    aud = tok_payload.get("aud")
    valid_aud = aud == BROKER_TOKEN_AUDIENCE or (
        isinstance(aud, list) and BROKER_TOKEN_AUDIENCE in aud
    )
    if not valid_aud:
        raise ProxyException(
            message="Invalid or missing workload broker token audience.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    now = time.time()
    iat, _ = _validate_broker_token_timestamps(
        tok_payload, now, label="Workload broker token"
    )
    bound_tool_id = _normalize_token_tool_id(tok_payload.get("tool_id"))

    raw_cohort_exp = tok_payload.get("cohort_exp")
    if raw_cohort_exp is not None:
        parsed_cohort_exp = _parse_cohort_expiry_epoch(raw_cohort_exp)
        if parsed_cohort_exp is None or now > parsed_cohort_exp:
            raise ProxyException(
                message="COHORT_EXPIRED: Workload team cohort access period has expired.",
                type="auth_error",
                param="authorization",
                code=403,
            )

    sa_id = str(tok_payload.get("sa_id") or "").strip()
    if not sa_id or not _SAFE_SA_ID_RE.match(sa_id):
        raise ProxyException(
            message="Workload broker token missing valid sa_id claim.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    team_id = str(tok_payload.get("team_id") or "").strip()
    if not team_id:
        raise ProxyException(
            message="Workload broker token missing required team_id claim.",
            type="auth_error",
            param="authorization",
            code=401,
        )
    org_id = str(tok_payload.get("org_id") or "org-default").strip() or "org-default"
    bu_id = str(tok_payload.get("bu_id") or "bu-unassigned").strip() or "bu-unassigned"
    sa_name = str(tok_payload.get("sa_name") or tok_payload.get("name") or sa_id).strip()
    email = (
        str(tok_payload.get("email") or tok_payload.get("sa_email") or f"sa-{sa_id}@workload.internal")
        .strip()
        .lower()
    )
    mapped_user_id = f"sa:{sa_id}"
    end_user_id = str(
        tok_payload.get("end_user_id") or tok_payload.get("sub") or mapped_user_id
    ).strip()

    # Enforce optional caller IP CIDR allowlist before hitting Redis
    _enforce_workload_allowed_cidrs(tok_payload.get("allowed_cidrs"), request, headers)

    try:
        r = await _get_redis()
    except Exception as exc:
        logger.exception("Redis connection unavailable during workload auth for SA '%s': %s", sa_id, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc

    # Enforce org-wide zero_exposure_broker_enabled kill-switch (fail-closed)
    if not await _is_zero_exposure_broker_enabled(r):
        raise ProxyException(
            message="ZERO_EXPOSURE_BROKER_DISABLED: Zero-key-exposure token broker is disabled by organization policy.",
            type="auth_error",
            param="authorization",
            code=403,
        )

    # Instant service-account revocation check (`agy:revoked:sa:<sa_id>` boolean tombstone for
    # hard revoked/suspended status, plus `revoked_before` timestamp cutoff on `agy:user_id:sa:<sa_id>`).
    try:
        revoked_sa = await r.get(f"agy:revoked:sa:{sa_id}")
    except Exception as exc:
        logger.exception("Redis SA revocation lookup failed for SA '%s': %s", sa_id, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc
    if isinstance(revoked_sa, bytes):
        revoked_sa = revoked_sa.decode("utf-8", errors="replace")
    if revoked_sa is not None and str(revoked_sa).strip().lower() not in ("", "0", "false"):
        _identity_cache.pop(f"agy:user_id:{mapped_user_id}", None)
        raise ProxyException(
            message=f"WORKLOAD_SA_REVOKED: Service account '{sa_id}' has been revoked.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    sa_redis_key = f"agy:user_id:{mapped_user_id}"
    try:
        try:
            raw_sa_rev = await r.get(sa_redis_key)
        except Exception as sa_get_exc:
            if "WRONGTYPE" in str(sa_get_exc).upper() and hasattr(r, "hget"):
                raw_sa_rev = {"revoked_before": await r.hget(sa_redis_key, "revoked_before")}
            else:
                raise
        if raw_sa_rev is None and hasattr(r, "hget"):
            h_rev_before = await r.hget(sa_redis_key, "revoked_before")
            if h_rev_before is not None:
                raw_sa_rev = {"revoked_before": h_rev_before}
    except Exception as exc:
        logger.exception("Redis SA revoked_before lookup failed for SA '%s': %s", sa_id, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc
    raw_rev_before: Any = None
    if isinstance(raw_sa_rev, bytes):
        raw_sa_rev = raw_sa_rev.decode("utf-8", errors="replace")
    if isinstance(raw_sa_rev, str) and raw_sa_rev.strip():
        try:
            parsed_sa_rev = json.loads(raw_sa_rev)
            if isinstance(parsed_sa_rev, Mapping):
                raw_rev_before = parsed_sa_rev.get("revoked_before")
        except Exception:
            raw_rev_before = None
    elif isinstance(raw_sa_rev, Mapping):
        raw_rev_before = raw_sa_rev.get("revoked_before")
        if raw_rev_before is None:
            raw_rev_before = raw_sa_rev.get(b"revoked_before")
    if isinstance(raw_rev_before, bytes):
        raw_rev_before = raw_rev_before.decode("utf-8", errors="replace")
    if raw_rev_before is not None and str(raw_rev_before).strip().lower() not in (
        "",
        "0",
        "null",
        "none",
    ):
        parsed_rev_before = _parse_cohort_expiry_epoch(raw_rev_before)
        if parsed_rev_before is None or float(iat) < float(int(parsed_rev_before)):
            _identity_cache.pop(sa_redis_key, None)
            raise ProxyException(
                message=(
                    f"WORKLOAD_SA_REVOKED: Workload token for service account '{sa_id}' "
                    "was issued before its revocation timestamp."
                ),
                type="auth_error",
                param="authorization",
                code=401,
            )

    await _check_user_revoked_in_redis(r, mapped_user_id, param="authorization")

    # Verify team active status and cohort expiration from Redis when published
    await _check_team_not_revoked_in_redis(r, team_id, param="authorization")
    await _check_team_policy_not_expired(r, team_id, param="authorization", now=now)
    try:
        sa_record = await _lookup_user_by_id(mapped_user_id)
        live_sa_allowed_models: Optional[List[str]] = None
        if isinstance(sa_record, Mapping):
            sa_status = str(sa_record.get("status") or "active").strip().lower()
            if sa_status != "active" or _is_explicit_false(sa_record.get("team_active")):
                raise ProxyException(
                    message=f"TEAM_INACTIVE: Workload '{sa_id}' or team '{team_id}' is inactive.",
                    type="auth_error",
                    param="authorization",
                    code=403,
                )
            sa_cohort_exp = sa_record.get("cohort_expires_at")
            if sa_cohort_exp is not None and str(sa_cohort_exp).strip() != "":
                parsed_sa_exp = _parse_cohort_expiry_epoch(sa_cohort_exp)
                if parsed_sa_exp is None or now > parsed_sa_exp:
                    raise ProxyException(
                        message="COHORT_EXPIRED: Workload cohort access period has expired.",
                        type="auth_error",
                        param="authorization",
                        code=403,
                    )
            # Enforce live allowed_cidrs from Redis SA record if present (catches updates after mint)
            live_cidrs = sa_record.get("allowed_cidrs")
            if live_cidrs is None:
                live_cidrs = sa_record.get("allowed_cidrs_json")
            if live_cidrs is not None and live_cidrs != [] and str(live_cidrs).strip() not in (
                "",
                "[]",
                "null",
                "None",
            ):
                _enforce_workload_allowed_cidrs(live_cidrs, request, headers)
            # Override stale hierarchy claims from live Redis SA record if present
            if sa_record.get("org_id"):
                org_id = str(sa_record["org_id"]).strip() or org_id
            if sa_record.get("bu_id"):
                bu_id = str(sa_record["bu_id"]).strip() or bu_id
            if sa_record.get("team_id"):
                live_sa_team = str(sa_record["team_id"]).strip()
                if live_sa_team and live_sa_team != team_id:
                    team_id = live_sa_team
                    await _check_team_not_revoked_in_redis(r, team_id, param="authorization")
                    await _check_team_policy_not_expired(r, team_id, param="authorization", now=now)
            live_sa_allowed_models = _parse_string_list_any(
                sa_record.get("allowed_models")
                if sa_record.get("allowed_models") is not None
                else sa_record.get("allowed_models_json")
            )
    except ProxyException:
        raise
    except Exception as exc:
        logger.exception("Redis team/cohort check failed for workload SA '%s': %s", sa_id, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc

    await _enforce_managed_tool_policy(
        r,
        headers,
        _clean_policy_path(_extract_request_path(request)),
        user_id=mapped_user_id,
        sa_id=sa_id,
        token_tool_id=bound_tool_id,
    )

    tok_allowed_models = _parse_string_list_any(tok_payload.get("allowed_models"))
    effective_sa_allowed_models: Optional[List[str]] = None
    if tok_allowed_models is not None and live_sa_allowed_models is not None:
        live_lower = {m.lower() for m in live_sa_allowed_models}
        effective_sa_allowed_models = [m for m in tok_allowed_models if m.lower() in live_lower]
    elif live_sa_allowed_models is not None:
        effective_sa_allowed_models = list(live_sa_allowed_models)
    elif tok_allowed_models is not None:
        effective_sa_allowed_models = list(tok_allowed_models)

    tpm_limit = _opt_positive_int(tok_payload.get("tpm_limit"))
    rpm_limit = _opt_positive_int(tok_payload.get("rpm_limit"))
    max_parallel_requests = _opt_positive_int(tok_payload.get("max_parallel_requests"))

    sa_metadata: Dict[str, Any] = {
        "org_id": org_id,
        "bu_id": bu_id,
        "team_id": team_id,
        "user_id": mapped_user_id,
        "user_email": email,
        "sa_id": sa_id,
        "sa_name": sa_name,
        "auth_phase": "ci_workload",
        "client_surface": "ci_workload",
    }
    if bound_tool_id is not None:
        sa_metadata["token_tool_id"] = bound_tool_id
    if effective_sa_allowed_models is not None:
        sa_metadata["allowed_models"] = effective_sa_allowed_models

    return UserAPIKeyAuth(
        api_key=f"sa:{_hash_identifier(sa_id)}",
        user_id=mapped_user_id,
        team_id=team_id,
        end_user_id=end_user_id,
        tpm_limit=tpm_limit,
        rpm_limit=rpm_limit,
        max_parallel_requests=max_parallel_requests,
        metadata=sa_metadata,
    )


async def _authenticate_dpop_broker_token(
    request: Any,
    headers: Dict[str, str],
    token: str,
) -> UserAPIKeyAuth:
    """
    Authenticate a Zero-Exposure ES256 Broker Access Token (`agy_bt_<jwt>`):
    - `typ == "agy_workload_bt"` with `sa_id`: CI/CD headless workload token (no DPoP header).
    - `typ == "at+jwt"`: Interactive device-bound token paired with mandatory RFC 9449 DPoP proof.
    """
    if ec is None or hashes is None or asym_utils is None:
        raise ProxyException(
            message="Gateway cryptographic runtime unavailable for DPoP authentication.",
            type="service_unavailable",
            param=None,
            code=503,
        )

    compact_jwt = token[len(BROKER_TOKEN_PREFIX) :]
    try:
        _, _, _, tok_hdr, _ = _parse_jws_parts(compact_jwt)
    except Exception as exc:
        raise ProxyException(
            message=f"Malformed broker access token: {exc}",
            type="auth_error",
            param="authorization",
            code=401,
        ) from exc

    tok_typ = str(tok_hdr.get("typ") or "").strip().lower()
    if tok_hdr.get("alg") != "ES256":
        raise ProxyException(
            message="Invalid broker access token header (alg/typ).",
            type="auth_error",
            param="authorization",
            code=401,
        )
    if tok_typ == WORKLOAD_TOKEN_TYP:
        return await _authenticate_workload_broker_token(request, headers, compact_jwt, tok_hdr)
    if tok_typ != "at+jwt":
        raise ProxyException(
            message="Invalid broker access token header (alg/typ).",
            type="auth_error",
            param="authorization",
            code=401,
        )
    kid = tok_hdr.get("kid")
    if not isinstance(kid, str) or not kid.strip():
        raise ProxyException(
            message="Broker access token missing signing key identifier (kid).",
            type="auth_error",
            param="authorization",
            code=401,
        )

    signing_key = await _get_broker_signing_key(kid.strip())
    if signing_key is None:
        raise ProxyException(
            message=f"Unknown broker signing key '{kid.strip()}'.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    try:
        _, tok_payload = verify_es256_jws(compact_jwt, signing_key)
    except Exception as exc:
        raise ProxyException(
            message="Invalid broker access token signature.",
            type="auth_error",
            param="authorization",
            code=401,
        ) from exc

    if tok_payload.get("iss") != BROKER_TOKEN_ISSUER:
        raise ProxyException(
            message="Invalid broker access token issuer.",
            type="auth_error",
            param="authorization",
            code=401,
        )
    aud = tok_payload.get("aud")
    valid_aud = aud == BROKER_TOKEN_AUDIENCE or (
        isinstance(aud, list) and BROKER_TOKEN_AUDIENCE in aud
    )
    if not valid_aud:
        raise ProxyException(
            message="Invalid broker access token audience.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    now = time.time()
    _validate_broker_token_timestamps(tok_payload, now, label="Broker access token")
    bound_tool_id = _normalize_token_tool_id(tok_payload.get("tool_id"))

    sub = str(tok_payload.get("sub") or "").strip()
    did = str(tok_payload.get("did") or "").strip()
    email = str(tok_payload.get("email") or "").strip().lower()
    org_id = str(tok_payload.get("org_id") or "").strip()
    bu_id = str(tok_payload.get("bu_id") or "").strip()
    team_id = str(tok_payload.get("team_id") or "").strip()
    cnf = tok_payload.get("cnf")
    expected_jkt = str(cnf.get("jkt") or "").strip() if isinstance(cnf, Mapping) else ""
    if not all((sub, did, email, org_id, bu_id, team_id, expected_jkt)):
        raise ProxyException(
            message="Broker access token is missing required identity or confirmation claims.",
            type="auth_error",
            param="authorization",
            code=401,
        )

    # Check token-embedded cohort expiration before continuing
    raw_cohort_exp = tok_payload.get("cohort_exp")
    if raw_cohort_exp is not None:
        parsed_cohort_exp = _parse_cohort_expiry_epoch(raw_cohort_exp)
        if parsed_cohort_exp is None or now > parsed_cohort_exp:
            raise ProxyException(
                message="COHORT_EXPIRED: Your cohort access period has expired.",
                type="auth_error",
                param="authorization",
                code=403,
            )

    # Mandatory RFC 9449 DPoP proof verification
    dpop_raw = headers.get(DPOP_HEADER, "").strip()
    if not dpop_raw:
        raise ProxyException(
            message="Missing required DPoP proof header for agy_bt_ broker token.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    try:
        _, _, _, dpop_hdr, _ = _parse_jws_parts(dpop_raw)
    except Exception as exc:
        raise ProxyException(
            message=f"Malformed DPoP proof header: {exc}",
            type="auth_error",
            param="dpop",
            code=401,
        ) from exc

    if str(dpop_hdr.get("typ") or "").lower() != "dpop+jwt":
        raise ProxyException(
            message='DPoP header typ must be "dpop+jwt".',
            type="auth_error",
            param="dpop",
            code=401,
        )
    if dpop_hdr.get("alg") != "ES256":
        raise ProxyException(
            message='DPoP header alg must be "ES256".',
            type="auth_error",
            param="dpop",
            code=401,
        )

    try:
        dpop_jwk, dpop_pub_key = validate_p256_public_jwk(dpop_hdr.get("jwk"))
        dpop_jkt = compute_jwk_thumbprint(dpop_jwk)
    except Exception as exc:
        raise ProxyException(
            message=f"Invalid DPoP embedded P-256 public JWK: {exc}",
            type="auth_error",
            param="dpop",
            code=401,
        ) from exc

    if not hmac.compare_digest(dpop_jkt, expected_jkt):
        raise ProxyException(
            message="DPoP proof JWK thumbprint does not match access token cnf.jkt.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    try:
        _, dpop_payload = verify_es256_jws(dpop_raw, dpop_pub_key)
    except Exception as exc:
        raise ProxyException(
            message="Invalid DPoP proof signature.",
            type="auth_error",
            param="dpop",
            code=401,
        ) from exc

    dpop_jti = dpop_payload.get("jti")
    if not isinstance(dpop_jti, str) or not dpop_jti.strip() or len(dpop_jti.strip()) > 256:
        raise ProxyException(
            message="DPoP proof is missing a valid jti claim.",
            type="auth_error",
            param="dpop",
            code=401,
        )
    dpop_jti = dpop_jti.strip()

    dpop_htm = str(dpop_payload.get("htm") or "").strip().upper()
    if not dpop_htm:
        raise ProxyException(
            message="DPoP proof is missing htm claim.",
            type="auth_error",
            param="dpop",
            code=401,
        )
    req_method = getattr(request, "method", None)
    if req_method is not None and str(req_method).strip():
        if dpop_htm != str(req_method).strip().upper():
            raise ProxyException(
                message="DPoP htm does not match request HTTP method.",
                type="auth_error",
                param="dpop",
                code=401,
            )

    dpop_htu = str(dpop_payload.get("htu") or "").strip()
    if not dpop_htu:
        raise ProxyException(
            message="DPoP proof is missing htu claim.",
            type="auth_error",
            param="dpop",
            code=401,
        )
    parsed_htu = urlparse(dpop_htu)
    if parsed_htu.scheme.lower() not in ("http", "https") or not parsed_htu.netloc:
        raise ProxyException(
            message="DPoP htu must be a valid HTTP(S) URL.",
            type="auth_error",
            param="dpop",
            code=401,
        )
    _validate_dpop_htu_origin(parsed_htu, request, headers)
    htu_path = _normalize_url_path(parsed_htu.path)
    req_path = _extract_request_path(request)
    if req_path is not None and htu_path != req_path:
        raise ProxyException(
            message="DPoP htu path does not match request path.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    dpop_ath = dpop_payload.get("ath")
    expected_ath = _b64url_encode(hashlib.sha256(token.encode("utf-8")).digest())
    if not isinstance(dpop_ath, str) or not dpop_ath.strip() or not hmac.compare_digest(
        dpop_ath.strip(), expected_ath
    ):
        raise ProxyException(
            message="DPoP ath claim is missing or does not match the bearer access token.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    dpop_iat = dpop_payload.get("iat")
    if not _is_numeric_timestamp(dpop_iat) or abs(now - float(dpop_iat)) > DPOP_CLOCK_SKEW_SEC:
        raise ProxyException(
            message=f"DPoP proof iat is outside the allowed +-{DPOP_CLOCK_SKEW_SEC}s window.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    # Redis-backed instant device revocation, DPoP anti-replay, live user status, and client guard
    try:
        r = await _get_redis()
    except Exception as exc:
        logger.exception("Redis connection unavailable during DPoP auth for user '%s': %s", sub, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc

    # 0. Enforce org-wide zero_exposure_broker_enabled kill-switch (fail-closed)
    if not await _is_zero_exposure_broker_enabled(r):
        raise ProxyException(
            message="ZERO_EXPOSURE_BROKER_DISABLED: Zero-key-exposure token broker is disabled by organization policy.",
            type="auth_error",
            param="authorization",
            code=403,
        )

    # 1. Instant device revocation check
    await _check_device_revoked_in_redis(r, did)

    # 1b. Instant user-level revocation check (bypasses 5s _identity_cache window)
    await _check_user_revoked_in_redis(r, sub, param="authorization", email=email)

    # 2. Anti-replay via atomic Redis SET NX EX 300 (scoped by SHA-256 of device ID)
    did_sha256 = hashlib.sha256(did.encode("utf-8")).hexdigest()
    jti_sha256 = hashlib.sha256(dpop_jti.encode("utf-8")).hexdigest()
    replay_key = f"agy:dpop:jti:{did_sha256}:{jti_sha256}"
    try:
        replay_ok = await r.set(replay_key, "1", ex=DPOP_JTI_TTL_SEC, nx=True)
    except Exception as exc:
        logger.exception("Redis DPoP replay check failed for user '%s': %s", sub, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc
    if not replay_ok:
        raise ProxyException(
            message="DPoP proof replay detected.",
            type="auth_error",
            param="dpop",
            code=401,
        )

    # 3. Live user status, cohort expiration & velocity limits from Redis
    used_email_fallback = False
    try:
        record = await _lookup_user_by_id(sub)
        if record is None:
            used_email_fallback = True
            record = await _lookup_user_by_email(email)
    except Exception as exc:
        logger.exception("Redis live user status lookup failed for user '%s': %s", sub, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc

    tpm_limit: Optional[int] = None
    rpm_limit: Optional[int] = None
    max_parallel_requests: Optional[int] = None
    effective_org_id = org_id
    effective_bu_id = bu_id
    effective_team_id = team_id
    effective_email = email

    if record is None:
        raise ProxyException(
            message=f"USER_NOT_FOUND: User account '{effective_email}' is not enrolled or has been deleted.",
            type="auth_error",
            param="authorization",
            code=403,
        )

    resolved_user_id = str(record.get("user_id") or "").strip()
    if used_email_fallback:
        await _check_device_revoked_in_redis(r, did)
        await _check_user_revoked_in_redis(
            r, resolved_user_id or sub, param="authorization", email=email
        )
    elif resolved_user_id and resolved_user_id != sub:
        await _check_user_revoked_in_redis(
            r, resolved_user_id, param="authorization", email=email
        )

    user_status = str(record.get("status") or "active").strip().lower()
    if user_status != "active" or _is_explicit_false(record.get("team_active")):
        raise ProxyException(
            message=f"Access denied: user '{effective_email}' is '{user_status}'.",
            type="auth_error",
            param="authorization",
            code=403,
        )
    rec_cohort_exp = record.get("cohort_expires_at")
    if rec_cohort_exp is not None and str(rec_cohort_exp).strip() != "":
        parsed_rec_exp = _parse_cohort_expiry_epoch(rec_cohort_exp)
        if parsed_rec_exp is None or now > parsed_rec_exp:
            raise ProxyException(
                message="COHORT_EXPIRED: Your cohort access period has expired.",
                type="auth_error",
                param="authorization",
                code=403,
            )
    tpm_limit = _opt_positive_int(record.get("tpm_limit"))
    rpm_limit = _opt_positive_int(record.get("rpm_limit"))
    max_parallel_requests = _opt_positive_int(record.get("max_parallel_requests"))
    effective_org_id = str(record.get("org_id") or effective_org_id)
    primary_bu_id = str(record.get("bu_id") or effective_bu_id)
    primary_team_id = str(record.get("team_id") or effective_team_id)
    if record.get("user_email"):
        effective_email = str(record["user_email"]).strip().lower()

    (
        effective_team_id,
        effective_bu_id,
        secondary_team_ids,
        team_bu_map,
    ) = _resolve_active_team_and_bu(record, headers, primary_team_id, primary_bu_id)
    team_param = TEAM_OVERRIDE_HEADER if effective_team_id != primary_team_id else "authorization"
    await _check_team_not_revoked_in_redis(r, effective_team_id, param=team_param)
    await _check_team_policy_not_expired(r, effective_team_id, param=team_param, now=now)

    # 4. Managed tool isolation, optional token tool_id binding & strict client enforcement
    effective_path = req_path if req_path is not None else htu_path
    await _enforce_antigravity_client_policy(
        r,
        headers,
        effective_path,
        user_id=sub,
        device_id=did,
        token_tool_id=bound_tool_id,
    )

    dpop_metadata: Dict[str, Any] = {
        "org_id": effective_org_id,
        "bu_id": effective_bu_id,
        "team_id": effective_team_id,
        "primary_team_id": primary_team_id,
        "user_id": sub,
        "user_email": effective_email,
        "auth_phase": "citizen_dpop",
        "device_id": did,
    }
    if bound_tool_id is not None:
        dpop_metadata["token_tool_id"] = bound_tool_id
    if secondary_team_ids:
        dpop_metadata["secondary_team_ids"] = secondary_team_ids
    if team_bu_map:
        dpop_metadata["team_bu_map"] = team_bu_map

    return UserAPIKeyAuth(
        api_key=f"dpop:{_hash_identifier(did)}",
        user_id=sub,
        team_id=effective_team_id,
        tpm_limit=tpm_limit,
        rpm_limit=rpm_limit,
        max_parallel_requests=max_parallel_requests,
        metadata=dpop_metadata,
    )


async def _authenticate_mtls_workstation(
    request: Any,
    headers: Dict[str, str],
) -> UserAPIKeyAuth:
    """
    Authenticate a verified corporate MDM workstation mTLS certificate injected by GCP ALB.
    Enforces edge secret, verified leaf email, instant Redis user revocation (bypassing the
    5s `_identity_cache` window), user active status, `cohort_expires_at`, and optional
    strict `enforce_antigravity_client_only` parity with DPoP auth.
    """
    cert_present = headers.get(CERT_PRESENT_HEADER, "").lower() == "true"
    cert_verified = headers.get(CERT_VERIFIED_HEADER, "").lower() == "true"
    mtls_trust_enabled = os.getenv("MTLS_TRUST_PROXY_HEADERS", "false").strip().lower() == "true"

    # From this point forward, caller is invoking the mTLS workstation auth path -> fail closed!
    if not mtls_trust_enabled:
        raise ProxyException(
            message="Workstation mTLS proxy authentication is not enabled on this gateway.",
            type="auth_error",
            param="client_certificate",
            code=401,
        )

    expected_edge_secret = (os.getenv("MTLS_EDGE_SECRET") or "").strip()
    presented_edge_secret = headers.get(EDGE_SECRET_HEADER, "")
    if not expected_edge_secret or not presented_edge_secret or not hmac.compare_digest(
        presented_edge_secret, expected_edge_secret
    ):
        logger.warning("Rejected mTLS auth attempt: missing or invalid %s header", EDGE_SECRET_HEADER)
        raise ProxyException(
            message="Untrusted mTLS proxy headers (invalid load balancer edge secret).",
            type="auth_error",
            param="x-agy-lb-edge-secret",
            code=401,
        )

    if not cert_present or not cert_verified:
        raise ProxyException(
            message="A valid, CA-verified corporate workstation client certificate is required.",
            type="auth_error",
            param="client_certificate",
            code=401,
        )

    leaf_email, leaf_fingerprint = parse_rfc9440_leaf_cert(headers.get(CERT_LEAF_HEADER, ""))
    email = leaf_email or extract_email_from_dn_and_uris(
        headers.get(CERT_SUBJECT_DN_HEADER, ""),
        headers.get(CERT_URI_SANS_HEADER, ""),
    )
    if not email:
        raise ProxyException(
            message="Workstation certificate does not contain a corporate email SAN or CN.",
            type="auth_error",
            param="client_certificate",
            code=403,
        )

    try:
        r = await _get_redis()
    except Exception as exc:
        logger.exception("Redis connection unavailable during mTLS auth for '%s': %s", email, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc

    try:
        record = await _lookup_user_by_email(email)
    except Exception as exc:
        logger.exception("Redis identity lookup failed for mTLS user '%s': %s", email, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            param=None,
            code=503,
        ) from exc

    if not record:
        raise ProxyException(
            message=f"Workstation certificate identity '{email}' is not enrolled in AI Enterprise Gateway.",
            type="auth_error",
            param="client_certificate",
            code=403,
        )

    user_id = str(record.get("user_id") or "")
    # Instant user-level and certificate-level revocation checks BEFORE trusting cached active status
    if user_id:
        await _check_user_revoked_in_redis(r, user_id, param="client_certificate", email=email)

    raw_hdr_fingerprint = headers.get(CERT_FINGERPRINT_HEADER, "").strip()
    fingerprint = (
        raw_hdr_fingerprint
        or leaf_fingerprint
        or hashlib.sha256(email.encode("utf-8")).hexdigest()
    )
    await _check_cert_revoked_in_redis(r, [raw_hdr_fingerprint, leaf_fingerprint, fingerprint])

    user_status = str(record.get("status") or "active").strip().lower()
    if user_status != "active":
        raise ProxyException(
            message=f"Access denied: workstation identity '{email}' is '{user_status}'.",
            type="auth_error",
            param="client_certificate",
            code=403,
        )
    if _is_explicit_false(record.get("team_active")):
        raise ProxyException(
            message=f"TEAM_INACTIVE: Access denied for workstation identity '{email}' (team is inactive).",
            type="auth_error",
            param="client_certificate",
            code=403,
        )

    rec_cohort_exp = record.get("cohort_expires_at")
    if rec_cohort_exp is not None and str(rec_cohort_exp).strip() != "":
        parsed_rec_exp = _parse_cohort_expiry_epoch(rec_cohort_exp)
        if parsed_rec_exp is None or time.time() > parsed_rec_exp:
            raise ProxyException(
                message="COHORT_EXPIRED: Your cohort access period has expired.",
                type="auth_error",
                param="client_certificate",
                code=403,
            )

    primary_team_id = str(record.get("team_id") or "")
    primary_bu_id = str(record.get("bu_id") or "bu-unassigned")
    org_id = str(record.get("org_id") or "org-default")
    if not user_id or not primary_team_id:
        raise ProxyException(
            message=f"Workstation identity '{email}' is missing team or user hierarchy mapping.",
            type="auth_error",
            param="client_certificate",
            code=403,
        )

    (
        team_id,
        bu_id,
        secondary_team_ids,
        team_bu_map,
    ) = _resolve_active_team_and_bu(record, headers, primary_team_id, primary_bu_id)
    team_param = TEAM_OVERRIDE_HEADER if team_id != primary_team_id else "client_certificate"
    await _check_team_not_revoked_in_redis(r, team_id, param=team_param)
    await _check_team_policy_not_expired(r, team_id, param=team_param)

    # Enforce strict Antigravity client-only policy on mTLS workstations (parity with DPoP)
    await _enforce_antigravity_client_policy(
        r, headers, _extract_request_path(request), user_id=user_id
    )

    tpm_limit = _opt_positive_int(record.get("tpm_limit"))
    rpm_limit = _opt_positive_int(record.get("rpm_limit"))
    max_parallel_requests = _opt_positive_int(record.get("max_parallel_requests"))

    mtls_metadata: Dict[str, Any] = {
        "org_id": org_id,
        "bu_id": bu_id,
        "team_id": team_id,
        "primary_team_id": primary_team_id,
        "user_id": user_id,
        "user_email": email,
        "auth_phase": "mtls_cert",
        "cert_fingerprint": fingerprint,
    }
    if secondary_team_ids:
        mtls_metadata["secondary_team_ids"] = secondary_team_ids
    if team_bu_map:
        mtls_metadata["team_bu_map"] = team_bu_map

    return UserAPIKeyAuth(
        api_key=f"mtls:{_hash_identifier(fingerprint)}",
        user_id=user_id,
        team_id=team_id,
        tpm_limit=tpm_limit,
        rpm_limit=rpm_limit,
        max_parallel_requests=max_parallel_requests,
        metadata=mtls_metadata,
    )


async def user_api_key_auth(request: Any, api_key: Optional[str] = None) -> UserAPIKeyAuth:
    """
    LiteLLM `general_settings.custom_auth` handler (with `custom_auth_settings.mode = "auto"`).
    - Authenticates Zero-Exposure Broker ES256 + RFC 9449 DPoP tokens (`agy_bt_...`).
    - Authenticates verified GCP ALB mTLS workstation certificates via Redis `agy:user_email:<email>`.
    - Hard-rejects (`ProxyException`) spoofed/untrusted mTLS sentinel calls or revoked users/devices.
    - Delegates standard LiteLLM virtual keys (`sk-...`) by raising `ValueError`.
    """
    headers = _normalize_headers(request)
    token = (api_key or "").strip()
    token_lower = token.lower()
    if token_lower.startswith("dpop "):
        candidate = token[5:].strip()
        if candidate.startswith(BROKER_TOKEN_PREFIX):
            token = candidate
    elif token_lower.startswith("bearer "):
        candidate = token[7:].strip()
        if candidate.startswith(BROKER_TOKEN_PREFIX):
            token = candidate
    has_delegated_key_header = False
    delegated_header_token = ""
    if not token:
        auth_hdr = headers.get("authorization", "")
        auth_lower = auth_hdr.lower()
        if auth_lower.startswith("bearer "):
            candidate = auth_hdr[7:].strip()
            if candidate.startswith(BROKER_TOKEN_PREFIX):
                token = candidate
            elif candidate and candidate != MTLS_SENTINEL_API_KEY:
                has_delegated_key_header = True
                delegated_header_token = candidate
        elif auth_lower.startswith("dpop "):
            candidate = auth_hdr[5:].strip()
            if candidate.startswith(BROKER_TOKEN_PREFIX):
                token = candidate
        if not token:
            for alt_hdr in ("x-goog-api-key", "x-api-key", "api-key"):
                candidate = headers.get(alt_hdr, "").strip()
                if candidate.startswith(BROKER_TOKEN_PREFIX):
                    token = candidate
                    break
                if candidate and candidate != MTLS_SENTINEL_API_KEY:
                    has_delegated_key_header = True
                    if not delegated_header_token:
                        delegated_header_token = candidate

    # Zero-Exposure DPoP Citizen/Broker authentication path (`agy_bt_<es256-jwt>`)
    if token.startswith(BROKER_TOKEN_PREFIX):
        return await _authenticate_dpop_broker_token(request, headers, token)

    is_mtls_sentinel = token == MTLS_SENTINEL_API_KEY
    cert_present = headers.get(CERT_PRESENT_HEADER, "").lower() == "true"
    has_edge_header = bool(headers.get(EDGE_SECRET_HEADER))

    # If caller presented a real LiteLLM virtual key / master key (not our mTLS sentinel),
    # or supplied a non-broker key header that LiteLLM could delegate when `api_key` is absent,
    # enforce managed-tool kill-switches, `allowed_paths`, and strict client policy for all
    # non-master keys before letting LiteLLM built-in auth validate the key.
    if (token and not is_mtls_sentinel) or (
        not is_mtls_sentinel
        and not cert_present
        and not has_edge_header
        and has_delegated_key_header
    ):
        delegated_token = token or delegated_header_token
        if not _is_master_api_key(delegated_token):
            try:
                r = await _get_redis()
            except Exception as exc:
                logger.exception(
                    "Redis connection unavailable during delegated key policy check: %s",
                    exc,
                )
                raise ProxyException(
                    message="Enterprise policy store is temporarily unavailable (fail-closed).",
                    type="service_unavailable",
                    param=None,
                    code=503,
                ) from exc
            if not await _is_verified_internal_service_vk(delegated_token):
                await _enforce_antigravity_client_policy(
                    r, headers, _extract_request_path(request)
                )
        if token:
            raise ValueError("delegate_to_litellm_virtual_key")
        raise ValueError("no_mtls_credentials_present")

    # If neither sentinel nor mTLS proxy headers are present, defer to LiteLLM standard 401 handling
    if not is_mtls_sentinel and not cert_present and not has_edge_header:
        raise ValueError("no_mtls_credentials_present")

    return await _authenticate_mtls_workstation(request, headers)


def __getattr__(name: str) -> Any:
    if name in _SHARED_SCALAR_SPECS:
        return _get_shared_scalar(name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> List[str]:
    return sorted(set(globals().keys()) | set(_SHARED_SCALAR_SPECS.keys()))


class _SharedStateModule(types.ModuleType):
    """Module proxy redirecting scalar cache/client attributes to `_PROCESS_SHARED_STATE`."""

    def __getattribute__(self, name: str) -> Any:
        if name in _SHARED_SCALAR_SPECS:
            return _get_shared_scalar(name)
        return types.ModuleType.__getattribute__(self, name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name in _SHARED_SCALAR_SPECS:
            _set_shared_scalar(name, value)
            return
        types.ModuleType.__setattr__(self, name, value)

    def __delattr__(self, name: str) -> None:
        if name in _SHARED_SCALAR_SPECS:
            _, default_val = _SHARED_SCALAR_SPECS[name]
            _set_shared_scalar(name, default_val)
            return
        types.ModuleType.__delattr__(self, name)


_SHARED_MODULE_CLS = _PROCESS_SHARED_STATE.setdefault("shared_module_cls", _SharedStateModule)
_registered_mod = sys.modules.get(__name__)
if _registered_mod is not None and getattr(_registered_mod, "__dict__", None) is _THIS_GLOBALS:
    if isinstance(_registered_mod, types.ModuleType) and type(_registered_mod) is not _SHARED_MODULE_CLS:
        _registered_mod.__class__ = _SHARED_MODULE_CLS
