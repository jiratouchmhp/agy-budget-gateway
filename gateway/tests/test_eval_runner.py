"""Gateway side of the evaluation runner: its keys, its relay routes, and the effort on usage rows."""

from __future__ import annotations

import ast
import datetime as dt
import hashlib
import json
import os
import pathlib
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402
import otel_ingest  # noqa: E402
from tests.test_phase1_delivery_and_fallback import _FakeUpstream, _relay_proxy  # noqa: E402

LUA_SOURCE = (GATEWAY_DIR / "redis_budget.lua").read_text(encoding="utf-8")
EVAL_SURFACE = "ops-eval-runner"
PREFLIGHT_SURFACE = "ops-model-preflight"
RUN_TOKEN = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE"


class _LuaRedis:
    """Async Redis double that runs the real budget script."""

    def __init__(self) -> None:
        self.vm = _cb_tests._InMemoryRedisLuaVM()
        self.vm.kv["agy:bootstrap:policies_ready"] = "1"
        self.vm.kv["agy:user_id:u-alice"] = json.dumps({
            "user_id": "u-alice",
            "org_id": "org-acme",
            "bu_id": "bu-home",
            "team_id": "team-home",
            "user_email": "alice@corp.example",
            "status": "active",
        })
        big = {"limit_micro_usd": "1000000000"}
        for scope in ("org:org-acme", "bu:bu-eng", "bu:bu-home", "team:team-eng", "team:team-home"):
            self.vm.hashes[f"agy:policy:{scope}"] = dict(big)
        self.vm.hashes["agy:policy:user:u-alice"] = dict(big)

    async def script_load(self, _script: str) -> str:
        return "sha"

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> Any:
        return self.vm.eval_script(LUA_SOURCE, list(args[:numkeys]), list(args[numkeys:]))

    async def get(self, key: str) -> Optional[str]:
        return self.vm.kv.get(key)

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.vm.hashes.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.vm.hashes.get(key, {}))

    async def incrby(self, key: str, amount: int) -> int:
        self.vm.kv[key] = str(int(self.vm.kv.get(key, "0")) + amount)
        return int(self.vm.kv[key])

    async def expire(self, _key: str, _seconds: int) -> int:
        return 1

    def usage_keys(self) -> List[str]:
        """Every key that holds spend, a reservation, or a rate count."""
        return sorted(
            key
            for store in (self.vm.kv, self.vm.hashes, self.vm.zsets)
            for key in store
            if key.startswith(("agy:spend:", "agy:inflight:", "agy:rl:", "agy:hourly:"))
        )

    def spend(self) -> Dict[str, int]:
        return {
            key.split(":")[2]: int(value)
            for key, value in self.vm.kv.items()
            if key.startswith("agy:spend:")
        }


