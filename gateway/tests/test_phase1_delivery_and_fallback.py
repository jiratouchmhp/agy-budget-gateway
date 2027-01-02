"""Phase 1 gateway tests: saved fallback models, alert delivery, and the SCIM relay.

The fallback tests copy how LiteLLM 1.114 calls the gateway, as seen by running the real proxy
from the deployed image: each fallback attempt gets a shallow copy of the request metadata, so
every attempt shares one gateway context, and a request that fails for good ends in
`async_post_call_failure_hook`.
"""

from __future__ import annotations

import asyncio
import gzip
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

import test_callbacks as _stubs  # noqa: E402,F401  (installs the fastapi and litellm stubs)

import callbacks  # noqa: E402
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402


# ---------------------------------------------------------------------------
# Shared test doubles
# ---------------------------------------------------------------------------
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
    """In-memory async Redis with the commands the gateway uses, plus a movable clock."""

    def __init__(self, hashes: Optional[Dict[str, Dict[str, str]]] = None) -> None:
        self.hashes = {k: dict(v) for k, v in (hashes or {}).items()}
        self.kv: Dict[str, str] = {}
        self.expires: Dict[str, float] = {}
        self.lists: Dict[str, List[str]] = {}
        self.evals: List[List[Any]] = []
        self.check_result: List[Any] = ["ALLOW", "", 10, ""]
        self.now = 1000.0

    def pipeline(self, transaction: bool = True) -> _FakePipeline:
        return _FakePipeline(self)

    def _expire_old(self) -> None:
        for key in [k for k, at in self.expires.items() if at <= self.now]:
            self.kv.pop(key, None)
            del self.expires[key]

    async def script_load(self, _src: str) -> str:
        return "sha"

    async def get(self, key: str) -> Optional[str]:
        self._expire_old()
        return self.kv.get(key)

    async def set(self, key: str, value: Any, ex: Optional[int] = None, nx: bool = False) -> bool:
        self._expire_old()
        if nx and key in self.kv:
            return False
        self.kv[key] = str(value)
        if ex is not None:
            self.expires[key] = self.now + ex
        return True

    async def incr(self, key: str) -> int:
        return await self.incrby(key, 1)

    async def incrby(self, key: str, amount: int) -> int:
        self._expire_old()
        self.kv[key] = str(int(self.kv.get(key, "0")) + int(amount))
        return int(self.kv[key])

    async def ttl(self, key: str) -> int:
        self._expire_old()
        if key not in self.kv:
            return -2
        return int(self.expires[key] - self.now) if key in self.expires else -1

    async def expire(self, key: str, seconds: int) -> int:
        self.expires[key] = self.now + seconds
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
        argv = list(args[numkeys:])
        self.evals.append(argv)
        return ["OK"] if argv[0] == "SETTLE" else list(self.check_result)

    @property
    def settled(self) -> List[int]:
        """Cost in micro-USD of every settlement, in order."""
        return [int(argv[2]) for argv in self.evals if argv[0] == "SETTLE"]


class _FakeUpstream:
    """Stands in for the HTTP client the relay uses to call the Control Plane."""

    is_closed = False

    def __init__(
        self,
        status: int = 200,
        body: bytes = b'{"ok":true}',
        headers: Optional[Dict[str, str]] = None,
    ) -> None:
        self.status = status
        self.body = body
        self.headers = {"content-type": "application/json", **(headers or {})}
        self.calls: List[SimpleNamespace] = []

    async def request(self, method: str, url: str, **kwargs: Any) -> SimpleNamespace:
        self.calls.append(SimpleNamespace(method=method, url=url, **kwargs))
        return SimpleNamespace(status_code=self.status, content=self.body, headers=self.headers)


def _relay_proxy(upstream: _FakeUpstream) -> otel_ingest.BrokerRelayProxy:
    proxy = otel_ingest.BrokerRelayProxy(
        http_client=upstream,
        base_url="https://control-plane.example.com",
        iam_audience="https://control-plane.example.com/*",
    )

    async def _own_credential(_base_url: str) -> str:
        return "gateway-own-credential"

    proxy.get_signed_iap_jwt = _own_credential  # type: ignore[method-assign]
    return proxy


