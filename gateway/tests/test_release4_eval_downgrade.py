"""Release 4 Gateway regression tests for evaluation budget-downgrade blocking (Item #77, ev4)."""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402

RAW_LUA = (GATEWAY_DIR / "redis_budget.lua").read_text(encoding="utf-8")
AUGMENTED_LUA = callbacks._augment_budget_lua_with_user_snapshot(RAW_LUA)
USAGE_TABLE = "demo.ag_finops.inference_usage_events"
FIXED_NOW = dt.datetime(2026, 12, 15, 12, 0, 0, tzinfo=dt.timezone.utc)
FIXED_MONTH = "2026-12"
FIXED_DAY = "2026-12-15"
HUNDRED_USD_MICRO = 100 * callbacks.MICRO_USD


class _RecordingBQ:
    def __init__(self) -> None:
        self.rows: List[Dict[str, Any]] = []

    def insert_rows_json(self, _table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.rows.extend(dict(r) for r in rows)
        return []


class _LuaRedis:
    """Async Redis test double backed by the real budget Lua script."""

    def __init__(self, *, use_augmented: bool = True) -> None:
        self.vm = _cb_tests._InMemoryRedisLuaVM()
        self.lua_source = AUGMENTED_LUA if use_augmented else RAW_LUA
        self.eval_calls: List[Dict[str, Any]] = []
        self.vm.kv["agy:bootstrap:policies_ready"] = "1"
        self.vm.kv["agy:user_id:u-alice"] = json.dumps({
            "user_id": "u-alice",
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-home",
            "user_email": "alice@corp.example",
            "status": "active",
        })
        for scope in ("org:org-acme", "bu:bu-eng", "team:team-home", "user:u-alice"):
            self.vm.hashes[f"agy:policy:{scope}"] = {"limit_micro_usd": str(HUNDRED_USD_MICRO)}

    async def script_load(self, _script: str) -> str:
        return "sha-r4"

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> Any:
        keys = [str(a) for a in args[:numkeys]]
        argv = [str(a) for a in args[numkeys:]]
        self.eval_calls.append({"keys": keys, "argv": argv})
        return self.vm.eval_script(self.lua_source, keys, argv)

    async def get(self, key: str) -> Optional[str]:
        return self.vm.kv.get(key)

    async def set(
        self,
        key: str,
        value: str,
        *,
        ex: Optional[int] = None,
        nx: bool = False,
    ) -> Optional[bool]:
        if nx and key in self.vm.kv:
            return None
        self.vm.kv[key] = str(value)
        if ex is not None:
            self.vm.ttls[key] = int(ex)
        return True

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.vm.hashes.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.vm.hashes.get(key, {}))

    async def lpush(self, _key: str, _value: str) -> int:
        return 1

    async def ltrim(self, _key: str, _start: int, _stop: int) -> bool:
        return True

    def set_scope_spend_pct(self, scope: str, pct: float) -> None:
        key_map = {
            "team_monthly": f"agy:spend:team_monthly:team-home:{FIXED_MONTH}",
            "bu_monthly": f"agy:spend:bu_monthly:bu-eng:{FIXED_MONTH}",
            "org_monthly": f"agy:spend:org_monthly:org-acme:{FIXED_MONTH}",
            "user_monthly": f"agy:spend:user_monthly:u-alice:{FIXED_MONTH}",
            "user_daily": f"agy:spend:user_daily:u-alice:{FIXED_DAY}",
        }
        if scope == "user_daily" and "agy:policy:user_daily:u-alice" not in self.vm.hashes:
            self.vm.hashes["agy:policy:user_daily:u-alice"] = {
                "limit_micro_usd": str(HUNDRED_USD_MICRO)
            }
        self.vm.kv[key_map[scope]] = str(int(round(HUNDRED_USD_MICRO * (pct / 100.0))))

    def inflight_keys(self) -> List[str]:
        return sorted(
            key
            for store in (self.vm.kv, self.vm.hashes, self.vm.zsets)
            for key in store
            if key.startswith("agy:inflight:")
        )

    def spend_snapshot(self) -> Dict[str, int]:
        return {
            key: int(val)
            for key, val in self.vm.kv.items()
            if key.startswith("agy:spend:")
        }