class _BigQuery:
    """Refuses a whole row that has an unknown field, like the real streaming insert."""

    def __init__(self, missing: tuple = ()) -> None:
        self.missing = set(missing)
        self.rows: List[Dict[str, Any]] = []
        self.attempts = 0

    def insert_rows_json(self, _table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.attempts += 1
        unknown = sorted(self.missing & set(rows[0]))
        if unknown:
            return [{
                "index": 0,
                "errors": [{
                    "reason": "invalid",
                    "location": unknown[0],
                    "debugInfo": "",
                    "message": f"no such field: {unknown[0]}.",
                }],
            }]
        self.rows.extend(dict(r) for r in rows)
        return []


def _key(auth_phase: str = "phase1_portal", api_key: str = "a" * 64, **meta: Any) -> SimpleNamespace:
    return SimpleNamespace(
        api_key=api_key,
        user_id="u-alice",
        team_id="team-eng",
        metadata={
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-eng",
            "user_id": "u-alice",
            "user_email": "alice@corp.example",
            "auth_phase": auth_phase,
            **meta,
        },
    )


def _request(level: Optional[str] = None, headers: Optional[Dict[str, str]] = None, **extra: Any) -> Dict[str, Any]:
    data: Dict[str, Any] = {
        "model": "gemini-4-neon",
        "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
        "proxy_server_request": {
            "url": "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
            "headers": headers or {},
        },
        "metadata": {},
        **extra,
    }
    if level is not None:
        data["generationConfig"] = {"thinkingConfig": {"thinkingLevel": level}}
    return data


def _gateway(redis: Any, bq: Optional[_BigQuery] = None) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = redis
    cb._lua_sha = "sha"
    cb._bq_client = bq
    cb._bq_finops_table = "demo.ag_finops.inference_usage_events" if bq else ""
    cb._bq_tool_usage_table = ""
    cb._bq_soc_table = ""
    cb._settle_retry_base_delay_sec = 0.0
    return cb


USAGE = {
    "usageMetadata": {
        "promptTokenCount": 1000,
        "candidatesTokenCount": 500,
        "thoughtsTokenCount": 200,
        "totalTokenCount": 1700,
    },
    "modelVersion": "gemini-4-neon",
}


async def _pre(cb: Any, key: Any, data: Dict[str, Any]) -> Dict[str, Any]:
    return await cb.async_pre_call_hook(key, None, data, "agenerate_content_stream")


async def _succeed(cb: Any, data: Dict[str, Any]) -> None:
    now = dt.datetime.now(dt.timezone.utc)
    await cb.async_log_success_event(data, USAGE, now, now)


class ClientSurfaceTests(unittest.TestCase):
    CLAIM = {"X-AGY-Client-Surface": EVAL_SURFACE}

    def test_a_normal_key_cannot_use_the_evaluation_label(self) -> None:
        for phase in ("", "phase1_portal", "phase2_broker", "mtls_cert", "citizen_dpop", "ci_workload"):
            for claim in (EVAL_SURFACE, "OPS-Eval-Runner", "ops eval runner"):
                with self.subTest(phase=phase, claim=claim):
                    data = _request(headers={"X-AGY-Client-Surface": claim})
                    self.assertEqual(callbacks._extract_client_surface(data, _key(phase)), "api")

    def test_a_normal_key_cannot_use_the_model_check_label(self) -> None:
        claim = _request(headers={"X-AGY-Client-Surface": "OPS-Model-Preflight"})
        for phase in ("", "phase1_portal", "phase2_broker", "mtls_cert", "citizen_dpop", "ci_workload"):
            with self.subTest(phase=phase):
                self.assertEqual(callbacks._extract_client_surface(claim, _key(phase)), "api")
        self.assertEqual(callbacks._extract_client_surface(claim, _key("model_preflight")), PREFLIGHT_SURFACE)
        self.assertEqual(callbacks._extract_client_surface(claim, _key("eval_runner")), EVAL_SURFACE)
        other = _request(headers=self.CLAIM)
        self.assertEqual(callbacks._extract_client_surface(other, _key("model_preflight")), "api")

    def test_other_ways_to_claim_it_are_reset_too(self) -> None:
        self.assertEqual(callbacks._extract_client_surface(_request(headers=self.CLAIM)), "api")
        data = _request()
        data["metadata"] = {"client_surface": EVAL_SURFACE, "auth_phase": "eval_runner"}
        self.assertEqual(callbacks._extract_client_surface(data, _key()), "api")
        self.assertEqual(
            callbacks._extract_client_surface(_request(), _key(client_surface=EVAL_SURFACE)), "api"
        )
        headers = {**self.CLAIM, "X-AGY-Auth-Phase": "eval_runner"}
        self.assertEqual(callbacks._extract_client_surface(_request(headers=headers), _key()), "api")

    def test_an_evaluation_key_always_gets_the_label(self) -> None:
        for headers in ({}, {"X-AGY-Client-Surface": "vscode"}, {"User-Agent": "agy/2.0"}):
            with self.subTest(headers=headers):
                self.assertEqual(
                    callbacks._extract_client_surface(_request(headers=headers), _key("eval_runner")),
                    EVAL_SURFACE,
                )

    def test_the_master_key_keeps_the_label(self) -> None:
        data = _request(headers=self.CLAIM)
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "sk-master"}):
            hashed = hashlib.sha256(b"sk-master").hexdigest()
            for api_key in ("litellm_proxy_master_key", "sk-master", hashed):
                with self.subTest(api_key=api_key):
                    self.assertEqual(
                        callbacks._extract_client_surface(data, _key("", api_key)), EVAL_SURFACE
                    )
            self.assertEqual(callbacks._extract_client_surface(data, _key("", "sk-other")), "api")
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": ""}):
            self.assertEqual(callbacks._extract_client_surface(data, _key("", "")), "api")

    def test_other_labels_are_unchanged(self) -> None:
        data = _request(headers={"X-AGY-Client-Surface": "vscode"})
        self.assertEqual(callbacks._extract_client_surface(data, _key()), "vscode")

    def test_tool_telemetry_sent_by_clients_follows_the_same_rule(self) -> None:
        def surface(auth_method: str, attrs: Dict[str, str], header: Optional[str]) -> str:
            row = otel_ingest._build_otlp_base_row(
                attrs,
                {},
                event_ts="2026-01-01T00:00:00+00:00",
                trace_id=None,
                hierarchy=_key().metadata,
                auth_method=auth_method,
                header_repo=None,
                header_project=None,
                header_conv=None,
                header_wf=None,
                header_client_surface=header,
            )
            return str(row["client_surface"])

        self.assertEqual(surface("mtls_cert", {}, EVAL_SURFACE), "api")
        self.assertEqual(surface("mtls_cert", {"antigravity.surface": EVAL_SURFACE}, None), "api")
        self.assertEqual(surface("eval_runner", {}, EVAL_SURFACE), EVAL_SURFACE)
        self.assertEqual(surface("mtls_cert", {}, "vscode"), "vscode")
        for auth_method in ("phase1_portal", "phase2_broker", "mtls_cert", "eval_runner"):
            self.assertEqual(surface(auth_method, {}, PREFLIGHT_SURFACE), "api")
            self.assertEqual(surface(auth_method, {"antigravity.surface": PREFLIGHT_SURFACE}, None), "api")
        self.assertEqual(surface("model_preflight", {}, PREFLIGHT_SURFACE), PREFLIGHT_SURFACE)
        self.assertEqual(surface("ops_probe", {}, PREFLIGHT_SURFACE), PREFLIGHT_SURFACE)


class EvalKeyBudgetTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        try:
            self.redis = _LuaRedis()
        except RuntimeError as exc:
            self.skipTest(f"Lua is not available: {exc}")
        self.bq = _BigQuery()
        self.cb = _gateway(self.redis, self.bq)

    def _assert_no_reservations(self) -> None:
        self.assertEqual([k for k in self.redis.usage_keys() if k.startswith("agy:inflight:")], [])

    async def test_success_counts_for_team_bu_and_org_but_not_for_the_person(self) -> None:
        data = await _pre(self.cb, _key("eval_runner"), _request("HIGH"))
        reserved = {k.split(":")[2] for k in self.redis.usage_keys() if k.startswith("agy:inflight:")}
        self.assertEqual(reserved, {"team_monthly", "bu_monthly", "org_monthly"})

        await _succeed(self.cb, data)
        self._assert_no_reservations()
        spend = self.redis.spend()
        self.assertEqual(set(spend), {"team_monthly", "bu_monthly", "org_monthly"})
        self.assertEqual(len(set(spend.values())), 1)
        self.assertGreater(spend["org_monthly"], 0)
        self.assertFalse([k for k in self.redis.usage_keys() if "u-alice" in k])

        row = self.bq.rows[0]
        self.assertEqual(row["client_surface"], EVAL_SURFACE)
        self.assertEqual(row["auth_method"], "eval_runner")
        self.assertEqual(row["effort"], "high")
        # The person who started the run belongs to these today. An old key can still name others.
        self.assertEqual((row["bu_id"], row["team_id"]), ("bu-home", "team-home"))

    async def test_a_broker_key_still_counts_for_all_five_scopes(self) -> None:
        data = await _pre(self.cb, _key("phase2_broker"), _request())
        await _succeed(self.cb, data)
        self._assert_no_reservations()
        self.assertEqual(
            set(self.redis.spend()),
            {"user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly"},
        )
        self.assertTrue([k for k in self.redis.usage_keys() if k.startswith("agy:hourly:u-alice")])

    async def test_failure_and_client_disconnect_release_the_reservation(self) -> None:
        data = await _pre(self.cb, _key("eval_runner"), _request("LOW"))
        await self.cb.async_post_call_failure_hook(data, RuntimeError("boom"), _key("eval_runner"))
        self._assert_no_reservations()
        self.assertEqual(self.redis.spend(), {})

        data = await _pre(self.cb, _key("eval_runner"), _request("LOW"))

        async def _frames() -> Any:
            yield f"data: {json.dumps(USAGE)}\n\n".encode()
            yield b"data: {}\n\n"

        stream = self.cb.async_post_call_streaming_iterator_hook(_key("eval_runner"), _frames(), data)
        await stream.__anext__()
        await stream.aclose()
        self._assert_no_reservations()
        self.assertEqual(set(self.redis.spend()), {"team_monthly", "bu_monthly", "org_monthly"})
        self.assertEqual([r["http_status"] for r in self.bq.rows], [500, 499])
        self.assertEqual([r["effort"] for r in self.bq.rows], ["low", "low"])

    async def test_personal_limits_do_not_stop_an_evaluation(self) -> None:
        policy = self.redis.vm.hashes["agy:policy:user:u-alice"]
        policy.update({"limit_micro_usd": "0", "rpm_limit": "1", "tpm_limit": "1", "max_parallel_requests": "1"})
        self.redis.vm.hashes["agy:policy:user_daily:u-alice"] = {"limit_micro_usd": "0"}
        with self.assertRaises(HTTPException) as err:
            await _pre(self.cb, _key("phase2_broker"), _request())
        self.assertEqual(err.exception.status_code, 429)
        # More than one person's default of 12 at the same time.
        for _ in range(14):
            await _pre(self.cb, _key("eval_runner"), _request())
        self.assertFalse([k for k in self.redis.usage_keys() if "u-alice" in k])

    async def test_a_missing_personal_policy_does_not_stop_an_evaluation(self) -> None:
        del self.redis.vm.hashes["agy:policy:user:u-alice"]
        await _pre(self.cb, _key("eval_runner"), _request())
        with self.assertRaises(HTTPException) as err:
            await _pre(self.cb, _key("phase2_broker"), _request())
        self.assertEqual(err.exception.status_code, 503)

    async def test_team_bu_and_org_limits_still_apply(self) -> None:
        for scope, label in (
            ("team:team-home", "team_monthly"),
            ("bu:bu-home", "bu_monthly"),
            ("org:org-acme", "org_monthly"),
        ):
            with self.subTest(scope=scope):
                policy = self.redis.vm.hashes[f"agy:policy:{scope}"]
                saved = dict(policy)
                policy["limit_micro_usd"] = "0"
                with self.assertRaises(HTTPException) as err:
                    await _pre(self.cb, _key("eval_runner"), _request("MEDIUM"))
                self.assertEqual(err.exception.status_code, 429)
                self.assertEqual(err.exception.headers["X-AGY-Triggered-Scope"], label)
                self.assertEqual(self.bq.rows[-1]["effort"], "medium")
                self.redis.vm.hashes[f"agy:policy:{scope}"] = saved
        self._assert_no_reservations()

    async def test_token_reconciliation_leaves_personal_rate_counts_alone(self) -> None:
        self.redis.vm.hashes["agy:policy:org:org-acme"]["tpm_limit"] = "100000000"
        self.redis.vm.hashes["agy:policy:user:u-alice"]["tpm_limit"] = "100000000"
        data = await _pre(self.cb, _key("eval_runner"), _request())
        await _succeed(self.cb, data)
        rate_keys = [k for k in self.redis.usage_keys() if k.startswith("agy:rl:")]
        self.assertEqual({k.split(":")[3] for k in rate_keys}, {"org"})

    async def test_headers_have_no_personal_quota_and_name_the_model(self) -> None:
        data = await _pre(self.cb, _key("eval_runner"), _request("HIGH"))
        self.assertNotIn("maxOutputTokens", data["generationConfig"])
        headers = await self.cb.async_post_call_response_headers_hook(data, _key("eval_runner"), object())
        self.assertEqual(headers["X-AGY-Served-Model"], "gemini-4-neon")
        self.assertEqual(headers["X-AGY-Budget-Action"], "allowed")
        self.assertFalse([h for h in headers if h.startswith("X-AGY-User-")])

    async def test_a_downgrade_is_named_in_the_headers(self) -> None:
        data = await _pre(self.cb, _key("eval_runner"), _request())
        ctx = self.cb._resolve_trusted_ctx(data)
        ctx.update({"budget_action": "DOWNGRADE", "served_model": "gemini-4-hydrogen"})
        headers = await self.cb.async_post_call_response_headers_hook(data, _key("eval_runner"), None)
        self.assertEqual(headers["X-AGY-Budget-Action"], "downgraded")
        self.assertEqual(headers["X-AGY-Served-Model"], "gemini-4-hydrogen")

    async def test_a_person_who_lost_access_cannot_keep_using_the_key(self) -> None:
        self.redis.vm.kv["agy:revoked:user:u-alice"] = "1"
        with self.assertRaises(HTTPException) as err:
            await _pre(self.cb, _key("eval_runner"), _request())
        self.assertEqual(err.exception.status_code, 403)

    async def test_a_header_cannot_move_the_cost_to_another_team(self) -> None:
        data = await _pre(
            self.cb, _key("eval_runner"), _request(headers={"X-AGY-Team-Id": "team-other"})
        )
        self.assertEqual(self.cb._resolve_trusted_ctx(data)["team_id"], "team-home")


