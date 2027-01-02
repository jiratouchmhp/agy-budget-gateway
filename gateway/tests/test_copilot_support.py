"""GitHub Copilot support in the gateway: the admin switch, usage labels, the model list, Copilot's
own commit address in Model Armor, prompt caching for Claude, and the text for a used-up budget."""

from __future__ import annotations

import copy
import datetime as dt
import json
import os
import pathlib
import re
import sys
import time
import unittest
import uuid
from types import SimpleNamespace
from typing import Any, Dict, List, Optional
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from tests import test_antifraud_and_isolation as _af_tests  # noqa: E402
from tests import test_dpop_citizen_auth as _dpop_tests  # noqa: E402
from tests import test_model_armor_release1 as _ma_tests  # noqa: E402
from tests import test_model_onboarding_gateway as _models_tests  # noqa: E402

import callbacks  # noqa: E402
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402

HTTPException = callbacks.HTTPException

BOT = "223556219+Copilot@users.noreply.github.com"
TRAILER = f"Co-authored-by: Copilot <{BOT}>"
COPILOT_OFF_TEXT = (
    "COPILOT_DISABLED: Your admin has turned off GitHub Copilot for company models."
)
NOT_APPROVED_TEXT = "NON_ANTIGRAVITY_CLIENT_BLOCKED: Only approved tools can use this gateway."
CHAT_URL = "https://gw.example.com/v1/chat/completions"

FROM_COPILOT: Dict[str, Dict[str, str]] = {
    "extension header": {"X-AGY-Client-Surface": "copilot-vscode"},
    "header with spaces and capitals": {"X-AGY-Client-Surface": "  Copilot-CLI "},
    "CLI user agent": {"User-Agent": "copilot-agent-runtime/1.0.129"},
    "chat user agent": {"User-Agent": "GitHubCopilotChat/0.55.1"},
}


# ---------------------------------------------------------------------------
# 1. The admin switch and "approved tools only"
# ---------------------------------------------------------------------------
@unittest.skipUnless(_dpop_tests.HAS_CRYPTOGRAPHY, "cryptography package not installed")
class CopilotPolicyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.broker_key, broker_jwk = _dpop_tests._generate_p256_keypair(kid="kid-copilot")
        self.device_key, self.device_jwk = _dpop_tests._generate_p256_keypair()
        user = json.dumps(
            {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "u-alice",
                "user_email": "alice@corp.example",
                "status": "active",
            }
        )
        self.redis = _dpop_tests.FakeAsyncRedis(
            initial={
                "agy:broker:jwks": json.dumps({"keys": [broker_jwk]}),
                "agy:user_id:u-alice": user,
                "agy:user_email:alice@corp.example": user,
            }
        )
        custom_auth._reset_caches_for_tests(self.redis)
        env = {"MTLS_TRUST_PROXY_HEADERS": "true", "MTLS_EDGE_SECRET": "edge-secret"}
        patcher = mock.patch.dict(os.environ, env, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(custom_auth._reset_caches_for_tests, None)
        self.sign_in = {
            "device token": self._with_device_token,
            "certificate": self._with_certificate,
            "CI token": self._with_ci_token,
            "virtual key": self._with_virtual_key,
        }

    def _set_ops(self, **fields: str) -> None:
        self.redis.hashes["agy:ops:settings"] = dict(fields)
        custom_auth._reset_caches_for_tests(self.redis)

    async def _with_device_token(self, headers: Dict[str, str], path: str = "", method: str = "POST") -> Any:
        url = f"https://gw.example.com{path or '/v1/chat/completions'}"
        now = int(time.time())
        token = "agy_bt_" + _dpop_tests._sign_es256_jwt(
            self.broker_key,
            {"alg": "ES256", "typ": "at+jwt", "kid": "kid-copilot"},
            {
                "iss": "agy-control-plane",
                "aud": "agy-gateway",
                "sub": "u-alice",
                "did": "dev-copilot-01",
                "email": "alice@corp.example",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "cnf": {"jkt": custom_auth.compute_jwk_thumbprint(self.device_jwk)},
                "iat": now,
                "exp": now + 600,
            },
        )
        proof = _dpop_tests._sign_es256_jwt(
            self.device_key,
            {"alg": "ES256", "typ": "dpop+jwt", "jwk": self.device_jwk},
            {
                "jti": str(uuid.uuid4()),
                "htm": method,
                "htu": url,
                "iat": now,
                "ath": _dpop_tests._compute_ath(token),
            },
        )
        request = SimpleNamespace(method=method, url=url, headers={"DPoP": proof, **headers})
        return await custom_auth.user_api_key_auth(request, token)

    async def _with_certificate(self, headers: Dict[str, str], path: str = "", method: str = "POST") -> Any:
        request = SimpleNamespace(
            method=method,
            url=f"https://gw.example.com{path or '/v1/chat/completions'}",
            headers={
                "X-AGY-LB-Edge-Secret": "edge-secret",
                "X-Client-Cert-Present": "true",
                "X-Client-Cert-Chain-Verified": "true",
                "X-Client-Cert-Subject-Dn": "CN=alice@corp.example,O=Corp",
                **headers,
            },
        )
        return await custom_auth.user_api_key_auth(request, custom_auth.MTLS_SENTINEL_API_KEY)

    async def _with_ci_token(self, headers: Dict[str, str]) -> Any:
        now = int(time.time())
        token = "agy_bt_" + _dpop_tests._sign_es256_jwt(
            self.broker_key,
            {"alg": "ES256", "typ": "agy_workload_bt", "kid": "kid-copilot"},
            {
                "iss": custom_auth.BROKER_TOKEN_ISSUER,
                "aud": custom_auth.BROKER_TOKEN_AUDIENCE,
                "sa_id": "ci-bot",
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "iat": now - 5,
                "exp": now + 600,
            },
        )
        request = SimpleNamespace(
            method="POST", url=CHAT_URL, headers=headers, client=SimpleNamespace(host="10.1.2.3")
        )
        return await custom_auth.user_api_key_auth(request, token)

    async def _with_virtual_key(self, headers: Dict[str, str]) -> Any:
        request = SimpleNamespace(method="POST", url=CHAT_URL, headers=headers)
        try:
            return await custom_auth.user_api_key_auth(request, "sk-virtual-key")
        except ValueError:
            return "LiteLLM checks the key"

    async def _refusal(self, call: Any) -> Any:
        with self.assertRaises(custom_auth.ProxyException) as caught:
            await call
        return caught.exception

    async def test_switched_off_refuses_copilot_in_every_mode_and_for_every_sign_in(self) -> None:
        for strict in ("false", "true"):
            self._set_ops(copilot_enabled="false", enforce_antigravity_client_only=strict)
            for sign_in, call in self.sign_in.items():
                for source, headers in FROM_COPILOT.items():
                    with self.subTest(strict=strict, sign_in=sign_in, source=source):
                        refusal = await self._refusal(call(headers))
                        self.assertEqual(refusal.code, 403)
                        self.assertEqual(refusal.message, COPILOT_OFF_TEXT)

    async def test_switched_off_does_not_touch_other_tools(self) -> None:
        self._set_ops(copilot_enabled="false")
        for sign_in, call in self.sign_in.items():
            with self.subTest(sign_in=sign_in):
                self.assertTrue(await call({"User-Agent": "antigravity-desktop/1.7.0"}))

    async def test_missing_empty_and_true_mean_switched_on(self) -> None:
        for fields in ({}, {"copilot_enabled": ""}, {"copilot_enabled": "true"}):
            self._set_ops(**fields)
            for sign_in, call in self.sign_in.items():
                with self.subTest(fields=fields, sign_in=sign_in):
                    self.assertTrue(await call(FROM_COPILOT["extension header"]))

    async def test_approved_tools_only_lets_copilot_use_chat_and_the_model_list(self) -> None:
        self._set_ops(enforce_antigravity_client_only="true", copilot_enabled="true")
        allowed = (
            ("POST", "/v1/chat/completions"),
            ("POST", "/chat/completions"),
            ("GET", "/v1/models"),
            ("GET", "/models"),
        )
        refused = (
            "/v1beta/models/gemini-4-neon:generateContent",
            "/v1/messages",
            "/v1/embeddings",
            "/v1/models/gemini-4-neon",
            "/v1/chat/completions/extra",
        )
        for sign_in in ("device token", "certificate"):
            call = self.sign_in[sign_in]
            for source, headers in FROM_COPILOT.items():
                for method, path in allowed:
                    with self.subTest(sign_in=sign_in, source=source, path=path):
                        auth = await call(headers, path, method)
                        self.assertEqual(auth.user_id, "u-alice")
                for path in refused:
                    with self.subTest(sign_in=sign_in, source=source, path=path):
                        refusal = await self._refusal(call(headers, path))
                        self.assertEqual(refusal.code, 403)
                        self.assertEqual(refusal.message, NOT_APPROVED_TEXT)

    async def test_missing_copilot_switch_stays_off_when_strict_antigravity_is_on(self) -> None:
        headers = next(iter(FROM_COPILOT.values()))
        self._set_ops(enforce_antigravity_client_only="true")
        refusal = await self._refusal(self.sign_in["device token"](headers, "/v1/chat/completions", "POST"))
        self.assertEqual(refusal.code, 403)
        self.assertTrue(refusal.message.startswith("COPILOT_DISABLED:"))
        self._set_ops(enforce_antigravity_client_only="false")
        auth = await self.sign_in["device token"](headers, "/v1/chat/completions", "POST")
        self.assertEqual(auth.user_id, "u-alice")

    async def test_approved_tools_only_stays_the_same_for_other_tools(self) -> None:
        self._set_ops(enforce_antigravity_client_only="true", copilot_enabled="true")
        antigravity = {"User-Agent": "antigravity-desktop/1.7.0"}
        curl = {"User-Agent": "curl/8.7.1"}
        for headers, path in (
            (curl, "/v1/chat/completions"),
            (curl, "/v1/models"),
            (antigravity, "/v1/chat/completions"),
            ({"X-AGY-Client-Surface": "my-copilot", **curl}, "/v1/chat/completions"),
        ):
            with self.subTest(headers=headers, path=path):
                refusal = await self._refusal(self._with_certificate(headers, path))
                self.assertEqual((refusal.code, refusal.message), (403, NOT_APPROVED_TEXT))
        for headers, path in (
            (antigravity, "/v1beta/models/gemini-4-neon:generateContent"),
            (curl, "/agy-otel/v1/logs"),
        ):
            with self.subTest(headers=headers, path=path):
                auth = await self._with_certificate(headers, path)
                self.assertEqual(auth.user_id, "u-alice")

    async def test_an_unreadable_switch_stops_only_copilot(self) -> None:
        async def _broken(key: str, field: str) -> Optional[str]:
            if field == "copilot_enabled":
                raise ConnectionError("redis is down")
            return None

        self._set_ops()
        with mock.patch.object(self.redis, "hget", _broken), self.assertLogs(custom_auth.logger, "ERROR"):
            for sign_in, call in self.sign_in.items():
                with self.subTest(sign_in=sign_in):
                    refusal = await self._refusal(call(FROM_COPILOT["extension header"]))
                    self.assertEqual(refusal.code, 503)
                    self.assertTrue(await call({"User-Agent": "antigravity-desktop/1.7.0"}))

        with mock.patch.object(
            custom_auth, "_get_redis", side_effect=ConnectionError("redis is down")
        ), self.assertLogs(custom_auth.logger, "ERROR"):
            refusal = await self._refusal(self._with_virtual_key(FROM_COPILOT["extension header"]))
            self.assertEqual(refusal.code, 503)
            refusal_other = await self._refusal(self._with_virtual_key({}))
            self.assertEqual(refusal_other.code, 503)

    async def test_the_switch_is_remembered_for_15_seconds_or_until_the_caches_are_cleared(self) -> None:
        copilot = FROM_COPILOT["extension header"]
        self._set_ops(copilot_enabled="true")
        self.assertTrue(await self._with_certificate(copilot))
        self.redis.hashes["agy:ops:settings"]["copilot_enabled"] = "false"
        self.assertTrue(await self._with_certificate(copilot))

        saved_at, enabled = custom_auth._copilot_enabled_cache or (0.0, False)
        custom_auth._copilot_enabled_cache = (saved_at - 15.1, enabled)
        self.assertEqual((await self._refusal(self._with_certificate(copilot))).code, 403)

        self.redis.hashes["agy:ops:settings"]["copilot_enabled"] = "true"
        self.assertEqual((await self._refusal(self._with_certificate(copilot))).code, 403)
        await otel_ingest.invalidate_local_caches()
        self.assertTrue(await self._with_certificate(copilot))

    async def test_the_model_list_is_refused_too_when_copilot_is_switched_off(self) -> None:
        async def _not_reached(scope: Any, receive: Any, send: Any) -> None:
            raise AssertionError("the request must stop at the gateway")

        self._set_ops(copilot_enabled="false")
        app = otel_ingest._AdminUiLockdownASGI(_not_reached, redis_client=self.redis)
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "sk-master"}, clear=False):
            status, _, body = await _models_tests._run_asgi(
                app,
                path="/v1/models",
                headers={"Authorization": "Bearer sk-virtual-key", **FROM_COPILOT["extension header"]},
            )
        self.assertEqual((status, json.loads(body)), (403, {"detail": COPILOT_OFF_TEXT}))