# ---------------------------------------------------------------------------
# Saved fallback models
# ---------------------------------------------------------------------------
FIXED_FALLBACKS = [
    {"gemini-4-argon": ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"]},
    {"gemini-4-neon": ["gemini-4-hydrogen"]},
]


def _user(team_id: str = "team-a") -> SimpleNamespace:
    return SimpleNamespace(
        api_key="dpop:device",
        user_id="u-1",
        team_id=team_id,
        metadata={
            "org_id": "org-1",
            "bu_id": "bu-1",
            "team_id": team_id,
            "user_id": "u-1",
            "user_email": "dev@example.com",
            "auth_phase": "citizen_dpop",
        },
    )


def _saved(*model_ids: str) -> Dict[str, str]:
    return {"enabled": "true", "fallback_model_ids": json.dumps(model_ids)}


class _FakeBigQuery:
    def __init__(self) -> None:
        self.rows: List[Dict[str, Any]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        if table == "finops":
            self.rows.extend(rows)
        return []


class _GatewayTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.redis = _FakeRedis()
        self.bigquery = _FakeBigQuery()
        self.gateway = callbacks.HierarchicalBudgetCallback()
        self.gateway._redis, self.gateway._lua_sha = self.redis, "sha"
        self.gateway._bq_client, self.gateway._bq_finops_table = self.bigquery, "finops"
        self.gateway._config_cache_ttl_sec = 0.0
        proxy_server = types.ModuleType("litellm.proxy.proxy_server")
        proxy_server.llm_router = SimpleNamespace(  # type: ignore[attr-defined]
            settings=lambda: SimpleNamespace(fallbacks=FIXED_FALLBACKS)
        )
        patched = mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": proxy_server})
        patched.start()
        self.addCleanup(patched.stop)

    async def _ask(
        self,
        model: Optional[str] = "gemini-4-argon",
        *,
        team_id: str = "team-a",
        call_type: str = "agenerate_content",
        **body: Any,
    ) -> Dict[str, Any]:
        data = {"model": model, "metadata": {}, **body}
        return await self.gateway.async_pre_call_hook(_user(team_id), None, data, call_type)


class FallbackSelectionTests(_GatewayTestCase):
    def _seed_active(self, *model_ids: str) -> None:
        for mid in model_ids:
            self.redis.hashes.setdefault(f"agy:model:{mid}", {"enabled": "true"})

    async def test_saved_chain_replaces_the_fixed_list_and_keeps_its_order(self) -> None:
        self.redis.hashes["agy:model:gemini-4-argon"] = _saved("gemini-4-hydrogen", "gemini-4-carbon")
        self._seed_active("gemini-4-hydrogen", "gemini-4-carbon")
        for call_type in ("agenerate_content", "agenerate_content_stream", "acompletion"):
            with self.subTest(call_type=call_type):
                data = await self._ask(call_type=call_type)
                self.assertEqual(data["fallbacks"], ["gemini-4-hydrogen", "gemini-4-carbon"])
                self.assertNotIn("disable_fallbacks", data)

    async def test_duplicates_the_model_itself_and_blocked_models_are_left_out(self) -> None:
        self.redis.hashes.update(
            {
                "agy:model:gemini-4-argon": _saved(
                    "gemini-4-argon",
                    "gemini-4-carbon",
                    "gemini-4-neon",
                    "gemini-4-hydrogen",
                    "gemini-4-hydrogen",
                    "claude-haiku-5-5",
                ),
                "agy:model:gemini-4-carbon": {"enabled": "false"},
                "agy:model:gemini-4-neon": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": '["team-pilot"]',
                },
                "agy:model:gemini-4-hydrogen": {"enabled": "true"},
                "agy:model:claude-haiku-5-5": {"enabled": "true"},
            }
        )
        data = await self._ask()
        self.assertEqual(data["fallbacks"], ["gemini-4-hydrogen", "claude-haiku-5-5"])
        data = await self._ask(team_id="team-pilot")
        self.assertEqual(
            data["fallbacks"], ["gemini-4-neon", "gemini-4-hydrogen", "claude-haiku-5-5"]
        )

    async def test_every_scope_allowlist_applies_to_the_chain(self) -> None:
        chain = ("gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen")
        for scope in ("org:org-1", "bu:bu-1", "team:team-a", "user:u-1"):
            with self.subTest(scope=scope):
                self.redis.hashes = {
                    "agy:model:gemini-4-argon": _saved(*chain),
                    "agy:model:gemini-4-carbon": {"enabled": "true"},
                    "agy:model:gemini-4-neon": {"enabled": "true"},
                    "agy:model:gemini-4-hydrogen": {"enabled": "true"},
                    f"agy:policy:{scope}": {
                        "allowed_models_json": '["gemini-4-argon","gemini-4-neon"]'
                    },
                }
                self.assertEqual((await self._ask())["fallbacks"], ["gemini-4-neon"])

    async def test_fixed_list_applies_without_a_saved_chain_under_the_same_rules(self) -> None:
        self.redis.hashes["agy:model:gemini-4-argon"] = _saved()
        self._seed_active("gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen")
        data = await self._ask()
        self.assertEqual(
            data["fallbacks"], ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"]
        )
        self.redis.hashes["agy:policy:org:org-1"] = {
            "allowed_models_json": '["gemini-4-argon","gemini-4-hydrogen"]'
        }
        self.assertEqual((await self._ask())["fallbacks"], ["gemini-4-hydrogen"])

    async def test_fallbacks_are_off_when_no_allowed_model_remains(self) -> None:
        self.redis.hashes["agy:policy:org:org-1"] = {"allowed_models_json": '["gemini-4-argon"]'}
        for saved in (_saved(), _saved("gemini-4-carbon")):
            with self.subTest(saved=saved):
                self.redis.hashes["agy:model:gemini-4-argon"] = saved
                data = await self._ask()
                self.assertIs(data["disable_fallbacks"], True)
                self.assertNotIn("fallbacks", data)
        # A model the fixed list does not mention has no fallback either.
        self.redis.hashes.clear()
        self.assertIs((await self._ask("gemini-4-hydrogen"))["disable_fallbacks"], True)

    async def test_after_a_budget_downgrade_the_cheaper_models_chain_is_used(self) -> None:
        self.redis.check_result = ["DOWNGRADE", "user_monthly", 92, ""]
        self.redis.hashes.update(
            {
                "agy:model:gemini-4-argon": {
                    **_saved("gemini-4-carbon"),
                    "downgrade_target_model_id": "gemini-4-neon",
                },
                "agy:model:gemini-4-neon": _saved("claude-haiku-5-5"),
                "agy:model:claude-haiku-5-5": {"enabled": "true"},
            }
        )
        data = await self._ask()
        self.assertEqual((data["model"], data["fallbacks"]), ("gemini-4-neon", ["claude-haiku-5-5"]))

    async def test_a_fallback_may_not_exceed_the_cost_limit_for_one_request(self) -> None:
        self.redis.hashes["agy:model:gemini-4-hydrogen"] = _saved("gemini-4-argon", "gemini-4-neon")
        self._seed_active("gemini-4-argon", "gemini-4-neon")
        self.redis.hashes["agy:policy:team:team-a"] = {"max_cost_usd_per_request": "0.07"}
        # 4,096 output tokens cost $0.031 on hydrogen, $0.061 on neon and $0.082 on argon.
        data = await self._ask("gemini-4-hydrogen", generationConfig={"maxOutputTokens": 4096})
        self.assertEqual(data["fallbacks"], ["gemini-4-neon"])

    async def test_callers_cannot_choose_their_own_fallbacks(self) -> None:
        self.redis.hashes["agy:policy:org:org-1"] = {"allowed_models_json": '["gemini-4-hydrogen"]'}
        wanted = [{"gemini-4-hydrogen": ["gemini-4-argon"]}]
        lists = {
            "fallbacks": ["gemini-4-argon"],
            "context_window_fallbacks": wanted,
            "content_policy_fallbacks": wanted,
        }
        data = await self._ask(
            "gemini-4-hydrogen",
            **lists,
            router_settings_override={**lists, "timeout": 5},
        )
        self.assertIs(data["disable_fallbacks"], True)
        self.assertEqual(data["router_settings_override"], {"timeout": 5})
        self.assertNotIn("argon", json.dumps({k: v for k, v in data.items() if k != "metadata"}))

    async def test_fallbacks_are_off_while_policy_cannot_be_read(self) -> None:
        self.gateway._fail_open = True
        # Keep the 15s config cache warm so security controls (allowlist/MCP) verified on the
        # first request stay fresh while budget metering fails open after the circuit opens (GW-13).
        self.gateway._config_cache_ttl_sec = 15.0

        async def _down(*_args: Any) -> Any:
            raise ConnectionError("redis is down")

        self.redis.evalsha = _down  # type: ignore[method-assign]
        with self.assertLogs(callbacks.logger, level="ERROR"):
            first = await self._ask()
        self.assertTrue(self.gateway._is_redis_circuit_open())
        second = await self._ask()
        for data in (first, second):
            self.assertTrue(data["metadata"]["_agy_ctx"]["fail_open"])
            self.assertIs(data["disable_fallbacks"], True)

    async def test_fallbacks_are_off_when_a_model_cannot_be_looked_up(self) -> None:
        self.redis.hashes["agy:model:gemini-4-argon"] = _saved("gemini-4-hydrogen", "gemini-4-carbon")
        read = self.redis.hgetall

        async def _lose_redis(key: str) -> Dict[str, str]:
            if key == "agy:model:gemini-4-carbon":
                raise ConnectionError("redis is down")
            return await read(key)

        self.redis.hgetall = _lose_redis  # type: ignore[method-assign]
        self.assertIs((await self._ask())["disable_fallbacks"], True)

    async def test_routes_without_a_router_get_no_extra_keys_and_a_log_line(self) -> None:
        # Direct provider passthrough routes are rejected fail-closed in async_pre_call_hook (HTTP 403)
        with self.assertRaises(callbacks.HTTPException) as cm:
            await self._ask(None, call_type="pass_through_endpoint")
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("ENDPOINT_NOT_ALLOWED", str(cm.exception.detail))

        # Low-level _set_request_fallbacks still strips fallback keys and logs for non-router routes
        raw_data: Dict[str, Any] = {"fallbacks": ["gemini-4-hydrogen"], "metadata": {}}
        with mock.patch.object(callbacks, "_log_structured") as log:
            out = callbacks.HierarchicalBudgetCallback._set_request_fallbacks(
                raw_data, "pass_through_endpoint", ["gemini-4-hydrogen"]
            )
        self.assertEqual(out, [])
        self.assertEqual({"fallbacks", "disable_fallbacks"} & set(raw_data), set())
        self.assertEqual(log.call_args.args[1], "Fallback models are not used on this route")

    async def test_reentry_does_not_double_reserve_and_unrelated_exc_info_does_not_poison_precall(
        self,
    ) -> None:
        # Unrelated caught 429 in sys.exc_info() must NOT poison a fresh async_pre_call_hook call
        unrelated = RuntimeError("Unrelated 429")
        unrelated.status_code = 429  # type: ignore[attr-defined]
        try:
            raise unrelated
        except RuntimeError:
            first = await self._ask("gemini-4-carbon")
        self.assertEqual(len(self.redis.evals), 1)

        # Re-entering async_pre_call_hook on a request that already has _agy_ctx must NOT reserve twice
        second = await self.gateway.async_pre_call_hook(_user(), None, first, "agenerate_content")
        self.assertIs(second, first)
        self.assertEqual(len(self.redis.evals), 1)


class FallbackBillingTests(_GatewayTestCase):
    USAGE = {"promptTokenCount": 100_000, "candidatesTokenCount": 10_000}

    def setUp(self) -> None:
        super().setUp()
        # A live price that differs from the built-in one, to prove whose price is used.
        self.redis.hashes["agy:model:gemini-4-argon"] = _saved("gemini-4-neon")
        self.redis.hashes["agy:model:gemini-4-neon"] = {
            "enabled": "true",
            "input_usd_per_1m": "5",
            "output_usd_per_1m": "25",
        }

    async def _attempt_fails(self, data: Dict[str, Any], **metadata: Any) -> None:
        """LiteLLM reports the first failed attempt straight away, before it retries or falls back."""
        seen = {"model_group": data["model"], "attempted_retries": 0, "max_retries": 2, **metadata}
        await self.gateway.async_log_failure_event(
            {
                "litellm_params": {"metadata": {**data["metadata"], **seen}},
                "exception": SimpleNamespace(status_code=503),
            },
            None,
            0.0,
            1.0,
        )

    async def _answers(self, data: Dict[str, Any], model: str, response: Any, **metadata: Any) -> None:
        await self.gateway.async_log_success_event(
            {"litellm_params": {"metadata": {**data["metadata"], "model_group": model, **metadata}}},
            response,
            0.0,
            1.0,
        )

    async def test_row_and_charge_use_the_model_that_answered(self) -> None:
        for response in (
            {"usageMetadata": self.USAGE, "modelVersion": "gemini-4-neon"},
            {"usageMetadata": self.USAGE},  # Vertex may leave the model name out
            SimpleNamespace(
                model="gemini-4-neon",
                usage=SimpleNamespace(prompt_tokens=100_000, completion_tokens=10_000),
            ),
        ):
            with self.subTest(response=response):
                self.redis.evals.clear()
                self.bigquery.rows.clear()
                data = await self._ask()
                # Retries may be off, so the saved chain alone means more attempts are coming.
                await self._attempt_fails(data, max_retries=0)
                self.assertEqual((self.redis.settled, self.bigquery.rows), ([], []))
                await self._answers(data, "gemini-4-neon", response, attempted_fallbacks=1)

                # 100k x $5 + 10k x $25 per million = $0.75
                self.assertEqual(self.redis.settled, [750_000])
                self.assertEqual(len(self.bigquery.rows), 1)
                row = self.bigquery.rows[0]
                self.assertEqual(row["requested_model"], "gemini-4-argon")
                self.assertEqual(row["served_model"], "gemini-4-neon")
                self.assertEqual((row["http_status"], row["error_code"]), (200, None))
                self.assertAlmostEqual(row["estimated_usd"], 0.75)

    async def test_a_retry_that_succeeds_is_charged(self) -> None:
        self.redis.hashes["agy:policy:org:org-1"] = {"allowed_models_json": '["gemini-4-neon"]'}
        data = await self._ask("gemini-4-neon")
        self.assertIs(data["disable_fallbacks"], True)
        await self._attempt_fails(data)
        await self._answers(data, "gemini-4-neon", {"usageMetadata": self.USAGE}, attempted_retries=1)
        self.assertEqual(self.redis.settled, [750_000])
        self.assertEqual([r["http_status"] for r in self.bigquery.rows], [200])

    async def test_a_request_that_fails_for_good_is_recorded_once_at_no_cost(self) -> None:
        data = await self._ask()
        await self._attempt_fails(data)
        for _ in range(2):
            await self.gateway.async_post_call_failure_hook(
                request_data=data,
                original_exception=SimpleNamespace(status_code=429),
                user_api_key_dict=_user(),
            )
        self.assertEqual(self.redis.settled, [0])
        self.assertEqual(len(self.bigquery.rows), 1)
        row = self.bigquery.rows[0]
        self.assertEqual((row["http_status"], row["estimated_usd"]), (429, 0.0))
        self.assertEqual((row["requested_model"], row["served_model"]), ("gemini-4-argon",) * 2)

    async def test_a_caller_cannot_name_a_cheaper_model_as_the_one_that_answered(self) -> None:
        cheaper = {"model_group": "gemini-4-hydrogen"}
        data = await self._ask("gemini-4-neon", metadata=dict(cheaper), litellm_metadata=dict(cheaper))
        # On the Gemini routes LiteLLM adds its own fields to `litellm_metadata` only.
        logged = {"metadata": data["metadata"], "litellm_metadata": {"model_group": "gemini-4-neon"}}
        await self.gateway.async_log_success_event(
            {"litellm_params": logged}, {"usageMetadata": self.USAGE}, 0.0, 1.0
        )
        self.assertEqual(self.redis.settled, [750_000])
        self.assertEqual(self.bigquery.rows[0]["served_model"], "gemini-4-neon")

    async def test_a_key_over_its_own_limit_is_not_blamed_on_the_provider(self) -> None:
        own_limit = type("ProxyRateLimitError", (Exception,), {"status_code": 429})()
        await self.gateway.async_post_call_failure_hook(
            request_data=await self._ask(), original_exception=own_limit, user_api_key_dict=_user()
        )
        self.assertEqual([r["error_code"] for r in self.bigquery.rows], ["RATE_LIMIT_KEY"])

    async def test_a_failed_sign_in_cannot_write_rows_or_release_budget(self) -> None:
        # After a failed sign-in LiteLLM passes on the JSON body exactly as the caller sent it.
        genuine = (await self._ask())["metadata"]["_agy_ctx"]
        self.redis.evals.clear()
        await self.gateway.async_post_call_failure_hook(
            request_data={"metadata": {"_agy_ctx": json.loads(json.dumps(genuine))}},
            original_exception=SimpleNamespace(status_code=401),
            user_api_key_dict=SimpleNamespace(metadata={}),
        )
        self.assertEqual((self.redis.evals, self.bigquery.rows), ([], []))

    async def test_served_model_header_names_the_fallback_model(self) -> None:
        data = await self._ask()
        response = SimpleNamespace(
            _hidden_params={"additional_headers": {"x-litellm-model-group": "gemini-4-neon"}}
        )
        headers = await self.gateway.async_post_call_response_headers_hook(data, _user(), response)
        self.assertEqual(headers["X-AGY-Requested-Model"], "gemini-4-argon")
        self.assertEqual(headers["X-AGY-Served-Model"], "gemini-4-neon")

    async def test_a_stream_that_breaks_midway_is_recorded_and_explained(self) -> None:
        data = await self._ask(call_type="agenerate_content_stream")

        async def broken_stream() -> Any:
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"hel"}]}}]}\n\n'
            raise RuntimeError("connection lost")

        with self.assertRaises(RuntimeError) as err:
            async for _ in self.gateway.async_post_call_streaming_iterator_hook(
                _user(), broken_stream(), data
            ):
                pass
        with mock.patch.object(callbacks, "_log_structured") as log:
            await self.gateway.async_post_call_failure_hook(
                request_data=data, original_exception=err.exception, user_api_key_dict=_user()
            )
        self.assertEqual([r["http_status"] for r in self.bigquery.rows], [500])
        self.assertIn("no fallback model could take over", log.call_args.args[1])


