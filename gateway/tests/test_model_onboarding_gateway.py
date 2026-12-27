"""Comprehensive tests for Model Onboarding & Connection-Complete Gateway Hardening.

Covers:
1. Secret Manager runtime resolution in `async_pre_call_deployment_hook` (including Gemini
   external models), stripping untrusted client `agy_secret_ref` in `async_pre_call_hook`,
   custom `auth_header_name`/`auth_header_prefix`/`extra_headers`, and `invalidate_external_secret_cache`.
2. Exact-before-effort-strip Redis `agy:model:*` lookups (`o3-mini-high`, `claude-3-7-sonnet-thinking`),
   `lifecycle_status == "draft"` HTTP 403 `MODEL_DRAFT_NOT_ACTIVE`, fail-closed empty `pilot_team_ids`,
   3-tier `_resolve_live_downgrade_target` enforcement, and `long_context_multiplier` on cached tokens.
3. Master-key internal ops routes (`/agy-internal/model-probe`, `/agy-internal/secret-check`,
   `/agy-internal/cache-invalidate`), hardened SSRF guard (trailing dot, IPv4-mapped IPv6,
   DNS rebinding, opt-in private VPC + host allowlist), streaming probe, error classification,
   and multi-worker Redis pub/sub (`agy:router:sync`) convergence.
4. Filtered `GET /v1/models` and `GET /v1beta/models` in `_AdminUiLockdownASGI` (master-key
   pass-through on `/v1/models`, 401 unauthenticated, DPoP & virtual key caller filtering,
   router intersection, and zero draft/disabled/failed/unauthorized-pilot/probe leakage).
"""

from __future__ import annotations

import asyncio
import json
import os
import pathlib
import socket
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
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402


def _make_user_key(
    *,
    api_key: str = "dpop:dev-onboard",
    org_id: str = "org-acme",
    bu_id: str = "bu-eng",
    team_id: str = "team-platform",
    user_id: str = "u-alice",
    user_email: str = "alice@corp.internal",
    auth_phase: str = "citizen_dpop",
) -> Dict[str, Any]:
    return {
        "api_key": api_key,
        "user_id": user_id,
        "team_id": team_id,
        "metadata": {
            "org_id": org_id,
            "bu_id": bu_id,
            "team_id": team_id,
            "user_id": user_id,
            "user_email": user_email,
            "auth_phase": auth_phase,
        },
    }


class _FakePipeline:
    def __init__(self, redis_parent: "_OnboardingFakeRedis") -> None:
        self._parent = redis_parent
        self._ops: List[Tuple[str, Tuple[Any, ...]]] = []

    def hgetall(self, key: str) -> "_FakePipeline":
        self._ops.append(("hgetall", (key,)))
        return self

    def hget(self, key: str, field: str) -> "_FakePipeline":
        self._ops.append(("hget", (key, field)))
        return self

    async def execute(self) -> List[Any]:
        out: List[Any] = []
        for op, args in self._ops:
            if op == "hgetall":
                out.append(dict(self._parent.hashes.get(args[0], {})))
            elif op == "hget":
                out.append(self._parent.hashes.get(args[0], {}).get(args[1]))
        return out


class _OnboardingFakeRedis:
    def __init__(
        self,
        *,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        kv: Optional[Dict[str, str]] = None,
        check_result: Optional[List[Any]] = None,
    ) -> None:
        self.hashes: Dict[str, Dict[str, str]] = {k: dict(v) for k, v in (hashes or {}).items()}
        self.kv: Dict[str, str] = dict(kv or {})
        self.check_result = list(check_result or ["ALLOW", "", 10, ""])
        self.eval_calls: List[Dict[str, Any]] = []
        self.published: List[Tuple[str, str]] = []
        self.hgetall_keys: List[str] = []

    def pipeline(self, transaction: bool = False) -> _FakePipeline:
        return _FakePipeline(self)

    async def hgetall(self, key: str) -> Dict[str, str]:
        self.hgetall_keys.append(key)
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def get(self, key: str) -> Optional[str]:
        return self.kv.get(key)

    async def set(self, key: str, value: str, ex: Optional[int] = None, nx: bool = False) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = value
        return True

    async def publish(self, channel: str, message: str) -> int:
        self.published.append((channel, message))
        return 1

    async def scan_iter(self, match: str = "*"):
        prefix = match[:-1] if match.endswith("*") else match
        for key in list(self.hashes.keys()):
            if key.startswith(prefix):
                yield key

    async def script_load(self, _src: str) -> str:
        return "fake-sha"

    async def evalsha(self, _sha: str, numkeys: int, *args: Any) -> List[Any]:
        argv = list(args[numkeys:])
        self.eval_calls.append({"keys": list(args[:numkeys]), "argv": argv})
        if argv and argv[0] == "SETTLE":
            return ["OK"]
        return list(self.check_result)


class _FakeRequest:
    def __init__(
        self,
        *,
        method: str = "POST",
        path: str = "/agy-internal/model-probe",
        headers: Optional[Dict[str, str]] = None,
        body: bytes = b"",
        query_params: str = "",
    ) -> None:
        self.method = method
        self.path = path
        self.headers = dict(headers or {})
        self._body = body
        self.query_params = query_params

    async def body(self) -> bytes:
        return self._body


class _FakeBQClient:
    def __init__(self) -> None:
        self.rows: List[Dict[str, Any]] = []

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.rows.extend(rows)
        return []


def _make_budget_cb(redis_client: _OnboardingFakeRedis, bq: Optional[_FakeBQClient] = None) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = redis_client
    cb._lua_sha = "fake-sha"
    if bq is not None:
        cb._bq_client = bq
        cb._bq_finops_table = "demo.finops.usage_events"
    return cb


def _resp_status_and_json(resp: Any) -> Tuple[int, Dict[str, Any]]:
    if isinstance(resp, dict):
        return 200, resp
    status = int(getattr(resp, "status_code", 200))
    raw = getattr(resp, "body", None)
    if raw is None:
        raw = getattr(resp, "content", b"{}")
    if isinstance(raw, (bytes, bytearray)):
        return status, json.loads(raw.decode("utf-8"))
    return status, json.loads(str(raw))


async def _run_asgi(
    app: Any,
    *,
    method: str = "GET",
    path: str = "/v1/models",
    query_string: bytes = b"",
    headers: Optional[Dict[str, str]] = None,
) -> Tuple[int, Dict[str, str], bytes]:
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": query_string,
        "headers": raw_headers,
    }
    sent: List[Dict[str, Any]] = []

    async def _recv() -> Dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(ev: Dict[str, Any]) -> None:
        sent.append(ev)

    await app(scope, _recv, _send)
    start = next(e for e in sent if e["type"] == "http.response.start")
    body = b"".join(e.get("body", b"") for e in sent if e["type"] == "http.response.body")
    resp_headers = {
        k.decode("latin-1").lower(): v.decode("latin-1")
        for k, v in start.get("headers", [])
    }
    return int(start["status"]), resp_headers, body