# ---------------------------------------------------------------------------
# 2. The app name in reports
# ---------------------------------------------------------------------------
class UsageLabelTests(unittest.TestCase):
    def test_copilot_has_its_own_labels(self) -> None:
        for headers, label in (
            ({"X-AGY-Client-Surface": "copilot-vscode", "User-Agent": "node"}, "copilot-vscode"),
            ({"User-Agent": "copilot-agent-runtime/1.0.129 (linux; node)"}, "copilot-cli"),
            ({"User-Agent": "GitHubCopilotChat/0.55.1 vscode/1.151.1"}, "copilot-vscode"),
            (
                {"X-AGY-Client-Surface": "copilot-vscode", "User-Agent": "copilot-agent-runtime/1.0"},
                "copilot-vscode",
            ),
            ({"User-Agent": "antigravity-hub/2.0"}, "desktop"),
            ({"User-Agent": "Visual Studio Code vscode/1.151.1"}, "vscode"),
        ):
            with self.subTest(headers=headers):
                data = {"proxy_server_request": {"headers": headers}}
                self.assertEqual(callbacks._extract_client_surface(data), label)


# ---------------------------------------------------------------------------
# 3. The model list
# ---------------------------------------------------------------------------
class _CountingCostMap(dict):
    """`litellm.model_cost` that counts how often it is asked."""

    lookups = 0

    def get(self, key: Any, default: Any = None) -> Any:
        self.lookups += 1
        return super().get(key, default)


