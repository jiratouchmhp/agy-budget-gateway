"""Unit tests for Gateway probe error classification and dynamic LiteLLM pricing hints.

Covers:
1. `_classify_probe_error` / `classify_probe_error` prioritization:
   - `VERTEX_DATA_SHARING_REQUIRED` (exact Claude Fable 5.2 Vertex AI 403 payload & variants)
     classified strictly ahead of `VERTEX_IAM_MISSING` and `VERTEX_EULA_REQUIRED`.
   - `VERTEX_PARTNER_SERVICE_DISABLED` (`*.cloudpartnerservices.goog` and Service Usage disabled
     403 payloads) classified strictly ahead of `VERTEX_IAM_MISSING` and `VERTEX_EULA_REQUIRED`.
   - `VERTEX_EULA_REQUIRED` (EULA, terms of service, license agreement, request access, not enabled)
     classified ahead of `VERTEX_IAM_MISSING`.
   - True `aiplatform.endpoints.predict` IAM denial still classified as `VERTEX_IAM_MISSING`.
   - End-to-end `/agy-internal/model-probe` response payloads returning HTTP 403 statusCode/httpStatus
     and exact remediation text.
2. `GET /agy-internal/pricing-hints` & `extract_vertex_pricing_hints`:
   - Master-key auth enforcement (401 unauthenticated, 403 wrong/unset key, 200 Bearer & x-api-key).
   - Accurate per-token to per-1M-token USD conversion (`round(val * 1_000_000, 6)`) and
     `maxInputTokens` extraction (`max_input_tokens` with `max_tokens` fallback).
   - Strict precedence of `vertex_ai/*` over `vertex_ai_beta/*`, regional `vertex_ai/<region>/*`,
     and bare generic duplicates regardless of dict order.
   - Clean handling of `<publisher>/<slug>` and `@version` aliases, skipping unrelated providers and
     non-token media modes, and resilient zero-crash fallback when `litellm` is stubbed or empty.
"""

from __future__ import annotations

import json
import os
import pathlib
import sys
import types
import unittest
from types import SimpleNamespace
from typing import Any, Dict, Optional, Tuple
from unittest import mock

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from fastapi import HTTPException  # noqa: E402

import otel_ingest  # noqa: E402


class _HttpErr(Exception):
    def __init__(self, msg: str, status_code: int) -> None:
        super().__init__(msg)
        self.status_code = status_code


class _FakeRequest:
    def __init__(
        self,
        *,
        method: str = "GET",
        path: str = "/agy-internal/pricing-hints",
        headers: Optional[Dict[str, str]] = None,
        body: bytes = b"",
    ) -> None:
        self.method = method
        self.path = path
        self.headers = dict(headers or {})
        self._body = body

    async def body(self) -> bytes:
        return self._body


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


