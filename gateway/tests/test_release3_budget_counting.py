"""Release 3 Gateway & Lua regression tests (items #54, #58, #59, #61, #65, #66, #67, #68, #70)."""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import importlib.util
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

from fastapi import HTTPException  # noqa: E402
import callbacks  # noqa: E402

RAW_LUA = (GATEWAY_DIR / "redis_budget.lua").read_text(encoding="utf-8")
AUGMENTED_LUA = callbacks._augment_budget_lua_with_user_snapshot(RAW_LUA)
USAGE_TABLE = "demo.ag_finops.inference_usage_events"


class _RecordingBQ:
    def __init__(self) -> None:
        self.rows: List[Dict[str, Any]] = []

    def insert_rows_json(self, _table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        self.rows.extend(dict(r) for r in rows)
        return []


class _LuaAsyncRedis:
    """Async Redis test double backed by the real Lua 5.2 VM."""

    def __init__(self, *, use_augmented: bool = True) -> None:
        self.vm = _new_lua_vm()
        self.lua_source = AUGMENTED_LUA if use_augmented else RAW_LUA
        self.vm.kv["agy:bootstrap:policies_ready"] = "1"
        self.vm.kv["agy:user_id:u-alice"] = json.dumps({
            "user_id": "u-alice",
            "org_id": "org-acme",
            "bu_id": "bu-eng",
            "team_id": "team-platform",
            "user_email": "alice@corp.example",
            "status": "active",
        })
        self.vm.hashes["agy:policy:org:org-acme"] = {"monthly_uncapped": "1"}
        self.vm.hashes["agy:policy:bu:bu-eng"] = {"monthly_uncapped": "1"}
        self.vm.hashes["agy:policy:team:team-platform"] = {"monthly_uncapped": "1"}
        self.vm.hashes["agy:policy:user:u-alice"] = {"monthly_uncapped": "1"}
        self.lists: Dict[str, List[str]] = {}
        self.eval_calls: List[Dict[str, Any]] = []
        self.set_calls: List[Tuple[str, str, Optional[int]]] = []
        self.get_calls: List[str] = []

    async def script_load(self, _src: str) -> str:
        return "sha-r3"

    async def evalsha(self, sha: str, numkeys: int, *args: Any) -> Any:
        keys = [str(a) for a in args[:numkeys]]
        argv = [str(a) for a in args[numkeys:]]
        self.eval_calls.append({"sha": sha, "keys": keys, "argv": argv})
        return self.vm.eval_script(self.lua_source, keys, argv)

    async def get(self, key: str) -> Optional[str]:
        self.get_calls.append(key)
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
        self.set_calls.append((key, str(value), ex))
        return True

    async def hget(self, key: str, field: str) -> Optional[str]:
        return self.vm.hashes.get(key, {}).get(field)

    async def hgetall(self, key: str) -> Dict[str, str]:
        return dict(self.vm.hashes.get(key, {}))

    async def lpush(self, key: str, value: str) -> int:
        self.lists.setdefault(key, []).insert(0, value)
        return len(self.lists[key])

    async def ltrim(self, key: str, start: int, stop: int) -> bool:
        if key in self.lists:
            self.lists[key] = self.lists[key][start : stop + 1]
        return True


def _make_user(
    *,
    user_id: str = "u-alice",
    team_id: str = "team-platform",
    bu_id: str = "bu-eng",
    org_id: str = "org-acme",
) -> SimpleNamespace:
    return SimpleNamespace(
        api_key="dpop:dev-r3-key",
        user_id=user_id,
        team_id=team_id,
        metadata={
            "org_id": org_id,
            "bu_id": bu_id,
            "team_id": team_id,
            "user_id": user_id,
            "user_email": f"{user_id}@corp.example",
            "auth_phase": "citizen_dpop",
        },
    )


def _make_cb(
    redis_client: Any,
    bq: Optional[_RecordingBQ] = None,
) -> callbacks.HierarchicalBudgetCallback:
    cb = callbacks.HierarchicalBudgetCallback()
    cb._redis = redis_client
    cb._lua_sha = "sha-r3"
    cb._portal_url = "https://portal.corp.example"
    cb._settle_retry_base_delay_sec = 0.0
    cb._settle_bg_retry_delays_sec = (0.005, 0.005, 0.005)
    if bq is not None:
        cb._bq_client = bq
        cb._bq_finops_table = USAGE_TABLE
        cb._bq_tool_usage_table = ""
        cb._bq_soc_table = ""
    return cb


def _new_lua_vm() -> _cb_tests._InMemoryRedisLuaVM:
    try:
        return _cb_tests._InMemoryRedisLuaVM()
    except RuntimeError as exc:
        if os.getenv("CI", "").strip().lower() == "true":
            raise
        raise unittest.SkipTest(f"liblua unavailable outside CI: {exc}") from exc


def _scope_keys(
    day: str = "2026-12-30",
    month: str = "2026-12",
) -> Tuple[List[str], List[str], List[str], List[str]]:
    scopes = ["user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly"]
    tags = [f"u1:{day}", f"u1:{month}", f"t1:{month}", f"b1:{month}", f"o1:{month}"]
    policies = [
        "agy:policy:user_daily:u1",
        "agy:policy:user:u1",
        "agy:policy:team:t1",
        "agy:policy:bu:b1",
        "agy:policy:org:o1",
    ]
    check_keys: List[str] = []
    settle_keys: List[str] = []
    for s, t, pk in zip(scopes, tags, policies):
        sk = f"agy:spend:{s}:{t}"
        ik = f"agy:inflight:{s}:{t}"
        check_keys.extend([sk, ik, pk])
        settle_keys.extend([sk, ik])
    return check_keys, settle_keys, scopes, tags


# ---------------------------------------------------------------------------
# #54 (gm0): Multimodal token estimation (images & PDFs)
# ---------------------------------------------------------------------------
class MultimodalTokenEstimationTests(unittest.TestCase):
    def test_gemini_ten_screenshots_counted_as_fixed_tokens_not_file_size(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        img_b64 = base64.b64encode(b"\x89PNG" + (b"\xab" * 400_000)).decode("ascii")
        req = {
            "model": "gemini-4-neon",
            "contents": [
                {
                    "role": "user",
                    "parts": [{"text": "Compare these screenshots"}]
                    + [
                        {"inlineData": {"mimeType": "image/png", "data": img_b64}}
                        for _ in range(10)
                    ],
                }
            ],
            "generationConfig": {"maxOutputTokens": 1024},
        }
        res_micro, est_in = cb._estimate_reservation_micro_usd(req, "gemini-4-neon")
        # 10 * 1,120 = 11,200 image tokens + tiny JSON wrapper (NOT ~1,333,491!)
        self.assertGreaterEqual(est_in, 11_200)
        self.assertLess(est_in, 12_000)
        # Input ~$0.034 + 1024 * $15/1M ($0.015) ~= $0.05 (NOT $4.12!)
        self.assertLess(res_micro, 80_000)

    def test_gemini_nested_function_response_parts_and_snake_case(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        img_b64 = base64.b64encode(b"\xff" * 400_000).decode("ascii")
        req = {
            "model": "gemini-4-neon",
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {
                            "functionResponse": {
                                "name": "take_screenshot",
                                "response": {"ok": True},
                                "parts": [
                                    {"inlineData": {"mimeType": "image/jpeg", "data": img_b64}},
                                    {"inline_data": {"mime_type": "image/webp", "data": img_b64}},
                                ],
                            }
                        }
                    ],
                }
            ],
        }
        _, est_in = cb._estimate_reservation_micro_usd(req, "gemini-4-neon")
        self.assertGreaterEqual(est_in, 2 * 1_120)
        self.assertLess(est_in, 2 * 1_120 + 200)

    def test_openai_and_claude_images_audio_and_files(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        img_b64 = base64.b64encode(b"\x01" * 300_000).decode("ascii")
        audio_b64 = base64.b64encode(b"\x02" * 512_000).decode("ascii")
        pdf_raw = b"%PDF-1.7\n<< /Type /Pages /Count 3 >>\n<< /Type /Page >>\n<< /Type/Page>>\n<< /Type /Page >>\n"
        pdf_b64 = base64.b64encode(pdf_raw).decode("ascii")

        openai_req = {
            "model": "gpt-6.2-sol",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "Inspect"},
                        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{img_b64}"}},
                        {"type": "input_audio", "input_audio": {"data": audio_b64, "format": "mp3"}},
                        {"type": "file", "file": {"filename": "spec.pdf", "file_data": pdf_b64}},
                    ],
                }
            ],
        }
        _, oai_in = cb._estimate_reservation_micro_usd(openai_req, "gpt-6.2-sol")
        # 1,120 (img) + 1,000 (512KB audio // 512) + 1,680 (3-page PDF) = 3,800 + tiny JSON
        self.assertGreaterEqual(oai_in, 3_800)
        self.assertLess(oai_in, 4_100)

        claude_req = {
            "model": "claude-sonnet-5-5",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {"type": "base64", "media_type": "image/png", "data": img_b64},
                        },
                        {
                            "type": "document",
                            "source": {"type": "base64", "media_type": "application/pdf", "data": pdf_b64},
                        },
                    ],
                }
            ],
        }
        _, claude_in = cb._estimate_reservation_micro_usd(claude_req, "claude-sonnet-5-5")
        self.assertGreaterEqual(claude_in, 1_120 + 3 * 560)
        self.assertLess(claude_in, 1_120 + 3 * 560 + 200)

    def test_pdf_page_count_excludes_pages_dict_and_handles_fallbacks_and_caps(self) -> None:
        # 1. /Type /Pages and /Type /PageLabel excluded; /Type /Page counted
        pdf = b"%PDF-1.4\n/Type /Pages\n/Type /PageLabel\n/Type /Page\n/Type/Page>>\n"
        self.assertEqual(
            callbacks._estimate_pdf_pages_from_base64(base64.b64encode(pdf).decode("ascii")),
            2,
        )
        # 2. Clamped at 200 pages when marker count exceeds 200
        many = b"%PDF-1.4\n" + (b"<< /Type /Page >>\n" * 350)
        self.assertEqual(
            callbacks._estimate_pdf_pages_from_base64(base64.b64encode(many).decode("ascii")),
            200,
        )
        # 3. No markers -> size fallback max(1, min(100, raw_bytes // 65_536))
        compressed = b"%PDF-1.7\n" + (b"Z" * (65_536 * 6))
        self.assertEqual(
            callbacks._estimate_pdf_pages_from_base64(base64.b64encode(compressed).decode("ascii")),
            6,
        )
        # 4. Over 8 MB -> skips full decode and uses aligned 200-page cap (no drop to 100)
        huge_b64 = "A" * 12_500_000  # ~9.375 MB raw -> 143 pages
        with mock.patch.object(callbacks.base64, "b64decode") as decode_mock:
            self.assertEqual(callbacks._estimate_pdf_pages_from_base64(huge_b64), 143)
            self.assertEqual(callbacks._estimate_pdf_pages_from_base64("A" * 20_000_000), 200)
        decode_mock.assert_not_called()
        # 5. Tiny / invalid base64 -> safe floor of 1 page
        self.assertEqual(callbacks._estimate_pdf_pages_from_base64("!!!"), 1)

    def test_cumulative_pdf_decode_budget_16mb_per_request_falls_back_to_size(self) -> None:
        # Three 6 MiB PDFs with 1 page marker each: first two decode (12 MiB <= 16 MiB),
        # third exceeds remaining 4 MiB budget and falls back to raw_bytes // 65_536 = 96 pages.
        raw_size = 6 * 1024 * 1024
        marker = b"%PDF-1.7\n<< /Type /Page >>\n"
        pdf_b64 = base64.b64encode(marker + (b"0" * (raw_size - len(marker)))).decode("ascii")
        payload = {
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"inlineData": {"mimeType": "application/pdf", "data": pdf_b64}}
                        for _ in range(3)
                    ],
                }
            ]
        }
        with mock.patch.object(
            callbacks.base64, "b64decode", wraps=base64.b64decode
        ) as decode_spy:
            stripped, media_tokens = callbacks._scan_multimodal_media(payload)
        self.assertEqual(decode_spy.call_count, 2)
        self.assertEqual(stripped, 3 * len(pdf_b64))
        self.assertEqual(media_tokens, (1 + 1 + 96) * callbacks.PDF_EST_TOKENS_PER_PAGE)

    def test_json_string_content_bytes_ascii_fast_path_skips_json_dumps(self) -> None:
        samples = [
            "".join(chr(c) for c in range(128)),
            "QUJDREVGRw==\r\n" * 512,
            'quote"slash\\tab\tbell\bform\fctrl\x00\x07\x0b\x0e\x1fdel\x7f',
        ]
        expected = [len(json.dumps(s, ensure_ascii=False).encode("utf-8")) - 2 for s in samples]
        with mock.patch.object(
            callbacks.json, "dumps", side_effect=AssertionError("must not call json.dumps for ASCII")
        ):
            for sample, exp_len in zip(samples, expected):
                self.assertEqual(callbacks._json_string_content_bytes(sample), exp_len)
        # Non-ASCII continues to match json.dumps UTF-8 byte length.
        unicode_sample = 'hello \u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35\n"end"'
        self.assertEqual(
            callbacks._json_string_content_bytes(unicode_sample),
            len(json.dumps(unicode_sample, ensure_ascii=False).encode("utf-8")) - 2,
        )

    def test_plain_text_document_and_text_not_stripped(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        text_body = "x" * 40_000
        req = {
            "model": "claude-sonnet-5-5",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "document",
                            "source": {"type": "text", "media_type": "text/plain", "data": text_body},
                        }
                    ],
                }
            ],
        }
        _, est_in = cb._estimate_reservation_micro_usd(req, "claude-sonnet-5-5")
        self.assertGreaterEqual(est_in, 10_000)


