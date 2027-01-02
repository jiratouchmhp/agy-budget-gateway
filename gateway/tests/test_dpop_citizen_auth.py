"""Unit tests for Track 2B: Zero-Exposure ES256 + RFC 9449 DPoP Auth, OTLP citizen_dpop,
callbacks.py kill-switch bypass, and /agy-broker/* IAP Relay.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import sys
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

# Reuse dependency stubs installed by test_callbacks when running outside LiteLLM container
from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

import callbacks  # noqa: E402
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402

try:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils

    HAS_CRYPTOGRAPHY = True
except ImportError:
    HAS_CRYPTOGRAPHY = False


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _generate_p256_keypair(kid: Optional[str] = None) -> Tuple[Any, Dict[str, Any]]:
    priv = ec.generate_private_key(ec.SECP256R1())
    nums = priv.public_key().public_numbers()
    jwk: Dict[str, Any] = {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64url(nums.x.to_bytes(32, "big")),
        "y": _b64url(nums.y.to_bytes(32, "big")),
    }
    if kid is not None:
        jwk["kid"] = kid
        jwk["use"] = "sig"
        jwk["alg"] = "ES256"
    return priv, jwk


def _sign_es256_jwt(priv_key: Any, header: Dict[str, Any], payload: Dict[str, Any]) -> str:
    h_b64 = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    p_b64 = _b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    der_sig = priv_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = asym_utils.decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"{h_b64}.{p_b64}.{_b64url(raw_sig)}"


def _compute_ath(token: str) -> str:
    return _b64url(hashlib.sha256(token.encode("utf-8")).digest())


def _resp_bytes(resp: Any) -> bytes:
    """Read raw response bytes across both Starlette/FastAPI Response (.body) and test stubs (.content)."""
    raw = getattr(resp, "body", None)
    if raw is None:
        raw = getattr(resp, "content", b"")
    if isinstance(raw, (bytes, bytearray)):
        return bytes(raw)
    return str(raw).encode("utf-8")


class FakeAsyncRedis:
    """In-memory async Redis double supporting GET, SET NX EX, HGET, HGETALL, Lua stubs."""

    def __init__(
        self,
        initial: Optional[Dict[str, str]] = None,
        hashes_map: Optional[Dict[str, Dict[str, str]]] = None,
    ) -> None:
        self.kv: Dict[str, str] = dict(initial or {})
        self.ttls: Dict[str, int] = {}
        self.hashes: Dict[str, Dict[str, str]] = {
            k: dict(v) for k, v in (hashes_map or {}).items()
        }
        self.get_calls: List[str] = []

    async def get(self, key: str) -> Optional[str]:
        self.get_calls.append(key)
        return self.kv.get(key)

    async def set(
        self,
        key: str,
        value: str,
        ex: Optional[int] = None,
        nx: bool = False,
    ) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = value
        if ex is not None:
            self.ttls[key] = ex
        return True

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def script_load(self, _src: str) -> str:
        return "fake-sha-1"

    async def evalsha(self, _sha: str, _numkeys: int, *args: Any) -> List[Any]:
        return ["ALLOW", "", 10, ""]


class _FakeRequest:
    def __init__(
        self,
        *,
        method: str = "POST",
        url: str = "https://gw.example.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
        headers: Optional[Dict[str, str]] = None,
        body: bytes = b"",
        query_params: Optional[Dict[str, str]] = None,
    ) -> None:
        self.method = method
        self.url = url
        self.headers = dict(headers or {})
        self._body = body
        self.query_params = query_params

    async def body(self) -> bytes:
        return self._body


class _FakeBqClient:
    def __init__(self) -> None:
        self.inserted: List[Tuple[str, List[Dict[str, Any]]]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.inserted.append((table, list(rows)))
        return []


class _FakeAsyncHttpClient:
    def __init__(self, responder: Any) -> None:
        self.calls: List[Dict[str, Any]] = []
        self._responder = responder
        self.is_closed = False

    async def request(
        self,
        method: str,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        content: Optional[bytes] = None,
    ) -> Any:
        call = {
            "method": method,
            "url": url,
            "headers": dict(headers or {}),
            "content": content,
        }
        self.calls.append(call)
        return self._responder(call)


@unittest.skipUnless(HAS_CRYPTOGRAPHY, "cryptography package not installed")
class DpopCitizenAuthTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.broker_kid = "agy-bk-testkey01"
        self.broker_priv, self.broker_jwk = _generate_p256_keypair(kid=self.broker_kid)
        self.device_priv, self.device_jwk = _generate_p256_keypair()
        self.device_jkt = custom_auth.compute_jwk_thumbprint(self.device_jwk)
        self.device_id = "dev-a1b2c3d4e5f67890abcd"

        self.user_record = {
            "org_id": "org-citizen",
            "bu_id": "bu-digital",
            "team_id": "team-cohort-2026",
            "user_id": "user-citizen-001",
            "user_email": "somchai@citizen.example.org",
            "status": "active",
            "tpm_limit": 180000,
            "rpm_limit": 45,
            "max_parallel_requests": 3,
        }
        self.fake_redis = FakeAsyncRedis(
            initial={
                "agy:broker:jwks": json.dumps({"keys": [self.broker_jwk]}),
                "agy:user_id:user-citizen-001": json.dumps(self.user_record),
            }
        )
        custom_auth._reset_caches_for_tests(self.fake_redis)

    def tearDown(self) -> None:
        custom_auth._reset_caches_for_tests(None)

    def _mint_access_token(
        self,
        *,
        priv: Any = None,
        kid: Optional[str] = None,
        jkt: Optional[str] = None,
        iat: Optional[int] = None,
        exp: Optional[int] = None,
        cohort_exp: Optional[int] = None,
        extra_claims: Optional[Dict[str, Any]] = None,
    ) -> str:
        now = int(time.time())
        t_iat = now if iat is None else iat
        t_exp = t_iat + 900 if exp is None else exp
        payload: Dict[str, Any] = {
            "iss": "agy-control-plane",
            "aud": "agy-gateway",
            "sub": "user-citizen-001",
            "email": "somchai@citizen.example.org",
            "org_id": "org-citizen",
            "bu_id": "bu-digital",
            "team_id": "team-cohort-2026",
            "did": self.device_id,
            "jti": str(uuid.uuid4()),
            "cnf": {"jkt": jkt or self.device_jkt},
            "iat": t_iat,
            "exp": t_exp,
        }
        if cohort_exp is not None:
            payload["cohort_exp"] = cohort_exp
        if extra_claims:
            payload.update(extra_claims)
        compact = _sign_es256_jwt(
            priv or self.broker_priv,
            {"alg": "ES256", "typ": "at+jwt", "kid": kid or self.broker_kid},
            payload,
        )
        return f"agy_bt_{compact}"

    def _mint_dpop(
        self,
        token: str,
        *,
        priv: Any = None,
        jwk: Optional[Dict[str, Any]] = None,
        htm: str = "POST",
        htu: str = "https://gw.example.com/v1beta/models/gemini-4-neon:streamGenerateContent",
        iat: Optional[int] = None,
        jti: Optional[str] = None,
        ath: Optional[str] = None,
        omit_ath: bool = False,
        typ: str = "dpop+jwt",
    ) -> str:
        payload: Dict[str, Any] = {
            "jti": jti or f"dpop-{uuid.uuid4().hex}",
            "htm": htm,
            "htu": htu,
            "iat": int(time.time()) if iat is None else iat,
        }
        if not omit_ath:
            payload["ath"] = _compute_ath(token) if ath is None else ath
        return _sign_es256_jwt(
            priv or self.device_priv,
            {"typ": typ, "alg": "ES256", "jwk": jwk or self.device_jwk},
            payload,
        )

    async def test_rfc7638_thumbprint_and_rfc7515_es256_vector(self) -> None:
        canonical = json.dumps(
            {
                "crv": "P-256",
                "kty": "EC",
                "x": self.device_jwk["x"],
                "y": self.device_jwk["y"],
            },
            separators=(",", ":"),
        )
        expected = _b64url(hashlib.sha256(canonical.encode("utf-8")).digest())
        self.assertEqual(custom_auth.compute_jwk_thumbprint(self.device_jwk), expected)

        # Official RFC 7515 Appendix A.3.1 ES256 JWS + RFC 7638 thumbprint vector
        rfc_jwk = {
            "kty": "EC",
            "crv": "P-256",
            "x": "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
            "y": "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
        }
        rfc_jws = (
            "eyJhbGciOiJFUzI1NiJ9."
            "eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFt"
            "cGxlLmNvbS9pc19yb290Ijp0cnVlfQ."
            "DtEhU3ljbEg8L38VWAfUAqOyKAM6-Xx-F4GawxaepmXFCgfTjDxw5djxLa8ISlSA"
            "pmWQxfKTUJqPP3-Kg6NU1Q"
        )
        _, rfc_pub = custom_auth.validate_p256_public_jwk(rfc_jwk)
        hdr, payload = custom_auth.verify_es256_jws(rfc_jws, rfc_pub)
        self.assertEqual(hdr["alg"], "ES256")
        self.assertEqual(payload["iss"], "joe")
        self.assertEqual(
            custom_auth.compute_jwk_thumbprint(rfc_jwk),
            "oKIywvGUpTVTyxMQ3bwIIeQUudfr_CkLMjCE19ECD-U",
        )

    async def test_expired_and_oversized_lifetime_and_unknown_kid_tokens_rejected_401(self) -> None:
        now = int(time.time())

        # Expired token beyond 10s skew
        tok_expired = self._mint_access_token(iat=now - 1000, exp=now - 30)
        with self.assertRaises(custom_auth.ProxyException) as ctx1:
            await custom_auth.user_api_key_auth(
                _FakeRequest(headers={"DPoP": self._mint_dpop(tok_expired)}), tok_expired
            )
        self.assertEqual(ctx1.exception.code, 401)
        self.assertIn("expired", ctx1.exception.message.lower())

        # Excessively long-lived token (exp - iat > 3660)
        tok_long = self._mint_access_token(iat=now, exp=now + 7200)
        with self.assertRaises(custom_auth.ProxyException) as ctx2:
            await custom_auth.user_api_key_auth(
                _FakeRequest(headers={"DPoP": self._mint_dpop(tok_long)}), tok_long
            )
        self.assertEqual(ctx2.exception.code, 401)

        # Unknown signing kid
        tok_unknown_kid = self._mint_access_token(kid="agy-bk-nonexistent")
        with self.assertRaises(custom_auth.ProxyException) as ctx3:
            await custom_auth.user_api_key_auth(
                _FakeRequest(headers={"DPoP": self._mint_dpop(tok_unknown_kid)}), tok_unknown_kid
            )
        self.assertEqual(ctx3.exception.code, 401)

    async def test_valid_dpop_auth_hydrates_identity_and_velocity_limits(self) -> None:
        token = self._mint_access_token()
        # Simulate TLS termination: client signed https://public-gw/... while gateway sees http://127.0.0.1:8080/...?alt=sse
        dpop = self._mint_dpop(
            token,
            htm="POST",
            htu="https://public-gw.example.org/v1beta/models/gemini-4-neon:streamGenerateContent",
        )
        req = _FakeRequest(
            method="POST",
            url="http://127.0.0.1:8080/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
            headers={
                "Authorization": f"Bearer {token}",
                "DPoP": dpop,
                "User-Agent": "antigravity-cli/1.6.0",
            },
        )
        auth = await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(
            auth.api_key,
            f"dpop:{hashlib.sha256(self.device_id.encode('utf-8')).hexdigest()[:24]}",
        )
        self.assertEqual(auth.user_id, "user-citizen-001")
        self.assertEqual(auth.team_id, "team-cohort-2026")
        self.assertEqual(getattr(auth, "tpm_limit", None), 180000)
        self.assertEqual(getattr(auth, "rpm_limit", None), 45)
        self.assertEqual(getattr(auth, "max_parallel_requests", None), 3)
        self.assertEqual(auth.metadata["org_id"], "org-citizen")
        self.assertEqual(auth.metadata["bu_id"], "bu-digital")
        self.assertEqual(auth.metadata["team_id"], "team-cohort-2026")
        self.assertEqual(auth.metadata["user_id"], "user-citizen-001")
        self.assertEqual(auth.metadata["user_email"], "somchai@citizen.example.org")
        self.assertEqual(auth.metadata["auth_phase"], "citizen_dpop")
        self.assertEqual(auth.metadata["device_id"], self.device_id)

    async def test_jwks_cache_miss_triggers_instant_reload_on_key_rotation(self) -> None:
        # Warm cache with key 1
        token1 = self._mint_access_token()
        req1 = _FakeRequest(headers={"DPoP": self._mint_dpop(token1)})
        await custom_auth.user_api_key_auth(req1, token1)

        # Rotate to key 2 in Redis
        priv2, jwk2 = _generate_p256_keypair(kid="agy-bk-rotated02")
        self.fake_redis.kv["agy:broker:jwks"] = json.dumps({"keys": [self.broker_jwk, jwk2]})
        token2 = self._mint_access_token(priv=priv2, kid="agy-bk-rotated02")
        req2 = _FakeRequest(headers={"DPoP": self._mint_dpop(token2)})
        auth2 = await custom_auth.user_api_key_auth(req2, token2)
        self.assertEqual(auth2.metadata["auth_phase"], "citizen_dpop")

    async def test_broker_jwks_env_fallback_when_redis_jwks_absent(self) -> None:
        del self.fake_redis.kv["agy:broker:jwks"]
        token = self._mint_access_token()
        req = _FakeRequest(headers={"DPoP": self._mint_dpop(token)})
        with mock.patch.dict(
            os.environ,
            {"BROKER_JWKS_JSON": json.dumps({"keys": [self.broker_jwk]})},
            clear=False,
        ):
            auth = await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(auth.metadata["auth_phase"], "citizen_dpop")

    async def test_broker_jwks_http_fallback_when_redis_jwks_absent(self) -> None:
        del self.fake_redis.kv["agy:broker:jwks"]
        token = self._mint_access_token()
        req = _FakeRequest(headers={"DPoP": self._mint_dpop(token)})
        expected_jwks = json.dumps({"keys": [self.broker_jwk]})

        class _FakeJwksHttpClient:
            def __init__(self) -> None:
                self.calls: list[tuple[str, str, dict]] = []

            async def request(self, method: str, url: str, headers: dict | None = None, **_kw):
                self.calls.append((method, url, dict(headers or {})))
                return SimpleNamespace(
                    status_code=200,
                    content=expected_jwks.encode("utf-8"),
                    text=expected_jwks,
                )

        fake_http = _FakeJwksHttpClient()
        relay = otel_ingest.BrokerRelayProxy(
            http_client=fake_http,
            base_url="https://cp.internal.example",
            iam_audience="",
        )
        with (
            mock.patch.dict(
                os.environ,
                {
                    "BROKER_JWKS_JSON": "",
                    "CONTROL_PLANE_INTERNAL_URL": "https://cp.internal.example",
                    "CONTROL_PLANE_IAP_SIGNED_JWT": "false",
                },
                clear=False,
            ),
            mock.patch.object(otel_ingest, "_default_broker_relay", relay),
        ):
            auth = await custom_auth.user_api_key_auth(req, token)

        self.assertEqual(auth.metadata["auth_phase"], "citizen_dpop")
        self.assertEqual(len(fake_http.calls), 1)
        self.assertEqual(fake_http.calls[0][0], "GET")
        self.assertTrue(
            fake_http.calls[0][1].endswith("/api/v1/broker/.well-known/jwks.json")
        )

    def test_all_proxy_exception_call_sites_pass_required_param(self) -> None:
        """Guard against LiteLLM ProxyException.__init__ missing required positional `param`."""
        import ast

        src = (GATEWAY_DIR / "custom_auth.py").read_text(encoding="utf-8")
        tree = ast.parse(src)
        call_count = 0
        missing_param_lines: list[int] = []
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "ProxyException"
            ):
                call_count += 1
                kw_names = {k.arg for k in node.keywords}
                if "param" not in kw_names and len(node.args) < 3:
                    missing_param_lines.append(node.lineno)
        self.assertGreaterEqual(call_count, 40)
        self.assertEqual(
            missing_param_lines,
            [],
            f"ProxyException call sites missing required `param`: {missing_param_lines}",
        )
        # Ensure the local ProxyException stub itself enforces `param` as required
        with self.assertRaises(TypeError):
            custom_auth.ProxyException(message="missing param", type="auth_error", code=401)  # type: ignore[call-arg]

    async def test_missing_dpop_header_rejected_401(self) -> None:
        token = self._mint_access_token()
        req = _FakeRequest(headers={"Authorization": f"Bearer {token}"})
        with self.assertRaises(custom_auth.ProxyException) as ctx:
            await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(ctx.exception.code, 401)
        self.assertIn("DPoP", ctx.exception.message)

    async def test_wrong_key_cnf_jkt_mismatch_rejected_401(self) -> None:
        other_priv, other_jwk = _generate_p256_keypair()
        token = self._mint_access_token()  # bound to self.device_jkt
        dpop = self._mint_dpop(token, priv=other_priv, jwk=other_jwk)
        req = _FakeRequest(headers={"DPoP": dpop})
        with self.assertRaises(custom_auth.ProxyException) as ctx:
            await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(ctx.exception.code, 401)
        self.assertIn("jkt", ctx.exception.message)

    async def test_dpop_forged_signature_with_bound_jwk_rejected_401(self) -> None:
        other_priv, _ = _generate_p256_keypair()
        token = self._mint_access_token()
        # Header advertises bound device_jwk, but signed with attacker's other_priv
        dpop = self._mint_dpop(token, priv=other_priv, jwk=self.device_jwk)
        req = _FakeRequest(headers={"DPoP": dpop})
        with self.assertRaises(custom_auth.ProxyException) as ctx:
            await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(ctx.exception.code, 401)
        self.assertIn("signature", ctx.exception.message.lower())

    async def test_dpop_private_key_d_in_jwk_rejected_401(self) -> None:
        token = self._mint_access_token()
        leaky_jwk = dict(self.device_jwk, d="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        dpop = self._mint_dpop(token, jwk=leaky_jwk)
        req = _FakeRequest(headers={"DPoP": dpop})
        with self.assertRaises(custom_auth.ProxyException) as ctx:
            await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(ctx.exception.code, 401)

    async def test_wrong_ath_htm_htu_and_stale_iat_rejected_401(self) -> None:
        token = self._mint_access_token()

        # Wrong ath
        dpop_bad_ath = self._mint_dpop(token, ath=_compute_ath("agy_bt_other_token"))
        with self.assertRaises(custom_auth.ProxyException) as ctx1:
            await custom_auth.user_api_key_auth(_FakeRequest(headers={"DPoP": dpop_bad_ath}), token)
        self.assertEqual(ctx1.exception.code, 401)
        self.assertIn("ath", ctx1.exception.message)

        # Missing ath
        dpop_no_ath = self._mint_dpop(token, omit_ath=True)
        with self.assertRaises(custom_auth.ProxyException) as ctx_no_ath:
            await custom_auth.user_api_key_auth(_FakeRequest(headers={"DPoP": dpop_no_ath}), token)
        self.assertEqual(ctx_no_ath.exception.code, 401)

        # Wrong htm (GET vs POST)
        dpop_bad_htm = self._mint_dpop(token, htm="GET")
        with self.assertRaises(custom_auth.ProxyException) as ctx2:
            await custom_auth.user_api_key_auth(
                _FakeRequest(method="POST", headers={"DPoP": dpop_bad_htm}), token
            )
        self.assertEqual(ctx2.exception.code, 401)
        self.assertIn("htm", ctx2.exception.message)

        # Wrong htu path
        dpop_bad_htu = self._mint_dpop(
            token, htu="https://gw.example.com/v1beta/models/gemini-4-hydrogen:generateContent"
        )
        with self.assertRaises(custom_auth.ProxyException) as ctx3:
            await custom_auth.user_api_key_auth(
                _FakeRequest(
                    url="https://gw.example.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
                    headers={"DPoP": dpop_bad_htu},
                ),
                token,
            )
        self.assertEqual(ctx3.exception.code, 401)
        self.assertIn("htu", ctx3.exception.message)

        # Stale DPoP iat (> 120s old)
        dpop_stale = self._mint_dpop(token, iat=int(time.time()) - 300)
        with self.assertRaises(custom_auth.ProxyException) as ctx4:
            await custom_auth.user_api_key_auth(_FakeRequest(headers={"DPoP": dpop_stale}), token)
        self.assertEqual(ctx4.exception.code, 401)
        self.assertIn("iat", ctx4.exception.message)

    async def test_replayed_dpop_jti_rejected_401(self) -> None:
        token = self._mint_access_token()
        fixed_jti = "unique-replay-jti-12345"
        dpop = self._mint_dpop(token, jti=fixed_jti)
        req = _FakeRequest(headers={"DPoP": dpop})

        # First call succeeds and records agy:dpop:jti:<did_sha256>:<jti_sha256> with TTL 300 (> 2 * clock_skew)
        auth = await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(auth.user_id, "user-citizen-001")
        did_sha = hashlib.sha256(self.device_id.encode("utf-8")).hexdigest()
        expected_key = f"agy:dpop:jti:{did_sha}:{hashlib.sha256(fixed_jti.encode('utf-8')).hexdigest()}"
        self.assertEqual(self.fake_redis.kv.get(expected_key), "1")
        self.assertEqual(self.fake_redis.ttls.get(expected_key), 300)

        # Immediate replay of exact same DPoP proof fails closed with 401
        with self.assertRaises(custom_auth.ProxyException) as ctx:
            await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(ctx.exception.code, 401)
        self.assertIn("replay", ctx.exception.message.lower())

    async def test_instant_redis_device_revocation_rejected_401(self) -> None:
        self.fake_redis.kv[f"agy:revoked:device:{self.device_id}"] = "1"
        token = self._mint_access_token()
        req = _FakeRequest(headers={"DPoP": self._mint_dpop(token)})
        with self.assertRaises(custom_auth.ProxyException) as ctx:
            await custom_auth.user_api_key_auth(req, token)
        self.assertEqual(ctx.exception.code, 401)
        self.assertIn("DEVICE_REVOKED", ctx.exception.message)

    async def test_expired_cohort_exp_and_suspended_user_rejected_403(self) -> None:
        # 1. cohort_exp claim in JWT expired
        token_expired_cohort = self._mint_access_token(cohort_exp=int(time.time()) - 60)
        req1 = _FakeRequest(headers={"DPoP": self._mint_dpop(token_expired_cohort)})
        with self.assertRaises(custom_auth.ProxyException) as ctx1:
            await custom_auth.user_api_key_auth(req1, token_expired_cohort)
        self.assertEqual(ctx1.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", ctx1.exception.message)

        # 2. cohort_expires_at in Redis user record expired
        custom_auth._reset_caches_for_tests(self.fake_redis)
        self.fake_redis.kv["agy:user_id:user-citizen-001"] = json.dumps(
            {**self.user_record, "cohort_expires_at": "2020-01-01T00:00:00Z"}
        )
        token_ok = self._mint_access_token()
        req2 = _FakeRequest(headers={"DPoP": self._mint_dpop(token_ok)})
        with self.assertRaises(custom_auth.ProxyException) as ctx2:
            await custom_auth.user_api_key_auth(req2, token_ok)
        self.assertEqual(ctx2.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", ctx2.exception.message)

        # 3. Suspended user status in Redis
        custom_auth._reset_caches_for_tests(self.fake_redis)
        self.fake_redis.kv["agy:user_id:user-citizen-001"] = json.dumps(
            {**self.user_record, "status": "suspended"}
        )
        req3 = _FakeRequest(headers={"DPoP": self._mint_dpop(token_ok)})
        with self.assertRaises(custom_auth.ProxyException) as ctx3:
            await custom_auth.user_api_key_auth(req3, token_ok)
        self.assertEqual(ctx3.exception.code, 403)
        self.assertIn("suspended", ctx3.exception.message)

    async def test_enforce_antigravity_client_only_blocks_non_agy_and_allows_agy(self) -> None:
        self.fake_redis.hashes["agy:ops:settings"] = {
            "enforce_antigravity_client_only": "true",
        }
        token = self._mint_access_token()

        # Non-Antigravity client hitting OpenAI endpoint -> 403
        dpop_openai = self._mint_dpop(token, htu="https://gw.example.com/v1/chat/completions")
        req_blocked_path = _FakeRequest(
            url="https://gw.example.com/v1/chat/completions",
            headers={
                "DPoP": dpop_openai,
                "User-Agent": "python-requests/2.32",
            },
        )
        with self.assertRaises(custom_auth.ProxyException) as ctx1:
            await custom_auth.user_api_key_auth(req_blocked_path, token)
        self.assertEqual(ctx1.exception.code, 403)
        self.assertIn("NON_ANTIGRAVITY_CLIENT_BLOCKED", ctx1.exception.message)

        # Non-Antigravity User-Agent hitting /v1beta/ -> 403
        dpop_curl = self._mint_dpop(
            token, htu="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent"
        )
        req_blocked_ua = _FakeRequest(
            url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
            headers={
                "DPoP": dpop_curl,
                "User-Agent": "curl/8.7.1",
            },
        )
        with self.assertRaises(custom_auth.ProxyException) as ctx2:
            await custom_auth.user_api_key_auth(req_blocked_ua, token)
        self.assertEqual(ctx2.exception.code, 403)
        self.assertIn("NON_ANTIGRAVITY_CLIENT_BLOCKED", ctx2.exception.message)

        # Official Antigravity client (via User-Agent) -> ALLOWED
        dpop_agy = self._mint_dpop(
            token, htu="https://gw.example.com/v1beta/models/gemini-4-neon:streamGenerateContent"
        )
        req_allowed_ua = _FakeRequest(
            url="https://gw.example.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
            headers={
                "DPoP": dpop_agy,
                "User-Agent": "antigravity-desktop/1.6.2",
            },
        )
        auth_ok = await custom_auth.user_api_key_auth(req_allowed_ua, token)
        self.assertEqual(auth_ok.metadata["auth_phase"], "citizen_dpop")

        # Official GenAI SDK client (via X-Goog-Api-Client) -> ALLOWED
        dpop_sdk = self._mint_dpop(token, htu="https://gw.example.com/agy-otel/v1/logs")
        req_allowed_sdk = _FakeRequest(
            url="https://gw.example.com/agy-otel/v1/logs",
            headers={
                "DPoP": dpop_sdk,
                "X-Goog-Api-Client": "gl-go/1.24.0 google-genai/1.2.0",
            },
        )
        auth_ok2 = await custom_auth.user_api_key_auth(req_allowed_sdk, token)
        self.assertEqual(auth_ok2.metadata["auth_phase"], "citizen_dpop")

    async def test_otlp_logs_with_dpop_sets_auth_method_citizen_dpop(self) -> None:
        token = self._mint_access_token()
        dpop = self._mint_dpop(
            token,
            htm="POST",
            htu="https://gw.example.com/agy-otel/v1/logs",
        )
        payload = {
            "resourceLogs": [
                {
                    "resource": {
                        "attributes": [
                            {"key": "service.name", "value": {"stringValue": "antigravity"}},
                            {"key": "antigravity.surface", "value": {"stringValue": "cli"}},
                        ]
                    },
                    "scopeLogs": [
                        {
                            "logRecords": [
                                {
                                    "timeUnixNano": "1765790000000000000",
                                    "severityNumber": 9,
                                    "severityText": "INFO",
                                    "body": {"stringValue": "antigravity.tool.execution"},
                                    "attributes": [
                                        {
                                            "key": "event.name",
                                            "value": {"stringValue": "antigravity.tool.execution"},
                                        },
                                        {
                                            "key": "gen_ai.tool.name",
                                            "value": {"stringValue": "read_file"},
                                        },
                                        {
                                            "key": "antigravity.step.status",
                                            "value": {"stringValue": "DONE"},
                                        },
                                    ],
                                }
                            ]
                        }
                    ],
                }
            ]
        }
        req = _FakeRequest(
            method="POST",
            url="https://gw.example.com/agy-otel/v1/logs",
            headers={
                "Authorization": f"Bearer {token}",
                "DPoP": dpop,
                "Content-Type": "application/json",
            },
            body=json.dumps(payload).encode("utf-8"),
        )
        fake_bq = _FakeBqClient()
        sink = otel_ingest.OtlpToolIngestSink(
            bq_client=fake_bq,
            table_fqn="proj.ag_finops.tool_usage_events",
        )
        router = otel_ingest.build_otel_router(sink=sink)
        logs_handler = [r.endpoint for r in router.routes if r.path == "/agy-otel/v1/logs"][0]
        res = await logs_handler(req)
        self.assertEqual(res["acceptedRecords"], 1)
        self.assertEqual(res["persistedRows"], 1)
        rows = fake_bq.inserted[0][1]
        self.assertEqual(rows[0]["auth_method"], "citizen_dpop")
        self.assertEqual(rows[0]["user_email"], "somchai@citizen.example.org")
        self.assertEqual(rows[0]["team_id"], "team-cohort-2026")

    async def test_callbacks_recognizes_citizen_dpop_and_never_blocks_under_phase1_kill_switch(
        self,
    ) -> None:
        dpop_user = SimpleNamespace(
            api_key=f"dpop:{self.device_id[:16]}",
            user_id="user-citizen-001",
            team_id="team-cohort-2026",
            metadata={
                "org_id": "org-citizen",
                "bu_id": "bu-digital",
                "team_id": "team-cohort-2026",
                "user_id": "user-citizen-001",
                "user_email": "somchai@citizen.example.org",
                "auth_phase": "citizen_dpop",
                "device_id": self.device_id,
            },
        )
        self.assertEqual(callbacks._extract_auth_method(dpop_user), "citizen_dpop")
        self.assertEqual(
            callbacks._extract_auth_method(SimpleNamespace(api_key="dpop:abcdef0123456789", metadata={})),
            "citizen_dpop",
        )

        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = FakeAsyncRedis(
            hashes_map={
                "agy:ops:settings": {
                    "allow_phase1_static_keys": "false",
                    "auto_downgrade_enabled": "true",
                    "fail_closed_on_redis_error": "true",
                }
            }
        )
        cb._lua_sha = "fake-sha-1"

        res = await cb.async_pre_call_hook(
            dpop_user,
            None,
            {"model": "gemini-4-hydrogen", "metadata": {}},
            "completion",
        )
        self.assertEqual(res["model"], "gemini-4-hydrogen")
        self.assertEqual(res["metadata"]["_agy_ctx"]["auth_method"], "citizen_dpop")


class BrokerRelayRouterTests(unittest.IsolatedAsyncioTestCase):
    async def test_relay_forwards_all_allowlisted_routes_with_cached_id_token(self) -> None:
        metadata_calls = 0

        def _responder(call: Dict[str, Any]) -> Any:
            nonlocal metadata_calls
            if call["url"].startswith(otel_ingest.GCE_METADATA_IDENTITY_URL):
                metadata_calls += 1
                self.assertEqual(call["headers"].get("Metadata-Flavor"), "Google")
                self.assertIn("audience=https%3A%2F%2Fcontrol-plane.internal", call["url"])
                self.assertIn("format=full", call["url"])
                return SimpleNamespace(
                    status_code=200,
                    content=b"fake-cloud-run-id-token",
                    headers={"Content-Type": "text/plain"},
                )
            if "/setup/install.sh" in call["url"]:
                return SimpleNamespace(
                    status_code=200,
                    content=b"#!/bin/sh\necho ok\n",
                    headers={"Content-Type": "text/x-shellscript; charset=utf-8"},
                )
            if "/setup/binary/" in call["url"]:
                return SimpleNamespace(
                    status_code=200,
                    content=b"\x7fELFbinary",
                    headers={
                        "Content-Type": "application/octet-stream",
                        "Content-Disposition": 'attachment; filename="agy-broker"',
                    },
                )
            return SimpleNamespace(
                status_code=200,
                content=json.dumps({"ok": True, "url": call["url"]}).encode("utf-8"),
                headers={"Content-Type": "application/json; charset=utf-8"},
            )

        fake_http = _FakeAsyncHttpClient(_responder)
        proxy = otel_ingest.BrokerRelayProxy(
            http_client=fake_http,
            base_url="https://control-plane.internal",
            iam_audience="https://control-plane.internal",
        )
        router = otel_ingest.build_broker_relay_router(proxy=proxy)
        route_map = {(r.path, m): r.endpoint for r in router.routes for m in r.methods}

        expected_mappings = [
            ("/agy-broker/setup/install.sh", "GET", "/api/v1/setup/install.sh"),
            ("/agy-broker/setup/install.ps1", "GET", "/api/v1/setup/install.ps1"),
            ("/agy-broker/setup/uninstall.sh", "GET", "/api/v1/setup/uninstall.sh"),
            ("/agy-broker/setup/uninstall.ps1", "GET", "/api/v1/setup/uninstall.ps1"),
            ("/agy-broker/setup/checksums.txt", "GET", "/api/v1/setup/checksums.txt"),
            ("/agy-broker/jwks.json", "GET", "/api/v1/broker/.well-known/jwks.json"),
            ("/agy-broker/device/start", "POST", "/api/v1/broker/device/start"),
            ("/agy-broker/device/poll", "GET", "/api/v1/broker/device/poll"),
            ("/agy-broker/device/complete", "POST", "/api/v1/broker/device/complete"),
            (
                "/agy-broker/device/complete-bootstrap",
                "POST",
                "/api/v1/broker/device/complete-bootstrap",
            ),
            ("/agy-broker/token", "POST", "/api/v1/broker/token"),
            ("/agy-broker/revoke", "POST", "/api/v1/broker/revoke"),
        ]
        self.assertIn(("/agy-broker/setup/binary/{os_name}/{arch}", "GET"), route_map)

        for public_path, method, upstream_path in expected_mappings:
            self.assertIn((public_path, method), route_map)
            handler = route_map[(public_path, method)]
            qparams = {"enrollmentId": "enr-123"} if public_path.endswith("/poll") else None
            headers = {
                "DPoP": "hdr.pay.sig",
                "Content-Type": "application/json",
                "Cookie": "must-not-forward=secret",
            }
            req = _FakeRequest(
                method=method,
                url=f"https://gw.example.com{public_path}",
                headers=headers,
                body=b'{"deviceId":"d1"}' if method == "POST" else b"",
                query_params=qparams,
            )
            resp = await handler(req)
            self.assertEqual(resp.status_code, 200)
            last_call = fake_http.calls[-1]
            self.assertEqual(last_call["method"], method)
            expected_url = f"https://control-plane.internal{upstream_path}"
            if qparams:
                expected_url += "?enrollmentId=enr-123"
            self.assertEqual(last_call["url"], expected_url)
            self.assertEqual(last_call["headers"]["Authorization"], "Bearer fake-cloud-run-id-token")
            self.assertEqual(last_call["headers"]["DPoP"], "hdr.pay.sig")
            self.assertNotIn("Cookie", last_call["headers"])
            self.assertNotIn("cookie", last_call["headers"])

        # Binary route with valid os/arch
        bin_handler = route_map[("/agy-broker/setup/binary/{os_name}/{arch}", "GET")]
        bin_resp = await bin_handler(
            "darwin", "arm64", _FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/binary/darwin/arm64")
        )
        self.assertEqual(bin_resp.status_code, 200)
        self.assertEqual(bin_resp.media_type, "application/octet-stream")
        self.assertEqual(_resp_bytes(bin_resp), b"\x7fELFbinary")
        self.assertEqual(
            fake_http.calls[-1]["url"],
            "https://control-plane.internal/api/v1/setup/binary/darwin/arm64",
        )

        # Metadata ID token MUST be cached across all 13 relayed requests!
        self.assertEqual(metadata_calls, 1)

    async def test_relay_rejects_invalid_binary_params_and_oversized_body(self) -> None:
        fake_http = _FakeAsyncHttpClient(
            lambda _call: SimpleNamespace(status_code=200, content=b"ok", headers={})
        )
        proxy = otel_ingest.BrokerRelayProxy(
            http_client=fake_http,
            base_url="https://control-plane.internal",
            iam_audience="",
        )
        router = otel_ingest.build_broker_relay_router(proxy=proxy)
        route_map = {(r.path, m): r.endpoint for r in router.routes for m in r.methods}

        # Strict regex rejects traversal / unknown os / unknown arch
        bin_handler = route_map[("/agy-broker/setup/binary/{os_name}/{arch}", "GET")]
        for bad_os, bad_arch in (("../etc", "amd64"), ("freebsd", "amd64"), ("linux", "mips"), ("darwin\n", "arm64")):
            with self.assertRaises(otel_ingest.HTTPException) as ctx:
                await bin_handler(bad_os, bad_arch, _FakeRequest(method="GET"))
            self.assertEqual(ctx.exception.status_code, 400)

        # 2 MiB body cap enforced on POST relay routes
        token_handler = route_map[("/agy-broker/token", "POST")]
        oversized = b"x" * (otel_ingest.MAX_BROKER_RELAY_BODY_BYTES + 1)
        with self.assertRaises(otel_ingest.HTTPException) as ctx_big:
            await token_handler(_FakeRequest(method="POST", body=oversized))
        self.assertEqual(ctx_big.exception.status_code, 413)
        self.assertEqual(len(fake_http.calls), 0)

    async def test_relay_setup_manifest_vsix_native_packages_streaming_and_error_passthrough(self) -> None:
        class _FakeStreamingResponse:
            def __init__(
                self,
                *,
                status_code: int,
                chunks: List[bytes],
                headers: Dict[str, str],
            ) -> None:
                self.status_code = status_code
                self._chunks = list(chunks)
                self.headers = dict(headers)
                self.closed = False

            async def aiter_bytes(self, chunk_size: int = 65536):
                for c in self._chunks:
                    yield c

            async def aread(self) -> bytes:
                return b"".join(self._chunks)

            async def aclose(self) -> None:
                self.closed = True

        class _FakeStreamingHttpClient:
            def __init__(self) -> None:
                self.calls: List[Dict[str, Any]] = []
                self.responses: List[_FakeStreamingResponse] = []
                self.is_closed = False

            def build_request(
                self,
                method: str,
                url: str,
                *,
                headers: Optional[Dict[str, str]] = None,
                content: Optional[bytes] = None,
                timeout: Optional[float] = None,
            ) -> Dict[str, Any]:
                return {
                    "method": method,
                    "url": url,
                    "headers": dict(headers or {}),
                    "content": content,
                    "timeout": timeout,
                }

            async def send(self, req: Dict[str, Any], *, stream: bool = False) -> _FakeStreamingResponse:
                self.calls.append({**req, "stream": stream})
                url = req["url"]
                if url.endswith("/api/v1/setup/extension.vsix"):
                    resp = _FakeStreamingResponse(
                        status_code=200,
                        chunks=[b"PK\x03\x04vsix-", b"chunk-2"],
                        headers={
                            "Content-Type": "application/vsix",
                            "Content-Disposition": 'attachment; filename="agy-connect-1.0.0.vsix"',
                            "Content-Length": "16",
                        },
                    )
                elif url.endswith("/api/v1/setup/package/linux-deb-amd64"):
                    resp = _FakeStreamingResponse(
                        status_code=200,
                        chunks=[b"!<arch>\n", b"debian-binary"],
                        headers={
                            "Content-Type": "application/vnd.debian.binary-package",
                            "Content-Disposition": 'attachment; filename="agy-connect-linux-amd64.deb"',
                        },
                    )
                elif url.endswith("/api/v1/setup/package/missing-pkg"):
                    resp = _FakeStreamingResponse(
                        status_code=404,
                        chunks=[json.dumps({"error": "Package not found", "code": "PACKAGE_NOT_FOUND"}).encode("utf-8")],
                        headers={"Content-Type": "application/json"},
                    )
                elif url.endswith("/api/v1/setup/package/oversized-pkg"):
                    resp = _FakeStreamingResponse(
                        status_code=200,
                        chunks=[b"x" * 16],
                        headers={
                            "Content-Type": "application/octet-stream",
                            "Content-Length": str(otel_ingest.MAX_BROKER_RELAY_DOWNLOAD_BYTES + 1),
                        },
                    )
                else:
                    resp = _FakeStreamingResponse(status_code=404, chunks=[b'{"error":"not found"}'], headers={"Content-Type": "application/json"})
                self.responses.append(resp)
                return resp

            async def request(
                self,
                method: str,
                url: str,
                *,
                headers: Optional[Dict[str, str]] = None,
                content: Optional[bytes] = None,
            ) -> Any:
                self.calls.append({"method": method, "url": url, "headers": dict(headers or {}), "content": content, "stream": False})
                if url.endswith("/api/v1/setup/manifest"):
                    return SimpleNamespace(
                        status_code=200,
                        content=json.dumps({"version": "1.0.0", "packages": {"deb": "/agy-broker/setup/package/linux-deb-amd64"}}).encode("utf-8"),
                        headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60"},
                    )
                if url.endswith("/api/v1/setup/install.sh"):
                    return SimpleNamespace(
                        status_code=403,
                        content=json.dumps({
                            "error": "Pipe-to-shell scripts are disabled by citizen-safe policy; use signed native installers.",
                            "code": "PIPE_TO_SHELL_DISABLED",
                        }).encode("utf-8"),
                        headers={"Content-Type": "application/json; charset=utf-8"},
                    )
                return SimpleNamespace(
                    status_code=404,
                    content=json.dumps({"error": "Not found", "code": "NOT_FOUND"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )

        fake_client = _FakeStreamingHttpClient()
        proxy = otel_ingest.BrokerRelayProxy(
            http_client=fake_client,
            base_url="https://control-plane.internal",
            iam_audience="",
        )
        router = otel_ingest.build_broker_relay_router(proxy=proxy)
        route_map = {(r.path, m): r.endpoint for r in router.routes for m in r.methods}

        # 1. GET /agy-broker/setup/manifest -> /api/v1/setup/manifest
        manifest_handler = route_map[("/agy-broker/setup/manifest", "GET")]
        manifest_resp = await manifest_handler(_FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/manifest"))
        self.assertEqual(manifest_resp.status_code, 200)
        self.assertEqual(manifest_resp.media_type, "application/json")
        self.assertEqual(json.loads(_resp_bytes(manifest_resp).decode("utf-8"))["version"], "1.0.0")
        self.assertEqual(fake_client.calls[-1]["url"], "https://control-plane.internal/api/v1/setup/manifest")
        self.assertEqual(fake_client.calls[-1]["headers"].get("X-AGY-Broker-Relay"), "true")

        # 2. GET /agy-broker/setup/extension.vsix streams with original Content-Type & Content-Disposition
        vsix_handler = route_map[("/agy-broker/setup/extension.vsix", "GET")]
        vsix_resp = await vsix_handler(_FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/extension.vsix"))
        self.assertEqual(vsix_resp.status_code, 200)
        self.assertEqual(vsix_resp.media_type, "application/vsix")
        self.assertEqual(vsix_resp.headers.get("content-disposition"), 'attachment; filename="agy-connect-1.0.0.vsix"')
        self.assertTrue(fake_client.calls[-1]["stream"])
        self.assertEqual(fake_client.calls[-1]["timeout"], otel_ingest.BROKER_RELAY_DOWNLOAD_TIMEOUT_SEC)
        collected_vsix = b"".join([chunk async for chunk in vsix_resp.body_iterator])
        self.assertEqual(collected_vsix, b"PK\x03\x04vsix-chunk-2")
        self.assertTrue(fake_client.responses[-1].closed)

        # 3. GET /agy-broker/setup/package/{pkg_format} streams native packages (.deb/.rpm/.pkg/.msi)
        pkg_handler = route_map[("/agy-broker/setup/package/{pkg_format}", "GET")]
        deb_resp = await pkg_handler(
            "linux-deb-amd64",
            _FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/package/linux-deb-amd64"),
        )
        self.assertEqual(deb_resp.status_code, 200)
        self.assertEqual(deb_resp.media_type, "application/vnd.debian.binary-package")
        self.assertEqual(deb_resp.headers.get("content-disposition"), 'attachment; filename="agy-connect-linux-amd64.deb"')
        collected_deb = b"".join([chunk async for chunk in deb_resp.body_iterator])
        self.assertEqual(collected_deb, b"!<arch>\ndebian-binary")
        self.assertTrue(fake_client.responses[-1].closed)

        # 4. Reject invalid / path-traversal package format segments without contacting upstream
        calls_before = len(fake_client.calls)
        for bad_fmt in ("../etc", "..", "linux/deb", "LINUX-DEB", "linux_deb", "deb\n", "", "a" * 65, "deb;id"):
            with self.assertRaises(otel_ingest.HTTPException) as ctx_bad:
                await pkg_handler(bad_fmt, _FakeRequest(method="GET"))
            self.assertEqual(ctx_bad.exception.status_code, 400)
        self.assertEqual(len(fake_client.calls), calls_before)

        # 5. Propagate upstream 403 PIPE_TO_SHELL_DISABLED JSON body & status code intact
        install_sh_handler = route_map[("/agy-broker/setup/install.sh", "GET")]
        resp_403 = await install_sh_handler(_FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/install.sh"))
        self.assertEqual(resp_403.status_code, 403)
        self.assertEqual(resp_403.media_type, "application/json")
        body_403 = json.loads(_resp_bytes(resp_403).decode("utf-8"))
        self.assertEqual(body_403["code"], "PIPE_TO_SHELL_DISABLED")

        # 6. Propagate upstream 404 JSON body & status code intact on streaming package route
        resp_404 = await pkg_handler(
            "missing-pkg",
            _FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/package/missing-pkg"),
        )
        self.assertEqual(resp_404.status_code, 404)
        self.assertEqual(json.loads(_resp_bytes(resp_404).decode("utf-8"))["code"], "PACKAGE_NOT_FOUND")
        self.assertTrue(fake_client.responses[-1].closed)

        # 7. Reject oversized binary download cleanly (502) and close upstream stream
        with self.assertRaises(otel_ingest.HTTPException) as ctx_over:
            await pkg_handler(
                "oversized-pkg",
                _FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/package/oversized-pkg"),
            )
        self.assertEqual(ctx_over.exception.status_code, 502)
        self.assertTrue(fake_client.responses[-1].closed)

    async def test_relay_setup_package_preserves_302_redirect_and_location_header(self) -> None:
        mirror_url = (
            "https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway/"
            "releases/download/v1.1.0/agy-connect-macos-universal.pkg"
        )

        class _RedirectStreamResponse:
            def __init__(self) -> None:
                self.status_code = 302
                self.headers = {
                    "Location": mirror_url,
                    "Cache-Control": "no-store",
                }
                self.closed = False

            async def aread(self) -> bytes:
                return b""

            async def aclose(self) -> None:
                self.closed = True

        class _RedirectStreamingClient:
            def __init__(self) -> None:
                self.calls: List[Dict[str, Any]] = []
                self.responses: List[_RedirectStreamResponse] = []
                self.is_closed = False

            def build_request(
                self,
                method: str,
                url: str,
                *,
                headers: Optional[Dict[str, str]] = None,
                content: Optional[bytes] = None,
                timeout: Optional[float] = None,
            ) -> Dict[str, Any]:
                return {
                    "method": method,
                    "url": url,
                    "headers": dict(headers or {}),
                    "content": content,
                    "timeout": timeout,
                }

            async def send(
                self,
                req: Dict[str, Any],
                *,
                stream: bool = False,
                follow_redirects: bool = True,
            ) -> _RedirectStreamResponse:
                self.calls.append({**req, "stream": stream, "follow_redirects": follow_redirects})
                resp = _RedirectStreamResponse()
                self.responses.append(resp)
                return resp

        stream_client = _RedirectStreamingClient()
        proxy_stream = otel_ingest.BrokerRelayProxy(
            http_client=stream_client,
            base_url="https://control-plane.internal",
            iam_audience="",
        )
        router_stream = otel_ingest.build_broker_relay_router(proxy=proxy_stream)
        pkg_handler = next(
            r.endpoint for r in router_stream.routes if r.path == "/agy-broker/setup/package/{pkg_format}"
        )

        resp = await pkg_handler(
            "macos-pkg",
            _FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/package/macos-pkg"),
        )
        self.assertEqual(resp.status_code, 302)
        self.assertEqual(resp.headers.get("location"), mirror_url)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        self.assertEqual(
            stream_client.calls[-1]["url"],
            "https://control-plane.internal/api/v1/setup/package/macos-pkg",
        )
        self.assertFalse(stream_client.calls[-1]["follow_redirects"])
        self.assertTrue(stream_client.responses[-1].closed)

        # Also verify non-streaming fallback client passes follow_redirects=False and preserves Location
        class _RedirectRequestOnlyClient:
            def __init__(self) -> None:
                self.calls: List[Dict[str, Any]] = []
                self.is_closed = False

            async def request(
                self,
                method: str,
                url: str,
                *,
                headers: Optional[Dict[str, str]] = None,
                content: Optional[bytes] = None,
                follow_redirects: bool = True,
            ) -> Any:
                self.calls.append(
                    {
                        "method": method,
                        "url": url,
                        "headers": dict(headers or {}),
                        "content": content,
                        "follow_redirects": follow_redirects,
                    }
                )
                return SimpleNamespace(
                    status_code=302,
                    content=b"",
                    headers={"Location": mirror_url, "Cache-Control": "no-store"},
                )

        req_client = _RedirectRequestOnlyClient()
        proxy_req = otel_ingest.BrokerRelayProxy(
            http_client=req_client,
            base_url="https://control-plane.internal",
            iam_audience="",
        )
        router_req = otel_ingest.build_broker_relay_router(proxy=proxy_req)
        pkg_handler_req = next(
            r.endpoint for r in router_req.routes if r.path == "/agy-broker/setup/package/{pkg_format}"
        )
        resp_req = await pkg_handler_req(
            "macos-pkg",
            _FakeRequest(method="GET", url="https://gw.example.com/agy-broker/setup/package/macos-pkg"),
        )
        self.assertEqual(resp_req.status_code, 302)
        self.assertEqual(resp_req.headers.get("location"), mirror_url)
        self.assertEqual(resp_req.headers.get("cache-control"), "no-store")
        self.assertFalse(req_client.calls[-1]["follow_redirects"])

    async def test_try_register_routes_mounts_both_otel_and_broker_routers(self) -> None:
        included: List[Any] = []

        class _FakeApp:
            routes: List[Any] = []

            def include_router(self, router: Any) -> None:
                included.append(router)
                self.routes.extend(router.routes)

        fake_app = _FakeApp()
        fake_proxy_server = SimpleNamespace(app=fake_app)
        prev_registered = otel_ingest._routes_registered
        otel_ingest._routes_registered = False
        try:
            with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy_server}):
                ok = otel_ingest.try_register_routes()
            self.assertTrue(ok)
            prefixes = [r.prefix for r in included]
            self.assertIn("/agy-otel", prefixes)
            self.assertIn("/agy-broker", prefixes)
            paths = {r.path for r in fake_app.routes}
            self.assertIn("/agy-otel/v1/logs", paths)
            self.assertIn("/agy-broker/jwks.json", paths)
            self.assertIn("/agy-broker/.well-known/jwks.json", paths)
            self.assertIn("/agy-broker/device/complete-bootstrap", paths)
            self.assertIn("/agy-broker/me/usage", paths)
        finally:
            otel_ingest._routes_registered = prev_registered

    async def test_relay_well_known_jwks_forwards_to_upstream_jwks_and_returns_200(self) -> None:
        jwks_payload = json.dumps({"keys": [{"kty": "EC", "crv": "P-256", "kid": "agy-bk-1"}]})

        def _responder(call: Dict[str, Any]) -> Any:
            return SimpleNamespace(
                status_code=200,
                content=jwks_payload.encode("utf-8"),
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "public, max-age=300",
                },
            )

        fake_http = _FakeAsyncHttpClient(_responder)
        proxy = otel_ingest.BrokerRelayProxy(
            http_client=fake_http,
            base_url="https://control-plane.internal",
            iam_audience="",
        )
        router = otel_ingest.build_broker_relay_router(proxy=proxy)
        route_map = {(r.path, m): r.endpoint for r in router.routes for m in r.methods}
        self.assertIn(("/agy-broker/.well-known/jwks.json", "GET"), route_map)

        handler = route_map[("/agy-broker/.well-known/jwks.json", "GET")]
        resp = await handler(
            _FakeRequest(
                method="GET",
                url="https://gw.example.com/agy-broker/.well-known/jwks.json",
                headers={"Accept": "application/json"},
            )
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.media_type, "application/json")
        self.assertEqual(json.loads(_resp_bytes(resp).decode("utf-8"))["keys"][0]["kid"], "agy-bk-1")
        self.assertEqual(len(fake_http.calls), 1)
        self.assertEqual(fake_http.calls[0]["method"], "GET")
        self.assertEqual(
            fake_http.calls[0]["url"],
            "https://control-plane.internal/api/v1/broker/.well-known/jwks.json",
        )
        self.assertEqual(fake_http.calls[0]["headers"].get("X-AGY-Broker-Relay"), "true")

    async def test_admin_ui_lockdown_blocks_unused_oauth_endpoints_and_allows_broker_and_llm_paths(
        self,
    ) -> None:
        downstream_paths: List[str] = []

        async def _downstream_asgi(scope: Any, receive: Any, send: Any) -> None:
            downstream_paths.append(str(scope.get("path", "")))
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok"})

        asgi_app = otel_ingest._AdminUiLockdownASGI(_downstream_asgi)

        async def _recv() -> Dict[str, Any]:
            return {"type": "http.request", "body": b""}

        for blocked_path in ("/register", "/authorize", "/token", "/register/", "/TOKEN"):
            events: List[Dict[str, Any]] = []

            async def _send_blocked(ev: Dict[str, Any], bucket: List[Dict[str, Any]] = events) -> None:
                bucket.append(ev)

            await asgi_app({"type": "http", "path": blocked_path}, _recv, _send_blocked)
            self.assertEqual(events[0]["status"], 404, f"Expected 404 for {blocked_path}")
            self.assertEqual(json.loads(events[1]["body"].decode("utf-8")), {"detail": "Not Found"})
        self.assertEqual(downstream_paths, [])

        allowed_paths = [
            "/agy-broker/token",
            "/agy-broker/.well-known/jwks.json",
            "/v1/chat/completions",
        ]
        for allowed_path in allowed_paths:
            events = []

            async def _send_allowed(ev: Dict[str, Any], bucket: List[Dict[str, Any]] = events) -> None:
                bucket.append(ev)

            await asgi_app({"type": "http", "path": allowed_path}, _recv, _send_allowed)
            self.assertEqual(events[0]["status"], 200, f"Expected 200 pass-through for {allowed_path}")
        self.assertEqual(downstream_paths, allowed_paths)

    async def test_relay_me_usage_forwards_broker_token_dpop_and_iap_signed_jwt(self) -> None:
        def _responder(call: Dict[str, Any]) -> Any:
            url = call["url"]
            if url == otel_ingest.GCE_METADATA_EMAIL_URL:
                return SimpleNamespace(
                    status_code=200,
                    content=b"gw-sa@project.iam.gserviceaccount.com",
                    headers={"Content-Type": "text/plain"},
                )
            if url == otel_ingest.GCE_METADATA_TOKEN_URL:
                return SimpleNamespace(
                    status_code=200,
                    content=json.dumps({"access_token": "meta-access-tok"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )
            if ":signJwt" in url:
                return SimpleNamespace(
                    status_code=200,
                    content=json.dumps({"signedJwt": "signed-iap-sa-jwt"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )
            return SimpleNamespace(
                status_code=200,
                content=json.dumps({"user": {"userId": "u-1"}, "syncedAt": "2026-12-18T05:00:00.000Z"}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                },
            )

        fake_http = _FakeAsyncHttpClient(_responder)
        proxy = otel_ingest.BrokerRelayProxy(
            http_client=fake_http,
            base_url="https://control-plane.internal",
            iam_audience="https://control-plane.internal/*",
        )
        router = otel_ingest.build_broker_relay_router(proxy=proxy)
        route_map = {(r.path, m): r.endpoint for r in router.routes for m in r.methods}
        self.assertIn(("/agy-broker/me/usage", "GET"), route_map)
        usage_handler = route_map[("/agy-broker/me/usage", "GET")]

        # 1. Bearer agy_bt_... -> copied to X-AGY-Broker-Access-Token, DPoP preserved, Authorization = IAP JWT
        broker_tok = "agy_bt_hdr.payload.sig123"
        resp = await usage_handler(
            _FakeRequest(
                method="GET",
                url="https://gw.example.com/agy-broker/me/usage",
                headers={
                    "Authorization": f"Bearer {broker_tok}",
                    "DPoP": "dpop.proof.jwt",
                    "Cookie": "must-not-forward=1",
                },
            )
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        upstream_call = fake_http.calls[-1]
        self.assertEqual(upstream_call["method"], "GET")
        self.assertEqual(upstream_call["url"], "https://control-plane.internal/api/v1/broker/me/usage")
        self.assertEqual(upstream_call["headers"]["X-AGY-Broker-Relay"], "true")
        self.assertEqual(upstream_call["headers"]["X-AGY-Broker-Access-Token"], broker_tok)
        self.assertEqual(upstream_call["headers"]["DPoP"], "dpop.proof.jwt")
        self.assertEqual(upstream_call["headers"]["Authorization"], "Bearer signed-iap-sa-jwt")
        self.assertNotIn("Cookie", upstream_call["headers"])

        # 2. Case-insensitive DPoP scheme (DPoP agy_bt_...) is also extracted
        broker_tok2 = "agy_bt_dpopscheme.payload.sig456"
        resp2 = await usage_handler(
            _FakeRequest(
                method="GET",
                url="https://gw.example.com/agy-broker/me/usage",
                headers={
                    "Authorization": f"dPoP   {broker_tok2}",
                    "DPoP": "dpop.proof.jwt2",
                },
            )
        )
        self.assertEqual(resp2.status_code, 200)
        self.assertEqual(fake_http.calls[-1]["headers"]["X-AGY-Broker-Access-Token"], broker_tok2)
        self.assertEqual(fake_http.calls[-1]["headers"]["Authorization"], "Bearer signed-iap-sa-jwt")

        # 3. Pre-existing X-AGY-Broker-Access-Token starting with agy_bt_ is preserved
        broker_tok3 = "agy_bt_direct.payload.sig789"
        resp3 = await usage_handler(
            _FakeRequest(
                method="GET",
                url="https://gw.example.com/agy-broker/me/usage",
                headers={
                    "X-AGY-Broker-Access-Token": broker_tok3,
                    "DPoP": "dpop.proof.jwt3",
                },
            )
        )
        self.assertEqual(resp3.status_code, 200)
        self.assertEqual(fake_http.calls[-1]["headers"]["X-AGY-Broker-Access-Token"], broker_tok3)

        # 4. Non-agy_bt_ Authorization or spoofed headers are NOT forwarded as X-AGY-Broker-Access-Token
        for bad_headers in (
            {"Authorization": "Bearer sk-virtual-key-12345"},
            {"Authorization": "Basic dXNlcjpwYXNz"},
            {"Authorization": "DPoP not_a_broker_token"},
            {"Authorization": "Bearer agy_bt_"},
            {"Authorization": "Bearer agy_bt_has space"},
            {"X-AGY-Broker-Access-Token": "sk-not-broker-token"},
        ):
            bad_resp = await usage_handler(
                _FakeRequest(
                    method="GET",
                    url="https://gw.example.com/agy-broker/me/usage",
                    headers=bad_headers,
                )
            )
            self.assertEqual(bad_resp.status_code, 200)
            self.assertNotIn("X-AGY-Broker-Access-Token", fake_http.calls[-1]["headers"])
            self.assertEqual(fake_http.calls[-1]["headers"]["Authorization"], "Bearer signed-iap-sa-jwt")

        # 5. Other relay routes (forward_broker_token=False) never forward X-AGY-Broker-Access-Token
        token_handler = route_map[("/agy-broker/token", "POST")]
        await token_handler(
            _FakeRequest(
                method="POST",
                url="https://gw.example.com/agy-broker/token",
                headers={
                    "Authorization": f"Bearer {broker_tok}",
                    "X-AGY-Broker-Access-Token": broker_tok,
                },
                body=b"{}",
            )
        )
        self.assertNotIn("X-AGY-Broker-Access-Token", fake_http.calls[-1]["headers"])


class LiveUserBudgetHeaderTests(unittest.IsolatedAsyncioTestCase):
    def _make_user(self) -> SimpleNamespace:
        return SimpleNamespace(
            api_key="dpop:dev0123456789ab",
            user_id="user-usage-001",
            team_id="team-eng",
            metadata={
                "org_id": "org-acme",
                "bu_id": "bu-platform",
                "team_id": "team-eng",
                "user_id": "user-usage-001",
                "user_email": "dev@corp.example.org",
                "auth_phase": "citizen_dpop",
            },
        )

    async def test_response_headers_emit_user_budget_snapshot_for_capped_and_uncapped_users(
        self,
    ) -> None:
        class _SnapshotRedis(FakeAsyncRedis):
            def __init__(self, check_result: List[Any]) -> None:
                super().__init__()
                self._check_result = check_result

            async def evalsha(self, _sha: str, _numkeys: int, *args: Any) -> List[Any]:
                return list(self._check_result)

        user = self._make_user()

        # 1. Capped monthly ($2.27 / $200.00 = 1.1%) + capped daily ($0.42 / $25.00 = 1.7%)
        capped_redis = _SnapshotRedis(["ALLOW", "", 2, "", "2270000|200000000|0|420000|25000000|0"])
        cb_capped = callbacks.HierarchicalBudgetCallback()
        cb_capped._redis = capped_redis
        cb_capped._lua_sha = "fake-sha-snap"

        out_capped = await cb_capped.async_pre_call_hook(
            user, None, {"model": "gemini-4-hydrogen", "metadata": {}}, "completion"
        )
        ctx_capped = out_capped["metadata"]["_agy_ctx"]
        self.assertAlmostEqual(ctx_capped["user_monthly_spend_usd"], 2.27, places=4)
        self.assertAlmostEqual(ctx_capped["user_monthly_limit_usd"], 200.0, places=2)
        self.assertFalse(ctx_capped["user_monthly_uncapped"])
        self.assertAlmostEqual(ctx_capped["user_monthly_pct"], 1.1, places=1)
        self.assertAlmostEqual(ctx_capped["user_daily_spend_usd"], 0.42, places=4)
        self.assertAlmostEqual(ctx_capped["user_daily_pct"], 1.7, places=1)
        self.assertEqual(capped_redis.get_calls, [])

        hdrs_capped = await cb_capped.async_post_call_response_headers_hook(out_capped, user, None)
        self.assertEqual(hdrs_capped["X-AGY-Budget-Action"], "allowed")
        self.assertEqual(hdrs_capped["X-AGY-User-Spend-Usd"], "2.2700")
        self.assertEqual(hdrs_capped["X-AGY-User-Limit-Usd"], "200.00")
        self.assertEqual(hdrs_capped["X-AGY-User-Pct"], "1.1")
        self.assertEqual(hdrs_capped["X-AGY-User-Daily-Spend-Usd"], "0.4200")
        self.assertEqual(hdrs_capped["X-AGY-User-Daily-Pct"], "1.7")

        # 2. Uncapped monthly ($12.50, uncapped) + NO daily cap configured ($1.25 daily spend)
        uncapped_redis = _SnapshotRedis(["ALLOW", "", 0, "", "12500000|-1|1|1250000|-1|0"])
        cb_uncapped = callbacks.HierarchicalBudgetCallback()
        cb_uncapped._redis = uncapped_redis
        cb_uncapped._lua_sha = "fake-sha-snap"

        out_uncapped = await cb_uncapped.async_pre_call_hook(
            user, None, {"model": "gemini-4-neon", "metadata": {}}, "completion"
        )
        ctx_uncapped = out_uncapped["metadata"]["_agy_ctx"]
        self.assertTrue(ctx_uncapped["user_monthly_uncapped"])
        self.assertIsNone(ctx_uncapped["user_monthly_limit_usd"])
        self.assertEqual(ctx_uncapped["user_monthly_pct"], 0.0)
        self.assertAlmostEqual(ctx_uncapped["user_daily_spend_usd"], 1.25, places=4)
        self.assertIsNone(ctx_uncapped["user_daily_pct"])

        hdrs_uncapped = await cb_uncapped.async_post_call_response_headers_hook(
            out_uncapped, user, None
        )
        self.assertEqual(hdrs_uncapped["X-AGY-User-Spend-Usd"], "12.5000")
        self.assertEqual(hdrs_uncapped["X-AGY-User-Limit-Usd"], "uncapped")
        self.assertEqual(hdrs_uncapped["X-AGY-User-Pct"], "0.0")
        self.assertEqual(hdrs_uncapped["X-AGY-User-Daily-Spend-Usd"], "1.2500")
        self.assertNotIn("X-AGY-User-Daily-Pct", hdrs_uncapped)

        # 3. Uncapped monthly WITH daily cap configured ($1.25 / $25.00 = 5.0%)
        uncapped_daily_redis = _SnapshotRedis(
            ["ALLOW", "", 5, "", "12500000|-1|1|1250000|25000000|0"]
        )
        cb_uncapped_daily = callbacks.HierarchicalBudgetCallback()
        cb_uncapped_daily._redis = uncapped_daily_redis
        cb_uncapped_daily._lua_sha = "fake-sha-snap"
        out_ud = await cb_uncapped_daily.async_pre_call_hook(
            user, None, {"model": "gemini-4-neon", "metadata": {}}, "completion"
        )
        hdrs_ud = await cb_uncapped_daily.async_post_call_response_headers_hook(out_ud, user, None)
        self.assertEqual(hdrs_ud["X-AGY-User-Limit-Usd"], "uncapped")
        self.assertEqual(hdrs_ud["X-AGY-User-Pct"], "0.0")
        self.assertEqual(hdrs_ud["X-AGY-User-Daily-Spend-Usd"], "1.2500")
        self.assertEqual(hdrs_ud["X-AGY-User-Daily-Pct"], "5.0")

    async def test_429_budget_block_attaches_live_user_budget_headers(self) -> None:
        class _BlockingSnapshotRedis(FakeAsyncRedis):
            async def evalsha(self, _sha: str, _numkeys: int, *args: Any) -> List[Any]:
                return [
                    "BLOCK",
                    "user_monthly",
                    100,
                    "user_monthly:100:100",
                    "200050000|200000000|0|15000000|25000000|0",
                ]

        fake_redis = _BlockingSnapshotRedis()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "fake-sha-block"
        user = self._make_user()

        with self.assertRaises(callbacks.HTTPException) as cm:
            await cb.async_pre_call_hook(
                user, None, {"model": "gemini-4-neon", "metadata": {}}, "completion"
            )
        exc = cm.exception
        self.assertEqual(exc.status_code, 429)
        self.assertIsNotNone(exc.headers)
        self.assertEqual(exc.headers["X-AGY-Requested-Model"], "gemini-4-neon")
        self.assertEqual(exc.headers["X-AGY-Served-Model"], "gemini-4-neon")
        self.assertEqual(exc.headers["X-AGY-Budget-Action"], "blocked")
        self.assertEqual(exc.headers["X-AGY-Triggered-Scope"], "user_monthly")
        self.assertTrue(exc.headers["X-AGY-Request-Id"])
        self.assertTrue(exc.headers["X-AGY-Trace-Id"])
        self.assertEqual(exc.headers["X-AGY-User-Spend-Usd"], "200.0500")
        self.assertEqual(exc.headers["X-AGY-User-Limit-Usd"], "200.00")
        self.assertEqual(exc.headers["X-AGY-User-Pct"], "100.0")
        self.assertEqual(exc.headers["X-AGY-User-Daily-Spend-Usd"], "15.0000")
        self.assertEqual(exc.headers["X-AGY-User-Daily-Pct"], "60.0")

    def test_augmented_budget_lua_executes_user_snapshot_in_lua_vm(self) -> None:
        try:
            vm = _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:
            if os.getenv("CI", "").strip().lower() == "true":
                raise
            self.skipTest(f"Skipping dynamic Lua VM execution outside CI: {exc}")

        cb = callbacks.HierarchicalBudgetCallback()
        lua_source = cb._lua_source

        scopes = ["user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly"]
        tags = ["u1:2026-12-18", "u1:2026-12", "t1:2026-12", "b1:2026-12", "o1:2026-12"]
        check_keys: List[str] = []
        settle_keys: List[str] = []
        for s, t in zip(scopes, tags):
            sk = f"agy:spend:{s}:{t}"
            ik = f"agy:inflight:{s}:{t}"
            pk = f"agy:policy:{s}"
            check_keys.extend([sk, ik, pk])
            settle_keys.extend([sk, ik])

        now_ts = 1_797_571_200
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org_monthly"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu_monthly"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team_monthly"] = {"monthly_uncapped": "1"}
        # 1. Capped user: monthly $100 base + $100 active topup = $200; daily $25
        vm.hashes["agy:policy:user_monthly"] = {
            "limit_micro_usd": "100000000",
            "monthly_uncapped": "0",
            "active_topups_json": json.dumps(
                [{"amount_micro_usd": 100000000, "expires_epoch": now_ts + 86400}]
            ),
            "alert1_pct": "70",
            "alert2_pct": "85",
            "downgrade_pct": "90",
            "hard_stop_pct": "100",
        }
        vm.hashes["agy:policy:user_daily"] = {
            "limit_micro_usd": "25000000",
            "monthly_uncapped": "0",
            "alert1_pct": "70",
            "alert2_pct": "85",
            "downgrade_pct": "90",
            "hard_stop_pct": "100",
        }
        vm.kv["agy:spend:user_monthly:u1:2026-12"] = "2260000"  # $2.26
        vm.kv["agy:spend:user_daily:u1:2026-12-18"] = "410000"  # $0.41

        res1 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-1", "3600"],
        )
        self.assertEqual(res1[0], "ALLOW")
        self.assertEqual(len(res1), 11)
        snap1 = callbacks.HierarchicalBudgetCallback._parse_user_budget_snapshot(res1[4])
        self.assertAlmostEqual(snap1["user_monthly_spend_usd"], 2.27, places=4)
        self.assertAlmostEqual(snap1["user_monthly_limit_usd"], 200.0, places=2)
        self.assertFalse(snap1["user_monthly_uncapped"])
        self.assertAlmostEqual(snap1["user_monthly_pct"], 1.1, places=1)
        self.assertAlmostEqual(snap1["user_daily_spend_usd"], 0.42, places=4)
        self.assertAlmostEqual(snap1["user_daily_pct"], 1.7, places=1)

        # SETTLE still returns ["OK"]
        settle_res = vm.eval_script(
            lua_source,
            settle_keys,
            ["SETTLE", "10000", "10000", "172800", "3888000", "3888000", "3888000", "3888000", "req-1"],
        )
        self.assertEqual(settle_res, ["OK"])

        # 2. Uncapped monthly user (monthly_uncapped="1" overrides limit_micro_usd) + no daily cap
        vm.hashes["agy:policy:user_monthly"]["monthly_uncapped"] = "1"
        del vm.hashes["agy:policy:user_daily"]
        res2 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-2", "3600"],
        )
        self.assertEqual(res2[0], "ALLOW")
        snap2 = callbacks.HierarchicalBudgetCallback._parse_user_budget_snapshot(res2[4])
        self.assertTrue(snap2["user_monthly_uncapped"])
        self.assertIsNone(snap2["user_monthly_limit_usd"])
        self.assertEqual(snap2["user_monthly_pct"], 0.0)
        self.assertAlmostEqual(snap2["user_monthly_spend_usd"], 2.28, places=4)
        self.assertAlmostEqual(snap2["user_daily_spend_usd"], 0.43, places=4)
        self.assertIsNone(snap2["user_daily_pct"])

        # 3. BLOCK at user_monthly reports projected spend >= 100%
        vm.hashes["agy:policy:user_monthly"]["monthly_uncapped"] = "0"
        vm.kv["agy:spend:user_monthly:u1:2026-12"] = "199995000"  # $199.995
        res3 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-3", "3600"],
        )
        self.assertEqual(res3[0], "BLOCK")
        self.assertEqual(res3[1], "user_monthly")
        snap3 = callbacks.HierarchicalBudgetCallback._parse_user_budget_snapshot(res3[4])
        self.assertGreaterEqual(snap3["user_monthly_pct"], 100.0)
        self.assertAlmostEqual(snap3["user_monthly_limit_usd"], 200.0, places=2)


if __name__ == "__main__":
    unittest.main()
