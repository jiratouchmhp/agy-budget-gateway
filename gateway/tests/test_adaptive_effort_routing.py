"""Unit tests for universal zero-hardcode adaptive effort routing & Tier 3 /v1beta/models discovery.

Covers:
1. `_extract_model_effort_suffix` + `-max` suffix normalization & `THINKING_LEVEL_TO_BUDGET["MAX"]`.
2. Adaptive effort-suffix routing in `AntigravityCompatCallback.async_pre_call_hook` for future/3P/custom
   models (`gemini-5-nova-xhigh`, `claude-opus-5-5-max`, `gpt-6.2-sol-high`, `custom-vllm-medium`),
   injecting `thinkingLevel` / `thinkingBudget` / `reasoning_effort` without overwriting explicit caller
   values, preserving explicit distinct suffixed models (`o3-mini-high`, `qwen-max`), and ensuring
   FinOps/budget/allowlist normalization to canonical `<base>` with zero spend fragmentation.
3. GenAI `/v1beta/models/<base>-<effort>:streamGenerateContent` & `:generateContent` ASGI path rewrite
   + JSON body `thinkingConfig` injection + RFC 9449 DPoP `_agy_original_path` compatibility.
4. Adaptive Tier 3 `GET /v1beta/models` effort expansion (mirroring `packages/shared/src/modelEffort.ts`,
   including Redis `effort_levels: "[]"` disable override and custom levels) while keeping `GET /v1/models`
   canonical.
"""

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
import custom_auth  # noqa: E402
import otel_ingest  # noqa: E402


class _FakePipeline:
    def __init__(self, parent: "_EffortFakeRedis") -> None:
        self._parent = parent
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


class _EffortFakeRedis:
    def __init__(
        self,
        *,
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        check_result: Optional[List[Any]] = None,
    ) -> None:
        self.hashes: Dict[str, Dict[str, str]] = {k: dict(v) for k, v in (hashes or {}).items()}
        self.check_result = list(check_result or ["ALLOW", "", 15, ""])
        self.eval_calls: List[Dict[str, Any]] = []

    def pipeline(self, transaction: bool = False) -> _FakePipeline:
        return _FakePipeline(self)

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.hashes.get(key, {}).get(field)

    async def get(self, key: str) -> Optional[str]:
        return None

    async def script_load(self, script: str) -> str:
        return "sha-effort-test"

    async def evalsha(self, sha: str, numkeys: int, *args: Any) -> Any:
        self.eval_calls.append({"sha": sha, "numkeys": numkeys, "args": args})
        return list(self.check_result)


async def _run_asgi_with_body(
    app: Any,
    *,
    method: str = "GET",
    path: str = "/v1/models",
    raw_path: Optional[bytes] = None,
    query_string: bytes = b"",
    headers: Optional[Dict[str, str]] = None,
    body_chunks: Optional[List[bytes]] = None,
) -> Tuple[int, Dict[str, str], bytes]:
    chunks = list(body_chunks) if body_chunks is not None else [b""]
    total_len = sum(len(c) for c in chunks)
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    if method.upper() == "POST" and not any(k == b"content-length" for k, _ in raw_headers):
        raw_headers.append((b"content-length", str(total_len).encode("ascii")))

    scope: Dict[str, Any] = {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": query_string,
        "headers": raw_headers,
    }
    if raw_path is not None:
        scope["raw_path"] = raw_path

    idx = 0

    async def _recv() -> Dict[str, Any]:
        nonlocal idx
        if idx < len(chunks):
            chunk = chunks[idx]
            idx += 1
            return {
                "type": "http.request",
                "body": chunk,
                "more_body": idx < len(chunks),
            }
        return {"type": "http.disconnect"}

    sent: List[Dict[str, Any]] = []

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


def _make_user_key() -> Dict[str, Any]:
    return {
        "api_key": "dpop:dev-effort-test",
        "user_id": "u-alice",
        "team_id": "team-platform",
        "metadata": {
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-platform",
            "user_id": "u-alice",
            "user_email": "alice@corp.internal",
            "auth_phase": "citizen_dpop",
        },
    }