# ---------------------------------------------------------------------------
# #58 (bu0) & #61 (bu3): Settled-only triggers, BUDGET_RESERVED_IN_FLIGHT, limit in alert key
# ---------------------------------------------------------------------------
class SettledBudgetAndAlertDedupTests(unittest.IsolatedAsyncioTestCase):
    def test_inflight_holds_do_not_trigger_alerts_downgrade_or_exhausted(self) -> None:
        vm = _new_lua_vm()
        check_keys, _, scopes, tags = _scope_keys()
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user_daily:u1"] = {
            "limit_micro_usd": "25000000",  # $25.00
            "alert1_pct": "70",
            "alert2_pct": "85",
            "downgrade_pct": "90",
            "hard_stop_pct": "100",
        }
        # $10.00 settled (40% of $25)
        vm.kv["agy:spend:user_daily:u1:2026-12-30"] = "10000000"
        now_ts = 1_798_600_000

        # Launch 10 parallel calls holding $1.455 each ($14.55 total -> $24.55 projected <= $25)
        for i in range(10):
            res = vm.eval_script(
                AUGMENTED_LUA,
                check_keys,
                ["CHECK_AND_RESERVE", "1455000", str(now_ts), "agy:alerted", *scopes, *tags, f"p-{i}", "3600"],
            )
            self.assertEqual(res[0], "ALLOW", f"call {i} should ALLOW at 40% settled")
            self.assertEqual(res[2], 40)
            self.assertEqual(res[3], "")

        # Zero 70/85/90/100% alerts written!
        self.assertFalse(any(k.startswith("agy:alerted:") for k in vm.kv))

        # 11th parallel call pushes projected to $26.005 > $25 while settled is $10.00 -> BUDGET_RESERVED_IN_FLIGHT
        res11 = vm.eval_script(
            AUGMENTED_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "1455000", str(now_ts), "agy:alerted", *scopes, *tags, "p-10", "3600"],
        )
        self.assertEqual(res11[0], "BLOCK")
        self.assertEqual(res11[1], "user_daily")
        self.assertEqual(res11[2], 40)
        self.assertEqual(res11[3], "")
        self.assertEqual(res11[5], "BUDGET_RESERVED_IN_FLIGHT")
        self.assertEqual(res11[6], 5)
        # Still zero alerts written!
        self.assertFalse(any(k.startswith("agy:alerted:") for k in vm.kv))

    def test_zero_dollar_freeze_returns_budget_exceeded_not_inflight_hold(self) -> None:
        vm = _new_lua_vm()
        check_keys, _, scopes, tags = _scope_keys()
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user_daily:u1"] = {"limit_micro_usd": "0"}
        res = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", "1798600000", "agy:alerted", *scopes, *tags, "z-1", "3600"],
        )
        self.assertEqual(res[0], "BLOCK")
        self.assertEqual(res[1], "user_daily")
        self.assertEqual(res[5] if len(res) >= 6 else "", "")

    def test_settled_downgrade_and_exhausted_still_fire_and_broader_exhausted_wins(self) -> None:
        vm = _new_lua_vm()
        check_keys, _, scopes, tags = _scope_keys()
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"limit_micro_usd": "100000000"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user_daily:u1"] = {"limit_micro_usd": "25000000"}
        now_ts = 1_798_600_000

        # Settled at 90% ($22.50), small hold fits -> DOWNGRADE + 70/85/90 alerts
        vm.kv["agy:spend:user_daily:u1:2026-12-30"] = "22500000"
        res_dg = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "100000", str(now_ts), "agy:alerted", *scopes, *tags, "dg-1", "3600"],
        )
        self.assertEqual(res_dg[0], "DOWNGRADE")
        self.assertEqual(res_dg[1], "user_daily")
        self.assertIn("user_daily:90:90", res_dg[3])

        # Broader org scope truly exhausted (100%) beats narrower user_daily in-flight hold block
        vm.kv["agy:spend:user_daily:u1:2026-12-30"] = "10000000"
        res_hold = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "10000000", str(now_ts), "agy:alerted", *scopes, *tags, "hold-1", "3600"],
        )
        self.assertEqual(res_hold[0], "ALLOW")
        # Now user_daily has spend=$10, inflight=$10.10, est=$10 (spend+est=$20 <= $25 < projected=$30.10)
        vm.kv["agy:spend:org_monthly:o1:2026-12"] = "100000000"
        res_org = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "10000000", str(now_ts), "agy:alerted", *scopes, *tags, "org-1", "3600"],
        )
        self.assertEqual(res_org[0], "BLOCK")
        self.assertEqual(res_org[1], "org_monthly")
        self.assertEqual(res_org[5] if len(res_org) >= 6 else "", "")
        self.assertIn("org_monthly:100:100", res_org[3])

    def test_zero_inflight_and_single_call_over_limit_return_budget_exceeded_not_inflight(self) -> None:
        vm = _new_lua_vm()
        check_keys, _, scopes, tags = _scope_keys()
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user_daily:u1"] = {
            "limit_micro_usd": "10000000",  # $10.00
            "downgrade_pct": "90",
            "hard_stop_pct": "100",
        }
        now_ts = 1_798_600_000

        # 1. inflight == 0, $9.95 / $10.00 spent, $0.20 request -> BUDGET_EXCEEDED (settled_pct=99)
        vm.kv["agy:spend:user_daily:u1:2026-12-30"] = "9950000"
        res_zero = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "200000", str(now_ts), "agy:alerted", *scopes, *tags, "z-inf", "3600"],
        )
        self.assertEqual(res_zero[0], "BLOCK")
        self.assertEqual(res_zero[1], "user_daily")
        self.assertEqual(res_zero[2], 99)
        self.assertEqual(res_zero[5] if len(res_zero) >= 6 else "", "")
        self.assertEqual(res_zero[3], "")

        # 2. inflight > 0 ($0.10), $9.95 / $10.00 spent, $0.20 request (spend+est > $10) -> BUDGET_EXCEEDED
        vm.kv["agy:spend:user_daily:u1:2026-12-30"] = "9500000"
        self.assertEqual(
            vm.eval_script(
                RAW_LUA,
                check_keys,
                ["CHECK_AND_RESERVE", "100000", str(now_ts), "agy:alerted", *scopes, *tags, "h-1", "3600"],
            )[0],
            "DOWNGRADE",
        )
        vm.kv["agy:spend:user_daily:u1:2026-12-30"] = "9950000"
        res_big = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "200000", str(now_ts), "agy:alerted", *scopes, *tags, "big-1", "3600"],
        )
        self.assertEqual(res_big[0], "BLOCK")
        self.assertEqual(res_big[5] if len(res_big) >= 6 else "", "")

        # 3. inflight > 0 ($0.30 total), $9.50 / $10.00 spent, $0.40 request (spend+est=$9.90 <= $10 < $10.20)
        #    -> BUDGET_RESERVED_IN_FLIGHT
        vm.kv["agy:spend:user_daily:u1:2026-12-30"] = "9500000"
        self.assertEqual(
            vm.eval_script(
                RAW_LUA,
                check_keys,
                ["CHECK_AND_RESERVE", "200000", str(now_ts), "agy:alerted", *scopes, *tags, "h-2", "3600"],
            )[0],
            "DOWNGRADE",
        )
        res_inf = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "400000", str(now_ts), "agy:alerted", *scopes, *tags, "inf-1", "3600"],
        )
        self.assertEqual(res_inf[0], "BLOCK")
        self.assertEqual(res_inf[5], "BUDGET_RESERVED_IN_FLIGHT")
        self.assertEqual(res_inf[6], 5)
        self.assertEqual(res_inf[2], 95)

        # 4. Shadow mode at 95% settled with active in-flight hold still emits SHADOW_DOWNGRADE
        vm.hashes["agy:policy:user_daily:u1"]["enforcement_mode"] = "shadow"
        res_sh = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "400000", str(now_ts), "agy:alerted", *scopes, *tags, "sh-1", "3600"],
        )
        self.assertEqual(res_sh[0], "ALLOW")
        self.assertEqual(res_sh[7], "SHADOW_DOWNGRADE")
        self.assertEqual(res_sh[8], "user_daily")

    async def test_pre_call_hook_maps_inflight_block_to_429_retry_5_plain_message(self) -> None:
        redis_client = _LuaAsyncRedis()
        bq = _RecordingBQ()
        today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        redis_client.vm.hashes["agy:policy:user_daily:u-alice"] = {"limit_micro_usd": "100000"}
        redis_client.vm.kv[f"agy:spend:user_daily:u-alice:{today}"] = "50000"
        cb = _make_cb(redis_client, bq)

        # With inflight == 0, 50k + ~61.5k > 100k -> BUDGET_EXCEEDED (not BUDGET_RESERVED_IN_FLIGHT)
        with self.assertRaises(HTTPException) as cm_ex:
            await cb.async_pre_call_hook(
                _make_user(),
                None,
                {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
                "generate_content",
            )
        self.assertEqual(cm_ex.exception.status_code, 429)
        self.assertEqual(cm_ex.exception.headers["X-AGY-Error-Code"], "BUDGET_EXCEEDED")
        self.assertIn("$0.05 of your $0.10 budget for today", cm_ex.exception.detail)

        # With limit=150k, spend=50k, active inflight=50k, 50k + ~61.5k <= 150k < 161.5k -> BUDGET_RESERVED_IN_FLIGHT
        bq.rows.clear()
        redis_client.vm.hashes["agy:policy:user_daily:u-alice"] = {"limit_micro_usd": "150000"}
        ik = f"agy:inflight:user_daily:u-alice:{today}"
        future_exp = int(dt.datetime.now(dt.timezone.utc).timestamp()) + 3600
        redis_client.vm.kv[f"{ik}:inflight_sum"] = "50000"
        redis_client.vm.kv[ik] = "50000"
        redis_client.vm.hashes[f"{ik}:inflight_req"] = {"active-req": "50000"}
        redis_client.vm.zsets[f"{ik}:inflight_exp"] = {"active-req": float(future_exp)}
        with self.assertRaises(HTTPException) as cm:
            await cb.async_pre_call_hook(
                _make_user(),
                None,
                {"model": "gemini-4-hydrogen", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
                "generate_content",
            )
        exc = cm.exception
        self.assertEqual(exc.status_code, 429)
        self.assertEqual(exc.detail, "Too many calls are running at once. Try again in a few seconds.")
        self.assertEqual(exc.headers["Retry-After"], "5")
        self.assertEqual(exc.headers["X-AGY-Error-Code"], "BUDGET_RESERVED_IN_FLIGHT")
        self.assertEqual(exc.headers["X-AGY-Block-Category"], "rate_limit")
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(bq.rows[0]["error_code"], "BUDGET_RESERVED_IN_FLIGHT")
        self.assertEqual(redis_client.lists.get("agy:alerts:recent"), None)

    def test_alert_dedup_key_includes_effective_limit_so_raise_and_topup_reset_warnings(self) -> None:
        vm = _new_lua_vm()
        check_keys, _, scopes, tags = _scope_keys()
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"limit_micro_usd": "1000000000"}  # $1,000
        vm.kv["agy:spend:team_monthly:t1:2026-12"] = "720000000"  # $720 (72%)
        now_ts = 1_798_600_000

        res1 = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "r1", "3600"],
        )
        self.assertEqual(res1[3], "team_monthly:70:72")
        self.assertIn("agy:alerted:team_monthly:t1:2026-12:1000000000:70", vm.kv)

        # Same limit -> deduplicated
        res2 = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "r2", "3600"],
        )
        self.assertEqual(res2[3], "")

        # Hit 100% and stop on $1,000 limit
        vm.kv["agy:spend:team_monthly:t1:2026-12"] = "1000000000"
        res3 = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "r3", "3600"],
        )
        self.assertEqual(res3[0], "BLOCK")
        self.assertIn("agy:alerted:team_monthly:t1:2026-12:1000000000:100", vm.kv)

        # Raise via top-up to $2,000 -> warnings fire again at 73% of $2,000 ($1,460)
        vm.hashes["agy:policy:team:t1"]["topup_micro_usd"] = "1000000000"
        vm.kv["agy:spend:team_monthly:t1:2026-12"] = "1460000000"
        res4 = vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "10000", str(now_ts), "agy:alerted", *scopes, *tags, "r4", "3600"],
        )
        self.assertEqual(res4[0], "ALLOW")
        self.assertEqual(res4[3], "team_monthly:70:73")
        self.assertIn("agy:alerted:team_monthly:t1:2026-12:2000000000:70", vm.kv)


