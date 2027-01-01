"""BigQuery refuses a whole row when one of its fields has no column in the table, and usage is then
lost without any visible error. These tests compare what the gateway writes with the tables that
Terraform creates and with the columns the deploy script adds to tables that already exist.
"""

from __future__ import annotations

import pathlib
import re
import sys
import unittest
from typing import Any, Dict, List, Set

GATEWAY_DIR = pathlib.Path(__file__).resolve().parents[1]
REPO_DIR = GATEWAY_DIR.parent
if str(GATEWAY_DIR) not in sys.path:
    sys.path.insert(0, str(GATEWAY_DIR))

from tests import test_callbacks as _cb_tests  # noqa: E402

_cb_tests._install_dependency_stubs()

import callbacks  # noqa: E402
import otel_ingest  # noqa: E402

USAGE_TABLE = "demo.ag_finops.inference_usage_events"
TOOL_TABLE = "demo.ag_finops.tool_usage_events"
SOC_AUDIT_TABLE = "demo.ag_audit_prompts.prompt_audit_events"
HIERARCHY = {
    "org_id": "org-acme",
    "bu_id": "bu-eng",
    "team_id": "team-platform",
    "user_id": "u-alice",
    "user_email": "alice@corp.example",
}


class _RecordingBigQuery:
    def __init__(self) -> None:
        self.fields: Dict[str, Set[str]] = {}

    def insert_rows_json(self, table: str, rows: List[Dict[str, Any]]) -> List[Any]:
        for row in rows:
            self.fields.setdefault(table, set()).update(row)
        return []


def _written_fields() -> Dict[str, Set[str]]:
    client = _RecordingBigQuery()
    gateway = callbacks.HierarchicalBudgetCallback()
    gateway._bq_client = client
    gateway._bq_finops_table = USAGE_TABLE
    gateway._bq_tool_usage_table = TOOL_TABLE
    gateway._bq_soc_table = SOC_AUDIT_TABLE
    gateway._emit_finops_row(
        request_id="r1",
        trace_id="t1",
        hierarchy=HIERARCHY,
        requested_model="gemini-4-neon",
        served_model="gemini-4-neon",
        budget_action="ALLOW",
        triggered_scope="",
        tokens=(1, 0, 1, 0),
        cost_usd=0.01,
        latency_ms=1,
        http_status=200,
    )
    tool = {"tool_name": "read_file", "tool_category": "filesystem"}
    gateway._emit_tool_usage_rows(
        request_id="r1",
        trace_id="t1",
        hierarchy=HIERARCHY,
        served_model="gemini-4-neon",
        client_surface="vscode",
        auth_method="virtual_key",
        cost_usd=0.01,
        declared_tool_count=1,
        tool_schema_est_tokens=1,
        proposed_tools=[tool],
        tool_results=[tool],
    )
    gateway._emit_soc_audit_row(
        request_id="r1",
        trace_id="t1",
        hierarchy=HIERARCHY,
        served_model="gemini-4-neon",
        model_armor_verdict="MASKED",
        redacted_prompt=[{"role": "user", "text": "hello [REDACTED]"}],
        redacted_response="clean response",
        client_ip_hash="sha256:abc123",
        detected_findings=["US_SOCIAL_SECURITY_NUMBER"],
    )
    return client.fields