class _StubDowngradeRedis:
    """Minimal Redis stub returning DOWNGRADE with no stored policy hash."""

    def __init__(self) -> None:
        self.modes: List[str] = []

    async def script_load(self, _script: str) -> str:
        return "sha-stub"

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> Any:
        mode = str(args[numkeys])
        self.modes.append(mode)
        if mode == "CHECK_AND_RESERVE":
            return ["DOWNGRADE", "team_monthly", 92, ""]
        if mode == "SETTLE":
            return ["OK"]
        return ["ERR"]

    async def get(self, key: str) -> Optional[str]:
        if key == "agy:bootstrap:policies_ready":
            return "1"
        if key == "agy:user_id:u-alice":
            return json.dumps({
                "user_id": "u-alice",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-home",
                "user_email": "alice@corp.example",
                "status": "active",
            })
        return None

    async def hget(self, _key: str, _field: str) -> Optional[str]:
        return None

    async def hgetall(self, _key: str) -> Dict[str, str]:
        return {}


class _FrozenDateTime(dt.datetime):
    @classmethod
    def now(cls, tz: Optional[dt.tzinfo] = None) -> dt.datetime:
        return FIXED_NOW.astimezone(tz) if tz is not None else FIXED_NOW.replace(tzinfo=None)


def _make_key(auth_phase: str = "eval_runner", **meta: Any) -> SimpleNamespace:
    return SimpleNamespace(
        api_key="sk-test-" + auth_phase,
        user_id="u-alice",
        team_id="team-home",
        metadata={
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-home",
            "user_id": "u-alice",
            "user_email": "alice@corp.example",
            "auth_phase": auth_phase,
            **meta,
        },
    )


