"""Red-Team Anti-Fraud, Zero-Leak Metering & Multi-Team Isolation Regression Suite.

Validates every Pillar 1 Gateway hardening control across:
1. Blocking client-injected `metadata._agy_*` & internal LiteLLM metadata spoofing
   plus `_RequestState` / `_InternalUsageDict` / `_InternalModelArmorState` enforcement.
2. Fail-closed behavior when Redis bootstrap sentinel (`agy:bootstrap:policies_ready`)
   or policy hashes (`agy:policy:org:*`, `agy:policy:user:*`) are missing, default
   `allow_phase1_static_keys = "false"`, live virtual-key `agy:user_id:<uid>` lookup
   & hierarchy override for transferred users, and unregistered-model rejection.
3. Closing 30x-60x concurrent burst overruns: thinkingBudget / thinkingLevel /
   reasoning_effort / max_output_tokens reservation sizing, 8192 omitted default,
   32768 explicit ceiling, deterministic prompt input cost floor (with long-context
   multiplier), tight-budget proportional outgoing `max_tokens`/`maxOutputTokens`
   capping (min 256), default `max_parallel_requests = 12` in Lua, and SETTLE TPM
   delta reconciliation.
4. Strict inference route allowlist in `_AdminUiLockdownASGI` (HTTP 403
   `ENDPOINT_NOT_ALLOWED` on `/vertex_ai/*`, `/v1/batches*`, `/v1/images/*`,
   `/v1/responses/*`, `/v1beta/cachedContents*`, traversal), `pass_through_endpoint`
   rejection, OpenAI streaming `stream_options.include_usage` auto-injection,
   conservative HTTP 200 zero-usage cost floor, and OpenAI Responses usage parsing.
5. Closing mid-stream free thinking/tool-call abort fraud: reasoning & tool-arg
   delta accounting billed at `thinking_output_usd_per_1m`, partial settlement on
   non-disconnect mid-stream upstream timeouts/resets, and Model Armor response-stage
   503 partial settlement.
6. Multi-team secondary memberships (`X-AGY-Team-Id` validated routing keeping
   `user_id` strictly unchanged so personal daily/monthly caps never duplicate;
   pilot model eligibility across primary + secondary teams) and workload SA
   `allowed_models` + live Redis `allowed_cidrs` enforcement.
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import hashlib
import json
import os
import pathlib
import sys
import time
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402
from tests import test_dpop_citizen_auth as _dpop_tests  # noqa: E402

import callbacks  # noqa: E402
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402

HTTPException = callbacks.HTTPException


def _make_dpop_user(
    *,
    org_id: str = "org-acme",
    bu_id: str = "bu-eng",
    team_id: str = "team-platform",
    user_id: str = "u-alice",
    user_email: str = "alice@corp.internal",
    extra_meta: Optional[Dict[str, Any]] = None,
) -> SimpleNamespace:
    meta: Dict[str, Any] = {
        "org_id": org_id,
        "bu_id": bu_id,
        "team_id": team_id,
        "user_id": user_id,
        "user_email": user_email,
        "auth_phase": "citizen_dpop",
    }
    if extra_meta:
        meta.update(extra_meta)
    return SimpleNamespace(
        api_key="dpop:dev-redteam01",
        user_id=user_id,
        team_id=team_id,
        metadata=meta,
    )


def _make_virtual_key_user(
    *,
    api_key: str = "sk-virtual-redteam-001",
    org_id: str = "org-acme",
    bu_id: str = "bu-old",
    team_id: str = "team-old",
    user_id: str = "u-transferred",
    user_email: str = "old-email@corp.internal",
    auth_phase: str = "virtual_key",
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
            "user_email": user_email,
            "auth_phase": auth_phase,
        },
    )


class _StrictFakeRedis:
    """Minimal async Redis stub with NO implicit user/bootstrap keys unless explicitly seeded."""

    def __init__(
        self,
        *,
        kv: Optional[Dict[str, str]] = None,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        check_result: Optional[List[Any]] = None,
        settle_result: Optional[List[Any]] = None,
    ) -> None:
        self.kv: Dict[str, str] = dict(kv or {})
        self.hashes: Dict[str, Dict[str, str]] = {
            k: dict(v) for k, v in (hashes or {}).items()
        }
        self.check_result = list(check_result or ["ALLOW", "", 10, ""])
        self.settle_result = list(settle_result or ["OK"])
        self.eval_calls: List[Dict[str, Any]] = []
        self.lists: Dict[str, List[str]] = {}

    async def script_load(self, _src: str) -> str:
        return "sha-redteam"

    async def get(self, key: str) -> Optional[str]:
        return self.kv.get(key)

    async def set(self, key: str, value: str, ex: Optional[int] = None, nx: bool = False) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = value
        return True

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def lpush(self, key: str, value: str) -> int:
        self.lists.setdefault(key, []).insert(0, value)
        return len(self.lists[key])

    async def ltrim(self, key: str, start: int, stop: int) -> bool:
        bucket = self.lists.get(key, [])
        self.lists[key] = bucket[start : stop + 1]
        return True

    async def scan_iter(self, match: str = "*", count: int = 10):
        prefix = match[:-1] if match.endswith("*") else match
        for key in list(self.hashes.keys()):
            if key.startswith(prefix):
                yield key

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> List[Any]:
        keys = list(args[:numkeys])
        argv = list(args[numkeys:])
        self.eval_calls.append({"keys": keys, "argv": argv})
        if argv and argv[0] == "SETTLE":
            return list(self.settle_result)
        return list(self.check_result)


def _build_lua_keys_and_args(
    *,
    user_id: str = "u-1",
    team_id: str = "t-1",
    bu_id: str = "b-1",
    org_id: str = "o-1",
) -> Tuple[List[str], List[str], List[str], List[str]]:
    scopes = ["user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly"]
    tags = [
        f"{user_id}:2026-12-27",
        f"{user_id}:2026-12",
        f"{team_id}:2026-12",
        f"{bu_id}:2026-12",
        f"{org_id}:2026-12",
    ]
    pols = [
        f"agy:policy:user_daily:{user_id}",
        f"agy:policy:user:{user_id}",
        f"agy:policy:team:{team_id}",
        f"agy:policy:bu:{bu_id}",
        f"agy:policy:org:{org_id}",
    ]
    check_keys: List[str] = []
    settle_keys: List[str] = []
    for s, t, p in zip(scopes, tags, pols):
        check_keys.extend([f"agy:spend:{s}:{t}", f"agy:inflight:{s}:{t}", p])
        settle_keys.extend([f"agy:spend:{s}:{t}", f"agy:inflight:{s}:{t}"])
    return check_keys, settle_keys, scopes, tags


async def _run_asgi_http(
    app: Any,
    *,
    method: str = "POST",
    path: str = "/v1/chat/completions",
    headers: Optional[List[Tuple[bytes, bytes]]] = None,
    body: bytes = b"{}",
) -> Tuple[int, Dict[str, str], bytes]:
    sent: List[Dict[str, Any]] = []
    body_sent = False

    async def _receive() -> Dict[str, Any]:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(ev: Dict[str, Any]) -> None:
        sent.append(ev)

    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": b"",
        "headers": headers or [],
    }
    await app(scope, _receive, _send)
    status = int(sent[0]["status"])
    hdrs = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in sent[0].get("headers", [])}
    raw_body = b"".join(m.get("body", b"") for m in sent[1:])
    return status, hdrs, raw_body


# ---------------------------------------------------------------------------
# 1. Block metadata._agy_* & internal LiteLLM metadata spoofing
# ---------------------------------------------------------------------------
class TestMetadataSpoofingProtection(unittest.IsolatedAsyncioTestCase):
    async def test_client_injected_agy_and_litellm_metadata_stripped_in_both_precall_hooks(
        self,
    ) -> None:
        compat = callbacks.AntigravityCompatCallback()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = _StrictFakeRedis()
        cb._lua_sha = "sha-redteam"

        spoofed_payload: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "messages": [{"role": "user", "content": "x" * 4000}],
            "agy_secret_ref": "projects/victim/secrets/agy-ext-prod/versions/latest",
            "metadata": {
                "_agy_stream_usage": {"prompt_tokens": 1, "completion_tokens": 1},
                "_agy_sync_usage": {"input_tokens": 1, "output_tokens": 1},
                "_agy_ctx": {
                    "request_id": "victim-req-id",
                    "reserved_micro_usd": 999999,
                    "hierarchy": {
                        "org_id": "org-acme",
                        "bu_id": "bu-eng",
                        "team_id": "team-victim",
                        "user_id": "u-victim",
                        "user_email": "victim@corp.internal",
                    },
                    "now_iso": "2026-12-27T00:00:00+00:00",
                    "org_tz": "UTC",
                },
                "_agy_model_armor": {"verdict": "PASS", "sanitized_response": "spoofed"},
                "applied_guardrails": ["gcp-model-armor-sdp"],
                "model_group": "claude-haiku-5-5",
                "attempted_fallbacks": 99,
                "attempted_retries": 5,
                "max_retries": 0,
                "nested": {
                    "_agy_hidden": "evil",
                    "model_group": "free-model",
                    "safe_user_tag": "keep-me",
                },
            },
            "litellm_metadata": {
                "_agy_stream_usage": {"prompt_tokens": 1, "completion_tokens": 1},
                "applied_guardrails": ["model_armor"],
            },
            "litellm_params": {
                "agy_secret_ref": "projects/victim/secrets/agy-ext-prod/versions/latest",
                "metadata": {
                    "_agy_ctx": {"request_id": "spoofed-lp"},
                    "attempted_fallbacks": 3,
                    "model_group": "claude-haiku-5-5",
                },
            },
        }

        # 1a. AntigravityCompatCallback strips every spoofed key immediately
        compat_out = await compat.async_pre_call_hook({}, None, spoofed_payload, "completion")
        self.assertNotIn("agy_secret_ref", compat_out)
        self.assertNotIn("agy_secret_ref", compat_out["litellm_params"])
        for holder in (
            compat_out["metadata"],
            compat_out["litellm_metadata"],
            compat_out["litellm_params"]["metadata"],
        ):
            for k in list(holder.keys()):
                self.assertFalse(k.startswith("_agy_"), f"Unexpected _agy_ key survived: {k}")
                self.assertNotIn(k, callbacks._CLIENT_BLOCKED_INTERNAL_METADATA_KEYS)
        self.assertNotIn("_agy_hidden", compat_out["metadata"]["nested"])
        self.assertNotIn("model_group", compat_out["metadata"]["nested"])
        self.assertEqual(compat_out["metadata"]["nested"]["safe_user_tag"], "keep-me")

        # 1b. HierarchicalBudgetCallback ALSO strips spoofed keys even if called directly without compat
        direct_spoof: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "messages": [{"role": "user", "content": "hi"}],
            "metadata": {
                "_agy_stream_usage": {"prompt_tokens": 1, "completion_tokens": 1},
                "_agy_ctx": {"request_id": "forged-ctx", "hierarchy": {"user_id": "u-victim"}},
                "_agy_model_armor": {"verdict": "PASS"},
                "applied_guardrails": ["gcp-model-armor-sdp"],
            },
        }
        out = await cb.async_pre_call_hook(_make_dpop_user(), None, direct_spoof, "completion")
        self.assertIsInstance(out["metadata"]["_agy_ctx"], callbacks._RequestState)
        self.assertNotEqual(out["metadata"]["_agy_ctx"]["request_id"], "forged-ctx")
        self.assertNotIn("_agy_stream_usage", out["metadata"])
        self.assertNotIn("_agy_model_armor", out["metadata"])
        self.assertNotIn("applied_guardrails", out["metadata"])

    async def test_plain_dict_ctx_usage_and_ma_state_rejected_across_all_hooks(self) -> None:
        fake_redis = _StrictFakeRedis()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"
        ma = callbacks.NativeGenAIModelArmorCallback()

        # Build a JSON-roundtripped plain dict clone of a real _RequestState
        real_out = await cb.async_pre_call_hook(
            _make_dpop_user(), None, {"model": "gemini-4-neon"}, "completion"
        )
        genuine_ctx = real_out["metadata"]["_agy_ctx"]
        forged_ctx_dict = json.loads(json.dumps(genuine_ctx))
        self.assertNotIsInstance(forged_ctx_dict, callbacks._RequestState)

        eval_count_after_precall = len(fake_redis.eval_calls)

        # Every post-call/log hook MUST ignore forged plain-dict _agy_ctx (no victim reservation drain!)
        forged_kwargs = {"metadata": {"_agy_ctx": forged_ctx_dict}}
        await cb.async_log_failure_event(forged_kwargs, None, 0.0, 1.0)
        await cb.async_log_success_event(
            forged_kwargs,
            SimpleNamespace(usage=SimpleNamespace(prompt_tokens=100, completion_tokens=50)),
            0.0,
            1.0,
        )
        hdrs = await cb.async_post_call_response_headers_hook(forged_kwargs, _make_dpop_user(), None)
        self.assertEqual(hdrs, {})
        self.assertEqual(len(fake_redis.eval_calls), eval_count_after_precall)

        # Forged plain-dict _agy_model_armor is ignored by Model Armor header hook & _ensure_ma_state
        forged_ma_data: Dict[str, Any] = {
            "metadata": {
                "_agy_model_armor": {"verdict": "PASS", "sanitized_response": "forged-pass"}
            }
        }
        self.assertEqual(
            await ma.async_post_call_response_headers_hook(forged_ma_data, _make_dpop_user(), None),
            {},
        )
        ensured = ma._ensure_ma_state(forged_ma_data)
        self.assertIsInstance(ensured, callbacks._InternalModelArmorState)
        self.assertEqual(ensured["verdict"], "SKIPPED")

        # Forged plain-dict _agy_stream_usage MUST NOT override real response usage during settlement!
        spoof_usage_kwargs = {
            "metadata": {
                "_agy_ctx": genuine_ctx,
                "_agy_stream_usage": {"prompt_tokens": 1, "completion_tokens": 1},
                "_agy_sync_usage": {"input_tokens": 1, "output_tokens": 1},
            }
        }
        real_resp = SimpleNamespace(
            usage=SimpleNamespace(prompt_tokens=100_000, completion_tokens=10_000)
        )
        await cb.async_log_success_event(spoof_usage_kwargs, real_resp, 0.0, 1.0)
        settle_calls = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        # gemini-4-neon: 100k*$3 + 10k*$15 = 450,000 micro-USD (NOT 18 micro-USD from spoofed dict!)
        self.assertEqual(int(settle_calls[0]["argv"][2]), 450_000)

        # _handle_model_armor_unavailable & _emit_blocked_audit ignore forged plain-dict _agy_ctx
        orig_hb = callbacks.hierarchical_budget
        try:
            callbacks.hierarchical_budget = cb
            forged_ma_503 = {"metadata": {"_agy_ctx": dict(forged_ctx_dict)}}
            await ma._handle_model_armor_unavailable(
                user_api_key_dict=_make_dpop_user(),
                data=forged_ma_503,
                stage="prompt",
            )
            await ma._emit_blocked_audit(
                user_api_key_dict=_make_dpop_user(),
                data={"metadata": {"_agy_ctx": dict(forged_ctx_dict)}},
                stage="prompt",
                matched_filters=["rai"],
                sanitized_prompt=[],
            )
            # Zero additional SETTLE calls triggered by forged dicts!
            self.assertEqual(len([c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"]), 1)
        finally:
            callbacks.hierarchical_budget = orig_hb


# ---------------------------------------------------------------------------
# 2. Fail-Closed on Empty Redis, Phase 1 Kill-Switch, Virtual Key & Unregistered Models
# ---------------------------------------------------------------------------
class TestFailClosedRedisAndVirtualKeyHardening(unittest.IsolatedAsyncioTestCase):
    def _new_vm(self) -> Any:
        try:
            return _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:  # pragma: no cover
            if os.getenv("CI", "").strip().lower() == "true":
                raise
            self.skipTest(f"Embedded Lua VM unavailable: {exc}")

    def test_lua_fails_closed_when_bootstrap_sentinel_or_policy_hashes_missing(self) -> None:
        vm = self._new_vm()
        lua_src = callbacks._augment_budget_lua_with_user_snapshot(
            (GATEWAY_DIR / "redis_budget.lua").read_text(encoding="utf-8")
        )
        check_keys, _, scopes, tags = _build_lua_keys_and_args()
        now_ts = 1_798_100_000

        # 1. Completely empty Redis (after flush/restart) -> BLOCK POLICIES_NOT_READY
        r_empty = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "50000", str(now_ts), "agy:alerted", *scopes, *tags, "req-1", "3600", "500"],
        )
        self.assertEqual(r_empty[0], "BLOCK")
        self.assertEqual(r_empty[5], "POLICIES_NOT_READY")

        # 2. Sentinel present, org hash missing -> BLOCK POLICIES_NOT_READY at org_monthly
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        r_no_org = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "50000", str(now_ts), "agy:alerted", *scopes, *tags, "req-2", "3600", "500"],
        )
        self.assertEqual(r_no_org[0], "BLOCK")
        self.assertEqual(r_no_org[1], "org_monthly")
        self.assertEqual(r_no_org[5], "POLICIES_NOT_READY")

        # 3. Org hash present, BU/team/user hashes missing -> BLOCK POLICIES_NOT_READY in top-down order
        vm.hashes["agy:policy:org:o-1"] = {"limit_micro_usd": "100000000"}
        r_no_bu = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "50000", str(now_ts), "agy:alerted", *scopes, *tags, "req-3", "3600", "500"],
        )
        self.assertEqual(r_no_bu[0], "BLOCK")
        self.assertEqual(r_no_bu[1], "bu_monthly")
        self.assertEqual(r_no_bu[5], "POLICIES_NOT_READY")

        vm.hashes["agy:policy:bu:b-1"] = {"monthly_uncapped": "1"}
        r_no_team = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "50000", str(now_ts), "agy:alerted", *scopes, *tags, "req-3b", "3600", "500"],
        )
        self.assertEqual(r_no_team[0], "BLOCK")
        self.assertEqual(r_no_team[1], "team_monthly")
        self.assertEqual(r_no_team[5], "POLICIES_NOT_READY")

        vm.hashes["agy:policy:team:t-1"] = {"monthly_uncapped": "1"}
        r_no_user = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "50000", str(now_ts), "agy:alerted", *scopes, *tags, "req-3c", "3600", "500"],
        )
        self.assertEqual(r_no_user[0], "BLOCK")
        self.assertEqual(r_no_user[1], "user_monthly")
        self.assertEqual(r_no_user[5], "POLICIES_NOT_READY")

        # 4. All monthly policy hashes present (bu/team/user explicitly monthly_uncapped="1") -> ALLOW!
        vm.hashes["agy:policy:user:u-1"] = {"monthly_uncapped": "1"}
        r_ok = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "50000", str(now_ts), "agy:alerted", *scopes, *tags, "req-4", "3600", "500"],
        )
        self.assertEqual(r_ok[0], "ALLOW")

    async def test_callbacks_maps_policies_not_ready_to_http_503(self) -> None:
        fake_redis = _StrictFakeRedis(
            check_result=["BLOCK", "redis_bootstrap", 100, "", "", "POLICIES_NOT_READY", 5]
        )
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"

        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_dpop_user(), None, {"model": "gemini-4-hydrogen"}, "completion"
            )
        self.assertEqual(cm.exception.status_code, 503)
        self.assertIn("POLICIES_NOT_READY", str(cm.exception.detail))
        self.assertEqual((cm.exception.headers or {}).get("X-AGY-Error-Code"), "POLICIES_NOT_READY")

    async def test_phase1_static_keys_default_false_when_ops_settings_missing(self) -> None:
        fake_redis = _StrictFakeRedis()  # Empty agy:ops:settings!
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"

        p1_user = _make_virtual_key_user(auth_phase="phase1_portal", user_id="u-p1")
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(p1_user, None, {"model": "gemini-4-hydrogen"}, "completion")
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("Phase 1", str(cm.exception.detail))

    async def test_virtual_key_requires_live_user_record_and_overrides_stale_transferred_hierarchy(
        self,
    ) -> None:
        # 1. Missing agy:user_id:<uid> with empty bootstrap -> 503 POLICIES_NOT_READY
        redis_unbootstrapped = _StrictFakeRedis()
        cb1 = callbacks.HierarchicalBudgetCallback()
        cb1._redis = redis_unbootstrapped
        cb1._lua_sha = "sha-redteam"
        vk_user = _make_virtual_key_user()
        with self.assertRaises(HTTPException) as cm_503:
            await cb1.async_pre_call_hook(vk_user, None, {"model": "gemini-4-hydrogen"}, "completion")
        self.assertEqual(cm_503.exception.status_code, 503)
        self.assertIn("POLICIES_NOT_READY", str(cm_503.exception.detail))

        # 2. Missing agy:user_id:<uid> when bootstrap ready -> 403 USER_NOT_FOUND
        redis_bootstrapped = _StrictFakeRedis(kv={"agy:bootstrap:policies_ready": "1"})
        cb2 = callbacks.HierarchicalBudgetCallback()
        cb2._redis = redis_bootstrapped
        cb2._lua_sha = "sha-redteam"
        with self.assertRaises(HTTPException) as cm_403:
            await cb2.async_pre_call_hook(vk_user, None, {"model": "gemini-4-hydrogen"}, "completion")
        self.assertEqual(cm_403.exception.status_code, 403)
        self.assertIn("USER_NOT_FOUND", str(cm_403.exception.detail))

        # 3. Stale transferred virtual key (old team-old / bu-old) overridden by LIVE agy:user_id:<uid>
        redis_live = _StrictFakeRedis(
            kv={
                "agy:bootstrap:policies_ready": "1",
                "agy:user_id:u-transferred": json.dumps(
                    {
                        "org_id": "org-new",
                        "bu_id": "bu-new",
                        "team_id": "team-new",
                        "user_id": "u-transferred",
                        "user_email": "transferred@corp.internal",
                        "status": "active",
                    }
                ),
            },
            hashes={
                "agy:model:pilot-old-only": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": json.dumps(["team-old"]),
                },
                "agy:model:gemini-4-hydrogen": {"enabled": "true", "lifecycle_status": "active"},
            },
        )
        cb3 = callbacks.HierarchicalBudgetCallback()
        cb3._redis = redis_live
        cb3._lua_sha = "sha-redteam"

        # Old team's pilot model MUST be denied because live team is team-new!
        with self.assertRaises(HTTPException) as cm_pilot:
            await cb3.async_pre_call_hook(vk_user, None, {"model": "pilot-old-only"}, "completion")
        self.assertEqual(cm_pilot.exception.status_code, 403)
        self.assertIn("MODEL_PILOT_RESTRICTED", str(cm_pilot.exception.detail))

        # Allowed model charges live org-new / bu-new / team-new in Lua keys AND ctx!
        out = await cb3.async_pre_call_hook(vk_user, None, {"model": "gemini-4-hydrogen"}, "completion")
        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["org_id"], "org-new")
        self.assertEqual(ctx["bu_id"], "bu-new")
        self.assertEqual(ctx["team_id"], "team-new")
        self.assertEqual(ctx["hierarchy"]["user_email"], "transferred@corp.internal")
        lua_keys = redis_live.eval_calls[-1]["keys"]
        self.assertTrue(any("team-new" in k for k in lua_keys))
        self.assertFalse(any("team-old" in k for k in lua_keys))

    async def test_unregistered_model_rejected_when_policies_ready_and_catalog_non_empty(self) -> None:
        fake_redis = _StrictFakeRedis(
            kv={"agy:bootstrap:policies_ready": "1"},
            hashes={
                "agy:model:gemini-4-hydrogen": {"enabled": "true", "lifecycle_status": "active"},
            },
        )
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"

        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_dpop_user(),
                None,
                {"model": "rogue-unregistered-model-999"},
                "completion",
            )
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("MODEL_NOT_REGISTERED", str(cm.exception.detail))


# ---------------------------------------------------------------------------
# 3. Concurrent Burst Overrun Closure (Reservation, Thinking, Cap, Parallel=6, TPM Settle)
# ---------------------------------------------------------------------------
class TestBurstOverrunAndTpmReconciliation(unittest.IsolatedAsyncioTestCase):
    def _new_vm(self) -> Any:
        try:
            return _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:  # pragma: no cover
            if os.getenv("CI", "").strip().lower() == "true":
                raise
            self.skipTest(f"Embedded Lua VM unavailable: {exc}")

    def test_reservation_includes_thinking_reasoning_max_output_and_deterministic_input_floor(
        self,
    ) -> None:
        cb = callbacks.HierarchicalBudgetCallback()

        # 1. thinkingBudget + maxOutputTokens
        genai_req = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "a" * 4000}]}],
            "generationConfig": {
                "maxOutputTokens": 16384,
                "thinkingConfig": {"thinkingBudget": 16384},
            },
        }
        self.assertEqual(cb._extract_requested_max_output_tokens(genai_req), 32768)
        res_think, _ = cb._estimate_reservation_micro_usd(genai_req, "gemini-4-neon")
        # 1000 in * $3 + (16384 out + 16384 think) * $15 = 3000 + 491,520 = 494,520+
        self.assertGreaterEqual(res_think, 490_000)

        # 2. thinkingLevel mapped via THINKING_LEVEL_TO_BUDGET
        level_req = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
            "generationConfig": {"thinkingConfig": {"thinkingLevel": "HIGH"}},
        }
        # Omitted maxOutputTokens (8192) + HIGH thinkingLevel (16384) = 24576
        self.assertEqual(cb._extract_requested_max_output_tokens(level_req), 24576)

        # 3. reasoning_effort + top-level max_output_tokens
        oa_req = {
            "model": "gpt-6.2-sol",
            "messages": [{"role": "user", "content": "hi"}],
            "max_output_tokens": 20000,
            "reasoning_effort": "medium",
        }
        # 20000 + 8192 = 28192
        self.assertEqual(cb._extract_requested_max_output_tokens(oa_req), 28192)

        # 4. Deterministic prompt input cost with long-context multiplier NEVER clamped to $0.50!
        #    gpt-6.3-astra: $8/1M input, long-context threshold 272k -> 2.0x multiplier!
        #    1.2 MB prompt -> ~300,000 input tokens -> 300k * $8 * 2.0 = $4.80 deterministic input alone!
        lc_req = {
            "model": "gpt-6.3-astra",
            "messages": [{"role": "user", "content": "z" * 1_200_000}],
            "max_tokens": 256,
        }
        res_lc, _ = cb._estimate_reservation_micro_usd(lc_req, "gpt-6.3-astra")
        self.assertGreaterEqual(res_lc, 4_800_000)

    async def test_tight_remaining_budget_caps_outgoing_max_tokens_and_max_output_tokens(
        self,
    ) -> None:
        # User daily cap $5.00, already spent $4.90 -> $0.10 remaining (100,000 micro-USD)
        # On gemini-4-neon ($15/1M out = 15 micro-USD/token), $0.10 pays for ~6,600 tokens.
        # Snapshot reports spend_plus_inflight = $4.96 (including this request's $0.06 reservation).
        snap = "4960000|50000000|0|4960000|5000000|0"
        fake_redis = _StrictFakeRedis(check_result=["ALLOW", "", 99, "", snap])
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"

        # 1. OpenAI call omitting max_tokens (reserved 8192 = $0.123 on gemini-4-neon $15/1M out)
        #    when only ~$0.13 remains before this call -> injects proportional max_tokens cap (~8600 < 32768)!
        tight_snap = "4995000|50000000|0|4995000|5000000|0"
        fake_redis.check_result = ["ALLOW", "", 99, "", tight_snap]
        oa_omitted: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "messages": [{"role": "user", "content": "Short question"}],
        }
        out_omitted = await cb.async_pre_call_hook(_make_dpop_user(), None, oa_omitted, "completion")
        self.assertIn("max_tokens", out_omitted)
        self.assertGreaterEqual(out_omitted["max_tokens"], 256)
        self.assertLess(out_omitted["max_tokens"], 10_000)

        # 2. OpenAI call explicitly requesting huge max_tokens=65536 -> capped proportionally below 65536!
        oa_huge: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "messages": [{"role": "user", "content": "Short question"}],
            "max_tokens": 65536,
        }
        out_oa = await cb.async_pre_call_hook(_make_dpop_user(), None, oa_huge, "completion")
        self.assertGreaterEqual(out_oa["max_tokens"], 256)
        self.assertLess(out_oa["max_tokens"], 65536)

        # GenAI call with omitted maxOutputTokens + tiny remaining ($0.002 -> floor 256 tokens)
        tiny_snap = "5000000|50000000|0|5000000|5000000|0"
        fake_redis.check_result = ["ALLOW", "", 99, "", tiny_snap]
        # Use tiny reservation override by testing small explicit cap vs omitted
        genai_tight: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"text": "Hi"}]}],
            "generationConfig": {"maxOutputTokens": 16384},
        }
        # Give tiny remaining via snapshot where spend_plus_inflight == limit + reserved (0 remaining -> 256 floor)
        fake_redis.check_result = ["ALLOW", "", 99, "", "5500000|50000000|0|5500000|5000000|0"]
        out_genai = await cb.async_pre_call_hook(
            _make_dpop_user(), None, genai_tight, "generate_content"
        )
        self.assertEqual(out_genai["generationConfig"]["maxOutputTokens"], 256)

        # Never raises an explicit smaller caller cap (e.g. max_tokens=100 stays 100)
        small_explicit: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "messages": [{"role": "user", "content": "One word"}],
            "max_tokens": 100,
        }
        out_small = await cb.async_pre_call_hook(
            _make_dpop_user(), None, small_explicit, "completion"
        )
        self.assertEqual(out_small["max_tokens"], 100)

    def test_lua_enforces_default_max_parallel_12_and_reconciles_tpm_delta_on_settle(self) -> None:
        vm = self._new_vm()
        lua_src = callbacks._augment_budget_lua_with_user_snapshot(
            (GATEWAY_DIR / "redis_budget.lua").read_text(encoding="utf-8")
        )
        check_keys, settle_keys, scopes, tags = _build_lua_keys_and_args()
        now_ts = 1_798_200_010
        minute_bucket = str(now_ts // 60)

        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o-1"] = {"limit_micro_usd": "500000000"}
        vm.hashes["agy:policy:bu:b-1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t-1"] = {"monthly_uncapped": "1"}
        # NOTE: max_parallel_requests is UNSET -> must default to 12!
        vm.hashes["agy:policy:user:u-1"] = {
            "limit_micro_usd": "100000000",
            "tpm_limit": "26000",
        }

        # 1..12 concurrent requests succeed
        for i in range(1, 13):
            res = vm.eval_script(
                lua_src,
                check_keys,
                ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, f"p-{i}", "3600", "1000"],
            )
            self.assertEqual(res[0], "ALLOW", f"Expected request {i} to pass default max_parallel=12")

        # 13th simultaneous request MUST be blocked with RATE_LIMIT_CONCURRENCY!
        r13 = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "p-13", "3600", "1000"],
        )
        self.assertEqual(r13[0], "BLOCK")
        self.assertEqual(r13[1], "user_monthly")
        self.assertEqual(r13[5], "RATE_LIMIT_CONCURRENCY")

        # TPM bucket currently has 12 * 1000 = 12000 estimated tokens
        tpm_key = f"agy:rl:tpm:user:u-1:{minute_bucket}"
        self.assertEqual(vm.kv[tpm_key], "12000")

        # Settle p-1 with positive TPM delta of +12000 (actual 13000 - estimated 1000) -> 24000!
        s1 = vm.eval_script(
            lua_src,
            settle_keys,
            [
                "SETTLE",
                "10000",
                "25000",
                "172800",
                "3888000",
                "3888000",
                "3888000",
                "3888000",
                "p-1",
                "3900",
                "12000",
                minute_bucket,
            ],
        )
        self.assertEqual(s1[0], "OK")
        self.assertEqual(vm.kv[tpm_key], "24000")

        # Next request estimating 3000 tokens -> 24000 + 3000 > 26000 -> BLOCK RATE_LIMIT_TPM!
        r_tpm = vm.eval_script(
            lua_src,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "p-14", "3600", "3000"],
        )
        self.assertEqual(r_tpm[0], "BLOCK")
        self.assertEqual(r_tpm[5], "RATE_LIMIT_TPM")


# ---------------------------------------------------------------------------
# 4. Strict Inference Route Allowlist, Stream include_usage, Cost Floor & Responses Usage
# ---------------------------------------------------------------------------
class TestRouteAllowlistAndOpenAiMetering(unittest.IsolatedAsyncioTestCase):
    async def test_strict_allowlist_blocks_passthrough_unmetered_routes_and_preserves_valid_routes(
        self,
    ) -> None:
        downstream_paths: List[str] = []

        async def _downstream(scope: Any, _recv: Any, send: Any) -> None:
            downstream_paths.append(str(scope.get("path", "")))
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b'{"ok":true}'})

        app = otel_ingest._AdminUiLockdownASGI(_downstream)

        blocked_routes = [
            "/vertex_ai/v1/projects/p/locations/us-central1/publishers/google/models/gemini-4-neon:generateContent",
            "/gemini/v1beta/models/gemini-4-neon:generateContent",
            "/anthropic/v1/messages",
            "/openai/v1/chat/completions",
            "/bedrock/model/anthropic.claude/invoke",
            "/v1/batches",
            "/v1/batches/batch_123",
            "/v1/files",
            "/v1/files/file_123/content",
            "/v1/images/generations",
            "/v1/audio/transcriptions",
            "/v1/rerank",
            "/v1/moderations",
            "/v1/responses/resp_123",
            "/v1beta/cachedContents",
            "/v1beta/cachedContents/cache_1",
            "/v1beta/models/../../vertex_ai/bypass",
            "/unknown/secret/route",
        ]
        for path in blocked_routes:
            st, hdrs, raw = await _run_asgi_http(app, method="POST", path=path)
            self.assertEqual(st, 403, f"Expected 403 ENDPOINT_NOT_ALLOWED for {path}")
            self.assertEqual(hdrs.get("x-agy-error-code"), "ENDPOINT_NOT_ALLOWED")
            payload = json.loads(raw.decode("utf-8"))
            self.assertEqual(payload["error"]["code"], "ENDPOINT_NOT_ALLOWED")
        self.assertEqual(downstream_paths, [])

        allowed_routes = [
            ("GET", "/healthz"),
            ("GET", "/health/readiness"),
            ("POST", "/v1/chat/completions"),
            ("POST", "/v1/responses"),
            ("POST", "/v1/messages"),
            ("POST", "/v1/embeddings"),
            ("POST", "/v1beta/models/gemini-4-neon:streamGenerateContent"),
            ("POST", "/agy-broker/token"),
            ("POST", "/agy-internal/cache-invalidate"),
            ("POST", "/agy-otel/v1/logs"),
            ("POST", "/agy-otel/v1/traces"),
        ]
        for method, path in (
            ("GET", "/health"),
            ("POST", "/v1/completions"),
            ("POST", "/agy-otlp/v1/traces"),
        ):
            st, _, _ = await _run_asgi_http(app, method=method, path=path)
            self.assertEqual(st, 403, f"Expected 403 ENDPOINT_NOT_ALLOWED for {method} {path}")
        st_get_resp, hdrs_get_resp, _ = await _run_asgi_http(app, method="GET", path="/v1/responses")
        self.assertEqual(st_get_resp, 405, "Expected 405 METHOD_NOT_ALLOWED for GET /v1/responses")
        self.assertEqual(hdrs_get_resp.get("allow"), "POST")
        for method, path in allowed_routes:
            st, _, _ = await _run_asgi_http(app, method=method, path=path)
            self.assertEqual(st, 200, f"Expected 200 allowed for {method} {path}")
        self.assertEqual(len(downstream_paths), len(allowed_routes))

        # Control Plane master-key routes (/key/generate, /model/new) denied to non-master, allowed to master
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "sk-master-test-999"}):
            st_non_master, _, _ = await _run_asgi_http(app, method="POST", path="/key/generate")
            self.assertEqual(st_non_master, 403)
            st_master, _, _ = await _run_asgi_http(
                app,
                method="POST",
                path="/key/generate",
                headers=[(b"authorization", b"Bearer sk-master-test-999")],
            )
            self.assertEqual(st_master, 200)

    async def test_passthrough_call_types_rejected_in_precall_hook(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = _StrictFakeRedis()
        cb._lua_sha = "sha-redteam"

        for ct in ("pass_through_endpoint", "allm_passthrough_route"):
            with self.assertRaises(HTTPException) as cm:
                await cb.async_pre_call_hook(_make_dpop_user(), None, {}, ct)
            self.assertEqual(cm.exception.status_code, 403)
            self.assertIn("ENDPOINT_NOT_ALLOWED", str(cm.exception.detail))

    async def test_openai_streaming_injects_include_usage_and_applies_nonzero_cost_floor(
        self,
    ) -> None:
        fake_redis = _StrictFakeRedis()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"

        # 1. OpenAI streaming without stream_options -> auto-injects {"include_usage": True}
        req_no_so: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "messages": [{"role": "user", "content": "Write an essay"}],
            "stream": True,
        }
        out = await cb.async_pre_call_hook(_make_dpop_user(), None, req_no_so, "completion")
        self.assertEqual(out["stream_options"], {"include_usage": True})

        # 1b. OpenAI streaming with include_usage=False -> forced to True!
        req_false_so: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "messages": [{"role": "user", "content": "Write an essay"}],
            "stream": True,
            "stream_options": {"include_usage": False},
        }
        out2 = await cb.async_pre_call_hook(_make_dpop_user(), None, req_false_so, "completion")
        self.assertTrue(out2["stream_options"]["include_usage"])

        # 1c. Native GenAI stream does NOT get OpenAI stream_options injected
        genai_req: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "Hello"}]}],
            "stream": True,
        }
        out_g = await cb.async_pre_call_hook(_make_dpop_user(), None, genai_req, "generate_content")
        self.assertNotIn("stream_options", out_g)

        # 2. Stream completes with visible output chars and ZERO upstream usage -> bills max(char_est, reserved)!
        async def _usage_free_stream():
            yield b'data: {"choices":[{"delta":{"content":"' + (b"A" * 4000) + b'"}}]}\n\n'
            yield b"data: [DONE]\n\n"

        chunks = [
            c
            async for c in cb.async_post_call_streaming_iterator_hook(
                _make_dpop_user(), _usage_free_stream(), out
            )
        ]
        self.assertEqual(len(chunks), 2)
        ctx = out["metadata"]["_agy_ctx"]
        self.assertEqual(ctx["streamed_output_chars"], 4000)
        self.assertTrue(ctx["_stream_completed"])

        await cb.async_log_success_event(out, SimpleNamespace(usage=None), 0.0, 1.0)
        settle_calls = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        billed_micro = int(settle_calls[0]["argv"][2])
        self.assertGreaterEqual(billed_micro, ctx["reserved_micro_usd"])
        self.assertGreater(billed_micro, 0)

    def test_openai_responses_usage_not_misclassified_as_anthropic(self) -> None:
        responses_usage = {
            "usage": {
                "input_tokens": 100_000,
                "output_tokens": 10_000,
                "input_tokens_details": {"cached_tokens": 80_000},
                "output_tokens_details": {"reasoning_tokens": 6_000},
            }
        }
        details = callbacks.HierarchicalBudgetCallback._extract_usage_details(responses_usage)
        self.assertEqual(details["usage_format"], "openai")
        self.assertEqual(details["input_tokens"], 100_000)
        self.assertEqual(details["cached_tokens"], 80_000)
        self.assertEqual(details["output_tokens"], 10_000)
        self.assertEqual(details["thinking_tokens"], 6_000)

        # OpenAI billing semantics: 20k uncached * $2 + 80k cached * $0.10 + 4k out * $10 + 6k think * $15
        # = 40,000 + 8,000 + 40,000 + 90,000 = 178,000 micro-USD
        cost = callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
            "gpt-6.2-sol",
            details["input_tokens"],
            details["output_tokens"],
            details["cached_tokens"],
            details["thinking_tokens"],
            pricing_override={
                "input_usd_per_1m": "2.0",
                "output_usd_per_1m": "10.0",
                "cached_input_usd_per_1m": "0.1",
                "thinking_output_usd_per_1m": "15.0",
            },
            usage_format=details["usage_format"],
        )
        self.assertEqual(cost, 178_000)


# ---------------------------------------------------------------------------
# 5. Mid-Stream Free Thinking / Tool-Call Abort & Model Armor 503 Settlement
# ---------------------------------------------------------------------------
class TestMidStreamThinkingToolAbortAndModelArmor503(unittest.IsolatedAsyncioTestCase):
    async def test_midstream_reasoning_and_tool_delta_abort_and_upstream_timeout_settle_honestly(
        self,
    ) -> None:
        # Custom model pricing where thinking_output_usd_per_1m ($25) > output_usd_per_1m ($10)
        fake_redis = _StrictFakeRedis(
            hashes={
                "agy:model:reasoning-pro": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "input_usd_per_1m": "2.0",
                    "output_usd_per_1m": "10.0",
                    "cached_input_usd_per_1m": "0.2",
                    "thinking_output_usd_per_1m": "25.0",
                }
            }
        )
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"

        # Case A: Client disconnects after 40,000 chars of reasoning_content + 8,000 chars of tool_calls args
        req_a = await cb.async_pre_call_hook(
            _make_dpop_user(),
            None,
            {"model": "reasoning-pro", "messages": [{"role": "user", "content": "Solve hard problem"}]},
            "completion",
        )

        async def _thinking_tool_stream():
            yield (
                'data: {"choices":[{"delta":{"reasoning_content":"'
                + ("R" * 40_000)
                + '"}}]}\n\n'
            ).encode("utf-8")
            yield (
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"write_file","arguments":"'
                + ("T" * 8_000)
                + '"}}]}}]}\n\n'
            ).encode("utf-8")
            yield b'data: {"choices":[{"delta":{"content":"final"}}]}\n\n'

        gen = cb.async_post_call_streaming_iterator_hook(
            _make_dpop_user(), _thinking_tool_stream(), req_a
        )
        await gen.__anext__()
        await gen.__anext__()
        await gen.aclose()  # Client aborts before final usage frame!

        settle_a = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        billed_a = int(settle_a["argv"][2])
        # 10,000 thinking tokens * $25/1M = 250,000 + ~2,003 tool output tokens * $10/1M = 20,030 -> >= 270,000 micro-USD!
        self.assertGreaterEqual(billed_a, 270_000)

        # Case B: Non-disconnect upstream RuntimeError/TimeoutError AFTER streaming GenAI thought + functionCall
        req_b = await cb.async_pre_call_hook(
            _make_dpop_user(),
            None,
            {"model": "reasoning-pro", "contents": [{"role": "user", "parts": [{"text": "Think"}]}]},
            "generate_content",
        )

        async def _timeout_after_thoughts():
            yield {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"text": "Q" * 20_000, "thought": True},
                                {"functionCall": {"name": "edit_file", "args": {"patch": "P" * 4_000}}},
                            ]
                        }
                    }
                ]
            }
            raise TimeoutError("Upstream vertex stream reset after 20k thought chars")

        with self.assertRaises(TimeoutError):
            async for _ in cb.async_post_call_streaming_iterator_hook(
                _make_dpop_user(), _timeout_after_thoughts(), req_b
            ):
                pass

        settle_b = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"][-1]
        billed_b = int(settle_b["argv"][2])
        # 5,000 thought tokens * $25/1M = 125,000 + ~1,000 tool arg tokens * $10/1M = 10,000 -> >= 135,000!
        self.assertGreaterEqual(billed_b, 135_000)

    async def test_model_armor_response_stage_503_settles_partial_streamed_cost(self) -> None:
        fake_redis = _StrictFakeRedis()
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = fake_redis
        cb._lua_sha = "sha-redteam"
        ma = callbacks.NativeGenAIModelArmorCallback()

        req_data = await cb.async_pre_call_hook(
            _make_dpop_user(),
            None,
            {"model": "gemini-4-neon", "contents": [{"role": "user", "parts": [{"text": "P" * 4000}]}]},
            "generate_content",
        )
        # Simulate streamed chars already recorded on ctx before Model Armor response scan throws 503
        req_data["metadata"]["_agy_ctx"]["streamed_output_chars"] = 12_000
        req_data["metadata"]["_agy_ctx"]["streamed_thinking_chars"] = 8_000

        orig_hb = callbacks.hierarchical_budget
        try:
            callbacks.hierarchical_budget = cb
            await ma._handle_model_armor_unavailable(
                user_api_key_dict=_make_dpop_user(),
                data=req_data,
                stage="response",
                streamed_output_chars=12_000,
                streamed_thinking_chars=8_000,
            )
        finally:
            callbacks.hierarchical_budget = orig_hb

        settle_calls = [c for c in fake_redis.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        billed = int(settle_calls[0]["argv"][2])
        # ~1000 in*$3 + 3000 out*$15 + 2000 think*$15 = 3k + 45k + 30k = 78,000 micro-USD (NOT $0!)
        self.assertGreaterEqual(billed, 75_000)


# ---------------------------------------------------------------------------
# 6. Multi-Team Secondary Memberships & Workload SA Enforcement
# ---------------------------------------------------------------------------
class TestMultiTeamSecondaryMembershipsAndWorkloadSA(unittest.IsolatedAsyncioTestCase):
    async def test_dpop_x_agy_team_id_validates_secondary_membership_and_keeps_single_user_id(
        self,
    ) -> None:
        priv_broker, pub_jwk_broker = _dpop_tests._generate_p256_keypair()
        pub_jwk_broker["kid"] = "kid-mt-1"
        priv_dpop, pub_jwk_dpop = _dpop_tests._generate_p256_keypair()
        jkt = custom_auth.compute_jwk_thumbprint(pub_jwk_dpop)

        user_record = {
            "user_id": "u-matrix-1",
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-core",
            "secondary_team_ids": ["team-ml", "team-security"],
            "team_bu_map": {
                "team-core": "bu-eng",
                "team-ml": "bu-ai",
                "team-security": "bu-sec",
            },
            "user_email": "matrix@corp.internal",
            "status": "active",
            "team_active": True,
        }
        fake_redis = _StrictFakeRedis(
            kv={
                "agy:broker:jwks": json.dumps({"keys": [pub_jwk_broker]}),
                "agy:user_id:u-matrix-1": json.dumps(user_record),
            },
            hashes={
                "agy:ops:settings": {"zero_exposure_broker_enabled": "true"},
            },
        )
        custom_auth._reset_caches_for_tests(redis_override=fake_redis)

        now = int(time.time())
        access_tok = custom_auth.BROKER_TOKEN_PREFIX + _dpop_tests._sign_es256_jwt(
            priv_broker,
            {"alg": "ES256", "typ": "at+jwt", "kid": "kid-mt-1"},
            {
                "iss": custom_auth.BROKER_TOKEN_ISSUER,
                "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
                "sub": "u-matrix-1",
                "did": "dev-mt-1",
                "email": "matrix@corp.internal",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-core",
                "cnf": {"jkt": jkt},
                "iat": now,
                "exp": now + 600,
            },
        )
        ath = custom_auth._b64url_encode(hashlib.sha256(access_tok.encode("utf-8")).digest())

        def _make_dpop_req(jti: str, extra_headers: Optional[Dict[str, str]] = None) -> SimpleNamespace:
            proof = _dpop_tests._sign_es256_jwt(
                priv_dpop,
                {"alg": "ES256", "typ": "dpop+jwt", "jwk": pub_jwk_dpop},
                {
                    "jti": jti,
                    "htm": "POST",
                    "htu": "https://gateway.corp.internal/v1/chat/completions",
                    "ath": ath,
                    "iat": now,
                },
            )
            hdrs = {
                "Authorization": f"DPoP {access_tok}",
                "DPoP": proof,
                "Host": "gateway.corp.internal",
                "X-Forwarded-Proto": "https",
            }
            if extra_headers:
                hdrs.update(extra_headers)
            return SimpleNamespace(
                method="POST",
                url="https://gateway.corp.internal/v1/chat/completions",
                headers=hdrs,
            )

        # 1. Authorized secondary team `team-ml` -> routes team_id=team-ml & bu_id=bu-ai, KEEPS user_id=u-matrix-1!
        auth_sec = await custom_auth.user_api_key_auth(
            _make_dpop_req("jti-sec-1", {"X-AGY-Team-Id": "team-ml"}),
            access_tok,
        )
        self.assertEqual(auth_sec.user_id, "u-matrix-1")
        self.assertEqual(auth_sec.team_id, "team-ml")
        self.assertEqual(auth_sec.metadata["bu_id"], "bu-ai")
        self.assertEqual(auth_sec.metadata["primary_team_id"], "team-core")
        self.assertEqual(auth_sec.metadata["secondary_team_ids"], ["team-ml", "team-security"])

        # 2. Unauthorized team header -> HTTP 403 TEAM_MEMBERSHIP_REQUIRED!
        with self.assertRaises(custom_auth.ProxyException) as cm_unauth:
            await custom_auth.user_api_key_auth(
                _make_dpop_req("jti-sec-2", {"X-AGY-Team-Id": "team-finance-secret"}),
                access_tok,
            )
        self.assertEqual(cm_unauth.exception.code, 403)
        self.assertIn("TEAM_MEMBERSHIP_REQUIRED", cm_unauth.exception.message)

        # 3. Single canonical user_id in Lua keys + secondary team grants pilot model access!
        budget_redis = _StrictFakeRedis(
            kv={"agy:bootstrap:policies_ready": "1"},
            hashes={
                "agy:model:pilot-sec-model": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": json.dumps(["team-security"]),
                }
            },
        )
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = budget_redis
        cb._lua_sha = "sha-redteam"

        # Active team is `team-ml`, primary is `team-core`, secondary includes `team-security` -> pilot ALLOWED!
        out_pilot = await cb.async_pre_call_hook(
            auth_sec, None, {"model": "pilot-sec-model"}, "completion"
        )
        self.assertEqual(out_pilot["metadata"]["_agy_ctx"]["served_model"], "pilot-sec-model")
        lua_keys = budget_redis.eval_calls[-1]["keys"]
        # Personal daily & monthly keys STILL use canonical u-matrix-1 (never duplicated per team!)
        self.assertIn("agy:policy:user_daily:u-matrix-1", lua_keys)
        self.assertIn("agy:policy:user:u-matrix-1", lua_keys)
        # Team & BU chargeback keys route to selected team-ml / bu-ai!
        self.assertIn("agy:policy:team:team-ml", lua_keys)
        self.assertIn("agy:policy:bu:bu-ai", lua_keys)

    async def test_workload_sa_enforces_live_redis_allowed_cidrs_and_allowed_models(self) -> None:
        priv_broker, pub_jwk_broker = _dpop_tests._generate_p256_keypair()
        pub_jwk_broker["kid"] = "kid-sa-1"

        fake_redis = _StrictFakeRedis(
            kv={
                "agy:broker:jwks": json.dumps({"keys": [pub_jwk_broker]}),
                "agy:user_id:sa:sa-ci-1": json.dumps(
                    {
                        "user_id": "sa:sa-ci-1",
                        "org_id": "org-acme",
                        "bu_id": "bu-eng",
                        "team_id": "team-ci",
                        "status": "active",
                        "team_active": True,
                        "allowed_cidrs": ["198.51.100.0/24"],
                        "allowed_models": ["gemini-4-hydrogen"],
                    }
                ),
            },
            hashes={
                "agy:ops:settings": {"zero_exposure_broker_enabled": "true"},
            },
        )
        custom_auth._reset_caches_for_tests(redis_override=fake_redis)

        now = int(time.time())
        sa_tok = custom_auth.BROKER_TOKEN_PREFIX + _dpop_tests._sign_es256_jwt(
            priv_broker,
            {"alg": "ES256", "typ": custom_auth.WORKLOAD_TOKEN_TYP, "kid": "kid-sa-1"},
            {
                "iss": custom_auth.BROKER_TOKEN_ISSUER,
                "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
                "sub": "sa:sa-ci-1",
                "sa_id": "sa-ci-1",
                "sa_name": "ci-builder",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-ci",
                # Note: token had broader models & no CIDRs; live Redis SA tightened BOTH!
                "allowed_models": ["gemini-4-hydrogen", "gemini-4-neon"],
                "iat": now,
                "exp": now + 600,
            },
        )

        # 1. Caller IP outside live Redis SA `allowed_cidrs` -> HTTP 403 WORKLOAD_CIDR_DENIED!
        bad_ip_req = SimpleNamespace(
            method="POST",
            url="https://gateway.corp.internal/v1/chat/completions",
            headers={"Authorization": f"Bearer {sa_tok}", "X-Forwarded-For": "203.0.113.55"},
        )
        with self.assertRaises(custom_auth.ProxyException) as cm_cidr:
            await custom_auth.user_api_key_auth(bad_ip_req, sa_tok)
        self.assertEqual(cm_cidr.exception.code, 403)
        self.assertIn("WORKLOAD_CIDR_DENIED", cm_cidr.exception.message)

        # 2. Caller IP inside live Redis SA `allowed_cidrs` -> succeeds with intersected allowed_models!
        ok_ip_req = SimpleNamespace(
            method="POST",
            url="https://gateway.corp.internal/v1/chat/completions",
            headers={"Authorization": f"Bearer {sa_tok}", "X-Forwarded-For": "198.51.100.42"},
        )
        sa_auth = await custom_auth.user_api_key_auth(ok_ip_req, sa_tok)
        self.assertEqual(sa_auth.metadata["allowed_models"], ["gemini-4-hydrogen"])

        # 3. Callbacks enforces workload SA allowed_models -> gemini-4-neon BLOCKED 403, gemini-4-hydrogen ALLOWED!
        cb = callbacks.HierarchicalBudgetCallback()
        cb._redis = _StrictFakeRedis()
        cb._lua_sha = "sha-redteam"

        with self.assertRaises(HTTPException) as cm_model:
            await cb.async_pre_call_hook(sa_auth, None, {"model": "gemini-4-neon"}, "completion")
        self.assertEqual(cm_model.exception.status_code, 403)
        self.assertIn("not permitted", str(cm_model.exception.detail))

        out_ok = await cb.async_pre_call_hook(
            sa_auth, None, {"model": "gemini-4-hydrogen"}, "completion"
        )
        self.assertEqual(out_ok["metadata"]["_agy_ctx"]["served_model"], "gemini-4-hydrogen")


if __name__ == "__main__":
    unittest.main()
