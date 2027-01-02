"""Wave 2-A regression tests: redis_budget.lua, entrypoint.sh, config.yaml, BigQuery DDL/views,
and Terraform GATEWAY_PUBLIC_HOST wiring (GW-03, GW-07, GW-13, GW-15, GW-19, GW-22, GW-26, GW-27).
"""

from __future__ import annotations

import os
import pathlib
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from typing import Any, Dict, List, Tuple

import yaml

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
REPO_DIR = GATEWAY_DIR.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

import callbacks  # noqa: E402

LUA_PATH = GATEWAY_DIR / "redis_budget.lua"
BUDGET_ENGINE_TS_PATH = REPO_DIR / "apps/api/src/services/budgetEngine.ts"
ENTRYPOINT_PATH = GATEWAY_DIR / "entrypoint.sh"
CONFIG_YAML_PATH = GATEWAY_DIR / "config.yaml"
BQ_VIEWS_PATH = REPO_DIR / "db/bigquery_views.sql"
CLOUD_RUN_TF_PATH = REPO_DIR / "infra/terraform/modules/cloud_run/main.tf"
PARITY_SCRIPT_PATH = REPO_DIR / "scripts/check-terraform-env-parity.mjs"

SCOPES = ["user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly"]


def _build_keys(
    *, skip_user: bool = False
) -> Tuple[List[str], List[str], List[str]]:
    tags = ["u1:2027-01-02", "u1:2027-01", "t1:2027-01", "b1:2027-01", "o1:2027-01"]
    pols = [
        "agy:policy:user_daily:u1",
        "agy:policy:user:u1",
        "agy:policy:team:t1",
        "agy:policy:bu:b1",
        "agy:policy:org:o1",
    ]
    check_keys: List[str] = []
    settle_keys: List[str] = []
    for scope, tag, pol in zip(SCOPES, tags, pols):
        if skip_user and scope in ("user_daily", "user_monthly"):
            check_keys.extend(["", "", ""])
            settle_keys.extend(["", ""])
        else:
            sk = f"agy:spend:{scope}:{tag}"
            ik = f"agy:inflight:{scope}:{tag}"
            check_keys.extend([sk, ik, pol])
            settle_keys.extend([sk, ik])
    return check_keys, settle_keys, tags


def _seed_base_policies(vm: Any) -> None:
    vm.kv["agy:bootstrap:policies_ready"] = "1"
    vm.hashes["agy:policy:org:o1"] = {"limit_micro_usd": "100000000"}
    vm.hashes["agy:policy:bu:b1"] = {"limit_micro_usd": "50000000"}
    vm.hashes["agy:policy:team:t1"] = {"limit_micro_usd": "20000000"}
    vm.hashes["agy:policy:user:u1"] = {"limit_micro_usd": "10000000"}


def _extract_fallback_lua_ts() -> str:
    ts_src = BUDGET_ENGINE_TS_PATH.read_text(encoding="utf-8")
    marker = "export const FALLBACK_LUA_SCRIPT = `"
    start = ts_src.index(marker) + len(marker)
    i = start
    out: List[str] = []
    while i < len(ts_src):
        ch = ts_src[i]
        if ch == "\\" and i + 1 < len(ts_src):
            out.append(ts_src[i + 1])
            i += 2
            continue
        if ch == "`":
            break
        out.append(ch)
        i += 1
    return "".join(out)


