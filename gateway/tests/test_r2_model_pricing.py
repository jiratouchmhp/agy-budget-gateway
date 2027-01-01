"""Unit tests for Release 2 catalog model pricing (C3) in `_describe_catalog_model` and `/v1/models`."""

from __future__ import annotations

import json
import os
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

import callbacks  # noqa: E402
import otel_ingest  # noqa: E402
from tests import test_model_onboarding_gateway as _models_tests  # noqa: E402


EXPECTED_PRICING_KEYS = {
    "input_usd_per_1m",
    "output_usd_per_1m",
    "cached_input_usd_per_1m",
    "thinking_output_usd_per_1m",
    "cache_write_usd_per_1m",
    "cache_write_effective_at",
    "long_context_threshold",
    "long_context_multiplier",
}


class DescribeModelPricingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.cost_map: Dict[str, Any] = {
            "vertex_ai/gemini-4-neon": {
                "max_input_tokens": 1_048_576,
                "max_output_tokens": 65_536,
                "supports_vision": True,
                "supports_function_calling": True,
            },
            "vertex_ai/claude-haiku-5-5": {
                "max_input_tokens": 200_000,
                "max_output_tokens": 32_768,
                "supports_vision": True,
                "supports_function_calling": True,
            },
        }
        self.router = SimpleNamespace(
            model_list=[
                {"model_name": "gemini-4-neon", "litellm_params": {"model": "vertex_ai/gemini-4-neon"}},
                {"model_name": "claude-haiku-5-5", "litellm_params": {"model": "vertex_ai/claude-haiku-5-5"}},
            ]
        )
        otel_ingest._clear_model_catalog_scan_cache()
        otel_ingest._litellm_model_limits_cache.clear()
        self.addCleanup(otel_ingest._clear_model_catalog_scan_cache)
        self.addCleanup(otel_ingest._litellm_model_limits_cache.clear)

    def _patch_litellm(self) -> Any:
        return mock.patch.dict(
            sys.modules,
            {
                "litellm": SimpleNamespace(model_cost=self.cost_map),
                "litellm.proxy.proxy_server": SimpleNamespace(llm_router=self.router),
            },
        )

    def test_reads_explicit_cfg_pricing_and_preserves_existing_keys(self) -> None:
        with self._patch_litellm():
            cfg = {
                "display_name": "Gemini 4 Neon",
                "input_usd_per_1m": "3.25",
                "output_usd_per_1m": "16.5",
                "cached_input_usd_per_1m": "0.18",
                "thinking_output_usd_per_1m": "19.0",
                "cache_write_usd_per_1m": "3.75",
                "cache_write_effective_at": "2027-01-12T00:00:00Z",
                "long_context_threshold": "500000",
                "long_context_multiplier": "1.5",
            }
            desc = otel_ingest._describe_catalog_model(
                "gemini-4-neon", cfg, "vertex_ai/gemini-4-neon", keep_prompt_room=True
            )
            self.assertEqual(desc["display_name"], "Gemini 4 Neon")
            self.assertEqual(desc["context_window"], 250_000)
            self.assertEqual(desc["max_output_tokens"], 65_536)
            self.assertIs(desc["supports_images"], True)
            self.assertIs(desc["supports_tools"], True)
            self.assertIn("effort_levels", desc)
            self.assertIn("default_effort", desc)
            self.assertEqual(set(desc["pricing"].keys()), EXPECTED_PRICING_KEYS)
            self.assertEqual(
                desc["pricing"],
                {
                    "input_usd_per_1m": 3.25,
                    "output_usd_per_1m": 16.5,
                    "cached_input_usd_per_1m": 0.18,
                    "thinking_output_usd_per_1m": 19.0,
                    "cache_write_usd_per_1m": 3.75,
                    "cache_write_effective_at": "2027-01-12T00:00:00Z",
                    "long_context_threshold": 500_000,
                    "long_context_multiplier": 1.5,
                },
            )

    def test_empty_cache_write_in_cfg_is_none_not_fallback(self) -> None:
        with self._patch_litellm():
            desc = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {
                    "input_usd_per_1m": "3.0",
                    "output_usd_per_1m": "15.0",
                    "cached_input_usd_per_1m": "0.15",
                    "thinking_output_usd_per_1m": "0",
                    "cache_write_usd_per_1m": "",
                    "cache_write_effective_at": "",
                    "long_context_threshold": "0",
                    "long_context_multiplier": "1.0",
                },
                "vertex_ai/gemini-4-neon",
            )
            pricing = desc["pricing"]
            self.assertIsNone(pricing["cache_write_usd_per_1m"])
            self.assertIsNone(pricing["cache_write_effective_at"])
            # Zero thinking rate falls back to output rate, matching callbacks._compute_cost_micro_usd.
            self.assertEqual(pricing["thinking_output_usd_per_1m"], 15.0)
            self.assertEqual(pricing["long_context_threshold"], 0)
            self.assertEqual(pricing["long_context_multiplier"], 1.0)

    def test_falls_back_to_callbacks_tables_when_cfg_omits_pricing(self) -> None:
        with self._patch_litellm():
            neon = otel_ingest._describe_catalog_model(
                "gemini-4-neon", {}, "vertex_ai/gemini-4-neon"
            )["pricing"]
            self.assertEqual(
                neon,
                {
                    "input_usd_per_1m": 3.0,
                    "output_usd_per_1m": 15.0,
                    "cached_input_usd_per_1m": 0.15,
                    "thinking_output_usd_per_1m": 15.0,
                    "cache_write_usd_per_1m": 3.75,
                    "cache_write_effective_at": "2027-01-12T00:00:00Z",
                    "long_context_threshold": 1_000_000,
                    "long_context_multiplier": 1.0,
                },
            )

            haiku = otel_ingest._describe_catalog_model(
                "claude-haiku-5-5", {}, "vertex_ai/claude-haiku-5-5"
            )["pricing"]
            self.assertEqual(haiku["input_usd_per_1m"], 0.10)
            self.assertEqual(haiku["output_usd_per_1m"], 0.50)
            self.assertEqual(haiku["cached_input_usd_per_1m"], 0.01)
            self.assertEqual(haiku["long_context_threshold"], 100_000)
            self.assertEqual(haiku["long_context_multiplier"], 5.0)
            self.assertIsNone(haiku["cache_write_usd_per_1m"])
            self.assertIsNone(haiku["cache_write_effective_at"])

            unknown = otel_ingest._describe_catalog_model(
                "unknown-custom-model", {}, None
            )["pricing"]
            self.assertEqual(unknown["input_usd_per_1m"], 2.0)
            self.assertEqual(unknown["output_usd_per_1m"], 10.0)
            self.assertEqual(unknown["cached_input_usd_per_1m"], 0.2)
            self.assertEqual(unknown["thinking_output_usd_per_1m"], 10.0)
            self.assertEqual(unknown["long_context_threshold"], 1_000_000)
            self.assertEqual(unknown["long_context_multiplier"], 1.0)
            self.assertIsNone(unknown["cache_write_usd_per_1m"])
            self.assertIsNone(unknown["cache_write_effective_at"])

    def test_ignores_invalid_cfg_values_and_uses_fallbacks(self) -> None:
        with self._patch_litellm():
            pricing = otel_ingest._describe_catalog_model(
                "gemini-4-neon",
                {
                    "input_usd_per_1m": "not-a-number",
                    "output_usd_per_1m": "-5",
                    "cached_input_usd_per_1m": "nan",
                    "long_context_threshold": "-100",
                    "long_context_multiplier": "0",
                },
                "vertex_ai/gemini-4-neon",
            )["pricing"]
            self.assertEqual(pricing["input_usd_per_1m"], 3.0)
            self.assertEqual(pricing["output_usd_per_1m"], 15.0)
            self.assertEqual(pricing["cached_input_usd_per_1m"], 0.15)
            self.assertEqual(pricing["long_context_threshold"], 1_000_000)
            self.assertEqual(pricing["long_context_multiplier"], 1.0)

    async def test_models_endpoint_includes_pricing(self) -> None:
        redis = _models_tests._OnboardingFakeRedis(
            hashes={
                "agy:model:gemini-4-neon": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "google",
                    "display_name": "Gemini 4 Neon",
                    "input_usd_per_1m": "3.0",
                    "output_usd_per_1m": "15.0",
                    "cached_input_usd_per_1m": "0.15",
                    "thinking_output_usd_per_1m": "15.0",
                    "cache_write_usd_per_1m": "3.75",
                    "cache_write_effective_at": "2027-01-12T00:00:00Z",
                    "long_context_threshold": "1000000",
                    "long_context_multiplier": "1.0",
                },
            }
        )

        async def _signed_in(_request: Any) -> Dict[str, str]:
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-core",
                "user_id": "u-1",
                "user_email": "dev@corp.example",
            }

        async def _not_reached(_scope: Any, _recv: Any, _send: Any) -> None:
            raise AssertionError("filtered /v1/models should not pass through")

        app = otel_ingest._AdminUiLockdownASGI(_not_reached, redis_client=redis, auth_fn=_signed_in)
        with self._patch_litellm():
            status, _, body = await _models_tests._run_asgi(
                app, path="/v1/models", headers={"Authorization": "Bearer sk-dev"}
            )
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual(len(payload["data"]), 1)
        self.assertEqual(payload["data"][0]["pricing"]["input_usd_per_1m"], 3.0)
        self.assertEqual(payload["data"][0]["pricing"]["cache_write_usd_per_1m"], 3.75)


if __name__ == "__main__":
    unittest.main()
