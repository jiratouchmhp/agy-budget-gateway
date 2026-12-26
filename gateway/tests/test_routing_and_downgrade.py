"""Unit tests for gateway budget auto-downgrade and global error failover routing.

Verifies:
1. Empty `downgrade_target_model_id: ""` written by the Control Plane falls through to
   `ops_settings.default_downgrade_model_id` across all 5 budget scopes.
2. Sentinel `"__none__"` explicitly opts a model out of automatic budget downgrading.
3. Cost-direction safety guard prevents downgrading an economy model into a pricier or
   equal-price model tier.
4. `ops_settings.default_fallback_model_ids` supplies the global error failover chain when
   a model has no per-model `fallback_model_ids`, automatically skips `served_model`,
   enforces allowlist/health/pilot/wire-protocol/cost filters, and yields to explicit
   per-model `fallback_model_ids`.
"""

from __future__ import annotations

import json
import os
import pathlib
import sys
import types
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

TESTS_DIR = pathlib.Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import test_callbacks as _stubs  # noqa: E402,F401  (installs fastapi/litellm stubs)

import callbacks  # noqa: E402


FIXED_FALLBACKS = [
    {"gemini-4-argon": ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"]},
    {"gemini-4-carbon": ["gemini-4-neon", "gemini-4-hydrogen"]},
    {"gemini-4-neon": ["gemini-4-hydrogen"]},
]


class _FakePipeline:
    def __init__(self, store: "_FakeRedis") -> None:
        self._store = store
        self._ops: List[Tuple[str, Tuple[Any, ...], Dict[str, Any]]] = []

    def __getattr__(self, name: str) -> Any:
        def queue(*args: Any, **kwargs: Any) -> "_FakePipeline":
            self._ops.append((name, args, kwargs))
            return self

        return queue

    async def execute(self) -> List[Any]:
        return [await getattr(self._store, name)(*a, **kw) for name, a, kw in self._ops]


class _FakeRedis:
    """Minimal async Redis test double supporting hash, KV, list, and Lua eval calls."""

    def __init__(
        self,
        *,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        check_result: Optional[List[Any]] = None,
    ) -> None:
        self.hashes: Dict[str, Dict[str, str]] = {
            k: dict(v) for k, v in (hashes or {}).items()
        }
        self.kv: Dict[str, str] = {}
        self.lists: Dict[str, List[str]] = {}
        self.check_result: List[Any] = list(check_result or ["ALLOW", "", 10, ""])

    def pipeline(self, transaction: bool = True) -> _FakePipeline:
        return _FakePipeline(self)

    async def script_load(self, _src: str) -> str:
        return "sha-routing-tests"

    async def get(self, key: str) -> Optional[str]:
        return self.kv.get(key)

    async def set(self, key: str, value: Any, ex: Optional[int] = None, nx: bool = False) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = str(value)
        return True

    async def expire(self, _key: str, _seconds: int) -> int:
        return 1

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def lpush(self, key: str, value: str) -> int:
        self.lists.setdefault(key, []).insert(0, value)
        return len(self.lists[key])

    async def ltrim(self, _key: str, _start: int, _end: int) -> bool:
        return True

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> List[Any]:
        mode = str(args[numkeys]) if len(args) > numkeys else "CHECK_AND_RESERVE"
        if mode == "SETTLE":
            return [0]
        return list(self.check_result)


def _make_user(team_id: str = "team-eng") -> SimpleNamespace:
    return SimpleNamespace(
        api_key="dpop:device",
        user_id="u-dev-1",
        team_id=team_id,
        metadata={
            "org_id": "org-acme",
            "bu_id": "bu-platform",
            "team_id": team_id,
            "user_id": "u-dev-1",
            "user_email": "dev@acme.example",
            "auth_phase": "citizen_dpop",
        },
    )


class _RoutingTestBase(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.redis = _FakeRedis()
        self.cb = callbacks.HierarchicalBudgetCallback()
        self.cb._redis = self.redis
        self.cb._lua_sha = "sha-routing-tests"
        self.cb._config_cache_ttl_sec = 0.0

        proxy_server = types.ModuleType("litellm.proxy.proxy_server")
        proxy_server.llm_router = SimpleNamespace(  # type: ignore[attr-defined]
            settings=lambda: SimpleNamespace(fallbacks=FIXED_FALLBACKS)
        )
        patched = mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": proxy_server})
        patched.start()
        self.addCleanup(patched.stop)

    async def _pre_call(
        self,
        model: str,
        *,
        team_id: str = "team-eng",
        call_type: str = "agenerate_content",
        **body: Any,
    ) -> Dict[str, Any]:
        data: Dict[str, Any] = {"model": model, "metadata": {}, **body}
        return await self.cb.async_pre_call_hook(_make_user(team_id), None, data, call_type)


class AutoDowngradeRoutingTests(_RoutingTestBase):
    async def test_empty_downgrade_target_falls_through_to_org_default_across_all_scopes(
        self,
    ) -> None:
        self.redis.hashes = {
            "agy:ops:settings": {
                "auto_downgrade_enabled": "true",
                "default_downgrade_model_id": "gemini-4-hydrogen",
            },
            "agy:model:gemini-4-neon": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "3.00",
                "output_usd_per_1m": "15.00",
                # Exact empty string synced by Control Plane when inheriting global default
                "downgrade_target_model_id": "",
                "fallback_model_ids": "[]",
            },
            "agy:model:gemini-4-hydrogen": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "1.50",
                "output_usd_per_1m": "7.50",
                "downgrade_target_model_id": "",
                "fallback_model_ids": "[]",
            },
        }
        hierarchy = _make_user().metadata

        for scope in ("user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly"):
            with self.subTest(scope=scope):
                target = await self.cb._resolve_live_downgrade_target(
                    requested_model="gemini-4-neon",
                    triggered_scope=scope,
                    hierarchy=hierarchy,
                    model_cfg=self.redis.hashes["agy:model:gemini-4-neon"],
                    req_wire_protocol="genai",
                )
                self.assertEqual(target, "gemini-4-hydrogen")

                self.redis.check_result = ["DOWNGRADE", scope, 92, ""]
                out = await self._pre_call("gemini-4-neon")
                self.assertEqual(out["model"], "gemini-4-hydrogen")
                ctx = out["metadata"]["_agy_ctx"]
                self.assertTrue(ctx["downgraded"])
                self.assertEqual(ctx["served_model"], "gemini-4-hydrogen")
                self.assertEqual(ctx["triggered_scope"], scope)

    async def test_no_downgrade_sentinel_prevents_downgrade_even_with_org_default(self) -> None:
        self.assertEqual(callbacks.NO_DOWNGRADE_SENTINEL, "__none__")
        self.redis.hashes = {
            "agy:ops:settings": {
                "auto_downgrade_enabled": "true",
                "default_downgrade_model_id": "gemini-4-hydrogen",
            },
            "agy:policy:org:org-acme": {
                # Stale legacy org downgrade_map_json must NOT override explicit __none__
                "downgrade_map_json": json.dumps({"gemini-4-neon": "gemini-4-hydrogen"}),
            },
            "agy:model:gemini-4-neon": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "3.00",
                "output_usd_per_1m": "15.00",
                "downgrade_target_model_id": "__none__",
                "fallback_model_ids": "[]",
            },
            "agy:model:gemini-4-hydrogen": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "1.50",
                "output_usd_per_1m": "7.50",
            },
        }
        hierarchy = _make_user().metadata

        for raw_sentinel in ("__none__", "  __NONE__  "):
            with self.subTest(raw_sentinel=raw_sentinel):
                self.redis.hashes["agy:model:gemini-4-neon"]["downgrade_target_model_id"] = (
                    raw_sentinel
                )
                for scope in ("user_daily", "user_monthly", "org_monthly"):
                    target = await self.cb._resolve_live_downgrade_target(
                        requested_model="gemini-4-neon",
                        triggered_scope=scope,
                        hierarchy=hierarchy,
                        model_cfg=self.redis.hashes["agy:model:gemini-4-neon"],
                        req_wire_protocol="genai",
                    )
                    self.assertIsNone(target)

        self.redis.check_result = ["DOWNGRADE", "user_daily", 95, ""]
        out = await self._pre_call("gemini-4-neon")
        self.assertEqual(out["model"], "gemini-4-neon")
        self.assertFalse(out["metadata"]["_agy_ctx"]["downgraded"])
        self.assertEqual(out["metadata"]["_agy_ctx"]["budget_action"], "ALLOW")

    async def test_cost_direction_guard_blocks_upgrading_flash_to_pro_and_same_tier(self) -> None:
        guard = callbacks.HierarchicalBudgetCallback._is_cheaper_or_equal_tier_ok

        flash = {"input_usd_per_1m": "1.50", "output_usd_per_1m": "7.50"}
        pro = {"input_usd_per_1m": "3.00", "output_usd_per_1m": "15.00"}
        same_out_pricier_in = {"input_usd_per_1m": "2.00", "output_usd_per_1m": "7.50"}
        same_out_cheaper_in = {"input_usd_per_1m": "1.00", "output_usd_per_1m": "7.50"}

        self.assertFalse(guard(flash, pro))
        self.assertTrue(guard(pro, flash))
        self.assertFalse(guard(flash, flash))
        self.assertFalse(guard(flash, same_out_pricier_in))
        self.assertTrue(guard(flash, same_out_cheaper_in))
        # Unpriced custom model remains allowed (fail-safe)
        self.assertTrue(guard(pro, {"enabled": "true"}))

        # End-to-end: org default is Pro ($15/1M out) -> Flash ($7.50/1M out) MUST NOT upgrade
        self.redis.hashes = {
            "agy:ops:settings": {
                "auto_downgrade_enabled": "true",
                "default_downgrade_model_id": "gemini-4-neon",
            },
            "agy:model:gemini-4-hydrogen": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "1.50",
                "output_usd_per_1m": "7.50",
                "downgrade_target_model_id": "",
            },
            "agy:model:gemini-4-neon": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "3.00",
                "output_usd_per_1m": "15.00",
                "downgrade_target_model_id": "",
            },
            "agy:model:gemini-4-argon": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "4.00",
                "output_usd_per_1m": "20.00",
                "downgrade_target_model_id": "",
            },
        }
        hierarchy = _make_user().metadata

        # Flash ($7.50/1M out) will NOT downgrade into Pro ($15/1M out)
        self.assertIsNone(
            await self.cb._resolve_live_downgrade_target(
                requested_model="gemini-4-hydrogen",
                triggered_scope="user_daily",
                hierarchy=hierarchy,
                model_cfg=self.redis.hashes["agy:model:gemini-4-hydrogen"],
                req_wire_protocol="genai",
            )
        )
        self.redis.check_result = ["DOWNGRADE", "user_daily", 94, ""]
        out_flash = await self._pre_call("gemini-4-hydrogen")
        self.assertEqual(out_flash["model"], "gemini-4-hydrogen")
        self.assertFalse(out_flash["metadata"]["_agy_ctx"]["downgraded"])

        # Frontier Argon ($20/1M out) DOES downgrade into Pro ($15/1M out)
        out_argon = await self._pre_call("gemini-4-argon")
        self.assertEqual(out_argon["model"], "gemini-4-neon")
        self.assertTrue(out_argon["metadata"]["_agy_ctx"]["downgraded"])

    async def test_cost_direction_guard_blocks_same_price_tier_default_downgrade(self) -> None:
        self.redis.hashes = {
            "agy:ops:settings": {
                "auto_downgrade_enabled": "true",
                "default_downgrade_model_id": "gemini-4-hydrogen",
            },
            "agy:model:gemini-helium": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "1.50",
                "output_usd_per_1m": "7.50",
                "downgrade_target_model_id": "",
            },
            "agy:model:gemini-4-hydrogen": {
                "enabled": "true",
                "wire_protocol": "genai",
                "input_usd_per_1m": "1.50",
                "output_usd_per_1m": "7.50",
                "downgrade_target_model_id": "",
            },
        }
        target = await self.cb._resolve_live_downgrade_target(
            requested_model="gemini-helium",
            triggered_scope="user_monthly",
            hierarchy=_make_user().metadata,
            model_cfg=self.redis.hashes["agy:model:gemini-helium"],
            req_wire_protocol="genai",
        )
        self.assertIsNone(target)

    async def test_explicit_per_model_target_wins_and_empty_target_uses_static_map_when_no_org_default(
        self,
    ) -> None:
        self.redis.hashes = {
            "agy:ops:settings": {
                "auto_downgrade_enabled": "true",
                "default_downgrade_model_id": "gemini-4-hydrogen",
            },
            "agy:model:claude-fable-5-2": {
                "enabled": "true",
                "wire_protocol": "openai",
                "downgrade_target_model_id": "claude-haiku-5-5",
            },
            "agy:model:claude-haiku-5-5": {
                "enabled": "true",
                "wire_protocol": "openai",
            },
            "agy:model:gemini-4-neon": {
                "enabled": "true",
                "wire_protocol": "genai",
                "downgrade_target_model_id": "",
            },
            "agy:model:gemini-4-hydrogen": {
                "enabled": "true",
                "wire_protocol": "genai",
            },
        }
        hierarchy = _make_user().metadata

        # Explicit per-model override takes precedence over org default
        explicit = await self.cb._resolve_live_downgrade_target(
            requested_model="claude-fable-5-2",
            triggered_scope="team_monthly",
            hierarchy=hierarchy,
            model_cfg=self.redis.hashes["agy:model:claude-fable-5-2"],
            req_wire_protocol="openai",
        )
        self.assertEqual(explicit, "claude-haiku-5-5")

        # When org default is unset (and env var cleared), empty string "" reaches DEFAULT_DOWNGRADE_MAP
        self.redis.hashes["agy:ops:settings"]["default_downgrade_model_id"] = ""
        with mock.patch.dict(os.environ, {"DEFAULT_DOWNGRADE_MODEL_ID": ""}, clear=False):
            static_fb = await self.cb._resolve_live_downgrade_target(
                requested_model="gemini-4-neon",
                triggered_scope="user_daily",
                hierarchy=hierarchy,
                model_cfg=self.redis.hashes["agy:model:gemini-4-neon"],
                req_wire_protocol="genai",
            )
        self.assertEqual(static_fb, "gemini-4-hydrogen")