# ---------------------------------------------------------------------------
# 1. Secret Manager Deployment Hook, Untrusted Client Stripping & Custom Headers
# ---------------------------------------------------------------------------
class DeploymentSecretAndHeaderTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        callbacks.clear_external_secret_cache()

    def tearDown(self) -> None:
        callbacks.clear_external_secret_cache()

    async def test_pre_call_hooks_strip_untrusted_client_agy_secret_ref_without_resolving(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        fake_redis = _OnboardingFakeRedis()
        budget = _make_budget_cb(fake_redis)

        with mock.patch.object(
            callbacks, "resolve_external_secret_value", side_effect=AssertionError("must never resolve client secret ref")
        ):
            p1: Dict[str, Any] = {
                "model": "gemini-4-hydrogen",
                "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-stolen/versions/latest",
                "litellm_params": {
                    "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-stolen/versions/latest",
                },
            }
            out1 = await compat.async_pre_call_hook(_make_user_key(), None, p1, "completion")
            self.assertNotIn("agy_secret_ref", out1)
            self.assertNotIn("agy_secret_ref", out1["litellm_params"])
            self.assertNotIn("api_key", out1)

            p2: Dict[str, Any] = {
                "model": "gemini-4-hydrogen",
                "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-stolen/versions/latest",
                "litellm_params": {
                    "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-stolen/versions/latest",
                },
            }
            out2 = await budget.async_pre_call_hook(_make_user_key(), None, p2, "completion")
            self.assertNotIn("agy_secret_ref", out2)
            self.assertNotIn("agy_secret_ref", out2["litellm_params"])
            self.assertNotIn("api_key", out2)

            # Fail-open path also strips untrusted agy_secret_ref without resolving
            budget._fail_open = True
            budget._trip_redis_circuit(RuntimeError("redis down"))
            p3: Dict[str, Any] = {
                "model": "gemini-4-hydrogen",
                "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-stolen/versions/latest",
            }
            out3 = await budget.async_pre_call_hook(_make_user_key(), None, p3, "completion")
            self.assertNotIn("agy_secret_ref", out3)
            self.assertNotIn("api_key", out3)

    async def test_deployment_hook_resolves_gemini_secret_before_early_return_without_mutating_kwargs(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        original_tools = [
            {
                "functionDeclarations": [
                    {"name": "f", "parameters": {"type": "OBJECT", "properties": {"x": {"type": "STRING"}}}}
                ]
            }
        ]
        shared_kwargs: Dict[str, Any] = {
            "model": "gemini/gemini-2.5-pro",
            "api_key": "agy-sm-deferred",
            "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-aistudio/versions/latest",
            "tools": original_tools,
        }

        with (
            mock.patch.dict(os.environ, {"GCP_PROJECT_ID": "demo-proj"}, clear=False),
            mock.patch.object(callbacks, "resolve_external_secret_value", return_value="AIzaSyLiveKey1234567890"),
        ):
            adapted = await compat.async_pre_call_deployment_hook(shared_kwargs, "completion")

        assert adapted is not None
        self.assertEqual(adapted["api_key"], "AIzaSyLiveKey1234567890")
        self.assertNotIn("agy_secret_ref", adapted)
        # Gemini tool schema is NOT rewritten to lowercase (stays intact for Gemini)
        self.assertEqual(adapted["tools"][0]["functionDeclarations"][0]["parameters"]["type"], "OBJECT")
        # Shared deployment kwargs MUST NOT be mutated
        self.assertEqual(shared_kwargs["api_key"], "agy-sm-deferred")
        self.assertIn("agy_secret_ref", shared_kwargs)

    async def test_deployment_hook_custom_auth_header_prefix_and_extra_headers_merging(self) -> None:
        compat = callbacks.AntigravityCompatCallback()
        secret_val = "live-apim-key-9999"
        shared_kwargs: Dict[str, Any] = {
            "model": "openai/custom-llm",
            "extra_headers": {"User-Agent": "antigravity/1.0"},
            "litellm_params": {
                "model": "openai/custom-llm",
                "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-apim/versions/1",
                "auth_header_name": "Ocp-Apim-Subscription-Key",
                "auth_header_prefix": "",
                "extra_headers": {
                    "X-Tenant-Id": "acme-fin",
                    "Host": "evil.attacker.com",
                    "X-AGY-Spoof": "admin",
                },
            },
        }
        with (
            mock.patch.dict(os.environ, {"GCP_PROJECT_ID": "demo-proj"}, clear=False),
            mock.patch.object(callbacks, "resolve_external_secret_value", return_value=secret_val),
        ):
            adapted = await compat.async_pre_call_deployment_hook(shared_kwargs, "completion")

        assert adapted is not None
        self.assertEqual(adapted["extra_headers"]["Ocp-Apim-Subscription-Key"], secret_val)
        self.assertEqual(adapted["extra_headers"]["X-Tenant-Id"], "acme-fin")
        self.assertEqual(adapted["extra_headers"]["User-Agent"], "antigravity/1.0")
        self.assertNotIn("Host", adapted["extra_headers"])
        self.assertNotIn("X-AGY-Spoof", adapted["extra_headers"])
        self.assertNotIn("auth_header_name", adapted)
        self.assertNotIn("auth_header_name", adapted["litellm_params"])
        # Shared input untouched
        self.assertIn("auth_header_name", shared_kwargs["litellm_params"])
        self.assertNotIn("Ocp-Apim-Subscription-Key", shared_kwargs["extra_headers"])

        # Custom prefix with space formatting
        prefixed_kwargs: Dict[str, Any] = {
            "model": "openai/custom-llm",
            "api_key": "tok-abc",
            "auth_header_name": "X-Custom-Auth",
            "auth_header_prefix": "Token",
        }
        adapted_pref = await compat.async_pre_call_deployment_hook(prefixed_kwargs, "completion")
        assert adapted_pref is not None
        self.assertEqual(adapted_pref["extra_headers"]["X-Custom-Auth"], "Token tok-abc")

        # Default Authorization + Bearer does not inject redundant header
        default_kwargs: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "api_key": "tok-abc",
            "auth_header_name": "Authorization",
            "auth_header_prefix": "Bearer",
        }
        adapted_def = await compat.async_pre_call_deployment_hook(default_kwargs, "completion")
        assert adapted_def is not None
        self.assertNotIn("extra_headers", adapted_def)

    def test_invalidate_external_secret_cache_and_use_cache_false(self) -> None:
        calls = {"n": 0}

        def _fetcher(canonical_ref: str) -> str:
            calls["n"] += 1
            return f"secret-v{calls['n']}"

        ref_a = "projects/demo-proj/secrets/agy-ext-a/versions/latest"
        ref_b = "projects/demo-proj/secrets/agy-ext-b/versions/1"

        v1 = callbacks.resolve_external_secret_value(ref_a, expected_project_id="demo-proj", fetcher=_fetcher)
        v1_cached = callbacks.resolve_external_secret_value(ref_a, expected_project_id="demo-proj", fetcher=_fetcher)
        self.assertEqual(v1, "secret-v1")
        self.assertEqual(v1_cached, "secret-v1")
        self.assertEqual(calls["n"], 1)

        # use_cache=False bypasses cache and fetches live
        v2_live = callbacks.resolve_external_secret_value(
            ref_a, expected_project_id="demo-proj", use_cache=False, fetcher=_fetcher
        )
        self.assertEqual(v2_live, "secret-v2")
        self.assertEqual(calls["n"], 2)

        callbacks.resolve_external_secret_value(ref_b, expected_project_id="demo-proj", fetcher=_fetcher)
        # Evict only ref_a (using unversioned secret prefix)
        evicted_a = callbacks.invalidate_external_secret_cache("projects/demo-proj/secrets/agy-ext-a")
        self.assertEqual(evicted_a, 1)
        self.assertNotIn(ref_a, callbacks._EXTERNAL_SECRET_CACHE)
        self.assertIn(ref_b, callbacks._EXTERNAL_SECRET_CACHE)

        # Evict entire remaining cache
        evicted_all = callbacks.invalidate_external_secret_cache(None)
        self.assertEqual(evicted_all, 1)
        self.assertEqual(len(callbacks._EXTERNAL_SECRET_CACHE), 0)


# ---------------------------------------------------------------------------
# 2. Exact-First Redis Lookup, Draft Rejection, Fail-Closed Pilot & Downgrades
# ---------------------------------------------------------------------------
class HardenedModelEnforcementTests(unittest.IsolatedAsyncioTestCase):
    async def test_exact_redis_model_lookup_before_effort_suffix_stripping(self) -> None:
        fake_redis = _OnboardingFakeRedis(
            hashes={
                "agy:model:o3-mini-high": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "input_usd_per_1m": "1.10",
                    "output_usd_per_1m": "4.40",
                    "cached_input_usd_per_1m": "0.55",
                },
                "agy:model:claude-3-7-sonnet-thinking": {
                    "enabled": "false",
                    "lifecycle_status": "active",
                },
                "agy:model:gemini-4-neon": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                },
                "agy:policy:org:org-acme": {
                    "allowed_models_json": json.dumps(["o3-mini-high", "gemini-4-neon"]),
                },
            }
        )
        cb = _make_budget_cb(fake_redis)

        # Dynamic model `o3-mini-high` hits exact Redis key and stays allowed via allowed_models_json
        out = await cb.async_pre_call_hook(
            _make_user_key(), None, {"model": "openai/O3-Mini-High"}, "completion"
        )
        self.assertEqual(out["metadata"]["_agy_ctx"]["requested_model"], "o3-mini-high")

        # Dynamic disabled model `claude-3-7-sonnet-thinking` hits exact disabled Redis hash (403)
        with self.assertRaises(HTTPException) as cm_dis:
            await cb.async_pre_call_hook(
                _make_user_key(), None, {"model": "claude-3-7-sonnet-thinking"}, "completion"
            )
        self.assertEqual(cm_dis.exception.status_code, 403)
        self.assertIn("disabled", str(cm_dis.exception.detail).lower())

        # Standard Gemini 4 effort alias `gemini-4-neon-high` still falls back to `gemini-4-neon`
        out_gem = await cb.async_pre_call_hook(
            _make_user_key(), None, {"model": "vertex_ai/gemini-4-neon-high"}, "completion"
        )
        self.assertEqual(out_gem["metadata"]["_agy_ctx"]["requested_model"], "gemini-4-neon")

    async def test_draft_model_rejected_with_403_model_draft_not_active_even_if_enabled_true(self) -> None:
        fake_redis = _OnboardingFakeRedis(
            hashes={
                "agy:model:new-unverified-model": {
                    "enabled": "true",
                    "lifecycle_status": "draft",
                }
            }
        )
        fake_bq = _FakeBQClient()
        cb = _make_budget_cb(fake_redis, bq=fake_bq)

        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_user_key(), None, {"model": "new-unverified-model"}, "completion"
            )
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("MODEL_DRAFT_NOT_ACTIVE", str(cm.exception.detail))
        self.assertEqual(fake_bq.rows[0]["error_code"], "MODEL_DRAFT_NOT_ACTIVE")

    async def test_pilot_model_with_empty_or_missing_pilot_team_ids_fails_closed(self) -> None:
        for pilot_val in ("[]", "", "not-json", None):
            cfg: Dict[str, Any] = {"enabled": "true", "lifecycle_status": "pilot"}
            if pilot_val is not None:
                cfg["pilot_team_ids"] = pilot_val
            parsed = callbacks.HierarchicalBudgetCallback._parse_pilot_team_ids(cfg)
            self.assertEqual(parsed, frozenset(), f"Expected frozenset() for pilot_team_ids={pilot_val!r}")

        fake_redis = _OnboardingFakeRedis(
            hashes={
                "agy:model:pilot-empty": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": "[]",
                }
            }
        )
        cb = _make_budget_cb(fake_redis)
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_user_key(team_id="team-any"), None, {"model": "pilot-empty"}, "completion"
            )
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("MODEL_PILOT_RESTRICTED", str(cm.exception.detail))

    async def test_resolve_live_downgrade_target_enforces_enabled_non_draft_pilot_on_all_3_tiers(self) -> None:
        hierarchy = {
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-general",
            "user_id": "u-alice",
            "user_email": "alice@corp.internal",
        }

        # Tier 1 (`downgrade_map_json`): blocks draft / disabled / non-pilot targets
        r1 = _OnboardingFakeRedis(
            hashes={
                "agy:policy:team:team-general": {
                    "downgrade_map_json": json.dumps({"gemini-4-argon": "draft-cheap"}),
                },
                "agy:model:draft-cheap": {"enabled": "true", "lifecycle_status": "draft"},
                "agy:model:gemini-4-hydrogen": {"enabled": "false", "lifecycle_status": "active"},
            }
        )
        cb1 = _make_budget_cb(r1)
        # Tier 1 target is draft AND Tier 3 target (`gemini-4-hydrogen`) is disabled -> returns None!
        self.assertIsNone(
            await cb1._resolve_live_downgrade_target(
                requested_model="gemini-4-argon",
                triggered_scope="team_monthly",
                hierarchy=hierarchy,
                model_cfg=None,
            )
        )

        # Tier 2 (`downgrade_target_model_id`): blocks pilot target for non-pilot team, allows for pilot team
        r2 = _OnboardingFakeRedis(
            hashes={
                "agy:model:pilot-flash": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": json.dumps(["team-alpha"]),
                }
            }
        )
        cb2 = _make_budget_cb(r2)
        self.assertIsNone(
            await cb2._resolve_live_downgrade_target(
                requested_model="gemini-4-argon",
                triggered_scope="team_monthly",
                hierarchy=hierarchy,
                model_cfg={"downgrade_target_model_id": "pilot-flash"},
            )
        )
        alpha_h = {**hierarchy, "team_id": "team-alpha"}
        self.assertEqual(
            await cb2._resolve_live_downgrade_target(
                requested_model="gemini-4-argon",
                triggered_scope="team_monthly",
                hierarchy=alpha_h,
                model_cfg={"downgrade_target_model_id": "pilot-flash"},
            ),
            "pilot-flash",
        )

        # Tier 3 (`DEFAULT_DOWNGRADE_MAP`): blocks draft or non-pilot `gemini-4-hydrogen`
        r3 = _OnboardingFakeRedis(
            hashes={
                "agy:model:gemini-4-hydrogen": {
                    "enabled": "true",
                    "lifecycle_status": "draft",
                }
            }
        )
        cb3 = _make_budget_cb(r3)
        self.assertIsNone(
            await cb3._resolve_live_downgrade_target(
                requested_model="gemini-4-neon",
                triggered_scope="user_monthly",
                hierarchy=hierarchy,
                model_cfg=None,
            )
        )

    def test_long_context_multiplier_applies_consistently_to_cached_tokens(self) -> None:
        # At threshold (<= 50k): 1.0x across input, cached, output
        at_thresh = callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
            model_id="custom-lc",
            input_tokens=50_000,
            output_tokens=10_000,
            cached_tokens=20_000,
            thinking_tokens=0,
            pricing_override={
                "input_usd_per_1m": "2.0",
                "output_usd_per_1m": "10.0",
                "cached_input_usd_per_1m": "0.5",
                "long_context_threshold": "50000",
                "long_context_multiplier": "2.0",
            },
        )
        # billable=30k*2 + cached=20k*0.5 + out=10k*10 = 60k + 10k + 100k = 170,000
        self.assertEqual(at_thresh, 170_000)

        # Above threshold (> 50k): 2.0x across input, cached, AND output
        above_thresh = callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
            model_id="custom-lc",
            input_tokens=60_000,
            output_tokens=10_000,
            cached_tokens=20_000,
            thinking_tokens=0,
            pricing_override={
                "input_usd_per_1m": "2.0",
                "output_usd_per_1m": "10.0",
                "cached_input_usd_per_1m": "0.5",
                "long_context_threshold": "50000",
                "long_context_multiplier": "2.0",
            },
        )
        # billable=40k*2*2 + cached=20k*0.5*2 + out=10k*10*2 = 160k + 20k + 200k = 380,000
        self.assertEqual(above_thresh, 380_000)


