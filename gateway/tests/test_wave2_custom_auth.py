"""Wave 2 hardening unit tests for `gateway/custom_auth.py`.

Covers GW-07, GW-08, GW-09, GW-11, GW-17, GW-27, and Wave 1 `revoked_before` preservation.
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import hashlib
import importlib.util
import json
import os
import sys
import time
import types
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

import custom_auth  # noqa: E402

try:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils

    HAS_CRYPTOGRAPHY = True
except ImportError:
    HAS_CRYPTOGRAPHY = False


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _gen_p256(kid: Optional[str] = None) -> Tuple[Any, Dict[str, Any]]:
    priv = ec.generate_private_key(ec.SECP256R1())
    nums = priv.public_key().public_numbers()
    jwk: Dict[str, Any] = {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64u(nums.x.to_bytes(32, "big")),
        "y": _b64u(nums.y.to_bytes(32, "big")),
    }
    if kid is not None:
        jwk["kid"] = kid
        jwk["alg"] = "ES256"
        jwk["use"] = "sig"
    return priv, jwk


def _sign_es256(priv: Any, header: Dict[str, Any], payload: Dict[str, Any]) -> str:
    h_b64 = _b64u(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    p_b64 = _b64u(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    der = priv.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = asym_utils.decode_dss_signature(der)
    return f"{h_b64}.{p_b64}.{_b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"


def _ath(token: str) -> str:
    return _b64u(hashlib.sha256(token.encode("utf-8")).digest())


class _FakeRedis:
    def __init__(
        self,
        kv: Optional[Dict[str, Any]] = None,
        hashes_map: Optional[Dict[str, Dict[str, Any]]] = None,
        *,
        get_delay: float = 0.0,
        wrongtype_keys: Optional[set[str]] = None,
    ) -> None:
        self.kv: Dict[str, Any] = dict(kv or {})
        self.hashes: Dict[str, Dict[str, Any]] = {
            k: dict(v) for k, v in (hashes_map or {}).items()
        }
        self.ttls: Dict[str, int] = {}
        self.get_calls: List[str] = []
        self.hget_calls: List[Tuple[str, str]] = []
        self.hgetall_calls: List[str] = []
        self.get_delay = get_delay
        self.wrongtype_keys = set(wrongtype_keys or set())
        self.closed = False
        self.get_error_on: Optional[str] = None

    async def get(self, key: str) -> Any:
        self.get_calls.append(key)
        if self.get_delay > 0:
            await asyncio.sleep(self.get_delay)
        if self.get_error_on and key.startswith(self.get_error_on):
            raise ConnectionError(f"boom on {key}")
        if key in self.wrongtype_keys:
            raise RuntimeError("WRONGTYPE Operation against a key holding the wrong kind of value")
        return self.kv.get(key)

    async def set(
        self, key: str, value: Any, ex: Optional[int] = None, nx: bool = False
    ) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = value
        if ex is not None:
            self.ttls[key] = ex
        return True

    async def hget(self, key: str, field: str) -> Any:
        self.hget_calls.append((key, field))
        return self.hashes.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[str, Any]:
        self.hgetall_calls.append(key)
        return dict(self.hashes.get(key, {}))

    async def aclose(self) -> None:
        self.closed = True


class _MultiItemsHeaders:
    """Mimics Starlette Headers where `items()` keeps only the first value for a duplicate name."""

    def __init__(self, pairs: List[Tuple[str, str]]) -> None:
        self._pairs = list(pairs)

    def multi_items(self) -> List[Tuple[str, str]]:
        return list(self._pairs)

    def items(self) -> List[Tuple[str, str]]:
        seen: Dict[str, str] = {}
        for k, v in self._pairs:
            kl = k.lower()
            if kl not in seen:
                seen[kl] = v
        return list(seen.items())

    def get(self, key: str, default: Any = None) -> Any:
        kl = key.lower()
        for k, v in self._pairs:
            if k.lower() == kl:
                return v
        return default


class _GetListOnlyHeaders:
    def __init__(self, pairs: List[Tuple[str, str]]) -> None:
        self._pairs = list(pairs)

    def getlist(self, key: str) -> List[str]:
        kl = key.lower()
        return [v for k, v in self._pairs if k.lower() == kl]

    def items(self) -> List[Tuple[str, str]]:
        return list(dict(self._pairs).items())

    def get(self, key: str, default: Any = None) -> Any:
        vals = self.getlist(key)
        return vals[0] if vals else default


def _load_detached_custom_auth(alias: str, *, register_in_sys_modules: bool = False) -> Any:
    spec = importlib.util.spec_from_file_location(alias, str(GATEWAY_DIR / "custom_auth.py"))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    if register_in_sys_modules:
        sys.modules[alias] = mod
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(HAS_CRYPTOGRAPHY, "cryptography package not installed")
class Wave2CustomAuthHardeningTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.broker_priv, self.broker_jwk = _gen_p256(kid="kid-w2-1")
        self.dev_priv, self.dev_jwk = _gen_p256()
        self.dev_jkt = custom_auth.compute_jwk_thumbprint(self.dev_jwk)
        self.user_rec = {
            "user_id": "u-w2-1",
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-primary",
            "secondary_team_ids": ["team-secondary"],
            "team_bu_map": {"team-secondary": "bu-ai"},
            "user_email": "alice@example.com",
            "status": "active",
            "team_active": True,
        }
        self.sa_rec = {
            "user_id": "sa:ci-runner-1",
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-primary",
            "status": "active",
            "team_active": True,
        }
        self.redis = _FakeRedis(
            kv={
                custom_auth.BROKER_JWKS_REDIS_KEY: json.dumps({"keys": [self.broker_jwk]}),
                "agy:user_id:u-w2-1": json.dumps(self.user_rec),
                "agy:user_email:alice@example.com": json.dumps(self.user_rec),
                "agy:user_id:sa:ci-runner-1": json.dumps(self.sa_rec),
            }
        )
        custom_auth._reset_caches_for_tests(self.redis)
        self.mtls_env = {
            "MTLS_TRUST_PROXY_HEADERS": "true",
            "MTLS_EDGE_SECRET": "edge-secret-w2",
        }

    def tearDown(self) -> None:
        custom_auth._reset_caches_for_tests(None)
        for alias in list(sys.modules.keys()):
            if alias.startswith("_custom_auth_w2_copy_"):
                sys.modules.pop(alias, None)

    def _mint_dpop_pair(
        self,
        *,
        did: str = "dev-w2-01",
        sub: str = "u-w2-1",
        email: str = "alice@example.com",
        kid: str = "kid-w2-1",
        priv: Any = None,
        dev_priv: Any = None,
        dev_jwk: Optional[Dict[str, Any]] = None,
        htu: str = "https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
        htm: str = "POST",
        jti: Optional[str] = None,
        iat: Optional[int] = None,
        exp: Optional[int] = None,
        extra_claims: Optional[Dict[str, Any]] = None,
    ) -> Tuple[str, str]:
        now = int(time.time())
        t_iat = now if iat is None else iat
        t_exp = t_iat + 600 if exp is None else exp
        jwk = dev_jwk or self.dev_jwk
        payload: Dict[str, Any] = {
            "iss": custom_auth.BROKER_TOKEN_ISSUER,
            "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
            "sub": sub,
            "email": email,
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-primary",
            "did": did,
            "cnf": {"jkt": custom_auth.compute_jwk_thumbprint(jwk)},
            "iat": t_iat,
            "exp": t_exp,
        }
        if extra_claims:
            payload.update(extra_claims)
        tok = custom_auth.BROKER_TOKEN_PREFIX + _sign_es256(
            priv or self.broker_priv,
            {"alg": "ES256", "typ": "at+jwt", "kid": kid},
            payload,
        )
        proof = _sign_es256(
            dev_priv or self.dev_priv,
            {"alg": "ES256", "typ": "dpop+jwt", "jwk": jwk},
            {
                "jti": jti or f"jti-{uuid.uuid4().hex}",
                "htm": htm,
                "htu": htu,
                "ath": _ath(tok),
                "iat": now,
            },
        )
        return tok, proof

    def _mint_workload(
        self,
        *,
        sa_id: str = "ci-runner-1",
        team_id: str = "team-primary",
        kid: str = "kid-w2-1",
        iat: Optional[int] = None,
        exp: Optional[int] = None,
        extra_claims: Optional[Dict[str, Any]] = None,
    ) -> str:
        now = int(time.time())
        t_iat = now if iat is None else iat
        t_exp = t_iat + 600 if exp is None else exp
        payload: Dict[str, Any] = {
            "iss": custom_auth.BROKER_TOKEN_ISSUER,
            "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
            "sub": f"sa:{sa_id}",
            "sa_id": sa_id,
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": team_id,
            "iat": t_iat,
            "exp": t_exp,
        }
        if extra_claims:
            payload.update(extra_claims)
        return custom_auth.BROKER_TOKEN_PREFIX + _sign_es256(
            self.broker_priv,
            {"alg": "ES256", "typ": custom_auth.WORKLOAD_TOKEN_TYP, "kid": kid},
            payload,
        )

    def _mtls_req(
        self,
        *,
        url: Optional[str] = "https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
        headers: Optional[Dict[str, str]] = None,
    ) -> SimpleNamespace:
        hdrs = {
            "X-AGY-LB-Edge-Secret": "edge-secret-w2",
            "X-Client-Cert-Present": "true",
            "X-Client-Cert-Chain-Verified": "true",
            "X-Client-Cert-Subject-DN": "CN=alice@example.com",
            "X-Client-Cert-Sha256-Fingerprint": "aa" * 32,
        }
        if headers:
            hdrs.update(headers)
        ns = SimpleNamespace(method="POST", headers=hdrs)
        if url is not None:
            ns.url = url
        return ns

    # ------------------------------------------------------------------
    # GW-11: Multi-exec_module shared state in sys.__dict__
    # ------------------------------------------------------------------
    async def test_gw11_shared_state_across_exec_module_instances(self) -> None:
        self.assertIs(
            custom_auth._PROCESS_SHARED_STATE,
            sys.__dict__["_agy_custom_auth_shared_state"],
        )
        mod_a = _load_detached_custom_auth("_custom_auth_w2_copy_a", register_in_sys_modules=False)
        mod_b = _load_detached_custom_auth("_custom_auth_w2_copy_b", register_in_sys_modules=True)

        self.assertIs(mod_a._identity_cache, custom_auth._identity_cache)
        self.assertIs(mod_b._tool_enabled_cache, custom_auth._tool_enabled_cache)
        self.assertIs(mod_a._redis_client, self.redis)
        self.assertIs(await mod_a._get_redis(), self.redis)
        self.assertIs(await mod_b._get_redis(), self.redis)

        # Populate caches via detached mod_a; verify mod_b and canonical custom_auth see them
        self.redis.hashes["agy:ops:settings"] = {
            "enforce_antigravity_client_only": "true",
            "copilot_enabled": "true",
        }
        self.assertTrue(await mod_a._is_strict_antigravity_client_enforced(self.redis))
        self.assertTrue(await mod_a._is_tool_enabled(self.redis, "copilot"))
        self.assertIsNotNone(await mod_a._get_broker_signing_key("kid-w2-1"))
        self.assertIsNotNone(custom_auth._enforce_client_cache)
        self.assertIsNotNone(mod_b._jwks_cache)

        # Direct attribute invalidation on canonical module clears detached mod_a view immediately
        custom_auth._enforce_client_cache = None
        custom_auth._copilot_enabled_cache = None
        custom_auth._jwks_cache = None
        self.assertIsNone(mod_a._enforce_client_cache)
        self.assertIsNone(mod_a._copilot_enabled_cache)
        self.assertIsNone(mod_b._jwks_cache)

        # Direct write on detached (unhooked) mod_a also propagates to canonical module
        self.assertTrue(await mod_a._is_strict_antigravity_client_enforced(self.redis))
        mod_a._enforce_client_cache = None
        self.assertIsNone(custom_auth._enforce_client_cache)

        # Shared reset_hook clears all caches without dropping _redis_client
        self.assertTrue(await mod_a._is_strict_antigravity_client_enforced(self.redis))
        sys.__dict__["_agy_custom_auth_shared_state"]["reset_hook"]()
        self.assertIsNone(mod_a._enforce_client_cache)
        self.assertIs(mod_a._redis_client, self.redis)

        # Shutdown on canonical module closes and clears shared Redis client for mod_a/mod_b
        await custom_auth.shutdown()
        self.assertTrue(self.redis.closed)
        self.assertIsNone(mod_a._redis_client)
        self.assertIsNone(mod_b._redis_client)

    # ------------------------------------------------------------------
    # GW-07: GATEWAY_PUBLIC_HOST fail-closed in prod + HTTPS + XFH + JWKS storm protection
    # ------------------------------------------------------------------
    async def test_gw07_prod_requires_gateway_public_host_and_https_and_ignores_xfh(self) -> None:
        clean_base = {
            "K_SERVICE": "",
            "NODE_ENV": "",
            "ENV": "",
            "ENVIRONMENT": "",
            "GATEWAY_PUBLIC_HOST": "",
            "AGY_ALLOW_UNCONFIGURED_PUBLIC_HOST": "",
            "MTLS_EDGE_SECRET": "",
        }
        # In prod without GATEWAY_PUBLIC_HOST -> fail closed 503 + error log
        for prod_env in (
            {"K_SERVICE": "agy-gateway"},
            {"NODE_ENV": "production"},
            {"ENV": "production"},
        ):
            with (
                self.subTest(prod_env=prod_env),
                mock.patch.dict(os.environ, {**clean_base, **prod_env}, clear=False),
                self.assertLogs(custom_auth.logger, "ERROR"),
            ):
                tok, proof = self._mint_dpop_pair(
                    htu="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent"
                )
                req = SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                    headers={"DPoP": proof, "Host": "gw.example.com"},
                )
                with self.assertRaises(custom_auth.ProxyException) as cm:
                    await custom_auth.user_api_key_auth(req, tok)
                self.assertEqual(cm.exception.code, 503)

        # Prod with GATEWAY_PUBLIC_HOST ignores spoofed X-Forwarded-Host and rejects http://
        with mock.patch.dict(
            os.environ,
            {**clean_base, "K_SERVICE": "agy-gateway", "GATEWAY_PUBLIC_HOST": "gw.example.com"},
            clear=False,
        ):
            tok_evil, proof_evil = self._mint_dpop_pair(
                htu="https://evil.example/v1beta/models/gemini-4-neon:generateContent"
            )
            with self.assertRaises(custom_auth.ProxyException) as cm_xfh:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                        headers={"DPoP": proof_evil, "X-Forwarded-Host": "evil.example"},
                    ),
                    tok_evil,
                )
            self.assertEqual(cm_xfh.exception.code, 401)

            tok_ok, proof_ok = self._mint_dpop_pair(
                htu="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent"
            )
            auth = await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="POST",
                    url="http://127.0.0.1:8080/v1beta/models/gemini-4-neon:generateContent",
                    headers={"DPoP": proof_ok, "X-Forwarded-Host": "evil.example"},
                ),
                tok_ok,
            )
            self.assertEqual(auth.user_id, "u-w2-1")

        # Prod rejects http:// GATEWAY_PUBLIC_HOST and http:// htu even with override
        with (
            mock.patch.dict(
                os.environ,
                {
                    **clean_base,
                    "NODE_ENV": "production",
                    "GATEWAY_PUBLIC_HOST": "http://gw.example.com",
                },
                clear=False,
            ),
            self.assertLogs(custom_auth.logger, "ERROR"),
        ):
            tok_http, proof_http = self._mint_dpop_pair(
                htu="http://gw.example.com/v1beta/models/gemini-4-neon:generateContent"
            )
            with self.assertRaises(custom_auth.ProxyException) as cm_http:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="http://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                        headers={"DPoP": proof_http},
                    ),
                    tok_http,
                )
            self.assertEqual(cm_http.exception.code, 401)

        with mock.patch.dict(
            os.environ,
            {
                **clean_base,
                "K_SERVICE": "agy-gateway",
                "AGY_ALLOW_UNCONFIGURED_PUBLIC_HOST": "true",
            },
            clear=False,
        ):
            # Still requires https and ignores X-Forwarded-Host in prod
            tok_http2, proof_http2 = self._mint_dpop_pair(
                htu="http://gw.example.com/v1beta/models/gemini-4-neon:generateContent"
            )
            with self.assertRaises(custom_auth.ProxyException) as cm_h2:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="http://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                        headers={"DPoP": proof_http2, "Host": "gw.example.com"},
                    ),
                    tok_http2,
                )
            self.assertEqual(cm_h2.exception.code, 401)

            tok_xfh2, proof_xfh2 = self._mint_dpop_pair(
                htu="https://evil.example/v1beta/models/gemini-4-neon:generateContent"
            )
            with self.assertRaises(custom_auth.ProxyException) as cm_x2:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="http://127.0.0.1:8080/v1beta/models/gemini-4-neon:generateContent",
                        headers={
                            "DPoP": proof_xfh2,
                            "Host": "gw.example.com",
                            "X-Forwarded-Host": "evil.example",
                        },
                    ),
                    tok_xfh2,
                )
            self.assertEqual(cm_x2.exception.code, 401)

    async def test_gw07_jwks_single_flight_and_cooldown_stop_unknown_kid_storm(self) -> None:
        slow_redis = _FakeRedis(
            kv={custom_auth.BROKER_JWKS_REDIS_KEY: json.dumps({"keys": [self.broker_jwk]})},
            get_delay=0.02,
        )
        custom_auth._reset_caches_for_tests(slow_redis)

        # Warm cache (1 Redis GET)
        self.assertIsNotNone(await custom_auth._get_broker_signing_key("kid-w2-1"))
        self.assertEqual(slow_redis.get_calls.count(custom_auth.BROKER_JWKS_REDIS_KEY), 1)

        # 20 concurrent unknown kids across canonical + detached module -> single-flight (only +1 GET)
        mod_b = _load_detached_custom_auth("_custom_auth_w2_copy_jwks")
        tasks = [
            (custom_auth if i % 2 == 0 else mod_b)._get_broker_signing_key(f"unknown-kid-{i}")
            for i in range(20)
        ]
        results = await asyncio.gather(*tasks)
        self.assertTrue(all(r is None for r in results))
        self.assertEqual(slow_redis.get_calls.count(custom_auth.BROKER_JWKS_REDIS_KEY), 2)

        # Another unknown kid within cooldown does NOT hit Redis
        self.assertIsNone(await custom_auth._get_broker_signing_key("unknown-kid-after"))
        self.assertEqual(slow_redis.get_calls.count(custom_auth.BROKER_JWKS_REDIS_KEY), 2)

        # After cooldown expires, rotation to kid-w2-2 refreshes immediately
        _, jwk2 = _gen_p256(kid="kid-w2-2")
        slow_redis.kv[custom_auth.BROKER_JWKS_REDIS_KEY] = json.dumps(
            {"keys": [self.broker_jwk, jwk2]}
        )
        last = custom_auth._jwks_last_force_refresh_mono
        assert last is not None
        custom_auth._jwks_last_force_refresh_mono = last - (
            custom_auth._JWKS_REFRESH_COOLDOWN_SEC + 1.0
        )
        self.assertIsNotNone(await custom_auth._get_broker_signing_key("kid-w2-2"))
        self.assertEqual(slow_redis.get_calls.count(custom_auth.BROKER_JWKS_REDIS_KEY), 3)

    # ------------------------------------------------------------------
    # GW-08: Unconditional primary & secondary team checks + mTLS team_active & cert revocation
    # ------------------------------------------------------------------
    async def test_gw08_dpop_and_mtls_enforce_primary_team_revocation_and_expiry(self) -> None:
        # 1. DPoP primary team revoked
        self.redis.kv["agy:revoked:team:team-primary"] = "1"
        tok, proof = self._mint_dpop_pair()
        req = SimpleNamespace(
            method="POST",
            url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
            headers={"DPoP": proof},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_dpop_rev:
            await custom_auth.user_api_key_auth(req, tok)
        self.assertEqual(cm_dpop_rev.exception.code, 403)
        self.assertIn("TEAM_INACTIVE", cm_dpop_rev.exception.message)

        # mTLS primary team revoked
        with mock.patch.dict(os.environ, self.mtls_env, clear=False):
            with self.assertRaises(custom_auth.ProxyException) as cm_mtls_rev:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(), custom_auth.MTLS_SENTINEL_API_KEY
                )
        self.assertEqual(cm_mtls_rev.exception.code, 403)
        self.assertIn("TEAM_INACTIVE", cm_mtls_rev.exception.message)

        # 2. Primary team expired in agy:policy:team:<id>
        self.redis.kv.pop("agy:revoked:team:team-primary")
        self.redis.hashes["agy:policy:team:team-primary"] = {
            "team_active": "true",
            "cohort_expires_at": "2020-01-01T00:00:00Z",
        }
        tok2, proof2 = self._mint_dpop_pair()
        req2 = SimpleNamespace(
            method="POST",
            url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
            headers={"DPoP": proof2},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_dpop_exp:
            await custom_auth.user_api_key_auth(req2, tok2)
        self.assertEqual(cm_dpop_exp.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", cm_dpop_exp.exception.message)

        with mock.patch.dict(os.environ, self.mtls_env, clear=False):
            with self.assertRaises(custom_auth.ProxyException) as cm_mtls_exp:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(), custom_auth.MTLS_SENTINEL_API_KEY
                )
        self.assertEqual(cm_mtls_exp.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", cm_mtls_exp.exception.message)

    async def test_gw08_mtls_team_active_false_and_cert_fingerprint_revocation(self) -> None:
        # 1. mTLS record team_active=False -> 403 TEAM_INACTIVE
        self.redis.kv["agy:user_email:alice@example.com"] = json.dumps(
            {**self.user_rec, "team_active": False}
        )
        custom_auth._identity_cache.clear()
        with mock.patch.dict(os.environ, self.mtls_env, clear=False):
            with self.assertRaises(custom_auth.ProxyException) as cm_ta:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(), custom_auth.MTLS_SENTINEL_API_KEY
                )
        self.assertEqual(cm_ta.exception.code, 403)
        self.assertIn("TEAM_INACTIVE", cm_ta.exception.message)

        # 2. Restore active team; revoke specific cert fingerprint -> 401 CERT_REVOKED (bypasses identity cache)
        self.redis.kv["agy:user_email:alice@example.com"] = json.dumps(self.user_rec)
        custom_auth._identity_cache.clear()
        fp = "ab" * 32
        with mock.patch.dict(os.environ, self.mtls_env, clear=False):
            ok_auth = await custom_auth.user_api_key_auth(
                self._mtls_req(headers={"X-Client-Cert-Sha256-Fingerprint": fp}),
                custom_auth.MTLS_SENTINEL_API_KEY,
            )
            self.assertEqual(ok_auth.user_id, "u-w2-1")
            self.redis.kv[f"agy:revoked:cert:{fp}"] = "1"
            with self.assertRaises(custom_auth.ProxyException) as cm_cert:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(headers={"X-Client-Cert-Sha256-Fingerprint": fp.upper()}),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
        self.assertEqual(cm_cert.exception.code, 401)
        self.assertIn("CERT_REVOKED", cm_cert.exception.message)

        # 3. Workload reassignment checks team policy expiry on new team (and team_active="0")
        self.redis.hashes["agy:policy:team:team-new-expired"] = {
            "team_active": "true",
            "cohort_expires_at": "2020-01-01T00:00:00Z",
        }
        self.redis.kv["agy:user_id:sa:ci-runner-1"] = json.dumps(
            {**self.sa_rec, "team_id": "team-new-expired"}
        )
        custom_auth._identity_cache.clear()
        wl_tok = self._mint_workload(team_id="team-primary")
        wl_req = SimpleNamespace(
            method="POST", url="https://gw.example.com/v1/chat/completions", headers={}
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_wl_exp:
            await custom_auth.user_api_key_auth(wl_req, wl_tok)
        self.assertEqual(cm_wl_exp.exception.code, 403)
        self.assertIn("COHORT_EXPIRED", cm_wl_exp.exception.message)

        # GW-27: workload inline team_active="0" also rejected
        self.redis.kv["agy:user_id:sa:ci-runner-1"] = json.dumps(self.sa_rec)
        self.redis.hashes["agy:policy:team:team-primary"] = {"team_active": "0"}
        custom_auth._identity_cache.clear()
        with self.assertRaises(custom_auth.ProxyException) as cm_wl_zero:
            await custom_auth.user_api_key_auth(wl_req, wl_tok)
        self.assertEqual(cm_wl_zero.exception.code, 403)
        self.assertIn("TEAM_INACTIVE", cm_wl_zero.exception.message)

    # ------------------------------------------------------------------
    # GW-09: Per-tool isolation
    # ------------------------------------------------------------------
    async def test_gw09_allowed_paths_non_strict_header_shadowing_and_clean_path_none(self) -> None:
        self.redis.hashes["agy:ops:settings"] = {
            "enforce_antigravity_client_only": "false",
            "copilot_enabled": "true",
            "claude_code_enabled": "false",
        }
        custom_auth._reset_caches_for_tests(self.redis)

        with mock.patch.dict(os.environ, self.mtls_env, clear=False):
            # Copilot enabled, strict OFF, calling /v1/messages -> BLOCKED 403
            with self.assertRaises(custom_auth.ProxyException) as cm_path:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(
                        url="https://gw.example.com/v1/messages",
                        headers={"X-AGY-Client-Surface": "copilot-vscode"},
                    ),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
            self.assertEqual(cm_path.exception.code, 403)

            # Header shadowing: copilot surface + disabled claude-code UA on /v1/chat/completions -> 403 CLAUDE_CODE_DISABLED
            with self.assertRaises(custom_auth.ProxyException) as cm_shadow:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(
                        url="https://gw.example.com/v1/chat/completions",
                        headers={
                            "X-AGY-Client-Surface": "copilot-vscode",
                            "User-Agent": "claude-code/1.9.0",
                        },
                    ),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
            self.assertEqual(cm_shadow.exception.code, 403)
            self.assertIn("CLAUDE_CODE_DISABLED", cm_shadow.exception.message)

            # Even when BOTH copilot and claude_code are enabled, conflicting surface + UA -> 403 CLIENT_TOOL_MISMATCH
            self.redis.hashes["agy:ops:settings"]["claude_code_enabled"] = "true"
            custom_auth.invalidate_caches()
            with self.assertRaises(custom_auth.ProxyException) as cm_conflict:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(
                        url="https://gw.example.com/v1/models",
                        headers={
                            "X-AGY-Client-Surface": "copilot-vscode",
                            "User-Agent": "claude-code/1.9.0",
                        },
                    ),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
            self.assertEqual(cm_conflict.exception.code, 403)
            self.assertIn("CLIENT_TOOL_MISMATCH", cm_conflict.exception.message)

            # clean_path is None fails closed for managed tool even in non-strict mode
            with self.assertRaises(custom_auth.ProxyException) as cm_none_tool:
                await custom_auth.user_api_key_auth(
                    self._mtls_req(
                        url=None, headers={"X-AGY-Client-Surface": "copilot-vscode"}
                    ),
                    custom_auth.MTLS_SENTINEL_API_KEY,
                )
            self.assertEqual(cm_none_tool.exception.code, 403)

            # clean_path is None fails closed in strict mode even with Antigravity UA
            self.redis.hashes["agy:ops:settings"]["enforce_antigravity_client_only"] = "true"
            custom_auth.invalidate_caches()
            with self.assertRaises(custom_auth.ProxyException) as cm_none_strict:
                await custom_auth._enforce_antigravity_client_policy(
                    self.redis, {"user-agent": "antigravity-desktop/1.9.0"}, None
                )
            self.assertEqual(cm_none_strict.exception.code, 403)

    async def test_gw09_virtual_key_enforces_strict_policy_while_master_key_exempt(self) -> None:
        self.redis.hashes["agy:ops:settings"] = {
            "enforce_antigravity_client_only": "true",
            "copilot_enabled": "true",
        }
        custom_auth._reset_caches_for_tests(self.redis)

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "sk-master-secret"}, clear=False):
            # Non-master VK with curl UA -> BLOCKED 403
            req_curl = SimpleNamespace(
                method="POST",
                url="https://gw.example.com/v1/chat/completions",
                headers={"User-Agent": "curl/8.7.1"},
            )
            with self.assertRaises(custom_auth.ProxyException) as cm_vk:
                await custom_auth.user_api_key_auth(req_curl, "sk-user-virtual-key")
            self.assertEqual(cm_vk.exception.code, 403)
            self.assertIn("NON_ANTIGRAVITY_CLIENT_BLOCKED", cm_vk.exception.message)

            # Non-master VK with Antigravity UA on /v1beta/ -> delegates (ValueError)
            req_agy = SimpleNamespace(
                method="POST",
                url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                headers={"User-Agent": "antigravity-desktop/1.9.0"},
            )
            with self.assertRaises(ValueError):
                await custom_auth.user_api_key_auth(req_agy, "sk-user-virtual-key")

            # Master key bypasses strict client policy -> delegates (ValueError)
            with self.assertRaises(ValueError):
                await custom_auth.user_api_key_auth(req_curl, "sk-master-secret")

            # Spoofable X-AGY-Client-Surface alone NEVER bypasses strict policy
            for spoof_surface in ("ops-eval-runner", "ops-model-preflight"):
                req_spoof = SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1/chat/completions",
                    headers={"User-Agent": "node", "X-AGY-Client-Surface": spoof_surface},
                )
                with self.assertRaises(custom_auth.ProxyException) as cm_sp:
                    await custom_auth.user_api_key_auth(req_spoof, "sk-unverified-virtual-key")
                self.assertEqual(cm_sp.exception.code, 403)

            # Verified server-side eval_runner / model_preflight virtual keys are exempt;
            # phase1_portal, expired, and blocked keys remain blocked.
            eval_hash = hashlib.sha256(b"sk-eval-live").hexdigest()
            preflight_hash = hashlib.sha256(b"sk-preflight-live").hexdigest()
            expired_hash = hashlib.sha256(b"sk-eval-expired").hexdigest()
            blocked_hash = hashlib.sha256(b"sk-eval-blocked").hexdigest()
            p1_hash = hashlib.sha256(b"sk-phase1-live").hexdigest()
            future_iso = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1)).isoformat()
            past_iso = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=5)).isoformat()
            key_table = {
                eval_hash: SimpleNamespace(expires=future_iso, blocked=False, metadata={"auth_phase": "eval_runner"}),
                preflight_hash: SimpleNamespace(expires=future_iso, blocked=False, metadata={"auth_phase": "model_preflight"}),
                expired_hash: SimpleNamespace(expires=past_iso, blocked=False, metadata={"auth_phase": "eval_runner"}),
                blocked_hash: SimpleNamespace(expires=future_iso, blocked=True, metadata={"auth_phase": "eval_runner"}),
                p1_hash: SimpleNamespace(expires=future_iso, blocked=False, metadata={"auth_phase": "phase1_portal"}),
            }
            fake_auth_checks = types.ModuleType("litellm.proxy.auth.auth_checks")

            async def _get_key_obj(hashed_token: str, **_kw: Any) -> Any:
                return key_table.get(hashed_token)

            fake_auth_checks.get_key_object = _get_key_obj  # type: ignore[attr-defined]
            fake_proxy = SimpleNamespace(prisma_client=object(), user_api_key_cache=None, proxy_logging_obj=None)

            with mock.patch.dict(
                sys.modules,
                {
                    "litellm.proxy.proxy_server": fake_proxy,
                    "litellm.proxy.auth.auth_checks": fake_auth_checks,
                },
            ):
                req_eval = SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1/chat/completions",
                    headers={"User-Agent": "node", "X-AGY-Client-Surface": "ops-eval-runner"},
                )
                with self.assertRaises(ValueError):
                    await custom_auth.user_api_key_auth(req_eval, "sk-eval-live")

                req_pf = SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1/messages",
                    headers={"User-Agent": "node", "X-AGY-Client-Surface": "ops-model-preflight"},
                )
                with self.assertRaises(ValueError):
                    await custom_auth.user_api_key_auth(req_pf, "sk-preflight-live")

                for denied_key in ("sk-eval-expired", "sk-eval-blocked", "sk-phase1-live", "sk-unknown"):
                    with self.assertRaises(custom_auth.ProxyException) as cm_den:
                        await custom_auth.user_api_key_auth(req_eval, denied_key)
                    self.assertEqual(cm_den.exception.code, 403)

    async def test_gw09_optional_token_tool_id_claim_binding(self) -> None:
        self.redis.hashes["agy:ops:settings"] = {
            "copilot_enabled": "true",
            "claude_code_enabled": "true",
            "enforce_antigravity_client_only": "false",
        }
        custom_auth._reset_caches_for_tests(self.redis)

        # Matching copilot token -> allowed
        tok_ok, proof_ok = self._mint_dpop_pair(
            htu="https://gw.example.com/v1/chat/completions",
            extra_claims={"tool_id": "copilot"},
        )
        auth = await custom_auth.user_api_key_auth(
            SimpleNamespace(
                method="POST",
                url="https://gw.example.com/v1/chat/completions",
                headers={"DPoP": proof_ok, "X-AGY-Client-Surface": "copilot-vscode"},
            ),
            tok_ok,
        )
        self.assertEqual(auth.metadata.get("token_tool_id"), "copilot")

        # Copilot token against /v1/messages (even with no tool headers) -> 403 TOKEN_TOOL_MISMATCH
        tok_bad_path, proof_bad_path = self._mint_dpop_pair(
            htu="https://gw.example.com/v1/messages",
            extra_claims={"tool_id": "copilot"},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_bp:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1/messages",
                    headers={"DPoP": proof_bad_path},
                ),
                tok_bad_path,
            )
        self.assertEqual(cm_bp.exception.code, 403)
        self.assertIn("TOKEN_TOOL_MISMATCH", cm_bp.exception.message)

        # Copilot token claiming claude-code surface on /v1/models -> 403 TOKEN_TOOL_MISMATCH
        tok_bad_surf, proof_bad_surf = self._mint_dpop_pair(
            htu="https://gw.example.com/v1/models",
            htm="GET",
            extra_claims={"tool_id": "copilot"},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_bs:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="GET",
                    url="https://gw.example.com/v1/models",
                    headers={"DPoP": proof_bad_surf, "X-AGY-Client-Surface": "claude-code"},
                ),
                tok_bad_surf,
            )
        self.assertEqual(cm_bs.exception.code, 403)
        self.assertIn("TOKEN_TOOL_MISMATCH", cm_bs.exception.message)

        # Antigravity tool_id accepts hub and acp alongside desktop/vscode/cli
        for agy_surface in ("desktop", "vscode", "cli", "hub", "acp"):
            tok_agy, proof_agy = self._mint_dpop_pair(
                htu="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                extra_claims={"tool_id": "antigravity"},
            )
            auth_agy = await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                    headers={"DPoP": proof_agy, "X-AGY-Client-Surface": agy_surface},
                ),
                tok_agy,
            )
            self.assertEqual(auth_agy.metadata.get("token_tool_id"), "antigravity")

        # Unknown tool_id fails closed -> 403 TOKEN_TOOL_MISMATCH
        tok_unk, proof_unk = self._mint_dpop_pair(extra_claims={"tool_id": "unknown-agent"})
        with self.assertRaises(custom_auth.ProxyException) as cm_unk:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
                    headers={"DPoP": proof_unk},
                ),
                tok_unk,
            )
        self.assertEqual(cm_unk.exception.code, 403)
        self.assertIn("TOKEN_TOOL_MISMATCH", cm_unk.exception.message)

    # ------------------------------------------------------------------
    # GW-17 & GW-27: XFF folding, proxy headers, SHA-256 api_key, allowed_models [], email fallback, nbf/iat, jti scoping
    # ------------------------------------------------------------------
    def test_gw17_normalize_headers_folds_xff_and_drops_alt_ip_when_hops_set(self) -> None:
        multi = _MultiItemsHeaders(
            [
                ("X-Forwarded-For", "192.0.2.1, 203.0.113.44"),
                ("X-Forwarded-For", "198.51.100.12"),
                ("X-AGY-Team-Id", "team-first"),
                ("X-AGY-Team-Id", "team-second"),
            ]
        )
        norm = custom_auth._normalize_headers(SimpleNamespace(headers=multi))
        self.assertEqual(norm["x-forwarded-for"], "192.0.2.1, 203.0.113.44, 198.51.100.12")
        self.assertEqual(norm["x-agy-team-id"], "team-first")

        gl = _GetListOnlyHeaders(
            [("X-Forwarded-For", "192.0.2.1"), ("X-Forwarded-For", "198.51.100.9")]
        )
        norm_gl = custom_auth._normalize_headers(SimpleNamespace(headers=gl))
        self.assertEqual(norm_gl["x-forwarded-for"], "192.0.2.1, 198.51.100.9")

        # When TRUSTED_PROXY_HOPS is set, ignore x-real-ip and x-envoy-external-address
        req_alt = SimpleNamespace(
            headers={"x-real-ip": "203.0.113.5", "x-envoy-external-address": "203.0.113.6"},
            client=SimpleNamespace(host="10.0.0.9"),
        )
        with mock.patch.dict(os.environ, {"TRUSTED_PROXY_HOPS": "1"}, clear=False):
            ip = custom_auth._extract_caller_ip(req_alt, req_alt.headers)
        self.assertEqual(str(ip), "10.0.0.9")

    async def test_gw17_api_key_hashes_prevent_prefix_truncation_collisions(self) -> None:
        sa1 = "github-actions-production-app1"
        sa2 = "github-actions-production-app2"
        self.redis.kv[f"agy:user_id:sa:{sa1}"] = json.dumps({**self.sa_rec, "user_id": f"sa:{sa1}"})
        self.redis.kv[f"agy:user_id:sa:{sa2}"] = json.dumps({**self.sa_rec, "user_id": f"sa:{sa2}"})
        wl_req = SimpleNamespace(method="POST", url="https://gw.example.com/v1/chat/completions", headers={})
        a1 = await custom_auth.user_api_key_auth(wl_req, self._mint_workload(sa_id=sa1))
        a2 = await custom_auth.user_api_key_auth(wl_req, self._mint_workload(sa_id=sa2))
        self.assertNotEqual(a1.api_key, a2.api_key)
        self.assertEqual(a1.api_key, f"sa:{hashlib.sha256(sa1.encode()).hexdigest()[:24]}")

        d1 = "device-corp-2026-001"
        d2 = "device-corp-2026-002"
        t1, p1 = self._mint_dpop_pair(did=d1)
        t2, p2 = self._mint_dpop_pair(did=d2)
        u_req1 = SimpleNamespace(method="POST", url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent", headers={"DPoP": p1})
        u_req2 = SimpleNamespace(method="POST", url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent", headers={"DPoP": p2})
        da1 = await custom_auth.user_api_key_auth(u_req1, t1)
        da2 = await custom_auth.user_api_key_auth(u_req2, t2)
        self.assertNotEqual(da1.api_key, da2.api_key)
        self.assertEqual(da1.api_key, f"dpop:{hashlib.sha256(d1.encode()).hexdigest()[:24]}")

        fp1 = "1234567890abcdef" + "1" * 48
        fp2 = "1234567890abcdef" + "2" * 48
        with mock.patch.dict(os.environ, self.mtls_env, clear=False):
            m1 = await custom_auth.user_api_key_auth(
                self._mtls_req(headers={"X-Client-Cert-Sha256-Fingerprint": fp1}),
                custom_auth.MTLS_SENTINEL_API_KEY,
            )
            m2 = await custom_auth.user_api_key_auth(
                self._mtls_req(headers={"X-Client-Cert-Sha256-Fingerprint": fp2}),
                custom_auth.MTLS_SENTINEL_API_KEY,
            )
        self.assertNotEqual(m1.api_key, m2.api_key)
        self.assertEqual(m1.api_key, f"mtls:{hashlib.sha256(fp1.encode()).hexdigest()[:24]}")

    async def test_gw17_empty_allowed_models_denies_all_and_email_fallback_rechecks_revocation(
        self,
    ) -> None:
        # 1. Explicit allowed_models: [] in live SA overrides broader token allowlist to []
        self.redis.kv["agy:user_id:sa:ci-runner-1"] = json.dumps(
            {**self.sa_rec, "allowed_models": []}
        )
        custom_auth._identity_cache.clear()
        wl_tok = self._mint_workload(extra_claims={"allowed_models": ["gemini-4-neon"]})
        wl_req = SimpleNamespace(method="POST", url="https://gw.example.com/v1/chat/completions", headers={})
        wl_auth = await custom_auth.user_api_key_auth(wl_req, wl_tok)
        self.assertEqual(wl_auth.metadata.get("allowed_models"), [])

        # Explicit allowed_models: [] in token alone also yields []
        self.redis.kv["agy:user_id:sa:ci-runner-1"] = json.dumps(self.sa_rec)
        custom_auth._identity_cache.clear()
        wl_tok_empty = self._mint_workload(extra_claims={"allowed_models": []})
        wl_auth_empty = await custom_auth.user_api_key_auth(wl_req, wl_tok_empty)
        self.assertEqual(wl_auth_empty.metadata.get("allowed_models"), [])

        # 2. Email fallback resolves recreated user_id -> re-checks revocation on new user_id
        self.redis.kv.pop("agy:user_id:u-old", None)
        self.redis.kv["agy:user_email:recreated@example.com"] = json.dumps(
            {**self.user_rec, "user_id": "u-new-revoked", "user_email": "recreated@example.com"}
        )
        self.redis.kv["agy:revoked:user:u-new-revoked"] = "1"
        tok, proof = self._mint_dpop_pair(sub="u-old", email="recreated@example.com")
        req = SimpleNamespace(
            method="POST",
            url="https://gw.example.com/v1beta/models/gemini-4-neon:generateContent",
            headers={"DPoP": proof},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_rev:
            await custom_auth.user_api_key_auth(req, tok)
        self.assertEqual(cm_rev.exception.code, 401)
        self.assertIn("USER_REVOKED", cm_rev.exception.message)

    async def test_gw27_nbf_future_iat_jti_did_scoping_and_wave1_revoked_before(self) -> None:
        now = int(time.time())
        req_url = "https://gw.example.com/v1beta/models/gemini-4-neon:generateContent"

        # Future iat beyond skew -> 401
        tok_fut, proof_fut = self._mint_dpop_pair(iat=now + 60, exp=now + 660)
        with self.assertRaises(custom_auth.ProxyException) as cm_iat:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url=req_url, headers={"DPoP": proof_fut}),
                tok_fut,
            )
        self.assertEqual(cm_iat.exception.code, 401)
        self.assertIn("future", cm_iat.exception.message.lower())

        # Future nbf beyond skew -> 401
        tok_nbf, proof_nbf = self._mint_dpop_pair(extra_claims={"nbf": now + 60})
        with self.assertRaises(custom_auth.ProxyException) as cm_nbf:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url=req_url, headers={"DPoP": proof_nbf}),
                tok_nbf,
            )
        self.assertEqual(cm_nbf.exception.code, 401)
        self.assertIn("nbf", cm_nbf.exception.message.lower())

        # Workload future nbf -> 401
        wl_nbf = self._mint_workload(extra_claims={"nbf": now + 60})
        with self.assertRaises(custom_auth.ProxyException) as cm_wl_nbf:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url=req_url, headers={}), wl_nbf
            )
        self.assertEqual(cm_wl_nbf.exception.code, 401)

        # Two distinct devices can use the same jti without colliding; same device replaying fails 401
        shared_jti = "same-jti-across-devices"
        t_a, p_a = self._mint_dpop_pair(did="dev-alpha", jti=shared_jti)
        t_b, p_b = self._mint_dpop_pair(did="dev-beta", jti=shared_jti)
        await custom_auth.user_api_key_auth(
            SimpleNamespace(method="POST", url=req_url, headers={"DPoP": p_a}), t_a
        )
        await custom_auth.user_api_key_auth(
            SimpleNamespace(method="POST", url=req_url, headers={"DPoP": p_b}), t_b
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_rep:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url=req_url, headers={"DPoP": p_a}), t_a
            )
        self.assertEqual(cm_rep.exception.code, 401)

        # Wave 1 preservation: revoked_before rejects pre-cutoff JWT and allows post-cutoff JWT
        cutoff = now - 30
        self.redis.kv["agy:user_id:sa:ci-runner-1"] = json.dumps(
            {**self.sa_rec, "revoked_before": cutoff}
        )
        wl_old = self._mint_workload(iat=cutoff - 1, exp=now + 300)
        wl_new = self._mint_workload(iat=cutoff, exp=now + 300)
        with self.assertRaises(custom_auth.ProxyException) as cm_rb:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url="https://gw.example.com/v1/chat/completions", headers={}),
                wl_old,
            )
        self.assertEqual(cm_rb.exception.code, 401)
        self.assertIn("WORKLOAD_SA_REVOKED", cm_rb.exception.message)

        wl_ok = await custom_auth.user_api_key_auth(
            SimpleNamespace(method="POST", url="https://gw.example.com/v1/chat/completions", headers={}),
            wl_new,
        )
        self.assertEqual(wl_ok.user_id, "sa:ci-runner-1")

    async def test_additional_wave2_edge_cases(self) -> None:
        now = int(time.time())
        req_url = "https://gw.example.com/v1beta/models/gemini-4-neon:generateContent"

        # GW-07: clearing _jwks_cache resets cooldown immediately for key rotation
        self.assertIsNotNone(await custom_auth._get_broker_signing_key("kid-w2-1"))
        self.assertIsNone(await custom_auth._get_broker_signing_key("kid-miss-1"))
        _, jwk_rot = _gen_p256(kid="kid-rot-now")
        self.redis.kv[custom_auth.BROKER_JWKS_REDIS_KEY] = json.dumps(
            {"keys": [self.broker_jwk, jwk_rot]}
        )
        self.assertIsNone(await custom_auth._get_broker_signing_key("kid-rot-now"))
        custom_auth._jwks_cache = None
        self.assertIsNotNone(await custom_auth._get_broker_signing_key("kid-rot-now"))

        # GW-09: antigravity-bound tool_id allows /v1beta/ and rejects /v1/chat/completions
        tok_agy, proof_agy = self._mint_dpop_pair(
            htu=req_url, extra_claims={"tool_id": "antigravity"}
        )
        auth_agy = await custom_auth.user_api_key_auth(
            SimpleNamespace(
                method="POST",
                url=req_url,
                headers={"DPoP": proof_agy, "User-Agent": "antigravity-desktop/1.9.0"},
            ),
            tok_agy,
        )
        self.assertEqual(auth_agy.metadata.get("token_tool_id"), "antigravity")

        tok_agy_bad, proof_agy_bad = self._mint_dpop_pair(
            htu="https://gw.example.com/v1/chat/completions",
            extra_claims={"tool_id": "antigravity"},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_agy_bad:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1/chat/completions",
                    headers={"DPoP": proof_agy_bad, "User-Agent": "antigravity-desktop/1.9.0"},
                ),
                tok_agy_bad,
            )
        self.assertEqual(cm_agy_bad.exception.code, 403)
        self.assertIn("TOKEN_TOOL_MISMATCH", cm_agy_bad.exception.message)

        # GW-09: disabled bound tool_id is refused even when tool headers are omitted
        self.redis.hashes["agy:ops:settings"] = {"copilot_enabled": "false"}
        custom_auth.invalidate_caches()
        tok_cop_off, proof_cop_off = self._mint_dpop_pair(
            htu="https://gw.example.com/v1/chat/completions",
            extra_claims={"tool_id": "copilot"},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_cop_off:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1/chat/completions",
                    headers={"DPoP": proof_cop_off},
                ),
                tok_cop_off,
            )
        self.assertEqual(cm_cop_off.exception.code, 403)
        self.assertIn("COPILOT_DISABLED", cm_cop_off.exception.message)

        # GW-09: encoded/raw path traversal fails closed
        self.redis.hashes["agy:ops:settings"] = {"enforce_antigravity_client_only": "true"}
        custom_auth.invalidate_caches()
        for bad_path in (
            "/agy-otel/../v1/chat/completions",
            "/v1beta/%2e%2e/v1/chat/completions",
            "/v1/models-evil",
        ):
            with self.assertRaises(custom_auth.ProxyException) as cm_trav:
                await custom_auth._enforce_antigravity_client_policy(
                    self.redis, {"user-agent": "antigravity-desktop/1.9.0"}, bad_path
                )
            self.assertEqual(cm_trav.exception.code, 403)

        # GW-09: delegated key header with empty api_key respects strict mode and master key exemption
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "sk-master-hdr"}, clear=False):
            with self.assertRaises(custom_auth.ProxyException) as cm_hdr_vk:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="https://gw.example.com/v1/chat/completions",
                        headers={"Authorization": "Bearer sk-user-hdr", "User-Agent": "curl/8.7"},
                    ),
                    "",
                )
            self.assertEqual(cm_hdr_vk.exception.code, 403)
            with self.assertRaises(ValueError):
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="https://gw.example.com/v1/chat/completions",
                        headers={"Authorization": "Bearer sk-master-hdr", "User-Agent": "curl/8.7"},
                    ),
                    "",
                )

        # GW-09: workload token enforces allowed_paths for detected managed tool
        self.redis.hashes["agy:ops:settings"] = {"copilot_enabled": "true"}
        custom_auth.invalidate_caches()
        wl_tok = self._mint_workload()
        with self.assertRaises(custom_auth.ProxyException) as cm_wl_path:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(
                    method="POST",
                    url="https://gw.example.com/v1/messages",
                    headers={"X-AGY-Client-Surface": "copilot-vscode"},
                ),
                wl_tok,
            )
        self.assertEqual(cm_wl_path.exception.code, 403)

        # GW-17: repeated XFF folding end-to-end blocks spoofed CIDR, and JSON "[]" denies all models
        self.redis.kv["agy:user_id:sa:ci-runner-1"] = json.dumps(
            {**self.sa_rec, "allowed_models": "[]"}
        )
        custom_auth._identity_cache.clear()
        wl_cidr_tok = self._mint_workload(extra_claims={"allowed_cidrs": ["203.0.113.0/24"]})
        spoof_headers = _MultiItemsHeaders(
            [
                ("X-Forwarded-For", "203.0.113.10"),
                ("X-Forwarded-For", "198.51.100.99"),
            ]
        )
        with mock.patch.dict(os.environ, {"TRUSTED_PROXY_HOPS": "1"}, clear=False):
            with self.assertRaises(custom_auth.ProxyException) as cm_cidr:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="https://gw.example.com/v1/chat/completions",
                        headers=spoof_headers,
                    ),
                    wl_cidr_tok,
                )
            self.assertEqual(cm_cidr.exception.code, 403)

            # x-real-ip ignored when TRUSTED_PROXY_HOPS is set -> fails closed 403 without client.host
            with self.assertRaises(custom_auth.ProxyException) as cm_xri:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(
                        method="POST",
                        url="https://gw.example.com/v1/chat/completions",
                        headers={"X-Real-IP": "203.0.113.10"},
                    ),
                    wl_cidr_tok,
                )
            self.assertEqual(cm_xri.exception.code, 403)

        wl_empty_str = await custom_auth.user_api_key_auth(
            SimpleNamespace(
                method="POST",
                url="https://gw.example.com/v1/chat/completions",
                headers={"X-Forwarded-For": "203.0.113.10"},
            ),
            wl_cidr_tok,
        )
        self.assertEqual(wl_empty_str.metadata.get("allowed_models"), [])

        # GW-17: email fallback also re-checks device revocation (after initial check)
        self.redis.kv.pop("agy:user_id:u-old-dev", None)
        self.redis.kv["agy:user_email:devrev@example.com"] = json.dumps(
            {**self.user_rec, "user_id": "u-old-dev", "user_email": "devrev@example.com"}
        )
        orig_get = self.redis.get
        dev_checks = {"n": 0}

        async def _revoke_on_second_device_check(key: str) -> Any:
            if key == "agy:revoked:device:dev-race":
                dev_checks["n"] += 1
                return "1" if dev_checks["n"] >= 2 else None
            return await orig_get(key)

        tok_dr, proof_dr = self._mint_dpop_pair(
            sub="u-old-dev", email="devrev@example.com", did="dev-race"
        )
        with mock.patch.object(self.redis, "get", side_effect=_revoke_on_second_device_check):
            with self.assertRaises(custom_auth.ProxyException) as cm_dr:
                await custom_auth.user_api_key_auth(
                    SimpleNamespace(method="POST", url=req_url, headers={"DPoP": proof_dr}),
                    tok_dr,
                )
        self.assertEqual(cm_dr.exception.code, 401)
        self.assertIn("DEVICE_REVOKED", cm_dr.exception.message)
        self.assertGreaterEqual(dev_checks["n"], 2)

        # GW-27: workload future iat and non-numeric nbf rejected; nbf within skew accepted
        with self.assertRaises(custom_auth.ProxyException) as cm_wl_iat:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url=req_url, headers={}),
                self._mint_workload(iat=now + 60, exp=now + 660),
            )
        self.assertEqual(cm_wl_iat.exception.code, 401)

        with self.assertRaises(custom_auth.ProxyException) as cm_bad_nbf:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url=req_url, headers={}),
                self._mint_workload(extra_claims={"nbf": "not-a-number"}),
            )
        self.assertEqual(cm_bad_nbf.exception.code, 401)

        ok_nbf = await custom_auth.user_api_key_auth(
            SimpleNamespace(method="POST", url=req_url, headers={}),
            self._mint_workload(extra_claims={"nbf": now - 5}),
        )
        self.assertEqual(ok_nbf.user_id, "sa:ci-runner-1")

        # Wave 1 preservation: WRONGTYPE hash fallback for revoked_before
        self.redis.wrongtype_keys.add("agy:user_id:sa:ci-hash-rb")
        self.redis.hashes["agy:user_id:sa:ci-hash-rb"] = {"revoked_before": str(now - 20)}
        with self.assertRaises(custom_auth.ProxyException) as cm_hrb:
            await custom_auth.user_api_key_auth(
                SimpleNamespace(method="POST", url=req_url, headers={}),
                self._mint_workload(sa_id="ci-hash-rb", iat=now - 30, exp=now + 300),
            )
        self.assertEqual(cm_hrb.exception.code, 401)
        self.assertIn("WORKLOAD_SA_REVOKED", cm_hrb.exception.message)


if __name__ == "__main__":
    unittest.main()