class EffortTests(unittest.IsolatedAsyncioTestCase):
    def test_resolution_order(self) -> None:
        def genai(model: str, **thinking: Any) -> Dict[str, Any]:
            return {"model": model, "generationConfig": {"thinkingConfig": thinking}}

        cases = [
            (genai("gemini-4-neon", thinkingLevel="XHIGH"), "xhigh"),
            (genai("gemini-4-neon-low", thinkingLevel="HIGH"), "high"),
            ({"model": "gemini-4-neon", "generation_config": {"thinking_config": {"thinking_level": "low"}}}, "low"),
            (genai("gemini-4-neon-medium"), "medium"),
            ({"model": "vertex_ai/claude-opus-5-5-max"}, "max"),
            ({"model": "gpt-5", "messages": [], "reasoning_effort": "high"}, "high"),
            ({"model": "gpt-5-low", "messages": [], "reasoning_effort": "high"}, "high"),
            ({"model": "gpt-5", "reasoning": {"effort": "medium"}}, "medium"),
            ({"model": "gpt-5-high", "reasoning_effort": "none"}, None),
            (genai("claude-opus-5-5", thinkingBudget=32768), "max"),
            (genai("grok-5", thinkingBudget=32768), "xhigh"),
            (genai("claude-opus-5-5", thinkingBudget=8192), "medium"),
            (genai("claude-opus-5-5", thinkingBudget=5000), None),
            (genai("gemini-4-neon", thinkingBudget=8192), None),
            (genai("gemini-4-neon", thinkingLevel="THINKING_LEVEL_UNSPECIFIED"), None),
            ({"model": "gemini-4-neon"}, None),
            ({}, None),
            (None, None),
        ]
        for data, expected in cases:
            with self.subTest(data=data):
                self.assertEqual(callbacks._resolve_request_effort(data), expected)

    def test_the_runner_reads_the_effort_the_same_way(self) -> None:
        # eval-runner/test/proxy.test.mjs checks the runner against the same file.
        cases = GATEWAY_DIR.parent / "eval-runner" / "test" / "effort_cases.json"
        for case in json.loads(cases.read_text(encoding="utf-8")):
            with self.subTest(case=case):
                data = {"model": case["model"], **case["body"]}
                self.assertEqual(callbacks._resolve_request_effort(data), case["effort"])

    async def _through_gateway(self, model: str, base: str, body: Dict[str, Any]) -> Dict[str, Any]:
        """Send a GenAI body through the path rewrite and the compatibility callback."""
        redis = SimpleNamespace(hashes={f"agy:model:{base}": {"enabled": "true"}})
        raw = json.dumps(body).encode()

        async def _receive() -> Dict[str, Any]:
            return {"type": "http.request", "body": raw, "more_body": False}

        scope = {
            "type": "http",
            "path": f"/v1beta/models/{model}:streamGenerateContent",
            "headers": [(b"authorization", b"Bearer sk-test-eval")],
        }
        scope, receive = await otel_ingest._rewrite_genai_effort_asgi_request(
            scope, _receive, redis_client=redis
        )
        data = json.loads((await receive())["body"])
        data["model"] = scope["path"].split("/models/")[1].split(":")[0]
        compat = callbacks.AntigravityCompatCallback(redis_client=redis)
        return await compat.async_pre_call_hook(_key(), None, data, "agenerate_content_stream")

    async def test_gemini_levels_pass_through_unchanged(self) -> None:
        for level in ("LOW", "MEDIUM", "HIGH", "XHIGH"):
            for model in ("gemini-4-neon", f"gemini-4-neon-{level.lower()}", "gemini-4-neon-low"):
                with self.subTest(level=level, model=model):
                    config = {"thinkingConfig": {"thinkingLevel": level, "includeThoughts": True}}
                    data = await self._through_gateway(
                        model,
                        "gemini-4-neon",
                        {"contents": [], "generationConfig": json.loads(json.dumps(config))},
                    )
                    self.assertEqual(data["generationConfig"], config)
                    self.assertEqual(data["model"], "gemini-4-neon")
                    self.assertEqual(callbacks._resolve_request_effort(data), level.lower())

    async def test_effort_survives_the_translation_for_other_providers(self) -> None:
        # `agy` sends Claude Max as the number 200 next to the model ID suffix.
        data = await self._through_gateway(
            "claude-opus-5-5-max",
            "claude-opus-5-5",
            {"contents": [], "generationConfig": {"thinkingConfig": {"thinkingLevel": 200}}},
        )
        self.assertEqual(callbacks._resolve_request_effort(data), "max")
        data = await self._through_gateway("claude-opus-5-5-low", "claude-opus-5-5", {"contents": []})
        self.assertEqual(callbacks._resolve_request_effort(data), "low")

        # Unauthenticated effort-suffixed GenAI POST fails closed with HTTP 401 (GW-04).
        async def _empty_receive() -> Dict[str, Any]:
            return {"type": "http.request", "body": b"{}", "more_body": False}

        unauth_scope = {
            "type": "http",
            "path": "/v1beta/models/gemini-4-neon-low:streamGenerateContent",
            "headers": [],
        }
        with self.assertRaises(HTTPException) as cm_unauth:
            await otel_ingest._rewrite_genai_effort_asgi_request(unauth_scope, _empty_receive)
        self.assertEqual(cm_unauth.exception.status_code, 401)

    async def test_streaming_keeps_the_usage_frame_and_records_the_effort(self) -> None:
        bq = _BigQuery()
        cb = _gateway(_cb_tests.FakeAsyncRedis(), bq)
        data = await _pre(cb, _key("eval_runner"), _request("XHIGH"))
        frame = f"data: {json.dumps(USAGE)}\r\n\r\n".encode()

        async def _frames() -> Any:
            yield frame

        got = [c async for c in cb.async_post_call_streaming_iterator_hook(_key("eval_runner"), _frames(), data)]
        self.assertEqual(got, [frame])
        now = dt.datetime.now(dt.timezone.utc)
        await cb.async_log_success_event(data, None, now, now)
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(bq.rows[0]["effort"], "xhigh")
        self.assertEqual(bq.rows[0]["thinking_tokens"], 200)

    async def test_fail_open_rows_have_the_effort(self) -> None:
        bq = _BigQuery()
        cb = _gateway(_cb_tests.FakeAsyncRedis(error=ConnectionError("down")), bq)
        cb._fail_open = True
        data = await _pre(cb, _key("eval_runner"), _request("LOW"))
        await _succeed(cb, data)
        self.assertEqual([r["effort"] for r in bq.rows], ["low"])

    async def test_model_armor_rows_have_the_effort_and_the_checked_label(self) -> None:
        bq = _BigQuery()
        cb = _gateway(_cb_tests.FakeAsyncRedis(), bq)
        armor = callbacks.NativeGenAIModelArmorCallback()
        data = _request("HIGH", {"X-AGY-Client-Surface": EVAL_SURFACE})
        with mock.patch.object(callbacks, "hierarchical_budget", cb):
            await armor._emit_blocked_audit(
                user_api_key_dict=_key(),
                data=data,
                stage="prompt",
                matched_filters=["rai"],
                sanitized_prompt=[],
            )
        self.assertEqual(bq.rows[0]["effort"], "high")
        self.assertEqual(bq.rows[0]["client_surface"], "api")

    def test_every_usage_row_is_written_with_an_effort(self) -> None:
        tree = ast.parse((GATEWAY_DIR / "callbacks.py").read_text(encoding="utf-8"))
        calls = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in ("_emit_finops_row", "_emit_policy_rejection_telemetry")
        ]
        self.assertGreater(len(calls), 20)
        self.assertEqual(
            [c.lineno for c in calls if "effort" not in {k.arg for k in c.keywords}], []
        )

    def test_local_relay_row_has_the_effort(self) -> None:
        cb = _gateway(None)
        with mock.patch.dict(os.environ, {"CONTROL_PLANE_INTERNAL_URL": "http://localhost:1"}), \
                mock.patch.object(cb, "_relay_local_telemetry_rows") as relay:
            _emit(cb, effort="medium")
        self.assertEqual(relay.call_args.kwargs["finops_events"][0]["effort"], "medium")


