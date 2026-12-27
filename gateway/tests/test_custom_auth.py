"""Unit tests for gateway/custom_auth.py (Enterprise mTLS workstation auth) and Phase 1 kill-switch."""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

GATEWAY_DIR = Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

import callbacks  # noqa: E402
import custom_auth  # noqa: E402

try:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    HAS_CRYPTOGRAPHY = True
except ImportError:
    HAS_CRYPTOGRAPHY = False


class FakeAsyncRedis:
    def __init__(self, initial: dict[str, str] | None = None, hashes_map: dict[str, dict[str, str]] | None = None):
        self.kv = dict(initial or {})
        self.hashes = {k: dict(v) for k, v in (hashes_map or {}).items()}

    async def get(self, key: str):
        return self.kv.get(key)

    async def hgetall(self, key: str):
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str):
        return self.hashes.get(key, {}).get(field)

    async def script_load(self, _src: str):
        return "fake-sha-1"

    async def evalsha(self, _sha: str, _numkeys: int, *args):
        return ["ALLOW", "", 10, ""]


def _make_self_signed_der_b64(
    *,
    cn: str = "workstation-01",
    san_email: str | None = None,
    san_uri: str | None = None,
    subject_email: str | None = None,
) -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name_attrs = [x509.NameAttribute(NameOID.COMMON_NAME, cn)]
    if subject_email:
        name_attrs.append(x509.NameAttribute(NameOID.EMAIL_ADDRESS, subject_email))
    subject = issuer = x509.Name(name_attrs)
    now = dt.datetime.now(dt.timezone.utc)
    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=1))
    )
    san_entries = []
    if san_email:
        san_entries.append(x509.RFC822Name(san_email))
    if san_uri:
        san_entries.append(x509.UniformResourceIdentifier(san_uri))
    if san_entries:
        builder = builder.add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
    cert = builder.sign(key, hashes.SHA256())
    der = cert.public_bytes(serialization.Encoding.DER)
    return ":" + base64.b64encode(der).decode("ascii") + ":"


class CustomAuthMtlsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.alice_record = {
            "user_id": "user-alice-1",
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-platform",
            "user_email": "alice@example.com",
            "display_name": "Alice Dev",
            "role": "developer",
            "status": "active",
        }
        self.suspended_record = {
            **self.alice_record,
            "user_id": "user-bob-2",
            "user_email": "bob@example.com",
            "status": "suspended",
        }
        self.fake_redis = FakeAsyncRedis(
            initial={
                "agy:user_email:alice@example.com": json.dumps(self.alice_record),
                "agy:user_email:bob@example.com": json.dumps(self.suspended_record),
            }
        )
        custom_auth._reset_caches_for_tests(self.fake_redis)

    def tearDown(self) -> None:
        custom_auth._reset_caches_for_tests(None)

    async def test_standard_virtual_key_delegates_to_litellm_auto_fallback(self) -> None:
        req = SimpleNamespace(headers={"Authorization": "Bearer sk-real-virtual-key"})
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            with self.assertRaises(ValueError):
                await custom_auth.user_api_key_auth(req, "sk-real-virtual-key")

    async def test_sentinel_rejected_when_mtls_disabled(self) -> None:
        req = SimpleNamespace(
            headers={
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-Subject-DN": "CN=alice@example.com",
                "X-AGY-LB-Edge-Secret": "edge-secret-test",
            }
        )
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "false", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            with self.assertRaises(custom_auth.ProxyException) as ctx:
                await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
            self.assertEqual(ctx.exception.code, 401)

    async def test_spoofed_headers_without_matching_edge_secret_rejected(self) -> None:
        req = SimpleNamespace(
            headers={
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-Subject-DN": "CN=alice@example.com",
                "X-AGY-LB-Edge-Secret": "wrong-secret",
            }
        )
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            with self.assertRaises(custom_auth.ProxyException) as ctx:
                await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
            self.assertEqual(ctx.exception.code, 401)

    async def test_unverified_cert_chain_rejected(self) -> None:
        req = SimpleNamespace(
            headers={
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "false",
                "X-Client-Cert-Subject-DN": "CN=alice@example.com",
                "X-AGY-LB-Edge-Secret": "edge-secret-test",
            }
        )
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            with self.assertRaises(custom_auth.ProxyException) as ctx:
                await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
            self.assertEqual(ctx.exception.code, 401)

    @unittest.skipUnless(HAS_CRYPTOGRAPHY, "cryptography package not installed")
    async def test_valid_rfc9440_leaf_san_email_hydrates_full_hierarchy(self) -> None:
        leaf_hdr = _make_self_signed_der_b64(cn="MACBOOK-PRO-42", san_email="Alice@Example.com")
        req = SimpleNamespace(
            headers={
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-Leaf": leaf_hdr,
                "X-AGY-LB-Edge-Secret": "edge-secret-test",
            }
        )
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            auth = await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
        self.assertEqual(auth.user_id, "user-alice-1")
        self.assertEqual(auth.team_id, "team-platform")
        self.assertTrue((auth.api_key or "").startswith("mtls:"))
        self.assertEqual(auth.metadata["org_id"], "org-acme")
        self.assertEqual(auth.metadata["bu_id"], "bu-eng")
        self.assertEqual(auth.metadata["user_email"], "alice@example.com")
        self.assertEqual(auth.metadata["auth_phase"], "mtls_cert")

    @unittest.skipUnless(HAS_CRYPTOGRAPHY, "cryptography package not installed")
    async def test_valid_rfc9440_leaf_uri_mailto_and_subject_fallback(self) -> None:
        leaf_uri = _make_self_signed_der_b64(cn="LINUX-DEV", san_uri="mailto:alice@example.com")
        email, fp = custom_auth.parse_rfc9440_leaf_cert(leaf_uri)
        self.assertEqual(email, "alice@example.com")
        self.assertTrue(fp and len(fp) == 64)

        leaf_cn = _make_self_signed_der_b64(cn="alice@example.com")
        email2, _ = custom_auth.parse_rfc9440_leaf_cert(leaf_cn)
        self.assertEqual(email2, "alice@example.com")

    async def test_dn_and_uri_header_fallback_works_without_leaf(self) -> None:
        req = SimpleNamespace(
            headers={
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-Subject-DN": "O=Example Corp,emailAddress=alice@example.com,CN=laptop-9",
                "X-AGY-LB-Edge-Secret": "edge-secret-test",
            }
        )
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            auth = await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
        self.assertEqual(auth.user_id, "user-alice-1")
        self.assertEqual(auth.metadata["auth_phase"], "mtls_cert")

    async def test_suspended_user_rejected_with_403(self) -> None:
        req = SimpleNamespace(
            headers={
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-URI-SANs": "mailto:bob@example.com",
                "X-AGY-LB-Edge-Secret": "edge-secret-test",
            }
        )
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            with self.assertRaises(custom_auth.ProxyException) as ctx:
                await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
            self.assertEqual(ctx.exception.code, 403)
            self.assertIn("suspended", ctx.exception.message)

    async def test_unknown_user_rejected_with_403(self) -> None:
        req = SimpleNamespace(
            headers={
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-Subject-DN": "CN=ghost@example.com",
                "X-AGY-LB-Edge-Secret": "edge-secret-test",
            }
        )
        with mock.patch.dict(
            os.environ,
            {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret-test"},
            clear=False,
        ):
            with self.assertRaises(custom_auth.ProxyException) as ctx:
                await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
            self.assertEqual(ctx.exception.code, 403)


class Phase1KillSwitchCallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_phase1_key_blocked_when_ops_setting_disabled_but_mtls_allowed(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = FakeAsyncRedis(
            {
                "agy:bootstrap:policies_ready": "1",
                "agy:user_id:user-alice-1": json.dumps(
                    {
                        "user_id": "user-alice-1",
                        "org_id": "org-acme",
                        "bu_id": "bu-eng",
                        "team_id": "team-platform",
                        "user_email": "alice@example.com",
                        "status": "active",
                    }
                ),
            },
            hashes_map={
                "agy:ops:settings": {
                    "allow_phase1_static_keys": "false",
                    "auto_downgrade_enabled": "true",
                    "fail_closed_on_redis_error": "true",
                }
            },
        )
        cb._lua_sha = "fake-sha-1"

        phase1_key = SimpleNamespace(
            user_id="user-alice-1",
            team_id="team-platform",
            metadata={
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "user-alice-1",
                "user_email": "alice@example.com",
                "auth_phase": "phase1_portal",
            },
        )
        with self.assertRaises(callbacks.HTTPException) as ctx:
            await cb.async_pre_call_hook(
                phase1_key,
                None,
                {"model": "gemini-4-hydrogen", "metadata": {}},
                "completion",
            )
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("Phase 1", str(ctx.exception.detail))

        # mTLS cert auth_phase MUST continue succeeding while Phase 1 is closed
        mtls_key = SimpleNamespace(
            user_id="user-alice-1",
            team_id="team-platform",
            metadata={
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "user-alice-1",
                "user_email": "alice@example.com",
                "auth_phase": "mtls_cert",
            },
        )
        res = await cb.async_pre_call_hook(
            mtls_key,
            None,
            {"model": "gemini-4-hydrogen", "metadata": {}},
            "completion",
        )
        self.assertEqual(res["model"], "gemini-4-hydrogen")

        # Phase 2 loopback / ops-model-test keys MUST also continue succeeding
        phase2_key = SimpleNamespace(
            user_id="user-alice-1",
            team_id="team-platform",
            metadata={
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "user-alice-1",
                "user_email": "alice@example.com",
                "auth_phase": "phase2_broker",
            },
        )
        res2 = await cb.async_pre_call_hook(
            phase2_key,
            None,
            {"model": "gemini-4-hydrogen", "metadata": {}},
            "completion",
        )
        self.assertEqual(res2["model"], "gemini-4-hydrogen")

    async def test_mtls_user_propagates_velocity_limits_from_redis_record(self) -> None:
        redis = FakeAsyncRedis(
            {
                "agy:user_email:bob@example.com": json.dumps(
                    {
                        "user_id": "user-bob-1",
                        "org_id": "org-acme",
                        "bu_id": "bu-eng",
                        "team_id": "team-platform",
                        "user_email": "bob@example.com",
                        "status": "active",
                        "tpm_limit": 250000,
                        "rpm_limit": 60,
                        "max_parallel_requests": 4,
                    }
                )
            }
        )
        custom_auth._reset_caches_for_tests(redis_override=redis)
        with mock.patch.dict(
            os.environ,
            {
                "MTLS_TRUST_PROXY_HEADERS": "true",
                "MTLS_EDGE_SECRET": "edge-secret-velocity-test",
            },
        ):
            req = SimpleNamespace(
                headers={
                    "X-AGY-LB-Edge-Secret": "edge-secret-velocity-test",
                    "X-Client-Cert-Present": "true",
                    "X-Client-Cert-Chain-Verified": "true",
                    "X-Client-Cert-Subject-DN": "CN=bob@example.com,O=Acme",
                }
            )
            auth = await custom_auth.user_api_key_auth(req, custom_auth.MTLS_SENTINEL_API_KEY)
        self.assertEqual(auth.user_id, "user-bob-1")
        self.assertEqual(getattr(auth, "tpm_limit", None), 250000)
        self.assertEqual(getattr(auth, "rpm_limit", None), 60)
        self.assertEqual(getattr(auth, "max_parallel_requests", None), 4)


if __name__ == "__main__":
    unittest.main()