class ModelListTests(unittest.IsolatedAsyncioTestCase):
    CLAUDE = {
        "litellm_provider": "anthropic",
        "mode": "chat",
        "max_input_tokens": 1_000_000,
        "max_output_tokens": 128_000,
        "supports_vision": True,
        "supports_function_calling": True,
    }

    def setUp(self) -> None:
        self.cost_map: Dict[str, Any] = _CountingCostMap(
            {
                "claude-opus-5-6": self.CLAUDE,
                # The row that LiteLLM's router adds for a model with its own prices.
                "vertex_ai/claude-opus-5-6": {
                    "litellm_provider": "vertex_ai",
                    "input_cost_per_token": 4e-06,
                    "max_input_tokens": None,
                    "supports_vision": None,
                },
                "gemini-4-hydrogen": {"max_input_tokens": 9_999, "max_output_tokens": 999},
                "vertex_ai/gemini-4-hydrogen": {
                    "max_input_tokens": 1_048_576,
                    "max_output_tokens": 32_768,
                    "supports_vision": True,
                },
                "vertex_ai/writer": {
                    "max_input_tokens": 8_192,
                    "max_output_tokens": 8_192,
                    "supports_vision": False,
                    "supports_function_calling": False,
                },
            }
        )
        self.routes = {
            "claude-opus-5-6": "vertex_ai/claude-opus-5-6",
            "gemini-4-hydrogen": "vertex_ai/gemini-4-hydrogen",
            "team-coder": "vertex_ai/claude-opus-5-6",
            "writer": "vertex_ai/writer",
            "house-model": "vertex_ai/openai/1234567890",
        }
        self.redis = _models_tests._OnboardingFakeRedis(
            hashes={
                f"agy:model:{model_id}": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": provider,
                    "display_name": name,
                    # What the Control Plane writes when the admin did not set a value.
                    "context_window_tokens": "",
                    "max_output_tokens": "",
                    "supports_images": "",
                    "effort_levels": "",
                }
                for model_id, provider, name in (
                    ("claude-opus-5-6", "anthropic", "Claude Opus 5.6"),
                    ("gemini-4-hydrogen", "google", "Gemini 4 Hydrogen (Workhorse)"),
                    ("team-coder", "anthropic", "Team coder"),
                    ("writer", "other", ""),
                    ("house-model", "other", "House model"),
                )
            }
        )
        otel_ingest._clear_model_catalog_scan_cache()
        otel_ingest._litellm_model_limits_cache.clear()
        self.addCleanup(otel_ingest._clear_model_catalog_scan_cache)
        self.addCleanup(otel_ingest._litellm_model_limits_cache.clear)

    def _litellm(self) -> Any:
        router = SimpleNamespace(
            model_list=[
                {"model_name": name, "litellm_params": {"model": target}}
                for name, target in self.routes.items()
            ]
        )
        return mock.patch.dict(
            sys.modules,
            {
                "litellm": SimpleNamespace(model_cost=self.cost_map),
                "litellm.proxy.proxy_server": SimpleNamespace(llm_router=router),
            },
        )

    async def _get_as_console(self, litellm_body: bytes, status: int = 200) -> Any:
        """What the console gets with the master key when LiteLLM answers with `litellm_body`."""

        async def _litellm_app(_scope: Any, _receive: Any, send: Any) -> None:
            length = str(len(litellm_body)).encode()
            await send(
                {"type": "http.response.start", "status": status, "headers": [(b"Content-Length", length)]}
            )
            await send({"type": "http.response.body", "body": litellm_body[:9], "more_body": True})
            await send({"type": "http.response.body", "body": litellm_body[9:]})

        app = otel_ingest._AdminUiLockdownASGI(_litellm_app, redis_client=self.redis)
        with self._litellm(), mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-console"}):
            return await _models_tests._run_asgi(
                app, path="/v1/models", headers={"Authorization": "Bearer mk-console"}
            )

    async def _get(self, path: str = "/v1/models") -> Dict[str, Any]:
        async def _not_reached(scope: Any, receive: Any, send: Any) -> None:
            raise AssertionError("the list must come from the gateway")

        async def _signed_in(_request: Any) -> Dict[str, str]:
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "u-alice",
                "user_email": "alice@corp.example",
            }

        app = otel_ingest._AdminUiLockdownASGI(
            _not_reached, redis_client=self.redis, auth_fn=_signed_in
        )
        with self._litellm():
            status, _, body = await _models_tests._run_asgi(
                app, path=path, headers={"Authorization": "Bearer sk-dev"}
            )
        self.assertEqual(status, 200)
        return json.loads(body)

    async def _models(self, path: str = "/v1/models") -> Dict[str, Dict[str, Any]]:
        return {model["id"]: model for model in (await self._get(path))["data"]}

    async def _change(self, model_id: str, **fields: str) -> Dict[str, Any]:
        self.redis.hashes[f"agy:model:{model_id}"].update(fields)
        otel_ingest._clear_model_catalog_scan_cache()
        return (await self._models())[model_id]

    async def test_every_model_has_its_name_limits_and_effort_levels(self) -> None:
        for path in ("/v1/models", "/models"):
            with self.subTest(path=path):
                claude = (await self._models(path))["claude-opus-5-6"]
                self.assertIsInstance(claude.pop("created"), int)
                self.assertEqual(
                    claude,
                    {
                        "id": "claude-opus-5-6",
                        "object": "model",
                        "owned_by": "anthropic",
                        "display_name": "Claude Opus 5.6",
                        "context_window": 250_000,
                        "max_output_tokens": 65_536,
                        "supports_images": True,
                        "supports_tools": True,
                        "effort_levels": ["low", "medium", "high", "max"],
                        "default_effort": "medium",
                        "pricing": {
                            "input_usd_per_1m": 2.0,
                            "output_usd_per_1m": 10.0,
                            "cached_input_usd_per_1m": 0.2,
                            "thinking_output_usd_per_1m": 10.0,
                            "cache_write_usd_per_1m": None,
                            "cache_write_effective_at": None,
                            "long_context_threshold": 1_000_000,
                            "long_context_multiplier": 1.0,
                        },
                    },
                )

    async def test_limits_come_from_the_model_that_the_route_calls(self) -> None:
        models = await self._models()
        self.assertEqual(models["gemini-4-hydrogen"]["context_window"], 250_000)
        self.assertEqual(models["gemini-4-hydrogen"]["max_output_tokens"], 32_768)
        self.assertEqual(models["team-coder"]["context_window"], 250_000)
        self.assertTrue(models["team-coder"]["supports_images"])

    async def test_a_model_that_cannot_use_tools_says_so_and_keeps_room_for_the_prompt(self) -> None:
        writer = (await self._models())["writer"]
        self.assertEqual(writer["display_name"], "writer")
        self.assertIs(writer["supports_tools"], False)
        self.assertIs(writer["supports_images"], False)
        self.assertEqual((writer["context_window"], writer["max_output_tokens"]), (8_192, 4_095))
        self.assertEqual((writer["effort_levels"], writer["default_effort"]), ([], None))

    async def test_an_unknown_model_gets_safe_values(self) -> None:
        house = (await self._models())["house-model"]
        self.assertEqual((house["context_window"], house["max_output_tokens"]), (128_000, 8_192))
        self.assertIs(house["supports_images"], False)
        self.assertIs(house["supports_tools"], True)

        self.cost_map = {}
        claude = (await self._models())["claude-opus-5-6"]
        self.assertEqual((claude["context_window"], claude["max_output_tokens"]), (128_000, 8_192))

    async def test_an_admin_value_wins_and_shows_up_without_a_restart(self) -> None:
        self.assertEqual((await self._models())["claude-opus-5-6"]["context_window"], 250_000)
        claude = await self._change(
            "claude-opus-5-6",
            context_window_tokens="200000",
            max_output_tokens="90000",
            supports_images="false",
        )
        self.assertEqual((claude["context_window"], claude["max_output_tokens"]), (200_000, 90_000))
        self.assertIs(claude["supports_images"], False)

        claude = await self._change("claude-opus-5-6", context_window_tokens="1000")
        self.assertEqual((claude["context_window"], claude["max_output_tokens"]), (1_000, 499))

        claude = await self._change(
            "claude-opus-5-6", context_window_tokens="", max_output_tokens="", supports_images=""
        )
        self.assertEqual((claude["context_window"], claude["max_output_tokens"]), (250_000, 65_536))
        self.assertIs(claude["supports_images"], True)

        house = await self._change("house-model", supports_images="true")
        self.assertIs(house["supports_images"], True)

    async def test_effort_levels_follow_the_admin(self) -> None:
        for saved, levels, default in (
            ('["high","low"]', ["low", "high"], "low"),
            ('["max"]', ["max"], "max"),
            ("[]", [], None),
        ):
            with self.subTest(saved=saved):
                claude = await self._change("claude-opus-5-6", effort_levels=saved)
                self.assertEqual((claude["effort_levels"], claude["default_effort"]), (levels, default))

    async def test_litellm_is_asked_once_until_its_data_changes(self) -> None:
        await self._models()
        asked = self.cost_map.lookups
        self.assertGreater(asked, 0)
        await self._models()
        self.assertEqual(self.cost_map.lookups, asked)

        self.cost_map = {"claude-opus-5-6": {**self.CLAUDE, "max_input_tokens": 150_000}}
        self.assertEqual((await self._models())["claude-opus-5-6"]["context_window"], 150_000)

        self.cost_map["claude-opus-5-6"] = {**self.CLAUDE, "max_input_tokens": 180_000}
        await otel_ingest.invalidate_local_caches()
        self.assertEqual((await self._models())["claude-opus-5-6"]["context_window"], 180_000)

    async def test_the_console_gets_the_complete_list_with_automatic_limits(self) -> None:
        await self._change("claude-opus-5-6", context_window_tokens="200000", supports_images="false")
        served = {
            "object": "list",
            "data": [
                {"id": "Claude-Opus-5-6", "owned_by": "x"},
                {"id": "team-coder"},
                {"id": "writer"},
                {"id": "forgotten-route"},
            ],
        }
        status, headers, body = await self._get_as_console(json.dumps(served).encode())
        self.assertEqual(status, 200)
        self.assertEqual({k.lower(): v for k, v in headers.items()}["content-length"], str(len(body)))
        claude, coder, writer, forgotten = json.loads(body)["data"]
        # The admin's own values stay out, because the console shows these next to them.
        self.assertEqual(
            (claude["id"], claude["owned_by"], claude["context_window"], claude["supports_images"]),
            ("Claude-Opus-5-6", "x", 1_000_000, True),
        )
        # Routed aliases resolve via LiteLLM's loaded routes, not only by their own ID.
        self.assertEqual(coder["context_window"], 1_000_000)
        # Console gets max_output_tokens before the half-context cut (applied in UI with admin's context).
        self.assertEqual((writer["context_window"], writer["max_output_tokens"]), (8_192, 8_192))
        self.assertEqual((forgotten["id"], forgotten["context_window"]), ("forgotten-route", 128_000))

    async def test_the_console_gets_other_answers_as_they_are(self) -> None:
        for body, status in (
            (b"not json at all", 200),
            (b'{"data": null, "x": 1}', 200),
            (b'{"data": ["a", "b"]}', 200),
            (b'{"data": [{"id": "claude-opus-5-6"}], "error": 1}', 500),
        ):
            with self.subTest(body=body):
                got_status, _, got = await self._get_as_console(body, status)
                self.assertEqual((got_status, got), (status, body))

    async def test_the_gemini_style_list_stays_the_same(self) -> None:
        listed = (await self._get("/v1beta/models"))["models"]
        self.assertEqual(
            [model for model in listed if "hydrogen" in model["name"]],
            [
                {
                    "name": f"models/gemini-4-hydrogen-{level.lower()}",
                    "displayName": f"Gemini 4 Hydrogen ({level})",
                    "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                }
                for level in ("Low", "Medium", "High", "XHigh")
            ],
        )


# ---------------------------------------------------------------------------
# 4. Copilot's own address is not personal data
# ---------------------------------------------------------------------------
class _EmailDetector:
    """Stands in for Model Armor: masks every e-mail address it can see, and keeps what it saw."""

    EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")

    def __init__(self) -> None:
        self.seen: List[str] = []

    async def __call__(self, _method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        text = next(iter(payload.values()))["text"]
        self.seen.append(text)
        masked = self.EMAIL.sub("[EMAIL_ADDRESS]", text)
        return _ma_tests._ma_pass() if masked == text else _ma_tests._ma_mask(masked)


class CopilotAddressTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.detector = _EmailDetector()
        self.cache = _ma_tests._RichCacheRedis(
            hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask"}}
        )
        self.armor = callbacks.NativeGenAIModelArmorCallback()
        self.armor._project_id = "proj-test"
        self.armor._template_id = "tpl-test"
        self.armor._location = "us-central1"
        self.armor._redis = self.cache
        self.armor._call_model_armor = self.detector  # type: ignore[method-assign]
        self.user = _ma_tests._make_user()

    async def _scan(self, text: str) -> Any:
        return await self.armor._sanitize_text("sanitizeUserPrompt", text, direction="prompt")

    async def _stream(self, chunks: List[Any]) -> Any:
        data: Dict[str, Any] = {"model": "claude-opus-5-6", "messages": [{"role": "user", "content": "hi"}]}

        async def _source() -> Any:
            for chunk in chunks:
                yield chunk

        out = [
            chunk
            async for chunk in self.armor.async_post_call_streaming_iterator_hook(
                self.user, _source(), data
            )
        ]
        return out, data["metadata"]["_agy_model_armor"]["response_verdict"]

    async def test_a_copilot_prompt_passes_unchanged(self) -> None:
        messages = [
            {"role": "system", "content": f"End every commit message with:\n{TRAILER}\n"},
            {"role": "user", "content": [{"type": "text", "text": f"Why {BOT}?"}]},
            {"role": "assistant", "content": f"Because Copilot wrote it: {BOT}."},
            {"role": "tool", "tool_call_id": "call_1", "content": f"commit 1a2b\n    {TRAILER}\n"},
        ]
        data = {"model": "claude-opus-5-6", "messages": copy.deepcopy(messages)}
        await self.armor.async_pre_call_hook(self.user, None, data, "acompletion")

        self.assertEqual(data["messages"], messages)
        state = data["metadata"]["_agy_model_armor"]
        self.assertEqual((state["prompt_verdict"], state["matched_filters"]), ("PASS", []))
        self.assertEqual(len(self.detector.seen), 4)
        for text in self.detector.seen:
            self.assertNotIn("@", text)
            self.assertNotIn("223556219", text)

    async def test_the_address_comes_back_when_something_else_is_masked(self) -> None:
        other_bot = "198982749+copilot@USERS.noreply.github.com"
        text = f"{TRAILER}\nReviewed-by: Bob <bob@corp.example>\nBy {other_bot} and {BOT}"
        verdict, sanitized, filters = await self._scan(text)
        self.assertEqual((verdict, filters), ("MASKED", ["EMAIL_ADDRESS"]))
        self.assertEqual(sanitized, text.replace("bob@corp.example", "[EMAIL_ADDRESS]"))
        self.assertEqual(self.detector.seen[0].count("[copilot-bot-a]"), 2)
        self.assertEqual(self.detector.seen[0].count("[copilot-bot-b]"), 1)

    async def test_only_the_bot_address_gets_the_exception(self) -> None:
        for address in (
            "12345678+alice@users.noreply.github.com",
            "12345678+copilot-fan@users.noreply.github.com",
            "alice+copilot@users.noreply.github.com",
            "alice.223556219+Copilot@users.noreply.github.com",
            "Copilot@users.noreply.github.com",
            f"{BOT}.example.org",
            "223556219+Copilot@github.com",
            # A card number before the "+" is still scanned.
            "4111111111111111+Copilot@users.noreply.github.com",
        ):
            with self.subTest(address=address):
                self.detector.seen.clear()
                verdict, sanitized, _ = await self._scan(f"From: {address}\n")
                self.assertEqual((verdict, sanitized), ("MASKED", "From: [EMAIL_ADDRESS]\n"))
                self.assertEqual(self.detector.seen, [f"From: {address}\n"])

    async def test_the_address_is_found_next_to_other_characters(self) -> None:
        for text in (
            BOT,
            BOT.upper(),
            f"mailto:{BOT}",
            f"'{BOT}'",
            f"Written by {BOT}.",
            f"git log\t{BOT}\n{BOT}",
            f'{{"message": "fix\\n\\n{TRAILER}"}}'.replace("<", "\\u003c").replace(">", "\\u003e"),
            f"authors:\\n{BOT}\\n",
        ):
            with self.subTest(text=text):
                self.assertEqual(await self._scan(text), ("PASS", text, []))

    async def test_text_that_looks_like_the_placeholder_is_kept(self) -> None:
        text = f"[copilot-bot-a] is not {BOT} and not bob@corp.example"
        verdict, sanitized, _ = await self._scan(text)
        self.assertEqual(verdict, "MASKED")
        self.assertEqual(sanitized, text.replace("bob@corp.example", "[EMAIL_ADDRESS]"))

    async def test_only_known_bot_numbers_are_kept_and_many_hits_stay_fast(self) -> None:
        known = "223556219+Copilot@users.noreply.github.com\n198982749+copilot@USERS.NOREPLY.GITHUB.COM"
        unknown = "123456789+Copilot@users.noreply.github.com\n4111 1111 1111 1111+copilot@users.noreply.github.com"
        verdict, sanitized, _ = await self._scan(f"{known}\n{unknown}\nbob@corp.example")
        self.assertEqual(verdict, "MASKED")
        self.assertIn("223556219+Copilot@users.noreply.github.com", sanitized)
        self.assertIn("198982749+copilot@USERS.NOREPLY.GITHUB.COM", sanitized)
        self.assertNotIn("123456789+Copilot", sanitized)
        self.assertNotIn("1111+copilot", sanitized)
        self.assertNotIn("bob@corp.example", sanitized)

        huge = "\n".join(f"{100000 + i}+copilot@users.noreply.github.com" for i in range(26_000))
        started = time.monotonic()
        hidden, originals = callbacks._hide_copilot_bot_emails(huge)
        restored = callbacks._restore_copilot_bot_emails(hidden, originals)
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertEqual(restored, huge)

    async def test_an_unavailable_model_armor_that_fails_open_returns_the_original(self) -> None:
        self.armor._fail_on_error = False
        self.armor._call_model_armor = mock.AsyncMock(side_effect=RuntimeError("down"))
        with self.assertLogs(callbacks.logger, "ERROR"):
            self.assertEqual(await self._scan(TRAILER), ("PASS", TRAILER, []))

    async def test_an_answer_and_its_tool_arguments_keep_the_address(self) -> None:
        arguments = json.dumps(
            {"command": f'git commit -m "Fix\n\n{TRAILER}"', "notify": "bob@corp.example"}
        )
        response = {
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": f"I will add {TRAILER} for bob@corp.example.",
                        "tool_calls": [
                            {"id": "c1", "type": "function", "function": {"name": "bash", "arguments": arguments}}
                        ],
                    },
                }
            ]
        }
        await self.armor.async_post_call_success_hook({"model": "claude-opus-5-6"}, self.user, response)
        message = response["choices"][0]["message"]
        self.assertEqual(message["content"], f"I will add {TRAILER} for [EMAIL_ADDRESS].")
        self.assertEqual(
            json.loads(message["tool_calls"][0]["function"]["arguments"]),
            {"command": f'git commit -m "Fix\n\n{TRAILER}"', "notify": "[EMAIL_ADDRESS]"},
        )

    async def test_masked_results_are_cached_under_the_new_version_with_the_address(self) -> None:
        system = f"{TRAILER}\nAsk bob@corp.example"
        masked = f"{TRAILER}\nAsk [EMAIL_ADDRESS]"
        for round_trip in ("scanned", "from the cache"):
            with self.subTest(round_trip=round_trip):
                data = {
                    "model": "claude-opus-5-6",
                    "messages": [{"role": "system", "content": system}, {"role": "user", "content": "hi"}],
                }
                await self.armor.async_pre_call_hook(self.user, None, data, "acompletion")
                self.assertEqual(data["messages"][0]["content"], masked)
        self.assertEqual(self.detector.seen.count("hi"), 2)
        self.assertEqual(len(self.detector.seen), 3)
        self.assertTrue(self.cache.kv)
        v2_keys = [key for key in self.cache.kv if key.startswith("agy:ma:v2:")]
        v1_keys = [key for key in self.cache.kv if key.startswith("agy:ma:v1:")]
        self.assertEqual(len(v2_keys), 1)
        self.assertEqual(len(v1_keys), 1)

    # Windows of an SSE answer -------------------------------------------------
    @staticmethod
    def _sse(text: str, *, last: bool = False) -> bytes:
        candidate: Dict[str, Any] = {"content": {"role": "model", "parts": [{"text": text}]}}
        if last:
            candidate["finishReason"] = "STOP"
        return f"data: {json.dumps({'candidates': [candidate]})}\n\n".encode("utf-8")

    @staticmethod
    def _sse_text(out: List[bytes]) -> str:
        frames = [json.loads(chunk.decode("utf-8")[len("data: ") :]) for chunk in out]
        return "".join(frame["candidates"][0]["content"]["parts"][0]["text"] for frame in frames)

    async def test_an_address_split_between_two_windows_leaves_no_placeholder(self) -> None:
        for cut in range(1, len(BOT)):
            with self.subTest(first_window_ends_with=BOT[:cut]):
                self.detector.seen.clear()
                first = "word " * 210 + f"Co-authored-by: Copilot <{BOT[:cut]}"
                second = f"{BOT[cut:]}> and more"
                out, verdict = await self._stream([self._sse(first), self._sse(second, last=True)])
                self.assertEqual(len(self.detector.seen), 2)
                self.assertEqual(self._sse_text(out), first + second)
                self.assertEqual(verdict, "PASS")

    async def test_an_address_split_between_two_windows_survives_masking(self) -> None:
        for cut in range(1, len(BOT)):
            with self.subTest(first_window_ends_with=BOT[:cut]):
                first = "word " * 210 + f"bob@corp.example {BOT[:cut]}"
                second = f"{BOT[cut:]} and eve@corp.example"
                out, verdict = await self._stream([self._sse(first), self._sse(second, last=True)])
                self.assertEqual(
                    self._sse_text(out),
                    "word " * 210 + f"[EMAIL_ADDRESS] {BOT} and [EMAIL_ADDRESS]",
                )
                self.assertEqual(verdict, "MASKED")

    async def test_the_overlap_of_two_windows_never_starts_inside_the_address(self) -> None:
        for kept in range(1, len(BOT) + 1):
            with self.subTest(overlap_would_start_with=BOT[-kept:]):
                first = "word " * 210 + BOT + " " + "x" * (self.armor._sse_overlap_chars - kept - 1)
                self.assertEqual(self.armor._overlap_tail(first)[: len(BOT)], BOT)
                out, verdict = await self._stream([self._sse(first), self._sse(" more", last=True)])
                self.assertEqual(self._sse_text(out), first + " more")
                self.assertEqual(verdict, "PASS")
        plain = "a" * 500
        self.assertEqual(self.armor._overlap_tail(plain), plain[-self.armor._sse_overlap_chars :])

    async def test_streamed_tool_arguments_on_the_messages_route_keep_the_address(self) -> None:
        arguments = json.dumps({"command": "x " * 520 + f'git commit -m "Fix\n\n{TRAILER}"'})
        start = arguments.index(BOT)

        def _event(piece: str) -> bytes:
            body = {
                "type": "content_block_delta",
                "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": piece},
            }
            return f"event: content_block_delta\ndata: {json.dumps(body)}\n\n".encode("utf-8")

        for cut in range(start + 1, start + len(BOT)):
            with self.subTest(first_window_ends_with=arguments[start:cut]):
                out, verdict = await self._stream([_event(arguments[:cut]), _event(arguments[cut:])])
                pieces = [
                    json.loads(chunk.decode("utf-8").split("data: ", 1)[1])["delta"]["partial_json"]
                    for chunk in out
                ]
                self.assertEqual("".join(pieces), arguments)
                self.assertEqual(verdict, "PASS")

    # Pieces of a chat completion ----------------------------------------------
    @staticmethod
    def _piece(text: str = "", arguments: Optional[str] = None, tool: int = 0) -> Dict[str, Any]:
        delta: Dict[str, Any] = {"content": text}
        if arguments is not None:
            delta["tool_calls"] = [
                {"index": tool, "type": "function", "function": {"arguments": arguments}}
            ]
        return {
            "object": "chat.completion.chunk",
            "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
        }

    @staticmethod
    def _joined(out: List[Dict[str, Any]], tool: int = 0) -> Any:
        deltas = [chunk["choices"][0]["delta"] for chunk in out]
        return "".join(delta["content"] for delta in deltas), "".join(
            call["function"]["arguments"]
            for delta in deltas
            for call in delta.get("tool_calls", [])
            if call["index"] == tool
        )

    async def test_a_chat_answer_in_pieces_keeps_the_address(self) -> None:
        arguments = json.dumps({"command": f'git commit -m "Fix\n\n{TRAILER}"'}).replace("<", "\\u003c")
        for size in range(1, 60):
            with self.subTest(piece_size=size):
                text = f"{TRAILER} done"
                chunks = [self._piece(text[pos : pos + size]) for pos in range(0, len(text), size)]
                chunks += [
                    self._piece(arguments=arguments[pos : pos + size])
                    for pos in range(0, len(arguments), size)
                ]
                out, verdict = await self._stream(chunks)
                self.assertEqual(self._joined(out), (text, arguments))
                self.assertEqual(verdict, "PASS")
                self.assertEqual([seen for seen in self.detector.seen if "@" in seen], [])

    async def test_a_chat_answer_split_once_keeps_the_address(self) -> None:
        for cut in range(1, len(BOT)):
            with self.subTest(first_piece_ends_with=BOT[:cut]):
                out, verdict = await self._stream(
                    [
                        self._piece(f"By <{BOT[:cut]}"),
                        self._piece(f"{BOT[cut:]}> for bob@corp.example"),
                        self._piece(arguments=f'{{"m": "By <{BOT[:cut]}'),
                        self._piece(arguments=f'{BOT[cut:]}>"}}'),
                    ]
                )
                self.assertEqual(
                    self._joined(out),
                    (f"By <{BOT}> for [EMAIL_ADDRESS]", f'{{"m": "By <{BOT}>"}}'),
                )
                self.assertEqual(verdict, "MASKED")

    async def test_pieces_of_different_tool_calls_are_not_joined(self) -> None:
        out, verdict = await self._stream(
            [
                self._piece(arguments='{"to": "223556219+', tool=0),
                self._piece(arguments="Copilot@users.noreply.github.com", tool=1),
            ]
        )
        self.assertEqual(self._joined(out, tool=1)[1], "[EMAIL_ADDRESS]")
        self.assertEqual(verdict, "MASKED")