class TestWave2RedisBudgetLua(unittest.TestCase):
    def _new_vm(self) -> Any:
        try:
            return _cb_tests._InMemoryRedisLuaVM()
        except RuntimeError as exc:  # pragma: no cover
            if os.getenv("CI", "").strip().lower() == "true":
                raise
            self.skipTest(f"Embedded Lua VM unavailable: {exc}")

    def test_fallback_lua_script_matches_canonical_verbatim(self) -> None:
        canonical = LUA_PATH.read_text(encoding="utf-8")
        fallback = _extract_fallback_lua_ts()
        self.assertEqual(fallback, canonical)
        self.assertIn("parsed ~= nil and parsed == parsed and parsed ~= math.huge and parsed >= 0", canonical)

    def test_policy_hash_rejects_inf_limit_micro_usd(self) -> None:
        vm = self._new_vm()
        lua = LUA_PATH.read_text(encoding="utf-8")
        check_keys, _, tags = _build_keys()
        _seed_base_policies(vm)
        vm.hashes["agy:policy:user:u1"]["limit_micro_usd"] = "inf"
        res = vm.eval_script(
            lua,
            check_keys,
            [
                "CHECK_AND_RESERVE",
                "1000",
                "1700000000",
                "172800",
                "3888000",
                *SCOPES,
                *tags,
                "r-inf",
                "3600",
            ],
        )
        self.assertEqual(res[0], "BLOCK")

    def test_min_remaining_across_all_five_scopes_and_shadow_exclusion(self) -> None:
        vm = self._new_vm()
        lua = LUA_PATH.read_text(encoding="utf-8")
        check_keys, _, tags = _build_keys()
        _seed_base_policies(vm)
        # team_monthly is tightest: 20M limit - 18M spend - 1M inflight = 1M before, 700k after 300k hold
        vm.kv["agy:spend:team_monthly:t1:2027-01"] = "18000000"
        ik_team = "agy:inflight:team_monthly:t1:2027-01"
        vm.kv[f"{ik_team}:inflight_sum"] = "1000000"
        vm.kv[ik_team] = "1000000"
        vm.hashes[f"{ik_team}:inflight_req"] = {"other-req": "1000000"}
        vm.zsets[f"{ik_team}:inflight_exp"] = {"other-req": 1_800_003_600.0}
        # user_daily is in shadow mode and nearly exhausted: must NOT tighten min_remaining_micro
        vm.hashes["agy:policy:user_daily:u1"] = {
            "limit_micro_usd": "100000",
            "enforcement_mode": "shadow",
        }
        vm.kv["agy:spend:user_daily:u1:2027-01-02"] = "99000"

        now_ts = 1_800_000_000
        res = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "300000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r1", "3600"],
        )
        self.assertEqual(res[0], "DOWNGRADE")
        self.assertEqual(res[1], "team_monthly")
        self.assertEqual(res[7], "SHADOW_BLOCK")
        self.assertEqual(res[8], "user_daily")
        self.assertEqual(res[9], "700000")
        self.assertEqual(res[10], "team_monthly")
        # user_snap is populated natively at index 4 and parseable by callbacks.py
        snap = callbacks.HierarchicalBudgetCallback._parse_user_budget_snapshot(res[4])
        self.assertAlmostEqual(snap["user_monthly_spend_usd"], 0.3, places=4)
        self.assertAlmostEqual(snap["user_monthly_limit_usd"], 10.0, places=2)

        # Idempotent retry of same request_id must not double-subtract est_micro
        res_retry = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "300000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r1", "3600"],
        )
        self.assertEqual(res_retry[9], "700000")
        self.assertEqual(res_retry[10], "team_monthly")

        # When bu_monthly is tightest (after switching team to uncapped), bu_monthly wins
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "true"}
        vm.kv["agy:spend:bu_monthly:b1:2027-01"] = "49000000"
        res_bu = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "100000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r2", "3600"],
        )
        # bu: 50M - 49M spend - 300k (r1) - 100k (r2) = 600k
        self.assertEqual(res_bu[9], "600000")
        self.assertEqual(res_bu[10], "bu_monthly")

        # When all active enforcing scopes are uncapped, returns "-1" and ""
        vm.hashes["agy:policy:org:o1"] = {"monthly_uncapped": "TRUE"}
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "1"}
        vm.hashes["agy:policy:user:u1"] = {"monthly_uncapped": "true"}
        res_uncapped = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "100000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r3", "3600"],
        )
        self.assertEqual(res_uncapped[0], "ALLOW")
        self.assertEqual(res_uncapped[9], "-1")
        self.assertEqual(res_uncapped[10], "")

    def test_requires_non_empty_team_and_bu_policy_hashes(self) -> None:
        vm = self._new_vm()
        lua = LUA_PATH.read_text(encoding="utf-8")
        check_keys, _, tags = _build_keys()
        now_ts = 1_800_000_000
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"limit_micro_usd": "100000000"}
        vm.hashes["agy:policy:user:u1"] = {"limit_micro_usd": "10000000"}

        # Missing BU hash -> POLICIES_NOT_READY at bu_monthly
        r_no_bu = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "1000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r1", "3600"],
        )
        self.assertEqual(r_no_bu[0], "BLOCK")
        self.assertEqual(r_no_bu[1], "bu_monthly")
        self.assertEqual(r_no_bu[5], "POLICIES_NOT_READY")

        # BU set with monthly_uncapped="true", team missing -> POLICIES_NOT_READY at team_monthly
        vm.hashes["agy:policy:bu:b1"] = {"monthly_uncapped": "true"}
        r_no_team = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "1000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r2", "3600"],
        )
        self.assertEqual(r_no_team[0], "BLOCK")
        self.assertEqual(r_no_team[1], "team_monthly")
        self.assertEqual(r_no_team[5], "POLICIES_NOT_READY")

        # Team hash containing only status metadata (no limit or monthly_uncapped) still fails closed
        vm.hashes["agy:policy:team:t1"] = {"team_active": "true"}
        r_meta_only = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "1000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r3", "3600"],
        )
        self.assertEqual(r_meta_only[0], "BLOCK")
        self.assertEqual(r_meta_only[1], "team_monthly")
        self.assertEqual(r_meta_only[5], "POLICIES_NOT_READY")

        # Team hash with monthly_uncapped="1" (and limit_micro_usd absent) -> ALLOW
        vm.hashes["agy:policy:team:t1"] = {"monthly_uncapped": "1"}
        r_ok = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "1000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r4", "3600"],
        )
        self.assertEqual(r_ok[0], "ALLOW")

    def test_clamps_negative_est_micro_and_preserves_max_ttl(self) -> None:
        vm = self._new_vm()
        lua = LUA_PATH.read_text(encoding="utf-8")
        check_keys, settle_keys, tags = _build_keys()
        _seed_base_policies(vm)
        now_ts = 1_800_000_000

        # Long-lived reservation (TTL 7200 + 300 = 7500)
        r1 = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "500000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r-long", "7200"],
        )
        self.assertEqual(r1[0], "ALLOW")
        ik_u = "agy:inflight:user_monthly:u1:2027-01"
        self.assertEqual(vm.kv[f"{ik_u}:inflight_sum"], "500000")
        self.assertEqual(vm.ttls[f"{ik_u}:inflight_sum"], 7500)
        self.assertEqual(vm.ttls[ik_u], 7500)

        # Negative est_micro is clamped to 0 and never shrinks existing inflight_sum or TTL
        r_neg = vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "-900000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r-neg", "120"],
        )
        self.assertEqual(r_neg[0], "ALLOW")
        self.assertEqual(vm.kv[f"{ik_u}:inflight_sum"], "500000")
        self.assertEqual(vm.hashes[f"{ik_u}:inflight_req"]["r-neg"], "0")
        self.assertEqual(vm.ttls[f"{ik_u}:inflight_sum"], 7500)
        self.assertEqual(vm.ttls[ik_u], 7500)

        # Shorter TTL on a second positive reservation and SETTLE must NOT shorten 7500
        vm.eval_script(
            lua,
            check_keys,
            ["CHECK_AND_RESERVE", "100000", str(now_ts), "agy:alerted", *SCOPES, *tags, "r-short", "300"],
        )
        self.assertEqual(vm.kv[f"{ik_u}:inflight_sum"], "600000")
        self.assertEqual(vm.ttls[f"{ik_u}:inflight_sum"], 7500)
        self.assertEqual(vm.ttls[ik_u], 7500)

        vm.eval_script(
            lua,
            settle_keys,
            ["SETTLE", "100000", "50000", "172800", "3888000", "3888000", "3888000", "3888000", "r-short", "600"],
        )
        self.assertEqual(vm.kv[f"{ik_u}:inflight_sum"], "500000")
        self.assertEqual(vm.ttls[f"{ik_u}:inflight_sum"], 7500)
        self.assertEqual(vm.ttls[ik_u], 7500)

    def test_empty_user_keys_guard_and_large_integer_formatting(self) -> None:
        vm = self._new_vm()
        lua = callbacks._augment_budget_lua_with_user_snapshot(LUA_PATH.read_text(encoding="utf-8"))
        check_keys, settle_keys, tags = _build_keys(skip_user=True)
        vm.kv["agy:bootstrap:policies_ready"] = "1"
        vm.hashes["agy:policy:org:o1"] = {"limit_micro_usd": "900000000000000"}
        vm.hashes["agy:policy:bu:b1"] = {"limit_micro_usd": "500000000000000"}
        vm.hashes["agy:policy:team:t1"] = {"limit_micro_usd": "250000000000000"}
        now_ts = 1_800_000_000

        res = vm.eval_script(
            lua,
            check_keys,
            [
                "CHECK_AND_RESERVE",
                "100000000000000",
                str(now_ts),
                "agy:alerted",
                *SCOPES,
                *tags,
                "r-big",
                "3600",
            ],
        )
        self.assertEqual(res[0], "ALLOW")
        self.assertEqual(res[4], "")
        self.assertEqual(res[9], "150000000000000")
        self.assertEqual(res[10], "team_monthly")
        self.assertNotIn("e", res[9].lower())

        # No Redis command may touch the empty key "" when user scopes are skipped (GW-19)
        empty_key_cmds = [cmd for cmd in vm.commands_log if len(cmd) >= 2 and cmd[1] == ""]
        self.assertEqual(empty_key_cmds, [])

        ik_t = "agy:inflight:team_monthly:t1:2027-01"
        self.assertEqual(vm.kv[f"{ik_t}:inflight_sum"], "100000000000000")
        self.assertEqual(vm.hashes[f"{ik_t}:inflight_req"]["r-big"], "100000000000000")

        s_res = vm.eval_script(
            lua,
            settle_keys,
            [
                "SETTLE",
                "100000000000000",
                "120000000000000",
                "172800",
                "3888000",
                "3888000",
                "3888000",
                "3888000",
                "r-big",
            ],
        )
        self.assertEqual(s_res, ["OK"])
        self.assertEqual(vm.kv["agy:spend:team_monthly:t1:2027-01"], "120000000000000")
        incrby_args = [cmd[2] for cmd in vm.commands_log if cmd[0] == "INCRBY"]
        self.assertTrue(incrby_args)
        for arg in incrby_args:
            self.assertNotIn("e", arg.lower())


