"""
LiteLLM OSS Custom Auth Handler for Enterprise Workstation mTLS Certificates.

Wired in `gateway/config.yaml` via:
  general_settings:
    custom_auth: custom_auth.user_api_key_auth
    custom_auth_settings:
      mode: "auto"

How it works (zero static API keys, zero Google login on developer laptops):
1. Corporate MDM pushes a device-bound X.509 client certificate + private key and
   Antigravity `admin_settings.json` with `clientCertPath`, `clientKeyPath`, and
   non-secret sentinel `apiKey: "mtls-workstation-managed"`.
2. GCP Application Load Balancer (External or Internal) terminates mTLS against
   Certificate Manager `TrustConfig` (`REJECT_INVALID`), strips any client-supplied
   spoof headers (`replace = true`), and injects:
     - X-Client-Cert-Present
     - X-Client-Cert-Chain-Verified
     - X-Client-Cert-Leaf (RFC 9440 `:base64-der:`)
     - X-Client-Cert-Subject-DN
     - X-Client-Cert-URI-SANs
     - X-Client-Cert-SHA256-Fingerprint
     - X-AGY-LB-Edge-Secret (shared secret from Secret Manager)
3. This module validates `MTLS_TRUST_PROXY_HEADERS=true` + constant-time
   `X-AGY-LB-Edge-Secret`, extracts the corporate email from the verified leaf
   certificate SAN (`rfc822Name` -> `URI mailto:` -> `Subject emailAddress/CN`),
   resolves `{org_id, bu_id, team_id, user_id, status}` from Redis
   `agy:user_email:<email>`, and returns `UserAPIKeyAuth` so `callbacks.py`
   enforces all 5 hierarchical budget scopes + 90% auto-downgrade + Model Armor.
4. Standard LiteLLM virtual keys (`sk-...`, e.g., Phase 1 testing when enabled,
   Phase 2 loopback keys, or Control Plane model probes) raise `ValueError`,
   telling LiteLLM `mode: "auto"` to fall back cleanly to built-in virtual key auth.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import tempfile
import time
from typing import Any, Dict, Mapping, Optional, Tuple

logger = logging.getLogger("agy.gateway.custom_auth")

try:
    import redis.asyncio as aioredis
except ImportError:  # pragma: no cover
    aioredis = None  # type: ignore[assignment]

try:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes
    from cryptography.x509.oid import ExtensionOID, NameOID
except ImportError:  # pragma: no cover
    x509 = None  # type: ignore[assignment]
    hashes = None  # type: ignore[assignment]
    ExtensionOID = None  # type: ignore[assignment]
    NameOID = None  # type: ignore[assignment]

try:
    from litellm.proxy._types import ProxyException, UserAPIKeyAuth
except ImportError:  # pragma: no cover - local unit-test fallback outside LiteLLM image

    class ProxyException(Exception):  # type: ignore[no-redef]
        def __init__(
            self,
            message: str,
            type: str = "auth_error",
            param: Optional[str] = None,
            code: int = 401,
        ) -> None:
            super().__init__(message)
            self.message = message
            self.type = type
            self.param = param
            self.code = code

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

EDGE_SECRET_HEADER = "x-agy-lb-edge-secret"
CERT_PRESENT_HEADER = "x-client-cert-present"
CERT_VERIFIED_HEADER = "x-client-cert-chain-verified"
CERT_LEAF_HEADER = "x-client-cert-leaf"
CERT_SUBJECT_DN_HEADER = "x-client-cert-subject-dn"
CERT_URI_SANS_HEADER = "x-client-cert-uri-sans"
CERT_FINGERPRINT_HEADER = "x-client-cert-sha256-fingerprint"

_EMAIL_RE = re.compile(r"^[^\s@,;\"'<>]+@[^\s@,;\"'<>]+\.[^\s@,;\"'<>]+$")
_DN_ATTR_RE = re.compile(
    r"(?:^|[,/])\s*(emailAddress|E|CN)\s*=\s*([^,/]+)",
    re.IGNORECASE,
)

# Short in-process cache for Redis `agy:user_email:<email>` lookups (5s TTL)
_IDENTITY_CACHE_TTL_SEC = float(os.getenv("MTLS_IDENTITY_CACHE_TTL_SEC", "5"))
_identity_cache: Dict[str, Tuple[float, Optional[Dict[str, Any]]]] = {}
_redis_client: Any = None
_redis_lock = asyncio.Lock()
_temp_ca_path: Optional[str] = None


def _reset_caches_for_tests(redis_override: Any = None) -> None:
    """Reset module caches (and optionally inject a mock async Redis client) for unit tests."""
    global _redis_client
    _identity_cache.clear()
    _redis_client = redis_override


def _normalize_headers(request: Any) -> Dict[str, str]:
    raw_headers = getattr(request, "headers", None)
    if raw_headers is None and isinstance(request, Mapping):
        raw_headers = request
    if raw_headers is None:
        return {}
    return {str(k).strip().lower(): str(v).strip() for k, v in raw_headers.items()}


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
    global _temp_ca_path
    ca_path = (os.getenv("REDIS_CA_CERT_PATH") or os.getenv("REDIS_SSL_CA_CERTS") or "").strip()
    if ca_path:
        return ca_path
    inline_ca = (os.getenv("REDIS_CA_CERT") or "").strip()
    if not inline_ca:
        return None
    if _temp_ca_path and os.path.isfile(_temp_ca_path):
        return _temp_ca_path
    pem_text = inline_ca.replace("\\r\\n", "\n").replace("\\n", "\n")
    if not pem_text.endswith("\n"):
        pem_text += "\n"
    fd, tmp_path = tempfile.mkstemp(prefix="agy-mtls-redis-ca-", suffix=".pem")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(pem_text)
    os.chmod(tmp_path, 0o600)
    _temp_ca_path = tmp_path
    return tmp_path


async def _get_redis() -> Any:
    global _redis_client
    if _redis_client is not None:
        return _redis_client
    async with _redis_lock:
        if _redis_client is not None:
            return _redis_client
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
            "decode_responses": True,
            "socket_connect_timeout": 2,
            "socket_timeout": 2,
        }
        if use_ssl:
            ca_path = _resolve_redis_ca_cert_path()
            if ca_path:
                kwargs["ssl_ca_certs"] = ca_path
                kwargs["ssl_cert_reqs"] = "required"
        _redis_client = aioredis.Redis(**kwargs)
        return _redis_client


async def _lookup_user_by_email(email: str) -> Optional[Dict[str, Any]]:
    now = time.monotonic()
    cached = _identity_cache.get(email)
    if cached is not None and (now - cached[0]) < _IDENTITY_CACHE_TTL_SEC:
        return cached[1]

    r = await _get_redis()
    raw = await r.get(f"agy:user_email:{email}")
    record: Optional[Dict[str, Any]] = None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str) and raw.strip():
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            record = parsed
    elif isinstance(raw, dict):
        record = raw

    _identity_cache[email] = (now, record)
    return record


async def user_api_key_auth(request: Any, api_key: Optional[str] = None) -> UserAPIKeyAuth:
    """
    LiteLLM `general_settings.custom_auth` handler (with `custom_auth_settings.mode = "auto"`).
    - Authenticates verified GCP ALB mTLS workstation certificates via Redis `agy:user_email:<email>`.
    - Hard-rejects (`ProxyException`) spoofed/untrusted mTLS sentinel calls or revoked users.
    - Delegates standard LiteLLM virtual keys (`sk-...`) by raising `ValueError`.
    """
    headers = _normalize_headers(request)
    token = (api_key or "").strip()

    is_mtls_sentinel = token == MTLS_SENTINEL_API_KEY
    cert_present = headers.get(CERT_PRESENT_HEADER, "").lower() == "true"
    cert_verified = headers.get(CERT_VERIFIED_HEADER, "").lower() == "true"
    has_edge_header = bool(headers.get(EDGE_SECRET_HEADER))
    mtls_trust_enabled = os.getenv("MTLS_TRUST_PROXY_HEADERS", "false").strip().lower() == "true"

    # If caller presented a real LiteLLM virtual key / master key (not our mTLS sentinel),
    # let LiteLLM built-in virtual key auth validate it cleanly in `mode: auto`.
    if token and not is_mtls_sentinel:
        raise ValueError("delegate_to_litellm_virtual_key")

    # If neither sentinel nor mTLS proxy headers are present, defer to LiteLLM standard 401 handling
    if not is_mtls_sentinel and not cert_present and not has_edge_header:
        raise ValueError("no_mtls_credentials_present")

    # From this point forward, caller is invoking the mTLS workstation auth path -> fail closed!
    if not mtls_trust_enabled:
        raise ProxyException(
            message="Workstation mTLS proxy authentication is not enabled on this gateway.",
            type="auth_error",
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
            code=401,
        )

    if not cert_present or not cert_verified:
        raise ProxyException(
            message="A valid, CA-verified corporate workstation client certificate is required.",
            type="auth_error",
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
            code=403,
        )

    try:
        record = await _lookup_user_by_email(email)
    except Exception as exc:
        logger.exception("Redis identity lookup failed for mTLS user '%s': %s", email, exc)
        raise ProxyException(
            message="Enterprise identity directory is temporarily unavailable (fail-closed).",
            type="service_unavailable",
            code=503,
        ) from exc

    if not record:
        raise ProxyException(
            message=f"Workstation certificate identity '{email}' is not enrolled in Antigravity Control Plane.",
            type="auth_error",
            code=403,
        )

    user_status = str(record.get("status") or "active").strip().lower()
    if user_status != "active":
        raise ProxyException(
            message=f"Access denied: workstation identity '{email}' is '{user_status}'.",
            type="auth_error",
            code=403,
        )

    fingerprint = (
        headers.get(CERT_FINGERPRINT_HEADER, "")
        or leaf_fingerprint
        or hashlib.sha256(email.encode("utf-8")).hexdigest()
    )
    user_id = str(record.get("user_id") or "")
    team_id = str(record.get("team_id") or "")
    bu_id = str(record.get("bu_id") or "bu-unassigned")
    org_id = str(record.get("org_id") or "org-default")
    if not user_id or not team_id:
        raise ProxyException(
            message=f"Workstation identity '{email}' is missing team or user hierarchy mapping.",
            type="auth_error",
            code=403,
        )

    def _opt_positive_int(val: Any) -> Optional[int]:
        if val is None or isinstance(val, bool):
            return None
        try:
            n = int(val)
            return n if n > 0 else None
        except (TypeError, ValueError):
            return None

    tpm_limit = _opt_positive_int(record.get("tpm_limit"))
    rpm_limit = _opt_positive_int(record.get("rpm_limit"))
    max_parallel_requests = _opt_positive_int(record.get("max_parallel_requests"))

    return UserAPIKeyAuth(
        api_key=f"mtls:{fingerprint[:16]}",
        user_id=user_id,
        team_id=team_id,
        tpm_limit=tpm_limit,
        rpm_limit=rpm_limit,
        max_parallel_requests=max_parallel_requests,
        metadata={
            "org_id": org_id,
            "bu_id": bu_id,
            "team_id": team_id,
            "user_id": user_id,
            "user_email": email,
            "auth_phase": "mtls_cert",
            "cert_fingerprint": fingerprint,
        },
    )
