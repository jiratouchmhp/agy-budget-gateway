"""Unit tests for secondary project team policy enforcement (B3) and OTEL/broker relay X-AGY-Team-Id hygiene (I2)."""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import os
import sys
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402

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
    r_val, s_val = asym_utils.decode_dss_signature(der_sig)
    raw_sig = r_val.to_bytes(32, "big") + s_val.to_bytes(32, "big")
    return f"{h_b64}.{p_b64}.{_b64url(raw_sig)}"


class _FakeAsyncRedis:
    """Async Redis test double recording hgetall calls and supporting optional error injection."""

    def __init__(
        self,
        *,
        kv: Optional[Dict[str, Any]] = None,
        hashes_map: Optional[Dict[str, Dict[Any, Any]]] = None,
        hgetall_error: Optional[Exception] = None,
    ) -> None:
        self.kv: Dict[str, Any] = dict(kv or {})
        self.hashes: Dict[str, Dict[Any, Any]] = {
            k: dict(v) for k, v in (hashes_map or {}).items()
        }
        self.hgetall_error = hgetall_error
        self.hgetall_calls: List[str] = []
        self.get_calls: List[str] = []
        self.eval_calls: List[Dict[str, Any]] = []

    async def get(self, key: str) -> Any:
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
        return True

    async def hgetall(self, key: str) -> Dict[Any, Any]:
        self.hgetall_calls.append(key)
        if self.hgetall_error is not None and key.startswith("agy:policy:team:"):
            raise self.hgetall_error
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Any:
        return self.hashes.get(key, {}).get(field)

    async def script_load(self, _src: str) -> str:
        return "sha-features-test"

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> List[Any]:
        keys = list(args[:numkeys])
        argv = list(args[numkeys:])
        self.eval_calls.append({"keys": keys, "argv": argv})
        if argv and argv[0] == "SETTLE":
            return ["OK"]
        return ["ALLOW", "", 10, ""]


class _NoHgetallRedis:
    """Minimal Redis stub omitting hgetall to verify fail-open on missing optional hash support."""

    def __init__(self, kv: Optional[Dict[str, Any]] = None) -> None:
        self.kv: Dict[str, Any] = dict(kv or {})

    async def get(self, key: str) -> Any:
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
        return True

    async def script_load(self, _src: str) -> str:
        return "sha-min-test"

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> List[Any]:
        argv = list(args[numkeys:])
        return ["OK"] if argv and argv[0] == "SETTLE" else ["ALLOW", "", 10, ""]