class TestWave2EntrypointConfigViewsAndTerraform(unittest.TestCase):
    def _run_entrypoint(self, extra_env: Dict[str, str]) -> Tuple[List[str], Dict[str, str]]:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = pathlib.Path(tmp)
            calls_log = tmp_path / "calls.log"
            env_dump = tmp_path / "env.log"
            fake_litellm = tmp_path / "litellm"
            fake_litellm.write_text(
                "#!/usr/bin/env bash\n"
                f'printf "%s\\n" "$*" >> "{calls_log}"\n'
                f'env > "{env_dump}"\n',
                encoding="utf-8",
            )
            fake_litellm.chmod(fake_litellm.stat().st_mode | stat.S_IXUSR)
            env = {
                "PATH": f"{tmp_path}:/usr/bin:/bin",
                "HOME": tmp,
            }
            env.update(extra_env)
            proc = subprocess.run(
                ["bash", str(ENTRYPOINT_PATH)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            calls = calls_log.read_text(encoding="utf-8").splitlines()
            parsed_env: Dict[str, str] = {}
            for line in env_dump.read_text(encoding="utf-8").splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    parsed_env[k] = v
            return calls, parsed_env

    def test_entrypoint_syntax_region_default_pgpassword_unset_and_schema_skip(self) -> None:
        syntax = subprocess.run(
            ["bash", "-n", str(ENTRYPOINT_PATH)], capture_output=True, text=True, check=False
        )
        self.assertEqual(syntax.returncode, 0, msg=syntax.stderr)
        src = ENTRYPOINT_PATH.read_text(encoding="utf-8")
        self.assertIn("STRICT_DATA_RESIDENCY", src)

        # 1. Default (non-strict) run builds DATABASE_URL, unsets PGPASSWORD, runs pre-flight once,
        #    and defaults VERTEX_DEFAULT_LOCATION to "global" so baseline 1P Gemini 4 models stay reachable.
        calls, env = self._run_entrypoint(
            {
                "PGHOST": "10.0.0.5",
                "PGUSER": "agy",
                "PGPASSWORD": "s3cr3t/value",
                "PGDATABASE": "litellm",
                "GCP_REGION": "europe-west4",
            }
        )
        self.assertEqual(len(calls), 2)
        self.assertIn("--skip_server_startup", calls[0])
        self.assertNotIn("--skip_server_startup", calls[1])
        self.assertNotIn("PGPASSWORD", env)
        self.assertIn("s3cr3t%2Fvalue", env.get("DATABASE_URL", ""))
        self.assertEqual(env.get("VERTEX_DEFAULT_LOCATION"), "global")
        self.assertEqual(env.get("DISABLE_SCHEMA_UPDATE"), "true")

        # 2. DISABLE_SCHEMA_UPDATE=true skips pre-flight and honors explicit VERTEX_DEFAULT_LOCATION
        calls_skip, env_skip = self._run_entrypoint(
            {
                "DATABASE_URL": "postgresql://agy@10.0.0.5:5432/litellm?sslmode=require",
                "PGPASSWORD": "should-be-cleared",
                "DISABLE_SCHEMA_UPDATE": "true",
                "GCP_REGION": "europe-west4",
                "VERTEX_DEFAULT_LOCATION": "us-central1",
            }
        )
        self.assertEqual(len(calls_skip), 1)
        self.assertNotIn("--skip_server_startup", calls_skip[0])
        self.assertNotIn("PGPASSWORD", env_skip)
        self.assertEqual(env_skip.get("VERTEX_DEFAULT_LOCATION"), "us-central1")
        self.assertEqual(env_skip.get("DISABLE_SCHEMA_UPDATE"), "true")

        # 3. Non-strict with neither VERTEX_DEFAULT_LOCATION nor GCP_REGION set -> "global"
        _, env_empty = self._run_entrypoint({"DISABLE_SCHEMA_UPDATE": "true"})
        self.assertEqual(env_empty.get("VERTEX_DEFAULT_LOCATION"), "global")

        # 4. STRICT_DATA_RESIDENCY=true/TRUE/1 defaults to GCP_REGION (or asia-southeast1 when unset)
        for strict_val in ("true", "TRUE", "1"):
            _, env_strict_reg = self._run_entrypoint(
                {
                    "DISABLE_SCHEMA_UPDATE": "true",
                    "STRICT_DATA_RESIDENCY": strict_val,
                    "GCP_REGION": "europe-west4",
                }
            )
            self.assertEqual(env_strict_reg.get("VERTEX_DEFAULT_LOCATION"), "europe-west4")
        _, env_strict_fallback = self._run_entrypoint(
            {
                "DISABLE_SCHEMA_UPDATE": "true",
                "STRICT_DATA_RESIDENCY": "true",
            }
        )
        self.assertEqual(env_strict_fallback.get("VERTEX_DEFAULT_LOCATION"), "asia-southeast1")
        _, env_strict_explicit = self._run_entrypoint(
            {
                "DISABLE_SCHEMA_UPDATE": "true",
                "STRICT_DATA_RESIDENCY": "true",
                "GCP_REGION": "europe-west4",
                "VERTEX_DEFAULT_LOCATION": "us-central1",
            }
        )
        self.assertEqual(env_strict_explicit.get("VERTEX_DEFAULT_LOCATION"), "us-central1")

    def test_config_yaml_model_armor_and_db_unavailable_settings(self) -> None:
        cfg = yaml.safe_load(CONFIG_YAML_PATH.read_text(encoding="utf-8"))
        guardrail = cfg["guardrails"][0]["litellm_params"]
        self.assertIs(guardrail["fail_on_error"], True)
        self.assertIs(guardrail["skip_unscannable_attachments"], False)
        general = cfg["general_settings"]
        self.assertIs(general["store_model_in_db"], True)
        self.assertIs(general["allow_requests_on_db_unavailable"], True)

    def test_bigquery_views_and_ddl_gw26_fixes(self) -> None:
        sql = BQ_VIEWS_PATH.read_text(encoding="utf-8")

        # prompt_audit_events DDL includes nullable is_test, is_eval, test_actor_email
        soc_match = re.search(
            r"CREATE TABLE IF NOT EXISTS `<PROJECT_ID>\.ag_audit_prompts\.prompt_audit_events` \(([\s\S]*?)\)\s*PARTITION BY",
            sql,
        )
        self.assertIsNotNone(soc_match)
        soc_ddl = soc_match.group(1)  # type: ignore[union-attr]
        self.assertRegex(soc_ddl, r"\bis_test\s+BOOL\b(?!\s+NOT\s+NULL)")
        self.assertRegex(soc_ddl, r"\bis_eval\s+BOOL\b(?!\s+NOT\s+NULL)")
        self.assertRegex(soc_ddl, r"\btest_actor_email\s+STRING\b(?!\s+NOT\s+NULL)")

        # v_reconciliation_daily includes billed non-2xx rows (e.g. 400/499/503)
        rec_match = re.search(
            r"CREATE OR REPLACE VIEW `<PROJECT_ID>\.ag_finops\.v_reconciliation_daily` AS([\s\S]*?);",
            sql,
        )
        self.assertIsNotNone(rec_match)
        rec_sql = rec_match.group(1)  # type: ignore[union-attr]
        self.assertIn("http_status BETWEEN 200 AND 299", rec_sql)
        self.assertIn("COALESCE(estimated_usd, 0) > 0", rec_sql)

        # v_finops_focus_daily adds cache_creation_tokens, web_search_queries, dynamic ProviderName
        focus_match = re.search(
            r"CREATE OR REPLACE VIEW `<PROJECT_ID>\.ag_finops\.v_finops_focus_daily` AS([\s\S]*?);",
            sql,
        )
        self.assertIsNotNone(focus_match)
        focus_sql = focus_match.group(1)  # type: ignore[union-attr]
        self.assertNotIn("'Google Cloud' AS ProviderName", focus_sql)
        self.assertIn("END AS ProviderName", focus_sql)
        self.assertIn("AS cache_creation_tokens", focus_sql)
        self.assertIn("AS web_search_queries", focus_sql)
        for provider in ("Google Cloud", "Anthropic", "OpenAI", "Azure OpenAI", "AWS", "xAI"):
            self.assertIn(f"'{provider}'", focus_sql)

        # v_tool_usage_unified replaces alphabetical MAX(status) with priority CASE
        tool_match = re.search(
            r"CREATE OR REPLACE VIEW `<PROJECT_ID>\.ag_finops\.v_tool_usage_unified` AS([\s\S]*?);",
            sql,
        )
        self.assertIsNotNone(tool_match)
        tool_sql = tool_match.group(1)  # type: ignore[union-attr]
        tool_code = "\n".join(
            line for line in tool_sql.splitlines() if not line.lstrip().startswith("--")
        )
        self.assertNotIn("MAX(IF(telemetry_source = 'client_otlp', status, NULL))", tool_code)
        self.assertNotIn("MAX(status)", tool_code)
        self.assertIn("CASE UPPER(status)", tool_sql)
        ranks = {
            tok: int(rank)
            for tok, rank in re.findall(r"WHEN\s+'([A-Z]+)'\s+THEN\s+(\d+)", tool_sql)
        }
        self.assertLess(ranks["ERROR"], ranks["DENIED"])
        self.assertLess(ranks["BLOCKED"], ranks["DENIED"])
        self.assertLess(ranks["DENIED"], ranks["CANCELED"])
        self.assertLess(ranks["CANCELED"], ranks["DONE"])
        self.assertLess(ranks["CANCELED"], ranks["OK"])
        self.assertLess(ranks["CANCELED"], ranks["SUCCESS"])
        self.assertLess(ranks["DONE"], ranks["PROPOSED"])

    def test_terraform_litellm_gateway_wires_gateway_public_host(self) -> None:
        tf_src = CLOUD_RUN_TF_PATH.read_text(encoding="utf-8")
        gw_start = tf_src.index('resource "google_cloud_run_v2_service" "litellm_gateway"')
        next_res = tf_src.index('\nresource "', gw_start + 1)
        gw_block = tf_src[gw_start:next_res]
        self.assertRegex(
            gw_block,
            r'env\s*\{\s*name\s*=\s*"GATEWAY_PUBLIC_HOST"\s*value\s*=\s*var\.gateway_public_url\s*\}',
        )
        parity_src = PARITY_SCRIPT_PATH.read_text(encoding="utf-8")
        self.assertIn("GATEWAY_PUBLIC_HOST", parity_src)


if __name__ == "__main__":
    unittest.main()