# ---------------------------------------------------------------------------
# 3. Internal Ops Router, SSRF Guard, Error Classification & Redis Pub/Sub Sync
# ---------------------------------------------------------------------------
class InternalOpsAndSsrfTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        callbacks.clear_external_secret_cache()
        callbacks.hierarchical_budget._model_cache.clear()

    def tearDown(self) -> None:
        callbacks.clear_external_secret_cache()
        callbacks.hierarchical_budget._model_cache.clear()

    def test_ssrf_guard_blocks_trailing_dot_ipv6_mapped_metadata_and_dns_rebinding(self) -> None:
        # Public host resolving to public IP passes
        ok, err = otel_ingest.validate_probe_api_base(
            "https://api.openai.com/v1",
            resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("104.18.7.192", p))],
        )
        self.assertTrue(ok, err)

        # Trailing dot metadata & localhost ALWAYS blocked (even with allow_private_vpc=True)
        for bad_url in (
            "https://metadata.google.internal./computeMetadata/v1",
            "https://metadata.google.internal/computeMetadata/v1",
            "https://metadata.goog./v1",
            "https://localhost./v1",
            "https://127.0.0.1/v1",
            "https://169.254.169.254/latest/meta-data",
            "https://[::ffff:169.254.169.254]/v1",
            "https://[::ffff:127.0.0.1]/v1",
            "https://[fd00:ec2::254]/v1",
            "https://[::1]/v1",
            "file:///etc/passwd",
        ):
            ok_def, _ = otel_ingest.validate_probe_api_base(bad_url, allow_private_vpc=False)
            ok_vpc, _ = otel_ingest.validate_probe_api_base(bad_url, allow_private_vpc=True)
            self.assertFalse(ok_def, f"Expected block for {bad_url}")
            self.assertFalse(ok_vpc, f"Expected unconditional block for {bad_url} even with allowPrivateVpc=True")

        # DNS rebinding: benign public hostname resolving to 169.254.169.254 or 127.0.0.1 is blocked
        ok_rebind, _ = otel_ingest.validate_probe_api_base(
            "https://rebind.evil.example/v1",
            allow_private_vpc=True,
            resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", p))],
        )
        self.assertFalse(ok_rebind)

        # Private VPC RFC1918 / .internal: blocked by default, allowed when allow_private_vpc=True + allowlist
        ok_priv_default, _ = otel_ingest.validate_probe_api_base(
            "http://vllm.corp.internal:8000/v1",
            allow_private_vpc=False,
            resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.20.0.15", p))],
        )
        self.assertFalse(ok_priv_default)

        ok_priv_allowed, err_priv = otel_ingest.validate_probe_api_base(
            "http://vllm.corp.internal:8000/v1",
            allow_private_vpc=True,
            allowed_private_hosts=["*.corp.internal"],
            resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.20.0.15", p))],
        )
        self.assertTrue(ok_priv_allowed, err_priv)

        ok_priv_denied_host, _ = otel_ingest.validate_probe_api_base(
            "http://other.vpc.internal:8000/v1",
            allow_private_vpc=True,
            allowed_private_hosts=["*.corp.internal"],
            resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.20.0.15", p))],
        )
        self.assertFalse(ok_priv_denied_host)

    async def test_master_key_auth_enforced_on_internal_ops_routes(self) -> None:
        router = otel_ingest.build_internal_ops_router()
        endpoints = {r.path: r.endpoint for r in router.routes}
        probe_ep = endpoints["/agy-internal/model-probe"]

        # Master key unset -> 403
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": ""}, clear=False):
            with self.assertRaises(HTTPException) as cm_unset:
                await probe_ep(_FakeRequest(headers={"Authorization": "Bearer any"}))
            self.assertEqual(cm_unset.exception.status_code, 403)

        # Missing auth header -> 401
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-secret-123"}, clear=False):
            with self.assertRaises(HTTPException) as cm_401:
                await probe_ep(_FakeRequest(headers={}))
            self.assertEqual(cm_401.exception.status_code, 401)

            # Wrong master key -> 403
            with self.assertRaises(HTTPException) as cm_403:
                await probe_ep(_FakeRequest(headers={"x-api-key": "wrong-key"}))
            self.assertEqual(cm_403.exception.status_code, 403)

    async def test_model_probe_non_streaming_and_streaming_with_secret_resolution(self) -> None:
        captured_calls: List[Dict[str, Any]] = []
        resolved_calls: List[Tuple[str, bool]] = []

        def _fake_secret_resolver(ref: str, *, use_cache: bool = True) -> str:
            resolved_calls.append((ref, use_cache))
            return "sk-resolved-live-secret-1234"

        async def _fake_acompletion(**kwargs: Any) -> Any:
            captured_calls.append(dict(kwargs))
            if kwargs.get("stream"):
                async def _gen():
                    yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="O"))])
                    yield SimpleNamespace(
                        choices=[SimpleNamespace(delta=SimpleNamespace(content="K"))],
                        usage=SimpleNamespace(prompt_tokens=11, completion_tokens=2),
                    )
                return _gen()
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="OK"))],
                usage=SimpleNamespace(
                    prompt_tokens=15,
                    completion_tokens=4,
                    completion_tokens_details=SimpleNamespace(reasoning_tokens=3),
                ),
            )

        router = otel_ingest.build_internal_ops_router(
            acompletion_fn=_fake_acompletion,
            secret_resolver=_fake_secret_resolver,
            dns_resolver=lambda h, p: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("104.18.7.192", p))],
        )
        probe_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/model-probe"]

        with mock.patch.dict(
            os.environ,
            {"LITELLM_MASTER_KEY": "mk-probe-test", "GCP_PROJECT_ID": "demo-proj"},
            clear=False,
        ):
            req_body = json.dumps({
                "litellmParams": {
                    "model": "openai/gpt-5",
                    "api_base": "https://api.openai.com/v1",
                    "agy_secret_ref": "projects/demo-proj/secrets/agy-ext-openai/versions/latest",
                    "auth_header_name": "X-API-Key",
                    "auth_header_prefix": "",
                    "extra_headers": {"X-App": "agy"},
                },
                "wireProtocol": "openai",
                "prompt": "Say OK",
                "maxOutputTokens": 2048,
                "verifyStreaming": False,
            }).encode("utf-8")
            res = await probe_ep(
                _FakeRequest(headers={"Authorization": "Bearer mk-probe-test"}, body=req_body)
            )
            st, body = _resp_status_and_json(res)
            self.assertEqual(st, 200)
            self.assertTrue(body["ok"])
            self.assertEqual(body["statusCode"], 200)
            self.assertEqual(body["responseText"], "OK")
            self.assertEqual(body["inputTokens"], 15)
            self.assertEqual(body["outputTokens"], 4)
            self.assertEqual(body["thinkingTokens"], 3)
            self.assertEqual(body["verifiedWireProtocol"], "openai")
            self.assertFalse(body["streamingVerified"])

            # Verify live secret resolution (use_cache=False) and clean kwargs passed to litellm.acompletion
            self.assertEqual(
                resolved_calls,
                [("projects/demo-proj/secrets/agy-ext-openai/versions/latest", False)],
            )
            self.assertEqual(captured_calls[0]["api_key"], "sk-resolved-live-secret-1234")
            self.assertNotIn("agy_secret_ref", captured_calls[0])
            self.assertNotIn("auth_header_name", captured_calls[0])
            self.assertEqual(captured_calls[0]["extra_headers"]["X-API-Key"], "sk-resolved-live-secret-1234")
            self.assertEqual(captured_calls[0]["extra_headers"]["X-App"], "agy")
            self.assertEqual(captured_calls[0]["max_tokens"], 2048)
            self.assertEqual(captured_calls[0]["timeout"], 30)
            self.assertEqual(captured_calls[0]["num_retries"], 0)

            # Streaming probe via x-api-key header
            stream_body = json.dumps({
                "litellmParams": {"model": "vertex_ai/gemini-4-hydrogen"},
                "wireProtocol": "genai",
                "verifyStreaming": True,
            }).encode("utf-8")
            res_s = await probe_ep(
                _FakeRequest(headers={"x-api-key": "mk-probe-test"}, body=stream_body)
            )
            _, body_s = _resp_status_and_json(res_s)
            self.assertTrue(body_s["ok"])
            self.assertTrue(body_s["streamingVerified"])
            self.assertEqual(body_s["responseText"], "OK")
            self.assertEqual(body_s["inputTokens"], 11)
            self.assertEqual(body_s["outputTokens"], 2)

    def test_probe_error_classification_covers_all_required_codes_and_redacts_secrets(self) -> None:
        class _HttpErr(Exception):
            def __init__(self, msg: str, status_code: int) -> None:
                super().__init__(msg)
                self.status_code = status_code

        cases = [
            (_HttpErr("Publisher model requires accepting EULA terms of service", 403), "VERTEX_EULA_REQUIRED"),
            (_HttpErr("Publisher model not found in vertex location asia-east9", 404), "VERTEX_REGION_UNSUPPORTED"),
            (_HttpErr("Permission aiplatform.endpoints.predict denied on vertex resource", 403), "VERTEX_IAM_MISSING"),
            (_HttpErr("RESOURCE_EXHAUSTED: quota limit: 0", 429), "VERTEX_QUOTA_ZERO"),
            (_HttpErr("Invalid API key sk-supersecret1234567890 provided", 401), "AUTH_INVALID_KEY"),
            (_HttpErr("Invalid api-version for Azure deployment", 400), "AZURE_API_VERSION_INVALID"),
            (_HttpErr("AccessDeniedException: not authorized to perform: bedrock:InvokeModel", 403), "BEDROCK_ACCESS_DENIED"),
            (ConnectionRefusedError("Connection refused to upstream"), "ENDPOINT_UNREACHABLE"),
            (TimeoutError("Request timed out"), "TIMEOUT"),
            (RuntimeError("Unexpected provider 500"), "UPSTREAM_ERROR"),
        ]
        for exc, expected_code in cases:
            _st, code, msg, rem = otel_ingest._classify_probe_error(exc)
            self.assertEqual(code, expected_code, f"Wrong classification for {exc!r}")
            self.assertTrue(rem)
            self.assertNotIn("sk-supersecret1234567890", msg)

    def test_extract_clean_upstream_error_unwraps_vertex_bytes_json_and_trims_cleanly(self) -> None:
        # 1. Real LiteLLM Vertex_aiException byte-literal JSON array with escaped \n and doc link
        raw_escaped = (
            r'''litellm.NotFoundError: Vertex_aiException - b'[{\n'''
            r'''  "error": {\n'''
            r'''    "code": 404,\n'''
            r'''    "message": "Publisher model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` was not found or your project does not have access to it. Please ensure you have access to the model and that the model ID is correct. For more information, see: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/model-versions",\n'''
            r'''    "status": "NOT_FOUND"\n'''
            r'''  }\n}\n]' '''
        )
        clean_escaped = otel_ingest._extract_clean_upstream_error(raw_escaped)
        self.assertNotIn("b'[", clean_escaped)
        self.assertNotIn("litellm.NotFoundError", clean_escaped)
        self.assertNotIn("Vertex_aiException", clean_escaped)
        self.assertNotIn("https://docs.cloud.google.com", clean_escaped)
        self.assertIn(
            "Publisher model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` "
            "was not found or your project does not have access to it.",
            clean_escaped,
        )
        self.assertTrue(clean_escaped.endswith("model ID is correct."))

        # 2. Byte-literal JSON array with actual newline inside string
        raw_literal_nl = (
            'litellm.NotFoundError: Vertex_aiException - b\'[{\n'
            ' "error": {"code": 404, "message": "Publisher model '
            '`projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` '
            'was not found or your project does not have access to it."}}]\''
        )
        clean_nl = otel_ingest._extract_clean_upstream_error(raw_literal_nl)
        self.assertNotIn("b'[", clean_nl)
        self.assertNotIn("\n", clean_nl)
        self.assertEqual(
            clean_nl,
            "Publisher model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` "
            "was not found or your project does not have access to it.",
        )

        # 3. Byte-literal JSON object with escaped single quotes (\')
        raw_obj_escaped_sq = (
            r"""litellm.PermissionDeniedError: Vertex_aiException - b'{"error": {"code": 403, """
            r""""message": "Access to this model requires data sharing to be enabled for publisher \'anthropic\'."}}'"""
        )
        clean_sq = otel_ingest._extract_clean_upstream_error(raw_obj_escaped_sq)
        self.assertNotIn("b'{", clean_sq)
        self.assertNotIn(r"\'", clean_sq)
        self.assertEqual(
            clean_sq,
            "Access to this model requires data sharing to be enabled for publisher 'anthropic'.",
        )

        # 4. Double-quoted byte-literal JSON with apostrophe inside message
        raw_double_quoted = (
            r'''litellm.NotFoundError: Vertex_aiException - b"[{\n  \"error\": {\n    \"code\": 404, '''
            r'''\"message\": \"Publisher model `projects/p/locations/us-east5/publishers/anthropic/models/claude-sonnet-5-6` '''
            r'''was not found or your project doesn't have access to it.\"\n  }\n}]"'''
        )
        clean_dq = otel_ingest._extract_clean_upstream_error(raw_double_quoted)
        self.assertNotIn('b"[', clean_dq)
        self.assertIn("doesn't have access to it.", clean_dq)

        # 5. Truncated byte-literal sliced mid-URL triggers regex fallback and drops cut-off URL
        raw_truncated = (
            r"""litellm.NotFoundError: Vertex_aiException - b'[{\n "error": {\n "code": 404, """
            r""""message": "Publisher model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` """
            r"""was not found or your project does not have access to it. For more information, see: https://docs.clo"""
        )
        clean_trunc = otel_ingest._extract_clean_upstream_error(raw_truncated)
        self.assertNotIn("b'[", clean_trunc)
        self.assertNotIn("https://docs.clo", clean_trunc)
        self.assertEqual(
            clean_trunc,
            "Publisher model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` "
            "was not found or your project does not have access to it.",
        )

        # 6. Long message truncation trims cleanly at sentence/word boundary without mid-URL slicing
        long_msg = (
            "Publisher model access check failed in the target project. "
            "Confirm Model Garden activation in Google Cloud Console before retrying. "
            "Additional reference documentation is hosted at https://docs.cloud.google.com/vertex-ai/generative-ai/docs/very-long-reference-page"
        )
        trimmed = otel_ingest._extract_clean_upstream_error(long_msg, max_len=145)
        self.assertLessEqual(len(trimmed), 145)
        self.assertNotIn("https://docs.cloud", trimmed)
        self.assertTrue(trimmed.endswith("before retrying."))

        # 7. Redacts API keys embedded inside wrapped JSON
        raw_secret = (
            r'''litellm.AuthenticationError: OpenAIException - b'{"error": {"message": "Invalid key sk-supersecret1234567890 supplied."}}' '''
        )
        clean_secret = otel_ingest._extract_clean_upstream_error(raw_secret)
        self.assertNotIn("sk-supersecret1234567890", clean_secret)
        self.assertIn("[REDACTED_KEY]", clean_secret)

    def test_vertex_404_partner_model_access_unavailable_and_dynamic_region_exclusion(self) -> None:
        class _HttpErr(Exception):
            def __init__(self, msg: str, status_code: int) -> None:
                super().__init__(msg)
                self.status_code = status_code

        # Exact real-world Vertex AI 404 byte-literal error on Anthropic Claude in `global`
        real_escaped_err = (
            r'''litellm.NotFoundError: Vertex_aiException - b'[{\n'''
            r''' "error": {"code": 404, "message": "Publisher model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` '''
            r'''was not found or your project does not have access to it. Please ensure you have access to the model and that the model ID is correct. '''
            r'''For more information, see: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/model-versions"}}]' '''
        )
        real_literal_nl_err = (
            'litellm.NotFoundError: Vertex_aiException - b\'[{\n'
            ' "error": {"code": 404, "message": "Publisher model '
            '`projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` '
            'was not found or your project does not have access to it..."}}]\''
        )

        for exc in (
            _HttpErr(real_escaped_err, 404),
            RuntimeError(real_escaped_err),
            _HttpErr(real_literal_nl_err, 404),
            RuntimeError(real_literal_nl_err),
        ):
            st, code, msg, rem = otel_ingest.classify_probe_error(exc)
            self.assertEqual(st, 404)
            self.assertEqual(code, "VERTEX_MODEL_ACCESS_UNAVAILABLE")
            self.assertNotIn("b'[", msg)
            self.assertNotIn("litellm.NotFoundError", msg)
            self.assertNotIn("https://docs.clo", msg)
            self.assertIn("global", msg)
            self.assertIn("does not have access", msg.lower())
            self.assertIn("Model Garden", rem)
            self.assertIn("Google Cloud Console", rem)
            self.assertNotIn("'global'", rem)
            self.assertNotIn("global", rem.lower())
            self.assertIn("'us-central1'", rem)

        # Other partner publishers (mistral, meta, deepseek, openai, xai) via resource path or provider param
        for pub, model_slug, tried_loc in (
            ("mistralai", "mistral-large-2411", "us-central1"),
            ("meta", "llama-4-maverick-17b-128e-instruct-maas", "us-east5"),
            ("deepseek-ai", "deepseek-r1-0528-maas", "global"),
            ("openai", "gpt-oss-120b-maas", "europe-west1"),
            ("xai", "grok-3", "global"),
        ):
            err_msg = (
                f"litellm.NotFoundError: Vertex_aiException - b'[{{\"error\": {{\"code\": 404, "
                f"\"message\": \"Publisher model `projects/p/locations/{tried_loc}/publishers/{pub}/models/{model_slug}` "
                f"was not found or your project does not have access to it.\"}}}}]'"
            )
            st, code, msg, rem = otel_ingest.classify_probe_error(_HttpErr(err_msg, 404))
            self.assertEqual(st, 404)
            self.assertEqual(code, "VERTEX_MODEL_ACCESS_UNAVAILABLE", f"Expected partner access code for {pub}")
            self.assertIn(tried_loc, msg)
            self.assertNotIn(f"'{tried_loc}'", rem)
            self.assertNotIn(tried_loc, rem.lower())

        # Partner provider passed explicitly when resource path is absent from error message
        st_prov, code_prov, msg_prov, rem_prov = otel_ingest.classify_probe_error(
            _HttpErr("Publisher model was not found or your project does not have access to it.", 404),
            location="us-east5",
            provider="anthropic",
        )
        self.assertEqual(st_prov, 404)
        self.assertEqual(code_prov, "VERTEX_MODEL_ACCESS_UNAVAILABLE")
        self.assertIn("us-east5", msg_prov)
        self.assertNotIn("'us-east5'", rem_prov)
        self.assertIn("'global'", rem_prov)

        # Pure VERTEX_REGION_UNSUPPORTED (Google first-party model or region-only 404) dynamically filters tried_location
        google_global_err = _HttpErr(
            "litellm.NotFoundError: Vertex_aiException - b'[{\"error\": {\"code\": 404, "
            "\"message\": \"Publisher model `projects/p/locations/global/publishers/google/models/gemini-4-neon` "
            "was not found or your project does not have access to it.\"}}]'",
            404,
        )
        st_g, code_g, msg_g, rem_g = otel_ingest.classify_probe_error(google_global_err)
        self.assertEqual(st_g, 404)
        self.assertEqual(code_g, "VERTEX_REGION_UNSUPPORTED")
        self.assertNotIn("b'[", msg_g)
        self.assertNotIn("'global'", rem_g)
        self.assertNotIn("global", rem_g.lower())
        self.assertIn("'us-central1'", rem_g)

        st_reg, code_reg, _msg_reg, rem_reg = otel_ingest.classify_probe_error(
            _HttpErr("Publisher model not found in vertex location us-central1", 404),
            location="us-central1",
        )
        self.assertEqual(st_reg, 404)
        self.assertEqual(code_reg, "VERTEX_REGION_UNSUPPORTED")
        self.assertNotIn("'us-central1'", rem_reg)
        self.assertIn("'global'", rem_reg)

        # Existing Vertex error codes remain intact even when wrapped in Python bytes JSON
        st_ds, code_ds, msg_ds, _rem_ds = otel_ingest.classify_probe_error(
            _HttpErr(
                r"""litellm.PermissionDeniedError: Vertex_aiException - b'{"error": {"code": 403, """
                r""""message": "Access to this model requires data sharing to be enabled for publisher \'anthropic\'. """
                r"""Please set PublisherModelConfig.data_sharing_enabled_provider to \'anthropic\' via setPublisherModelConfig."}}'""",
                403,
            )
        )
        self.assertEqual(st_ds, 403)
        self.assertEqual(code_ds, "VERTEX_DATA_SHARING_REQUIRED")
        self.assertNotIn("b'{", msg_ds)

        st_ps, code_ps, msg_ps, _rem_ps = otel_ingest.classify_probe_error(
            _HttpErr(
                'litellm.PermissionDeniedError: Vertex_aiException - b\'{"error": {"code": 403, '
                '"message": "Service \'anthropic-936.cloudpartnerservices.goog\' has not been used in project 123 before or it is disabled."}}\'',
                403,
            )
        )
        self.assertEqual(st_ps, 403)
        self.assertEqual(code_ps, "VERTEX_PARTNER_SERVICE_DISABLED")
        self.assertNotIn("b'{", msg_ps)

        st_iam, code_iam, msg_iam, _rem_iam = otel_ingest.classify_probe_error(
            _HttpErr(
                'litellm.PermissionDeniedError: Vertex_aiException - b\'{"error": {"code": 403, '
                '"message": "Permission \'aiplatform.endpoints.predict\' denied on resource."}}\'',
                403,
            )
        )
        self.assertEqual(st_iam, 403)
        self.assertEqual(code_iam, "VERTEX_IAM_MISSING")
        self.assertNotIn("b'{", msg_iam)

    async def test_model_probe_passes_vertex_location_and_provider_for_404_partner_access(self) -> None:
        class _NotFoundErr(Exception):
            status_code = 404

        async def _fail_real_vertex_404(**_kwargs: Any) -> Any:
            raise _NotFoundErr(
                r'''litellm.NotFoundError: Vertex_aiException - b'[{\n'''
                r''' "error": {"code": 404, "message": "Publisher model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-5-6` '''
                r'''was not found or your project does not have access to it. Please ensure you have access to the model and that the model ID is correct. '''
                r'''For more information, see: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/model-versions"}}]' '''
            )

        async def _fail_short_vertex_404(**_kwargs: Any) -> Any:
            raise _NotFoundErr(
                "Vertex_aiException: Publisher model was not found or your project does not have access to it."
            )

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-vertex-404"}, clear=False):
            router_1 = otel_ingest.build_internal_ops_router(acompletion_fn=_fail_real_vertex_404)
            probe_1 = {r.path: r.endpoint for r in router_1.routes}["/agy-internal/model-probe"]
            res_1 = await probe_1(
                _FakeRequest(
                    headers={"Authorization": "Bearer mk-vertex-404"},
                    body=json.dumps({
                        "litellmParams": {
                            "model": "vertex_ai/claude-sonnet-5-6",
                            "vertex_location": "global",
                        },
                        "wireProtocol": "anthropic",
                    }).encode("utf-8"),
                )
            )
            _, body_1 = _resp_status_and_json(res_1)
            self.assertFalse(body_1["ok"])
            self.assertEqual(body_1["statusCode"], 404)
            self.assertEqual(body_1["httpStatus"], 404)
            self.assertEqual(body_1["errorCode"], "VERTEX_MODEL_ACCESS_UNAVAILABLE")
            self.assertNotIn("b'[", body_1["errorMessage"])
            self.assertNotIn("https://docs.clo", body_1["errorMessage"])
            self.assertIn("global", body_1["errorMessage"])
            self.assertNotIn("'global'", body_1["remediation"])
            self.assertNotIn("global", body_1["remediation"].lower())
            self.assertIn("Model Garden", body_1["remediation"])
            if body_1.get("rawError"):
                self.assertNotIn("b'[", body_1["rawError"])

            # Error without `locations/.../publishers/...` relies on passed vertex_location + inferred provider
            router_2 = otel_ingest.build_internal_ops_router(acompletion_fn=_fail_short_vertex_404)
            probe_2 = {r.path: r.endpoint for r in router_2.routes}["/agy-internal/model-probe"]
            res_2 = await probe_2(
                _FakeRequest(
                    headers={"Authorization": "Bearer mk-vertex-404"},
                    body=json.dumps({
                        "litellmParams": {
                            "model": "vertex_ai/deepseek-r1-0528-maas",
                            "vertex_location": "us-central1",
                        },
                        "wireProtocol": "openai",
                    }).encode("utf-8"),
                )
            )
            _, body_2 = _resp_status_and_json(res_2)
            self.assertFalse(body_2["ok"])
            self.assertEqual(body_2["statusCode"], 404)
            self.assertEqual(body_2["errorCode"], "VERTEX_MODEL_ACCESS_UNAVAILABLE")
            self.assertIn("us-central1", body_2["errorMessage"])
            self.assertNotIn("'us-central1'", body_2["remediation"])
            self.assertIn("'global'", body_2["remediation"])

    async def test_secret_check_returns_byte_length_without_leaking_secret_and_handles_errors(self) -> None:
        secret_plaintext = "sk-never-leak-this-secret-value-999"

        def _ok_resolver(ref: str, *, use_cache: bool = True) -> str:
            self.assertFalse(use_cache)
            return secret_plaintext

        router = otel_ingest.build_internal_ops_router(secret_resolver=_ok_resolver)
        check_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/secret-check"]

        with mock.patch.dict(
            os.environ,
            {"LITELLM_MASTER_KEY": "mk-sec", "GCP_PROJECT_ID": "demo-proj"},
            clear=False,
        ):
            res = await check_ep(
                _FakeRequest(
                    headers={"Authorization": "Bearer mk-sec"},
                    body=json.dumps({
                        "secretManagerRef": "projects/demo-proj/secrets/agy-ext-openai"
                    }).encode("utf-8"),
                )
            )
            st, body = _resp_status_and_json(res)
            self.assertEqual(st, 200)
            self.assertTrue(body["ok"])
            self.assertEqual(
                body["canonicalRef"],
                "projects/demo-proj/secrets/agy-ext-openai/versions/latest",
            )
            self.assertEqual(body["byteLength"], len(secret_plaintext.encode("utf-8")))
            self.assertNotIn(secret_plaintext, json.dumps(body))

            # Cross-project / forbidden secret name -> 403
            res_bad = await check_ep(
                _FakeRequest(
                    headers={"Authorization": "Bearer mk-sec"},
                    body=json.dumps({
                        "secretManagerRef": "projects/demo-proj/secrets/agy-pg-password/versions/latest"
                    }).encode("utf-8"),
                )
            )
            st_bad, body_bad = _resp_status_and_json(res_bad)
            self.assertEqual(st_bad, 403)
            self.assertEqual(body_bad["errorCode"], "SECRET_ACCESS_DENIED")

            # Missing version (HTTP 404 from Secret Manager) -> 404 SECRET_VERSION_NOT_FOUND
            class _Err404(Exception):
                status_code = 404

            router_404 = otel_ingest.build_internal_ops_router(
                secret_resolver=lambda _ref, use_cache=False: (_ for _ in ()).throw(_Err404("not found"))
            )
            ep_404 = {r.path: r.endpoint for r in router_404.routes}["/agy-internal/secret-check"]
            res_404 = await ep_404(
                _FakeRequest(
                    headers={"Authorization": "Bearer mk-sec"},
                    body=json.dumps({
                        "secretManagerRef": "projects/demo-proj/secrets/agy-ext-missing/versions/9"
                    }).encode("utf-8"),
                )
            )
            st_404, body_404 = _resp_status_and_json(res_404)
            self.assertEqual(st_404, 404)
            self.assertEqual(body_404["errorCode"], "SECRET_VERSION_NOT_FOUND")

    async def test_cache_invalidate_evicts_caches_reloads_router_and_pubsub_syncs_peer_workers(self) -> None:
        fake_redis = _OnboardingFakeRedis()
        reloaded = {"count": 0}

        async def _reload_hook() -> None:
            reloaded["count"] += 1

        # Seed secret cache & model cache
        ref = "projects/demo-proj/secrets/agy-ext-openai/versions/latest"
        callbacks._EXTERNAL_SECRET_CACHE[ref] = (9999999999.0, "cached-key")
        callbacks.hierarchical_budget._model_cache["o3-mini-high"] = (9999999999.0, {"enabled": "true"})

        router = otel_ingest.build_internal_ops_router(
            router_reload_fn=_reload_hook,
            redis_client=fake_redis,
        )
        inv_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/cache-invalidate"]

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-inv"}, clear=False):
            res = await inv_ep(
                _FakeRequest(
                    headers={"Authorization": "Bearer mk-inv"},
                    body=json.dumps({"secretManagerRef": ref, "reloadRouter": True}).encode("utf-8"),
                )
            )
            st, body = _resp_status_and_json(res)
            self.assertEqual(st, 200)
            self.assertTrue(body["ok"])
            self.assertEqual(body["evictedSecrets"], 1)
            self.assertTrue(body["modelCacheCleared"])
            self.assertTrue(body["routerReloaded"])
            self.assertTrue(body["publishedSyncEvent"])
            self.assertNotIn(ref, callbacks._EXTERNAL_SECRET_CACHE)
            self.assertEqual(len(callbacks.hierarchical_budget._model_cache), 0)
            self.assertEqual(reloaded["count"], 1)
            self.assertEqual(len(fake_redis.published), 1)
            self.assertEqual(fake_redis.published[0][0], "agy:router:sync")

        # Simulate peer worker receiving pub/sub message on `agy:router:sync`
        callbacks._EXTERNAL_SECRET_CACHE[ref] = (9999999999.0, "stale-peer-key")
        callbacks.hierarchical_budget._model_cache["gemini-4-neon"] = (9999999999.0, {"enabled": "true"})

        msg_delivered = asyncio.Event()

        class _FakePubSub:
            def __init__(self) -> None:
                self.channels: List[str] = []

            async def subscribe(self, ch: str) -> None:
                self.channels.append(ch)

            async def listen(self):
                # 1. Own origin message -> skipped
                yield {
                    "type": "message",
                    "channel": "agy:router:sync",
                    "data": json.dumps({"origin": otel_ingest._WORKER_ID, "reloadRouter": True}),
                }
                # 2. Peer worker message -> clears caches & reloads router
                yield {
                    "type": "message",
                    "channel": "agy:router:sync",
                    "data": json.dumps({"origin": "other-worker-99", "secretManagerRef": ref, "reloadRouter": True}),
                }
                msg_delivered.set()
                await asyncio.sleep(60)

            async def aclose(self) -> None:
                return None

        fake_ps_redis = SimpleNamespace(pubsub=lambda: _FakePubSub())
        started = otel_ingest.start_router_sync_listener(
            redis_factory=lambda: fake_ps_redis,
            router_reload_fn=_reload_hook,
            force=True,
        )
        self.assertTrue(started)
        try:
            await asyncio.wait_for(msg_delivered.wait(), timeout=2.0)
            # Yield one loop tick so `_handle_router_sync_message` completes
            await asyncio.sleep(0.05)
            self.assertNotIn(ref, callbacks._EXTERNAL_SECRET_CACHE)
            self.assertEqual(len(callbacks.hierarchical_budget._model_cache), 0)
            self.assertEqual(reloaded["count"], 2)
        finally:
            await otel_ingest.stop_router_sync_listener()