class TestEffortSuffixExtractionAndConstants(unittest.TestCase):
    def test_effort_suffixes_order_and_thinking_budget_max(self) -> None:
        self.assertEqual(
            callbacks.EFFORT_SUFFIXES,
            ("-xhigh", "-low", "-medium", "-high", "-max", "-thinking"),
        )
        self.assertEqual(callbacks.THINKING_LEVEL_TO_BUDGET["MAX"], 32768)
        self.assertEqual(callbacks.THINKING_LEVEL_TO_BUDGET["XHIGH"], 32768)
        self.assertEqual(callbacks.THINKING_LEVEL_TO_BUDGET["HIGH"], 16384)
        self.assertEqual(callbacks.THINKING_LEVEL_TO_BUDGET["MEDIUM"], 8192)
        self.assertEqual(callbacks.THINKING_LEVEL_TO_BUDGET["LOW"], 2048)

    def test_extract_model_effort_suffix_variants(self) -> None:
        cases = {
            "gemini-5-nova-low": ("gemini-5-nova", "low"),
            "gemini-5-nova-medium": ("gemini-5-nova", "medium"),
            "gemini-5-nova-high": ("gemini-5-nova", "high"),
            "gemini-5-nova-xhigh": ("gemini-5-nova", "xhigh"),
            "vertex_ai/gemini-5-nova-XHIGH": ("gemini-5-nova", "xhigh"),
            "projects/p/locations/global/publishers/google/models/gemini-5-nova-high:streamGenerateContent": (
                "gemini-5-nova",
                "high",
            ),
            "claude-opus-5-5-max": ("claude-opus-5-5", "max"),
            "anthropic/claude-opus-5-5-MAX": ("claude-opus-5-5", "max"),
            "models/gpt-6.2-sol-high:generateContent": ("gpt-6.2-sol", "high"),
            "openai/custom-vllm-medium": ("custom-vllm", "medium"),
            "gemini-4-neon": ("gemini-4-neon", None),
            "minimax-m1": ("minimax-m1", None),
            "claude-opus-5-5-thinking": ("claude-opus-5-5-thinking", None),
            "-high": ("-high", None),
            "": ("", None),
            None: ("", None),
        }
        for raw, expected in cases.items():
            self.assertEqual(
                callbacks._extract_model_effort_suffix(raw),
                expected,
                f"Mismatch for raw_model={raw!r}",
            )

    def test_normalize_model_id_strips_max_suffix(self) -> None:
        self.assertEqual(callbacks._normalize_model_id("claude-opus-5-5-max"), "claude-opus-5-5")
        self.assertEqual(
            callbacks._normalize_model_id("anthropic/claude-opus-5-5-MAX"), "claude-opus-5-5"
        )
        self.assertEqual(
            callbacks._normalize_model_id("models/claude-opus-6-max:streamGenerateContent"),
            "claude-opus-6",
        )
        self.assertEqual(callbacks._normalize_model_id("minimax-m1"), "minimax-m1")