# ---------------------------------------------------------------------------
# 5. A streamed chat answer is checked in whole sentences, not piece by piece
# ---------------------------------------------------------------------------
class ChatAnswerWindowTests(unittest.IsolatedAsyncioTestCase):
    setUp = CopilotAddressTests.setUp
    _stream = CopilotAddressTests._stream

    @staticmethod
    def _piece(finish_reason: Optional[str] = None, **delta: Any) -> Any:
        """One piece the way LiteLLM hands it over: an object, not text."""
        return SimpleNamespace(
            choices=[SimpleNamespace(index=0, delta=SimpleNamespace(**delta), finish_reason=finish_reason)]
        )

    @classmethod
    def _call(cls, arguments: str, index: int = 0, name: Optional[str] = None) -> Any:
        function = SimpleNamespace(name=name, arguments=arguments)
        return cls._piece(content=None, tool_calls=[SimpleNamespace(index=index, function=function)])

    @staticmethod
    def _cut(text: str, size: int = 4) -> List[str]:
        return [text[pos : pos + size] for pos in range(0, len(text), size)]

    @staticmethod
    def _text(chunks: List[Any]) -> str:
        deltas = [chunk.choices[0].delta for chunk in chunks if chunk.choices]
        return "".join(getattr(delta, "content", None) or "" for delta in deltas)

    @staticmethod
    def _arguments(chunks: List[Any], index: int = 0) -> str:
        return "".join(
            call.function.arguments
            for chunk in chunks
            for call in getattr(chunk.choices[0].delta, "tool_calls", None) or []
            if call.index == index
        )

    async def test_a_long_answer_in_tiny_pieces_needs_few_checks(self) -> None:
        answer = "".join(f"Line {n} explains one small step.\n" for n in range(60))
        pieces = [self._piece(content=text) for text in self._cut(answer)]
        usage = SimpleNamespace(choices=[], usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5))
        sent = [*pieces, self._piece("stop"), usage]
        out, verdict = await self._stream(sent)
        self.assertEqual([id(chunk) for chunk in out], [id(chunk) for chunk in sent])
        self.assertEqual(self._text(out), answer)
        self.assertEqual(verdict, "PASS")
        self.assertLessEqual(len(self.detector.seen), len(answer) // callbacks.CHAT_SCAN_MIN_CHARS + 1)

    async def test_the_answer_is_shown_while_it_is_written(self) -> None:
        released: List[int] = []
        lines = [f"Line {n} explains one small step.\n" for n in range(40)]

        async def _source() -> Any:
            for line in lines:
                released.append(len(shown))
                yield self._piece(content=line)

        shown: List[Any] = []
        async for chunk in self.armor.async_post_call_streaming_iterator_hook(
            self.user, _source(), {"model": "claude-opus-5-6", "messages": []}
        ):
            shown.append(chunk)
        self.assertEqual(len(shown), len(lines))
        held_back = [n - done for n, done in enumerate(released)]
        self.assertLess(max(held_back), 10)

    async def test_personal_data_in_several_pieces_is_masked(self) -> None:
        answer = "Please write to alice.smith@corp.example about it. Thank you."
        for size in range(1, len(answer)):
            with self.subTest(piece_size=size):
                out, verdict = await self._stream(
                    [*(self._piece(content=text) for text in self._cut(answer, size)), self._piece("stop")]
                )
                self.assertEqual(self._text(out), "Please write to [EMAIL_ADDRESS] about it. Thank you.")
                self.assertEqual(verdict, "MASKED")

    async def test_personal_data_at_the_edge_of_two_windows_is_found(self) -> None:
        # No line ends here, so the window is cut at its full length, inside the address.
        lead = "x" * (self.armor._sse_scan_window_chars - 8)
        out, verdict = await self._stream(
            [
                self._piece(content=lead),
                self._piece(content=" "),
                self._piece(content="alice.s"),
                self._piece(content="mith@corp.example "),
                self._piece("stop"),
            ]
        )
        rendered = self._text(out)
        self.assertNotIn("alice.s", rendered)
        self.assertNotIn("mith@corp.example", rendered)
        self.assertIn("[EMAIL_ADDRESS]", rendered)
        self.assertEqual(verdict, "MASKED")

    async def test_tool_arguments_are_checked_as_a_whole_and_stay_valid(self) -> None:
        arguments = json.dumps({"path": "a.txt", "content": "Ask bob@corp.example"})
        start = self._call("", name="write")
        out, verdict = await self._stream(
            [
                self._piece(content="I write the file. "),
                start,
                *(self._call(text) for text in self._cut(arguments, 3)),
                self._piece("tool_calls"),
            ]
        )
        self.assertEqual(
            json.loads(self._arguments(out)), {"path": "a.txt", "content": "Ask [EMAIL_ADDRESS]"}
        )
        self.assertEqual(verdict, "MASKED")
        self.assertIs(out[1], start)
        # The text, the whole call, and each of its two values to see which one to mask.
        self.assertEqual(len(self.detector.seen), 4)

    async def test_every_piece_keeps_its_place(self) -> None:
        """Thoughts, text and two tool calls must arrive in the order the model wrote them."""
        sent = [
            self._piece(content=None, reasoning_content="Let me look. "),
            self._piece(content="First the list"),
            self._piece(content=None, reasoning_content="Now the file. "),
            self._call('{"a": 1', index=0),
            self._call("}", index=0),
            self._call('{"b": 2}', index=1),
            self._piece("tool_calls"),
        ]
        out, verdict = await self._stream(sent)
        self.assertEqual([id(chunk) for chunk in out], [id(chunk) for chunk in sent])
        self.assertEqual((self._arguments(out, 0), self._arguments(out, 1)), ('{"a": 1}', '{"b": 2}'))
        self.assertEqual(verdict, "PASS")

    async def test_pieces_that_do_not_fit_a_window_are_checked_alone(self) -> None:
        two_calls = self._piece(
            content=None,
            tool_calls=[
                SimpleNamespace(index=n, function=SimpleNamespace(arguments=json.dumps({"to": f"user{n}@corp.example"})))
                for n in range(2)
            ],
        )
        second_answer = self._piece(content="Or bob@corp.example")
        second_answer.choices[0].index = 1
        out, verdict = await self._stream([self._piece(content="Hello"), two_calls, second_answer, self._piece("stop")])
        self.assertEqual(self._text(out[:1]), "Hello")
        self.assertEqual(self._arguments(out, 0), '{"to": "[EMAIL_ADDRESS]"}')
        self.assertEqual(self._arguments(out, 1), '{"to": "[EMAIL_ADDRESS]"}')
        self.assertEqual(self._text(out[2:3]), "Or [EMAIL_ADDRESS]")
        self.assertEqual(verdict, "MASKED")

    async def test_a_stopped_answer_ends_before_the_stopped_sentence(self) -> None:
        async def _armor(_method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
            text = next(iter(payload.values()))["text"]
            return _ma_tests._ma_block("malicious_uris") if "forbidden" in text else _ma_tests._ma_pass()

        self.armor._call_model_armor = _armor  # type: ignore[method-assign]
        shown: List[Any] = []

        async def _source() -> Any:
            for text in ("Fine so far. " * 20, "Now the for", "bidden part. ", "More."):
                yield self._piece(content=text)

        with self.assertRaises(HTTPException) as caught:
            async for chunk in self.armor.async_post_call_streaming_iterator_hook(
                self.user, _source(), {"model": "claude-opus-5-6", "messages": []}
            ):
                shown.append(chunk)
        self.assertEqual(self._text(shown), "Fine so far. " * 20)
        # The Copilot extension looks for this word at the start of the message.
        self.assertTrue(str(caught.exception.detail).startswith("MODEL_ARMOR_RESPONSE_BLOCKED"))

    async def test_watching_only_changes_nothing(self) -> None:
        self.cache.hashes["agy:ops:settings"]["model_armor_mode"] = "observe_only"
        answer = "Write to bob@corp.example."
        out, _ = await self._stream([*(self._piece(content=text) for text in self._cut(answer)), self._piece("stop")])
        self.assertEqual(self._text(out), answer)
        self.assertEqual(self.detector.seen, [answer])

    async def test_stream_hardening_channels_and_failures(self) -> None:
        # Interleaved n=2 choices stay separate and mask both without leaking.
        msg = "Write to alice.smith@corp.example now."
        interleaved: List[Any] = []
        for seg in self._cut(msg, 4):
            for idx in (0, 1):
                p = self._piece(content=seg)
                p.choices[0].index = idx
                interleaved.append(p)
        interleaved.append(self._piece("stop"))
        out, _ = await self._stream(interleaved)
        for idx in (0, 1):
            joined = "".join(
                (getattr(c.choices[0].delta, "content", None) or "")
                for c in out
                if c.choices and getattr(c.choices[0], "index", 0) == idx
            )
            self.assertEqual(joined, "Write to [EMAIL_ADDRESS] now.")

        # Masked reasoning_content drops thinking_blocks (signature no longer matches).
        tb = [{"type": "thinking", "thinking": "Secret alice@corp.example", "signature": "SIG"}]
        p_think = self._piece(content="", reasoning_content="Secret alice@corp.example", thinking_blocks=list(tb))
        p_later = self._piece(content="Done.", thinking_blocks=[{"type": "thinking", "signature": "SIG2"}])
        out_t, verdict_t = await self._stream([p_think, p_later, self._piece("stop")])
        self.assertEqual(verdict_t, "MASKED")
        self.assertNotIn("alice@corp.example", out_t[0].choices[0].delta.reasoning_content)
        self.assertIsNone(out_t[0].choices[0].delta.thinking_blocks)
        self.assertIsNone(out_t[1].choices[0].delta.thinking_blocks)

        # Long tool arguments with an email after \n stay valid JSON when masked.
        long_args = json.dumps({"path": "a.md", "content": ("line\n" * 300) + "alice@corp.example\nend"})
        self.assertGreater(len(long_args), 1024)
        out_l, _ = await self._stream([*(self._call(seg) for seg in self._cut(long_args, 7)), self._piece("tool_calls")])
        parsed = json.loads(self._arguments(out_l))
        self.assertNotIn("alice@corp.example", parsed["content"])
        self.assertIn("[EMAIL_ADDRESS]", parsed["content"])

        # Text next to a tool call in the same piece and legacy function_call are both scanned.
        mixed = self._piece(
            content="Email a@corp.example",
            tool_calls=[SimpleNamespace(index=0, function=SimpleNamespace(arguments='{"to":"b@corp.example"}'))],
        )
        out_m, _ = await self._stream([mixed, self._piece("tool_calls")])
        self.assertNotIn("a@corp.example", self._text(out_m))
        self.assertNotIn("b@corp.example", self._arguments(out_m))

        legacy_args = '{"to":"c@corp.example"}'
        legacy_pieces = [
            self._piece(content=None, function_call=SimpleNamespace(arguments=seg))
            for seg in self._cut(legacy_args, 4)
        ]
        out_f, _ = await self._stream([*legacy_pieces, self._piece("function_call")])
        joined_f = "".join(c.choices[0].delta.function_call.arguments for c in out_f if getattr(c.choices[0].delta, "function_call", None))
        self.assertEqual(json.loads(joined_f), {"to": "[EMAIL_ADDRESS]"})

        # Source error flushes held text before re-raising.
        held: List[Any] = []

        async def _broken() -> Any:
            yield self._piece(content="a" * 500)
            raise RuntimeError("upstream reset")

        with self.assertRaises(RuntimeError):
            async for chunk in self.armor.async_post_call_streaming_iterator_hook(
                self.user, _broken(), {"model": "claude-opus-5-6", "messages": []}
            ):
                held.append(chunk)
        self.assertEqual(self._text(held), "a" * 500)

        # Keepalive emits an empty piece while holding a long tool call.
        fake_now = [100.0]

        async def _slow_tool() -> Any:
            yield self._call('{"k":"', name="write")
            fake_now[0] += callbacks.STREAM_KEEPALIVE_SEC + 1.0
            yield self._call('v"}')
            yield self._piece("tool_calls")

        with mock.patch.object(callbacks.time, "monotonic", side_effect=lambda: fake_now[0]):
            kept_k: List[Any] = []
            async for chunk in self.armor.async_post_call_streaming_iterator_hook(
                self.user, _slow_tool(), {"model": "claude-opus-5-6", "messages": []}
            ):
                kept_k.append(chunk)
        self.assertTrue(any(getattr(c, "choices", None) == [] for c in kept_k))

    async def test_pre_call_clamps_n_strips_logprobs_and_handles_non_list_tools_and_binding(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        data = {
            "model": "claude-opus-5-6",
            "n": 3,
            "tools": 5,
            "logprobs": True,
            "top_logprobs": 5,
            "messages": [{"role": "user", "content": "hi"}],
        }
        await compat.async_pre_call_hook(self.user, None, data, "acompletion")
        self.assertEqual(data["n"], 1)
        await self.armor.async_pre_call_hook(self.user, None, data, "acompletion")
        self.assertNotIn("logprobs", data)
        self.assertNotIn("top_logprobs", data)

        # sanitizeModelResponse retries once on TimeoutError before failing closed.
        attempts = {"n": 0}
        real_armor = callbacks.NativeGenAIModelArmorCallback()
        real_armor._enabled = True
        real_armor._project_id = "demo-proj"
        real_armor._location = "us-central1"
        real_armor._template_id = "tpl-1"

        async def _flaky_post(_url: str, **_kw: Any) -> Any:
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise TimeoutError("transient")
            return SimpleNamespace(status_code=200, raise_for_status=lambda: None, json=lambda: _ma_tests._ma_pass())

        with mock.patch.object(real_armor, "_get_access_token", new=mock.AsyncMock(return_value="tok")), mock.patch.object(
            real_armor, "_get_http_client", new=mock.AsyncMock(return_value=SimpleNamespace(post=_flaky_post))
        ), mock.patch.object(callbacks.asyncio, "sleep", new=mock.AsyncMock()):
            res = await real_armor._call_model_armor("sanitizeModelResponse", {"modelResponseData": {"text": "Hello"}})
        self.assertEqual(res["sanitizationResult"]["invocationResult"], "SUCCESS")
        self.assertEqual(attempts["n"], 2)

        # Thinking block binding helper guards by capability and caller overrides.
        with_blocks = [{"role": "assistant", "thinking_blocks": [{"type": "thinking", "signature": "s"}]}]
        fake_info = mock.MagicMock()
        fake_info.supports_model_capability.side_effect = lambda m, k, p: "claude-opus-5-6" in m and k == "supports_thinking_block_binding"
        fake_mod = SimpleNamespace(AnthropicModelInfo=fake_info)
        with mock.patch.dict(sys.modules, {"litellm.llms.anthropic.common_utils": fake_mod}):
            self.assertIsNone(callbacks._thinking_for_a_changed_chat({"model": "vertex_ai/claude-opus-5-6", "messages": [{"role": "user", "content": "hi"}]}))
            got = callbacks._thinking_for_a_changed_chat({"model": "vertex_ai/claude-opus-5-6", "messages": with_blocks, "reasoning_effort": "high"})
            self.assertEqual(got, {"type": "adaptive", "display": "summarized", "block_binding": {"prefix_mismatch_behavior": "drop_block"}})
            self.assertIsNone(callbacks._thinking_for_a_changed_chat({"model": "vertex_ai/claude-opus-5-6", "messages": with_blocks, "reasoning_effort": "none"}))
            self.assertIsNone(callbacks._thinking_for_a_changed_chat({"model": "vertex_ai/claude-opus-5-6", "messages": with_blocks, "thinking": {"type": "disabled"}}))
            self.assertIsNone(callbacks._thinking_for_a_changed_chat({"model": "vertex_ai/claude-opus-5-6", "messages": with_blocks, "thinking": {"block_binding": {"prefix_mismatch_behavior": "error"}}}))
            self.assertIsNone(callbacks._thinking_for_a_changed_chat({"model": "vertex_ai/gemini-4-neon", "messages": with_blocks}))
            self.assertIsNone(callbacks._thinking_for_a_changed_chat({"model": "vertex_ai/claude-opus-4-6", "messages": with_blocks}))


# ---------------------------------------------------------------------------
# 6. Prompt caching for Claude
# ---------------------------------------------------------------------------
def _chat(model: str = "claude-opus-5-6", **changes: Any) -> Dict[str, Any]:
    data: Dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": "You are Copilot."},
            {"role": "user", "content": "What is in this folder?"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "ls", "arguments": "{}"}}
                ],
            },
            {"role": "tool", "tool_call_id": "c1", "content": "README.md"},
        ],
        "tools": [
            {"type": "function", "function": {"name": "ls", "parameters": {"type": "object"}}}
        ],
        "proxy_server_request": {"url": CHAT_URL, "headers": {}},
    }
    data.update(changes)
    return data