def _otlp_written_tool_fields() -> Set[str]:
    records = [
        (
            {"antigravity.surface": "cli", "service.version": "1.6.0"},
            {
                "time_unix_nano": 1765790000000000000,
                "severity_number": 9,
                "severity_text": "INFO",
                "trace_id": "11" * 16,
                "span_id": "22" * 8,
                "body": "antigravity.tool.execution",
                "attributes": {
                    "event.name": "antigravity.tool.execution",
                    "gen_ai.tool.name": "mcp__github__list_prs",
                    "gen_ai.tool.call.id": "call-1",
                    "antigravity.step.type": "CORTEX_STEP_TYPE_MCP_TOOL",
                    "antigravity.step.status": "DONE",
                    "antigravity.duration_ms": 120,
                    "gen_ai.conversation.id": "conv-1",
                    "antigravity.trajectory_id": "traj-1",
                    "antigravity.execution_id": "exec-1",
                },
            },
        ),
        (
            {"antigravity.surface": "vscode"},
            {
                "time_unix_nano": 1765790001000000000,
                "severity_number": 9,
                "severity_text": "INFO",
                "trace_id": "11" * 16,
                "body": "antigravity.execution.completed",
                "attributes": {
                    "event.name": "antigravity.execution.completed",
                    "antigravity.generator_invocations": 3,
                    "antigravity.termination_reason": "NO_TOOL_CALL",
                    "antigravity.duration_ms": 900,
                },
            },
        ),
        (
            {"antigravity.surface": "vscode"},
            {
                "time_unix_nano": 1765790002000000000,
                "severity_number": 13,
                "severity_text": "WARN",
                "trace_id": "11" * 16,
                "body": "antigravity.hook",
                "attributes": {
                    "event.name": "antigravity.hook",
                    "antigravity.hook.type": "PreToolUse",
                    "antigravity.hook.name": "guard",
                    "antigravity.hook.outcome": "denied",
                },
            },
        ),
        (
            {"antigravity.surface": "vscode"},
            {
                "time_unix_nano": 1765790003000000000,
                "severity_number": 9,
                "severity_text": "INFO",
                "trace_id": "11" * 16,
                "body": "antigravity.command.usage",
                "attributes": {
                    "event.name": "antigravity.command.usage",
                    "antigravity.request_source": "explain",
                    "antigravity.language": "python",
                    "gen_ai.request.model": "gemini-4-neon",
                },
            },
        ),
    ]
    rows = otel_ingest.build_tool_rows_from_otlp_records(
        records,
        hierarchy=HIERARCHY,
        auth_method="citizen_dpop",
        attribution={"repo_slug": "acme/repo", "project_tag": "proj-1", "workflow_type": "interactive_ide"},
    )
    fields: Set[str] = set()
    for row in rows:
        fields.update(row.keys())
    return fields


def _terraform_columns(table: str) -> Set[str]:
    text = (REPO_DIR / "infra/terraform/modules/observability/main.tf").read_text()
    start = text.index(f'resource "google_bigquery_table" "{table}"')
    return set(re.findall(r'name = "(\w+)", type', text[start : text.index("\n}\n", start)]))


def _columns_added_on_deploy(table: str) -> Set[str]:
    text = (REPO_DIR / "infra/scripts/deploy.sh").read_text()
    added: Set[str] = set()
    for line in text.splitlines():
        if f"ag_finops.{table}" in line and "ALTER TABLE" in line:
            added.update(re.findall(r"ADD COLUMN IF NOT EXISTS (\w+)", line))
    return added


class BigQueryColumnsTest(unittest.TestCase):
    def test_every_written_field_has_a_column_in_a_new_table(self) -> None:
        written = _written_fields()
        for table, name in (
            (USAGE_TABLE, "inference_usage_events"),
            (TOOL_TABLE, "tool_usage_events"),
            (SOC_AUDIT_TABLE, "prompt_audit_events"),
        ):
            with self.subTest(table=name):
                self.assertEqual(sorted(written[table] - _terraform_columns(name)), [])

    def test_otlp_tool_usage_rows_match_terraform_columns(self) -> None:
        otlp_fields = _otlp_written_tool_fields()
        self.assertGreater(len(otlp_fields), 15)
        self.assertEqual(sorted(otlp_fields - _terraform_columns("tool_usage_events")), [])

    def test_attribution_columns_are_added_to_an_existing_table(self) -> None:
        attribution = {"repo_slug", "project_tag", "workflow_type"}
        self.assertEqual(
            sorted((attribution | {"conversation_id"}) - _columns_added_on_deploy("inference_usage_events")), []
        )
        self.assertEqual(sorted(attribution - _columns_added_on_deploy("tool_usage_events")), [])

    def test_effort_column_is_added_to_an_existing_table(self) -> None:
        self.assertIn("effort", _columns_added_on_deploy("inference_usage_events"))

    def test_cache_creation_and_web_search_columns_exist_and_migrate(self) -> None:
        expected = {"cache_creation_tokens", "web_search_queries"}
        self.assertEqual(sorted(expected - _terraform_columns("inference_usage_events")), [])
        self.assertEqual(sorted(expected - _columns_added_on_deploy("inference_usage_events")), [])


if __name__ == "__main__":
    unittest.main()
