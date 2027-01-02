"""Wave 2 Gateway Tests: Unified Redis Lua Rate Limits, Active MCP/Tool Governance,
Per-Request Token/Cost Caps, Real-Time Hourly Runaway Alerting, and CI/CD Workload Auth.
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import json
import os
import pathlib
import sys
import time
import types
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
TESTS_DIR = pathlib.Path(__file__).resolve().parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

# Provide minimal stubs if running outside LiteLLM/FastAPI container image
if "fastapi" not in sys.modules:
    fastapi_stub = types.ModuleType("fastapi")

    class HTTPException(Exception):  # type: ignore[no-redef]
        def __init__(
            self,
            status_code: int,
            detail: Any = None,
            headers: Optional[Dict[str, str]] = None,
        ) -> None:
            super().__init__(str(detail))
            self.status_code = status_code
            self.detail = detail
            self.headers = headers

    class Request:  # type: ignore[no-redef]
        pass

    fastapi_stub.HTTPException = HTTPException  # type: ignore[attr-defined]
    fastapi_stub.Request = Request  # type: ignore[attr-defined]
    sys.modules["fastapi"] = fastapi_stub

if "litellm" not in sys.modules:
    litellm_pkg = types.ModuleType("litellm")
    integrations_pkg = types.ModuleType("litellm.integrations")
    custom_logger_mod = types.ModuleType("litellm.integrations.custom_logger")

    class CustomLogger:  # type: ignore[no-redef]
        pass

    custom_logger_mod.CustomLogger = CustomLogger  # type: ignore[attr-defined]
    sys.modules["litellm"] = litellm_pkg
    sys.modules["litellm.integrations"] = integrations_pkg
    sys.modules["litellm.integrations.custom_logger"] = custom_logger_mod

try:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils

    HAS_CRYPTOGRAPHY = True
except ImportError:  # pragma: no cover
    HAS_CRYPTOGRAPHY = False
from fastapi import HTTPException

import callbacks
import custom_auth
import otel_ingest
import test_callbacks as _cb_tests


# ---------------------------------------------------------------------------
# Shared test doubles & cryptographic helpers
# ---------------------------------------------------------------------------
class _Wave2FakeRedis:
    """In-memory async Redis supporting kv, hashes, lists, incrby, expire, set NX EX, and Lua stubs."""

    def __init__(
        self,
        *,
        check_result: Optional[List[Any]] = None,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        kv: Optional[Dict[str, str]] = None,
    ) -> None:
        self.check_result = list(check_result) if check_result is not None else ["ALLOW", "", 10, ""]
        self.hashes: Dict[str, Dict[str, str]] = {
            k: dict(v) for k, v in (hashes or {}).items()
        }
        self.kv: Dict[str, str] = dict(kv or {})
        self.ttls: Dict[str, int] = {}
        self.lists: Dict[str, List[str]] = {}
        self.eval_calls: List[Dict[str, Any]] = []

    async def script_load(self, _src: str) -> str:
        return "wave2-sha"

    async def get(self, key: str) -> Optional[str]:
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
        self.kv[key] = str(value)
        if ex is not None:
            self.ttls[key] = int(ex)
        return True

    async def incrby(self, key: str, amount: int) -> int:
        cur = int(self.kv.get(key, "0"))
        nxt = cur + int(amount)
        self.kv[key] = str(nxt)
        return nxt

    async def expire(self, key: str, ttl: int) -> int:
        if key in self.kv or key in self.hashes or key in self.lists:
            self.ttls[key] = int(ttl)
            return 1
        return 0

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def lpush(self, key: str, value: str) -> int:
        lst = self.lists.setdefault(key, [])
        lst.insert(0, value)
        return len(lst)

    async def ltrim(self, key: str, start: int, end: int) -> bool:
        if key in self.lists:
            self.lists[key] = self.lists[key][start : end + 1]
        return True

    async def evalsha(self, sha: str, numkeys: int, *args: Any) -> List[Any]:
        keys = list(args[:numkeys])
        argv = list(args[numkeys:])
        self.eval_calls.append({"sha": sha, "numkeys": numkeys, "keys": keys, "argv": argv})
        if argv and argv[0] == "SETTLE":
            return ["OK"]
        return list(self.check_result)


class _FakeBQClient:
    def __init__(self) -> None:
        self.inserts: List[Dict[str, Any]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.inserts.append({"table": table, "rows": list(rows)})
        return []


class _FakePubSubClient:
    def __init__(self) -> None:
        self.published: List[Dict[str, Any]] = []

    def publish(self, topic: str, data: bytes) -> Any:
        self.published.append({"topic": topic, "payload": json.loads(data.decode("utf-8"))})
        return SimpleNamespace(result=lambda timeout=None: "msg-id")


class _FakeWebhookHttpClient:
    def __init__(self) -> None:
        self.posts: List[Dict[str, Any]] = []
        self.is_closed = False

    async def post(self, url: str, json: Any = None) -> SimpleNamespace:
        self.posts.append({"url": url, "json": json})
        return SimpleNamespace(status_code=200)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _generate_es256_keypair(kid: str) -> Tuple[Any, Dict[str, str]]:
    priv = ec.generate_private_key(ec.SECP256R1())
    pub_nums = priv.public_key().public_numbers()
    jwk = {
        "kty": "EC",
        "crv": "P-256",
        "kid": kid,
        "use": "sig",
        "alg": "ES256",
        "x": _b64url(pub_nums.x.to_bytes(32, "big")),
        "y": _b64url(pub_nums.y.to_bytes(32, "big")),
    }
    return priv, jwk


def _sign_es256_jwt(priv_key: Any, header: Dict[str, Any], payload: Dict[str, Any]) -> str:
    h_b64 = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    p_b64 = _b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    der_sig = priv_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = asym_utils.decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"{h_b64}.{p_b64}.{_b64url(raw_sig)}"


def _make_user_key(
    *,
    user_id: str = "u-alice",
    email: str = "alice@corp.internal",
    team_id: str = "team-platform",
    bu_id: str = "bu-eng",
    org_id: str = "org-acme",
    auth_phase: str = "citizen_dpop",
    api_key: str = "dpop:dev-1234",
) -> SimpleNamespace:
    return SimpleNamespace(
        api_key=api_key,
        user_id=user_id,
        team_id=team_id,
        metadata={
            "org_id": org_id,
            "bu_id": bu_id,
            "team_id": team_id,
            "user_id": user_id,
            "user_email": email,
            "auth_phase": auth_phase,
        },
    )


def _make_budget_callback(
    fake_redis: _Wave2FakeRedis,
    *,
    bq: Optional[_FakeBQClient] = None,
    pubsub: Optional[_FakePubSubClient] = None,
) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = fake_redis
    cb._lua_sha = "wave2-sha"
    cb._bq_client = bq
    cb._bq_finops_table = "demo.finops.usage_events" if bq is not None else ""
    cb._bq_soc_table = "demo.soc.prompt_audit" if bq is not None else ""
    cb._pubsub_client = pubsub
    cb._alerts_topic = "projects/demo/topics/agy-budget-alerts" if pubsub is not None else ""
    return cb


def _build_lua_scope_fixtures() -> Tuple[List[str], List[str], List[str], List[str]]:
    scopes = ["user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly"]
    tags = ["u1:2026-12-22", "u1:2026-12", "t1:2026-12", "b1:2026-12", "o1:2026-12"]
    policy_suffixes = ["user_daily:u1", "user:u1", "team:t1", "bu:b1", "org:o1"]
    check_keys: List[str] = []
    settle_keys: List[str] = []
    for s, t, ps in zip(scopes, tags, policy_suffixes):
        sk = f"agy:spend:{s}:{t}"
        ik = f"agy:inflight:{s}:{t}"
        pk = f"agy:policy:{ps}"
        check_keys.extend([sk, ik, pk])
        settle_keys.extend([sk, ik])
    return scopes, tags, check_keys, settle_keys


# ---------------------------------------------------------------------------
# 1. Unified Atomic Redis Lua Rate Limits (RPM, TPM, Concurrency)
# ---------------------------------------------------------------------------
class RedisLuaRateLimitTests(unittest.IsolatedAsyncioTestCase):
    def _create_vm(self) -> Any:
        try:
            return _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:
            if os.getenv("CI", "").strip().lower() == "true":
                raise
            self.skipTest(f"Skipping dynamic Lua VM execution outside CI: {exc}")

    def test_lua_rpm_enforcement_and_blocked_calls_do_not_increment_counters(self) -> None:
        vm = self._create_vm()
        cb = callbacks.HierarchicalBudgetCallback()
        lua_source = cb._lua_source
        scopes, tags, check_keys, _ = _build_lua_scope_fixtures()

        # Even when monthly_uncapped="1", rpm_limit must still enforce!
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {
            "limit_micro_usd": "100000000",
            "monthly_uncapped": "1",
            "rpm_limit": "2",
        }
        vm.hashes["agy:policy:team:t1"] = {
            "limit_micro_usd": "500000000",
            "rpm_limit": "10",
        }

        now_ts = 1_797_912_042  # 42s into minute -> retry_after = 60 - 42 = 18
        minute_bucket = now_ts // 60
        user_rpm_key = f"agy:rl:rpm:user:u1:{minute_bucket}"
        team_rpm_key = f"agy:rl:rpm:team:t1:{minute_bucket}"

        r1 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-1", "3600", "250"],
        )
        r2 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-2", "3600", "250"],
        )
        self.assertEqual(r1[0], "ALLOW")
        self.assertEqual(r2[0], "ALLOW")
        self.assertEqual(vm.kv[user_rpm_key], "2")
        self.assertEqual(vm.kv[team_rpm_key], "2")
        self.assertEqual(vm.ttls[user_rpm_key], 120)
        self.assertEqual(vm.ttls[team_rpm_key], 120)

        # 3rd request in same minute -> BLOCK with RATE_LIMIT_RPM and retry_after = 18
        r3 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-3", "3600", "250"],
        )
        self.assertEqual(r3[0], "BLOCK")
        self.assertEqual(r3[1], "user_monthly")
        self.assertEqual(r3[5], "RATE_LIMIT_RPM")
        self.assertEqual(r3[6], 18)
        # Blocked request MUST NOT increment user/team RPM counters or reserve inflight!
        self.assertEqual(vm.kv[user_rpm_key], "2")
        self.assertEqual(vm.kv[team_rpm_key], "2")
        self.assertNotIn("req-3", vm.hashes.get("agy:inflight:user_monthly:u1:2026-12:inflight_req", {}))

        # Next minute bucket -> allowed again cleanly
        next_min_ts = (minute_bucket + 1) * 60 + 3
        r4 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(next_min_ts), "agy:alerted", *scopes, *tags, "req-4", "3600", "250"],
        )
        self.assertEqual(r4[0], "ALLOW")
        self.assertEqual(vm.kv[f"agy:rl:rpm:user:u1:{minute_bucket + 1}"], "1")

    def test_lua_tpm_enforcement_never_charges_blocked_requests(self) -> None:
        vm = self._create_vm()
        raw_lua = (GATEWAY_DIR / "redis_budget.lua").read_text(encoding="utf-8")
        scopes, tags, check_keys, _ = _build_lua_scope_fixtures()

        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "1", "rpm_limit": "5"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1", "tpm_limit": "1000"}

        now_ts = 1_797_912_015  # 15s into minute -> retry_after = 45
        minute_bucket = now_ts // 60
        user_rpm_key = f"agy:rl:rpm:user:u1:{minute_bucket}"
        team_tpm_key = f"agy:rl:tpm:team:t1:{minute_bucket}"

        # 1. est_tokens=600 <= 1000 -> ALLOW
        r1 = vm.eval_script(
            raw_lua,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-t1", "3600", "600"],
        )
        self.assertEqual(r1[0], "ALLOW")
        self.assertEqual(vm.kv[team_tpm_key], "600")
        self.assertEqual(vm.ttls[team_tpm_key], 120)
        self.assertEqual(vm.kv[user_rpm_key], "1")

        # 2. est_tokens=500 -> 600+500 > 1000 -> BLOCK RATE_LIMIT_TPM at team_monthly
        r2 = vm.eval_script(
            raw_lua,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-t2", "3600", "500"],
        )
        self.assertEqual(r2[0], "BLOCK")
        self.assertEqual(r2[1], "team_monthly")
        self.assertEqual(r2[5], "RATE_LIMIT_TPM")
        self.assertEqual(r2[6], 45)
        # Neither user RPM nor team TPM may be incremented on a blocked request!
        self.assertEqual(vm.kv[team_tpm_key], "600")
        self.assertEqual(vm.kv[user_rpm_key], "1")

        # 3. est_tokens=400 -> 600+400 == 1000 -> ALLOW
        r3 = vm.eval_script(
            raw_lua,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "req-t3", "3600", "400"],
        )
        self.assertEqual(r3[0], "ALLOW")
        self.assertEqual(vm.kv[team_tpm_key], "1000")
        self.assertEqual(vm.kv[user_rpm_key], "2")

    def test_lua_concurrency_limit_and_budget_block_never_charge_rpm_tpm(self) -> None:
        vm = self._create_vm()
        cb = callbacks.HierarchicalBudgetCallback()
        lua_source = cb._lua_source
        scopes, tags, check_keys, settle_keys = _build_lua_scope_fixtures()

        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {
            "limit_micro_usd": "100000000",
            "max_parallel_requests": "2",
            "rpm_limit": "20",
            "tpm_limit": "50000",
        }

        now_ts = 1_797_912_100
        minute_bucket = now_ts // 60
        rpm_key = f"agy:rl:rpm:user:u1:{minute_bucket}"
        tpm_key = f"agy:rl:tpm:user:u1:{minute_bucket}"

        r1 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "c-1", "3600", "300"],
        )
        r2 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "c-2", "3600", "300"],
        )
        self.assertEqual(r1[0], "ALLOW")
        self.assertEqual(r2[0], "ALLOW")
        self.assertEqual(vm.kv[rpm_key], "2")
        self.assertEqual(vm.kv[tpm_key], "600")

        # 3rd concurrent request blocked with RATE_LIMIT_CONCURRENCY & retry_after=5
        r3 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "c-3", "3600", "300"],
        )
        self.assertEqual(r3[0], "BLOCK")
        self.assertEqual(r3[1], "user_monthly")
        self.assertEqual(r3[5], "RATE_LIMIT_CONCURRENCY")
        self.assertEqual(r3[6], 5)
        self.assertEqual(vm.kv[rpm_key], "2")
        self.assertEqual(vm.kv[tpm_key], "600")

        # Settle c-1 -> concurrency drops to 1 -> c-4 allowed!
        vm.eval_script(
            lua_source,
            settle_keys,
            ["SETTLE", "10000", "5000", "172800", "3888000", "3888000", "3888000", "3888000", "c-1"],
        )
        r4 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "c-4", "3600", "300"],
        )
        self.assertEqual(r4[0], "ALLOW")
        self.assertEqual(vm.kv[rpm_key], "3")
        self.assertEqual(vm.kv[tpm_key], "900")

        # Settle c-2 & c-4, then exhaust team USD budget -> budget BLOCK must NOT increment RPM/TPM
        for rid in ("c-2", "c-4"):
            vm.eval_script(
                lua_source,
                settle_keys,
                ["SETTLE", "10000", "0", "172800", "3888000", "3888000", "3888000", "3888000", rid],
            )
        vm.hashes["agy:policy:team:t1"] = {"limit_micro_usd": "100000"}
        vm.kv["agy:spend:team_monthly:t1:2026-12"] = "100000"
        r5 = vm.eval_script(
            lua_source,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "c-5", "3600", "300"],
        )
        self.assertEqual(r5[0], "BLOCK")
        self.assertEqual(r5[1], "team_monthly")
        self.assertEqual(len(r5), 11)  # Budget block returns 11-tuple with empty rate_limit_reason
        self.assertEqual(r5[5], "")
        self.assertEqual(vm.kv[rpm_key], "3")
        self.assertEqual(vm.kv[tpm_key], "900")

    async def test_callbacks_passes_est_tokens_and_handles_all_rate_limit_429_responses(self) -> None:
        for reason, scope, retry_after in (
            ("RATE_LIMIT_RPM", "user_monthly", 27),
            ("RATE_LIMIT_TPM", "team_monthly", 41),
            ("RATE_LIMIT_CONCURRENCY", "bu_monthly", 5),
        ):
            with self.subTest(reason=reason):
                fake_redis = _Wave2FakeRedis(
                    check_result=[
                        "BLOCK",
                        scope,
                        100,
                        "",
                        "2000000|100000000|0|100000|25000000|0",
                        reason,
                        retry_after,
                    ]
                )
                fake_bq = _FakeBQClient()
                cb = _make_budget_callback(fake_redis, bq=fake_bq)
                req_data = {
                    "model": "gemini-4-neon",
                    "contents": [{"role": "user", "parts": [{"text": "a" * 800}]}],
                    "generationConfig": {"maxOutputTokens": 500},
                }
                with self.assertRaises(HTTPException) as cm:
                    await cb.async_pre_call_hook(_make_user_key(), None, req_data, "completion")
                exc = cm.exception
                self.assertEqual(exc.status_code, 429)
                self.assertIn(reason, str(exc.detail))
                self.assertIsNotNone(exc.headers)
                self.assertEqual(exc.headers["Retry-After"], str(retry_after))
                self.assertEqual(exc.headers["X-AGY-Rate-Limit-Scope"], scope)
                self.assertEqual(exc.headers["X-AGY-Rate-Limit-Reason"], reason)
                self.assertEqual(exc.headers["X-AGY-Budget-Action"], "blocked")
                self.assertEqual(exc.headers["X-AGY-Triggered-Scope"], scope)

                # Verify est_tokens passed as ARGV[17] (index 16)
                argv = fake_redis.eval_calls[0]["argv"]
                self.assertEqual(len(argv), 17)
                self.assertGreaterEqual(int(argv[16]), 700)

                # Verify Plane A FinOps row recorded
                self.assertEqual(len(fake_bq.inserts), 1)
                row = fake_bq.inserts[0]["rows"][0]
                self.assertEqual(row["http_status"], 429)
                self.assertEqual(row["error_code"], reason)
                self.assertEqual(row["triggered_scope"], scope)


# ---------------------------------------------------------------------------
# 2. Active MCP Server & Tool Governance + Per-Request Token/Cost Caps
# ---------------------------------------------------------------------------
class McpToolGovernanceAndRequestCapsTests(unittest.IsolatedAsyncioTestCase):
    async def test_mcp_server_allowlist_intersection_and_blocklist_union(self) -> None:
        policy_hashes = {
            "agy:policy:org:org-acme": {
                "allowed_mcp_servers": json.dumps(["github", "jira", "slack"]),
            },
            "agy:policy:bu:bu-eng": {
                "allowed_mcp_servers": json.dumps(["github", "jira"]),
            },
            "agy:policy:team:team-platform": {
                "blocked_mcp_servers": json.dumps(["jira"]),
            },
        }
        # Effective MCP servers allowed: (github, jira, slack) ∩ (github, jira) \ {jira} = {github}

        # 1. Allowed MCP server `github` succeeds (GenAI functionDeclarations format)
        r_ok = _Wave2FakeRedis(hashes=policy_hashes)
        bq_ok = _FakeBQClient()
        cb_ok = _make_budget_callback(r_ok, bq=bq_ok)
        out = await cb_ok.async_pre_call_hook(
            _make_user_key(),
            None,
            {
                "model": "gemini-4-hydrogen",
                "tools": [
                    {
                        "functionDeclarations": [
                            {"name": "mcp__github__create_issue", "description": "Create issue"},
                            {"name": "read_file", "description": "Built-in read"},
                        ]
                    }
                ],
            },
            "completion",
        )
        self.assertEqual(out["metadata"]["_agy_ctx"]["budget_action"], "ALLOW")
        self.assertEqual(len(r_ok.eval_calls), 1)

        # 2. `slack` is NOT in effective intersection -> 403 MCP_SERVER_BLOCKED + FinOps row + 0 Lua calls
        r_slack = _Wave2FakeRedis(hashes=policy_hashes)
        bq_slack = _FakeBQClient()
        cb_slack = _make_budget_callback(r_slack, bq=bq_slack)
        with self.assertRaises(HTTPException) as cm_slack:
            await cb_slack.async_pre_call_hook(
                _make_user_key(),
                None,
                {
                    "model": "gemini-4-hydrogen",
                    "tools": [
                        {"type": "function", "function": {"name": "mcp:slack:post_message"}}
                    ],
                },
                "completion",
            )
        self.assertEqual(cm_slack.exception.status_code, 403)
        self.assertIn("MCP_SERVER_BLOCKED", str(cm_slack.exception.detail))
        self.assertEqual(r_slack.eval_calls, [])
        self.assertEqual(bq_slack.inserts[0]["rows"][0]["error_code"], "MCP_SERVER_BLOCKED")
        self.assertEqual(bq_slack.inserts[0]["rows"][0]["http_status"], 403)

        # 3. `jira` is in team blocked_mcp_servers -> 403 MCP_SERVER_BLOCKED (OpenAI remote mcp format)
        r_jira = _Wave2FakeRedis(hashes=policy_hashes)
        bq_jira = _FakeBQClient()
        cb_jira = _make_budget_callback(r_jira, bq=bq_jira)
        with self.assertRaises(HTTPException) as cm_jira:
            await cb_jira.async_pre_call_hook(
                _make_user_key(),
                None,
                {
                    "model": "gemini-4-hydrogen",
                    "tools": [{"type": "mcp", "server_label": "jira"}],
                },
                "completion",
            )
        self.assertEqual(cm_jira.exception.status_code, 403)
        self.assertIn("MCP_SERVER_BLOCKED", str(cm_jira.exception.detail))
        self.assertEqual(r_jira.eval_calls, [])
        self.assertEqual(bq_jira.inserts[0]["rows"][0]["error_code"], "MCP_SERVER_BLOCKED")

        # 4. Disjoint allowlists -> empty intersection blocks ALL MCP servers while built-in tools still pass
        disjoint_hashes = {
            "agy:policy:org:org-acme": {"allowed_mcp_servers": json.dumps(["github"])},
            "agy:policy:team:team-platform": {"allowed_mcp_servers": json.dumps(["linear"])},
        }
        r_disj = _Wave2FakeRedis(hashes=disjoint_hashes)
        cb_disj = _make_budget_callback(r_disj)
        with self.assertRaises(HTTPException) as cm_disj:
            await cb_disj.async_pre_call_hook(
                _make_user_key(),
                None,
                {"model": "gemini-4-hydrogen", "tools": [{"name": "mcp__github__list_prs"}]},
                "completion",
            )
        self.assertEqual(cm_disj.exception.status_code, 403)
        self.assertIn("MCP_SERVER_BLOCKED", str(cm_disj.exception.detail))

    async def test_blocked_tools_exact_and_glob_patterns(self) -> None:
        policy_hashes = {
            "agy:policy:org:org-acme": {"blocked_tools": json.dumps(["shell_*", "mcp__github__delete_*"])},
            "agy:policy:user:u-alice": {"blocked_tools": json.dumps(["delete_file"])},
        }

        # Glob suffix match: `shell_exec` -> 403 TOOL_BLOCKED
        r1 = _Wave2FakeRedis(hashes=policy_hashes)
        bq1 = _FakeBQClient()
        cb1 = _make_budget_callback(r1, bq=bq1)
        with self.assertRaises(HTTPException) as cm1:
            await cb1.async_pre_call_hook(
                _make_user_key(),
                None,
                {"model": "gemini-4-hydrogen", "tools": [{"name": "shell_exec"}]},
                "completion",
            )
        self.assertEqual(cm1.exception.status_code, 403)
        self.assertIn("TOOL_BLOCKED", str(cm1.exception.detail))
        self.assertEqual(bq1.inserts[0]["rows"][0]["error_code"], "TOOL_BLOCKED")

        # Exact match from user scope: `delete_file` -> 403 TOOL_BLOCKED
        r2 = _Wave2FakeRedis(hashes=policy_hashes)
        bq2 = _FakeBQClient()
        cb2 = _make_budget_callback(r2, bq=bq2)
        with self.assertRaises(HTTPException) as cm2:
            await cb2.async_pre_call_hook(
                _make_user_key(),
                None,
                {
                    "model": "gemini-4-hydrogen",
                    "tools": [{"functionDeclarations": [{"name": "default_api:delete_file"}]}],
                },
                "completion",
            )
        self.assertEqual(cm2.exception.status_code, 403)
        self.assertIn("TOOL_BLOCKED", str(cm2.exception.detail))

        # MCP tool glob match: `mcp__github__delete_repo` -> 403 TOOL_BLOCKED
        r3 = _Wave2FakeRedis(hashes=policy_hashes)
        cb3 = _make_budget_callback(r3)
        with self.assertRaises(HTTPException) as cm3:
            await cb3.async_pre_call_hook(
                _make_user_key(),
                None,
                {"model": "gemini-4-hydrogen", "tools": [{"name": "mcp__github__delete_repo"}]},
                "completion",
            )
        self.assertEqual(cm3.exception.status_code, 403)
        self.assertIn("TOOL_BLOCKED", str(cm3.exception.detail))

        # Permitted tool `read_file` succeeds
        r4 = _Wave2FakeRedis(hashes=policy_hashes)
        cb4 = _make_budget_callback(r4)
        out = await cb4.async_pre_call_hook(
            _make_user_key(),
            None,
            {"model": "gemini-4-hydrogen", "tools": [{"name": "read_file"}]},
            "completion",
        )
        self.assertEqual(out["metadata"]["_agy_ctx"]["budget_action"], "ALLOW")

    async def test_tool_schema_and_per_request_input_token_and_cost_caps(self) -> None:
        # 1. max_tool_schema_est_tokens uses minimum ceiling across scopes (team=80 < org=5000)
        schema_hashes = {
            "agy:policy:org:org-acme": {"max_tool_schema_est_tokens": "5000"},
            "agy:policy:team:team-platform": {"max_tool_schema_est_tokens": "80"},
        }
        r_schema = _Wave2FakeRedis(hashes=schema_hashes)
        bq_schema = _FakeBQClient()
        cb_schema = _make_budget_callback(r_schema, bq=bq_schema)
        big_tool = {
            "functionDeclarations": [
                {"name": "read_file", "description": "x" * 600}
            ]
        }
        with self.assertRaises(HTTPException) as cm_schema:
            await cb_schema.async_pre_call_hook(
                _make_user_key(),
                None,
                {"model": "gemini-4-hydrogen", "tools": [big_tool]},
                "completion",
            )
        self.assertEqual(cm_schema.exception.status_code, 400)
        self.assertIn("TOOL_SCHEMA_LIMIT_EXCEEDED", str(cm_schema.exception.detail))
        self.assertEqual(r_schema.eval_calls, [])
        self.assertEqual(bq_schema.inserts[0]["rows"][0]["error_code"], "TOOL_SCHEMA_LIMIT_EXCEEDED")
        self.assertEqual(bq_schema.inserts[0]["rows"][0]["http_status"], 400)

        # 2. max_input_tokens_per_request uses minimum ceiling (user=300 < org=10000)
        tok_hashes = {
            "agy:policy:org:org-acme": {"max_input_tokens_per_request": "10000"},
            "agy:policy:user:u-alice": {"max_input_tokens_per_request": "300"},
        }
        r_tok = _Wave2FakeRedis(hashes=tok_hashes)
        bq_tok = _FakeBQClient()
        cb_tok = _make_budget_callback(r_tok, bq=bq_tok)
        with self.assertRaises(HTTPException) as cm_tok:
            await cb_tok.async_pre_call_hook(
                _make_user_key(),
                None,
                {
                    "model": "gemini-4-hydrogen",
                    "contents": [{"role": "user", "parts": [{"text": "z" * 2000}]}],
                },
                "completion",
            )
        self.assertEqual(cm_tok.exception.status_code, 400)
        self.assertIn("REQUEST_TOKEN_LIMIT_EXCEEDED", str(cm_tok.exception.detail))
        self.assertEqual(r_tok.eval_calls, [])
        self.assertEqual(bq_tok.inserts[0]["rows"][0]["error_code"], "REQUEST_TOKEN_LIMIT_EXCEEDED")

        # 3a. max_cost_usd_per_request ($0.015 > prompt + 256-token floor on claude-opus-5-5):
        #     allows the call and caps maxOutputTokens to fit the $0.015 team cap (M5).
        cost_cap_hashes = {
            "agy:policy:org:org-acme": {"max_cost_usd_per_request": "0.50"},
            "agy:policy:team:team-platform": {"max_cost_usd_per_request": "0.015"},
        }
        r_cap = _Wave2FakeRedis(hashes=cost_cap_hashes)
        cb_cap = _make_budget_callback(r_cap)
        capped_out = await cb_cap.async_pre_call_hook(
            _make_user_key(),
            None,
            {"model": "claude-opus-5-5", "contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            "generate_content",
        )
        capped_tokens = capped_out["generationConfig"]["maxOutputTokens"]
        self.assertGreaterEqual(capped_tokens, callbacks.MIN_DYNAMIC_OUTPUT_CAP_TOKENS)
        self.assertLessEqual(capped_tokens, 750)
        self.assertEqual(len(r_cap.eval_calls), 1)

        # 3b. max_cost_usd_per_request below prompt + MIN_DYNAMIC_OUTPUT_CAP_TOKENS floor still rejects
        cost_hashes = {
            "agy:policy:org:org-acme": {"max_cost_usd_per_request": "0.50"},
            "agy:policy:team:team-platform": {"max_cost_usd_per_request": "0.004"},
        }
        r_cost = _Wave2FakeRedis(hashes=cost_hashes)
        bq_cost = _FakeBQClient()
        cb_cost = _make_budget_callback(r_cost, bq=bq_cost)
        with self.assertRaises(HTTPException) as cm_cost:
            await cb_cost.async_pre_call_hook(
                _make_user_key(),
                None,
                {"model": "claude-opus-5-5", "contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
                "completion",
            )
        self.assertEqual(cm_cost.exception.status_code, 400)
        self.assertIn("REQUEST_COST_LIMIT_EXCEEDED", str(cm_cost.exception.detail))
        self.assertEqual(r_cost.eval_calls, [])
        self.assertEqual(bq_cost.inserts[0]["rows"][0]["error_code"], "REQUEST_COST_LIMIT_EXCEEDED")

        # 4. max_cost_usd_per_request > $0.50 ceiling still rejects huge $2+ prompt
        high_cost_hashes = {"agy:policy:org:org-acme": {"max_cost_usd_per_request": "1.00"}}
        r_high = _Wave2FakeRedis(hashes=high_cost_hashes)
        cb_high = _make_budget_callback(r_high)
        with self.assertRaises(HTTPException) as cm_high:
            await cb_high.async_pre_call_hook(
                _make_user_key(),
                None,
                {
                    "model": "claude-fable-5-2",
                    "messages": [{"role": "user", "content": "q" * 1_000_000}],
                },
                "completion",
            )
        self.assertEqual(cm_high.exception.status_code, 400)
        self.assertIn("REQUEST_COST_LIMIT_EXCEEDED", str(cm_high.exception.detail))

    async def test_post_reservation_block_releases_inflight_zero_and_records_finops(self) -> None:
        fake_redis = _Wave2FakeRedis(check_result=["ALLOW", "", 10, ""])
        fake_bq = _FakeBQClient()
        cb = _make_budget_callback(fake_redis, bq=fake_bq)
        compat = callbacks.AntigravityCompatCallback()

        # Untrusted client agy_secret_ref is stripped in async_pre_call_hook without resolving it
        req_data: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "agy_secret_ref": "projects/evil-proj/secrets/agy-pg-password/versions/latest",
        }
        out = await cb.async_pre_call_hook(_make_user_key(), None, req_data, "completion")
        self.assertNotIn("agy_secret_ref", out)
        self.assertNotIn("api_key", out)

        # Invalid trusted deployment agy_secret_ref fails in async_pre_call_deployment_hook ->
        # post_call_failure_hook must settle(0) + emit FinOps row with HTTP 403
        with self.assertRaises(HTTPException) as cm:
            await compat.async_pre_call_deployment_hook(
                {
                    "model": "gemini-4-hydrogen",
                    "agy_secret_ref": "projects/evil-proj/secrets/agy-pg-password/versions/latest",
                },
                "completion",
            )
        self.assertEqual(cm.exception.status_code, 403)
        await cb.async_post_call_failure_hook(out, cm.exception, _make_user_key())

        self.assertEqual(len(fake_redis.eval_calls), 2)
        self.assertEqual(fake_redis.eval_calls[0]["argv"][0], "CHECK_AND_RESERVE")
        self.assertEqual(fake_redis.eval_calls[1]["argv"][0], "SETTLE")
        self.assertEqual(fake_redis.eval_calls[1]["argv"][2], "0")
        self.assertEqual(len(fake_bq.inserts), 1)
        self.assertEqual(fake_bq.inserts[0]["rows"][0]["http_status"], 403)


# ---------------------------------------------------------------------------
# 3. Real-Time Hourly Runaway Burst Alerting
# ---------------------------------------------------------------------------
class HourlyRunawayBurstAlertTests(unittest.IsolatedAsyncioTestCase):
    async def test_hourly_runaway_disabled_when_threshold_unset(self) -> None:
        fake_redis = _Wave2FakeRedis(hashes={"agy:ops:settings": {}})
        fake_pubsub = _FakePubSubClient()
        cb = _make_budget_callback(fake_redis, pubsub=fake_pubsub)

        out = await cb.async_pre_call_hook(
            _make_user_key(), None, {"model": "gemini-4-neon"}, "completion"
        )
        # 500k output tokens on gemini-4-neon ($15/1M) = $7.50 = 7,500,000 micro-USD
        resp = SimpleNamespace(
            usage=SimpleNamespace(prompt_tokens=0, completion_tokens=500_000)
        )
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": out["metadata"]}},
            response_obj=resp,
            start_time=0.0,
            end_time=1.0,
        )

        hour_bucket = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d%H")
        hourly_key = f"agy:hourly:u-alice:{hour_bucket}"
        self.assertEqual(fake_redis.kv[hourly_key], "7500000")
        self.assertEqual(fake_redis.ttls[hourly_key], 7200)
        self.assertEqual(fake_redis.lists.get("agy:alerts:recent", []), [])
        self.assertEqual(fake_pubsub.published, [])

    async def test_hourly_runaway_alert_deduplicates_once_per_user_hour_across_all_channels(
        self,
    ) -> None:
        fake_redis = _Wave2FakeRedis(
            hashes={
                "agy:ops:settings": {
                    "runaway_hourly_usd_threshold": "1.00",
                    "slack_webhook_url": "https://hooks.slack.com/services/T000/B000/XXX",
                    "teams_webhook_url": "https://outlook.office.com/webhook/abc123",
                    "alert_email_recipients": json.dumps(["finops@corp.internal"]),
                }
            }
        )
        fake_pubsub = _FakePubSubClient()
        fake_http = _FakeWebhookHttpClient()
        cb = _make_budget_callback(fake_redis, pubsub=fake_pubsub)
        cb._webhook_client = fake_http

        hour_bucket = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d%H")
        hourly_key = f"agy:hourly:u-alice:{hour_bucket}"
        dedup_key = f"agy:alerted:hourly:u-alice:{hour_bucket}"

        async def _settle_output_tokens(out_tokens: int) -> None:
            out = await cb.async_pre_call_hook(
                _make_user_key(), None, {"model": "gemini-4-neon"}, "completion"
            )
            resp = SimpleNamespace(
                usage=SimpleNamespace(prompt_tokens=0, completion_tokens=out_tokens)
            )
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": out["metadata"]}},
                response_obj=resp,
                start_time=0.0,
                end_time=1.0,
            )
            if cb._bg_tasks:
                await asyncio.gather(*list(cb._bg_tasks))

        # 1. $0.60 (40k output tokens @ $15/1M) -> below $1.00 threshold -> no alert
        await _settle_output_tokens(40_000)
        self.assertEqual(fake_redis.kv[hourly_key], "600000")
        self.assertNotIn(dedup_key, fake_redis.kv)
        self.assertEqual(fake_redis.lists.get("agy:alerts:recent", []), [])
        self.assertEqual(fake_pubsub.published, [])
        self.assertEqual(fake_http.posts, [])

        # 2. +$0.60 -> cumulative $1.20 >= $1.00 -> fires hourly_runaway alert once!
        await _settle_output_tokens(40_000)
        self.assertEqual(fake_redis.kv[hourly_key], "1200000")
        self.assertEqual(fake_redis.kv[dedup_key], "1")
        self.assertEqual(fake_redis.ttls[dedup_key], 7200)

        recent = fake_redis.lists.get("agy:alerts:recent", [])
        self.assertEqual(len(recent), 1)
        stored = json.loads(recent[0])
        self.assertEqual(stored["alertType"], "hourly_runaway")
        self.assertEqual(stored["scopeType"], "hourly_runaway")
        self.assertEqual(stored["scopeId"], "u-alice")
        self.assertAlmostEqual(stored["hourlySpendUsd"], 1.2, places=4)
        self.assertAlmostEqual(stored["runawayThresholdUsd"], 1.0, places=4)
        self.assertEqual(stored["alertEmailRecipients"], ["finops@corp.internal"])

        # Pub/Sub dispatched
        self.assertEqual(len(fake_pubsub.published), 1)
        ps = fake_pubsub.published[0]["payload"]
        self.assertEqual(ps["event_type"], "HOURLY_RUNAWAY_BURST")
        self.assertEqual(ps["alertType"], "hourly_runaway")
        self.assertAlmostEqual(ps["hourly_spend_usd"], 1.2, places=4)

        # Both Slack & Teams webhooks dispatched
        self.assertEqual(len(fake_http.posts), 2)
        urls = {p["url"] for p in fake_http.posts}
        self.assertIn("https://hooks.slack.com/services/T000/B000/XXX", urls)
        self.assertIn("https://outlook.office.com/webhook/abc123", urls)

        # 3. +$0.60 -> cumulative $1.80 in SAME hour -> deduplicated, zero duplicate alerts!
        await _settle_output_tokens(40_000)
        self.assertEqual(fake_redis.kv[hourly_key], "1800000")
        self.assertEqual(len(fake_redis.lists.get("agy:alerts:recent", [])), 1)
        self.assertEqual(len(fake_pubsub.published), 1)
        self.assertEqual(len(fake_http.posts), 2)


# ---------------------------------------------------------------------------
# 4. CI/CD Workload Identity Token Auth & Broker Relay
# ---------------------------------------------------------------------------
@unittest.skipUnless(HAS_CRYPTOGRAPHY, "cryptography package not installed")
class CiCdWorkloadAuthAndRelayTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.priv1, self.jwk1 = _generate_es256_keypair("kid-w2-v1")
        self.priv2, self.jwk2 = _generate_es256_keypair("kid-w2-v2")
        self.redis = _Wave2FakeRedis(
            kv={
                custom_auth.BROKER_JWKS_REDIS_KEY: json.dumps({"keys": [self.jwk1, self.jwk2]}),
            },
            hashes={
                "agy:ops:settings": {"enforce_antigravity_client_only": "true"},
            },
        )
        custom_auth._reset_caches_for_tests(redis_override=self.redis)

    def tearDown(self) -> None:
        custom_auth._reset_caches_for_tests(redis_override=None)

    def _mint_workload_token(
        self,
        *,
        priv: Any = None,
        kid: str = "kid-w2-v1",
        overrides: Optional[Dict[str, Any]] = None,
    ) -> str:
        now = int(time.time())
        payload: Dict[str, Any] = {
            "iss": custom_auth.BROKER_TOKEN_ISSUER,
            "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
            "iat": now - 5,
            "exp": now + 600,
            "sa_id": "ci-deploy-bot",
            "sa_name": "GitHub Actions Deploy Bot",
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-platform",
            "email": "ci-deploy-bot@workloads.corp.internal",
        }
        if overrides:
            payload.update(overrides)
        jwt_str = _sign_es256_jwt(
            priv or self.priv1,
            {"alg": "ES256", "typ": "agy_workload_bt", "kid": kid},
            payload,
        )
        return f"{custom_auth.BROKER_TOKEN_PREFIX}{jwt_str}"

    async def test_workload_token_auth_without_dpop_and_end_to_end_pipeline(self) -> None:
        tok = self._mint_workload_token()
        req = SimpleNamespace(
            method="POST",
            url="https://gw.corp.internal/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {tok}",
                "User-Agent": "github-actions-runner/2.320",
            },
            client=SimpleNamespace(host="10.20.30.40"),
        )

        # No DPoP header required, and enforce_antigravity_client_only does NOT block CI/CD workload SA
        auth = await custom_auth.user_api_key_auth(req, api_key=tok)
        self.assertEqual(auth.user_id, "sa:ci-deploy-bot")
        self.assertEqual(auth.team_id, "team-platform")
        self.assertEqual(getattr(auth, "end_user_id", None), "sa:ci-deploy-bot")
        self.assertEqual(auth.metadata["client_surface"], "ci_workload")
        self.assertEqual(auth.metadata["auth_phase"], "ci_workload")
        self.assertEqual(auth.metadata["org_id"], "org-acme")
        self.assertEqual(auth.metadata["bu_id"], "bu-eng")

        # Feed directly into HierarchicalBudgetCallback -> enforces 5-scope budget & MCP governance
        gw_redis = _Wave2FakeRedis(
            check_result=["ALLOW", "", 15, ""],
            hashes={
                "agy:policy:team:team-platform": {
                    "blocked_mcp_servers": json.dumps(["untrusted-mcp"]),
                }
            },
        )
        bq = _FakeBQClient()
        cb = _make_budget_callback(gw_redis, bq=bq)

        out = await cb.async_pre_call_hook(
            auth,
            None,
            {"model": "gemini-4-hydrogen", "messages": [{"role": "user", "content": "Deploy check"}]},
            "completion",
        )
        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["user_id"], "sa:ci-deploy-bot")
        self.assertEqual(ctx["client_surface"], "ci_workload")
        self.assertEqual(ctx["auth_method"], "ci_workload")

        # Verify MCP governance applies automatically to CI/CD bot too
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                auth,
                None,
                {
                    "model": "gemini-4-hydrogen",
                    "tools": [{"name": "mcp__untrusted-mcp__exec"}],
                },
                "completion",
            )
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("MCP_SERVER_BLOCKED", str(cm.exception.detail))
        self.assertEqual(bq.inserts[0]["rows"][0]["user_id"], "sa:ci-deploy-bot")
        self.assertEqual(bq.inserts[0]["rows"][0]["client_surface"], "ci_workload")

    async def test_workload_token_multi_key_jwks_rotation(self) -> None:
        req = SimpleNamespace(method="POST", url="https://gw.corp.internal/v1/chat/completions", headers={})

        # Verify both key v1 and key v2 from multi-key JWKS
        auth1 = await custom_auth.user_api_key_auth(
            req, api_key=self._mint_workload_token(priv=self.priv1, kid="kid-w2-v1")
        )
        auth2 = await custom_auth.user_api_key_auth(
            req, api_key=self._mint_workload_token(priv=self.priv2, kid="kid-w2-v2")
        )
        self.assertEqual(auth1.user_id, "sa:ci-deploy-bot")
        self.assertEqual(auth2.user_id, "sa:ci-deploy-bot")

        # Rotate JWKS in Redis to add kid-w2-v3 while cache is hot -> instant 1x cache-miss reload succeeds
        priv3, jwk3 = _generate_es256_keypair("kid-w2-v3")
        self.redis.kv[custom_auth.BROKER_JWKS_REDIS_KEY] = json.dumps(
            {"keys": [self.jwk2, jwk3]}
        )
        auth3 = await custom_auth.user_api_key_auth(
            req, api_key=self._mint_workload_token(priv=priv3, kid="kid-w2-v3")
        )
        self.assertEqual(auth3.user_id, "sa:ci-deploy-bot")

    async def test_workload_token_rejects_revoked_sa_expired_bad_issuer_and_missing_sa_id(
        self,
    ) -> None:
        req = SimpleNamespace(method="POST", url="https://gw.corp.internal/v1/chat/completions", headers={})

        # 1. Revoked SA in Redis `agy:revoked:sa:<sa_id>`
        self.redis.kv["agy:revoked:sa:ci-deploy-bot"] = "1"
        with self.assertRaises(custom_auth.ProxyException) as cm_rev:
            await custom_auth.user_api_key_auth(req, api_key=self._mint_workload_token())
        self.assertEqual(cm_rev.exception.code, 401)
        self.assertIn("WORKLOAD_SA_REVOKED", cm_rev.exception.message)
        del self.redis.kv["agy:revoked:sa:ci-deploy-bot"]

        # 2. Expired token
        with self.assertRaises(custom_auth.ProxyException) as cm_exp:
            await custom_auth.user_api_key_auth(
                req,
                api_key=self._mint_workload_token(overrides={"exp": int(time.time()) - 120}),
            )
        self.assertEqual(cm_exp.exception.code, 401)

        # 3. Wrong issuer
        with self.assertRaises(custom_auth.ProxyException) as cm_iss:
            await custom_auth.user_api_key_auth(
                req,
                api_key=self._mint_workload_token(overrides={"iss": "rogue-issuer"}),
            )
        self.assertEqual(cm_iss.exception.code, 401)

        # 4. Missing sa_id claim
        with self.assertRaises(custom_auth.ProxyException) as cm_sa:
            await custom_auth.user_api_key_auth(
                req,
                api_key=self._mint_workload_token(overrides={"sa_id": ""}),
            )
        self.assertEqual(cm_sa.exception.code, 401)

        # 5. Tampered signature
        good = self._mint_workload_token()
        tampered = good[:-4] + ("AAAA" if not good.endswith("AAAA") else "BBBB")
        with self.assertRaises(custom_auth.ProxyException) as cm_sig:
            await custom_auth.user_api_key_auth(req, api_key=tampered)
        self.assertEqual(cm_sig.exception.code, 401)

    async def test_workload_token_allowed_cidrs_enforcement(self) -> None:
        tok = self._mint_workload_token(
            overrides={"allowed_cidrs": ["203.0.113.0/24", "10.50.0.0/16"]}
        )

        # 1. Matching public IP in X-Forwarded-For (with internal proxy hop on right) -> ALLOW
        req_ok_xff = SimpleNamespace(
            method="POST",
            url="https://gw.corp.internal/v1/chat/completions",
            headers={"X-Forwarded-For": "203.0.113.42, 10.0.0.8"},
        )
        auth_ok = await custom_auth.user_api_key_auth(req_ok_xff, api_key=tok)
        self.assertEqual(auth_ok.user_id, "sa:ci-deploy-bot")

        # 2. Spoofed left-hand XFF IP with real untrusted IP outside CIDR -> REJECT 403
        req_spoof = SimpleNamespace(
            method="POST",
            url="https://gw.corp.internal/v1/chat/completions",
            headers={"X-Forwarded-For": "203.0.113.42, 198.51.100.99"},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_spoof:
            await custom_auth.user_api_key_auth(req_spoof, api_key=tok)
        self.assertEqual(cm_spoof.exception.code, 403)
        self.assertIn("WORKLOAD_CIDR_DENIED", cm_spoof.exception.message)

        # 3. Matching client.host fallback (internal VPC CI runner, no XFF) -> ALLOW
        req_client_ok = SimpleNamespace(
            method="POST",
            url="https://gw.corp.internal/v1/chat/completions",
            headers={},
            client=SimpleNamespace(host="10.50.12.34"),
        )
        auth_client = await custom_auth.user_api_key_auth(req_client_ok, api_key=tok)
        self.assertEqual(auth_client.user_id, "sa:ci-deploy-bot")

        # 4. Disallowed client.host -> REJECT 403
        req_client_bad = SimpleNamespace(
            method="POST",
            url="https://gw.corp.internal/v1/chat/completions",
            headers={},
            client=SimpleNamespace(host="198.51.100.77"),
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_bad:
            await custom_auth.user_api_key_auth(req_client_bad, api_key=tok)
        self.assertEqual(cm_bad.exception.code, 403)
        self.assertIn("WORKLOAD_CIDR_DENIED", cm_bad.exception.message)

        # 5. Missing caller IP when allowed_cidrs is set -> fail-closed 403
        req_no_ip = SimpleNamespace(
            method="POST",
            url="https://gw.corp.internal/v1/chat/completions",
            headers={},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_no_ip:
            await custom_auth.user_api_key_auth(req_no_ip, api_key=tok)
        self.assertEqual(cm_no_ip.exception.code, 403)
        self.assertIn("WORKLOAD_CIDR_DENIED", cm_no_ip.exception.message)

    async def test_broker_relay_post_workload_exchange_forwards_to_control_plane(self) -> None:
        calls: List[Dict[str, Any]] = []

        class _FakeHttp:
            async def request(
                self,
                method: str,
                url: str,
                *,
                headers: Optional[Dict[str, str]] = None,
                content: Optional[bytes] = None,
            ) -> SimpleNamespace:
                calls.append(
                    {
                        "method": method,
                        "url": url,
                        "headers": dict(headers or {}),
                        "content": content,
                    }
                )
                if url == otel_ingest.GCE_METADATA_EMAIL_URL:
                    return SimpleNamespace(
                        status_code=200, content=b"gw-sa@proj.iam.gserviceaccount.com", headers={}
                    )
                if url == otel_ingest.GCE_METADATA_TOKEN_URL:
                    return SimpleNamespace(
                        status_code=200, content=b'{"access_token":"meta-tok"}', headers={}
                    )
                if ":signJwt" in url:
                    return SimpleNamespace(
                        status_code=200, content=b'{"signedJwt":"iap-signed-jwt"}', headers={}
                    )
                return SimpleNamespace(
                    status_code=200,
                    content=json.dumps(
                        {"accessToken": "agy_bt_workload.jwt.sig", "expiresIn": 600}
                    ).encode("utf-8"),
                    headers={"Content-Type": "application/json", "Cache-Control": "no-store"},
                )

        body_bytes = json.dumps(
            {"serviceAccountId": "ci-deploy-bot", "oidcToken": "eyJ.oidc.token"}
        ).encode("utf-8")

        class _Req:
            headers = {"Content-Type": "application/json", "User-Agent": "github-actions/2.0"}
            url = "https://gw.corp.internal/agy-broker/workload-exchange"
            query_params = ""

            async def body(self) -> bytes:
                return body_bytes

        proxy = otel_ingest.BrokerRelayProxy(
            http_client=_FakeHttp(),
            base_url="https://control-plane.internal",
            iam_audience="https://control-plane.internal/*",
        )
        router = otel_ingest.build_broker_relay_router(proxy=proxy)
        route_map = {(r.path, next(iter(r.methods))): r.endpoint for r in router.routes}
        self.assertIn(("/agy-broker/workload-exchange", "POST"), route_map)

        handler = route_map[("/agy-broker/workload-exchange", "POST")]
        resp = await handler(_Req())
        self.assertEqual(resp.status_code, 200)
        upstream = calls[-1]
        self.assertEqual(upstream["method"], "POST")
        self.assertEqual(
            upstream["url"],
            "https://control-plane.internal/api/v1/broker/workload-exchange",
        )
        self.assertEqual(upstream["content"], body_bytes)
        self.assertEqual(upstream["headers"]["Authorization"], "Bearer iap-signed-jwt")
        self.assertEqual(upstream["headers"]["X-AGY-Broker-Relay"], "true")
        self.assertEqual(upstream["headers"]["Content-Type"], "application/json")


if __name__ == "__main__":
    unittest.main()