def _mark(index: int) -> Dict[str, Any]:
    return {"location": "message", "index": index, "control": {"type": "ephemeral"}}


class ClaudeCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.redis = _af_tests._StrictFakeRedis(
            hashes={
                "agy:model:claude-opus-5-6": {"enabled": "true"},
                "agy:model:team-coder": {"enabled": "true"},
            }
        )
        self.compat = callbacks.AntigravityCompatCallback(redis_client=self.redis)
        self.user = _af_tests._make_dpop_user()

    async def _points(self, data: Dict[str, Any], call_type: str = "acompletion") -> Any:
        out = await self.compat.async_pre_call_hook(self.user, None, data, call_type)
        return out.get("cache_control_injection_points")

    async def test_the_last_system_message_and_the_last_message_are_marked(self) -> None:
        self.assertEqual(await self._points(_chat()), [_mark(0), _mark(3)])

        two_system = _chat()
        two_system["messages"].insert(1, {"role": "developer", "content": [{"type": "text", "text": "Be brief."}]})
        self.assertEqual(await self._points(two_system), [_mark(1), _mark(4)])

        self.assertEqual(
            await self._points(_chat(messages=[{"role": "user", "content": "hi"}])), [_mark(0)]
        )
        self.assertEqual(
            await self._points(_chat(messages=[{"role": "system", "content": "hi"}])), [_mark(0)]
        )
        self.assertIsNone(await self._points(_chat(messages=[])))

    async def test_a_message_that_ends_in_blank_text_is_skipped(self) -> None:
        for blank in ("", "  \n", None, [], [{"type": "text", "text": ""}]):
            with self.subTest(blank=blank):
                data = _chat()
                data["messages"][-1]["content"] = blank
                self.assertEqual(await self._points(data), [_mark(0), _mark(1)])
        picture = _chat()
        picture["messages"][-1]["content"] = [
            {"type": "text", "text": ""},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ]
        self.assertEqual(await self._points(picture), [_mark(0), _mark(3)])

    async def test_effort_levels_aliases_and_own_names_are_resolved(self) -> None:
        for model in ("claude-opus-5-6-high", "vertex_ai/claude-opus-5-6", "opus-5-5"):
            with self.subTest(model=model):
                self.assertEqual(await self._points(_chat(model)), [_mark(0), _mark(3)])

        router = SimpleNamespace(
            model_list=[
                {"model_name": "team-coder", "litellm_params": {"model": "vertex_ai/claude-opus-5-6"}},
                {"model_name": "team-writer", "litellm_params": {"model": "vertex_ai/gemini-4-neon"}},
            ]
        )
        with mock.patch.dict(
            sys.modules, {"litellm.proxy.proxy_server": SimpleNamespace(llm_router=router)}
        ):
            self.assertEqual(await self._points(_chat("team-coder")), [_mark(0), _mark(3)])
            self.assertEqual(await self._points(_chat("team-coder-high")), [_mark(0), _mark(3)])
            self.assertIsNone(await self._points(_chat("team-writer")))

    async def test_other_models_and_routes_are_left_alone(self) -> None:
        for model in ("gemini-4-hydrogen", "gpt-6.2-sol", "grok-4.7"):
            with self.subTest(model=model):
                self.assertIsNone(await self._points(_chat(model)))
        for url, call_type in (
            ("https://gw.example.com/v1/messages", "anthropic_messages"),
            ("https://gw.example.com/v1beta/models/claude-opus-5-6:generateContent", "agenerate_content"),
            ("https://gw.example.com/v1/responses", "aresponses"),
            ("", "anthropic_messages"),
            ("", "completion"),
        ):
            with self.subTest(url=url, call_type=call_type):
                data = _chat(proxy_server_request={"url": url, "headers": {}})
                self.assertIsNone(await self._points(data, call_type))
        contents = {
            "model": "claude-opus-5-6",
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
            "proxy_server_request": {"url": "https://gw.example.com/v1beta/models/claude-opus-5-6:generateContent"},
        }
        self.assertIsNone(await self._points(contents, "agenerate_content"))

    async def test_marks_of_the_caller_are_respected(self) -> None:
        mark = {"cache_control": {"type": "ephemeral"}}

        def _on_message(data: Dict[str, Any]) -> None:
            data["messages"][1].update(mark)

        def _on_part(data: Dict[str, Any]) -> None:
            data["messages"][1]["content"] = [{"type": "text", "text": "hi", **mark}]

        def _on_tool_call(data: Dict[str, Any]) -> None:
            data["messages"][2]["tool_calls"][0].update(mark)

        def _on_tool(data: Dict[str, Any]) -> None:
            data["tools"][0].update(mark)

        def _on_function(data: Dict[str, Any]) -> None:
            data["tools"][0]["function"].update(mark)

        def _on_request(data: Dict[str, Any]) -> None:
            data.update(mark)

        for place in (_on_message, _on_part, _on_tool_call, _on_tool, _on_function, _on_request):
            with self.subTest(place=place.__name__):
                data = _chat()
                place(data)
                self.assertIsNone(await self._points(data))

        own_points = [{"location": "message", "role": "system"}]
        data = _chat(cache_control_injection_points=list(own_points))
        self.assertEqual(await self._points(data), own_points)

    async def test_scanning_and_counting_see_the_same_request(self) -> None:
        data = _chat()
        before = copy.deepcopy({key: data[key] for key in ("messages", "tools")})
        budget = callbacks.HierarchicalBudgetCallback()
        size_before = budget._measure_prompt_payload_bytes(data)
        await self._points(data)
        self.assertEqual({key: data[key] for key in ("messages", "tools")}, before)
        self.assertEqual(budget._measure_prompt_payload_bytes(data), size_before)

    async def test_the_marks_are_dropped_when_another_model_answers(self) -> None:
        data = await self.compat.async_pre_call_hook(self.user, None, _chat(), "acompletion")
        points = data["cache_control_injection_points"]
        # LiteLLM's router calls the hook with the request and the model of the chosen deployment.
        for target, kept in (
            ("vertex_ai/claude-opus-5-6", points),
            ("vertex_ai/gemini-4-hydrogen", None),
            ("openai/gpt-6.2-sol", None),
        ):
            with self.subTest(target=target):
                metadata = {**data["metadata"], "model_group": "claude-opus-5-6"}
                kwargs = {**data, "model": target, "metadata": metadata}
                adapted = await self.compat.async_pre_call_deployment_hook(kwargs, "acompletion")
                sent = kwargs if adapted is None else adapted
                self.assertEqual(sent.get("cache_control_injection_points"), kept)
                self.assertEqual(sent["messages"], data["messages"])
                self.assertEqual(kwargs["cache_control_injection_points"], points)

        gemini_group = {**data, "model": "vertex_ai/gemini-4-hydrogen"}
        gemini_group["metadata"] = {**data["metadata"], "model_group": "gemini-4-hydrogen"}
        adapted = await self.compat.async_pre_call_deployment_hook(gemini_group, "acompletion")
        self.assertNotIn("cache_control_injection_points", adapted)

    async def test_marks_that_the_caller_asked_for_are_not_dropped(self) -> None:
        own_points = [{"location": "message", "role": "system"}]
        data = await self.compat.async_pre_call_hook(
            self.user,
            None,
            _chat(
                "gemini-4-hydrogen",
                cache_control_injection_points=list(own_points),
                metadata={"_agy_cache_points": 1},
            ),
            "acompletion",
        )
        self.assertNotIn("_agy_cache_points", data["metadata"])
        kwargs = {**data, "model": "vertex_ai/gemini-4-hydrogen"}
        adapted = await self.compat.async_pre_call_deployment_hook(kwargs, "acompletion")
        self.assertEqual((adapted or kwargs)["cache_control_injection_points"], own_points)