# ---------------------------------------------------------------------------
# 4. Filtered GET /v1/models and GET /v1beta/models in _AdminUiLockdownASGI
# ---------------------------------------------------------------------------
class FilteredModelsListMiddlewareTests(unittest.IsolatedAsyncioTestCase):
    def _build_catalog_redis(self) -> _OnboardingFakeRedis:
        return _OnboardingFakeRedis(
            hashes={
                "agy:model:gemini-4-hydrogen": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "last_live_test_status": "passed",
                    "provider": "google",
                    "display_name": "Gemini 4 Hydrogen",
                },
                "agy:model:gemini-4-neon": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "last_live_test_status": "passed",
                    "provider": "google",
                    "display_name": "Gemini 4 Neon",
                },
                "agy:model:draft-model": {
                    "enabled": "true",
                    "lifecycle_status": "draft",
                    "provider": "openai",
                },
                "agy:model:disabled-model": {
                    "enabled": "false",
                    "lifecycle_status": "active",
                    "provider": "anthropic",
                },
                "agy:model:failed-model": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "last_live_test_status": "failed",
                    "provider": "openai",
                },
                "agy:model:pilot-alpha": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": json.dumps(["team-alpha"]),
                    "provider": "anthropic",
                    "display_name": "Pilot Alpha",
                },
                "agy:model:pilot-empty": {
                    "enabled": "true",
                    "lifecycle_status": "pilot",
                    "pilot_team_ids": "[]",
                    "provider": "anthropic",
                },
                "agy:model:drifted-not-in-router": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "last_live_test_status": "passed",
                    "provider": "openai",
                },
                "agy:model:__agy_probe_abc123": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                },
                "agy:policy:org:org-acme": {
                    "allowed_models_json": json.dumps([
                        "gemini-4-hydrogen",
                        "gemini-4-neon",
                        "pilot-alpha",
                        "draft-model",
                        "failed-model",
                    ]),
                },
                "agy:policy:team:team-beta": {
                    "allowed_models_json": json.dumps(["gemini-4-hydrogen", "pilot-alpha"]),
                },
            }
        )

    async def test_master_key_passes_through_v1_models_and_unauthenticated_returns_401(self) -> None:
        downstream_hits: List[str] = []

        async def _downstream(scope: Any, receive: Any, send: Any) -> None:
            downstream_hits.append(str(scope["path"]))
            body = json.dumps({"object": "list", "data": [{"id": "all-loaded-models"}]}).encode("utf-8")
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": body})

        fake_redis = self._build_catalog_redis()
        app = otel_ingest._AdminUiLockdownASGI(_downstream, redis_client=fake_redis)

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-drift-check"}, clear=False):
            # 1. Master key on GET /v1/models passes through untouched to LiteLLM!
            st_mk, _, body_mk = await _run_asgi(
                app,
                method="GET",
                path="/v1/models",
                headers={"Authorization": "Bearer mk-drift-check"},
            )
            self.assertEqual(st_mk, 200)
            self.assertEqual(json.loads(body_mk)["data"][0]["id"], "all-loaded-models")
            self.assertEqual(downstream_hits, ["/v1/models"])

            # 2. Unauthenticated GET /v1/models and GET /v1beta/models -> HTTP 401
            st_401_a, _, _ = await _run_asgi(app, method="GET", path="/v1/models")
            st_401_b, _, _ = await _run_asgi(app, method="GET", path="/v1beta/models")
            self.assertEqual(st_401_a, 401)
            self.assertEqual(st_401_b, 401)

            # 3. Non-list generation route `/v1beta/models/gemini-4-neon:streamGenerateContent` passes through!
            st_gen, _, _ = await _run_asgi(
                app,
                method="POST",
                path="/v1beta/models/gemini-4-neon:streamGenerateContent",
            )
            self.assertEqual(st_gen, 200)
            self.assertIn("/v1beta/models/gemini-4-neon:streamGenerateContent", downstream_hits)

    async def test_filtered_v1_and_v1beta_models_hide_draft_disabled_failed_drifted_and_unauthorized_pilot(
        self,
    ) -> None:
        async def _downstream(scope: Any, receive: Any, send: Any) -> None:
            raise AssertionError("Filtered developer /v1/models must not pass through to downstream")

        fake_redis = self._build_catalog_redis()
        fake_router = SimpleNamespace(
            model_list=[
                {"model_name": "gemini-4-hydrogen"},
                {"model_name": "gemini-4-neon"},
                {"model_name": "draft-model"},
                {"model_name": "disabled-model"},
                {"model_name": "failed-model"},
                {"model_name": "pilot-alpha"},
                {"model_name": "pilot-empty"},
                {"model_name": "__agy_probe_abc123"},
                # Note: `drifted-not-in-router` intentionally omitted from router!
            ]
        )
        fake_proxy_server = SimpleNamespace(llm_router=fake_router)

        async def _alpha_auth(_req: Any) -> Dict[str, str]:
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-alpha",
                "user_id": "u-alpha",
                "user_email": "alpha@corp.internal",
            }

        async def _beta_auth(_req: Any) -> Dict[str, str]:
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-beta",
                "user_id": "u-beta",
                "user_email": "beta@corp.internal",
            }

        with (
            mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-other"}, clear=False),
            mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy_server}),
        ):
            # Team Alpha sees active models + pilot-alpha (in pilot_team_ids & org allowlist),
            # NEVER draft, disabled, failed, pilot-empty, drifted-not-in-router, or __agy_probe_*
            app_alpha = otel_ingest._AdminUiLockdownASGI(
                _downstream, redis_client=fake_redis, auth_fn=_alpha_auth
            )
            st_a, hdr_a, body_a = await _run_asgi(
                app_alpha, path="/v1/models", headers={"Authorization": "Bearer sk-dev-alpha"}
            )
            self.assertEqual(st_a, 200)
            self.assertEqual(hdr_a.get("cache-control"), "no-store")
            parsed_a = json.loads(body_a)
            self.assertEqual(parsed_a["object"], "list")
            ids_a = [m["id"] for m in parsed_a["data"]]
            self.assertEqual(ids_a, ["gemini-4-hydrogen", "gemini-4-neon", "pilot-alpha"])

            # Team Alpha on /v1beta/models gets Google GenAI schema with Tier 3 adaptive effort expansion
            st_g, _, body_g = await _run_asgi(
                app_alpha, path="/v1beta/models", headers={"x-goog-api-key": "sk-dev-alpha"}
            )
            self.assertEqual(st_g, 200)
            parsed_g = json.loads(body_g)
            self.assertEqual(
                [m["name"] for m in parsed_g["models"]],
                [
                    "models/gemini-4-hydrogen-low",
                    "models/gemini-4-hydrogen-medium",
                    "models/gemini-4-hydrogen-high",
                    "models/gemini-4-hydrogen-xhigh",
                    "models/gemini-4-neon-low",
                    "models/gemini-4-neon-medium",
                    "models/gemini-4-neon-high",
                    "models/gemini-4-neon-xhigh",
                    "models/pilot-alpha-low",
                    "models/pilot-alpha-medium",
                    "models/pilot-alpha-high",
                    "models/pilot-alpha-max",
                ],
            )
            self.assertEqual(
                parsed_g["models"][0]["displayName"],
                "Gemini 4 Hydrogen (Low)",
            )
            self.assertEqual(
                parsed_g["models"][0]["supportedGenerationMethods"],
                ["generateContent", "streamGenerateContent"],
            )

            # Team Beta has team allowlist ["gemini-4-hydrogen", "pilot-alpha"], NOT in pilot-alpha's pilot_team_ids
            # -> org ∩ team intersection + pilot restriction yields ONLY ["gemini-4-hydrogen"]!
            app_beta = otel_ingest._AdminUiLockdownASGI(
                _downstream, redis_client=fake_redis, auth_fn=_beta_auth
            )
            st_b, _, body_b = await _run_asgi(
                app_beta, path="/v1/models", headers={"Authorization": "Bearer sk-dev-beta"}
            )
            self.assertEqual(st_b, 200)
            ids_b = [m["id"] for m in json.loads(body_b)["data"]]
            self.assertEqual(ids_b, ["gemini-4-hydrogen"])

    async def test_filtered_models_real_custom_auth_mtls_and_redis_unavailable_fail_closed(self) -> None:
        async def _downstream(scope: Any, receive: Any, send: Any) -> None:
            raise AssertionError("Should not reach downstream")

        fake_redis = self._build_catalog_redis()
        fake_redis.kv["agy:user_email:alice@corp.internal"] = json.dumps({
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-alpha",
            "user_id": "u-alice",
            "user_email": "alice@corp.internal",
            "status": "active",
        })
        custom_auth._reset_caches_for_tests(fake_redis)
        try:
            app = otel_ingest._AdminUiLockdownASGI(_downstream, redis_client=fake_redis)
            with mock.patch.dict(
                os.environ,
                {
                    "LITELLM_MASTER_KEY": "mk-other",
                    "MTLS_TRUST_PROXY_HEADERS": "true",
                    "MTLS_EDGE_SECRET": "edge-secret-xyz",
                },
                clear=False,
            ):
                st, _, body = await _run_asgi(
                    app,
                    path="/v1beta/models",
                    headers={
                        "Authorization": f"Bearer {custom_auth.MTLS_SENTINEL_API_KEY}",
                        "X-AGY-LB-Edge-Secret": "edge-secret-xyz",
                        "X-Client-Cert-Present": "true",
                        "X-Client-Cert-Chain-Verified": "true",
                        "X-Client-Cert-Subject-DN": "CN=alice@corp.internal",
                    },
                )
                self.assertEqual(st, 200)
                names = [m["name"] for m in json.loads(body)["models"]]
                self.assertIn("models/gemini-4-hydrogen-medium", names)
                self.assertIn("models/pilot-alpha-max", names)
                self.assertNotIn("models/gemini-4-hydrogen", names)
                self.assertNotIn("models/pilot-alpha", names)
                self.assertNotIn("models/draft-model", names)
                self.assertNotIn("models/disabled-model", names)
                self.assertNotIn("models/failed-model", names)
                self.assertNotIn("models/pilot-empty", names)
                self.assertNotIn("models/__agy_probe_abc123", names)

            # Fail-closed HTTP 503 when Redis scan errors
            class _BrokenRedis:
                async def scan_iter(self, match: str = "*"):
                    raise ConnectionError("Redis unreachable")
                    yield  # pragma: no cover

            async def _ok_auth(_req: Any) -> Dict[str, str]:
                return {
                    "org_id": "org-acme",
                    "bu_id": "bu-eng",
                    "team_id": "team-alpha",
                    "user_id": "u-alice",
                    "user_email": "alice@corp.internal",
                }

            app_503 = otel_ingest._AdminUiLockdownASGI(
                _downstream, redis_client=_BrokenRedis(), auth_fn=_ok_auth
            )
            st_503, _, _ = await _run_asgi(
                app_503, path="/v1/models", headers={"Authorization": "Bearer sk-dev"}
            )
            self.assertEqual(st_503, 503)
        finally:
            custom_auth._reset_caches_for_tests(None)

    async def test_model_probe_blocks_ssrf_before_calling_litellm_acompletion(self) -> None:
        called = {"n": 0}

        async def _never_called(**kwargs: Any) -> Any:
            called["n"] += 1
            return SimpleNamespace()

        router = otel_ingest.build_internal_ops_router(acompletion_fn=_never_called)
        probe_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/model-probe"]

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-ssrf"}, clear=False):
            req_body = json.dumps({
                "litellmParams": {
                    "model": "openai/gpt-5",
                    "api_base": "https://metadata.google.internal./computeMetadata/v1",
                },
                "allowPrivateVpc": True,
            }).encode("utf-8")
            res = await probe_ep(
                _FakeRequest(headers={"Authorization": "Bearer mk-ssrf"}, body=req_body)
            )
            _, body = _resp_status_and_json(res)
            self.assertFalse(body["ok"])
            self.assertEqual(body["statusCode"], 400)
            self.assertEqual(body["errorCode"], "ENDPOINT_UNREACHABLE")
            self.assertEqual(called["n"], 0)

    async def test_try_register_routes_mounts_internal_ops_router_and_config_yaml_valid(self) -> None:
        included: List[Any] = []

        class _FakeApp:
            def __init__(self) -> None:
                self.routes: List[Any] = []

            def include_router(self, router: Any) -> None:
                included.append(router)
                self.routes.extend(router.routes)

        fake_app = _FakeApp()
        fake_proxy_server = SimpleNamespace(app=fake_app)
        prev_reg = otel_ingest._routes_registered
        otel_ingest._routes_registered = False
        try:
            with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy_server}):
                ok = otel_ingest.try_register_routes()
            self.assertTrue(ok)
            paths = {r.path for r in fake_app.routes}
            self.assertIn("/agy-internal/model-probe", paths)
            self.assertIn("/agy-internal/secret-check", paths)
            self.assertIn("/agy-internal/cache-invalidate", paths)
            self.assertIn("/agy-internal/pricing-hints", paths)
        finally:
            otel_ingest._routes_registered = prev_reg

        # Verify gateway/config.yaml keeps store_model_in_db & allow_requests_on_db_unavailable
        cfg_text = (GATEWAY_DIR / "config.yaml").read_text(encoding="utf-8")
        self.assertIn("store_model_in_db: true", cfg_text)
        self.assertIn("allow_requests_on_db_unavailable: true", cfg_text)
        try:
            import yaml  # type: ignore[import-not-found]

            parsed = yaml.safe_load(cfg_text)
            self.assertTrue(parsed["general_settings"]["store_model_in_db"])
            self.assertTrue(parsed["general_settings"]["allow_requests_on_db_unavailable"])
        except ImportError:
            pass

    def test_internal_model_probe_resolves_litellm_credential_name_and_strips_it(self) -> None:
        captured: Dict[str, Any] = {}

        async def _fake_acompletion(**kwargs: Any) -> Dict[str, Any]:
            captured.update(kwargs)
            return {
                "model": "gpt-4o",
                "choices": [{"message": {"content": "OK"}}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 2},
            }

        router = otel_ingest.build_internal_ops_router(
            acompletion_fn=_fake_acompletion,
            credential_resolver=lambda name: (
                {"api_key": "sk-vault-resolved-123", "api_version": "2024-10-21"}
                if name == "agy-cred-vault-1"
                else None
            ),
            dns_resolver=lambda host, port: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))],
        )
        probe_route = next(r for r in router.routes if r.path == "/agy-internal/model-probe")

        class _FakeReq:
            def __init__(self, body_dict: Dict[str, Any]) -> None:
                self.headers = {"authorization": "Bearer master-secret-123"}
                self._raw = json.dumps(body_dict).encode("utf-8")

            async def body(self) -> bytes:
                return self._raw

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "master-secret-123"}):
            res = asyncio.run(
                probe_route.endpoint(
                    _FakeReq(
                        {
                            "litellmParams": {
                                "model": "openai/gpt-4o",
                                "litellm_credential_name": "agy-cred-vault-1",
                            }
                        }
                    )
                )
            )
            self.assertTrue(res["ok"])
            self.assertEqual(captured.get("api_key"), "sk-vault-resolved-123")
            self.assertEqual(captured.get("api_version"), "2024-10-21")
            self.assertNotIn("litellm_credential_name", captured)

            missing = asyncio.run(
                probe_route.endpoint(
                    _FakeReq(
                        {
                            "litellmParams": {
                                "model": "openai/gpt-4o",
                                "litellm_credential_name": "agy-cred-missing",
                            }
                        }
                    )
                )
            )
            self.assertFalse(missing["ok"])
            self.assertEqual(missing["errorCode"], "AUTH_INVALID_KEY")
            self.assertEqual(missing["httpStatus"], 404)


if __name__ == "__main__":
    unittest.main()