class GlobalFallbackRoutingTests(_RoutingTestBase):
    def _seed_models(self) -> None:
        self.redis.hashes.update(
            {
                "agy:model:gemini-4-argon": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_usd_per_1m": "4.00",
                    "output_usd_per_1m": "20.00",
                    "downgrade_target_model_id": "",
                    "fallback_model_ids": "[]",
                },
                "agy:model:gemini-4-carbon": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_usd_per_1m": "4.00",
                    "output_usd_per_1m": "20.00",
                    "downgrade_target_model_id": "",
                    "fallback_model_ids": "[]",
                },
                "agy:model:gemini-4-neon": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_usd_per_1m": "3.00",
                    "output_usd_per_1m": "15.00",
                    "downgrade_target_model_id": "",
                    "fallback_model_ids": "[]",
                },
                "agy:model:gemini-4-hydrogen": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_usd_per_1m": "1.50",
                    "output_usd_per_1m": "7.50",
                    "downgrade_target_model_id": "",
                    "fallback_model_ids": "[]",
                },
            }
        )

    async def test_global_default_fallback_chain_applies_and_skips_served_model(self) -> None:
        self._seed_models()
        self.redis.hashes["agy:ops:settings"] = {
            "default_fallback_model_ids": json.dumps(
                ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-hydrogen"]
            ),
        }

        # Model with empty fallback_model_ids inherits global chain instead of config.yaml list
        out_argon = await self._pre_call("gemini-4-argon")
        self.assertEqual(out_argon["fallbacks"], ["gemini-4-neon", "gemini-4-hydrogen"])
        self.assertNotIn("disable_fallbacks", out_argon)

        # Served model itself is automatically skipped (and duplicates collapsed)
        out_neon = await self._pre_call("gemini-4-neon")
        self.assertEqual(out_neon["fallbacks"], ["gemini-4-hydrogen"])

        # When the only global fallback is the served model itself, fallbacks are disabled
        self.redis.hashes["agy:ops:settings"]["default_fallback_model_ids"] = json.dumps(
            ["gemini-4-hydrogen"]
        )
        out_hydro = await self._pre_call("gemini-4-hydrogen")
        self.assertIs(out_hydro["disable_fallbacks"], True)
        self.assertNotIn("fallbacks", out_hydro)

    async def test_explicit_per_model_fallback_chain_overrides_global_default(self) -> None:
        self._seed_models()
        self.redis.hashes["agy:ops:settings"] = {
            "default_fallback_model_ids": json.dumps(["gemini-4-neon", "gemini-4-hydrogen"]),
        }
        self.redis.hashes["agy:model:gemini-4-argon"]["fallback_model_ids"] = json.dumps(
            ["gemini-4-carbon"]
        )

        out = await self._pre_call("gemini-4-argon")
        self.assertEqual(out["fallbacks"], ["gemini-4-carbon"])

    async def test_global_default_fallback_respects_allowlist_health_pilot_wire_protocol_and_cost(
        self,
    ) -> None:
        self._seed_models()
        self.redis.hashes.update(
            {
                "agy:ops:settings": {
                    "default_fallback_model_ids": json.dumps(
                        [
                            "disabled-model",
                            "draft-model",
                            "failed-model",
                            "pilot-model",
                            "openai-only-model",
                            "unallowed-model",
                            "gemini-4-carbon",
                            "gemini-4-hydrogen",
                        ]
                    ),
                },
                "agy:model:disabled-model": {
                    "enabled": "false",
                    "wire_protocol": "genai",
                },
                "agy:model:draft-model": {
                    "enabled": "true",
                    "lifecycle_status": "draft",
                    "wire_protocol": "genai",
                },
                "agy:model:failed-model": {
                    "enabled": "true",
                    "last_live_test_status": "failed",
                    "wire_protocol": "genai",
                },
                "agy:model:pilot-model": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": json.dumps(["team-alpha"]),
                    "wire_protocol": "genai",
                    "input_usd_per_1m": "1.00",
                    "output_usd_per_1m": "5.00",
                },
                "agy:model:openai-only-model": {
                    "enabled": "true",
                    "wire_protocol": "openai",
                    "input_usd_per_1m": "1.00",
                    "output_usd_per_1m": "5.00",
                },
                "agy:model:unallowed-model": {
                    "enabled": "true",
                    "wire_protocol": "genai",
                    "input_usd_per_1m": "1.00",
                    "output_usd_per_1m": "5.00",
                },
                "agy:policy:org:org-acme": {
                    "allowed_models_json": json.dumps(
                        [
                            "gemini-4-argon",
                            "disabled-model",
                            "draft-model",
                            "failed-model",
                            "pilot-model",
                            "openai-only-model",
                            "gemini-4-carbon",
                            "gemini-4-hydrogen",
                        ]
                    ),
                },
                # 4,096 output tokens: argon/carbon ~$0.082 (over $0.07), hydrogen ~$0.031 (under)
                "agy:policy:team:team-eng": {
                    "max_cost_usd_per_request": "0.07",
                },
            }
        )

        # Native GenAI request from non-pilot team with $0.07 cost cap -> only gemini-4-hydrogen
        out_genai = await self._pre_call(
            "gemini-4-hydrogen",
            team_id="team-eng",
            call_type="agenerate_content",
            generationConfig={"maxOutputTokens": 4096},
        )
        # gemini-4-hydrogen is served_model (skipped), all others filtered -> disable_fallbacks
        self.assertIs(out_genai["disable_fallbacks"], True)

        out_genai_neon = await self._pre_call(
            "gemini-4-argon",
            team_id="team-eng",
            call_type="agenerate_content",
            generationConfig={"maxOutputTokens": 100},
        )
        # With small token budget, gemini-4-carbon + gemini-4-hydrogen pass; openai-only & pilot excluded
        self.assertEqual(out_genai_neon["fallbacks"], ["gemini-4-carbon", "gemini-4-hydrogen"])

        # OpenAI completion route from pilot team -> pilot-model AND openai-only-model are allowed
        out_openai_pilot = await self._pre_call(
            "gemini-4-argon",
            team_id="team-alpha",
            call_type="acompletion",
        )
        self.assertEqual(
            out_openai_pilot["fallbacks"],
            ["pilot-model", "openai-only-model", "gemini-4-carbon", "gemini-4-hydrogen"],
        )

    async def test_global_fallback_chain_applies_after_global_budget_downgrade(self) -> None:
        self._seed_models()
        self.redis.hashes["agy:ops:settings"] = {
            "auto_downgrade_enabled": "true",
            "default_downgrade_model_id": "gemini-4-neon",
            "default_fallback_model_ids": json.dumps(["gemini-4-neon", "gemini-4-hydrogen"]),
        }
        self.redis.check_result = ["DOWNGRADE", "user_daily", 92, ""]

        out = await self._pre_call("gemini-4-argon")
        self.assertEqual(out["model"], "gemini-4-neon")
        self.assertTrue(out["metadata"]["_agy_ctx"]["downgraded"])
        # Served model after downgrade is gemini-4-neon -> global failover skips it -> hydrogen
        self.assertEqual(out["fallbacks"], ["gemini-4-hydrogen"])

    async def test_legacy_fixed_fallbacks_used_when_both_per_model_and_global_empty(self) -> None:
        self._seed_models()
        self.redis.hashes["agy:ops:settings"] = {
            "default_fallback_model_ids": "[]",
        }
        out = await self._pre_call("gemini-4-argon")
        self.assertEqual(
            out["fallbacks"], ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"]
        )


if __name__ == "__main__":
    unittest.main()