class ClaudeCacheCostTests(unittest.IsolatedAsyncioTestCase):
    """The two usage blocks come from the live gateway: the first call writes the cache, the second reads it."""

    WRITE = {
        "completion_tokens": 48,
        "prompt_tokens": 9497,
        "prompt_tokens_details": {
            "cached_tokens": 0,
            "text_tokens": 258,
            "cache_write_tokens": 9239,
            "cache_creation_tokens": 9239,
        },
        "cache_creation_input_tokens": 9239,
        "cache_read_input_tokens": 0,
    }
    READ = {
        "completion_tokens": 65,
        "prompt_tokens": 9497,
        "prompt_tokens_details": {"cached_tokens": 9239, "text_tokens": 258},
        "cache_creation_input_tokens": 0,
        "cache_read_input_tokens": 9239,
    }

    async def _settle(self, usage: Dict[str, Any], *, streamed: bool) -> List[str]:
        redis = _af_tests._StrictFakeRedis(
            hashes={
                "agy:model:claude-opus-5-6": {
                    "enabled": "true",
                    "input_usd_per_1m": "4",
                    "output_usd_per_1m": "20",
                    "cached_input_usd_per_1m": "0.2",
                    "cache_creation_input_usd_per_1m": "5",
                    "thinking_output_usd_per_1m": "20",
                }
            }
        )
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        user = _af_tests._make_dpop_user()
        data = await budget.async_pre_call_hook(user, None, _chat(), "acompletion")
        response: Any = {"model": "claude-opus-5-6", "usage": usage}
        if streamed:

            async def _source() -> Any:
                yield {"choices": [{"index": 0, "delta": {"content": "README.md"}, "finish_reason": None}]}
                yield {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
                yield {"choices": [], "usage": usage}

            async for _ in budget.async_post_call_streaming_iterator_hook(user, _source(), data):
                pass
            response = None
        await budget.async_log_success_event(data, response, 0.0, 1.0)
        settled = [call["argv"] for call in redis.eval_calls if call["argv"][0] == "SETTLE"]
        self.assertEqual(len(settled), 1)
        return settled[0]

    async def test_cache_writes_and_reads_are_charged_at_their_own_price(self) -> None:
        for name, usage, micro_usd in (("write", self.WRITE, 48_187), ("read", self.READ, 4_180)):
            for streamed in (False, True):
                with self.subTest(usage=name, streamed=streamed):
                    settled = await self._settle(usage, streamed=streamed)
                    self.assertEqual(int(settled[2]), micro_usd)
        self.assertEqual((round(48_187 / 1e6, 4), round(4_180 / 1e6, 4)), (0.0482, 0.0042))
        # Verify SETTLE does not double-count cached tokens for the minute limit (argv[10]).
        redis_tpm = _af_tests._StrictFakeRedis(
            hashes={
                "agy:model:claude-opus-5-6": {
                    "enabled": "true",
                    "input_usd_per_1m": "4",
                    "output_usd_per_1m": "20",
                    "cached_input_usd_per_1m": "0.2",
                    "cache_creation_input_usd_per_1m": "5",
                    "thinking_output_usd_per_1m": "20",
                },
                "agy:policy:user:u-alice": {"limit_micro_usd": "100000000", "tpm_limit": "100000"},
            }
        )
        budget_tpm = callbacks.HierarchicalBudgetCallback()
        budget_tpm._redis = redis_tpm
        budget_tpm._lua_sha = "sha-test"
        user_tpm = _af_tests._make_dpop_user()
        data_tpm = await budget_tpm.async_pre_call_hook(user_tpm, None, _chat(), "acompletion")
        ctx_tpm = budget_tpm._resolve_trusted_ctx(data_tpm)
        ctx_tpm["tpm_minute_bucket"] = "202612310615"
        ctx_tpm["est_tokens"] = 100
        await budget_tpm.async_log_success_event(data_tpm, {"model": "claude-opus-5-6", "usage": self.READ}, 0.0, 1.0)
        settled_tpm = [c["argv"] for c in redis_tpm.eval_calls if c["argv"][0] == "SETTLE"][0]
        self.assertEqual(int(settled_tpm[10]), (9497 + 65) - 100)

    def test_the_minute_limit_counts_every_token_once(self) -> None:
        for usage, total in (
            (self.WRITE, 9497 + 48),
            (self.READ, 9497 + 65),
            ({**self.READ, "completion_tokens_details": {"reasoning_tokens": 40}}, 9497 + 65),
            (
                {"input_tokens": 258, "output_tokens": 48, "cache_creation_input_tokens": 9239},
                9497 + 48,
            ),
            (
                {"input_tokens": 258, "output_tokens": 65, "cache_read_input_tokens": 9239},
                9497 + 65,
            ),
        ):
            with self.subTest(usage=usage):
                info = callbacks.HierarchicalBudgetCallback._extract_usage_details({"usage": usage})
                self.assertEqual(
                    callbacks._total_tokens_for_tpm(
                        info["input_tokens"],
                        info["output_tokens"],
                        info["cached_tokens"],
                        info["thinking_tokens"],
                        info["cache_creation_tokens"],
                        info["usage_format"],
                    ),
                    total,
                )
        self.assertEqual(callbacks._total_tokens_for_tpm(100, 20, 60, 5, 0, "genai"), 125)


# ---------------------------------------------------------------------------
# 7. A used-up budget
# ---------------------------------------------------------------------------
class UsedUpBudgetTests(unittest.IsolatedAsyncioTestCase):
    NOW = dt.datetime(2026, 12, 31, 5, 0, tzinfo=dt.timezone.utc)

    async def _blocked(
        self, scope: str, snapshot: str = "", *, url: str = CHAT_URL, call_type: str = "acompletion"
    ) -> Any:
        _, month = callbacks._current_period_keys(dt.datetime.now(dt.timezone.utc), dt.timezone.utc, 1)
        redis = _af_tests._StrictFakeRedis(
            check_result=["BLOCK", scope, 100, "", *([snapshot] if snapshot else [])],
            hashes={
                "agy:policy:team:team-platform": {"limit_micro_usd": "1500000000"},
                "agy:policy:bu:bu-eng": {"limit_micro_usd": "0"},
            },
            kv={f"agy:spend:team_monthly:team-platform:{month}": "1500250000"},
        )
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        budget._portal_url = "https://ai.corp.example"
        data = _chat(proxy_server_request={"url": url, "headers": {}})
        with self.assertRaises(HTTPException) as caught:
            await budget.async_pre_call_hook(_af_tests._make_dpop_user(), None, data, call_type)
        return caught.exception

    async def test_a_developer_reads_what_is_used_up_and_when_it_resets(self) -> None:
        reset = r" It resets on [A-Z][a-z]+ \d{1,2} at 00:00 \(UTC\)\."
        for scope, snapshot, text in (
            (
                "user_daily",
                "1000000|200000000|0|25000000|25000000|0",
                r"You have used your \$25\.00 budget for today\." + reset,
            ),
            (
                "user_daily",
                "1000000|200000000|0|24970000|25000000|0",
                r"You have used \$24\.97 of your \$25\.00 budget for today, "
                r"and there is not enough left for this request\." + reset,
            ),
            ("user_monthly", "0|0|0|0|25000000|0", r"Your budget for this month is \$0\."),
            ("team_monthly", "", r"Your team has used its \$1,500\.00 budget for this month\." + reset),
            ("bu_monthly", "", r"Your business unit's budget for this month is \$0\."),
            ("org_monthly", "", r"Your company has used its budget for this month\." + reset),
        ):
            with self.subTest(scope=scope, snapshot=snapshot):
                blocked = await self._blocked(scope, snapshot)
                self.assertEqual(blocked.status_code, 429)
                self.assertRegex(blocked.detail, rf"^{text}$")
                headers = blocked.headers
                self.assertEqual(headers["X-AGY-Block-Category"], "budget")
                self.assertEqual(headers["X-AGY-Error-Code"], "BUDGET_EXCEEDED")
                self.assertEqual(headers["X-AGY-Triggered-Scope"], scope)
                self.assertEqual(
                    headers["X-AGY-Topup-Url"],
                    f"https://ai.corp.example/?mode=portal&action=topup&scope={scope}",
                )
                self.assertGreaterEqual(int(headers["Retry-After"]), 60)
                self.assertNotIn("http", blocked.detail)

    async def test_other_routes_keep_their_text(self) -> None:
        for url, call_type in (
            ("https://gw.example.com/v1beta/models/claude-opus-5-6:generateContent", "agenerate_content"),
            ("", "completion"),
        ):
            with self.subTest(url=url):
                blocked = await self._blocked("user_daily", url=url, call_type=call_type)
                self.assertIn("budget for today", blocked.detail)
                self.assertIn("request_id=", blocked.detail)
                self.assertIn("https://ai.corp.example/?mode=portal&action=topup", blocked.detail)
                self.assertNotIn("X-AGY-Topup-Url", blocked.headers)

        blocked_anth = await self._blocked(
            "user_daily",
            url="https://gw.example.com/v1/messages",
            call_type="anthropic_messages",
        )
        self.assertEqual(blocked_anth.status_code, 429)
        self.assertEqual(blocked_anth.detail["type"], "error")
        self.assertEqual(blocked_anth.detail["error"]["type"], "rate_limit_error")
        self.assertIn("budget for today", blocked_anth.detail["error"]["message"])
        self.assertEqual(blocked_anth.headers["X-AGY-Error-Code"], "BUDGET_EXCEEDED")

    def test_the_reset_time_is_the_one_the_company_uses(self) -> None:
        bangkok = callbacks._resolve_org_tz("Asia/Bangkok")
        new_york = callbacks._resolve_org_tz("America/New_York")
        for scope, tz, start_day, text in (
            ("user_daily", dt.timezone.utc, 1, "January 1 at 00:00 (UTC)."),
            ("user_daily", bangkok, 1, "January 1 at 00:00 (Asia/Bangkok time)."),
            ("team_monthly", bangkok, 15, "January 15 at 00:00 (Asia/Bangkok time)."),
            ("org_monthly", new_york, 1, "January 1 at 00:00 (America/New York time)."),
            ("org_monthly", callbacks._resolve_org_tz("not-a-zone"), 1, "January 1 at 00:00 (UTC)."),
        ):
            with self.subTest(scope=scope, tz=str(tz), start_day=start_day):
                reset = callbacks._next_budget_reset(scope, self.NOW, tz, start_day)
                described = callbacks._describe_used_up_budget(scope, 5.0, 5.0, reset)
                self.assertTrue(described.endswith(f"It resets on {text}"), described)
                self.assertEqual(
                    callbacks.HierarchicalBudgetCallback._compute_retry_after_seconds(
                        scope, self.NOW, tz, start_day
                    ),
                    int((reset - self.NOW).total_seconds()),
                )

        late_evening = dt.datetime(2026, 12, 31, 17, 30, tzinfo=dt.timezone.utc)
        self.assertEqual(
            callbacks._next_budget_reset("user_daily", late_evening, bangkok).isoformat(),
            "2027-01-02T00:00:00+07:00",
        )


if __name__ == "__main__":
    unittest.main()