class TestAdaptiveEffortRoutingInPreCallHook(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.cb = callbacks.AntigravityCompatCallback()
        self.fake_router = SimpleNamespace(
            model_list=[
                {"model_name": "gemini-5-nova"},
                {"model_name": "claude-opus-5-5"},
                {"model_name": "gpt-6.2-sol"},
                {"model_name": "custom-vllm"},
                {"model_name": "o3-mini-high"},
                {"model_name": "o3-mini"},
                {"model_name": "gemini-helium"},
            ]
        )
        self.fake_proxy_server = SimpleNamespace(llm_router=self.fake_router)

    async def test_gemini_future_model_rewrites_to_base_and_injects_thinking_level(self) -> None:
        with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": self.fake_proxy_server}):
            data = {
                "model": "gemini-5-nova-xhigh",
                "contents": [{"role": "user", "parts": [{"text": "Analyze architecture"}]}],
            }
            out = await self.cb.async_pre_call_hook({}, None, data, "generate_content")
            self.assertEqual(out["model"], "gemini-5-nova")
            self.assertEqual(
                out["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                "XHIGH",
            )

            # Gemini -max maps safely to XHIGH
            data_max = {
                "model": "vertex_ai/gemini-5-nova-max",
                "generationConfig": {"temperature": 0.2},
            }
            out_max = await self.cb.async_pre_call_hook({}, None, data_max, "completion")
            self.assertEqual(out_max["model"], "gemini-5-nova")
            self.assertEqual(out_max["generationConfig"]["temperature"], 0.2)
            self.assertEqual(
                out_max["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                "XHIGH",
            )

            # Explicit caller thinkingLevel is NEVER overwritten
            data_explicit = {
                "model": "gemini-5-nova-xhigh",
                "generationConfig": {"thinkingConfig": {"thinkingLevel": "LOW"}},
            }
            out_explicit = await self.cb.async_pre_call_hook({}, None, data_explicit, "generate_content")
            self.assertEqual(out_explicit["model"], "gemini-5-nova")
            self.assertEqual(
                out_explicit["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                "LOW",
            )

            # Explicit caller thinkingBudget=0 is NEVER overwritten
            data_zero = {
                "model": "gemini-5-nova-high",
                "generationConfig": {"thinkingConfig": {"thinkingBudget": 0}},
            }
            out_zero = await self.cb.async_pre_call_hook({}, None, data_zero, "generate_content")
            self.assertEqual(out_zero["model"], "gemini-5-nova")
            self.assertEqual(out_zero["generationConfig"]["thinkingConfig"], {"thinkingBudget": 0})

    async def test_3p_claude_gpt_and_custom_vllm_rewrite_and_inject_effort(self) -> None:
        with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": self.fake_proxy_server}):
            # 1. Claude Opus 5.5 -max on GenAI wire -> thinkingBudget 32768
            claude_genai = {
                "model": "claude-opus-5-5-max",
                "contents": [{"role": "user", "parts": [{"text": "Deep audit"}]}],
                "generationConfig": {"temperature": 0.1},
            }
            out_cg = await self.cb.async_pre_call_hook({}, None, claude_genai, "generate_content")
            self.assertEqual(out_cg["model"], "claude-opus-5-5")
            self.assertEqual(
                out_cg["generationConfig"]["thinkingConfig"]["thinkingBudget"],
                32768,
            )
            self.assertNotIn("thinkingLevel", out_cg["generationConfig"]["thinkingConfig"])

            # 2. Claude Opus 5.5 -max with caller thinkingLevel: LOW -> caller choice translated (2048)
            claude_caller_low = {
                "model": "claude-opus-5-5-max",
                "generationConfig": {"thinkingConfig": {"thinkingLevel": "LOW"}},
            }
            out_cl = await self.cb.async_pre_call_hook({}, None, claude_caller_low, "generate_content")
            self.assertEqual(out_cl["model"], "claude-opus-5-5")
            self.assertEqual(
                out_cl["generationConfig"]["thinkingConfig"]["thinkingBudget"],
                2048,
            )

            # 2b. `agy` sends Max as numeric thinkingLevel 200 -> must stay above High (16384)
            claude_numeric_max = {
                "model": "claude-opus-5-5-max",
                "contents": [{"role": "user", "parts": [{"text": "Deep audit"}]}],
                "generationConfig": {
                    "thinkingConfig": {"includeThoughts": True, "thinkingLevel": 200}
                },
            }
            out_cn = await self.cb.async_pre_call_hook({}, None, claude_numeric_max, "generate_content")
            self.assertEqual(out_cn["model"], "claude-opus-5-5")
            self.assertEqual(
                out_cn["generationConfig"]["thinkingConfig"],
                {"includeThoughts": True, "thinkingBudget": 32768},
            )

            # 3. Claude Opus 5.5 -max on OpenAI Chat Completions wire -> reasoning_effort="high"
            claude_oai = {
                "model": "claude-opus-5-5-max",
                "messages": [{"role": "user", "content": "Hello"}],
            }
            out_co = await self.cb.async_pre_call_hook({}, None, claude_oai, "completion")
            self.assertEqual(out_co["model"], "claude-opus-5-5")
            self.assertEqual(out_co["reasoning_effort"], "high")

            # 4. GPT 6.2 Sol -high on OpenAI wire -> reasoning_effort="high"
            gpt_oai = {
                "model": "gpt-6.2-sol-high",
                "messages": [{"role": "user", "content": "Solve this"}],
            }
            out_gpt = await self.cb.async_pre_call_hook({}, None, gpt_oai, "completion")
            self.assertEqual(out_gpt["model"], "gpt-6.2-sol")
            self.assertEqual(out_gpt["reasoning_effort"], "high")

            # 5. Custom vLLM -medium on OpenAI wire -> reasoning_effort="medium"
            vllm_oai = {
                "model": "custom-vllm-medium",
                "messages": [{"role": "user", "content": "Summarize"}],
            }
            out_vllm = await self.cb.async_pre_call_hook({}, None, vllm_oai, "completion")
            self.assertEqual(out_vllm["model"], "custom-vllm")
            self.assertEqual(out_vllm["reasoning_effort"], "medium")

            # 6. Explicit caller reasoning_effort is NEVER overwritten
            gpt_explicit = {
                "model": "gpt-6.2-sol-high",
                "messages": [{"role": "user", "content": "Fast answer"}],
                "reasoning_effort": "low",
            }
            out_ge = await self.cb.async_pre_call_hook({}, None, gpt_explicit, "completion")
            self.assertEqual(out_ge["model"], "gpt-6.2-sol")
            self.assertEqual(out_ge["reasoning_effort"], "low")

            # 7. Gemini future model on OpenAI Chat Completions wire -> reasoning_effort="high"
            gem_oai = {
                "model": "gemini-5-nova-xhigh",
                "messages": [{"role": "user", "content": "Compare"}],
            }
            out_go = await self.cb.async_pre_call_hook({}, None, gem_oai, "completion")
            self.assertEqual(out_go["model"], "gemini-5-nova")
            self.assertEqual(out_go["reasoning_effort"], "high")

    async def test_preserves_explicit_distinct_suffixed_models_and_unknown_models(self) -> None:
        with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": self.fake_proxy_server}):
            # `o3-mini-high` is explicitly loaded in llm_router.model_list -> DO NOT rewrite
            explicit_o3 = {
                "model": "o3-mini-high",
                "messages": [{"role": "user", "content": "hi"}],
            }
            out_o3 = await self.cb.async_pre_call_hook({}, None, explicit_o3, "completion")
            self.assertEqual(out_o3["model"], "o3-mini-high")
            self.assertNotIn("reasoning_effort", out_o3)

            # Unknown model whose base is NOT in router -> DO NOT rewrite
            unknown = {
                "model": "nonexistent-model-high",
                "messages": [{"role": "user", "content": "hi"}],
            }
            out_unk = await self.cb.async_pre_call_hook({}, None, unknown, "completion")
            self.assertEqual(out_unk["model"], "nonexistent-model-high")
            self.assertNotIn("reasoning_effort", out_unk)

    async def test_redis_fallback_when_router_absent_and_budget_finops_canonicalization(self) -> None:
        fake_redis = _EffortFakeRedis(
            hashes={
                "agy:model:claude-opus-5-5": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "anthropic",
                    "input_usd_per_1m": "4.0",
                    "output_usd_per_1m": "20.0",
                    "cached_input_usd_per_1m": "0.2",
                },
                "agy:model:qwen-max": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "qwen",
                },
                "agy:model:qwen": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "qwen",
                },
                "agy:policy:org:org-acme": {
                    "allowed_models_json": json.dumps(["claude-opus-5-5"]),
                },
            }
        )
        compat = callbacks.AntigravityCompatCallback(redis_client=fake_redis)
        budget_cb = callbacks.HierarchicalBudgetCallback()
        budget_cb._redis = fake_redis
        budget_cb._lua_sha = "sha-effort-test"

        with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": SimpleNamespace(llm_router=None)}):
            # Explicit distinct Redis model `qwen-max` is NOT rewritten even though `qwen` exists
            qwen_data = {"model": "qwen-max", "messages": [{"role": "user", "content": "hi"}]}
            out_q = await compat.async_pre_call_hook({}, None, qwen_data, "completion")
            self.assertEqual(out_q["model"], "qwen-max")
            self.assertNotIn("reasoning_effort", out_q)

            # `claude-opus-5-5-max` rewrites via Redis fallback & normalizes cleanly in budget/FinOps
            payload = {
                "model": "claude-opus-5-5-max",
                "contents": [{"role": "user", "parts": [{"text": "Audit"}]}],
            }
            out_compat = await compat.async_pre_call_hook({}, None, payload, "generate_content")
            self.assertEqual(out_compat["model"], "claude-opus-5-5")
            self.assertEqual(
                out_compat["generationConfig"]["thinkingConfig"]["thinkingBudget"],
                32768,
            )

            out_budget = await budget_cb.async_pre_call_hook(
                _make_user_key(), None, out_compat, "generate_content"
            )
            self.assertEqual(out_budget["metadata"]["_agy_ctx"]["requested_model"], "claude-opus-5-5")
            self.assertEqual(out_budget["metadata"]["_agy_ctx"]["served_model"], "claude-opus-5-5")

            # Direct budget check on `-max` without compat also normalizes cleanly
            direct_budget = await budget_cb.async_pre_call_hook(
                _make_user_key(),
                None,
                {"model": "anthropic/claude-opus-5-5-max", "messages": [{"role": "user", "content": "x"}]},
                "completion",
            )
            self.assertEqual(
                direct_budget["metadata"]["_agy_ctx"]["requested_model"],
                "claude-opus-5-5",
            )
            self.assertEqual(
                callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
                    model_id="claude-opus-5-5-max",
                    input_tokens=100_000,
                    output_tokens=10_000,
                    cached_tokens=0,
                    thinking_tokens=0,
                ),
                callbacks.HierarchicalBudgetCallback._compute_cost_micro_usd(
                    model_id="claude-opus-5-5",
                    input_tokens=100_000,
                    output_tokens=10_000,
                    cached_tokens=0,
                    thinking_tokens=0,
                ),
            )