class OtherVendorFallbackTests(unittest.IsolatedAsyncioTestCase):
    """Claude refuses details of a Gemini request that Gemini itself accepts."""

    TOOLS = [
        {
            "functionDeclarations": [
                {
                    "name": "read_file",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {"path": {"type": "STRING", "minLength": "1"}},
                    },
                }
            ]
        }
    ]

    async def _attempt(self, model: str, **request: Any) -> Any:
        return await callbacks.AntigravityCompatCallback().async_pre_call_deployment_hook(
            {"model": f"vertex_ai/{model}", "metadata": {"model_group": model}, **request},
            "agenerate_content",
        )

    @staticmethod
    def _call(call_id: str) -> Dict[str, Any]:
        return {"role": "assistant", "tool_calls": [{"id": call_id, "function": {"name": "f"}}]}

    async def test_tool_schemas_are_adapted_on_a_copy_for_other_vendors_only(self) -> None:
        self.assertIsNone(await self._attempt("gemini-4-neon", tools=self.TOOLS))
        sent = await self._attempt("claude-sonnet-5-5", tools=self.TOOLS)
        path = sent["tools"][0]["functionDeclarations"][0]["parameters"]["properties"]["path"]
        self.assertEqual(path, {"type": "string", "minLength": 1})
        original = self.TOOLS[0]["functionDeclarations"][0]["parameters"]["properties"]["path"]
        self.assertEqual(original, {"type": "STRING", "minLength": "1"})

    async def test_every_tool_call_gets_its_own_id_and_keeps_its_result(self) -> None:
        two_at_once = {"role": "assistant", "tool_calls": [{"id": "call_f"}, {"id": "call_f"}]}
        messages = [
            {"role": "user", "content": "hi"},
            self._call("call_f"),
            {"role": "tool", "tool_call_id": "call_f", "content": "first"},
            self._call("call_f"),  # stopped before the tool answered
            two_at_once,
            {"role": "tool", "tool_call_id": "call_f", "content": "third"},
            {"role": "tool", "tool_call_id": "call_f", "content": "fourth"},
            self._call("call_f-2"),  # a tool whose name looks like one of the new ids
            {"role": "tool", "tool_call_id": "call_f-2", "content": "fifth"},
        ]
        before = json.dumps(messages)
        sent = (await self._attempt("claude-sonnet-5-5", messages=messages))["messages"]
        self.assertEqual(json.dumps(messages), before)

        ids = [call["id"] for msg in sent for call in msg.get("tool_calls", [])]
        self.assertEqual(len(ids), 5)
        self.assertEqual(len(set(ids)), 5)
        answered = [(msg["content"], msg["tool_call_id"]) for msg in sent if msg["role"] == "tool"]
        self.assertEqual(
            answered,
            [("first", ids[0]), ("third", ids[2]), ("fourth", ids[3]), ("fifth", ids[4])],
        )