def _make_request(
    model: str = "gemini-4-neon",
    *,
    effort_level: Optional[str] = "HIGH",
    headers: Optional[Dict[str, str]] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    data: Dict[str, Any] = {
        "model": model,
        "contents": [{"role": "user", "parts": [{"text": "solve the task"}]}],
        "proxy_server_request": {
            "url": f"/v1beta/models/{model}:streamGenerateContent?alt=sse",
            "headers": dict(headers or {}),
        },
        "metadata": dict(metadata or {}),
    }
    if effort_level is not None:
        data["generationConfig"] = {"thinkingConfig": {"thinkingLevel": effort_level}}
    return data


def _make_cb(redis_client: Any, bq: Optional[_RecordingBQ] = None) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = redis_client
    cb._lua_sha = "sha-r4"
    cb._portal_url = "https://portal.corp.example"
    cb._settle_retry_base_delay_sec = 0.0
    if bq is not None:
        cb._bq_client = bq
        cb._bq_finops_table = USAGE_TABLE
        cb._bq_tool_usage_table = ""
        cb._bq_soc_table = ""
    return cb


class EvalBudgetDowngradeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        try:
            self.redis = _LuaRedis(use_augmented=True)
        except RuntimeError as exc:
            self.skipTest(f"Lua is not available: {exc}")
        self.bq = _RecordingBQ()
        self.cb = _make_cb(self.redis, self.bq)
        self._dt_patch = mock.patch.object(callbacks.dt, "datetime", _FrozenDateTime)
        self._time_patch = mock.patch.object(
            callbacks.time, "time", return_value=FIXED_NOW.timestamp()
        )
        self._dt_patch.start()
        self._time_patch.start()
        self.addCleanup(self._dt_patch.stop)
        self.addCleanup(self._time_patch.stop)

    async def _call_pre(
        self,
        key: Any,
        data: Dict[str, Any],
        call_type: str = "agenerate_content_stream",
    ) -> Dict[str, Any]:
        return await self.cb.async_pre_call_hook(key, None, data, call_type)

    async def test_below_threshold_allows_eval_call_unchanged(self) -> None:
        for pct in (50, 89):
            with self.subTest(pct=pct):
                self.redis = _LuaRedis(use_augmented=True)
                self.cb = _make_cb(self.redis, self.bq)
                self.redis.set_scope_spend_pct("team_monthly", pct)
                data = _make_request("gemini-4-neon")
                out = await self._call_pre(_make_key("eval_runner"), data)
                self.assertEqual(out["model"], "gemini-4-neon")
                headers = await self.cb.async_post_call_response_headers_hook(
                    out, _make_key("eval_runner"), None
                )
                self.assertEqual(headers["X-AGY-Budget-Action"], "allowed")
                self.assertEqual(headers["X-AGY-Requested-Model"], "gemini-4-neon")
                self.assertEqual(headers["X-AGY-Served-Model"], "gemini-4-neon")

    async def test_eval_key_blocked_with_429_at_90pct_across_team_bu_and_org(self) -> None:
        self.assertEqual(
            callbacks._block_category_for_error_code("EVAL_BUDGET_DOWNGRADE_BLOCKED"),
            "budget",
        )
        for scope, expected_label in (
            ("team_monthly", "Team monthly budget"),
            ("bu_monthly", "Business Unit monthly budget"),
            ("org_monthly", "Organization monthly budget"),
        ):
            with self.subTest(scope=scope):
                self.redis = _LuaRedis(use_augmented=True)
                self.bq = _RecordingBQ()
                self.cb = _make_cb(self.redis, self.bq)
                self.redis.set_scope_spend_pct("team_monthly", 20)
                self.redis.set_scope_spend_pct("bu_monthly", 20)
                self.redis.set_scope_spend_pct("org_monthly", 20)
                self.redis.set_scope_spend_pct(scope, 92)
                spend_before = self.redis.spend_snapshot()

                trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
                data = _make_request(
                    "gemini-4-neon",
                    effort_level="HIGH",
                    headers={"traceparent": f"00-{trace_id}-00f067aa0ba902b7-01"},
                )
                with self.assertRaises(HTTPException) as cm:
                    await self._call_pre(_make_key("eval_runner"), data)

                exc = cm.exception
                self.assertEqual(exc.status_code, 429)
                hdrs = exc.headers or {}
                self.assertEqual(hdrs.get("X-AGY-Error-Code"), "EVAL_BUDGET_DOWNGRADE_BLOCKED")
                self.assertEqual(hdrs.get("X-AGY-Block-Category"), "budget")
                self.assertEqual(hdrs.get("X-AGY-Triggered-Scope"), scope)
                self.assertEqual(hdrs.get("X-AGY-Budget-Action"), "downgraded")
                self.assertEqual(hdrs.get("X-AGY-Requested-Model"), "gemini-4-neon")
                self.assertEqual(hdrs.get("X-AGY-Served-Model"), "gemini-4-neon")
                self.assertEqual(hdrs.get("X-AGY-Downgrade-Target"), "gemini-4-hydrogen")
                self.assertEqual(hdrs.get("X-AGY-Trace-Id"), trace_id)
                self.assertTrue(hdrs.get("X-AGY-Request-Id"))
                self.assertGreater(int(hdrs.get("Retry-After", "0")), 0)
                self.assertNotIn("X-AGY-Rate-Limit-Scope", hdrs)
                self.assertEqual([h for h in hdrs if h.startswith("X-AGY-User-")], [])

                detail = str(exc.detail)
                self.assertTrue(detail.startswith("EVAL_BUDGET_DOWNGRADE_BLOCKED:"))
                self.assertIn(expected_label, detail)
                self.assertIn("$92.00 / $100.00, 92% used", detail)
                self.assertIn("gemini-4-neon", detail)
                self.assertIn("gemini-4-hydrogen", detail)

                # Request body was not rewritten and no trusted ctx was left registered.
                self.assertEqual(data["model"], "gemini-4-neon")
                self.assertIsNone(self.cb._resolve_trusted_ctx(data))

                # Reservation was released with zero actual spend and no user keys touched.
                self.assertEqual(self.redis.inflight_keys(), [])
                self.assertEqual(self.redis.spend_snapshot(), spend_before)
                modes = [c["argv"][0] for c in self.redis.eval_calls]
                self.assertEqual(modes, ["CHECK_AND_RESERVE", "SETTLE"])
                self.assertEqual(self.redis.eval_calls[1]["argv"][2], "0")
                self.assertFalse(
                    any("u-alice" in k for k in self.redis.vm.kv if k.startswith("agy:inflight:"))
                )

                # FinOps telemetry recorded the blocked 429 cleanly with effort and $0 cost.
                self.assertEqual(len(self.bq.rows), 1)
                row = self.bq.rows[0]
                self.assertEqual(row["http_status"], 429)
                self.assertEqual(row["error_code"], "EVAL_BUDGET_DOWNGRADE_BLOCKED")
                self.assertEqual(row["budget_action"], "BLOCK")
                self.assertEqual(row["triggered_scope"], scope)
                self.assertEqual(row["requested_model"], "gemini-4-neon")
                self.assertEqual(row["served_model"], "gemini-4-neon")
                self.assertEqual(row["estimated_usd"], 0.0)
                self.assertEqual(row["client_surface"], callbacks.EVAL_CLIENT_SURFACE)
                self.assertEqual(row["auth_method"], "eval_runner")
                self.assertEqual(row["effort"], "high")

    async def test_default_downgrade_models_blocked_while_non_downgraded_models_proceed(
        self,
    ) -> None:
        self.redis.set_scope_spend_pct("team_monthly", 92)
        for model in (
            "gemini-4-argon",
            "gemini-4-carbon",
            "gemini-4-neon",
            "claude-opus-5-5",
            "gpt-6.3-astra",
            "gpt-6.2-sol",
        ):
            with self.subTest(blocked_model=model):
                data = _make_request(model)
                with self.assertRaises(HTTPException) as cm:
                    await self._call_pre(_make_key("eval_runner"), data)
                self.assertEqual(cm.exception.status_code, 429)
                hdrs = cm.exception.headers or {}
                self.assertEqual(hdrs.get("X-AGY-Error-Code"), "EVAL_BUDGET_DOWNGRADE_BLOCKED")
                self.assertEqual(hdrs.get("X-AGY-Requested-Model"), model)
                self.assertEqual(hdrs.get("X-AGY-Downgrade-Target"), "gemini-4-hydrogen")
                self.assertEqual(data["model"], model)
        self.assertEqual(self.redis.inflight_keys(), [])

        for model in ("gemini-4-hydrogen", "gemini-helium"):
            with self.subTest(allowed_model=model):
                data = _make_request(model)
                out = await self._call_pre(_make_key("eval_runner"), data)
                self.assertEqual(out["model"], model)
                hdrs = await self.cb.async_post_call_response_headers_hook(
                    out, _make_key("eval_runner"), None
                )
                self.assertEqual(hdrs["X-AGY-Budget-Action"], "allowed")

    async def test_explicit_downgrade_sources_and_no_downgrade_sentinels(self) -> None:
        cases: Tuple[Tuple[str, Dict[str, Dict[str, str]], Optional[str]], ...] = (
            (
                "scope_downgrade_map",
                {
                    "agy:policy:team:team-home": {
                        "limit_micro_usd": str(HUNDRED_USD_MICRO),
                        "downgrade_map_json": json.dumps({"gemini-4-neon": "gemini-4-carbon"}),
                    }
                },
                "gemini-4-carbon",
            ),
            (
                "per_model_target",
                {
                    "agy:model:gemini-4-neon": {
                        "enabled": "true",
                        "downgrade_target_model_id": "gemini-4-carbon",
                    },
                    "agy:model:gemini-4-carbon": {"enabled": "true"},
                },
                "gemini-4-carbon",
            ),
            (
                "org_default_target",
                {
                    "agy:ops:settings": {"default_downgrade_model_id": "gemini-4-hydrogen"},
                },
                "gemini-4-hydrogen",
            ),
            (
                "per_model_no_downgrade_sentinel",
                {
                    "agy:model:gemini-4-neon": {
                        "enabled": "true",
                        "downgrade_target_model_id": callbacks.NO_DOWNGRADE_SENTINEL,
                    },
                },
                None,
            ),
            (
                "org_no_downgrade_sentinel",
                {
                    "agy:ops:settings": {
                        "default_downgrade_model_id": callbacks.NO_DOWNGRADE_SENTINEL
                    },
                },
                None,
            ),
        )
        for name, extra_hashes, expected_target in cases:
            with self.subTest(case=name):
                self.redis = _LuaRedis(use_augmented=True)
                self.cb = _make_cb(self.redis)
                self.redis.vm.hashes.update(extra_hashes)
                self.redis.set_scope_spend_pct("team_monthly", 92)
                data = _make_request("gemini-4-neon")
                if expected_target is None:
                    out = await self._call_pre(_make_key("eval_runner"), data)
                    self.assertEqual(out["model"], "gemini-4-neon")
                else:
                    with self.assertRaises(HTTPException) as cm:
                        await self._call_pre(_make_key("eval_runner"), data)
                    self.assertEqual(cm.exception.status_code, 429)
                    self.assertEqual(
                        (cm.exception.headers or {}).get("X-AGY-Downgrade-Target"),
                        expected_target,
                    )
                    self.assertEqual(self.redis.inflight_keys(), [])

    async def test_custom_downgrade_threshold_is_honored(self) -> None:
        self.redis.vm.hashes["agy:policy:team:team-home"]["downgrade_pct"] = "80"
        self.redis.set_scope_spend_pct("team_monthly", 79)
        out = await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(out["model"], "gemini-4-neon")

        self.redis.set_scope_spend_pct("team_monthly", 82)
        with self.assertRaises(HTTPException) as cm:
            await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(cm.exception.status_code, 429)
        self.assertEqual(
            (cm.exception.headers or {}).get("X-AGY-Error-Code"),
            "EVAL_BUDGET_DOWNGRADE_BLOCKED",
        )

    async def test_shadow_mode_and_auto_downgrade_disabled_allow_eval_calls(self) -> None:
        # 1. Triggering scope in shadow mode -> allowed with SHADOW_DOWNGRADE
        self.redis.vm.hashes["agy:policy:team:team-home"]["enforcement_mode"] = "shadow"
        self.redis.set_scope_spend_pct("team_monthly", 95)
        out = await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(out["model"], "gemini-4-neon")
        hdrs = await self.cb.async_post_call_response_headers_hook(
            out, _make_key("eval_runner"), None
        )
        self.assertEqual(hdrs["X-AGY-Budget-Action"], "allowed")
        self.assertEqual(hdrs["X-AGY-Shadow-Decision"], "SHADOW_DOWNGRADE")

        # 2. Enforced team at 92% + shadow BU at 99% -> blocked on team, message uses 92%
        self.redis = _LuaRedis(use_augmented=True)
        self.cb = _make_cb(self.redis)
        self.redis.vm.hashes["agy:policy:bu:bu-eng"]["enforcement_mode"] = "shadow"
        self.redis.set_scope_spend_pct("team_monthly", 92)
        self.redis.set_scope_spend_pct("bu_monthly", 99)
        with self.assertRaises(HTTPException) as cm:
            await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(cm.exception.status_code, 429)
        self.assertEqual((cm.exception.headers or {}).get("X-AGY-Triggered-Scope"), "team_monthly")
        self.assertIn("$92.00 / $100.00, 92% used", str(cm.exception.detail))
        self.assertNotIn("99% used", str(cm.exception.detail))

        # 3. Auto-downgrade disabled -> allowed
        self.redis = _LuaRedis(use_augmented=True)
        self.cb = _make_cb(self.redis)
        self.redis.vm.hashes["agy:ops:settings"] = {"auto_downgrade_enabled": "false"}
        self.redis.set_scope_spend_pct("org_monthly", 95)
        out = await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(out["model"], "gemini-4-neon")

    async def test_personal_budgets_ignored_and_hard_stop_stays_budget_exceeded(self) -> None:
        self.redis.set_scope_spend_pct("user_daily", 98)
        self.redis.set_scope_spend_pct("user_monthly", 98)
        self.redis.set_scope_spend_pct("team_monthly", 50)
        out = await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(out["model"], "gemini-4-neon")

        self.redis.set_scope_spend_pct("team_monthly", 92)
        self.redis.set_scope_spend_pct("org_monthly", 101)
        with self.assertRaises(HTTPException) as cm:
            await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(cm.exception.status_code, 429)
        hdrs = cm.exception.headers or {}
        self.assertEqual(hdrs.get("X-AGY-Error-Code"), "BUDGET_EXCEEDED")
        self.assertEqual(hdrs.get("X-AGY-Triggered-Scope"), "org_monthly")
        self.assertEqual(hdrs.get("X-AGY-Budget-Action"), "blocked")

    async def test_release_preserves_other_inflight_holds_and_frees_concurrency_slot(self) -> None:
        self.redis.set_scope_spend_pct("team_monthly", 92)
        in_flight = await self._call_pre(
            _make_key("eval_runner"), _make_request("gemini-4-hydrogen")
        )
        team_sum_key = f"agy:inflight:team_monthly:team-home:{FIXED_MONTH}:inflight_sum"
        team_req_key = f"agy:inflight:team_monthly:team-home:{FIXED_MONTH}:inflight_req"
        held_before = int(self.redis.vm.kv[team_sum_key])
        self.assertGreater(held_before, 0)
        self.assertEqual(len(self.redis.vm.hashes[team_req_key]), 1)

        with self.assertRaises(HTTPException) as cm:
            await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(cm.exception.status_code, 429)
        self.assertEqual(int(self.redis.vm.kv[team_sum_key]), held_before)
        self.assertEqual(len(self.redis.vm.hashes[team_req_key]), 1)

        # Clean up first call, then verify max_parallel_requests=1 is freed even at $0 reserve.
        await self.cb.async_post_call_failure_hook(
            in_flight, RuntimeError("done"), _make_key("eval_runner")
        )
        self.assertEqual(self.redis.inflight_keys(), [])
        self.redis.vm.hashes["agy:policy:team:team-home"]["max_parallel_requests"] = "1"
        self.redis.vm.hashes["agy:model:gemini-4-neon"] = {
            "enabled": "true",
            "input_usd_per_1m": "0",
            "output_usd_per_1m": "0",
            "downgrade_target_model_id": "gemini-4-hydrogen",
        }
        self.redis.vm.hashes["agy:model:gemini-4-hydrogen"] = {"enabled": "true"}
        self.cb._model_cache.clear()
        with self.assertRaises(HTTPException) as cm_zero:
            await self._call_pre(_make_key("eval_runner"), _make_request("gemini-4-neon"))
        self.assertEqual(cm_zero.exception.status_code, 429)
        self.assertEqual(self.redis.inflight_keys(), [])

        followup = await self._call_pre(
            _make_key("eval_runner"), _make_request("gemini-4-hydrogen")
        )
        self.assertEqual(followup["model"], "gemini-4-hydrogen")

    async def test_non_eval_keys_and_spoofed_headers_still_downgrade_normally(self) -> None:
        self.redis.vm.hashes["agy:ops:settings"] = {"allow_phase1_static_keys": "true"}
        self.redis.set_scope_spend_pct("team_monthly", 92)
        for phase in (
            "phase1_portal",
            "phase2_broker",
            "mtls_cert",
            "citizen_dpop",
            "ci_workload",
            "model_preflight",
        ):
            with self.subTest(phase=phase):
                key = _make_key(phase)
                data = _make_request(
                    "gemini-4-neon",
                    headers={
                        "X-AGY-Client-Surface": callbacks.EVAL_CLIENT_SURFACE,
                        "X-AGY-Auth-Phase": callbacks.EVAL_AUTH_PHASE,
                    },
                    metadata={
                        "auth_phase": callbacks.EVAL_AUTH_PHASE,
                        "is_eval_runner": True,
                        "is_eval": True,
                    },
                )
                out = await self._call_pre(key, data)
                self.assertEqual(out["model"], "gemini-4-hydrogen")
                hdrs = await self.cb.async_post_call_response_headers_hook(out, key, None)
                self.assertEqual(hdrs["X-AGY-Budget-Action"], "downgraded")
                self.assertEqual(hdrs["X-AGY-Requested-Model"], "gemini-4-neon")
                self.assertEqual(hdrs["X-AGY-Served-Model"], "gemini-4-hydrogen")
                self.assertEqual(hdrs["X-AGY-Triggered-Scope"], "team_monthly")

    async def test_stub_redis_without_policy_hash_falls_back_to_pct_summary(self) -> None:
        stub = _StubDowngradeRedis()
        cb = _make_cb(stub)
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_key("eval_runner"),
                None,
                _make_request("gemini-4-neon"),
                "agenerate_content_stream",
            )
        self.assertEqual(cm.exception.status_code, 429)
        self.assertIn("92% used", str(cm.exception.detail))
        self.assertEqual(stub.modes, ["CHECK_AND_RESERVE", "SETTLE"])


if __name__ == "__main__":
    unittest.main()