# ---------------------------------------------------------------------------
# #59 (bu1): Billing cycle start day suffix + pending switch promotion
# ---------------------------------------------------------------------------
class BillingCycleStartDayTests(unittest.IsolatedAsyncioTestCase):
    def test_month_key_includes_unpadded_start_day_when_not_one(self) -> None:
        utc = dt.timezone.utc
        self.assertEqual(
            callbacks._current_period_keys(dt.datetime(2026, 12, 10, tzinfo=utc), utc, 1)[1],
            "2026-12",
        )
        self.assertEqual(
            callbacks._current_period_keys(dt.datetime(2026, 12, 10, tzinfo=utc), utc, 15)[1],
            "2026-11-d15",
        )
        self.assertEqual(
            callbacks._current_period_keys(dt.datetime(2026, 12, 15, tzinfo=utc), utc, 15)[1],
            "2026-12-d15",
        )
        self.assertEqual(
            callbacks._current_period_keys(dt.datetime(2026, 12, 10, tzinfo=utc), utc, 5)[1],
            "2026-12-d5",
        )
        self.assertEqual(
            callbacks._current_period_keys(dt.datetime(2026, 1, 10, tzinfo=utc), utc, 15)[1],
            "2025-12-d15",
        )

    def test_pending_billing_cycle_start_day_activates_at_effective_timestamp(self) -> None:
        utc = dt.timezone.utc
        ops = {
            "billing_cycle_start_day": "1",
            "pending_billing_cycle_start_day": "15",
            "pending_billing_cycle_effective_at": "2026-12-15T00:00:00Z",
        }
        before = dt.datetime(2026, 12, 14, 23, 59, 59, tzinfo=utc)
        exact = dt.datetime(2026, 12, 15, 0, 0, 0, tzinfo=utc)
        self.assertEqual(callbacks._resolve_effective_billing_cycle_start_day(ops, before), 1)
        self.assertEqual(callbacks._resolve_effective_billing_cycle_start_day(ops, exact), 15)

        # Switching back to day 1 also works when due
        ops_back = {
            "billing_cycle_start_day": "15",
            "pending_billing_cycle_start_day": "1",
            "pending_billing_cycle_effective_at": "2027-01-01T00:00:00Z",
        }
        self.assertEqual(
            callbacks._resolve_effective_billing_cycle_start_day(
                ops_back, dt.datetime(2027, 1, 1, 0, 0, 0, tzinfo=utc)
            ),
            1,
        )

    async def test_pre_call_and_settle_use_promoted_pending_start_day(self) -> None:
        redis_client = _LuaAsyncRedis()
        redis_client.vm.hashes["agy:ops:settings"] = {
            "billing_cycle_start_day": "1",
            "pending_billing_cycle_start_day": "15",
            "pending_billing_cycle_effective_at": "2026-12-15T00:00:00Z",
        }
        cb = _make_cb(redis_client)
        fixed_now = dt.datetime(2026, 12, 20, 12, 0, 0, tzinfo=dt.timezone.utc)

        class _FixedDT(dt.datetime):
            @classmethod
            def now(cls, tz: Any = None) -> dt.datetime:
                return fixed_now if tz is None else fixed_now.astimezone(tz)

        with mock.patch.object(callbacks.dt, "datetime", _FixedDT):
            out = await cb.async_pre_call_hook(
                _make_user(), None, {"model": "gemini-4-neon"}, "generate_content"
            )
            await cb.async_log_success_event(
                kwargs={"litellm_params": {"metadata": out["metadata"]}},
                response_obj={"usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10}},
                start_time=0.0,
                end_time=1.0,
            )
        self.assertIn("agy:spend:team_monthly:team-platform:2026-12-d15", redis_client.eval_calls[0]["keys"])
        self.assertIn("agy:spend:team_monthly:team-platform:2026-12-d15", redis_client.eval_calls[1]["keys"])


# ---------------------------------------------------------------------------
# #65 (gm1): Mid-stream error refunds hold (charge strictly for delivered output)
# ---------------------------------------------------------------------------
class MidStreamErrorSettlementTests(unittest.IsolatedAsyncioTestCase):
    async def test_first_chunk_sse_error_charges_zero_and_records_real_code_on_close(self) -> None:
        redis_client = _LuaAsyncRedis()
        bq = _RecordingBQ()
        cb = _make_cb(redis_client, bq)
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "contents": [{"role": "user", "parts": [{"text": "p" * 800_000}]}],
            },
            "agenerate_content_stream",
        )

        async def _err_first():
            yield b'data: {"error":{"code":429,"message":"Resource exhausted","status":"RESOURCE_EXHAUSTED"}}\n\n'
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"never reached"}]}}]}\n\n'

        gen = cb.async_post_call_streaming_iterator_hook(_make_user(), _err_first(), req)
        await gen.__anext__()
        # Simulate LiteLLM create_response closing generator after seeing error first frame
        await gen.aclose()

        settle_calls = [c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        self.assertEqual(int(settle_calls[0]["argv"][2]), 0)
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(bq.rows[0]["http_status"], 429)
        self.assertEqual(bq.rows[0]["error_code"], "UPSTREAM_RATE_LIMIT")
        self.assertEqual(bq.rows[0]["estimated_usd"], 0.0)

    async def test_mid_stream_sse_error_after_partial_text_charges_output_only_and_logs_row(self) -> None:
        redis_client = _LuaAsyncRedis()
        bq = _RecordingBQ()
        cb = _make_cb(redis_client, bq)
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "contents": [{"role": "user", "parts": [{"text": "p" * 800_000}]}],
                "generationConfig": {"maxOutputTokens": 65536},
            },
            "agenerate_content_stream",
        )

        async def _err_mid():
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}\n\n'
            yield b'data: {"error":{"code":503,"message":"Service unavailable","status":"UNAVAILABLE"}}\n\n'

        chunks = [c async for c in cb.async_post_call_streaming_iterator_hook(_make_user(), _err_mid(), req)]
        self.assertEqual(len(chunks), 2)

        settle_calls = [c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        # "Hello" = 5 chars -> ceil(5/4) = 2 tokens * $15/1M = 30 micro-USD (NOT ~$1.09 hold!)
        self.assertEqual(int(settle_calls[0]["argv"][2]), 30)
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(bq.rows[0]["http_status"], 503)
        self.assertEqual(bq.rows[0]["error_code"], "UPSTREAM_UNAVAILABLE")

        # Late success event must not double-settle or duplicate usage row
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req["metadata"]}},
            response_obj=None,
            start_time=0.0,
            end_time=1.0,
        )
        self.assertEqual(len([c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"]), 1)
        self.assertEqual(len(bq.rows), 1)

    async def test_mid_stream_exception_with_no_output_charges_zero(self) -> None:
        redis_client = _LuaAsyncRedis()
        cb = _make_cb(redis_client)
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "contents": [{"role": "user", "parts": [{"text": "p" * 400_000}]}],
            },
            "agenerate_content_stream",
        )

        async def _boom():
            if False:
                yield b""
            raise RuntimeError("upstream reset")

        with self.assertRaises(RuntimeError):
            async for _ in cb.async_post_call_streaming_iterator_hook(_make_user(), _boom(), req):
                pass
        settle_calls = [c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"]
        self.assertEqual(len(settle_calls), 1)
        self.assertEqual(int(settle_calls[0]["argv"][2]), 0)
        await cb.shutdown(timeout=0.5)

    async def test_mid_stream_exception_without_failure_hook_emits_row_via_watchdog(self) -> None:
        redis_client = _LuaAsyncRedis()
        bq = _RecordingBQ()
        cb = _make_cb(redis_client, bq)
        cb._stream_settle_watchdog_delay_sec = 0.02
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "contents": [{"role": "user", "parts": [{"text": "p" * 400_000}]}],
            },
            "agenerate_content_stream",
        )

        async def _timeout_mid():
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"abcd"}]}}]}\n\n'
            raise TimeoutError("stream timed out")

        with self.assertRaises(TimeoutError):
            async for _ in cb.async_post_call_streaming_iterator_hook(_make_user(), _timeout_mid(), req):
                pass
        await asyncio.sleep(0.08)
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(bq.rows[0]["http_status"], 504)
        self.assertEqual(bq.rows[0]["error_code"], "UPSTREAM_TIMEOUT")
        # 4 chars -> 1 token * $15/1M = 15 micro-USD (output only)
        self.assertAlmostEqual(bq.rows[0]["estimated_usd"], 0.000015, places=6)

    def test_extract_stream_error_ignores_model_armor_synthetic_frames(self) -> None:
        self.assertIsNone(
            callbacks._extract_stream_error(
                {"error": {"code": "MODEL_ARMOR_RESPONSE_BLOCKED", "message": "blocked"}}
            )
        )
        self.assertEqual(
            callbacks._extract_stream_error(
                {"type": "error", "error": {"type": "overloaded_error", "message": "busy"}}
            )[:2],  # type: ignore[index]
            (503, "UPSTREAM_UNAVAILABLE"),
        )