# ---------------------------------------------------------------------------
# Alerts: what the gateway publishes
# ---------------------------------------------------------------------------
class AlertPayloadTests(_GatewayTestCase):
    SLACK = "https://hooks.slack.com/services/T/B/X"
    TEAMS = "https://example.webhook.office.com/abc"

    def setUp(self) -> None:
        super().setUp()
        self.published: List[Dict[str, Any]] = []
        self.gateway._alerts_topic = "projects/demo/topics/alerts"
        self.gateway._pubsub_client = SimpleNamespace(
            publish=lambda _topic, data: self.published.append(json.loads(data))
        )

    async def _trigger(self, ops: Dict[str, str], webhook_status: Dict[str, Any]) -> None:
        """Cross a budget threshold and the hourly spend limit with one real request."""

        async def post(url: str, json: Any = None) -> SimpleNamespace:
            status = webhook_status[url]
            if isinstance(status, Exception):
                raise status
            return SimpleNamespace(status_code=status)

        self.gateway._webhook_client = SimpleNamespace(post=post, is_closed=False)
        self.redis.check_result = ["ALLOW", "", 72, "team_monthly:70:72"]
        self.redis.hashes["agy:ops:settings"] = {"runaway_hourly_usd_threshold": "0.01", **ops}
        data = await self._ask()
        await self.gateway.async_log_success_event(
            {"litellm_params": {"metadata": data["metadata"]}},
            {"usageMetadata": {"promptTokenCount": 100_000, "candidatesTokenCount": 10_000}},
            0.0,
            1.0,
        )
        await asyncio.gather(*self.gateway._bg_tasks)

    async def test_payloads_carry_the_stored_id_and_scope(self) -> None:
        await self._trigger({}, {})
        self.assertEqual(
            [p["event_type"] for p in self.published],
            ["BUDGET_THRESHOLD_CROSSED", "HOURLY_RUNAWAY_BURST"],
        )
        stored = [json.loads(x) for x in reversed(self.redis.lists["agy:alerts:recent"])]
        for payload, entry in zip(self.published, stored, strict=True):
            self.assertEqual(payload["alertId"], entry["alertId"])
            self.assertEqual(payload["scopeId"], entry["scopeId"])
            self.assertEqual(payload["scopeName"], entry["scopeName"])
            self.assertEqual(payload["deliveredChannels"], [])
        self.assertEqual([p["scopeId"] for p in self.published], ["team-a", "u-1"])

    async def test_only_channels_that_accepted_the_alert_are_named(self) -> None:
        ops = {"slack_webhook_url": self.SLACK, "teams_webhook_url": self.TEAMS}
        for statuses, expected in (
            ({self.SLACK: 200, self.TEAMS: 200}, ["slack", "teams"]),
            ({self.SLACK: 500, self.TEAMS: 200}, ["teams"]),
            ({self.SLACK: 200, self.TEAMS: TimeoutError()}, ["slack"]),
            ({self.SLACK: 404, self.TEAMS: 429}, []),
        ):
            with self.subTest(expected=expected):
                self.published.clear()
                self.redis.kv.clear()
                await self._trigger(ops, statuses)
                self.assertEqual([p["deliveredChannels"] for p in self.published], [expected] * 2)

    async def test_an_unsafe_webhook_is_never_reported_as_delivered(self) -> None:
        await self._trigger({"slack_webhook_url": "http://169.254.169.254/"}, {})
        self.assertEqual([p["deliveredChannels"] for p in self.published], [[], []])