class TestGenAiAsgiPathRewriteAndDpopCompatibility(unittest.IsolatedAsyncioTestCase):
    async def test_asgi_rewrites_genai_effort_path_and_injects_thinking_config(self) -> None:
        captured: List[Dict[str, Any]] = []

        async def _downstream(scope: Any, receive: Any, send: Any) -> None:
            chunks: List[bytes] = []
            while True:
                msg = await receive()
                if msg.get("type") == "http.request":
                    chunks.append(bytes(msg.get("body") or b""))
                    if not msg.get("more_body", False):
                        break
                else:
                    break
            raw_body = b"".join(chunks)
            hdrs = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers") or []}
            captured.append({
                "path": scope.get("path"),
                "raw_path": scope.get("raw_path"),
                "original_path": scope.get("_agy_original_path"),
                "headers": hdrs,
                "body": json.loads(raw_body.decode("utf-8")) if raw_body else None,
                "body_len": len(raw_body),
            })
            resp = b'{"ok":true}'
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": resp})

        fake_router = SimpleNamespace(
            model_list=[
                {"model_name": "gemini-5-nova"},
                {"model_name": "claude-opus-5-5"},
                {"model_name": "custom-vllm"},
                {"model_name": "o3-mini-high"},
            ]
        )
        fake_proxy_server = SimpleNamespace(llm_router=fake_router)
        app = otel_ingest._AdminUiLockdownASGI(_downstream)

        with mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy_server}):
            auth_hdr = {"Authorization": "Bearer sk-test-effort"}

            # 0. Unauthenticated effort-suffixed POST fails closed with HTTP 401 (GW-04)
            st0, _, _ = await _run_asgi_with_body(
                app,
                method="POST",
                path="/v1beta/models/gemini-5-nova-xhigh:streamGenerateContent",
                body_chunks=[b'{"contents":[]}'],
            )
            self.assertEqual(st0, 401)
            self.assertEqual(captured, [])

            # 1. Gemini future model on :streamGenerateContent (chunked input body) -> rewrites + thinkingLevel
            req_bytes = json.dumps({
                "contents": [{"role": "user", "parts": [{"text": "Explain"}]}],
            }).encode("utf-8")
            st1, _, _ = await _run_asgi_with_body(
                app,
                method="POST",
                path="/v1beta/models/gemini-5-nova-xhigh:streamGenerateContent",
                raw_path=b"/v1beta/models/gemini-5-nova-xhigh:streamGenerateContent",
                query_string=b"alt=sse",
                headers=auth_hdr,
                body_chunks=[req_bytes[:15], req_bytes[15:]],
            )
            self.assertEqual(st1, 200)
            self.assertEqual(captured[-1]["path"], "/v1beta/models/gemini-5-nova:streamGenerateContent")
            self.assertEqual(
                captured[-1]["raw_path"],
                b"/v1beta/models/gemini-5-nova:streamGenerateContent",
            )
            self.assertEqual(
                captured[-1]["original_path"],
                "/v1beta/models/gemini-5-nova-xhigh:streamGenerateContent",
            )
            self.assertEqual(
                captured[-1]["body"]["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                "XHIGH",
            )
            self.assertEqual(
                int(captured[-1]["headers"]["content-length"]),
                captured[-1]["body_len"],
            )

            # 2. 3P Claude -max on :generateContent -> rewrites + thinkingBudget 32768
            st2, _, _ = await _run_asgi_with_body(
                app,
                method="POST",
                path="/v1beta/models/claude-opus-5-5-max:generateContent",
                headers=auth_hdr,
                body_chunks=[json.dumps({"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}).encode("utf-8")],
            )
            self.assertEqual(st2, 200)
            self.assertEqual(captured[-1]["path"], "/v1beta/models/claude-opus-5-5:generateContent")
            self.assertEqual(
                captured[-1]["body"]["generationConfig"]["thinkingConfig"]["thinkingBudget"],
                32768,
            )

            # 3. Custom vLLM -medium on :streamGenerateContent -> rewrites + thinkingBudget 8192
            st3, _, _ = await _run_asgi_with_body(
                app,
                method="POST",
                path="/v1beta/models/custom-vllm-medium:streamGenerateContent",
                headers=auth_hdr,
                body_chunks=[json.dumps({"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}).encode("utf-8")],
            )
            self.assertEqual(st3, 200)
            self.assertEqual(captured[-1]["path"], "/v1beta/models/custom-vllm:streamGenerateContent")
            self.assertEqual(
                captured[-1]["body"]["generationConfig"]["thinkingConfig"]["thinkingBudget"],
                8192,
            )

            # 4. Caller already supplied thinkingLevel -> path rewrites, explicit caller value preserved
            st4, _, _ = await _run_asgi_with_body(
                app,
                method="POST",
                path="/v1beta/models/gemini-5-nova-xhigh:streamGenerateContent",
                headers=auth_hdr,
                body_chunks=[
                    json.dumps({
                        "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
                        "generationConfig": {"thinkingConfig": {"thinkingLevel": "LOW"}},
                    }).encode("utf-8")
                ],
            )
            self.assertEqual(st4, 200)
            self.assertEqual(captured[-1]["path"], "/v1beta/models/gemini-5-nova:streamGenerateContent")
            self.assertEqual(
                captured[-1]["body"]["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                "LOW",
            )

            # 5. Explicitly distinct registered model `o3-mini-high` -> untouched pass-through
            st5, _, _ = await _run_asgi_with_body(
                app,
                method="POST",
                path="/v1beta/models/o3-mini-high:generateContent",
                headers=auth_hdr,
                body_chunks=[json.dumps({"contents": []}).encode("utf-8")],
            )
            self.assertEqual(st5, 200)
            self.assertEqual(captured[-1]["path"], "/v1beta/models/o3-mini-high:generateContent")
            self.assertIsNone(captured[-1]["original_path"])
            self.assertNotIn("generationConfig", captured[-1]["body"])

    async def test_custom_auth_extract_request_path_uses_original_path_for_dpop_htu(self) -> None:
        # Simulate FastAPI Request built from rewritten ASGI scope
        fake_req = SimpleNamespace(
            url=SimpleNamespace(path="/v1beta/models/gemini-5-nova:streamGenerateContent"),
            scope={
                "path": "/v1beta/models/gemini-5-nova:streamGenerateContent",
                "_agy_original_path": "/v1beta/models/gemini-5-nova-xhigh:streamGenerateContent",
            },
        )
        self.assertEqual(
            custom_auth._extract_request_path(fake_req),
            "/v1beta/models/gemini-5-nova-xhigh:streamGenerateContent",
        )

        # Without _agy_original_path, standard request.url.path is returned
        normal_req = SimpleNamespace(
            url=SimpleNamespace(path="/v1beta/models/gemini-4-neon:streamGenerateContent"),
            scope={"path": "/v1beta/models/gemini-4-neon:streamGenerateContent"},
        )
        self.assertEqual(
            custom_auth._extract_request_path(normal_req),
            "/v1beta/models/gemini-4-neon:streamGenerateContent",
        )


class TestTier3AdaptiveV1BetaModelsDiscovery(unittest.IsolatedAsyncioTestCase):
    def test_resolve_model_effort_levels_mirrors_shared_model_effort(self) -> None:
        resolve = otel_ingest._resolve_model_effort_levels

        # Explicit overrides win first (list or JSON string)
        self.assertEqual(resolve("gemini-4-neon", "google", "pro", []), [])
        self.assertEqual(resolve("gemini-4-neon", "google", "pro", "[]"), [])
        self.assertEqual(
            resolve("claude-haiku-5-5", "anthropic", "flash_lite", '["max", "low", "max"]'),
            ["low", "max"],
        )
        # Empty / null string means Auto
        self.assertEqual(
            resolve("gemini-5-nova", "google", "pro", ""),
            ["low", "medium", "high", "xhigh"],
        )
        self.assertEqual(
            resolve("gemini-5-nova", "google", "pro", "null"),
            ["low", "medium", "high", "xhigh"],
        )

        # Already-suffixed model IDs never double-expand
        for suffixed in ("gemini-4-neon-high", "claude-opus-5-5-max", "o3-mini-high"):
            self.assertEqual(resolve(suffixed, "google", "pro", None), [])

        # Non-reasoning / flash_lite / utility exclusions
        for mid, prov, tier in (
            ("claude-haiku-5-5", "anthropic", "flash_lite"),
            ("gemini-3.1-flash-lite", "google", "flash"),
            ("gpt-4o-mini", "openai", "flash"),
            ("text-embedding-005", "google", "pro"),
            ("imagen-3.0-generate", "google", "pro"),
            ("whisper-1", "openai", "pro"),
        ):
            self.assertEqual(resolve(mid, prov, tier, None), [], f"Expected [] for {mid}")
        self.assertEqual(
            resolve("gemini-4-neon", "google", "pro", None, supports_thinking=False),
            [],
        )

        # Provider + tier adaptive patterns (future models included, zero hardcode)
        self.assertEqual(
            resolve("claude-opus-6", "anthropic", "frontier", None),
            ["low", "medium", "high", "max"],
        )
        self.assertEqual(
            resolve("gemini-4-carbon", "google", "frontier", None),
            ["low", "medium", "high"],
        )
        self.assertEqual(
            resolve("gemini-5-ultra", "google", "frontier", None),
            ["low", "medium", "high"],
        )
        self.assertEqual(
            resolve("gemini-5-nova", "google", "pro", None),
            ["low", "medium", "high", "xhigh"],
        )
        self.assertEqual(
            resolve("gemini-4-neon", "google", "frontier", None),
            ["low", "medium", "high", "xhigh"],
        )
        self.assertEqual(
            resolve("gpt-6.2-sol", "openai", "pro", None),
            ["low", "medium", "high", "xhigh"],
        )
        self.assertEqual(
            resolve("grok-4.7", "xai", "pro", None),
            ["low", "medium", "high", "xhigh"],
        )
        self.assertEqual(
            resolve("deepseek-r1", "deepseek", "frontier", None),
            ["low", "medium", "high"],
        )
        self.assertEqual(
            resolve("custom-vllm-reasoner", "custom_openai", "pro", None),
            ["low", "medium", "high"],
        )
        self.assertEqual(
            resolve("custom-plain-chat", "custom_openai", "pro", None),
            [],
        )

    def test_clean_base_model_display_name(self) -> None:
        clean = otel_ingest._clean_base_model_display_name
        self.assertEqual(clean("Gemini 4 Hydrogen (Workhorse)", "gemini-4-hydrogen"), "Gemini 4 Hydrogen")
        self.assertEqual(clean("Gemini 4 Neon (Balanced Pro)", "gemini-4-neon"), "Gemini 4 Neon")
        self.assertEqual(
            clean("Gemini 4 Carbon (Frontier Reasoning)", "gemini-4-carbon"),
            "Gemini 4 Carbon",
        )
        self.assertEqual(clean("Gemini 4 Neon (High)", "gemini-4-neon"), "Gemini 4 Neon")
        self.assertEqual(clean("Custom Model (EU-West)", "custom-eu"), "Custom Model (EU-West)")
        self.assertEqual(clean(None, "gemini-5-nova"), "gemini-5-nova")

    async def test_v1beta_models_expands_adaptively_with_redis_overrides_while_v1_stays_canonical(
        self,
    ) -> None:
        otel_ingest._clear_model_catalog_scan_cache()
        fake_redis = _EffortFakeRedis(
            hashes={
                "agy:model:gemini-5-nova": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "google",
                    "tier": "pro",
                    "display_name": "Gemini 5 Nova (Balanced Pro)",
                },
                "agy:model:gemini-4-carbon": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "google",
                    "tier": "frontier",
                    "display_name": "Gemini 4 Carbon (Frontier Reasoning)",
                },
                "agy:model:claude-opus-5-5": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "anthropic",
                    "tier": "frontier",
                    "display_name": "Claude Opus 5.5",
                },
                "agy:model:claude-haiku-5-5": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "anthropic",
                    "tier": "flash_lite",
                    "display_name": "Claude Haiku 5.5",
                },
                "agy:model:disabled-effort-model": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "google",
                    "tier": "pro",
                    "display_name": "Gemini Flat Override",
                    "effort_levels": "[]",
                },
                "agy:model:custom-effort-model": {
                    "enabled": "true",
                    "lifecycle_status": "active",
                    "provider": "custom_openai",
                    "tier": "pro",
                    "display_name": "Custom Enterprise Model (Workhorse)",
                    "effort_levels": json.dumps(["max", "low"]),
                },
            }
        )
        fake_router = SimpleNamespace(
            model_list=[
                {"model_name": "gemini-5-nova"},
                {"model_name": "gemini-4-carbon"},
                {"model_name": "claude-opus-5-5"},
                {"model_name": "claude-haiku-5-5"},
                {"model_name": "disabled-effort-model"},
                {"model_name": "custom-effort-model"},
            ]
        )
        fake_proxy_server = SimpleNamespace(llm_router=fake_router)

        async def _auth(_req: Any) -> Dict[str, str]:
            return {
                "org_id": "org-acme",
                "bu_id": "bu-eng",
                "team_id": "team-platform",
                "user_id": "u-alice",
                "user_email": "alice@corp.internal",
            }

        async def _downstream(_scope: Any, _recv: Any, _send: Any) -> None:
            raise AssertionError("Should not reach downstream on filtered model list")

        app = otel_ingest._AdminUiLockdownASGI(_downstream, redis_client=fake_redis, auth_fn=_auth)

        with (
            mock.patch.dict(os.environ, {"LITELLM_MASTER_KEY": "mk-tier3"}, clear=False),
            mock.patch.dict(sys.modules, {"litellm.proxy.proxy_server": fake_proxy_server}),
        ):
            # 1. OpenAI GET /v1/models ALWAYS returns canonical base IDs (never effort-expanded)
            st_oai, _, body_oai = await _run_asgi_with_body(
                app, path="/v1/models", headers={"Authorization": "Bearer sk-dev"}
            )
            self.assertEqual(st_oai, 200)
            oai_ids = [m["id"] for m in json.loads(body_oai)["data"]]
            self.assertEqual(
                oai_ids,
                [
                    "claude-haiku-5-5",
                    "claude-opus-5-5",
                    "custom-effort-model",
                    "disabled-effort-model",
                    "gemini-4-carbon",
                    "gemini-5-nova",
                ],
            )

            # 2. Google GenAI GET /v1beta/models performs adaptive Tier 3 effort expansion
            st_genai, _, body_genai = await _run_asgi_with_body(
                app, path="/v1beta/models", headers={"x-goog-api-key": "sk-dev"}
            )
            self.assertEqual(st_genai, 200)
            models = json.loads(body_genai)["models"]
            by_name = {m["name"]: m["displayName"] for m in models}

            # Non-reasoning / flash_lite stays flat
            self.assertEqual(by_name.get("models/claude-haiku-5-5"), "Claude Haiku 5.5")
            self.assertNotIn("models/claude-haiku-5-5-low", by_name)

            # Explicit Redis effort_levels="[]" disables effort -> single flat entry
            self.assertEqual(by_name.get("models/disabled-effort-model"), "Gemini Flat Override")
            self.assertNotIn("models/disabled-effort-model-low", by_name)

            # Explicit Redis custom effort_levels=["max", "low"] -> canonical order, clean label, no bare base
            self.assertEqual(
                by_name.get("models/custom-effort-model-low"),
                "Custom Enterprise Model (Low)",
            )
            self.assertEqual(
                by_name.get("models/custom-effort-model-max"),
                "Custom Enterprise Model (Max)",
            )
            self.assertNotIn("models/custom-effort-model", by_name)

            # Claude Opus 5.5 -> low/medium/high/max, no bare duplicate
            for lvl, lbl in (("low", "Low"), ("medium", "Medium"), ("high", "High"), ("max", "Max")):
                self.assertEqual(by_name.get(f"models/claude-opus-5-5-{lvl}"), f"Claude Opus 5.5 ({lbl})")
            self.assertNotIn("models/claude-opus-5-5", by_name)

            # Gemini 4 Carbon (frontier) -> low/medium/high (no xhigh, no bare duplicate)
            for lvl, lbl in (("low", "Low"), ("medium", "Medium"), ("high", "High")):
                self.assertEqual(by_name.get(f"models/gemini-4-carbon-{lvl}"), f"Gemini 4 Carbon ({lbl})")
            self.assertNotIn("models/gemini-4-carbon-xhigh", by_name)
            self.assertNotIn("models/gemini-4-carbon", by_name)

            # Future Gemini 5 Nova (pro) -> low/medium/high/xhigh, stripped "(Balanced Pro)", no bare duplicate
            for lvl, lbl in (("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "XHigh")):
                self.assertEqual(by_name.get(f"models/gemini-5-nova-{lvl}"), f"Gemini 5 Nova ({lbl})")
            self.assertNotIn("models/gemini-5-nova", by_name)


if __name__ == "__main__":
    unittest.main()