# ---------------------------------------------------------------------------
# #66 (gm2): Cached input share in Redis for stopped/blocked Gemini calls
# ---------------------------------------------------------------------------
class CachedShareOnAbortTests(unittest.IsolatedAsyncioTestCase):
    async def test_completed_call_stores_cache_share_and_stopped_call_applies_discount(self) -> None:
        redis_client = _LuaAsyncRedis()
        bq = _RecordingBQ()
        cb = _make_cb(redis_client, bq)
        headers = {"X-AGY-Conversation-Id": "conv-cache-1"}
        shared_first_turn = {"role": "user", "parts": [{"text": "hello shared prefix"}]}

        # 1. Completed Gemini call with 90% cached prompt (180k / 200k)
        req1_payload = {
            "model": "gemini-4-neon",
            "contents": [shared_first_turn],
            "proxy_server_request": {"headers": headers},
        }
        req1 = await cb.async_pre_call_hook(
            _make_user(),
            None,
            dict(req1_payload),
            "generate_content",
        )
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req1["metadata"]}},
            response_obj={
                "usageMetadata": {
                    "promptTokenCount": 200_000,
                    "cachedContentTokenCount": 180_000,
                    "candidatesTokenCount": 100,
                }
            },
            start_time=0.0,
            end_time=1.0,
        )
        prefix_hash = callbacks._compute_prompt_prefix_hash(req1_payload)
        key = f"agy:cache_share:u-alice:conv-cache-1:gemini-4-neon:{prefix_hash}"
        self.assertIn(key, redis_client.vm.kv)
        stored = json.loads(redis_client.vm.kv[key])
        self.assertAlmostEqual(float(stored["share"]), 0.9, places=4)
        self.assertEqual(int(stored["cached_tokens"]), 180_000)
        self.assertEqual(redis_client.vm.ttls[key], 7200)

        # 2. Next call in same conversation & prefix stopped before usageMetadata (200k-token prompt)
        req2 = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {
                "model": "gemini-4-neon",
                "contents": [
                    shared_first_turn,
                    {"role": "user", "parts": [{"text": "a" * 800_000}]},
                ],
                "proxy_server_request": {"headers": headers},
            },
            "agenerate_content_stream",
        )

        async def _stopped():
            yield b'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n'
            raise asyncio.CancelledError("user pressed stop")

        gen = cb.async_post_call_streaming_iterator_hook(_make_user(), _stopped(), req2)
        await gen.__anext__()
        with self.assertRaises(asyncio.CancelledError):
            await gen.__anext__()

        settle2 = [c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"][-1]
        billed_micro = int(settle2["argv"][2])
        # ~200k tokens with 180k capped cached on gemini-4-neon ($3/$0.15): ~$0.087 (NOT ~$0.60!)
        self.assertGreater(billed_micro, 80_000)
        self.assertLess(billed_micro, 95_000)
        row_499 = bq.rows[-1]
        self.assertEqual(row_499["http_status"], 499)
        self.assertEqual(row_499["cached_input_tokens"], 180_000)

        # 3. Without conversation_id/chat_id, no global cross-chat fallback key is written (GW-12)
        kv_before = set(redis_client.vm.kv.keys())
        req3 = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "vertex_ai/gemini-4-neon", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            "generate_content",
        )
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": req3["metadata"]}},
            response_obj={"usageMetadata": {"promptTokenCount": 1000, "cachedContentTokenCount": 500, "candidatesTokenCount": 10}},
            start_time=0.0,
            end_time=1.0,
        )
        self.assertEqual(
            [k for k in redis_client.vm.kv if k not in kv_before and k.startswith("agy:cache_share:")],
            [],
        )

    async def test_claude_message_start_usage_not_overridden_by_cached_share(self) -> None:
        redis_client = _LuaAsyncRedis()
        claude_payload = {
            "model": "claude-sonnet-5-5",
            "messages": [{"role": "user", "content": "x" * 400_000}],
            "proxy_server_request": {"headers": {"X-AGY-Conversation-Id": "conv-claude"}},
        }
        claude_hash = callbacks._compute_prompt_prefix_hash(claude_payload)
        # Plant misleading 0.0 share in Redis
        redis_client.vm.kv[
            f"agy:cache_share:u-alice:conv-claude:claude-sonnet-5-5:{claude_hash}"
        ] = json.dumps({"share": 0.0, "cached_tokens": 0})
        cb = _make_cb(redis_client)
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            claude_payload,
            "anthropic_messages",
        )

        async def _claude_stopped():
            yield (
                b'data: {"type":"message_start","message":{"usage":'
                b'{"input_tokens":10000,"cache_read_input_tokens":90000,"cache_creation_input_tokens":0}}}\n\n'
            )
            raise asyncio.CancelledError("stop")

        gen = cb.async_post_call_streaming_iterator_hook(_make_user(), _claude_stopped(), req)
        await gen.__anext__()
        with self.assertRaises(asyncio.CancelledError):
            await gen.__anext__()

        settle = [c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"][-1]
        # 10k * $2 + 90k * $0.10 = 20,000 + 9,000 = 29,000 micro-USD (exact Anthropic message_start)
        self.assertEqual(int(settle["argv"][2]), 29_000)

    async def test_model_armor_response_block_uses_cached_share_when_usage_missing(self) -> None:
        redis_client = _LuaAsyncRedis()
        ma_payload = {
            "model": "gemini-4-neon",
            "contents": [{"role": "user", "parts": [{"text": "b" * 800_000}]}],
            "proxy_server_request": {"headers": {"X-AGY-Conversation-Id": "conv-ma"}},
        }
        ma_hash = callbacks._compute_prompt_prefix_hash(ma_payload)
        redis_client.vm.kv[
            f"agy:cache_share:u-alice:conv-ma:gemini-4-neon:{ma_hash}"
        ] = json.dumps({"share": 0.9, "cached_tokens": 180_000})
        bq = _RecordingBQ()
        cb = _make_cb(redis_client, bq)
        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            ma_payload,
            "generate_content",
        )
        ma = callbacks.NativeGenAIModelArmorCallback()
        with mock.patch.object(callbacks, "hierarchical_budget", cb):
            await ma._emit_blocked_audit(
                user_api_key_dict=_make_user(),
                data=req,
                stage="response",
                matched_filters=["rai"],
                sanitized_prompt=[],
                streamed_output_chars=8,
            )
        settle = [c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"][-1]
        billed_micro = int(settle["argv"][2])
        self.assertGreater(billed_micro, 80_000)
        self.assertLess(billed_micro, 95_000)


# ---------------------------------------------------------------------------
# #67 (gm3) & #70 (gm6): Settlement idempotency, circuit bypass, bg retry, Dockerfile pin
# ---------------------------------------------------------------------------
class SettlementIdempotencyAndRetryTests(unittest.IsolatedAsyncioTestCase):
    def test_lua_settle_is_idempotent_across_replayed_lost_replies(self) -> None:
        vm = _new_lua_vm()
        check_keys, settle_keys, scopes, tags = _scope_keys()
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user_daily:u1"] = {"limit_micro_usd": "25000000"}
        now_ts = 1_798_600_000

        vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "500000", str(now_ts), "agy:alerted", *scopes, *tags, "req-dup", "3600"],
        )
        for _ in range(4):
            res = vm.eval_script(
                RAW_LUA,
                settle_keys,
                ["SETTLE", "500000", "117000", "172800", "3888000", "3888000", "3888000", "3888000", "req-dup"],
            )
            self.assertEqual(res, ["OK"])

        # Spend charged exactly once, settled key has 86400s TTL, inflight fully cleared
        self.assertEqual(vm.kv["agy:spend:user_daily:u1:2026-12-30"], "117000")
        self.assertEqual(vm.kv["agy:settled:req-dup"], "1")
        self.assertEqual(vm.ttls["agy:settled:req-dup"], 86400)
        self.assertNotIn("agy:inflight:user_daily:u1:2026-12-30:inflight_sum", vm.kv)

        # Even if settled key already exists while hold remains, replay releases hold without re-adding spend
        vm.eval_script(
            RAW_LUA,
            check_keys,
            ["CHECK_AND_RESERVE", "250000", str(now_ts), "agy:alerted", *scopes, *tags, "req-dup", "3600"],
        )
        res_hold = vm.eval_script(
            RAW_LUA,
            settle_keys,
            ["SETTLE", "250000", "999999", "172800", "3888000", "3888000", "3888000", "3888000", "req-dup"],
        )
        self.assertEqual(res_hold, ["OK"])
        self.assertEqual(vm.kv["agy:spend:user_daily:u1:2026-12-30"], "117000")
        self.assertNotIn("agy:inflight:user_daily:u1:2026-12-30:inflight_sum", vm.kv)

    async def test_settle_bypasses_open_circuit_and_retries_in_background_until_recovery(self) -> None:
        class _OutageRedis(_LuaAsyncRedis):
            def __init__(self, fail_settles: int) -> None:
                super().__init__()
                self.fail_settles = fail_settles
                self.settle_attempts = 0

            async def evalsha(self, sha: str, numkeys: int, *args: Any) -> Any:
                argv = [str(a) for a in args[numkeys:]]
                if argv and argv[0] == "SETTLE":
                    self.settle_attempts += 1
                    if self.settle_attempts <= self.fail_settles:
                        raise ConnectionError("connection refused")
                return await super().evalsha(sha, numkeys, *args)

        # Case 1: Circuit breaker is open -> SETTLE still bypasses pause and succeeds immediately
        r1 = _OutageRedis(fail_settles=0)
        cb1 = _make_cb(r1)
        req1 = await cb1.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "generate_content")
        cb1._trip_redis_circuit(ConnectionError("connection refused"))
        self.assertTrue(cb1._is_redis_circuit_open())
        ctx1 = req1["metadata"]["_agy_ctx"]
        self.assertTrue(await cb1._settle_once(ctx1, 42_000))
        self.assertEqual(r1.settle_attempts, 1)

        # Case 2: Redis stays down past 3 fast attempts, recovers on 5th (2nd background retry)
        r2 = _OutageRedis(fail_settles=4)
        cb2 = _make_cb(r2)
        cb2._settle_bg_retry_delays_sec = (0.005, 0.005, 0.005, 0.005)
        req2 = await cb2.async_pre_call_hook(_make_user(), None, {"model": "gemini-4-neon"}, "generate_content")
        ctx2 = req2["metadata"]["_agy_ctx"]
        with self.assertLogs(callbacks.logger, level="WARNING"):
            ok = await cb2._settle_once(ctx2, 77_000)
        self.assertFalse(ok)
        self.assertEqual(r2.settle_attempts, 3)
        self.assertEqual(len(cb2._pending_settle_retries), 1)
        await asyncio.gather(*list(cb2._pending_settle_retries))
        self.assertEqual(r2.settle_attempts, 5)
        today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        self.assertEqual(r2.vm.kv[f"agy:spend:user_daily:u-alice:{today}"], "77000")
        self.assertNotIn(f"agy:inflight:user_daily:u-alice:{today}:inflight_sum", r2.vm.kv)

    async def test_background_settlement_retry_cap_bounds_pending_tasks(self) -> None:
        cb = _make_cb(_LuaAsyncRedis())
        cb._settle_bg_retry_max_pending = 2
        cb._settle_bg_retry_delays_sec = (10.0,)
        base_ctx = {
            "request_id": "r-cap",
            "hierarchy": _make_user().metadata,
            "now_iso": dt.datetime.now(dt.timezone.utc).isoformat(),
            "org_tz": "UTC",
            "billing_cycle_start_day": 1,
            "reserved_micro_usd": 1000,
        }
        self.assertTrue(cb._schedule_settlement_retry({**base_ctx, "request_id": "r1"}, 1000))
        self.assertTrue(cb._schedule_settlement_retry({**base_ctx, "request_id": "r2"}, 1000))
        with self.assertLogs(callbacks.logger, level="ERROR"):
            self.assertFalse(cb._schedule_settlement_retry({**base_ctx, "request_id": "r3"}, 1000))
        self.assertEqual(cb._settle_bg_retries_dropped, 1)
        self.assertEqual(len(cb._pending_settle_retries), 2)
        await cb.shutdown(timeout=0.5)

    def test_dockerfile_pins_exact_redis_version(self) -> None:
        dockerfile = (GATEWAY_DIR / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn('"redis==8.1.0"', dockerfile)
        self.assertNotIn("redis>=", dockerfile)

    async def test_all_gateway_redis_clients_explicitly_use_resp2_protocol(self) -> None:
        import types
        import custom_auth  # noqa: PLC0415
        import otel_ingest  # noqa: PLC0415

        captured: Dict[str, Dict[str, Any]] = {}

        async def _fake_script_load(_src: str) -> str:
            return "sha-proto"

        def _make_ctor(name: str):
            def _ctor(**kwargs: Any) -> Any:
                captured[name] = dict(kwargs)
                return SimpleNamespace(script_load=_fake_script_load, aclose=lambda: asyncio.sleep(0))

            return _ctor

        env = {"REDIS_HOST": "10.0.0.9", "REDIS_PORT": "6379", "REDIS_SSL": "false"}
        prev_auth_client = custom_auth._redis_client
        custom_auth._redis_client = None
        fake_mod = types.ModuleType("redis.asyncio")
        fake_mod.Redis = _make_ctor("otel_ingest")  # type: ignore[attr-defined]
        fake_pkg = types.ModuleType("redis")
        fake_pkg.asyncio = fake_mod  # type: ignore[attr-defined]
        try:
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(callbacks, "aioredis", SimpleNamespace(Redis=_make_ctor("callbacks"))),
                mock.patch.object(custom_auth, "aioredis", SimpleNamespace(Redis=_make_ctor("custom_auth"))),
                mock.patch.dict(sys.modules, {"redis": fake_pkg, "redis.asyncio": fake_mod}),
            ):
                cb = callbacks.HierarchicalBudgetCallback()
                await cb._get_redis()
                await custom_auth._get_redis()
                await otel_ingest._create_pubsub_redis_client()
        finally:
            custom_auth._redis_client = prev_auth_client

        for key in ("callbacks", "custom_auth", "otel_ingest"):
            self.assertEqual(captured[key].get("protocol"), 2, f"{key} must pass protocol=2")