class ProbeErrorClassificationTests(unittest.IsolatedAsyncioTestCase):
    def test_claude_fable_data_sharing_403_classifies_as_vertex_data_sharing_required(self) -> None:
        exact_msg = (
            "Access to this model requires data sharing to be enabled for publisher 'anthropic'. "
            "Please set PublisherModelConfig.data_sharing_enabled_provider to 'anthropic' via the "
            "setPublisherModelConfig API to use this model."
        )
        wrapped_msg = (
            'litellm.PermissionDeniedError: Vertex_aiException - {"error":{"code":403,'
            f'"message":"{exact_msg}","status":"PERMISSION_DENIED"}}}}'
        )

        for exc in (
            _HttpErr(exact_msg, 403),
            _HttpErr(wrapped_msg, 403),
            RuntimeError(exact_msg),
            _HttpErr("Vertex AI permission denied: model requires data sharing opt-in", 403),
            _HttpErr("Call setPublisherModelConfig on vertex model before predict", 403),
        ):
            status_code, code, msg, rem = otel_ingest._classify_probe_error(exc)
            self.assertEqual(status_code, 403, f"Expected HTTP 403 for {exc!r}")
            self.assertEqual(code, "VERTEX_DATA_SHARING_REQUIRED", f"Wrong code for {exc!r}")
            self.assertNotEqual(code, "VERTEX_IAM_MISSING")
            self.assertIn("data_sharing_enabled_provider", rem)
            self.assertIn("setPublisherModelConfig", rem)
            self.assertTrue(msg)

        # Public alias points to the exact same classifier
        self.assertIs(otel_ingest.classify_probe_error, otel_ingest._classify_probe_error)

    def test_partner_service_disabled_403_classifies_as_vertex_partner_service_disabled(self) -> None:
        cases = [
            _HttpErr(
                "litellm.PermissionDeniedError: Vertex_aiException - 403 PERMISSION_DENIED: "
                "Service 'anthropic-demo.cloudpartnerservices.goog' has not been used in project "
                "123456789 before or it is disabled. Enable it by visiting "
                "https://console.developers.google.com/apis/api/anthropic-demo.cloudpartnerservices.goog/overview",
                403,
            ),
            _HttpErr(
                "403 PERMISSION_DENIED: Partner model deepseek-demo.cloudpartnerservices.goog is not enabled in Vertex AI Model Garden.",
                403,
            ),
            _HttpErr(
                "403 PERMISSION_DENIED: Service has not been used in this project before.",
                403,
            ),
            _HttpErr(
                "403 PERMISSION_DENIED: Vertex AI partner API has not been enabled for project demo-proj.",
                403,
            ),
            _HttpErr(
                "403 PERMISSION_DENIED: Requested service is disabled in project demo-proj.",
                403,
            ),
        ]

        for exc in cases:
            status_code, code, msg, rem = otel_ingest._classify_probe_error(exc)
            self.assertEqual(status_code, 403, f"Expected HTTP 403 for {exc!r}")
            self.assertEqual(code, "VERTEX_PARTNER_SERVICE_DISABLED", f"Wrong code for {exc!r}")
            self.assertNotEqual(code, "VERTEX_IAM_MISSING")
            self.assertNotEqual(code, "VERTEX_EULA_REQUIRED")
            self.assertIn("Service Usage", rem)
            self.assertTrue(msg)

    def test_eula_and_true_iam_missing_classification_order_preserved(self) -> None:
        for exc in (
            _HttpErr("403 PERMISSION_DENIED: Publisher model requires accepting EULA on vertex.", 403),
            _HttpErr("403 PERMISSION_DENIED: Please request access for this publisher model in Vertex AI.", 403),
            _HttpErr("403 PERMISSION_DENIED: Publisher model is not enabled in this project.", 403),
        ):
            status_code, code, _msg, _rem = otel_ingest._classify_probe_error(exc)
            self.assertEqual(status_code, 403)
            self.assertEqual(code, "VERTEX_EULA_REQUIRED")

        st_iam, code_iam, _msg_iam, rem_iam = otel_ingest._classify_probe_error(
            _HttpErr(
                "403 PERMISSION_DENIED: Permission 'aiplatform.endpoints.predict' denied on resource "
                "'//aiplatform.googleapis.com/projects/demo-proj/locations/global/publishers/google/models/gemini-4-neon'",
                403,
            )
        )
        self.assertEqual(st_iam, 403)
        self.assertEqual(code_iam, "VERTEX_IAM_MISSING")
        self.assertIn("roles/aiplatform.user", rem_iam)

    async def test_model_probe_route_surfaces_data_sharing_and_partner_service_codes(self) -> None:
        async def _fail_data_sharing(**_kwargs: Any) -> Any:
            raise _HttpErr(
                "Vertex_aiException: Access to this model requires data sharing to be enabled for "
                "publisher 'anthropic'. Please set PublisherModelConfig.data_sharing_enabled_provider "
                "to 'anthropic' via the setPublisherModelConfig API to use this model.",
                403,
            )

        async def _fail_partner_service(**_kwargs: Any) -> Any:
            raise _HttpErr(
                "Vertex_aiException: 403 PERMISSION_DENIED: Service 'anthropic-demo.cloudpartnerservices.goog' "
                "is disabled in project demo-proj.",
                403,
            )

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-probe-err"}, clear=False):
            router_ds = otel_ingest.build_internal_ops_router(acompletion_fn=_fail_data_sharing)
            probe_ds = {r.path: r.endpoint for r in router_ds.routes}["/agy-internal/model-probe"]
            req_body = json.dumps({
                "litellmParams": {"model": "vertex_ai/claude-fable-5-2"},
                "wireProtocol": "anthropic",
            }).encode("utf-8")
            res_ds = await probe_ds(
                _FakeRequest(
                    method="POST",
                    path="/agy-internal/model-probe",
                    headers={"Authorization": "Bearer mk-probe-err"},
                    body=req_body,
                )
            )
            _, body_ds = _resp_status_and_json(res_ds)
            self.assertFalse(body_ds["ok"])
            self.assertEqual(body_ds["statusCode"], 403)
            self.assertEqual(body_ds["httpStatus"], 403)
            self.assertEqual(body_ds["errorCode"], "VERTEX_DATA_SHARING_REQUIRED")
            self.assertIn("setPublisherModelConfig", body_ds["remediation"])

            router_ps = otel_ingest.build_internal_ops_router(acompletion_fn=_fail_partner_service)
            probe_ps = {r.path: r.endpoint for r in router_ps.routes}["/agy-internal/model-probe"]
            res_ps = await probe_ps(
                _FakeRequest(
                    method="POST",
                    path="/agy-internal/model-probe",
                    headers={"Authorization": "Bearer mk-probe-err"},
                    body=req_body,
                )
            )
            _, body_ps = _resp_status_and_json(res_ps)
            self.assertFalse(body_ps["ok"])
            self.assertEqual(body_ps["statusCode"], 403)
            self.assertEqual(body_ps["httpStatus"], 403)
            self.assertEqual(body_ps["errorCode"], "VERTEX_PARTNER_SERVICE_DISABLED")
            self.assertIn("Service Usage", body_ps["remediation"])


class PricingHintsEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def test_pricing_hints_enforces_master_key_authentication(self) -> None:
        router = otel_ingest.build_internal_ops_router(model_cost_map={})
        endpoints = {r.path: r.endpoint for r in router.routes}
        self.assertIn("/agy-internal/pricing-hints", endpoints)
        hints_ep = endpoints["/agy-internal/pricing-hints"]

        # Master key unset -> 403
        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": ""}, clear=False):
            with self.assertRaises(HTTPException) as cm_unset:
                await hints_ep(_FakeRequest(headers={"Authorization": "Bearer any"}))
            self.assertEqual(cm_unset.exception.status_code, 403)

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-pricing-secret"}, clear=False):
            # Missing auth header -> 401
            with self.assertRaises(HTTPException) as cm_401:
                await hints_ep(_FakeRequest(headers={}))
            self.assertEqual(cm_401.exception.status_code, 401)

            # Wrong master key -> 403
            with self.assertRaises(HTTPException) as cm_403:
                await hints_ep(_FakeRequest(headers={"Authorization": "Bearer wrong-key"}))
            self.assertEqual(cm_403.exception.status_code, 403)

            # Valid Bearer master key -> 200
            res_bearer = await hints_ep(
                _FakeRequest(headers={"Authorization": "Bearer mk-pricing-secret"})
            )
            st_b, body_b = _resp_status_and_json(res_bearer)
            self.assertEqual(st_b, 200)
            self.assertTrue(body_b["ok"])
            self.assertEqual(body_b["source"], "litellm_model_cost")
            self.assertEqual(body_b["count"], 0)
            self.assertEqual(body_b["models"], {})

            # Valid x-api-key master key -> 200
            res_xkey = await hints_ep(_FakeRequest(headers={"x-api-key": "mk-pricing-secret"}))
            st_x, body_x = _resp_status_and_json(res_xkey)
            self.assertEqual(st_x, 200)
            self.assertTrue(body_x["ok"])

    async def test_pricing_hints_converts_per_token_rates_and_prefers_vertex_ai_entries(self) -> None:
        fake_model_cost: Dict[str, Any] = {
            "sample_spec": {
                "input_cost_per_token": 0.0,
                "output_cost_per_token": 0.0,
            },
            # Bare entry appears BEFORE and AFTER vertex_ai entries to test order-independence
            "claude-sonnet-5-5": {
                "input_cost_per_token": 0.000009,
                "output_cost_per_token": 0.000045,
                "cache_read_input_token_cost": 0.0000009,
                "max_input_tokens": 200000,
            },
            "vertex_ai/claude-sonnet-5-5": {
                "input_cost_per_token": 0.000003,
                "output_cost_per_token": 0.000015,
                "cache_read_input_token_cost": 0.0000003,
                "max_input_tokens": 1000000,
            },
            # vertex_ai_beta vs vertex_ai vs regional vs bare for gemini
            "vertex_ai/us-central1/gemini-2.5-pro": {
                "input_cost_per_token": 0.0000025,
                "output_cost_per_token": 0.000012,
                "max_input_tokens": 1048576,
            },
            "vertex_ai_beta/gemini-2.5-pro": {
                "input_cost_per_token": 0.000002,
                "output_cost_per_token": 0.000011,
                "max_tokens": 1000000,
            },
            "vertex_ai/gemini-2.5-pro": {
                "input_cost_per_token": 0.00000125,
                "output_cost_per_token": 0.00001,
                "cache_read_input_token_cost": 0.0000003125,
                "max_input_tokens": 1048576,
            },
            "gemini-2.5-pro": {
                "input_cost_per_token": 0.000005,
                "output_cost_per_token": 0.00002,
            },
            # vertex_ai_beta-only entry falling back to max_tokens
            "vertex_ai_beta/gemini-2.5-flash-lite": {
                "input_cost_per_token": 0.0000001,
                "output_cost_per_token": 0.0000004,
                "max_tokens": 1048576,
            },
            # Publisher-scoped Vertex AI MaaS models
            "vertex_ai/meta/llama-4-maverick-17b-128e-instruct-maas": {
                "input_cost_per_token": 0.00000035,
                "output_cost_per_token": 0.00000115,
                "cache_read_input_token_cost": 0.00000009,
                "max_input_tokens": 1048576,
            },
            "llama-4-maverick-17b-128e-instruct-maas": {
                "input_cost_per_token": 0.0000099,
                "output_cost_per_token": 0.0000199,
            },
            "vertex_ai/deepseek-ai/deepseek-r1-0528-maas": {
                "input_cost_per_token": 0.00000135,
                "output_cost_per_token": 0.0000054,
                "max_input_tokens": 163840,
            },
            # Versioned Vertex AI Anthropic slug (populates exact + unversioned alias)
            "vertex_ai/claude-opus-5-5@20260101": {
                "input_cost_per_token": 0.000004,
                "output_cost_per_token": 0.00002,
                "cache_read_input_token_cost": 0.0000002,
                "max_input_tokens": 200000,
            },
            # Clean bare fallback slugs across Model Garden families
            "deepseek-v3.2-maas": {
                "input_cost_per_token": 0.00000056,
                "output_cost_per_token": 0.00000168,
            },
            "mistral-large-2411": {
                "input_cost_per_token": 0.000002,
                "output_cost_per_token": 0.000006,
                "max_input_tokens": 128000,
            },
            "grok-4.20-reasoning": {
                "input_cost_per_token": 0.000003,
                "output_cost_per_token": 0.000015,
            },
            "glm-5.2-maas": {
                "input_cost_per_token": 0.0000006,
                "output_cost_per_token": 0.0000022,
            },
            "qwen3-coder-480b-a35b-instruct-maas": {
                "input_cost_per_token": 0.000001,
                "output_cost_per_token": 0.000004,
            },
            "gpt-oss-120b-maas": {
                "input_cost_per_token": 0.00000025,
                "output_cost_per_token": 0.000001,
            },
            # Entries that MUST be excluded
            "openai/gpt-4o": {
                "input_cost_per_token": 0.0000025,
                "output_cost_per_token": 0.00001,
            },
            "bedrock/anthropic.claude-3-5-sonnet": {
                "input_cost_per_token": 0.000003,
                "output_cost_per_token": 0.000015,
            },
            "vertex_ai/imagen-3.0-generate-002": {
                "mode": "image_generation",
                "input_cost_per_image": 0.03,
            },
            "vertex_ai/text-embedding-005": {
                "mode": "embedding",
                "input_cost_per_token": 0.000000025,
                "output_cost_per_token": 0.0,
            },
            "vertex_ai/malformed-entry": {
                "input_cost_per_token": "not-a-number",
                "output_cost_per_token": float("nan"),
            },
        }

        fake_litellm = types.ModuleType("litellm")
        fake_litellm.model_cost = fake_model_cost  # type: ignore[attr-defined]

        router = otel_ingest.build_internal_ops_router()
        hints_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/pricing-hints"]

        with (
            mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-hints"}, clear=False),
            mock.patch.dict(sys.modules, {"litellm": fake_litellm}),
        ):
            res = await hints_ep(_FakeRequest(headers={"Authorization": "Bearer mk-hints"}))
            st, body = _resp_status_and_json(res)

        self.assertEqual(st, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["source"], "litellm_model_cost")
        models = body["models"]
        self.assertEqual(body["count"], len(models))

        # vertex_ai/ strictly wins over bare claude-sonnet-5-5
        self.assertEqual(
            models["claude-sonnet-5-5"],
            {
                "inputUsdPer1m": 3.0,
                "outputUsdPer1m": 15.0,
                "cachedInputUsdPer1m": 0.3,
                "maxInputTokens": 1000000,
            },
        )
        # vertex_ai/ strictly wins over vertex_ai_beta/, regional, and bare gemini-2.5-pro
        self.assertEqual(
            models["gemini-2.5-pro"],
            {
                "inputUsdPer1m": 1.25,
                "outputUsdPer1m": 10.0,
                "cachedInputUsdPer1m": 0.3125,
                "maxInputTokens": 1048576,
            },
        )
        # vertex_ai_beta fallback with max_tokens
        self.assertEqual(
            models["gemini-2.5-flash-lite"],
            {
                "inputUsdPer1m": 0.1,
                "outputUsdPer1m": 0.4,
                "cachedInputUsdPer1m": None,
                "maxInputTokens": 1048576,
            },
        )
        # Publisher-prefixed Vertex AI entry wins over bare duplicate and exposes both bare & publisher/slug keys
        expected_llama = {
            "inputUsdPer1m": 0.35,
            "outputUsdPer1m": 1.15,
            "cachedInputUsdPer1m": 0.09,
            "maxInputTokens": 1048576,
        }
        self.assertEqual(models["llama-4-maverick-17b-128e-instruct-maas"], expected_llama)
        self.assertEqual(models["meta/llama-4-maverick-17b-128e-instruct-maas"], expected_llama)
        self.assertEqual(models["deepseek-r1-0528-maas"]["inputUsdPer1m"], 1.35)
        self.assertEqual(models["deepseek-ai/deepseek-r1-0528-maas"]["outputUsdPer1m"], 5.4)

        # Versioned Anthropic Vertex slug exposes both versioned and unversioned lookup keys
        self.assertEqual(models["claude-opus-5-5@20260101"]["inputUsdPer1m"], 4.0)
        self.assertEqual(models["claude-opus-5-5"]["outputUsdPer1m"], 20.0)

        # Bare Model Garden family fallbacks included
        self.assertEqual(models["deepseek-v3.2-maas"]["inputUsdPer1m"], 0.56)
        self.assertEqual(models["mistral-large-2411"]["outputUsdPer1m"], 6.0)
        self.assertEqual(models["grok-4.20-reasoning"]["inputUsdPer1m"], 3.0)
        self.assertEqual(models["glm-5.2-maas"]["outputUsdPer1m"], 2.2)
        self.assertEqual(models["qwen3-coder-480b-a35b-instruct-maas"]["outputUsdPer1m"], 4.0)
        self.assertEqual(models["gpt-oss-120b-maas"]["inputUsdPer1m"], 0.25)

        # Excluded entries never appear
        for excluded in (
            "sample_spec",
            "gpt-4o",
            "openai/gpt-4o",
            "anthropic.claude-3-5-sonnet",
            "bedrock/anthropic.claude-3-5-sonnet",
            "imagen-3.0-generate-002",
            "text-embedding-005",
            "malformed-entry",
        ):
            self.assertNotIn(excluded, models)

    async def test_pricing_hints_never_crashes_when_litellm_stubbed_or_empty(self) -> None:
        router = otel_ingest.build_internal_ops_router()
        hints_ep = {r.path: r.endpoint for r in router.routes}["/agy-internal/pricing-hints"]

        # 1. Stubbed litellm module without `model_cost` attribute
        stub_no_attr = types.ModuleType("litellm")
        # 2. Stubbed litellm module with `model_cost = None`
        stub_none = types.ModuleType("litellm")
        stub_none.model_cost = None  # type: ignore[attr-defined]
        # 3. Stubbed litellm module with `model_cost = {}`
        stub_empty = types.ModuleType("litellm")
        stub_empty.model_cost = {}  # type: ignore[attr-defined]

        with mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-safe"}, clear=False):
            for mod in (stub_no_attr, stub_none, stub_empty):
                with mock.patch.dict(sys.modules, {"litellm": mod}):
                    res = await hints_ep(_FakeRequest(headers={"Authorization": "Bearer mk-safe"}))
                    st, body = _resp_status_and_json(res)
                    self.assertEqual(st, 200)
                    self.assertEqual(
                        body,
                        {"ok": True, "source": "litellm_model_cost", "count": 0, "models": {}},
                    )

    def test_try_register_routes_mounts_pricing_hints_get_route(self) -> None:
        class _FakeApp:
            def __init__(self) -> None:
                self.routes = []

            def include_router(self, router: Any) -> None:
                self.routes.extend(router.routes)

        fake_app = _FakeApp()
        fake_proxy_server = SimpleNamespace(app=fake_app)
        prev_reg = otel_ingest._routes_registered
        otel_ingest._routes_registered = False
        try:
            with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy_server}):
                ok = otel_ingest.try_register_routes()
            self.assertTrue(ok)
            pricing_routes = [r for r in fake_app.routes if r.path == "/agy-internal/pricing-hints"]
            self.assertEqual(len(pricing_routes), 1)
            self.assertIn("GET", pricing_routes[0].methods)
            self.assertFalse(otel_ingest.is_blocked_public_admin_path("/agy-internal/pricing-hints"))
        finally:
            otel_ingest._routes_registered = prev_reg


if __name__ == "__main__":
    unittest.main()