# ---------------------------------------------------------------------------
# Alerts: the relay route Pub/Sub pushes to
# ---------------------------------------------------------------------------
class AlertRelayTests(unittest.IsolatedAsyncioTestCase):
    def _handler(self, upstream: _FakeUpstream, path: str = "/agy-broker/internal/alerts") -> Any:
        router = otel_ingest.build_broker_relay_router(proxy=_relay_proxy(upstream))
        return next(r.endpoint for r in router.routes if r.path == path and "POST" in r.methods)

    @staticmethod
    def _request(
        headers: Dict[str, str], body: bytes = b"{}", query: Optional[str] = None
    ) -> SimpleNamespace:
        async def _body() -> bytes:
            return body

        return SimpleNamespace(method="POST", headers=headers, body=_body, query_params=query)

    async def test_push_is_forwarded_with_the_callers_token_in_its_own_header(self) -> None:
        upstream = _FakeUpstream()
        push = b'{"message":{"data":"e30=","messageId":"1"}}'
        resp = await self._handler(upstream)(
            self._request(
                {"authorization": "Bearer pubsub.oidc.token", "content-type": "application/json"},
                push,
            )
        )
        self.assertEqual(resp.status_code, 200)
        call = upstream.calls[0]
        self.assertEqual(call.method, "POST")
        self.assertEqual(
            call.url, "https://control-plane.example.com/api/v1/internal/alerts/ingest"
        )
        self.assertEqual(call.content, push)
        self.assertEqual(call.headers["Authorization"], "Bearer gateway-own-credential")
        self.assertEqual(call.headers["X-AGY-Relayed-Bearer"], "pubsub.oidc.token")

    async def test_push_keeps_the_extra_token_in_its_address(self) -> None:
        # On a private network Cloud Run strips the signature from the bearer token, so Terraform
        # adds a second token to the address that Pub/Sub calls.
        upstream = _FakeUpstream()
        token = "Bearer header.payload.SIGNATURE_REMOVED_BY_GOOGLE"
        await self._handler(upstream)(self._request({"authorization": token}, query="token=abc"))
        self.assertTrue(upstream.calls[0].url.endswith("/api/v1/internal/alerts/ingest?token=abc"))

    async def test_push_without_a_bearer_token_is_refused_before_the_control_plane(self) -> None:
        upstream = _FakeUpstream()
        handler = self._handler(upstream)
        for headers in (
            {},
            {"authorization": ""},
            {"authorization": "Bearer "},
            {"authorization": "Basic dXNlcjpwYXNz"},
            {"authorization": "Bearer two words"},
            {"x-agy-relayed-bearer": "chosen-by-the-caller"},
        ):
            with self.subTest(headers=headers), self.assertRaises(otel_ingest.HTTPException) as err:
                await handler(self._request(headers))
            self.assertEqual(err.exception.status_code, 401)
        self.assertEqual(upstream.calls, [])

    async def test_upstream_status_comes_back_unchanged_so_pubsub_can_retry(self) -> None:
        for status in (200, 202, 204, 400, 401, 403, 409, 429, 500, 503):
            with self.subTest(status=status):
                resp = await self._handler(_FakeUpstream(status=status))(
                    self._request({"authorization": "Bearer t"})
                )
                self.assertEqual(resp.status_code, status)

    async def test_other_relay_routes_never_pass_on_a_relayed_bearer(self) -> None:
        upstream = _FakeUpstream()
        await self._handler(upstream, "/agy-broker/token")(
            self._request({"authorization": "Bearer abc", "x-agy-relayed-bearer": "forged"})
        )
        self.assertNotIn("X-AGY-Relayed-Bearer", upstream.calls[0].headers)

    async def test_relay_does_not_repeat_the_length_of_a_compressed_answer(self) -> None:
        # The Control Plane compresses JSON over 1 KB and the HTTP client unpacks it.
        plain = b'{"pad":"' + b"x" * 4000 + b'"}'
        headers = {"content-encoding": "br", "content-length": "57"}
        resp = await self._handler(_FakeUpstream(body=plain, headers=headers), "/agy-broker/token")(
            self._request({})
        )
        self.assertIn(resp.headers.get("content-length"), (None, str(len(plain))))