# ---------------------------------------------------------------------------
# #68 (gm4): Safety watchdog emits usage row once + queue preserves cost rows
# ---------------------------------------------------------------------------
class WatchdogAndTelemetryQueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_watchdog_emits_usage_row_and_late_success_does_not_duplicate(self) -> None:
        redis_client = _LuaAsyncRedis()
        bq = _RecordingBQ()
        cb = _make_cb(redis_client, bq)
        cb._stream_settle_watchdog_delay_sec = 0.02

        req = await cb.async_pre_call_hook(
            _make_user(),
            None,
            {"model": "gemini-4-neon", "contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
            "agenerate_content_stream",
        )
        ctx = req["metadata"]["_agy_ctx"]

        async def _stream():
            yield (
                b'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}],'
                b'"usageMetadata":{"promptTokenCount":4000,"candidatesTokenCount":500}}\n\n'
            )

        _ = [c async for c in cb.async_post_call_streaming_iterator_hook(_make_user(), _stream(), req)]
        await asyncio.sleep(0.08)

        self.assertTrue(ctx["_settled"])
        self.assertTrue(ctx["_finops_emitted"])
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(bq.rows[0]["http_status"], 200)
        # 4k*$3 + 500*$15 = 12,000 + 7,500 = 19,500 micro-USD = $0.0195
        self.assertAlmostEqual(bq.rows[0]["estimated_usd"], 0.0195, places=6)

        # Late success event with direct _RequestState reference must NOT emit a second row
        await cb.async_log_success_event(
            kwargs={"litellm_params": {"metadata": {"_agy_ctx": ctx}}},
            response_obj={"usageMetadata": {"promptTokenCount": 4000, "candidatesTokenCount": 500}},
            start_time=0.0,
            end_time=1.0,
        )
        self.assertEqual(len(bq.rows), 1)
        self.assertEqual(len([c for c in redis_client.eval_calls if c["argv"][0] == "SETTLE"]), 1)

    async def test_full_telemetry_queue_evicts_zero_cost_row_to_keep_billed_row(self) -> None:
        cb = callbacks.HierarchicalBudgetCallback()
        cb._telemetry_queue_maxsize = 2
        cb._force_async_telemetry = True
        cb._telemetry_queue = asyncio.Queue(maxsize=2)
        cb._telemetry_queue_loop = asyncio.get_running_loop()
        cb._telemetry_worker = SimpleNamespace(done=lambda: False)  # type: ignore[assignment]

        executed: List[str] = []
        cb._enqueue_telemetry(lambda: executed.append("reject-1"), label="429-zero-1", has_cost=False)
        cb._enqueue_telemetry(lambda: executed.append("reject-2"), label="429-zero-2", has_cost=False)
        with self.assertLogs(callbacks.logger, level="WARNING"):
            cb._enqueue_telemetry(lambda: executed.append("billed-499"), label="499-cost", has_cost=True)

        self.assertEqual(cb._telemetry_dropped, 1)
        while not cb._telemetry_queue.empty():
            item = cb._telemetry_queue.get_nowait()
            item[1]()
            cb._telemetry_queue.task_done()
        self.assertEqual(executed, ["reject-2", "billed-499"])

    def test_finops_emit_lock_shared_across_exec_module_loads(self) -> None:
        spec = importlib.util.spec_from_file_location("callbacks_r3_dup", GATEWAY_DIR / "callbacks.py")
        assert spec is not None and spec.loader is not None
        mod2 = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod2)
        self.assertIs(mod2._FINOPS_EMIT_LOCK, callbacks._FINOPS_EMIT_LOCK)
        self.assertIs(mod2.hierarchical_budget, callbacks.hierarchical_budget)


if __name__ == "__main__":
    unittest.main()