def _emit(cb: Any, effort: Optional[str] = "high") -> None:
    cb._emit_finops_row(
        request_id="r1",
        trace_id="t1",
        hierarchy=_key().metadata,
        requested_model="gemini-4-neon",
        served_model="gemini-4-neon",
        budget_action="ALLOW",
        triggered_scope="",
        tokens=(1, 0, 1, 0),
        cost_usd=0.01,
        latency_ms=1,
        http_status=200,
        effort=effort,
    )


class MissingEffortColumnTests(unittest.TestCase):
    def test_the_row_is_kept_and_the_answer_is_remembered(self) -> None:
        bq = _BigQuery(missing=("effort",))
        cb = _gateway(None, bq)
        clock = [1000.0]
        with mock.patch.object(callbacks.time, "monotonic", lambda: clock[0]), \
                mock.patch.object(callbacks.logger, "warning") as warning:
            _emit(cb)
            self.assertEqual((bq.attempts, len(bq.rows)), (2, 1))
            _emit(cb)
            self.assertEqual((bq.attempts, len(bq.rows)), (3, 2))
            clock[0] += 601
            _emit(cb)
            self.assertEqual((bq.attempts, len(bq.rows)), (5, 3))
            self.assertEqual(warning.call_count, 1)
            self.assertTrue(all("effort" not in r for r in bq.rows))

            bq.missing.clear()
            clock[0] += 601
            _emit(cb)
        self.assertEqual(bq.rows[-1]["effort"], "high")

    def test_other_insert_errors_are_not_retried(self) -> None:
        bq = _BigQuery(missing=("project_tag",))
        cb = _gateway(None, bq)
        with mock.patch.object(callbacks.logger, "warning") as warning:
            _emit(cb)
        self.assertEqual(bq.attempts, 1)
        warning.assert_called_once()
        self.assertEqual(cb._bq_effort_missing_until, 0.0)


class EvalRelayTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _handler(upstream: _FakeUpstream, action: str) -> Any:
        router = otel_ingest.build_broker_relay_router(proxy=_relay_proxy(upstream))
        path = f"/agy-broker/evals/{action}"
        return next(r.endpoint for r in router.routes if r.path == path and "POST" in r.methods)

    @staticmethod
    def _http(headers: Dict[str, str], body: bytes = b"{}") -> SimpleNamespace:
        async def _body() -> bytes:
            return body

        return SimpleNamespace(method="POST", headers=headers, body=_body, query_params=None)

    async def test_each_route_forwards_the_body_and_the_run_token(self) -> None:
        for action in ("claim", "heartbeat", "result"):
            with self.subTest(action=action):
                upstream = _FakeUpstream(body=b'{"wait":true}')
                resp = await self._handler(upstream, action)(self._http(
                    {
                        "x-agy-eval-run-token": RUN_TOKEN,
                        "content-type": "application/json",
                        "authorization": "Bearer sk-callers-key",
                        "x-agy-relay-secret": "chosen-by-the-caller",
                        "x-other": "1",
                    },
                    b'{"runId":"r"}',
                ))
                self.assertEqual((resp.status_code, getattr(resp, "body", None) or resp.content), (200, b'{"wait":true}'))
                call = upstream.calls[0]
                self.assertEqual(call.method, "POST")
                self.assertEqual(
                    call.url, f"https://control-plane.example.com/api/v1/evals/runner/{action}"
                )
                self.assertEqual(call.content, b'{"runId":"r"}')
                self.assertEqual(call.headers["X-AGY-Eval-Run-Token"], RUN_TOKEN)
                self.assertEqual(call.headers["Authorization"], "Bearer gateway-own-credential")
                self.assertNotIn("x-other", {k.lower() for k in call.headers})
                self.assertNotIn("chosen-by-the-caller", call.headers.values())
                self.assertTrue(otel_ingest.is_allowed_gateway_path(f"/agy-broker/evals/{action}"))

    async def test_a_missing_or_malformed_token_stops_at_the_gateway(self) -> None:
        upstream = _FakeUpstream()
        for headers in (
            {},
            {"x-agy-eval-run-token": ""},
            {"x-agy-eval-run-token": "short"},
            {"x-agy-eval-run-token": RUN_TOKEN + "\r\nX-Evil: 1"},
            {"x-agy-eval-run-token": "a" * 129},
        ):
            with self.subTest(headers=headers), self.assertRaises(otel_ingest.HTTPException) as err:
                await self._handler(upstream, "claim")(self._http(headers))
            self.assertEqual(err.exception.status_code, 401)
        self.assertEqual(upstream.calls, [])

    async def test_the_body_is_limited_to_two_mib(self) -> None:
        upstream = _FakeUpstream()
        headers = {"x-agy-eval-run-token": RUN_TOKEN}
        limit = 2 * 1024 * 1024
        await self._handler(upstream, "result")(self._http(headers, b"x" * limit))
        with self.assertRaises(otel_ingest.HTTPException) as err:
            await self._handler(upstream, "result")(self._http(headers, b"x" * (limit + 1)))
        self.assertEqual(err.exception.status_code, 413)
        self.assertEqual(len(upstream.calls), 1)

    async def test_other_relay_routes_never_pass_on_the_run_token(self) -> None:
        upstream = _FakeUpstream()
        router = otel_ingest.build_broker_relay_router(proxy=_relay_proxy(upstream))
        handler = next(r.endpoint for r in router.routes if r.path == "/agy-broker/token")
        await handler(self._http({"x-agy-eval-run-token": RUN_TOKEN}))
        self.assertNotIn(RUN_TOKEN, upstream.calls[0].headers.values())

    async def test_the_run_token_is_never_logged(self) -> None:
        class _Down(_FakeUpstream):
            async def request(self, method: str, url: str, **kwargs: Any) -> SimpleNamespace:
                raise ConnectionError("down")

        with self.assertLogs(otel_ingest.logger, "DEBUG") as logs, self.assertRaises(HTTPException):
            await self._handler(_Down(), "claim")(self._http({"x-agy-eval-run-token": RUN_TOKEN}))
        self.assertNotIn(RUN_TOKEN, "\n".join(logs.output))


if __name__ == "__main__":
    unittest.main()