class _FakeBQClient:
    def __init__(self) -> None:
        self.rows: List[Dict[str, Any]] = []

    def insert_rows_json(self, _table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.rows.extend(rows)
        return []


class _MultiHeaders:
    """Starlette-like Headers double supporting repeated header values via getlist."""

    def __init__(self, pairs: List[Tuple[str, str]]) -> None:
        self._pairs = list(pairs)

    def getlist(self, key: str) -> List[str]:
        target = key.lower()
        return [v for k, v in self._pairs if k.lower() == target]

    def items(self) -> List[Tuple[str, str]]:
        seen = set()
        out: List[Tuple[str, str]] = []
        for k, v in self._pairs:
            lk = k.lower()
            if lk not in seen:
                seen.add(lk)
                out.append((lk, v))
        return out


class _FakeUpstream:
    is_closed = False

    def __init__(self) -> None:
        self.calls: List[SimpleNamespace] = []

    async def request(self, method: str, url: str, **kwargs: Any) -> SimpleNamespace:
        self.calls.append(SimpleNamespace(method=method, url=url, **kwargs))
        return SimpleNamespace(
            status_code=200,
            content=b'{"ok":true}',
            headers={"content-type": "application/json"},
        )


def _make_relay_proxy(upstream: _FakeUpstream) -> otel_ingest.BrokerRelayProxy:
    proxy = otel_ingest.BrokerRelayProxy(
        http_client=upstream,
        base_url="https://control-plane.example.com",
        iam_audience="https://control-plane.example.com/*",
    )

    async def _own_credential(_base_url: str) -> str:
        return "gateway-own-credential"

    proxy.get_signed_iap_jwt = _own_credential  # type: ignore[method-assign]
    return proxy


class SecondaryTeamPolicyEnforcementTests(unittest.IsolatedAsyncioTestCase):
    """Covers B3 across DPoP, mTLS, and virtual-key X-AGY-Team-Id override paths."""

    def setUp(self) -> None:
        self.user_record: Dict[str, Any] = {
            "user_id": "u-proj-1",
            "org_id": "org-acme",
            "bu_id": "bu-core",
            "team_id": "team-primary",
            "secondary_team_ids": ["team-proj-a"],
            "team_bu_map": {"team-proj-a": "bu-proj"},
            "user_email": "dev@example.com",
            "status": "active",
            "team_active": True,
        }
        self.past_iso = "2020-01-01T00:00:00Z"
        self.future_iso = "2099-01-01T00:00:00Z"
        self.mtls_env = {
            "MTLS_TRUST_PROXY_HEADERS": "true",
            "MTLS_EDGE_SECRET": "edge-secret-test",
        }
        self._jti_counter = 0

    def tearDown(self) -> None:
        custom_auth._reset_caches_for_tests(None)

    def _build_dpop_fixture(
        self,
        *,
        kv: Optional[Dict[str, Any]] = None,
        hashes_map: Optional[Dict[str, Dict[Any, Any]]] = None,
        hgetall_error: Optional[Exception] = None,
        now_ts: Optional[int] = None,
    ) -> Tuple[_FakeAsyncRedis, str, Any]:
        priv_broker, pub_jwk_broker = _generate_p256_keypair(kid="kid-b3-1")
        priv_dpop, pub_jwk_dpop = _generate_p256_keypair()
        jkt = custom_auth.compute_jwk_thumbprint(pub_jwk_dpop)
        now = int(time.time()) if now_ts is None else now_ts

        base_kv: Dict[str, Any] = {
            "agy:broker:jwks": json.dumps({"keys": [pub_jwk_broker]}),
            "agy:user_id:u-proj-1": json.dumps(self.user_record),
        }
        if kv:
            base_kv.update(kv)
        base_hashes: Dict[str, Dict[Any, Any]] = {
            "agy:ops:settings": {"zero_exposure_broker_enabled": "true"},
        }
        if hashes_map:
            base_hashes.update(hashes_map)

        fake_redis = _FakeAsyncRedis(
            kv=base_kv,
            hashes_map=base_hashes,
            hgetall_error=hgetall_error,
        )
        custom_auth._reset_caches_for_tests(redis_override=fake_redis)

        access_tok = custom_auth.BROKER_TOKEN_PREFIX + _sign_es256_jwt(
            priv_broker,
            {"alg": "ES256", "typ": "at+jwt", "kid": "kid-b3-1"},
            {
                "iss": custom_auth.BROKER_TOKEN_ISSUER,
                "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
                "sub": "u-proj-1",
                "did": "dev-b3-1",
                "email": "dev@example.com",
                "org_id": "org-acme",
                "bu_id": "bu-core",
                "team_id": "team-primary",
                "cnf": {"jkt": jkt},
                "iat": now,
                "exp": now + 600,
            },
        )
        ath = _b64url(hashlib.sha256(access_tok.encode("utf-8")).digest())

        def _make_req(team_header: Optional[str] = None) -> SimpleNamespace:
            self._jti_counter += 1
            proof = _sign_es256_jwt(
                priv_dpop,
                {"alg": "ES256", "typ": "dpop+jwt", "jwk": pub_jwk_dpop},
                {
                    "jti": f"jti-b3-{self._jti_counter}",
                    "htm": "POST",
                    "htu": "https://gateway.example.com/v1/chat/completions",
                    "ath": ath,
                    "iat": now,
                },
            )
            hdrs = {
                "Authorization": f"DPoP {access_tok}",
                "DPoP": proof,
                "Host": "gateway.example.com",
                "X-Forwarded-Proto": "https",
            }
            if team_header is not None:
                hdrs["X-AGY-Team-Id"] = team_header
            return SimpleNamespace(
                method="POST",
                url="https://gateway.example.com/v1/chat/completions",
                headers=hdrs,
            )

        return fake_redis, access_tok, _make_req

    def _make_mtls_req(self, team_header: Optional[str] = None) -> SimpleNamespace:
        hdrs = {
            "X-Client-Cert-Present": "true",
            "X-Client-Cert-Chain-Verified": "true",
            "X-Client-Cert-Subject-DN": "CN=dev@example.com",
            "X-AGY-LB-Edge-Secret": "edge-secret-test",
        }
        if team_header is not None:
            hdrs["X-AGY-Team-Id"] = team_header
        return SimpleNamespace(headers=hdrs)

    def _make_vk_callback(
        self,
        fake_redis: Any,
        fake_bq: Optional[_FakeBQClient] = None,
    ) -> callbacks.HierarchicalBudgetCallback:
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-features-test"
        cb._force_async_telemetry = False
        if fake_bq is not None:
            cb._bq_client = fake_bq
            cb._bq_finops_table = "demo.finops.usage_events"
            cb._bq_soc_table = "demo.soc.prompt_audit"
            cb._bq_tool_usage_table = "demo.finops.tool_usage_events"
        return cb

    def _make_vk_user(self) -> SimpleNamespace:
        return SimpleNamespace(
            api_key="sk-vk-proj-test",
            user_id="u-proj-1",
            team_id="team-primary",
            metadata={
                "org_id": "org-acme",
                "bu_id": "bu-core",
                "team_id": "team-primary",
                "user_id": "u-proj-1",
                "user_email": "dev@example.com",
                "auth_phase": "virtual_key",
            },
        )

    def _make_vk_data(self, team_header: Optional[str] = None) -> Dict[str, Any]:
        headers = {"X-AGY-Team-Id": team_header} if team_header is not None else {}
        return {
            "model": "gemini-4-hydrogen",
            "metadata": {},
            "proxy_server_request": {"headers": headers},
        }

    @unittest.skipUnless(HAS_CRYPTOGRAPHY, "cryptography package not installed")
    async def test_dpop_secondary_team_expiry_and_active_enforcement(self) -> None:
        fake_redis, tok, make_req = self._build_dpop_fixture()

        # Missing agy:policy:team:<id> hash -> allowed
        auth_missing = await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(auth_missing.team_id, "team-proj-a")
        self.assertEqual(auth_missing.metadata["bu_id"], "bu-proj")

        # Expired cohort_expires_at -> 403 COHORT_EXPIRED
        fake_redis.hashes["agy:policy:team:team-proj-a"] = {
            "team_active": "true",
            "cohort_expires_at": self.past_iso,
        }
        with self.assertRaises(custom_auth.ProxyException) as cm_exp:
            await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(cm_exp.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", cm_exp.exception.message)

        # Boundary: cohort_expires_at == now -> 403 COHORT_EXPIRED
        fixed_now = int(time.time())
        fixed_iso = dt.datetime.fromtimestamp(fixed_now, tz=dt.timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        fake_redis.hashes["agy:policy:team:team-proj-a"] = {
            "team_active": "true",
            "cohort_expires_at": fixed_iso,
        }
        with mock.patch.object(custom_auth.time, "time", return_value=float(fixed_now)):
            with self.assertRaises(custom_auth.ProxyException) as cm_eq:
                await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(cm_eq.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", cm_eq.exception.message)

        # Malformed non-empty cohort_expires_at -> 403 COHORT_EXPIRED
        fake_redis.hashes["agy:policy:team:team-proj-a"] = {
            "team_active": "true",
            "cohort_expires_at": "not-a-timestamp",
        }
        with self.assertRaises(custom_auth.ProxyException) as cm_bad:
            await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(cm_bad.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", cm_bad.exception.message)

        # Future cohort_expires_at -> allowed
        fake_redis.hashes["agy:policy:team:team-proj-a"] = {
            "team_active": "true",
            "cohort_expires_at": self.future_iso,
        }
        auth_future = await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(auth_future.team_id, "team-proj-a")

        # Empty cohort_expires_at string (no expiry written by Control Plane) -> allowed
        fake_redis.hashes["agy:policy:team:team-proj-a"] = {
            "team_active": "true",
            "cohort_expires_at": "",
        }
        auth_empty = await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(auth_empty.team_id, "team-proj-a")

        # Explicit inactive team_active ('false', '0', bytes) -> 403 TEAM_INACTIVE
        for val in ("false", "0", b"false"):
            fake_redis.hashes["agy:policy:team:team-proj-a"] = {"team_active": val}
            with self.assertRaises(custom_auth.ProxyException) as cm_inact:
                await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
            self.assertEqual(cm_inact.exception.code, 403)
            self.assertIn("TEAM_INACTIVE", cm_inact.exception.message)

        # Missing hash with agy:revoked:team:<id> set -> 403 TEAM_INACTIVE
        fake_redis.hashes.pop("agy:policy:team:team-proj-a", None)
        fake_redis.kv["agy:revoked:team:team-proj-a"] = "1"
        with self.assertRaises(custom_auth.ProxyException) as cm_rev:
            await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(cm_rev.exception.code, 403)
        self.assertIn("TEAM_INACTIVE", cm_rev.exception.message)

        # Inactive/expired primary team is also rejected with 403 TEAM_INACTIVE (GW-08)
        fake_redis.hashes["agy:policy:team:team-primary"] = {
            "team_active": "false",
            "cohort_expires_at": self.past_iso,
        }
        fake_redis.hgetall_calls.clear()
        with self.assertRaises(custom_auth.ProxyException) as cm_primary:
            await custom_auth.user_api_key_auth(make_req(None), tok)
        self.assertEqual(cm_primary.exception.code, 403)
        self.assertIn("TEAM_INACTIVE", cm_primary.exception.message)
        self.assertIn("agy:policy:team:team-primary", fake_redis.hgetall_calls)

        # Transient Redis error on hgetall -> fail-closed 503 ProxyException (no unhandled crash)
        fake_redis.kv.pop("agy:revoked:team:team-proj-a", None)
        fake_redis.hgetall_error = ConnectionError("redis timeout")
        with self.assertRaises(custom_auth.ProxyException) as cm_err:
            await custom_auth.user_api_key_auth(make_req("team-proj-a"), tok)
        self.assertEqual(cm_err.exception.code, 503)

    async def test_mtls_secondary_team_expiry_and_active_enforcement(self) -> None:
        fake_redis = _FakeAsyncRedis(
            kv={"agy:user_email:dev@example.com": json.dumps(self.user_record)}
        )
        custom_auth._reset_caches_for_tests(redis_override=fake_redis)

        with mock.patch.dict(os.environ, self.mtls_env, clear=False):
            # Missing hash -> allowed
            auth_missing = await custom_auth.user_api_key_auth(
                self._make_mtls_req("team-proj-a"),
                custom_auth.MTLS_SENTINEL_API_KEY,
            )
            self.assertEqual(auth_missing.team_id, "team-proj-a")

            # Expired cohort_expires_at -> 403 COHORT_EXPIRED
            fake_redis.hashes["agy:policy:team:team-proj-a"] = {
                "team_active": "true",
                "cohort_expires_at": self.past_iso,
            }
            with self.assertRaises(custom_auth.ProxyException) as cm_exp:
                await custom_auth.user_api_key_auth(
                    self._make_mtls_req("team-proj-a"),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
            self.assertEqual(cm_exp.exception.code, 403)
            self.assertIn("COHORT_EXPIRED", cm_exp.exception.message)

            # Future cohort_expires_at -> allowed
            fake_redis.hashes["agy:policy:team:team-proj-a"] = {
                "team_active": "true",
                "cohort_expires_at": self.future_iso,
            }
            auth_future = await custom_auth.user_api_key_auth(
                self._make_mtls_req("team-proj-a"),
                custom_auth.MTLS_SENTINEL_API_KEY,
            )
            self.assertEqual(auth_future.team_id, "team-proj-a")

            # Explicit inactive team_active -> 403 TEAM_INACTIVE
            for val in ("false", "0"):
                fake_redis.hashes["agy:policy:team:team-proj-a"] = {b"team_active": val.encode()}
                with self.assertRaises(custom_auth.ProxyException) as cm_inact:
                    await custom_auth.user_api_key_auth(
                        self._make_mtls_req("team-proj-a"),
                        custom_auth.MTLS_SENTINEL_API_KEY,
                    )
                self.assertEqual(cm_inact.exception.code, 403)
                self.assertIn("TEAM_INACTIVE", cm_inact.exception.message)

            # Missing hash with agy:revoked:team:<id> set -> 403 TEAM_INACTIVE
            fake_redis.hashes.pop("agy:policy:team:team-proj-a", None)
            fake_redis.kv["agy:revoked:team:team-proj-a"] = "1"
            with self.assertRaises(custom_auth.ProxyException) as cm_rev:
                await custom_auth.user_api_key_auth(
                    self._make_mtls_req("team-proj-a"),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
            self.assertEqual(cm_rev.exception.code, 403)
            self.assertIn("TEAM_INACTIVE", cm_rev.exception.message)

            # Inactive/expired primary team is also rejected with 403 TEAM_INACTIVE (GW-08)
            fake_redis.hashes["agy:policy:team:team-primary"] = {
                "team_active": "false",
                "cohort_expires_at": self.past_iso,
            }
            fake_redis.hgetall_calls.clear()
            with self.assertRaises(custom_auth.ProxyException) as cm_primary:
                await custom_auth.user_api_key_auth(
                    self._make_mtls_req(None),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
            self.assertEqual(cm_primary.exception.code, 403)
            self.assertIn("TEAM_INACTIVE", cm_primary.exception.message)
            self.assertIn("agy:policy:team:team-primary", fake_redis.hgetall_calls)

            # Redis stub without hgetall -> allowed unless revoked
            min_redis = _NoHgetallRedis(
                kv={"agy:user_email:dev@example.com": json.dumps(self.user_record)}
            )
            custom_auth._reset_caches_for_tests(redis_override=min_redis)
            auth_min = await custom_auth.user_api_key_auth(
                self._make_mtls_req("team-proj-a"),
                custom_auth.MTLS_SENTINEL_API_KEY,
            )
            self.assertEqual(auth_min.team_id, "team-proj-a")

    async def test_virtual_key_secondary_team_expiry_and_active_enforcement(self) -> None:
        fake_redis = _FakeAsyncRedis(
            kv={
                "agy:bootstrap:policies_ready": "1",
                "agy:user_id:u-proj-1": json.dumps(self.user_record),
            },
            hashes_map={
                "agy:model:gemini-4-hydrogen": {"enabled": "true"},
            },
        )
        fake_bq = _FakeBQClient()
        cb = self._make_vk_callback(fake_redis, fake_bq)
        vk_user = self._make_vk_user()

        # Missing agy:policy:team:<id> hash -> allowed
        out_missing = await cb.async_pre_call_hook(
            vk_user, None, self._make_vk_data("team-proj-a"), "completion"
        )
        self.assertEqual(out_missing["metadata"]["_agy_ctx"]["hierarchy"]["team_id"], "team-proj-a")

        # Expired cohort_expires_at -> 403 COHORT_EXPIRED
        fake_redis.hashes["agy:policy:team:team-proj-a"] = {
            "team_active": "true",
            "cohort_expires_at": self.past_iso,
        }
        with self.assertRaises(HTTPException) as cm_exp:
            await cb.async_pre_call_hook(
                vk_user, None, self._make_vk_data("team-proj-a"), "completion"
            )
        self.assertEqual(cm_exp.exception.status_code, 403)
        self.assertIn("COHORT_EXPIRED", str(cm_exp.exception.detail))
        self.assertEqual(fake_bq.rows[-1]["error_code"], "COHORT_EXPIRED")

        # Future cohort_expires_at -> allowed
        fake_redis.hashes["agy:policy:team:team-proj-a"] = {
            "team_active": "true",
            "cohort_expires_at": self.future_iso,
        }
        out_future = await cb.async_pre_call_hook(
            vk_user, None, self._make_vk_data("team-proj-a"), "completion"
        )
        self.assertEqual(out_future["metadata"]["_agy_ctx"]["hierarchy"]["team_id"], "team-proj-a")
        self.assertEqual(out_future["metadata"]["_agy_ctx"]["hierarchy"]["bu_id"], "bu-proj")

        # Explicit inactive team_active ('false', '0') -> 403 TEAM_INACTIVE
        for val in ("false", "0"):
            fake_redis.hashes["agy:policy:team:team-proj-a"] = {"team_active": val}
            with self.assertRaises(HTTPException) as cm_inact:
                await cb.async_pre_call_hook(
                    vk_user, None, self._make_vk_data("team-proj-a"), "completion"
                )
            self.assertEqual(cm_inact.exception.status_code, 403)
            self.assertIn("TEAM_INACTIVE", str(cm_inact.exception.detail))

        # Missing hash with agy:revoked:team:<id> set -> 403 TEAM_INACTIVE
        fake_redis.hashes.pop("agy:policy:team:team-proj-a", None)
        fake_redis.kv["agy:revoked:team:team-proj-a"] = "1"
        with self.assertRaises(HTTPException) as cm_rev:
            await cb.async_pre_call_hook(
                vk_user, None, self._make_vk_data("team-proj-a"), "completion"
            )
        self.assertEqual(cm_rev.exception.status_code, 403)
        self.assertIn("TEAM_INACTIVE", str(cm_rev.exception.detail))

        # Primary team unaffected when X-AGY-Team-Id is omitted (override policy check not invoked)
        fake_redis.hashes["agy:policy:team:team-primary"] = {
            "team_active": "false",
            "cohort_expires_at": self.past_iso,
        }
        fake_redis.get_calls.clear()
        with mock.patch.object(
            cb, "_check_team_policy_not_expired", wraps=cb._check_team_policy_not_expired
        ) as spy_check:
            out_primary = await cb.async_pre_call_hook(
                vk_user, None, self._make_vk_data(None), "completion"
            )
            spy_check.assert_not_called()
        self.assertEqual(out_primary["metadata"]["_agy_ctx"]["hierarchy"]["team_id"], "team-primary")
        self.assertNotIn("agy:revoked:team:team-primary", fake_redis.get_calls)

        # Transient Redis error on hgetall -> trips circuit breaker without crashing
        fake_redis.kv.pop("agy:revoked:team:team-proj-a", None)
        fake_redis.hgetall_error = ConnectionError("redis timeout")
        denial = await cb._check_team_policy_not_expired("team-proj-a")
        self.assertIsNone(denial)
        self.assertTrue(cb._is_redis_circuit_open())


class BrokerRelayTeamIdHeaderTests(unittest.IsolatedAsyncioTestCase):
    """Covers I2 validation and first-header-wins handling in BrokerRelayProxy.forward."""

    async def _forward_with_headers(self, headers: Any) -> Dict[str, str]:
        upstream = _FakeUpstream()
        proxy = _make_relay_proxy(upstream)
        req = SimpleNamespace(
            headers=headers,
            url="https://gateway.example.com/agy-broker/me/usage",
            query_params={},
        )
        await proxy.forward(req, method="GET", upstream_path="/api/v1/broker/me/usage")
        self.assertEqual(len(upstream.calls), 1)
        return dict(upstream.calls[0].headers)

    async def test_valid_64_char_and_trimmed_ascii_spaces_forwarded(self) -> None:
        exact_64 = "t" * 64
        for raw, expected in [
            ("team_proj-1:alpha.2", "team_proj-1:alpha.2"),
            (exact_64, exact_64),
            ("  team-alpha  ", "team-alpha"),
            (f"  {exact_64}  ", exact_64),
        ]:
            forwarded = await self._forward_with_headers({"X-AGY-Team-Id": raw})
            self.assertEqual(forwarded.get("X-AGY-Team-Id"), expected, msg=f"raw={raw!r}")

        lower_fwd = await self._forward_with_headers({"x-agy-team-id": "team-lower"})
        self.assertEqual(lower_fwd.get("X-AGY-Team-Id"), "team-lower")

    async def test_overlength_invalid_and_control_char_values_dropped(self) -> None:
        invalid_values = [
            "a" * 65,
            "a" * 64 + "!",
            "a" * 63 + "!",
            "team alpha",
            "team/alpha",
            "team-a\r",
            "team-a\n",
            "team-a\r\n",
            "\rteam-a",
            "\nteam-a",
            "team\ra",
            "team\na",
            "\tteam-a",
            "team-a\t",
            "team\ta",
            "team\x00a",
            "\x00team-a",
            "team-a\x00",
            "team-a\x1f",
            "team-a\x7f",
            "   ",
            "",
        ]
        for raw in invalid_values:
            forwarded = await self._forward_with_headers({"X-AGY-Team-Id": raw})
            self.assertNotIn("X-AGY-Team-Id", forwarded, msg=f"should drop raw={raw!r}")

    async def test_missing_header_omitted(self) -> None:
        forwarded = await self._forward_with_headers({})
        self.assertNotIn("X-AGY-Team-Id", forwarded)

    async def test_duplicate_headers_use_first_non_empty_value(self) -> None:
        # First non-empty wins
        fwd1 = await self._forward_with_headers(
            _MultiHeaders([("X-AGY-Team-Id", "team-first"), ("X-AGY-Team-Id", "team-second")])
        )
        self.assertEqual(fwd1.get("X-AGY-Team-Id"), "team-first")

        # Empty / ASCII-space-only leading headers are skipped
        fwd2 = await self._forward_with_headers(
            _MultiHeaders(
                [
                    ("X-AGY-Team-Id", ""),
                    ("X-AGY-Team-Id", "   "),
                    ("X-AGY-Team-Id", "team-second"),
                ]
            )
        )
        self.assertEqual(fwd2.get("X-AGY-Team-Id"), "team-second")

        # Invalid or control-char first non-empty header is rejected (no fallthrough)
        for bad in ("team-bad\r\n", "\tteam-bad", "team-invalid!", "a" * 65):
            fwd_bad = await self._forward_with_headers(
                _MultiHeaders([("X-AGY-Team-Id", bad), ("X-AGY-Team-Id", "team-second")])
            )
            self.assertNotIn("X-AGY-Team-Id", fwd_bad, msg=f"should reject bad={bad!r}")


if __name__ == "__main__":
    unittest.main()
