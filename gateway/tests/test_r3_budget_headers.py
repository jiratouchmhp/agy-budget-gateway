"""Release 3 gateway tests: team refusal headers/copy (B2), daily limit header (B6),
and unified Antigravity/non-chat 429 refusal wording (B11)."""

from __future__ import annotations

import datetime as dt
import pathlib
import sys
import unittest
from typing import Any, Dict, Optional

GATEWAY_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

from tests import test_antifraud_and_isolation as _af_tests  # noqa: E402

import callbacks  # noqa: E402

HTTPException = callbacks.HTTPException
CHAT_URL = "https://gw.example.com/v1/chat/completions"
GENAI_URL = "https://gw.example.com/v1beta/models/gemini-4-neon:generateContent"


def _payload(url: str = CHAT_URL) -> Dict[str, Any]:
    return {
        "model": "gemini-4-neon",
        "messages": [{"role": "user", "content": "hello"}],
        "proxy_server_request": {"url": url, "headers": {}},
    }


class R3BudgetHeadersTests(unittest.IsolatedAsyncioTestCase):
    async def _run_blocked(
        self,
        scope: str,
        *,
        snapshot: str = "",
        hashes: Optional[Dict[str, Dict[str, str]]] = None,
        kv: Optional[Dict[str, str]] = None,
        url: str = CHAT_URL,
        call_type: str = "acompletion",
        portal_url: str = "https://ai.corp.example",
    ) -> Any:
        redis = _af_tests._StrictFakeRedis(
            check_result=["BLOCK", scope, 100, "", *([snapshot] if snapshot else [])],
            hashes=hashes or {},
            kv=kv or {},
        )
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        budget._portal_url = portal_url
        with self.assertRaises(HTTPException) as caught:
            await budget.async_pre_call_hook(
                _af_tests._make_dpop_user(),
                None,
                _payload(url=url),
                call_type,
            )
        return caught.exception

    async def test_b2_team_headers_and_named_refusal_from_policy_hash(self) -> None:
        _, month = callbacks._current_period_keys(
            dt.datetime.now(dt.timezone.utc), dt.timezone.utc, 1
        )
        exc = await self._run_blocked(
            "team_monthly",
            hashes={
                "agy:policy:team:team-platform": {
                    "limit_micro_usd": "500000000",
                    "team_name": "Payments Rewrite",
                },
            },
            kv={f"agy:spend:team_monthly:team-platform:{month}": "501000000"},
        )
        self.assertEqual(exc.status_code, 429)
        self.assertEqual(exc.headers["X-AGY-Team-Id"], "team-platform")
        self.assertEqual(exc.headers["X-AGY-Team-Name"], "Payments Rewrite")
        self.assertTrue(
            exc.detail.startswith(
                "The Payments Rewrite budget of $500.00 for this month is used up. It resets on "
            ),
            exc.detail,
        )

    async def test_b2_team_name_falls_back_to_budget_and_team_hashes(self) -> None:
        for key, field, expected in (
            ("agy:budget:team:team-platform", "team_name", "Checkout Launch"),
            ("agy:team:team-platform", "name", "Core Platform"),
        ):
            with self.subTest(key=key):
                exc = await self._run_blocked(
                    "team_monthly",
                    hashes={key: {field: expected}},
                )
                self.assertEqual(exc.headers["X-AGY-Team-Id"], "team-platform")
                self.assertEqual(exc.headers["X-AGY-Team-Name"], expected)
                # Unknown/redacted limit omits "of $<amt>"
                self.assertTrue(
                    exc.detail.startswith(
                        f"The {expected} budget for this month is used up. It resets on "
                    ),
                    exc.detail,
                )

    def test_b2_describe_used_up_budget_with_and_without_team_name(self) -> None:
        reset = dt.datetime(2027, 2, 1, 0, 0, tzinfo=dt.timezone.utc)
        named = callbacks._describe_used_up_budget(
            "team_monthly", 500.0, 500.0, reset, team_name="Payments Rewrite"
        )
        self.assertEqual(
            named,
            "The Payments Rewrite budget of $500.00 for this month is used up. "
            "It resets on February 1 at 00:00 (UTC).",
        )
        redacted = callbacks._describe_used_up_budget(
            "team_monthly", None, None, reset, team_name="Payments Rewrite"
        )
        self.assertEqual(
            redacted,
            "The Payments Rewrite budget for this month is used up. "
            "It resets on February 1 at 00:00 (UTC).",
        )
        unnamed = callbacks._describe_used_up_budget("team_monthly", 500.0, 500.0, reset)
        self.assertEqual(
            unnamed,
            "Your team has used its $500.00 budget for this month. "
            "It resets on February 1 at 00:00 (UTC).",
        )

    async def test_b6_emits_user_daily_limit_header_on_429_and_success_ctx(self) -> None:
        # 429 path with Lua snapshot
        exc = await self._run_blocked(
            "user_daily",
            snapshot="1000000|200000000|0|25100000|25000000|0",
        )
        self.assertEqual(exc.headers["X-AGY-User-Daily-Spend-Usd"], "25.1000")
        self.assertEqual(exc.headers["X-AGY-User-Daily-Limit-Usd"], "25.0000")
        self.assertEqual(exc.headers["X-AGY-User-Daily-Pct"], "100.4")

        # 429 path without Lua snapshot (falls back to policy hash fetch)
        day, _ = callbacks._current_period_keys(
            dt.datetime.now(dt.timezone.utc), dt.timezone.utc, 1
        )
        exc_no_snap = await self._run_blocked(
            "user_daily",
            hashes={"agy:policy:user_daily:u-alice": {"limit_micro_usd": "50000000"}},
            kv={f"agy:spend:user_daily:u-alice:{day}": "50000000"},
        )
        self.assertEqual(exc_no_snap.headers.get("X-AGY-User-Daily-Limit-Usd"), "50.0000")

        # Success path preserves user_daily_limit_usd in trusted ctx & emitted headers
        redis = _af_tests._StrictFakeRedis(
            check_result=["ALLOW", "user_daily", 20, "", "5000000|200000000|0|10000000|50000000|0"],
        )
        budget = callbacks.HierarchicalBudgetCallback()
        budget._redis = redis
        budget._lua_sha = "sha-test"
        data = _payload()
        await budget.async_pre_call_hook(_af_tests._make_dpop_user(), None, data, "acompletion")
        ctx = budget._resolve_trusted_ctx(data)
        self.assertIsNotNone(ctx)
        self.assertEqual(ctx.get("user_daily_limit_usd"), 50.0)
        headers: Dict[str, str] = {}
        callbacks.HierarchicalBudgetCallback._append_user_budget_headers(headers, ctx)
        self.assertEqual(headers["X-AGY-User-Daily-Spend-Usd"], "10.0000")
        self.assertEqual(headers["X-AGY-User-Daily-Limit-Usd"], "50.0000")
        self.assertEqual(headers["X-AGY-User-Daily-Pct"], "20.0")

        # Uncapped daily (None) omits X-AGY-User-Daily-Limit-Usd; explicit $0 emits 0.0000
        uncapped_headers: Dict[str, str] = {}
        callbacks.HierarchicalBudgetCallback._append_user_budget_headers(
            uncapped_headers,
            {"user_daily_spend_usd": 1.0, "user_daily_limit_usd": None, "user_daily_pct": None},
        )
        self.assertNotIn("X-AGY-User-Daily-Limit-Usd", uncapped_headers)

        zero_headers: Dict[str, str] = {}
        callbacks.HierarchicalBudgetCallback._append_user_budget_headers(
            zero_headers,
            {"user_daily_spend_usd": 0.0, "user_daily_limit_usd": 0.0, "user_daily_pct": 100.0},
        )
        self.assertEqual(zero_headers["X-AGY-User-Daily-Limit-Usd"], "0.0000")

    async def test_b11_antigravity_429_uses_plain_wording_and_org_monthly_message(self) -> None:
        user_exc = await self._run_blocked(
            "user_daily",
            snapshot="1000000|200000000|0|25100000|25000000|0",
            url=GENAI_URL,
            call_type="agenerate_content",
        )
        self.assertEqual(user_exc.status_code, 429)
        self.assertNotIn("exhausted at scope", user_exc.detail)
        self.assertIn("You have used your $25.00 budget for today.", user_exc.detail)
        self.assertIn("Request a temporary top-up at https://ai.corp.example/?mode=portal&action=topup&scope=user_daily", user_exc.detail)
        self.assertIn("(request_id=", user_exc.detail)
        self.assertEqual(user_exc.headers["X-AGY-Error-Code"], "BUDGET_EXCEEDED")
        self.assertEqual(user_exc.headers["X-AGY-Triggered-Scope"], "user_daily")

        org_exc = await self._run_blocked(
            "org_monthly",
            url=GENAI_URL,
            call_type="agenerate_content",
        )
        self.assertEqual(org_exc.status_code, 429)
        self.assertNotIn("exhausted at scope", org_exc.detail)
        self.assertIn("Your company has used its budget for this month.", org_exc.detail)
        self.assertIn("Your admins have been told.", org_exc.detail)
        self.assertNotIn("Request a temporary top-up", org_exc.detail)
        self.assertNotIn("Contact your administrator", org_exc.detail)
        self.assertIn("(request_id=", org_exc.detail)

    async def test_b2_non_ascii_and_control_char_team_name_safe_for_latin1_headers(self) -> None:
        thai_only = "ทีมการเงิน\t\x07\x7f"
        exc = await self._run_blocked(
            "team_monthly",
            hashes={"agy:policy:team:team-platform": {"team_name": thai_only}},
        )
        self.assertIn("ทีมการเงิน", exc.detail)
        self.assertNotIn("\x07", exc.detail)
        self.assertNotIn("X-AGY-Team-Name", exc.headers)
        for k, v in exc.headers.items():
            v.encode("latin-1")

        mixed = "Payments ทีม\x1b[31m"
        exc_mixed = await self._run_blocked(
            "team_monthly",
            hashes={"agy:policy:team:team-platform": {"team_name": mixed}},
        )
        self.assertEqual(exc_mixed.headers["X-AGY-Team-Name"], "Payments [31m")
        self.assertIn("Payments ทีม", exc_mixed.detail)


if __name__ == "__main__":
    unittest.main()