# ---------------------------------------------------------------------------
# SCIM relay
# ---------------------------------------------------------------------------
class ScimRelayTests(unittest.IsolatedAsyncioTestCase):
    CLIENT = "203.0.113.7"

    def setUp(self) -> None:
        self.redis = _FakeRedis()
        self.upstream = _FakeUpstream(headers={"content-type": "application/scim+json; charset=utf-8"})
        self.relay = otel_ingest.ScimRelay(
            proxy=_relay_proxy(self.upstream),
            counter=otel_ingest.RelayRateCounter(redis_client=self.redis),
        )
        env = mock.patch.dict(os.environ, {"SCIM_RELAY_ENABLED": "true"})
        env.start()
        self.addCleanup(env.stop)

    async def _send(
        self,
        method: str,
        path: str,
        *,
        query: bytes = b"",
        token: Optional[str] = "scim-token",
        forwarded_for: str = CLIENT,
        body: List[bytes] = [b""],
        app: Any = None,
    ) -> Tuple[int, Dict[str, str], bytes]:
        headers = [
            (b"host", b"gateway.example.com"),
            (b"content-type", b"application/scim+json"),
            (b"x-forwarded-for", forwarded_for.encode()),
        ]
        if token is not None:
            headers.append((b"authorization", f"Bearer {token}".encode()))
        chunks = list(body)
        sent: List[Dict[str, Any]] = []

        async def receive() -> Dict[str, Any]:
            chunk = chunks.pop(0)
            return {"type": "http.request", "body": chunk, "more_body": bool(chunks)}

        async def send(message: Dict[str, Any]) -> None:
            sent.append(message)

        scope = {
            "type": "http",
            "method": method,
            "path": path,
            "query_string": query,
            "headers": headers,
            "client": ("10.0.0.1", 1),
        }
        await (app or self.relay)(scope, receive, send)
        return (
            sent[0]["status"],
            {k.decode(): v.decode() for k, v in sent[0]["headers"]},
            b"".join(m.get("body", b"") for m in sent[1:]),
        )

    async def test_off_unless_enabled_and_litellms_own_scim_routes_stay_hidden(self) -> None:
        litellm_calls: List[str] = []

        async def litellm_app(scope: Any, _receive: Any, _send: Any) -> None:
            litellm_calls.append(scope["path"])

        app = otel_ingest._AdminUiLockdownASGI(litellm_app)
        paths = ("/scim/v2/Users", "/scim/v2/Groups/g1", "/scim", "//scim/v2/Users", "/SCIM/v2/Users")
        for value in ("", "false", "1", "yes"):
            with mock.patch.dict(os.environ, {"SCIM_RELAY_ENABLED": value}):
                for path in paths:
                    with self.subTest(value=value, path=path):
                        status, _, _ = await self._send("GET", path, app=app)
                        self.assertEqual(status, 404)
        with mock.patch.object(otel_ingest, "_default_scim_relay", self.relay):
            status, _, _ = await self._send("GET", "/scim/v2/Users", app=app)
        self.assertEqual(status, 200)
        self.assertEqual(litellm_calls, [])
        self.assertEqual(len(self.upstream.calls), 1)
        self.assertEqual(self.redis.kv.keys(), self.redis.expires.keys())

    async def test_supported_methods_reach_the_same_path(self) -> None:
        supported = [
            ("GET", "/scim/v2/ServiceProviderConfig"),
            ("GET", "/scim/v2/ResourceTypes"),
            ("GET", "/scim/v2/Schemas"),
            ("GET", "/scim/v2/Users"),
            ("POST", "/scim/v2/Users"),
            ("GET", "/scim/v2/Users/7d0f1c2e-1111-4222-8333-444455556666"),
            ("PUT", "/scim/v2/Users/u-1"),
            ("PATCH", "/scim/v2/Users/u-1"),
            ("DELETE", "/scim/v2/Users/u-1"),
            ("GET", "/scim/v2/Groups"),
            ("GET", "/scim/v2/Groups/team-platform"),
        ]
        for method, path in supported:
            with self.subTest(method=method, path=path):
                status, headers, _ = await self._send(method, path, body=[b'{"a":', b"1}"])
                self.assertEqual(status, 200)
                self.assertEqual(headers["content-type"], "application/scim+json")
                call = self.upstream.calls[-1]
                self.assertEqual(call.method, method)
                self.assertEqual(call.url, f"https://control-plane.example.com{path}")
                self.assertEqual(call.headers["Authorization"], "Bearer gateway-own-credential")
                self.assertEqual(call.headers["X-AGY-Relayed-Bearer"], "scim-token")
                self.assertEqual(call.headers["Content-Type"], "application/scim+json")
                self.assertEqual(call.headers["X-Forwarded-Host"], "gateway.example.com")
                self.assertEqual(call.content, None if method == "GET" else b'{"a":1}')

    async def test_unsupported_paths_and_methods_never_reach_the_control_plane(self) -> None:
        for method, path, expected in (
            ("GET", "/scim/v2", 404),
            ("GET", "/scim/v2/", 404),
            ("GET", "/scim/v1/Users", 404),
            ("GET", "/scim/v2/Bulk", 404),
            ("GET", "/scim/v2/users", 404),
            ("GET", "/scim/v2/Schemas/x", 404),
            ("DELETE", "/scim/v2/Users", 405),
            ("POST", "/scim/v2/Users/u-1", 405),
            ("POST", "/scim/v2/Groups", 405),
            ("PATCH", "/scim/v2/Groups/g-1", 405),
        ):
            with self.subTest(method=method, path=path):
                status, headers, body = await self._send(method, path)
                self.assertEqual(status, expected)
                self.assertEqual(headers["content-type"], "application/scim+json")
                self.assertEqual(json.loads(body)["status"], str(expected))
        self.assertEqual(self.upstream.calls, [])

    async def test_unsafe_ids_are_refused(self) -> None:
        # The server decodes a path once, so `%2e%2e` arrives as `..` and `%252e` as `%2e`.
        for item_id in ("", ".", "..", "...", "a/b", "../Groups", "%2e%2e", "%2F", "a b", "a?b", "a\\b", "ü", "x" * 129):
            with self.subTest(item_id=item_id):
                status, _, _ = await self._send("GET", f"/scim/v2/Users/{item_id}")
                self.assertEqual(status, 400)
        self.assertEqual(self.upstream.calls, [])

    async def test_query_string_is_kept_as_sent(self) -> None:
        query = b"filter=userName%20eq%20%22jane.doe%2Bdev%40example.com%22&startIndex=1&count=100"
        await self._send("GET", "/scim/v2/Users", query=query)
        self.assertEqual(
            self.upstream.calls[0].url,
            "https://control-plane.example.com/scim/v2/Users?" + query.decode(),
        )

    async def test_large_bodies_are_refused_while_they_arrive(self) -> None:
        chunk = b"x" * 65536
        status, _, body = await self._send("POST", "/scim/v2/Users", body=[chunk] * 5)
        self.assertEqual(status, 413)
        self.assertEqual(json.loads(body)["detail"], "The request is too large.")
        self.assertEqual(self.upstream.calls, [])

    async def test_response_length_matches_a_body_the_http_client_unpacked(self) -> None:
        plain = json.dumps({"Resources": [{"id": str(i)} for i in range(200)]}).encode()
        self.upstream.body = plain
        self.upstream.headers.update(
            {"content-encoding": "gzip", "content-length": str(len(gzip.compress(plain)))}
        )
        _, headers, body = await self._send("GET", "/scim/v2/Users")
        self.assertEqual(body, plain)
        self.assertEqual(headers["content-length"], str(len(plain)))

    async def test_created_user_keeps_its_location_and_delete_has_no_body(self) -> None:
        self.upstream.status = 201
        self.upstream.headers["location"] = "https://gateway.example.com/scim/v2/Users/u-1"
        status, headers, _ = await self._send("POST", "/scim/v2/Users", body=[b"{}"])
        self.assertEqual((status, headers["location"]), (201, self.upstream.headers["location"]))

        self.upstream.status, self.upstream.body, self.upstream.headers = 204, b"", {}
        status, headers, body = await self._send("DELETE", "/scim/v2/Users/u-1")
        self.assertEqual((status, body), (204, b""))
        self.assertNotIn("content-length", headers)

    async def test_requests_are_limited_per_address_per_minute(self) -> None:
        for _ in range(300):
            status, _, _ = await self._send("GET", "/scim/v2/Users")
            self.assertEqual(status, 200)
        status, headers, _ = await self._send("GET", "/scim/v2/Users")
        self.assertEqual(status, 429)
        self.assertEqual(headers["retry-after"], "60")
        self.assertEqual(len(self.upstream.calls), 300)

        status, _, _ = await self._send("GET", "/scim/v2/Users", forwarded_for="203.0.113.8")
        self.assertEqual(status, 200)
        self.redis.now += 61
        status, _, _ = await self._send("GET", "/scim/v2/Users")
        self.assertEqual(status, 200)

    async def test_twenty_failed_sign_ins_pause_an_address_for_five_minutes(self) -> None:
        self.upstream.status = 401
        for i in range(20):
            status, headers, _ = await self._send(
                "GET", "/scim/v2/Users", token="wrong" if i % 2 else None
            )
            self.assertEqual(status, 401)
        self.assertEqual(len(self.upstream.calls), 10)

        # Even the right token waits now, and the Control Plane is not called.
        self.upstream.status = 200
        status, headers, _ = await self._send("GET", "/scim/v2/Users")
        self.assertEqual((status, headers["retry-after"]), (429, "300"))
        self.assertEqual(len(self.upstream.calls), 10)

        self.redis.now += 301
        status, _, _ = await self._send("GET", "/scim/v2/Users")
        self.assertEqual(status, 200)

    async def test_forged_forwarded_entries_do_not_reset_the_limit(self) -> None:
        self.upstream.status = 401
        for i in range(20):
            await self._send(
                "GET", "/scim/v2/Users", forwarded_for=f"198.51.100.{i}, {self.CLIENT}, 10.0.0.9"
            )
        status, _, _ = await self._send(
            "GET", "/scim/v2/Users", forwarded_for=f"192.0.2.200, {self.CLIENT}"
        )
        self.assertEqual(status, 429)

    async def test_callers_behind_a_load_balancer_are_counted_apart(self) -> None:
        # Google's external load balancer adds its own public address after the caller's.
        self.upstream.status = 401
        balancer = "198.51.100.1"
        with mock.patch.dict(os.environ, {"TRUSTED_PROXY_CIDRS": f"{balancer}/32"}):
            for _ in range(20):
                await self._send(
                    "GET", "/scim/v2/Users", forwarded_for=f"{self.CLIENT}, {balancer}"
                )
            statuses = [
                (await self._send("GET", "/scim/v2/Users", forwarded_for=f"{ip}, {balancer}"))[0]
                for ip in (self.CLIENT, "203.0.113.8")
            ]
        self.assertEqual(statuses, [429, 401])

    async def test_ipv6_callers_share_one_limit_per_network(self) -> None:
        self.upstream.status = 401
        for i in range(20):
            await self._send("GET", "/scim/v2/Users", forwarded_for=f"2001:db8:1:2::{i:x}")
        status, _, _ = await self._send("GET", "/scim/v2/Users", forwarded_for="2001:db8:1:2:ffff::1")
        self.assertEqual(status, 429)
        status, _, _ = await self._send("GET", "/scim/v2/Users", forwarded_for="2001:db8:1:3::1")
        self.assertEqual(status, 401)

    async def test_limits_still_hold_while_redis_is_down(self) -> None:
        class _DownRedis:
            attempts = 0

            def pipeline(self, transaction: bool = True) -> Any:
                _DownRedis.attempts += 1
                raise ConnectionError("redis is down")

        self.relay._counter = otel_ingest.RelayRateCounter(redis_client=_DownRedis())
        self.upstream.status = 401
        with self.assertLogs(otel_ingest.logger, level="WARNING"):
            for _ in range(20):
                status, _, _ = await self._send("GET", "/scim/v2/Users")
                self.assertEqual(status, 401)
            status, _, _ = await self._send("GET", "/scim/v2/Users")
        self.assertEqual(status, 429)
        self.assertEqual(_DownRedis.attempts, 1)

    async def test_local_counters_do_not_grow_without_bound(self) -> None:
        counter = otel_ingest.RelayRateCounter(redis_client=None)
        for i in range(otel_ingest.MAX_LOCAL_RATE_COUNTERS + 500):
            counter._count_locally(f"req:{i}", 60, True)
        self.assertLessEqual(len(counter._local), otel_ingest.MAX_LOCAL_RATE_COUNTERS)
        count, _ = counter._count_locally(f"req:{otel_ingest.MAX_LOCAL_RATE_COUNTERS + 499}", 60, True)
        self.assertEqual(count, 2)

    async def test_iap_refusing_the_gateway_is_not_shown_as_a_bad_token(self) -> None:
        self.upstream.status = 401
        self.upstream.headers["x-goog-iap-generated-response"] = "true"
        with self.assertLogs(otel_ingest.logger, level="ERROR"):
            status, headers, body = await self._send("GET", "/scim/v2/Users")
        self.assertEqual(status, 502)
        self.assertNotIn("x-goog-iap-generated-response", headers)
        self.assertEqual([k for k in self.redis.kv if ":fail:" in k], [])

    async def test_messages_a_caller_sees_hold_no_internal_names(self) -> None:
        self.relay._proxy = otel_ingest.BrokerRelayProxy(http_client=self.upstream, base_url="")
        with self.assertLogs(otel_ingest.logger, level="WARNING"):
            status, _, body = await self._send("GET", "/scim/v2/Users")
        self.assertEqual(status, 502)
        self.assertNotRegex(body.decode(), r"CONTROL_PLANE|Redis|relay|IAP")


if __name__ == "__main__":
    unittest.main()
