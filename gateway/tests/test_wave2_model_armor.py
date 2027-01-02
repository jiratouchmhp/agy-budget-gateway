"""Unit tests for Wave 2 Gateway Model Armor hardening (GW-01, GW-02, GW-05, GW-06, GW-18)."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import pathlib
import re
import sys
import unittest
from types import SimpleNamespace
from typing import Any, AsyncIterator, Dict, List, Optional
from unittest import mock

_TESTS_DIR = str(pathlib.Path(__file__).resolve().parent)
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

import test_callbacks as _cb_tests  # noqa: F401,E402
import test_model_armor_release1 as _ma_tests  # noqa: E402
from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402

RESPONSES_URL = "https://gw.corp.example/v1/responses"
MESSAGES_URL = "https://gw.corp.example/v1/messages"
GENAI_URL = "https://gw.corp.example/v1beta/models/gemini-4-hydrogen:generateContent"
GENAI_SSE_URL = "https://gw.corp.example/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse"

_EMAIL_RE = re.compile(r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,16}")
_SSN_RE = re.compile(r"(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)")


def _make_user(org_id: str = "org-acme", user_id: str = "u-alice") -> SimpleNamespace:
    return SimpleNamespace(
        user_id=user_id,
        team_id="team-platform",
        metadata={
            "org_id": org_id,
            "bu_id": "bu-eng",
            "team_id": "team-platform",
            "user_id": user_id,
            "user_email": "alice@corp.example",
        },
    )


def _sse_bytes(event_name: str, payload: Dict[str, Any]) -> bytes:
    return f"event: {event_name}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


async def _aiter(items: List[Any]) -> AsyncIterator[Any]:
    for item in items:
        yield item


class _PatternDetector:
    """Deterministic Model Armor stub: blocks PI/RAI/malicious markers, masks emails/SSNs."""

    def __init__(self) -> None:
        self.calls: List[Dict[str, str]] = []

    def __call__(self, method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        body = payload.get("userPromptData") or payload.get("modelResponseData") or {}
        text = str(body.get("text") or "")
        self.calls.append({"method": method, "text": text})
        if "BLOCK_RAI" in text:
            return _ma_tests._ma_block("rai")
        if "BLOCK_URI" in text or "evil.invalid" in text:
            return _ma_tests._ma_block("malicious_uris")
        if "BLOCK_PI" in text or "ignore previous instructions" in text.lower():
            return _ma_tests._ma_block("pi_and_jailbreak")
        masked = _EMAIL_RE.sub("[EMAIL_ADDRESS]", text) if "@" in text else text
        masked = _SSN_RE.sub("[SSN]", masked) if "-" in masked else masked
        if masked != text:
            return _ma_tests._ma_mask(masked, ["EMAIL_ADDRESS"])
        return _ma_tests._ma_pass()


class _BrokenRedis:
    async def hgetall(self, _key: str) -> Dict[str, str]:
        raise ConnectionError("redis unreachable")


def _make_ma(
    *,
    redis_client: Any = None,
    detector: Optional[_PatternDetector] = None,
    handler: Any = None,
    location: str = "us-central1",
    template_id: str = "tpl-default",
    env_extra: Optional[Dict[str, str]] = None,
    fail_on_error: bool = True,
) -> tuple[callbacks.NativeGenAIModelArmorCallback, _PatternDetector]:
    det = detector or _PatternDetector()
    env = {
        "GCP_PROJECT_ID": "demo-project",
        "MODEL_ARMOR_LOCATION": location,
        "MODEL_ARMOR_TEMPLATE_ID": template_id,
        "MODEL_ARMOR_ENABLED": "true",
        "MODEL_ARMOR_FAIL_ON_ERROR": "true" if fail_on_error else "false",
    }
    if env_extra:
        env.update(env_extra)
    with mock.patch.dict(os.environ, env, clear=False):
        ma = callbacks.NativeGenAIModelArmorCallback()
    if redis_client is not None:
        ma._redis = redis_client
    elif template_id:
        ma._redis = _ma_tests._RichCacheRedis(
            hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask"}}
        )
    fn = handler if handler is not None else det

    async def _wrapped(method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        res = fn(method, payload)
        if asyncio.iscoroutine(res):
            return await res
        if isinstance(res, Exception):
            raise res
        return res

    ma._call_model_armor = _wrapped  # type: ignore[method-assign]
    return ma, det


class TestGW01PromptBlindSpots(unittest.IsolatedAsyncioTestCase):
    async def test_tools_functions_config_tools_and_response_schemas_scanned_and_batched(self) -> None:
        ma, det = _make_ma()
        clean_req: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"text": "hello"}]}],
            "tools": [
                {
                    "functionDeclarations": [
                        {
                            "name": f"tool_{i}",
                            "description": f"Safe helper number {i}",
                            "parameters": {"type": "OBJECT", "properties": {"path": {"type": "STRING"}}},
                        }
                        for i in range(10)
                    ]
                }
            ],
            "config": {"tools": [{"functionDeclarations": [{"name": "cfg_t", "description": "safe"}]}]},
            "functions": [{"name": "legacy_fn", "description": "legacy safe"}],
            "response_format": {"type": "json_schema", "json_schema": {"name": "out", "description": "safe"}},
            "generationConfig": {"responseSchema": {"type": "OBJECT", "description": "safe schema"}},
            "text": {"format": {"type": "json_schema", "name": "resp_fmt"}},
        }
        await ma.async_pre_call_hook(_make_user(), None, clean_req, "generate_content")
        # 1 batched call for all schema strings + 1 call for "hello"
        self.assertEqual(len(det.calls), 2)

        # Injection inside tool description is blocked
        for bad_field in (
            {"tools": [{"function": {"name": "t", "description": "BLOCK_PI here"}}]},
            {"functions": [{"name": "f", "description": "BLOCK_PI here"}]},
            {"config": {"tools": [{"name": "ct", "description": "BLOCK_PI here"}]}},
            {"response_format": {"json_schema": {"description": "BLOCK_PI here"}}},
            {"generationConfig": {"responseSchema": {"description": "BLOCK_PI here"}}},
        ):
            with self.subTest(bad_field=list(bad_field.keys())):
                req = {"model": "m", "contents": [{"role": "user", "parts": [{"text": "hi"}]}], **bad_field}
                with self.assertRaises(HTTPException) as cm:
                    await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
                self.assertEqual(cm.exception.status_code, 400)

        # PII inside responseSchema is masked in-place
        req_mask: Dict[str, Any] = {
            "model": "m",
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
            "generationConfig": {"responseSchema": {"description": "Owner bob@corp.example"}},
        }
        await ma.async_pre_call_hook(_make_user(), None, req_mask, "generate_content")
        self.assertEqual(
            req_mask["generationConfig"]["responseSchema"]["description"],
            "Owner [EMAIL_ADDRESS]",
        )

    async def test_prior_tool_calls_thinking_psf_code_exec_and_documents_scanned(self) -> None:
        ma, _ = _make_ma()
        doc_b64 = base64.b64encode(b"Doc text d1@corp.example").decode("ascii")
        file_data_url = f"data:text/plain;base64,{base64.b64encode(b'File f1@corp.example').decode('ascii')}"
        req_msg: Dict[str, Any] = {
            "model": "claude-sonnet-5-5",
            "messages": [
                {
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": "Think t1@corp.example", "signature": "SIG1"},
                        {"type": "tool_use", "id": "tu1", "name": "send", "input": {"to": "tu@corp.example"}},
                    ],
                    "reasoning_content": "Reason rc@corp.example",
                    "thinking_blocks": [{"type": "thinking", "thinking": "TB tb@corp.example", "signature": "SIG2"}],
                    "provider_specific_fields": {
                        "thinking_blocks": [{"type": "thinking", "thinking": "PSF psf@corp.example", "signature": "SIG3"}]
                    },
                    "tool_calls": [
                        {"id": "c1", "function": {"name": "mail", "arguments": '{"to":"tc@corp.example"}'}},
                        {"id": "c2", "custom": {"name": "patch", "input": "patch cu@corp.example"}},
                    ],
                    "function_call": {"name": "old", "arguments": "old fc@corp.example"},
                    "refusal": "ref rf@corp.example",
                },
                {
                    "role": "user",
                    "content": [
                        {"type": "document", "title": "Title dt@corp.example", "source": {"type": "text", "data": "Body db@corp.example"}},
                        {"type": "document", "source": {"type": "base64", "media_type": "text/plain", "data": doc_b64}},
                        {"type": "file", "file": {"filename": "fn@corp.example.txt", "file_data": file_data_url}},
                    ],
                },
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req_msg, "anthropic_messages")
        dumped = json.dumps(req_msg)
        for leaked in (
            "t1@corp.example",
            "tu@corp.example",
            "rc@corp.example",
            "tc@corp.example",
            "cu@corp.example",
            "fc@corp.example",
            "rf@corp.example",
            "dt@corp.example",
            "db@corp.example",
            "fn@corp.example",
        ):
            self.assertNotIn(leaked, dumped)
        # Signature stripped on masked thinking block
        self.assertNotIn("signature", req_msg["messages"][0]["content"][0])
        # Decoded base64 document/file masked in-place
        self.assertEqual(
            base64.b64decode(req_msg["messages"][1]["content"][1]["source"]["data"]),
            b"Doc text [EMAIL_ADDRESS]",
        )
        raw_fd = req_msg["messages"][1]["content"][2]["file"]["file_data"]
        self.assertEqual(base64.b64decode(raw_fd.split(",", 1)[1]), b"File [EMAIL_ADDRESS]")

        # GenAI functionCall.args, codeExecutionResult.output, functionResponse list/parts, sys inlineData
        sys_b64 = base64.b64encode(b"Sys sys@corp.example").decode("ascii")
        req_genai: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "systemInstruction": {"parts": [{"inlineData": {"mimeType": "text/plain", "data": sys_b64}}]},
            "contents": [
                {"role": "model", "parts": [{"functionCall": {"name": "f", "args": {"x": "gfc@corp.example"}}}]},
                {
                    "role": "user",
                    "parts": [
                        {"codeExecutionResult": {"output": "out cer@corp.example"}},
                        {"functionResponse": {"name": "f", "response": ["frl@corp.example"], "parts": [{"text": "frp@corp.example"}]}},
                    ],
                },
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req_genai, "generate_content")
        self.assertEqual(
            base64.b64decode(req_genai["systemInstruction"]["parts"][0]["inlineData"]["data"]),
            b"Sys [EMAIL_ADDRESS]",
        )
        self.assertEqual(req_genai["contents"][0]["parts"][0]["functionCall"]["args"]["x"], "[EMAIL_ADDRESS]")
        self.assertEqual(req_genai["contents"][1]["parts"][0]["codeExecutionResult"]["output"], "out [EMAIL_ADDRESS]")
        self.assertEqual(req_genai["contents"][1]["parts"][1]["functionResponse"]["response"], ["[EMAIL_ADDRESS]"])
        self.assertEqual(req_genai["contents"][1]["parts"][1]["functionResponse"]["parts"][0]["text"], "[EMAIL_ADDRESS]")

    def test_read_thoughts_includes_psf_and_divergent_thinking_blocks(self) -> None:
        msg_psf = {"provider_specific_fields": {"thinking_blocks": [{"thinking": "secret psf"}]}}
        self.assertEqual(callbacks._read_thoughts(msg_psf), "secret psf")
        callbacks._drop_thinking_blocks(msg_psf)
        self.assertNotIn("thinking_blocks", msg_psf["provider_specific_fields"])

        msg_div = {
            "reasoning_content": "benign",
            "thinking_blocks": [{"thinking": "hidden leak"}],
        }
        self.assertEqual(callbacks._read_thoughts(msg_div), "benign\nhidden leak")

        msg_same = {
            "reasoning_content": "identical",
            "thinking_blocks": [{"thinking": "identical"}],
        }
        self.assertEqual(callbacks._read_thoughts(msg_same), "identical")

    async def test_json_dict_keys_non_trivial_scanned_and_renamed(self) -> None:
        ma, _ = _make_ma()
        node = {
            "path": "safe.py",
            "alice@corp.example": "bob@corp.example",
            "123-45-6789": "ok",
            "k" * 40: "long-key",
        }
        slots = ma._collect_json_string_slots(node)
        texts = [t for t, _ in slots]
        self.assertNotIn("path", texts)
        self.assertIn("alice@corp.example", texts)
        self.assertIn("123-45-6789", texts)
        self.assertIn("k" * 40, texts)

        resp = {"candidates": [{"content": {"parts": [{"functionCall": {"name": "f", "args": dict(node)}}]}}]}
        await ma.async_post_call_success_hook({"contents": []}, _make_user(), resp)
        args = resp["candidates"][0]["content"]["parts"][0]["functionCall"]["args"]
        self.assertNotIn("alice@corp.example", args)
        self.assertNotIn("123-45-6789", args)
        self.assertEqual(args["[EMAIL_ADDRESS]"], "[EMAIL_ADDRESS]")
        self.assertEqual(args["[SSN]"], "ok")
        self.assertEqual(args["path"], "safe.py")

    async def test_oversized_inline_data_chunked_without_truncation_and_16mb_rejected(self) -> None:
        ma, _ = _make_ma()
        # Secret beyond 256 KiB AND another secret straddling the 256 KiB boundary
        boundary = callbacks._MODEL_ARMOR_INLINE_TEXT_MAX_BYTES
        raw = (
            ("A" * (boundary - 5))
            + "123-45-6789"
            + ("B" * 100_000)
            + " tail@corp.example "
            + ("C" * 10_000)
        )
        req: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [
                {
                    "role": "user",
                    "parts": [{"inlineData": {"mimeType": "text/plain", "data": base64.b64encode(raw.encode()).decode()}}],
                }
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        decoded = base64.b64decode(req["contents"][0]["parts"][0]["inlineData"]["data"]).decode("utf-8")
        self.assertNotIn("123-45-6789", decoded)
        self.assertNotIn("tail@corp.example", decoded)
        self.assertIn("[SSN]", decoded)
        self.assertIn("[EMAIL_ADDRESS]", decoded)
        self.assertGreater(len(decoded), 350_000)

        # > 16 MiB inline text fails closed without allocating full decoded payload
        huge_b64 = "A" * ((callbacks._MODEL_ARMOR_INLINE_TEXT_MAX_TOTAL_BYTES * 4) // 3 + 64)
        req_huge: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"inlineData": {"mimeType": "text/plain", "data": huge_b64}}]}],
        }
        with self.assertRaises(HTTPException) as cm:
            await ma.async_pre_call_hook(_make_user(), None, req_huge, "generate_content")
        self.assertEqual(cm.exception.status_code, 400)
        self.assertIn("inline_text_too_large", cm.exception.headers.get("X-AGY-Model-Armor-Findings", ""))

    async def test_reject_unscannable_media_toggle_default_false_and_enforced_when_true(self) -> None:
        img_req_base = lambda: {
            "model": "gemini-4-hydrogen",
            "contents": [
                {"role": "user", "parts": [{"inlineData": {"mimeType": "image/png", "data": base64.b64encode(b"\x89PNG").decode()}}]}
            ],
        }
        # Default False allows binary image
        ma_default, _ = _make_ma()
        await ma_default.async_pre_call_hook(_make_user(), None, img_req_base(), "generate_content")

        # Enabled via Redis snake_case, camelCase, or env -> rejects with 400 even with zero text
        for setting in (
            {"model_armor_reject_unscannable_media": "true"},
            {"modelArmorRejectUnscannableMedia": "true"},
        ):
            with self.subTest(setting=setting):
                redis = _ma_tests._RichCacheRedis(
                    hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask", **setting}}
                )
                ma_strict, _ = _make_ma(redis_client=redis)
                with self.assertRaises(HTTPException) as cm:
                    await ma_strict.async_pre_call_hook(_make_user(), None, img_req_base(), "generate_content")
                self.assertEqual(cm.exception.status_code, 400)
                self.assertEqual(cm.exception.headers.get("X-AGY-Error-Code"), "MODEL_ARMOR_UNSCANNABLE_MEDIA")

        # Observe-only does not raise 400, but records unscannable_media
        redis_obs = _ma_tests._RichCacheRedis(
            hashes={"agy:ops:settings": {"model_armor_mode": "observe_only", "model_armor_reject_unscannable_media": "true"}}
        )
        ma_obs, _ = _make_ma(redis_client=redis_obs)
        obs_req = img_req_base()
        await ma_obs.async_pre_call_hook(_make_user(), None, obs_req, "generate_content")
        self.assertIn("unscannable_media", obs_req["metadata"]["_agy_model_armor"]["matched_filters"])

    async def test_cross_part_boundary_overlap_catches_split_secrets_and_injections(self) -> None:
        ma, _ = _make_ma()
        # Split across 2 parts
        req2: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"text": "SSN is 123-45"}, {"text": "-6789 end"}]}],
        }
        await ma.async_pre_call_hook(_make_user(), None, req2, "generate_content")
        joined2 = req2["contents"][0]["parts"][0]["text"] + req2["contents"][0]["parts"][1]["text"]
        self.assertEqual(joined2, "SSN is [SSN] end")

        # Split across 3 tiny parts
        req3: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"text": "123-"}, {"text": "45-"}, {"text": "6789"}]}],
        }
        await ma.async_pre_call_hook(_make_user(), None, req3, "generate_content")
        joined3 = "".join(p["text"] for p in req3["contents"][0]["parts"])
        self.assertEqual(joined3, "[SSN]")

        # Split injection across Anthropic text content blocks -> blocked
        req_inj: Dict[str, Any] = {
            "model": "claude-sonnet-5-5",
            "messages": [{"role": "user", "content": [{"type": "text", "text": "BLO"}, {"type": "text", "text": "CK_PI"}]}],
        }
        with self.assertRaises(HTTPException) as cm:
            await ma.async_pre_call_hook(_make_user(), None, req_inj, "anthropic_messages")
        self.assertEqual(cm.exception.status_code, 400)

        # Split PI-only across Anthropic tool_result sub-blocks withheld under leave_out
        req_tr: Dict[str, Any] = {
            "model": "claude-sonnet-5-5",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "content": [{"type": "text", "text": "BLO"}, {"type": "text", "text": "CK_PI"}]}
                    ],
                }
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req_tr, "anthropic_messages")
        self.assertEqual(
            req_tr["messages"][0]["content"][0]["content"][0]["text"],
            callbacks._TOOL_RESULT_PI_WITHHELD_NOTE,
        )

        # v1beta1 GenAI path is recognized as native GenAI & scannable
        self.assertTrue(
            callbacks.NativeGenAIModelArmorCallback._is_native_genai_request(
                {"proxy_server_request": {"url": "https://gw.example/v1beta1/models/gemini-4-neon:generateContent"}}
            )
        )
        self.assertTrue(
            callbacks.NativeGenAIModelArmorCallback._is_scannable_request(
                {"proxy_server_request": {"url": "https://gw.example/v1beta1/models/gemini-4-neon:countTokens"}}
            )
        )

        # Thought and non-thought parts in the same GenAI turn are NOT merged across overlap boundary
        ma_th, det_th = _make_ma()
        req_thought: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "contents": [
                {
                    "role": "model",
                    "parts": [
                        {"thought": True, "text": "123-45"},
                        {"text": "-6789 visible"},
                    ],
                }
            ],
        }
        await ma_th.async_pre_call_hook(_make_user(), None, req_thought, "generate_content")
        self.assertEqual(req_thought["contents"][0]["parts"][0]["text"], "123-45")
        self.assertEqual(req_thought["contents"][0]["parts"][1]["text"], "-6789 visible")
        self.assertFalse(any("123-45-6789" in c["text"] for c in det_th.calls))

        # Two adjacent thought parts DO still overlap-scan with each other
        req_two_thoughts: Dict[str, Any] = {
            "model": "gemini-4-neon",
            "contents": [
                {
                    "role": "model",
                    "parts": [
                        {"thought": True, "text": "123-45"},
                        {"thought": True, "text": "-6789"},
                    ],
                }
            ],
        }
        await ma_th.async_pre_call_hook(_make_user(), None, req_two_thoughts, "generate_content")
        self.assertEqual(
            req_two_thoughts["contents"][0]["parts"][0]["text"]
            + req_two_thoughts["contents"][0]["parts"][1]["text"],
            "[SSN]",
        )

        # Overlap scans are capped by MODEL_ARMOR_MAX_OVERLAP_SCANS and log a warning
        ma_cap, det_cap = _make_ma()
        many_parts = [{"text": f"part-{i}-safe "} for i in range(12)]
        with mock.patch.object(callbacks, "MODEL_ARMOR_MAX_OVERLAP_SCANS", 3):
            with self.assertLogs(callbacks.logger, level="WARNING") as cm_cap:
                await ma_cap.async_pre_call_hook(
                    _make_user(),
                    None,
                    {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": many_parts}]},
                    "generate_content",
                )
        self.assertTrue(any("MODEL_ARMOR_MAX_OVERLAP_SCANS" in m for m in cm_cap.output))
        overlap_calls = [c for c in det_cap.calls if c["text"].count("part-") >= 2]
        self.assertEqual(len(overlap_calls), 3)

    async def test_responses_prompt_extended_items_and_multibyte_inline_chunking(self) -> None:
        ma, _ = _make_ma()
        f_url = f"data:text/plain;base64,{base64.b64encode(b'if@corp.example').decode('ascii')}"
        req: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "proxy_server_request": {"url": RESPONSES_URL},
            "input": [
                {"type": "function_call", "arguments": {"nested": "fc@corp.example"}},
                {"type": "local_shell_call", "action": {"command": ["ls"], "working_directory": "/home/wd@corp.example", "env": {"TOKEN_EMAIL": "env@corp.example"}}},
                {"type": "code_interpreter_call", "code": "x = 'ci@corp.example'"},
                {"type": "mcp_approval_request", "arguments": "ar@corp.example"},
                {"type": "message", "role": "user", "content": [{"type": "input_file", "file_data": f_url}]},
            ],
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "aresponses")
        dumped = json.dumps(req)
        for leaked in ("fc@corp.example", "wd@corp.example", "env@corp.example", "ci@corp.example", "ar@corp.example"):
            self.assertNotIn(leaked, dumped)
        raw_if = req["input"][4]["content"][0]["file_data"].split(",", 1)[1]
        self.assertEqual(base64.b64decode(raw_if), b"[EMAIL_ADDRESS]")

        # Multibyte UTF-8 split across 256 KiB byte boundary decodes cleanly with zero U+FFFD
        thai = "ก" * 95_000  # 285,000 UTF-8 bytes
        chunks, err = callbacks._decode_inline_text_b64_chunks(base64.b64encode(thai.encode("utf-8")).decode("ascii"))
        self.assertIsNone(err)
        self.assertGreaterEqual(len(chunks), 2)
        joined = "".join(chunks)
        self.assertEqual(joined, thai)
        self.assertNotIn("\ufffd", joined)


class TestGW02ResponseBlindSpots(unittest.IsolatedAsyncioTestCase):
    async def test_genai_logprobs_stripped_in_enforce_and_kept_in_observe_only(self) -> None:
        ma, _ = _make_ma()
        req: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "proxy_server_request": {"url": GENAI_URL},
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
            "generationConfig": {"responseLogprobs": True, "logprobs": 5, "temperature": 0.2},
            "generation_config": {"response_logprobs": True, "logprobs": 5},
            "config": {"responseLogprobs": True, "response_logprobs": True, "logprobs": 3},
            "logprobs": True,
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        self.assertEqual(req["generationConfig"], {"temperature": 0.2})
        self.assertEqual(req["generation_config"], {})
        self.assertEqual(req["config"], {})
        self.assertNotIn("logprobs", req)

        # Observe-only preserves logprobs
        ma._redis.hashes["agy:ops:settings"]["model_armor_mode"] = "observe_only"
        ma._ops_cache = None
        req_obs: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "proxy_server_request": {"url": GENAI_URL},
            "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
            "generationConfig": {"responseLogprobs": True, "logprobs": 5},
        }
        await ma.async_pre_call_hook(_make_user(), None, req_obs, "generate_content")
        self.assertTrue(req_obs["generationConfig"]["responseLogprobs"])

    async def test_anthropic_non_streaming_object_stream_and_sse_thinking_and_block_start(self) -> None:
        ma, _ = _make_ma()
        # Non-streaming Anthropic thinking block masked + signature stripped
        resp = {
            "content": [
                {"type": "thinking", "thinking": "Secret a@corp.example", "signature": "SIG_A"},
                {"type": "text", "text": "Hello b@corp.example"},
            ]
        }
        await ma.async_post_call_success_hook({"messages": []}, _make_user(), resp)
        self.assertEqual(resp["content"][0]["thinking"], "Secret [EMAIL_ADDRESS]")
        self.assertNotIn("signature", resp["content"][0])
        self.assertEqual(resp["content"][1]["text"], "Hello [EMAIL_ADDRESS]")

        # Object-stream Anthropic content_block_start + delta.thinking + signature_delta
        obj_stream = [
            SimpleNamespace(type="content_block_start", content_block=SimpleNamespace(type="thinking", thinking="Init t0@corp.example", signature="S0")),
            SimpleNamespace(type="content_block_delta", delta=SimpleNamespace(type="thinking_delta", thinking="More t1@corp.example")),
            SimpleNamespace(type="content_block_delta", delta=SimpleNamespace(type="signature_delta", signature="S1")),
            SimpleNamespace(type="content_block_start", content_block=SimpleNamespace(type="text", text="Text x@corp.example")),
        ]
        out_objs = [
            c async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user(), _aiter(obj_stream), {"messages": [], "proxy_server_request": {"url": MESSAGES_URL}}
            )
        ]
        self.assertEqual(out_objs[0].content_block.thinking, "Init [EMAIL_ADDRESS]")
        self.assertIsNone(out_objs[0].content_block.signature)
        self.assertEqual(out_objs[1].delta.thinking, "More [EMAIL_ADDRESS]")
        self.assertIsNone(out_objs[2].delta.signature)
        self.assertEqual(out_objs[3].content_block.text, "Text [EMAIL_ADDRESS]")

        # SSE content_block_start text/thinking + signature_delta + frame.content
        sse_events = [
            _sse_bytes("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": "Start th@"}}),
            _sse_bytes("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "corp.example"}}),
            _sse_bytes("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "BADSIG"}}),
            _sse_bytes("content_block_stop", {"type": "content_block_stop", "index": 0}),
            _sse_bytes("content_block_start", {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": "Hi s@corp.example"}}),
            _sse_bytes("content_block_stop", {"type": "content_block_stop", "index": 1}),
            _sse_bytes("message", {"content": [{"type": "thinking", "thinking": "Body m@corp.example", "signature": "MSIG"}]}),
        ]
        out_sse = b"".join([
            c async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user(), _aiter(sse_events), {"messages": [], "proxy_server_request": {"url": MESSAGES_URL}}
            )
        ]).decode("utf-8")
        for leaked in ("th@corp.example", "BADSIG", "s@corp.example", "m@corp.example", "MSIG"):
            self.assertNotIn(leaked, out_sse)

    async def test_genai_code_inline_grounding_and_logprobs_result_non_stream_and_sse(self) -> None:
        ma, _ = _make_ma()
        b64 = base64.b64encode(b"inline g@corp.example").decode("ascii")
        resp = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"executableCode": {"code": "print('ec@corp.example')"}},
                            {"codeExecutionResult": {"output": "res cr@corp.example"}},
                            {"inlineData": {"mimeType": "text/plain", "data": b64}},
                        ]
                    },
                    "groundingMetadata": {
                        "searchEntryPoint": {"renderedContent": "<div>gm@corp.example</div>"},
                        "webSearchQueries": ["find wsq@corp.example"],
                        "groundingChunks": [{"web": {"uri": "https://safe.example", "title": "gc@corp.example"}}],
                    },
                    "logprobsResult": {"topCandidates": [{"token": "secret"}]},
                }
            ]
        }
        await ma.async_post_call_success_hook({"contents": []}, _make_user(), resp)
        cand = resp["candidates"][0]
        self.assertNotIn("logprobsResult", cand)
        self.assertEqual(cand["content"]["parts"][0]["executableCode"]["code"], "print('[EMAIL_ADDRESS]')")
        self.assertEqual(cand["content"]["parts"][1]["codeExecutionResult"]["output"], "res [EMAIL_ADDRESS]")
        self.assertEqual(base64.b64decode(cand["content"]["parts"][2]["inlineData"]["data"]), b"inline [EMAIL_ADDRESS]")
        self.assertNotIn("gm@corp.example", json.dumps(cand["groundingMetadata"]))
        self.assertNotIn("wsq@corp.example", json.dumps(cand["groundingMetadata"]))
        self.assertNotIn("gc@corp.example", json.dumps(cand["groundingMetadata"]))

        # Same fields over SSE
        sse_frame = f"data: {json.dumps({'candidates': [{'content': {'parts': [{'codeExecutionResult': {'output': 'sse cr@corp.example'}}, {'inlineData': {'mimeType': 'text/plain', 'data': b64}}]}, 'groundingMetadata': {'webSearchQueries': ['q sg@corp.example']}, 'logprobsResult': {'chosen': ['x']}}]})}\n\n".encode()
        out = b"".join([
            c async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user(), _aiter([sse_frame]), {"contents": [], "proxy_server_request": {"url": GENAI_SSE_URL}}
            )
        ]).decode("utf-8")
        self.assertNotIn("cr@corp.example", out)
        self.assertNotIn("sg@corp.example", out)
        self.assertNotIn("logprobsResult", out)
        parsed = json.loads(out.split("data: ", 1)[1])
        self.assertEqual(
            base64.b64decode(parsed["candidates"][0]["content"]["parts"][1]["inlineData"]["data"]),
            b"inline [EMAIL_ADDRESS]",
        )

    async def test_responses_output_item_added_tool_outputs_annotations_and_include(self) -> None:
        ma, _ = _make_ma()
        req: Dict[str, Any] = {
            "model": "gpt-6.2-sol",
            "input": "hi",
            "include": ["reasoning.encrypted_content", "message.output_text.logprobs", "file_search_call.results"],
            "proxy_server_request": {"url": RESPONSES_URL},
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "aresponses")
        self.assertEqual(req["include"], ["reasoning.encrypted_content", "file_search_call.results"])

        events = [
            _sse_bytes(
                "response.output_item.added",
                {
                    "type": "response.output_item.added",
                    "item": {"type": "mcp_call", "output": "mc-out@corp.example", "error": "mc-err@corp.example"},
                },
            ),
            _sse_bytes(
                "response.output_item.done",
                {
                    "type": "response.output_item.done",
                    "item": {
                        "type": "message",
                        "content": [
                            {
                                "type": "output_text",
                                "text": "clean",
                                "annotations": [{"type": "url_citation", "url": "https://safe.example", "title": "ann@corp.example"}],
                            }
                        ],
                    },
                },
            ),
            _sse_bytes(
                "response.output_text.annotation.added",
                {"type": "response.output_text.annotation.added", "annotation": {"title": "aa@corp.example"}},
            ),
            _sse_bytes(
                "response.completed",
                {
                    "type": "response.completed",
                    "response": {
                        "output": [
                            {"type": "file_search_call", "results": [{"text": "fs@corp.example"}]},
                            {"type": "web_search_call", "action": {"sources": [{"title": "ws@corp.example"}]}},
                            {"type": "code_interpreter_call", "code": "ci-c@corp.example", "outputs": [{"logs": "ci-o@corp.example"}]},
                            {"type": "local_shell_call_output", "output": "lso@corp.example"},
                            {"type": "image_generation_call", "revised_prompt": "ig@corp.example"},
                        ],
                        "error": {"message": "err@corp.example"},
                        "incomplete_details": {"reason": "inc@corp.example"},
                    },
                },
            ),
        ]
        out = b"".join([
            c async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user(), _aiter(events), {"input": "hi", "proxy_server_request": {"url": RESPONSES_URL}}
            )
        ]).decode("utf-8")
        for leaked in (
            "mc-out@corp.example",
            "mc-err@corp.example",
            "ann@corp.example",
            "aa@corp.example",
            "fs@corp.example",
            "ws@corp.example",
            "ci-c@corp.example",
            "ci-o@corp.example",
            "lso@corp.example",
            "ig@corp.example",
            "err@corp.example",
            "inc@corp.example",
        ):
            self.assertNotIn(leaked, out)


class TestGW05ChunkedPromptAndColdStart(unittest.IsolatedAsyncioTestCase):
    async def test_oversized_prompt_chunked_via_scan_long_text_and_boundary_masked(self) -> None:
        ma, det = _make_ma()
        # > 200,000 ASCII chars with an SSN right across the chunk boundary and an email near the end
        window = callbacks.MODEL_ARMOR_TOOL_BATCH_MAX_CHARS - 2 * ma._sse_overlap_chars
        big = ("A" * (window - 6)) + "123-45-6789" + ("B" * 50_000) + " end@corp.example"
        req: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"text": big}]}],
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        self.assertGreaterEqual(len(det.calls), 2)
        for call in det.calls:
            self.assertLessEqual(len(call["text"]), callbacks.MODEL_ARMOR_TOOL_BATCH_MAX_CHARS)
        out_txt = req["contents"][0]["parts"][0]["text"]
        self.assertNotIn("123-45-6789", out_txt)
        self.assertNotIn("123-45[SSN]", out_txt)
        self.assertNotIn("end@corp.example", out_txt)
        self.assertIn("[SSN]", out_txt)
        self.assertIn("[EMAIL_ADDRESS]", out_txt)

        # Non-ASCII Thai prompt > 60,000 chars uses the 60k window limit
        det.calls.clear()
        thai_big = ("ก" * 65_000) + " thai@corp.example"
        req_th: Dict[str, Any] = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"text": thai_big}]}],
        }
        await ma.async_pre_call_hook(_make_user(), None, req_th, "generate_content")
        self.assertGreaterEqual(len(det.calls), 2)
        for call in det.calls:
            self.assertLessEqual(len(call["text"]), callbacks.MODEL_ARMOR_TOOL_BATCH_MAX_EST_TOKENS)
        self.assertIn("[EMAIL_ADDRESS]", req_th["contents"][0]["parts"][0]["text"])

    async def test_prompt_batching_when_enabled_and_no_fanout_on_429(self) -> None:
        ma, det = _make_ma(env_extra={"MODEL_ARMOR_BATCH_PROMPTS": "true"})
        req = {
            "model": "gemini-4-hydrogen",
            "contents": [{"role": "user", "parts": [{"text": f"turn {i}"}]} for i in range(15)],
        }
        await ma.async_pre_call_hook(_make_user(), None, req, "generate_content")
        self.assertEqual(len(det.calls), 1)
        self.assertIn("<<<AGY_FIELD_SEP_", det.calls[0]["text"])

        # Persistent 429 does not fan out
        calls_429 = {"n": 0}

        def _always_429(_m: str, _p: Dict[str, Any]) -> Dict[str, Any]:
            calls_429["n"] += 1
            err = RuntimeError("RESOURCE_EXHAUSTED")
            setattr(err, "status_code", 429)
            raise err

        ma_429, _ = _make_ma(handler=_always_429, env_extra={"MODEL_ARMOR_BATCH_PROMPTS": "true"})
        with self.assertLogs(callbacks.logger, level="ERROR"):
            with self.assertRaises(HTTPException) as cm:
                await ma_429.async_pre_call_hook(
                    _make_user(),
                    None,
                    {"model": "m", "contents": [{"role": "user", "parts": [{"text": "a"}]}, {"role": "user", "parts": [{"text": "b"}]}]},
                    "generate_content",
                )
        self.assertEqual(cm.exception.status_code, 503)
        self.assertEqual(calls_429["n"], 1)

    async def test_cold_start_fail_closed_and_post_call_streaming_policy_unavailable_wrapped(self) -> None:
        # 1. Cold start: template empty (Redis-only), Redis broken, MODEL_ARMOR_ENABLED=true -> 503
        ma_cold, _ = _make_ma(redis_client=_BrokenRedis(), template_id="")
        self.assertFalse(ma_cold._known_enabled)
        with self.assertLogs(callbacks.logger, level="WARNING"):
            with self.assertRaises(HTTPException) as cm:
                await ma_cold.async_pre_call_hook(
                    _make_user(), None, {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}, "generate_content"
                )
        self.assertEqual(cm.exception.status_code, 503)

        # 2. MODEL_ARMOR_REQUIRE_POLICY=false allows cold-start Redis error when _known_enabled=False
        ma_opt, _ = _make_ma(
            redis_client=_BrokenRedis(), template_id="", env_extra={"MODEL_ARMOR_REQUIRE_POLICY": "false"}
        )
        with self.assertLogs(callbacks.logger, level="WARNING"):
            out = await ma_opt.async_pre_call_hook(
                _make_user(), None, {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}, "generate_content"
            )
        self.assertIn("contents", out)

        # 3. No Redis configured at all: unset REQUIRE_POLICY skips (unit tests pass); explicit true fails closed 503
        with mock.patch.dict(os.environ, {"REDIS_HOST": ""}, clear=False):
            os.environ.pop("MODEL_ARMOR_REQUIRE_POLICY", None)
            ma_noredis, _ = _make_ma(redis_client=None, template_id="")
            ma_noredis._redis = None
            await ma_noredis.async_pre_call_hook(
                _make_user(), None, {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}, "generate_content"
            )

            ma_req, _ = _make_ma(
                redis_client=None, template_id="", env_extra={"MODEL_ARMOR_REQUIRE_POLICY": "true"}
            )
            ma_req._redis = None
            with self.assertRaises(HTTPException) as cm_req:
                await ma_req.async_pre_call_hook(
                    _make_user(), None, {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]}, "generate_content"
                )
            self.assertEqual(cm_req.exception.status_code, 503)

        # 4. Post-call & streaming wrap policy 503 with _handle_model_armor_unavailable
        ma_post, _ = _make_ma(redis_client=_BrokenRedis(), template_id="")
        with mock.patch.object(ma_post, "_handle_model_armor_unavailable", new=mock.AsyncMock()) as spy:
            with self.assertLogs(callbacks.logger, level="WARNING"):
                with self.assertRaises(HTTPException):
                    await ma_post.async_post_call_success_hook(
                        {"contents": []},
                        _make_user(),
                        {"candidates": [{"content": {"parts": [{"text": "hi"}]}}]},
                    )
            self.assertEqual(spy.await_count, 1)

        ma_stream, _ = _make_ma(redis_client=_BrokenRedis(), template_id="")
        with mock.patch.object(ma_stream, "_handle_model_armor_unavailable", new=mock.AsyncMock()) as spy_s:
            with self.assertLogs(callbacks.logger, level="WARNING"):
                with self.assertRaises(HTTPException):
                    async for _ in ma_stream.async_post_call_streaming_iterator_hook(
                        _make_user(), _aiter([]), {"contents": []}
                    ):
                        pass
            self.assertEqual(spy_s.await_count, 1)


class TestGW06ResponsesDedupAndStreamingBounds(unittest.IsolatedAsyncioTestCase):
    async def test_responses_5x_scan_dedup_clean_masked_and_rescan_on_diff(self) -> None:
        ma, det = _make_ma()
        msg = "Hello clean world."
        events = [
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": "Hello "}),
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": "clean world."}),
            _sse_bytes("response.output_text.done", {"type": "response.output_text.done", "text": msg}),
            _sse_bytes("response.content_part.done", {"type": "response.content_part.done", "part": {"type": "output_text", "text": msg}}),
            _sse_bytes("response.output_item.done", {"type": "response.output_item.done", "item": {"type": "message", "content": [{"type": "output_text", "text": msg}]}}),
            _sse_bytes("response.completed", {"type": "response.completed", "response": {"output": [{"type": "message", "content": [{"type": "output_text", "text": msg}]}], "output_text": msg}}),
        ]
        _ = [
            c async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user(), _aiter(events), {"input": "hi", "proxy_server_request": {"url": RESPONSES_URL}}
            )
        ]
        self.assertEqual(len(det.calls), 1)

        # Masked single-window stream: still 1 call, all frames masked
        det.calls.clear()
        raw_m = "Ping alice@corp.example."
        events_m = [
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": raw_m}),
            _sse_bytes("response.output_text.done", {"type": "response.output_text.done", "text": raw_m}),
            _sse_bytes("response.completed", {"type": "response.completed", "response": {"output_text": raw_m}}),
        ]
        out_m = b"".join([
            c async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user(), _aiter(events_m), {"input": "hi", "proxy_server_request": {"url": RESPONSES_URL}}
            )
        ]).decode("utf-8")
        self.assertEqual(len(det.calls), 1)
        self.assertNotIn("alice@corp.example", out_m)
        self.assertGreaterEqual(out_m.count("[EMAIL_ADDRESS]"), 3)

        # Different .done text IS rescanned
        det.calls.clear()
        events_d = [
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": "Safe."}),
            _sse_bytes("response.output_text.done", {"type": "response.output_text.done", "text": "Changed bob@corp.example."}),
        ]
        out_d = b"".join([
            c async for c in ma.async_post_call_streaming_iterator_hook(
                _make_user(), _aiter(events_d), {"input": "hi", "proxy_server_request": {"url": RESPONSES_URL}}
            )
        ]).decode("utf-8")
        self.assertEqual(len(det.calls), 2)
        self.assertNotIn("bob@corp.example", out_d)

    async def test_stream_buffer_cap_fails_closed_and_audit_text_capped_at_64k(self) -> None:
        ma, _ = _make_ma()
        ma._stream_max_buffer_bytes = 512

        # 1. Oversized tool call delta before first yield -> HTTP 400
        big_tool = [
            _sse_bytes("response.function_call_arguments.delta", {"type": "response.function_call_arguments.delta", "item_id": "t1", "delta": '{"x":"' + ("A" * 600)}),
        ]
        with self.assertLogs(callbacks.logger, level="WARNING"):
            with self.assertRaises(HTTPException) as cm:
                async for _ in ma.async_post_call_streaming_iterator_hook(
                    _make_user(), _aiter(big_tool), {"input": "hi", "proxy_server_request": {"url": RESPONSES_URL}}
                ):
                    pass
        self.assertEqual(cm.exception.status_code, 400)

        # 2. Oversized raw buffer without \n\n -> HTTP 400
        with self.assertLogs(callbacks.logger, level="WARNING"):
            with self.assertRaises(HTTPException):
                async for _ in ma.async_post_call_streaming_iterator_hook(
                    _make_user(), _aiter([b"data: " + (b"x" * 600)]), {"contents": []}
                ):
                    pass

        # 3. Mid-stream overflow after content started emits structured SSE error frame
        mid_events = [
            _sse_bytes("response.output_text.delta", {"type": "response.output_text.delta", "delta": "Safe."}),
            _sse_bytes("response.function_call_arguments.delta", {"type": "response.function_call_arguments.delta", "item_id": "t1", "delta": "B" * 600}),
        ]
        with self.assertLogs(callbacks.logger, level="WARNING"):
            out_mid = [
                c async for c in ma.async_post_call_streaming_iterator_hook(
                    _make_user(), _aiter(mid_events), {"input": "hi", "proxy_server_request": {"url": RESPONSES_URL}}
                )
            ]
        self.assertEqual(len(out_mid), 2)
        self.assertIn(b"MODEL_ARMOR_RESPONSE_BLOCKED", out_mid[1])

        # 3b. observe_only overflow does NOT raise 400 and records stream_buffer_overflow
        ma._redis.hashes["agy:ops:settings"]["model_armor_mode"] = "observe_only"
        ma._ops_cache = None
        obs_req: Dict[str, Any] = {"input": "hi", "proxy_server_request": {"url": RESPONSES_URL}}
        with self.assertLogs(callbacks.logger, level="WARNING"):
            out_obs = [
                c async for c in ma.async_post_call_streaming_iterator_hook(
                    _make_user(), _aiter(big_tool), obs_req
                )
            ]
        self.assertIn("stream_buffer_overflow", obs_req["metadata"]["_agy_model_armor"]["matched_filters"])
        self.assertEqual(b"".join(out_obs), big_tool[0])

        # 3c. observe_only raw buffer overflow without \n\n flushes raw bytes instead of discarding
        obs_raw_chunks = [b"data: ", b"x" * 600, b"\n", b"\ndata: tail\n\n"]
        obs_raw_req: Dict[str, Any] = {"contents": []}
        with self.assertLogs(callbacks.logger, level="WARNING"):
            out_obs_raw = [
                c async for c in ma.async_post_call_streaming_iterator_hook(
                    _make_user(), _aiter(obs_raw_chunks), obs_raw_req
                )
            ]
        self.assertEqual(b"".join(out_obs_raw), b"".join(obs_raw_chunks))
        self.assertIn("stream_buffer_overflow", obs_raw_req["metadata"]["_agy_model_armor"]["matched_filters"])

        # 4. O(N) append + 64 KiB cap in finally (sanitized_response stays empty mid-stream)
        ma_big, _ = _make_ma()
        req_big: Dict[str, Any] = {"contents": []}
        mid_lens: List[int] = []

        async def _many_sentences() -> AsyncIterator[bytes]:
            for _ in range(100):
                yield f'data: {json.dumps({"candidates": [{"content": {"parts": [{"text": ("Z" * 999) + "."}]}}]})}\n\n'.encode()

        async for _ in ma_big.async_post_call_streaming_iterator_hook(_make_user(), _many_sentences(), req_big):
            mid_lens.append(len(req_big["metadata"]["_agy_model_armor"]["sanitized_response"]))
        self.assertTrue(all(v == 0 for v in mid_lens))
        self.assertEqual(len(req_big["metadata"]["_agy_model_armor"]["sanitized_response"]), 65_536)


class TestGW18VerdictCacheHygiene(unittest.IsolatedAsyncioTestCase):
    async def test_masked_verdict_never_stores_sanitized_text_and_ttl_is_non_sliding(self) -> None:
        redis = _ma_tests._RichCacheRedis()
        ma, _ = _make_ma(redis_client=redis)
        proprietary = "proprietary-algorithm-secret-context-778899"
        await ma._set_cached_system_verdict(
            "tpl-default",
            f"{proprietary} bob@corp.example",
            "MASKED",
            f"{proprietary} [EMAIL_ADDRESS]",
            ["EMAIL_ADDRESS"],
            org_id="org-acme",
        )
        self.assertEqual(len(redis.kv), 1)
        key, raw_val = next(iter(redis.kv.items()))
        self.assertNotIn("sanitized_text", raw_val)
        self.assertNotIn(proprietary, raw_val)
        self.assertNotIn("bob@corp.example", raw_val)
        self.assertLessEqual(redis.ttls[key], 300)

        # Reconstructs accurately on hit AND does not renew TTL
        redis.ttls[key] = 42
        redis.expire_calls.clear()
        hit = await ma._get_cached_system_verdict(
            "tpl-default", f"{proprietary} bob@corp.example", org_id="org-acme"
        )
        self.assertEqual(hit, ("MASKED", f"{proprietary} [EMAIL_ADDRESS]", ["EMAIL_ADDRESS"]))
        self.assertEqual(redis.expire_calls, [])
        self.assertEqual(redis.ttls[key], 42)

        # MODEL_ARMOR_MASKED_CACHE_TTL_SEC=0 skips storing MASKED entries in Redis completely
        redis_zero = _ma_tests._RichCacheRedis()
        ma_zero, _ = _make_ma(redis_client=redis_zero, env_extra={"MODEL_ARMOR_MASKED_CACHE_TTL_SEC": "0"})
        await ma_zero._set_cached_system_verdict(
            "tpl-default", "email a@corp.example", "MASKED", "email [EMAIL_ADDRESS]", ["EMAIL_ADDRESS"], org_id="org-acme"
        )
        self.assertEqual(redis_zero.kv, {})

        # Legacy entry containing sanitized_text is treated as a cache miss
        redis.kv[key] = json.dumps({"verdict": "MASKED", "sanitized_text": "stale", "filters": ["EMAIL_ADDRESS"]})
        self.assertIsNone(
            await ma._get_cached_system_verdict("tpl-default", f"{proprietary} bob@corp.example", org_id="org-acme")
        )

    async def test_cache_key_includes_location_and_org_id(self) -> None:
        key_fn = callbacks.NativeGenAIModelArmorCallback._system_cache_key
        k_a = key_fn("tpl", "hello", location="us-central1", org_id="org-a")
        k_b = key_fn("tpl", "hello", location="us-central1", org_id="org-b")
        k_eu = key_fn("tpl", "hello", location="europe-west4", org_id="org-a")
        self.assertEqual(len({k_a, k_b, k_eu}), 3)

        # End-to-end: org-b does not hit org-a's cached system prompt verdict
        redis = _ma_tests._RichCacheRedis(hashes={"agy:ops:settings": {"model_armor_mode": "enforce_mask"}})
        ma, det = _make_ma(redis_client=redis)
        req = lambda: {"model": "m", "system": "shared sys", "messages": [{"role": "user", "content": "hi"}]}
        await ma.async_pre_call_hook(_make_user(org_id="org-a"), None, req(), "anthropic_messages")
        await ma.async_pre_call_hook(_make_user(org_id="org-b"), None, req(), "anthropic_messages")
        self.assertEqual(sum(1 for c in det.calls if c["text"] == "shared sys"), 2)

        # Same org-a hits cache on repeat
        await ma.async_pre_call_hook(_make_user(org_id="org-a"), None, req(), "anthropic_messages")
        self.assertEqual(sum(1 for c in det.calls if c["text"] == "shared sys"), 2)


if __name__ == "__main__":
    unittest.main()
