"""Authenticated OTLP/HTTP Telemetry Receiver & Tool Classifier for Antigravity Gateway.

Exposes two endpoints mounted directly on LiteLLM Proxy's FastAPI `app`:
  - POST /agy-otel/v1/logs   (Antigravity operational tool, turn, hook & command logs)
  - POST /agy-otel/v1/traces (Optional trace forwarding to local Cloud Run OTel sidecar)

Security & Governance Invariants:
  - Authenticates every batch via corporate mTLS workstation cert (`custom_auth.py`) OR
    LiteLLM Virtual Key (`Authorization: Bearer sk-...` / `x-api-key` / `x-goog-api-key`).
  - Resolves `{org_id, bu_id, team_id, user_id, user_email}` strictly server-side from
    verified auth metadata — never trusting client-supplied resource email attributes.
  - Enforces a hard 2 MiB payload limit (compressed & decompressed) and respects the
    Phase 1 static key kill-switch (`agy:ops:settings.allow_phase1_static_keys`).
  - Supports BOTH `application/x-protobuf` (Antigravity's default `http/protobuf`) AND
    `application/json` (`http/json`), with optional `Content-Encoding: gzip`.
  - Stores strictly operational metadata in Plane A BigQuery (`ag_finops.tool_usage_events`)
    — zero prompts, file contents, shell commands, tool arguments, or stderr.
"""

from __future__ import annotations

import ast
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import datetime as dt
import gzip
import hashlib
import hmac
import inspect
import ipaddress
import json
import logging
import math
import os
import re
import socket
import sys
import threading
import time
import uuid
import weakref
from typing import Any, AsyncIterator, Callable, Dict, Iterable, List, Mapping, Optional, Set, Tuple
from urllib.parse import parse_qs, quote, unquote, urlencode, urlparse

from fastapi import HTTPException, Request

try:
    from fastapi import Response
except ImportError:  # pragma: no cover - lightweight unit-test stub fallback
    Response = None  # type: ignore[assignment,misc]

try:
    from fastapi.responses import JSONResponse, StreamingResponse
except ImportError:  # pragma: no cover - lightweight unit-test stub fallback
    JSONResponse = None  # type: ignore[assignment,misc]
    StreamingResponse = None  # type: ignore[assignment,misc]

try:
    from fastapi import APIRouter
except ImportError:  # pragma: no cover - lightweight unit-test stub fallback

    class APIRouter:  # type: ignore[no-redef]
        def __init__(self, prefix: str = "", tags: Optional[List[str]] = None) -> None:
            self.prefix = prefix
            self.tags = tags or []
            self.routes: List[Any] = []

        def _add_route(self, method: str, path: str) -> Any:
            return self.api_route(path, methods=[method])

        def api_route(self, path: str, methods: Optional[List[str]] = None, **kwargs: Any):
            full_path = f"{self.prefix}{path}"
            method_set = {str(m).upper() for m in (methods or ["GET"])}

            def decorator(fn: Any) -> Any:
                from types import SimpleNamespace

                self.routes.append(SimpleNamespace(path=full_path, methods=method_set, endpoint=fn))
                return fn

            return decorator

        def get(self, path: str, **kwargs: Any):
            return self._add_route("GET", path)

        def post(self, path: str, **kwargs: Any):
            return self._add_route("POST", path)

try:
    import httpx
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore[assignment]

try:
    from google.cloud import bigquery
except ImportError:  # pragma: no cover
    bigquery = None  # type: ignore[assignment]

try:
    from opentelemetry.proto.collector.logs.v1 import logs_service_pb2
except ImportError:  # pragma: no cover
    logs_service_pb2 = None  # type: ignore[assignment]

try:
    from opentelemetry.proto.collector.metrics.v1 import metrics_service_pb2
except ImportError:  # pragma: no cover
    metrics_service_pb2 = None  # type: ignore[assignment]

try:
    from opentelemetry.proto.collector.trace.v1 import trace_service_pb2
except ImportError:  # pragma: no cover
    trace_service_pb2 = None  # type: ignore[assignment]

logger = logging.getLogger("agy.gateway.otel_ingest")

_structured_logger = logging.getLogger("agy.gateway.structured")
if not _structured_logger.handlers:
    _structured_handler = logging.StreamHandler(sys.stdout)
    _structured_handler.setFormatter(logging.Formatter("%(message)s"))
    _structured_logger.addHandler(_structured_handler)
    _structured_logger.setLevel(logging.INFO)
    _structured_logger.propagate = False

_PROCESS_SHARED_STATE: Dict[str, Any] = sys.__dict__.setdefault(
    "_agy_gateway_process_shared_state",
    {},
)
_OTEL_SHARED_STATE: Dict[str, Any] = sys.__dict__.setdefault(
    "_agy_otel_ingest_shared_state",
    {},
)
_BQ_EXECUTOR_LOCK: threading.Lock = _PROCESS_SHARED_STATE.setdefault(
    "bq_executor_lock",
    threading.Lock(),
)
BQ_WRITE_EXECUTOR_MAX_WORKERS = 4
BQ_WRITE_MAX_IN_FLIGHT = 128
BQ_WRITE_TIMEOUT_SEC = 10.0

RELAY_RETRYABLE_STATUS_CODES = frozenset({500, 502, 503, 504})
RELAY_RETRY_BACKOFF_SEC = 0.2
RELAY_ERROR_SNIPPET_MAX_CHARS = 300
RELAY_ERROR_READ_MAX_BYTES = 4096
_SAFE_RELAY_RETRY_POST_PATHS = frozenset({
    "/api/v1/broker/token",
    "/api/v1/broker/token/refresh",
    "/agy-broker/token",
})


def _log_structured(severity: str, message: str, **fields: Any) -> None:
    """Emit a single-line JSON structured log matching `callbacks._log_structured`."""
    payload: Dict[str, Any] = {
        "severity": str(severity or "INFO").upper(),
        "message": message,
        "component": "agy-litellm-gateway",
    }
    for k, v in fields.items():
        if v is not None:
            payload[k] = v
    try:
        _structured_logger.info(json.dumps(payload, default=str, ensure_ascii=False))
    except Exception:
        pass


def _get_bq_write_executor() -> ThreadPoolExecutor:
    """Return the process-shared bounded BigQuery write pool (shared with `callbacks.py`)."""
    with _BQ_EXECUTOR_LOCK:
        executor = _PROCESS_SHARED_STATE.get("bq_write_executor")
        if executor is None or getattr(executor, "_shutdown", False):
            executor = ThreadPoolExecutor(
                max_workers=BQ_WRITE_EXECUTOR_MAX_WORKERS,
                thread_name_prefix="agy-bq",
            )
            _PROCESS_SHARED_STATE["bq_write_executor"] = executor
        return executor


def _get_bq_write_semaphore() -> threading.Semaphore:
    """Return the process-shared in-flight semaphore bounding queued BigQuery writes."""
    with _BQ_EXECUTOR_LOCK:
        sem = _PROCESS_SHARED_STATE.get("bq_write_semaphore")
        if sem is None:
            sem = threading.Semaphore(BQ_WRITE_MAX_IN_FLIGHT)
            _PROCESS_SHARED_STATE["bq_write_semaphore"] = sem
        return sem


def _consume_future_exception(fut: Any) -> None:
    try:
        if not fut.cancelled():
            fut.exception()
    except BaseException:
        pass


async def _run_in_bq_executor(
    fn: Callable[[], Any],
    *,
    timeout_sec: Optional[float] = None,
) -> Any:
    """Run a blocking OTLP BigQuery insert on the isolated bounded pool with a deadline."""
    sem = _get_bq_write_semaphore()
    if not sem.acquire(blocking=False):
        raise asyncio.TimeoutError(
            f"BigQuery write queue full ({BQ_WRITE_MAX_IN_FLIGHT} in-flight)"
        )
    fn_slot: List[Optional[Callable[[], Any]]] = [fn]
    del fn
    state_lock = threading.Lock()
    started = False
    cancelled = False
    released = False

    def _release_once() -> None:
        nonlocal released
        with state_lock:
            if released:
                return
            released = True
        sem.release()

    def _guarded() -> Any:
        nonlocal started
        with state_lock:
            if cancelled:
                target_fn = None
            else:
                started = True
                target_fn = fn_slot[0]
                fn_slot[0] = None
        try:
            if target_fn is None:
                return None
            return target_fn()
        finally:
            target_fn = None
            _release_once()

    loop = asyncio.get_running_loop()
    try:
        fut = loop.run_in_executor(_get_bq_write_executor(), _guarded)
    except BaseException:
        fn_slot[0] = None
        _release_once()
        raise
    fut.add_done_callback(_consume_future_exception)
    eff_timeout = float(BQ_WRITE_TIMEOUT_SEC if timeout_sec is None else timeout_sec)
    try:
        return await asyncio.wait_for(asyncio.shield(fut), timeout=eff_timeout)
    except BaseException:
        with state_lock:
            cancelled = True
            if not started:
                fn_slot[0] = None
        raise


def _bq_insert_rows_json(
    client: Any,
    table: str,
    rows: List[Dict[str, Any]],
    *,
    timeout_sec: Optional[float] = None,
) -> Any:
    """Call `client.insert_rows_json` with bounded timeout and retry deadline when supported."""
    eff_timeout = float(BQ_WRITE_TIMEOUT_SEC if timeout_sec is None else timeout_sec)
    insert_fn = client.insert_rows_json
    kwargs: Dict[str, Any] = {}
    try:
        params = inspect.signature(insert_fn).parameters
    except (TypeError, ValueError):
        params = {}
    if "timeout" in params:
        kwargs["timeout"] = eff_timeout
    if "retry" in params:
        retry_obj = None
        param_default = params["retry"].default
        if param_default is not inspect.Parameter.empty and callable(
            getattr(param_default, "with_deadline", None)
        ):
            retry_obj = param_default.with_deadline(eff_timeout)
        else:
            bq_retry_mod = getattr(bigquery, "retry", None) if bigquery is not None else None
            default_retry = getattr(bq_retry_mod, "DEFAULT_RETRY", None)
            if default_retry is not None and callable(
                getattr(default_retry, "with_deadline", None)
            ):
                retry_obj = default_retry.with_deadline(eff_timeout)
            else:
                try:
                    from google.api_core import retry as _api_core_retry  # type: ignore[import-not-found]

                    retry_obj = _api_core_retry.Retry(
                        initial=0.25,
                        maximum=2.0,
                        multiplier=2.0,
                        deadline=eff_timeout,
                    )
                except Exception:
                    retry_obj = None
        if retry_obj is not None:
            kwargs["retry"] = retry_obj
    return insert_fn(table, rows, **kwargs)


def _is_safe_relay_retry(method: str, upstream_path: str) -> bool:
    """Return True only for idempotent/safe relay calls allowed one retry on 5xx/network errors."""
    eff_method = str(method or "").strip().upper()
    if eff_method in ("GET", "HEAD"):
        return True
    if eff_method == "POST":
        path = str(upstream_path or "").split("?", 1)[0].rstrip("/") or "/"
        if path in _SAFE_RELAY_RETRY_POST_PATHS:
            return True
        if path == "/agy-otel" or path.startswith("/agy-otel/"):
            return True
        if path == "/api/v1/internal/telemetry/ingest":
            return True
    return False


def _is_pre_request_connect_exception(exc: Exception) -> bool:
    """Return True only for errors raised before an HTTP request is transmitted."""
    if httpx is not None:
        for cls_name in ("ConnectError", "ConnectTimeout"):
            err_cls = getattr(httpx, cls_name, None)
            if isinstance(err_cls, type) and isinstance(exc, err_cls):
                return True
    return isinstance(exc, (ConnectionRefusedError, socket.gaierror))


def _is_transient_relay_exception(exc: Exception) -> bool:
    """Return True for transient transport/connection/timeout errors from the relay HTTP client."""
    if isinstance(exc, (ConnectionError, TimeoutError, asyncio.TimeoutError, OSError)):
        return True
    if httpx is not None:
        for cls_name in ("TransportError", "TimeoutException"):
            err_cls = getattr(httpx, cls_name, None)
            if isinstance(err_cls, type) and isinstance(exc, err_cls):
                return True
    return False


async def _read_bounded_stream_bytes(
    resp: Any,
    *,
    max_bytes: int = RELAY_ERROR_READ_MAX_BYTES,
) -> Optional[bytes]:
    """Read at most `max_bytes` from a streaming response without buffering unbounded bodies."""
    aiter_fn = getattr(resp, "aiter_bytes", None)
    if callable(aiter_fn):
        buf = bytearray()
        try:
            sig = inspect.signature(aiter_fn)
            stream = aiter_fn(chunk_size=max_bytes) if "chunk_size" in sig.parameters else aiter_fn()
        except (TypeError, ValueError):
            stream = aiter_fn(chunk_size=max_bytes)
        try:
            async for chunk in stream:
                if not chunk:
                    continue
                remaining = max_bytes - len(buf)
                if remaining <= 0:
                    break
                buf.extend(bytes(chunk)[:remaining])
                if len(buf) >= max_bytes:
                    break
        finally:
            stream_aclose = getattr(stream, "aclose", None)
            if callable(stream_aclose):
                try:
                    await stream_aclose()
                except Exception:
                    pass
        return bytes(buf)
    aread_fn = getattr(resp, "aread", None)
    if callable(aread_fn):
        return bytes(await aread_fn())[:max_bytes]
    return None


def _is_dpop_replay_response(resp: Any, *, raw_bytes: Optional[bytes] = None) -> bool:
    """Return True if an upstream 401 response indicates a single-use DPoP jti replay."""
    if int(getattr(resp, "status_code", 0) or 0) != 401:
        return False
    headers = getattr(resp, "headers", None) or {}
    for k, v in headers.items():
        if str(k).strip().lower() == "www-authenticate" and "DPOP_REPLAY" in str(v).upper():
            return True
    if raw_bytes is not None:
        text = raw_bytes[:RELAY_ERROR_READ_MAX_BYTES].decode("utf-8", errors="replace")
    else:
        try:
            raw = getattr(resp, "content", None)
            if isinstance(raw, (bytes, bytearray)):
                text = bytes(raw[:RELAY_ERROR_READ_MAX_BYTES]).decode("utf-8", errors="replace")
            else:
                text = str(getattr(resp, "text", "") or "")[:RELAY_ERROR_READ_MAX_BYTES]
        except Exception:
            text = ""
    return "DPOP_REPLAY" in text.upper()


def _extract_relay_response_snippet(
    resp: Any,
    *,
    raw_bytes: Optional[bytes] = None,
    max_chars: int = RELAY_ERROR_SNIPPET_MAX_CHARS,
) -> str:
    """Return a whitespace-collapsed, length-bounded snippet of an upstream error response."""
    if raw_bytes is not None:
        text = raw_bytes[: max_chars * 4].decode("utf-8", errors="replace")
    else:
        try:
            raw = getattr(resp, "content", None)
            if isinstance(raw, (bytes, bytearray)):
                text = bytes(raw[: max_chars * 4]).decode("utf-8", errors="replace")
            else:
                text = str(getattr(resp, "text", "") or "")
        except Exception:
            text = ""
    return " ".join(text.split())[:max_chars]


def _log_relay_upstream_failed(
    *,
    severity: str,
    method: str,
    path: str,
    status_code: Optional[int],
    reason: str,
    retrying: bool,
    attempt: int,
    http_status: Optional[int] = None,
) -> None:
    """Emit a structured log line recording an upstream relay 5xx or transport failure."""
    snippet = " ".join(str(reason or "").split())[:RELAY_ERROR_SNIPPET_MAX_CHARS]
    status_label = f"HTTP {status_code}" if status_code is not None else "connection error"
    action_label = "; retrying once" if retrying else ""
    _log_structured(
        severity,
        f"Relay upstream {method} {path} failed ({status_label}){action_label}",
        event="relay_upstream_failed",
        method=method,
        path=path,
        status_code=status_code,
        http_status=http_status,
        reason=snippet,
        retrying=retrying,
        attempt=attempt,
    )

MAX_OTLP_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB cap (compressed & decompressed)
MAX_RECORDS_PER_BATCH = 512

# Tool classification rules — kept synchronized with
# `packages/shared/src/toolAnalyticsEngine.ts` and canonical `ToolCategory` values
# (`filesystem`, `terminal`, `code_search`, `web_browser`, `mcp`, `subagent`,
# `planning`, `hook`, `command`, `other`). All entries are matched lowercased.
_FILESYSTEM_TOOLS = frozenset({
    "read_file",
    "view_file",
    "edit_file",
    "write_file",
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "replace_string_in_file",
    "multi_replace_string_in_file",
    "insert_edit_into_file",
    "list_dir",
    "list_directory",
    "view_file_outline",
    "view_code_item",
    "create_file",
    "create_directory",
    "create_new_workspace",
    "create_new_jupyter_notebook",
    "delete_file",
    "move_file",
    "apply_patch",
    "read_notebook",
    "edit_notebook",
    "edit_notebook_file",
    "get_notebook_summary",
    "notebook_read",
    "notebook_edit",
    "view",
    "create",
    "edit",
    "show_file",
    "str_replace_editor",
    "str_replace_based_edit_tool",
    "copilot_readfile",
    "copilot_replacestring",
    "copilot_multireplacestring",
    "copilot_insertedit",
    "copilot_createfile",
    "copilot_createdirectory",
    "copilot_createnewworkspace",
    "copilot_createnewjupyternotebook",
    "copilot_editnotebook",
    "copilot_getnotebooksummary",
    "copilot_listdirectory",
    "copilot_applypatch",
})

_TERMINAL_TOOLS = frozenset({
    "run_command",
    "command_status",
    "send_command_input",
    "read_terminal",
    "bash",
    "read_bash",
    "write_bash",
    "stop_bash",
    "list_bash",
    "shell",
    "execute_command",
    "terminal",
    "manage_task",
    "run_in_terminal",
    "get_terminal_output",
    "get_terminal_selection",
    "get_terminal_last_command",
    "terminal_selection",
    "terminal_last_command",
    "kill_terminal",
    "send_to_terminal",
    "await_terminal",
    "runtask",
    "run_task",
    "gettaskoutput",
    "get_task_output",
    "createandruntask",
    "create_and_run_task",
    "runtests",
    "run_tests",
    "run_notebook_cell",
    "test_failure",
    "copilot_runinterminal",
    "copilot_getterminaloutput",
    "copilot_getterminalselection",
    "copilot_getterminallastcommand",
    "copilot_runtests",
    "copilot_runnotebookcell",
    "copilot_testfailure",
    "copilot_runtask",
    "copilot_gettaskoutput",
    "copilot_createandruntask",
})

_CODE_SEARCH_TOOLS = frozenset({
    "grep_search",
    "grep",
    "find_by_name",
    "code_search",
    "codebase_search",
    "lexical_code_search",
    "semantic_code_search",
    "semantic_search",
    "file_search",
    "ripgrep",
    "rg",
    "glob",
    "search_files",
    "find_files",
    "find_test_files",
    "get_search_view_results",
    "usages",
    "list_code_usages",
    "github_repo",
    "get_errors",
    "get_changed_files",
    "cs",
    "copilot_findfiles",
    "copilot_findtextinfiles",
    "copilot_searchcodebase",
    "copilot_searchworkspacesymbols",
    "copilot_listcodeusages",
    "copilot_githubrepo",
    "copilot_geterrors",
    "copilot_getchangedfiles",
    "copilot_getsearchresults",
})

_WEB_BROWSER_TOOLS = frozenset({
    "search_web",
    "web_search",
    "read_url_content",
    "fetch_url",
    "web_fetch",
    "fetch_webpage",
    "fetch_copilot_cli_documentation",
    "open_browser_url",
    "open_simple_browser",
    "browser_subagent",
    "read_browser_page",
    "get_doc_info",
    "moma_search",
    "openbrowserpage",
    "readpage",
    "screenshotpage",
    "navigatepage",
    "clickelement",
    "dragelement",
    "hoverelement",
    "typeinpage",
    "runplaywrightcode",
    "handledialog",
    "copilot_fetchwebpage",
    "copilot_opensimplebrowser",
    "copilot_getvscodeapi",
})

_SUBAGENT_TOOLS = frozenset({
    "invoke_subagent",
    "define_subagent",
    "send_message",
    "manage_subagents",
    "swarm",
    "run_workflow",
    "run_dynamic_workflow",
    "dynamic_workflows_manage",
    "spawn_agent",
    "task",
    "read_agent",
    "write_agent",
    "list_agents",
    "runsubagent",
    "run_subagent",
    "search_code_subagent",
    "search_subagent",
    "copilot_runsubagent",
})

_PLANNING_TOOLS = frozenset({
    "update_steps",
    "update_focus",
    "ask_question",
    "ask_user",
    "schedule",
    "skill_search",
    "skill",
    "tool_search_tool",
    "search_marketplace",
    "list_resources",
    "read_resource",
    "task_boundary",
    "notify_user",
    "sql",
    "session_store_sql",
    "store_memory",
    "memory",
    "report_intent",
    "update_todo",
    "manage_todo_list",
    "list_canvas_capabilities",
    "listautomations",
    "configureautomation",
    "deleteautomation",
    "addcomment",
    "listcomments",
    "replytocomment",
    "deletecomments",
    "resolvecomments",
    "viewunreviewedcomments",
    "list_sessions",
    "get_current_session",
    "create_session",
    "archive_chat",
    "get_session_context",
    "delete_session",
    "add_artifact_or_reference",
    "remove_artifact_or_reference",
    "list_artifacts_and_references",
    "isolate_session",
    "get_project_setup_info",
    "copilot_memory",
    "copilot_getprojectsetupinfo",
    "copilot_managetodolist",
})

_COMMAND_TOOLS = frozenset({
    "open_canvas",
    "invoke_canvas_action",
    "extensions_reload",
    "extensions_manage",
    "runautomation",
    "set_workspace",
    "checkout_pr_session",
    "run_vscode_command",
    "install_extension",
    "vscode_searchextensions_internal",
    "copilot_runvscodecommand",
    "copilot_installextension",
})

# GitHub Copilot built-in tools (Chat and CLI, lowercased). Exclude MCP-backed
# servers such as `github-mcp-server-*` so allowlist/blocklist MCP rules match them.
COPILOT_BUILTIN_TOOLS: frozenset[str] = frozenset({
    "view",
    "create",
    "edit",
    "grep",
    "glob",
    "rg",
    "bash",
    "read_bash",
    "write_bash",
    "stop_bash",
    "list_bash",
    "task",
    "read_agent",
    "write_agent",
    "list_agents",
    "sql",
    "session_store_sql",
    "ask_user",
    "web_fetch",
    "fetch_webpage",
    "fetch_copilot_cli_documentation",
    "store_memory",
    "memory",
    "report_intent",
    "skill",
    "tool_search_tool",
    "update_todo",
    "manage_todo_list",
    "show_file",
    "search_code_subagent",
    "search_subagent",
    "runsubagent",
    "run_subagent",
    "run_in_terminal",
    "get_terminal_output",
    "get_terminal_selection",
    "get_terminal_last_command",
    "terminal_selection",
    "terminal_last_command",
    "kill_terminal",
    "lexical_code_search",
    "semantic_code_search",
    "semantic_search",
    "file_search",
    "replace_string_in_file",
    "multi_replace_string_in_file",
    "insert_edit_into_file",
    "create_directory",
    "create_new_workspace",
    "create_new_jupyter_notebook",
    "edit_notebook_file",
    "run_notebook_cell",
    "get_notebook_summary",
    "get_errors",
    "get_changed_files",
    "runtests",
    "run_tests",
    "test_failure",
    "github_repo",
    "list_code_usages",
    "usages",
    "run_dynamic_workflow",
    "dynamic_workflows_manage",
    "list_canvas_capabilities",
    "open_canvas",
    "invoke_canvas_action",
    "extensions_reload",
    "extensions_manage",
    "runtask",
    "run_task",
    "gettaskoutput",
    "get_task_output",
    "createandruntask",
    "create_and_run_task",
    "openbrowserpage",
    "readpage",
    "screenshotpage",
    "navigatepage",
    "clickelement",
    "dragelement",
    "hoverelement",
    "typeinpage",
    "runplaywrightcode",
    "handledialog",
    "open_simple_browser",
    "listautomations",
    "configureautomation",
    "runautomation",
    "deleteautomation",
    "addcomment",
    "listcomments",
    "replytocomment",
    "deletecomments",
    "resolvecomments",
    "viewunreviewedcomments",
    "list_sessions",
    "get_current_session",
    "set_workspace",
    "create_session",
    "archive_chat",
    "get_session_context",
    "delete_session",
    "add_artifact_or_reference",
    "remove_artifact_or_reference",
    "list_artifacts_and_references",
    "isolate_session",
    "checkout_pr_session",
    "run_vscode_command",
    "install_extension",
    "get_project_setup_info",
    "find_test_files",
    "get_search_view_results",
    "get_doc_info",
})

_ALL_BUILTIN_TOOLS: frozenset[str] = (
    _FILESYSTEM_TOOLS
    | _TERMINAL_TOOLS
    | _CODE_SEARCH_TOOLS
    | _WEB_BROWSER_TOOLS
    | _SUBAGENT_TOOLS
    | _PLANNING_TOOLS
    | _COMMAND_TOOLS
    | COPILOT_BUILTIN_TOOLS
)

_MCP_DOUBLE_UNDERSCORE_RE = re.compile(r"^mcp__([^_][^/]*?)__(.+)$", re.IGNORECASE)
_MCP_COLON_RE = re.compile(r"^mcp:([^:]+):(.+)$", re.IGNORECASE)
_MCP_SINGLE_UNDERSCORE_RE = re.compile(r"^mcp_([a-z0-9][a-z0-9-]*)_(.+)$", re.IGNORECASE)
_SERVER_COLON_RE = re.compile(r"^([a-z0-9][a-z0-9_-]{1,40}):([a-z0-9][a-z0-9_.-]+)$", re.IGNORECASE)

ALLOWED_WORKFLOW_TYPES = frozenset({
    "interactive_ide",
    "ci_agent",
    "background_subagent",
    "api",
})
_ATTRIBUTION_REPO_CHARSET_RE = re.compile(r"^[a-zA-Z0-9._/-]+\Z")
_ATTRIBUTION_TAG_CHARSET_RE = re.compile(r"^[a-zA-Z0-9._:-]+\Z")
_CLIENT_VERSION_CHARSET_RE = re.compile(r"^[a-zA-Z0-9._+-]+\Z")
_PROGRAMMING_LANGUAGE_CHARSET_RE = re.compile(r"^[a-z0-9._+-]+\Z")
_CLIENT_SURFACE_CHARSET_RE = re.compile(r"^[a-z0-9._-]+\Z")
# Reports leave these labels out, so each one belongs to a single kind of key.
UNREPORTED_CLIENT_SURFACES = {"ops-eval-runner": "eval_runner", "ops-model-preflight": "model_preflight"}


def _sanitize_attribution_token(
    raw: Any,
    charset_re: re.Pattern[str],
    max_len: int,
    *,
    strip_slashes: bool = False,
    reject_traversal: bool = False,
) -> Optional[str]:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    if not isinstance(raw, (str, int, float)):
        return None
    val = str(raw).strip()
    if not val:
        return None
    if any(ch in val for ch in ("\r", "\n", "\0", "\t")):
        return None
    if reject_traversal and (".." in val or "\\" in val):
        return None
    if strip_slashes:
        val = val.strip("/")
        if not val or val in (".", ".."):
            return None
    if not charset_re.match(val):
        return None
    bounded = val[:max_len]
    if strip_slashes:
        bounded = bounded.rstrip("/")
    if not bounded or (reject_traversal and bounded in (".", "..")):
        return None
    return bounded


def sanitize_repo_slug(raw: Any) -> Optional[str]:
    """Sanitize X-AGY-Repo / OTLP repository slug (`[a-zA-Z0-9._/-]{1,128}`)."""
    return _sanitize_attribution_token(
        raw,
        _ATTRIBUTION_REPO_CHARSET_RE,
        128,
        strip_slashes=True,
        reject_traversal=True,
    )


def sanitize_project_tag(raw: Any) -> Optional[str]:
    """Sanitize X-AGY-Project / OTLP project tag (`[a-zA-Z0-9._:-]{1,64}`)."""
    return _sanitize_attribution_token(raw, _ATTRIBUTION_TAG_CHARSET_RE, 64)


def sanitize_conversation_id(raw: Any) -> Optional[str]:
    """Sanitize X-AGY-Conversation-Id / X-AGY-Session-Id (`[a-zA-Z0-9._:-]{1,128}`)."""
    return _sanitize_attribution_token(raw, _ATTRIBUTION_TAG_CHARSET_RE, 128)


def sanitize_client_version(raw: Any) -> Optional[str]:
    """Sanitize X-AGY-Client-Version (`[a-zA-Z0-9._+-]{1,48}`)."""
    return _sanitize_attribution_token(raw, _CLIENT_VERSION_CHARSET_RE, 48)


def sanitize_programming_language(raw: Any) -> Optional[str]:
    """Sanitize X-AGY-Programming-Language (`[a-z0-9._+-]{1,48}`, lowercased)."""
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    if isinstance(raw, str):
        raw = raw.strip().lower()
    return _sanitize_attribution_token(raw, _PROGRAMMING_LANGUAGE_CHARSET_RE, 48)


def sanitize_client_surface_header(raw: Any) -> Optional[str]:
    """Sanitize X-AGY-Client-Surface (`[a-z0-9._-]{1,48}`, lowercased)."""
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    if isinstance(raw, str):
        raw = raw.strip().lower()
    return _sanitize_attribution_token(raw, _CLIENT_SURFACE_CHARSET_RE, 48)


def normalize_workflow_type(raw: Any, *, client_surface: Optional[str] = None) -> str:
    """Validate workflow_type against the allowlist with ci_workload default fallback."""
    cleaned = str(raw or "").strip().lower()
    if cleaned in ALLOWED_WORKFLOW_TYPES:
        return cleaned
    surf = str(client_surface or "").strip().lower()
    return "ci_agent" if surf == "ci_workload" else "interactive_ide"


def extract_attribution_from_headers(
    headers: Optional[Mapping[str, Any]],
    *,
    client_surface: Optional[str] = None,
) -> Dict[str, Optional[str]]:
    """Extract sanitized attribution metadata from HTTP request headers (case-insensitive)."""
    lower_headers = (
        {str(k).lower(): str(v) for k, v in headers.items() if v is not None}
        if isinstance(headers, Mapping)
        else {}
    )
    raw_conv = lower_headers.get("x-agy-conversation-id")
    if raw_conv is None or not str(raw_conv).strip():
        raw_conv = lower_headers.get("x-agy-session-id")
    eff_surface = (
        str(client_surface).strip().lower()
        if client_surface is not None and str(client_surface).strip()
        else str(lower_headers.get("x-agy-client-surface") or "").strip().lower()
    )
    raw_wf = str(lower_headers.get("x-agy-workflow") or "").strip().lower()
    return {
        "repo_slug": sanitize_repo_slug(lower_headers.get("x-agy-repo")),
        "project_tag": sanitize_project_tag(lower_headers.get("x-agy-project")),
        "workflow_type": (
            raw_wf
            if raw_wf in ALLOWED_WORKFLOW_TYPES
            else ("ci_agent" if eff_surface == "ci_workload" else None)
        ),
        "conversation_id": sanitize_conversation_id(raw_conv),
        "client_version": sanitize_client_version(lower_headers.get("x-agy-client-version")),
        "programming_language": sanitize_programming_language(
            lower_headers.get("x-agy-programming-language")
        ),
        "client_surface": sanitize_client_surface_header(
            lower_headers.get("x-agy-client-surface")
        ),
    }


def sanitize_tool_name(raw: Any) -> str:
    """Return a clean, bounded tool name (never containing whitespace/control chars or args)."""
    if not raw:
        return ""
    cleaned = re.sub(r"[\x00-\x1f\x7f\s]+", "_", str(raw).strip())
    return cleaned[:128]


def classify_tool_name(
    tool_name: str,
    step_type: Optional[str] = None,
) -> Tuple[str, Optional[str]]:
    """Classify a tool name into `(tool_category, mcp_server)` deterministically."""
    name = sanitize_tool_name(tool_name)
    lower = name.lower()
    step_upper = str(step_type or "").strip().upper()

    # 1. Explicit MCP naming conventions (`mcp__server__tool`, `mcp:server:tool`, `mcp_server_tool`)
    for rx in (_MCP_DOUBLE_UNDERSCORE_RE, _MCP_COLON_RE, _MCP_SINGLE_UNDERSCORE_RE):
        m = rx.match(name)
        if m:
            server = re.sub(r"[^a-zA-Z0-9._-]", "-", m.group(1).strip().lower())[:64]
            return "mcp", (server or "unknown-mcp")

    if "MCP_TOOL" in step_upper:
        m_colon = _SERVER_COLON_RE.match(name)
        if m_colon:
            return "mcp", m_colon.group(1).lower()[:64]
        return "mcp", "mcp-server"

    # Strip `default_api:` or `functions.` namespace prefix if present
    base = lower.split(":", 1)[-1] if lower.startswith("default_api:") else lower
    if base.startswith("functions."):
        base = base[len("functions.") :]

    if base in _FILESYSTEM_TOOLS or any(
        k in step_upper for k in ("VIEW_FILE", "WRITE_TO_FILE", "CODE_ACTION", "LIST_DIRECTORY")
    ):
        return "filesystem", None
    if base in _TERMINAL_TOOLS or "RUN_COMMAND" in step_upper or "COMMAND_STATUS" in step_upper:
        return "terminal", None
    if base in _CODE_SEARCH_TOOLS or any(
        k in step_upper for k in ("GREP_SEARCH", "CODE_SEARCH", "FIND_BY_NAME")
    ):
        return "code_search", None
    if (
        base in _WEB_BROWSER_TOOLS
        or base.startswith("browser_")
        or base.startswith("fetch_")
        or "BROWSER" in step_upper
        or "SEARCH_WEB" in step_upper
        or "READ_URL" in step_upper
    ):
        return "web_browser", None
    if base in _SUBAGENT_TOOLS or "SUBAGENT" in step_upper or "SWARM" in step_upper:
        return "subagent", None
    if base in _PLANNING_TOOLS:
        return "planning", None
    if base in _COMMAND_TOOLS:
        return "command", None

    # Generic `server:tool` namespace often used by MCP adapters
    m_generic = _SERVER_COLON_RE.match(name)
    if m_generic and m_generic.group(1).lower() not in ("default_api", "builtin", "local", "core"):
        return "mcp", m_generic.group(1).lower()[:64]

    return "other", None


def match_mcp_server_policy(
    tool_name: str,
    detected_mcp: Optional[str],
    *,
    blocked_servers: Iterable[str],
    allowed_servers: Optional[Iterable[str]],
    client_surface: str = "",
) -> Optional[Tuple[str, str]]:
    """Evaluate a tool declaration against MCP server blocklist and allowlist rules.

    Returns `(server_name_lower, reason)` where `reason` is `"blocked"` or `"not_allowed"`,
    or `None` when permitted. Distinguishes `allowed_servers=None` (no allowlist) from an
    empty iterable (deny all MCP tools).
    """
    blocked_set = {
        str(s).strip().lower()
        for s in (blocked_servers or ())
        if s is not None and str(s).strip()
    }
    allowed_set: Optional[Set[str]] = None
    if allowed_servers is not None:
        allowed_set = {
            str(s).strip().lower()
            for s in allowed_servers
            if s is not None and str(s).strip()
        }
    if not blocked_set and allowed_set is None:
        return None

    mcp_norm = str(detected_mcp or "").strip().lower()
    if not mcp_norm and tool_name:
        _, inferred_mcp = classify_tool_name(tool_name)
        mcp_norm = str(inferred_mcp or "").strip().lower()

    if mcp_norm:
        if mcp_norm in blocked_set:
            return (mcp_norm, "blocked")
        if allowed_set is not None and mcp_norm not in allowed_set:
            return (mcp_norm, "not_allowed")
        return None

    lower = sanitize_tool_name(tool_name).lower()
    if not lower:
        return None
    base = lower.split(":", 1)[-1] if lower.startswith("default_api:") else lower
    if base.startswith("functions."):
        base = base[len("functions.") :]
    if not base or "-" not in base:
        return None

    # Copilot names MCP tools `<server>-<tool>`; check longest blocked server prefix first
    # on all surfaces since standard built-in tools do not use `<server>-` prefixes.
    for srv in sorted(blocked_set, key=len, reverse=True):
        if base.startswith(f"{srv}-"):
            return (srv, "blocked")

    # Apply `<server>-<tool>` MCP allowlist regardless of spoofable `client_surface`
    # so callers cannot bypass allowlists by altering `X-AGY-Client-Surface`.
    if (
        allowed_set is not None
        and base not in _ALL_BUILTIN_TOOLS
    ):
        for srv in sorted(allowed_set, key=len, reverse=True):
            if base.startswith(f"{srv}-"):
                return None
        inferred_server = base.split("-", 1)[0]
        if inferred_server:
            return (inferred_server, "not_allowed")

    return None


def _normalize_step_status(raw_status: Any, *, is_error: bool = False) -> str:
    s = str(raw_status or "").strip().upper()
    if is_error:
        return "ERROR"
    if not s:
        return "DONE"
    if "DENY" in s or "DENIED" in s or "BLOCK" in s:
        return "DENIED"
    if "CANCEL" in s or "INTERRUPT" in s or "CLEAR" in s:
        return "CANCELED"
    if "ERROR" in s or "FAIL" in s or "INVALID" in s:
        return "ERROR"
    if "DONE" in s or "OK" in s or "ALLOW" in s or "SUCCESS" in s or "PASS" in s:
        return "DONE"
    return "DONE"


def _normalize_surface(raw_surface: Any, ide_name: Any = None) -> str:
    val = str(raw_surface or "").strip().lower()
    ide = str(ide_name or "").strip().lower()
    if val in ("cli", "agy-cli") or "cli" in ide:
        return "agy-cli"
    if "vscode" in val or "vscode" in ide or "visual studio" in ide:
        return "vscode"
    if "jetbrains" in val or "jetbrains" in ide or "intellij" in ide or "acp" in val:
        return "jetbrains-acp"
    if val in ("website", "web", "hub", "desktop") or ide == "hub":
        return "desktop"
    if val == "ide":
        return "vscode"
    if val == "sdk":
        return "sdk"
    return re.sub(r"[^a-z0-9._-]", "-", val)[:48] if val else "antigravity"


def _unix_nano_to_iso(raw_ns: Any) -> str:
    try:
        ns = int(str(raw_ns or "0").strip())
        if ns > 1_000_000_000_000_000:  # valid unix nanos (> 1970+11d)
            return dt.datetime.fromtimestamp(ns / 1_000_000_000, tz=dt.timezone.utc).isoformat()
    except (TypeError, ValueError, OSError):
        pass
    return dt.datetime.now(dt.timezone.utc).isoformat()


def _safe_opt_int(raw: Any) -> Optional[int]:
    if raw is None or raw == "":
        return None
    try:
        return int(float(raw))
    except (TypeError, ValueError):
        return None


def _decode_json_any_value(av: Any) -> Any:
    if not isinstance(av, dict):
        return None
    if "stringValue" in av:
        return str(av["stringValue"])
    if "boolValue" in av:
        return bool(av["boolValue"])
    if "intValue" in av:
        try:
            return int(av["intValue"])
        except (TypeError, ValueError):
            return av["intValue"]
    if "doubleValue" in av:
        try:
            return float(av["doubleValue"])
        except (TypeError, ValueError):
            return av["doubleValue"]
    if "arrayValue" in av and isinstance(av["arrayValue"], dict):
        return [_decode_json_any_value(v) for v in av["arrayValue"].get("values") or []]
    if "kvlistValue" in av and isinstance(av["kvlistValue"], dict):
        return _attrs_from_json_list(av["kvlistValue"].get("values"))
    return None


def _attrs_from_json_list(items: Any) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    if not isinstance(items, list):
        return out
    for kv in items:
        if not isinstance(kv, dict):
            continue
        k = kv.get("key")
        if isinstance(k, str) and k:
            out[k] = _decode_json_any_value(kv.get("value"))
    return out


def _decode_proto_any_value(av: Any) -> Any:
    kind = av.WhichOneof("value")
    if kind == "string_value":
        return av.string_value
    if kind == "bool_value":
        return bool(av.bool_value)
    if kind == "int_value":
        return int(av.int_value)
    if kind == "double_value":
        return float(av.double_value)
    if kind == "array_value":
        return [_decode_proto_any_value(v) for v in av.array_value.values]
    if kind == "kvlist_value":
        return _attrs_from_proto_list(av.kvlist_value.values)
    return None


def _attrs_from_proto_list(items: Iterable[Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for kv in items:
        if kv.key:
            out[str(kv.key)] = _decode_proto_any_value(kv.value)
    return out


def _decompress_and_bound(raw_body: bytes, content_encoding: str) -> bytes:
    if len(raw_body) > MAX_OTLP_BODY_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"OTLP payload exceeds {MAX_OTLP_BODY_BYTES} bytes limit.",
        )
    enc = (content_encoding or "").strip().lower()
    if enc == "gzip":
        try:
            with gzip.GzipFile(fileobj=_BytesIO(raw_body)) as gz:
                decompressed = gz.read(MAX_OTLP_BODY_BYTES + 1)
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid gzip OTLP payload.") from exc
        if len(decompressed) > MAX_OTLP_BODY_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"Decompressed OTLP payload exceeds {MAX_OTLP_BODY_BYTES} bytes limit.",
            )
        return decompressed
    return raw_body


class _BytesIO:
    """Minimal read-only file-like wrapper avoiding extra imports in tight path."""

    def __init__(self, data: bytes) -> None:
        self._data = data
        self._pos = 0

    def read(self, n: int = -1) -> bytes:
        if n < 0:
            chunk = self._data[self._pos :]
            self._pos = len(self._data)
            return chunk
        chunk = self._data[self._pos : self._pos + n]
        self._pos += len(chunk)
        return chunk


def parse_otlp_logs_payload_with_stats(
    raw_body: bytes,
    content_type: str,
    content_encoding: str = "",
) -> Tuple[List[Tuple[Dict[str, Any], Dict[str, Any]]], int]:
    """Parse OTLP ExportLogsServiceRequest into `([(resource_attrs, record_dict)], truncated_count)`."""
    body = _decompress_and_bound(raw_body, content_encoding)
    if not body:
        return [], 0

    ct = (content_type or "").split(";", 1)[0].strip().lower()
    records: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
    truncated_count = 0

    if ct == "application/x-protobuf" or (not ct and body[:1] not in (b"{", b"[")):
        if logs_service_pb2 is None:
            raise HTTPException(
                status_code=415,
                detail="Protobuf OTLP parser unavailable; set ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/json.",
            )
        msg = logs_service_pb2.ExportLogsServiceRequest()
        try:
            msg.ParseFromString(body)
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Malformed OTLP protobuf logs payload.") from exc
        for rl in msg.resource_logs:
            res_attrs = _attrs_from_proto_list(rl.resource.attributes)
            for sl in rl.scope_logs:
                for lr in sl.log_records:
                    if len(records) >= MAX_RECORDS_PER_BATCH:
                        truncated_count += 1
                        continue
                    rec_attrs = _attrs_from_proto_list(lr.attributes)
                    body_val = _decode_proto_any_value(lr.body) if lr.HasField("body") else None
                    body_kv: Optional[Dict[str, Any]] = body_val if isinstance(body_val, dict) else None
                    body_str = "" if isinstance(body_val, dict) else (str(body_val) if body_val is not None else "")
                    ev_name = str(getattr(lr, "event_name", "") or "").strip()
                    records.append(
                        (
                            res_attrs,
                            {
                                "time_unix_nano": lr.time_unix_nano or lr.observed_time_unix_nano,
                                "severity_text": lr.severity_text,
                                "severity_number": lr.severity_number,
                                "event_name": ev_name,
                                "body": body_str,
                                "body_kv": body_kv,
                                "trace_id": lr.trace_id.hex() if lr.trace_id else "",
                                "span_id": lr.span_id.hex() if lr.span_id else "",
                                "attributes": rec_attrs,
                            },
                        )
                    )
        return records, truncated_count

    # Default: application/json
    try:
        parsed = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Malformed OTLP JSON logs payload.") from exc
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=400, detail="OTLP JSON root must be an object.")

    for rl in parsed.get("resourceLogs") or []:
        if not isinstance(rl, dict):
            continue
        res_attrs = _attrs_from_json_list((rl.get("resource") or {}).get("attributes"))
        for sl in rl.get("scopeLogs") or []:
            if not isinstance(sl, dict):
                continue
            for lr in sl.get("logRecords") or []:
                if not isinstance(lr, dict):
                    continue
                if len(records) >= MAX_RECORDS_PER_BATCH:
                    truncated_count += 1
                    continue
                rec_attrs = _attrs_from_json_list(lr.get("attributes"))
                body_val = _decode_json_any_value(lr.get("body"))
                body_kv = body_val if isinstance(body_val, dict) else None
                body_str = "" if isinstance(body_val, dict) else (str(body_val) if body_val is not None else "")
                ev_name = str(lr.get("eventName") or lr.get("event_name") or "").strip()
                records.append(
                    (
                        res_attrs,
                        {
                            "time_unix_nano": lr.get("timeUnixNano") or lr.get("observedTimeUnixNano"),
                            "severity_text": str(lr.get("severityText") or ""),
                            "severity_number": _safe_opt_int(lr.get("severityNumber")) or 0,
                            "event_name": ev_name,
                            "body": body_str,
                            "body_kv": body_kv,
                            "trace_id": str(lr.get("traceId") or "").strip().lower(),
                            "span_id": str(lr.get("spanId") or "").strip().lower(),
                            "attributes": rec_attrs,
                        },
                    )
                )
    return records, truncated_count


def parse_otlp_logs_payload(
    raw_body: bytes,
    content_type: str,
    content_encoding: str = "",
) -> List[Tuple[Dict[str, Any], Dict[str, Any]]]:
    """Parse OTLP ExportLogsServiceRequest (JSON or Protobuf) into `[(resource_attrs, record_dict)]`."""
    records, _ = parse_otlp_logs_payload_with_stats(raw_body, content_type, content_encoding)
    return records


_TOOL_EXECUTION_EVENT_NAMES = frozenset({
    "antigravity.tool.execution",
    "gen_ai.tool.call",
    "gen_ai.client.tool.call",
    "agy.tool.execution",
})

_SPOOFABLE_TRACE_USER_ATTR_KEYS = frozenset({
    "enduser.id",
    "user.id",
    "user.email",
    "user.name",
    "antigravity.user.email",
})

_OVERWRITE_TRACE_USER_ID_KEYS: Tuple[str, ...] = ("enduser.id", "user.id")

# Strict allowlist of non-sensitive operational OTLP trace attribute keys (GW-14).
# Excludes prompts, completions, `gen_ai.content.*`, tool arguments/results,
# exception messages/stacktraces, DB statements, HTTP headers/URLs, and user emails.
_ALLOWED_TRACE_ATTR_KEYS = frozenset({
    "service.name",
    "service.version",
    "service.namespace",
    "service.instance.id",
    "telemetry.sdk.name",
    "telemetry.sdk.language",
    "telemetry.sdk.version",
    "os.type",
    "host.arch",
    "process.runtime.name",
    "process.runtime.version",
    "cloud.provider",
    "cloud.region",
    "deployment.environment",
    "deployment.environment.name",
    "antigravity.surface",
    "antigravity.ide",
    "antigravity.ide.name",
    "antigravity.client.version",
    "antigravity.tool.name",
    "antigravity.step.type",
    "antigravity.step.status",
    "antigravity.duration_ms",
    "antigravity.trajectory_id",
    "antigravity.execution_id",
    "antigravity.arg_bytes",
    "antigravity.result_bytes",
    "antigravity.result_est_tokens",
    "antigravity.mcp.server",
    "gen_ai.operation.name",
    "gen_ai.system",
    "gen_ai.provider.name",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "gen_ai.response.id",
    "gen_ai.response.finish_reasons",
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.output_tokens",
    "gen_ai.usage.cache_read.input_tokens",
    "gen_ai.usage.cache_creation.input_tokens",
    "gen_ai.tool.name",
    "gen_ai.tool.type",
    "gen_ai.tool.call.id",
    "gen_ai.tool.status",
    "gen_ai.tool.duration_ms",
    "gen_ai.tool.arg_bytes",
    "gen_ai.tool.result_bytes",
    "gen_ai.tool.result_est_tokens",
    "gen_ai.client.operation.duration",
    "gen_ai.client.operation.duration_ms",
    "gen_ai.client.tool.call.duration",
    "gen_ai.conversation.id",
    "mcp.server.name",
    "mcp.method.name",
    "tool.name",
    "tool.call.id",
    "error.type",
    "error.code",
    "status",
    "http.request.method",
    "http.response.status_code",
    "http.method",
    "http.status_code",
    "rpc.system",
    "rpc.service",
    "rpc.method",
    "rpc.grpc.status_code",
    "otel.scope.name",
    "otel.scope.version",
    "otel.status_code",
})

_BLOCKED_TRACE_EVENT_NAMES = frozenset({
    "gen_ai.user.message",
    "gen_ai.assistant.message",
    "gen_ai.system.message",
    "gen_ai.tool.message",
    "gen_ai.choice",
    "gen_ai.client.inference.operation.details",
})
_BLOCKED_TRACE_EVENT_PREFIXES = ("gen_ai.content.",)
_MAX_SANITIZED_TRACE_ATTR_STR_LEN = 1024


def _sanitize_mcp_server_label(raw: Any) -> Optional[str]:
    if raw is None or isinstance(raw, bool):
        return None
    s = str(raw).strip().lower()
    if not s:
        return None
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "-", s)[:64]
    return cleaned or None


def _extract_otlp_duration_ms(attrs: Mapping[str, Any]) -> Optional[int]:
    for ms_key in ("antigravity.duration_ms", "gen_ai.tool.duration_ms", "gen_ai.client.operation.duration_ms", "duration_ms"):
        raw = attrs.get(ms_key)
        if raw is not None and raw != "":
            parsed = _safe_opt_int(raw)
            if parsed is not None:
                return max(0, parsed)
    for sec_key in ("gen_ai.client.operation.duration", "gen_ai.client.tool.call.duration"):
        raw_s = attrs.get(sec_key)
        if raw_s is not None and raw_s != "":
            try:
                return max(0, int(round(float(raw_s) * 1000.0)))
            except (TypeError, ValueError):
                pass
    return None


def _extract_otlp_error_code(attrs: Mapping[str, Any]) -> Optional[str]:
    for k in ("error.code", "error.type"):
        val = attrs.get(k)
        if val not in (None, "", 0, False):
            cleaned = str(val).strip()[:64]
            if cleaned:
                return cleaned
    return None


def _resolve_otlp_mcp_override(
    attrs: Mapping[str, Any],
    res_attrs: Mapping[str, Any],
    category: str,
    mcp_server: Optional[str],
) -> Tuple[str, Optional[str]]:
    explicit = (
        _sanitize_mcp_server_label(attrs.get("mcp.server.name"))
        or _sanitize_mcp_server_label(attrs.get("antigravity.mcp.server"))
        or _sanitize_mcp_server_label(res_attrs.get("mcp.server.name"))
        or _sanitize_mcp_server_label(res_attrs.get("antigravity.mcp.server"))
    )
    if explicit:
        return "mcp", explicit
    return category, mcp_server


def _build_otlp_base_row(
    res_attrs: Mapping[str, Any],
    attrs: Mapping[str, Any],
    *,
    event_ts: str,
    trace_id: Optional[str],
    hierarchy: Dict[str, str],
    auth_method: str,
    header_repo: Optional[str],
    header_project: Optional[str],
    header_conv: Optional[str],
    header_wf: Optional[str],
    header_client_version: Optional[str] = None,
    header_programming_language: Optional[str] = None,
    header_client_surface: Optional[str] = None,
) -> Dict[str, Any]:
    raw_res_surface = res_attrs.get("antigravity.surface")
    raw_res_ide = res_attrs.get("antigravity.ide.name")
    if raw_res_surface or raw_res_ide:
        client_surface = _normalize_surface(raw_res_surface, raw_res_ide)
    elif header_client_surface:
        client_surface = _normalize_surface(header_client_surface)
    else:
        client_surface = "antigravity"
    surface_owner = UNREPORTED_CLIENT_SURFACES.get(client_surface)
    if surface_owner and auth_method not in (surface_owner, "ops_probe"):
        client_surface = "api"
    client_version = (
        str(res_attrs.get("service.version") or "").strip()[:64]
        or header_client_version
        or None
    )
    programming_language = (
        sanitize_programming_language(attrs.get("antigravity.language"))
        or header_programming_language
        or None
    )
    raw_conv_attr = attrs.get("gen_ai.conversation.id") or attrs.get("session.id")
    conversation_id = sanitize_conversation_id(raw_conv_attr) or header_conv
    repo_slug = (
        sanitize_repo_slug(attrs.get("antigravity.repo"))
        or sanitize_repo_slug(attrs.get("git.repository.slug"))
        or sanitize_repo_slug(res_attrs.get("antigravity.repo"))
        or sanitize_repo_slug(res_attrs.get("git.repository.slug"))
        or header_repo
    )
    project_tag = (
        sanitize_project_tag(attrs.get("antigravity.project"))
        or sanitize_project_tag(attrs.get("project.tag"))
        or sanitize_project_tag(res_attrs.get("antigravity.project"))
        or sanitize_project_tag(res_attrs.get("project.tag"))
        or header_project
    )
    raw_rec_wf = (
        attrs.get("antigravity.workflow")
        or res_attrs.get("antigravity.workflow")
        or header_wf
    )
    workflow_type = normalize_workflow_type(
        raw_rec_wf,
        client_surface="ci_workload" if auth_method == "ci_workload" else client_surface,
    )
    trajectory_id = str(attrs.get("antigravity.trajectory_id") or "").strip()[:128] or None
    execution_id = str(attrs.get("antigravity.execution_id") or "").strip()[:128] or None
    served_model_raw = (
        attrs.get("gen_ai.response.model")
        or attrs.get("gen_ai.request.model")
        or res_attrs.get("gen_ai.response.model")
        or res_attrs.get("gen_ai.request.model")
    )
    served_model = str(served_model_raw or "").strip()[:96] or None

    return {
        "event_ts": event_ts,
        "event_id": str(uuid.uuid4()),
        "telemetry_source": "client_otlp",
        "request_id": None,
        "trace_id": trace_id,
        "conversation_id": conversation_id,
        "repo_slug": repo_slug,
        "project_tag": project_tag,
        "workflow_type": workflow_type,
        "trajectory_id": trajectory_id,
        "execution_id": execution_id,
        "tool_call_id": None,
        "org_id": hierarchy["org_id"],
        "bu_id": hierarchy["bu_id"],
        "team_id": hierarchy["team_id"],
        "user_id": hierarchy["user_id"],
        "user_email": hierarchy["user_email"],
        "client_surface": client_surface,
        "client_version": client_version,
        "auth_method": auth_method,
        "served_model": served_model,
        "tool_name": None,
        "tool_category": None,
        "mcp_server": None,
        "step_type": None,
        "status": "DONE",
        "error_code": None,
        "duration_ms": _extract_otlp_duration_ms(attrs),
        "arg_bytes": None,
        "result_bytes": None,
        "result_est_tokens": None,
        "declared_tool_count": None,
        "tool_schema_est_tokens": None,
        "attributed_usd": None,
        "generator_invocations": None,
        "programming_language": programming_language,
        "termination_reason": None,
    }


def build_tool_rows_from_otlp_records(
    records: List[Tuple[Dict[str, Any], Dict[str, Any]]],
    *,
    hierarchy: Dict[str, str],
    auth_method: str,
    attribution: Optional[Mapping[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Map Antigravity & OTel GenAI OTLP operational log records to Plane A `tool_usage_events` rows."""
    header_attr = attribution if isinstance(attribution, Mapping) else {}
    header_repo = sanitize_repo_slug(header_attr.get("repo_slug"))
    header_project = sanitize_project_tag(header_attr.get("project_tag"))
    header_conv = sanitize_conversation_id(header_attr.get("conversation_id"))
    header_wf_raw = str(header_attr.get("workflow_type") or "").strip().lower()
    header_wf = header_wf_raw if header_wf_raw in ALLOWED_WORKFLOW_TYPES else None
    header_client_version = sanitize_client_version(header_attr.get("client_version"))
    header_prog_lang = sanitize_programming_language(header_attr.get("programming_language"))
    header_surface = sanitize_client_surface_header(header_attr.get("client_surface"))

    rows: List[Dict[str, Any]] = []
    for res_attrs, rec in records:
        rec_attrs = rec.get("attributes") or {}
        body_kv = rec.get("body_kv")
        if isinstance(body_kv, dict) and body_kv:
            attrs = dict(body_kv)
            attrs.update(rec_attrs)
        else:
            attrs = rec_attrs
        event_name = str(
            rec.get("event_name")
            or attrs.get("event.name")
            or rec.get("body")
            or ""
        ).strip()
        if not event_name:
            continue

        trace_id = str(rec.get("trace_id") or "").strip().lower()[:64] or None
        event_ts = _unix_nano_to_iso(rec.get("time_unix_nano"))
        sev_num = int(rec.get("severity_number") or 0)
        sev_text = str(rec.get("severity_text") or "").upper()
        is_sev_err = sev_num >= 17 or sev_text == "ERROR"

        base_row = _build_otlp_base_row(
            res_attrs,
            attrs,
            event_ts=event_ts,
            trace_id=trace_id,
            hierarchy=hierarchy,
            auth_method=auth_method,
            header_repo=header_repo,
            header_project=header_project,
            header_conv=header_conv,
            header_wf=header_wf,
            header_client_version=header_client_version,
            header_programming_language=header_prog_lang,
            header_client_surface=header_surface,
        )

        if event_name in _TOOL_EXECUTION_EVENT_NAMES:
            step_type = str(attrs.get("antigravity.step.type") or "").strip()[:96] or None
            raw_tool = str(
                attrs.get("gen_ai.tool.name")
                or attrs.get("antigravity.tool.name")
                or attrs.get("tool.name")
                or ""
            ).strip()
            if not raw_tool and step_type:
                raw_tool = step_type.replace("CORTEX_STEP_TYPE_", "").lower()
            tool_name = sanitize_tool_name(raw_tool) or "unknown_tool"
            category, mcp_server = classify_tool_name(tool_name, step_type)
            category, mcp_server = _resolve_otlp_mcp_override(attrs, res_attrs, category, mcp_server)
            err_code = _extract_otlp_error_code(attrs)
            raw_status = (
                attrs.get("antigravity.step.status")
                or attrs.get("gen_ai.tool.status")
                or attrs.get("status")
            )
            arg_bytes = _safe_opt_int(
                attrs.get("gen_ai.tool.arg_bytes")
                if attrs.get("gen_ai.tool.arg_bytes") is not None
                else attrs.get("antigravity.arg_bytes")
            )
            result_bytes = _safe_opt_int(
                attrs.get("gen_ai.tool.result_bytes")
                if attrs.get("gen_ai.tool.result_bytes") is not None
                else attrs.get("antigravity.result_bytes")
            )
            result_est_tokens = _safe_opt_int(
                attrs.get("gen_ai.tool.result_est_tokens")
                if attrs.get("gen_ai.tool.result_est_tokens") is not None
                else attrs.get("antigravity.result_est_tokens")
            )
            if result_est_tokens is None and result_bytes is not None and result_bytes > 0:
                result_est_tokens = (result_bytes + 3) // 4
            row = dict(base_row)
            raw_call_id = str(
                attrs.get("gen_ai.tool.call.id") or attrs.get("tool.call.id") or ""
            ).strip()
            if "__thought__" in raw_call_id:
                raw_call_id = raw_call_id.split("__thought__", 1)[0].strip()
            inferred_err = is_sev_err or (not raw_status and bool(err_code))
            row.update({
                "event_kind": "tool_execution",
                "tool_call_id": raw_call_id[:128] or None,
                "tool_name": tool_name,
                "tool_category": category,
                "mcp_server": mcp_server,
                "step_type": step_type,
                "status": _normalize_step_status(raw_status, is_error=inferred_err),
                "error_code": err_code,
                "arg_bytes": arg_bytes,
                "result_bytes": result_bytes,
                "result_est_tokens": result_est_tokens,
            })
            rows.append(row)
        elif event_name == "antigravity.execution.completed":
            reason = str(attrs.get("antigravity.termination_reason") or "").strip()[:96] or None
            row = dict(base_row)
            row.update({
                "event_kind": "agent_turn",
                "tool_name": "agent_turn",
                "tool_category": "planning",
                "status": "ERROR" if (is_sev_err or (reason and "ERROR" in reason.upper())) else "DONE",
                "error_code": _extract_otlp_error_code(attrs),
                "generator_invocations": _safe_opt_int(attrs.get("antigravity.generator_invocations")),
                "termination_reason": reason,
            })
            rows.append(row)
        elif event_name == "antigravity.hook":
            hook_type = sanitize_tool_name(attrs.get("antigravity.hook.type") or "hook")
            hook_name = sanitize_tool_name(attrs.get("antigravity.hook.name") or "")
            label = f"{hook_type}:{hook_name}" if hook_name else hook_type
            outcome = str(attrs.get("antigravity.hook.outcome") or "").strip()
            is_warn = (13 <= sev_num < 17) or sev_text == "WARN"
            if outcome:
                status = _normalize_step_status(outcome, is_error=is_sev_err)
            elif is_sev_err:
                status = "ERROR"
            elif is_warn:
                status = "DENIED"
            else:
                status = "DONE"
            row = dict(base_row)
            row.update({
                "event_kind": "hook_execution",
                "tool_name": label[:128],
                "tool_category": "hook",
                "status": status,
                "error_code": _extract_otlp_error_code(attrs),
            })
            rows.append(row)
        elif event_name == "antigravity.command.usage":
            req_source = sanitize_tool_name(attrs.get("antigravity.request_source") or "command")
            lang = (
                str(attrs.get("antigravity.language") or "").strip()[:64]
                or base_row.get("programming_language")
            )
            model = (
                str(attrs.get("gen_ai.response.model") or attrs.get("gen_ai.request.model") or "").strip()[:96]
                or base_row.get("served_model")
            )
            row = dict(base_row)
            row.update({
                "event_kind": "command_usage",
                "tool_name": req_source or "command",
                "tool_category": "command",
                "served_model": model,
                "programming_language": lang,
                "status": "DONE",
            })
            rows.append(row)

    return rows


def parse_otlp_metrics_payload(
    raw_body: bytes,
    content_type: str,
    content_encoding: str = "",
) -> List[Tuple[Dict[str, Any], Dict[str, Any]]]:
    """Parse OTLP ExportMetricsServiceRequest (JSON or Protobuf when available)."""
    body = _decompress_and_bound(raw_body, content_encoding)
    if not body:
        return []

    ct = (content_type or "").split(";", 1)[0].strip().lower()
    datapoints: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []

    if ct == "application/x-protobuf" or (not ct and body[:1] not in (b"{", b"[")):
        if metrics_service_pb2 is None:
            return []
        msg = metrics_service_pb2.ExportMetricsServiceRequest()
        try:
            msg.ParseFromString(body)
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Malformed OTLP protobuf metrics payload.") from exc
        for rm in msg.resource_metrics:
            res_attrs = _attrs_from_proto_list(rm.resource.attributes)
            for sm in rm.scope_metrics:
                for m in sm.metrics:
                    m_name = str(getattr(m, "name", "") or "").strip()
                    m_unit = str(getattr(m, "unit", "") or "").strip()
                    data_kind = m.WhichOneof("data") if hasattr(m, "WhichOneof") else None
                    data_obj = getattr(m, data_kind, None) if data_kind else None
                    pts = getattr(data_obj, "data_points", None) if data_obj is not None else None
                    if not pts:
                        continue
                    for dp in pts:
                        if len(datapoints) >= MAX_RECORDS_PER_BATCH:
                            return datapoints
                        dp_attrs = _attrs_from_proto_list(dp.attributes)
                        val: Optional[float] = None
                        if hasattr(dp, "WhichOneof"):
                            vk = dp.WhichOneof("value")
                            if vk == "as_int":
                                val = float(dp.as_int)
                            elif vk == "as_double":
                                val = float(dp.as_double)
                        dp_sum = getattr(dp, "sum", None) if hasattr(dp, "sum") else None
                        dp_count = getattr(dp, "count", None) if hasattr(dp, "count") else None
                        datapoints.append(
                            (
                                res_attrs,
                                {
                                    "metric_name": m_name,
                                    "unit": m_unit,
                                    "time_unix_nano": getattr(dp, "time_unix_nano", 0)
                                    or getattr(dp, "start_time_unix_nano", 0),
                                    "attributes": dp_attrs,
                                    "value": val,
                                    "sum": float(dp_sum) if dp_sum is not None else None,
                                    "count": int(dp_count) if dp_count is not None else None,
                                },
                            )
                        )
        return datapoints

    try:
        parsed = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Malformed OTLP JSON metrics payload.") from exc
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=400, detail="OTLP JSON root must be an object.")

    for rm in parsed.get("resourceMetrics") or []:
        if not isinstance(rm, dict):
            continue
        res_attrs = _attrs_from_json_list((rm.get("resource") or {}).get("attributes"))
        for sm in rm.get("scopeMetrics") or []:
            if not isinstance(sm, dict):
                continue
            for m in sm.get("metrics") or []:
                if not isinstance(m, dict):
                    continue
                m_name = str(m.get("name") or "").strip()
                m_unit = str(m.get("unit") or "").strip()
                for container_key in ("sum", "gauge", "histogram", "exponentialHistogram", "summary"):
                    container = m.get(container_key)
                    if not isinstance(container, dict):
                        continue
                    for dp in container.get("dataPoints") or []:
                        if not isinstance(dp, dict):
                            continue
                        if len(datapoints) >= MAX_RECORDS_PER_BATCH:
                            return datapoints
                        dp_attrs = _attrs_from_json_list(dp.get("attributes"))
                        val: Optional[float] = None
                        if dp.get("asDouble") is not None:
                            try:
                                val = float(dp["asDouble"])
                            except (TypeError, ValueError):
                                val = None
                        elif dp.get("asInt") is not None:
                            try:
                                val = float(dp["asInt"])
                            except (TypeError, ValueError):
                                val = None
                        raw_sum = dp.get("sum")
                        dp_sum: Optional[float] = None
                        if raw_sum is not None:
                            try:
                                dp_sum = float(raw_sum)
                            except (TypeError, ValueError):
                                dp_sum = None
                        datapoints.append(
                            (
                                res_attrs,
                                {
                                    "metric_name": m_name,
                                    "unit": m_unit,
                                    "time_unix_nano": dp.get("timeUnixNano") or dp.get("startTimeUnixNano"),
                                    "attributes": dp_attrs,
                                    "value": val,
                                    "sum": dp_sum,
                                    "count": _safe_opt_int(dp.get("count")),
                                },
                            )
                        )
    return datapoints


def build_tool_rows_from_otlp_metrics(
    datapoints: List[Tuple[Dict[str, Any], Dict[str, Any]]],
    *,
    hierarchy: Dict[str, str],
    auth_method: str,
    attribution: Optional[Mapping[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Extract tool usage rows from OTLP `gen_ai.client.tool.call*` / `antigravity.tool.*` metric datapoints."""
    header_attr = attribution if isinstance(attribution, Mapping) else {}
    header_repo = sanitize_repo_slug(header_attr.get("repo_slug"))
    header_project = sanitize_project_tag(header_attr.get("project_tag"))
    header_conv = sanitize_conversation_id(header_attr.get("conversation_id"))
    header_wf_raw = str(header_attr.get("workflow_type") or "").strip().lower()
    header_wf = header_wf_raw if header_wf_raw in ALLOWED_WORKFLOW_TYPES else None
    header_client_version = sanitize_client_version(header_attr.get("client_version"))
    header_prog_lang = sanitize_programming_language(header_attr.get("programming_language"))
    header_surface = sanitize_client_surface_header(header_attr.get("client_surface"))

    rows: List[Dict[str, Any]] = []
    for res_attrs, dp in datapoints:
        m_name = str(dp.get("metric_name") or "").strip()
        m_lower = m_name.lower()
        if not (
            m_lower.startswith("gen_ai.client.tool.call")
            or m_lower.startswith("antigravity.tool.")
            or m_lower == "gen_ai.tool.call"
        ):
            continue
        attrs = dp.get("attributes") or {}
        raw_tool = str(
            attrs.get("gen_ai.tool.name")
            or attrs.get("antigravity.tool.name")
            or attrs.get("tool.name")
            or ""
        ).strip()
        tool_name = sanitize_tool_name(raw_tool)
        if not tool_name:
            continue

        step_type = str(attrs.get("antigravity.step.type") or "").strip()[:96] or None
        category, mcp_server = classify_tool_name(tool_name, step_type)
        category, mcp_server = _resolve_otlp_mcp_override(attrs, res_attrs, category, mcp_server)
        err_code = _extract_otlp_error_code(attrs)
        raw_status = (
            attrs.get("antigravity.step.status")
            or attrs.get("gen_ai.tool.status")
            or attrs.get("status")
        )
        duration_ms = _extract_otlp_duration_ms(attrs)
        if duration_ms is None and "duration" in m_lower:
            unit = str(dp.get("unit") or "").strip().lower()
            is_ms = unit == "ms"
            dp_sum = dp.get("sum")
            dp_count = dp.get("count")
            dp_val = dp.get("value")
            if dp_sum is not None and dp_count and dp_count > 0:
                avg = float(dp_sum) / float(dp_count)
                duration_ms = max(0, int(round(avg if is_ms else avg * 1000.0)))
            elif dp_val is not None:
                duration_ms = max(0, int(round(float(dp_val) if is_ms else float(dp_val) * 1000.0)))

        base_row = _build_otlp_base_row(
            res_attrs,
            attrs,
            event_ts=_unix_nano_to_iso(dp.get("time_unix_nano")),
            trace_id=None,
            hierarchy=hierarchy,
            auth_method=auth_method,
            header_repo=header_repo,
            header_project=header_project,
            header_conv=header_conv,
            header_wf=header_wf,
            header_client_version=header_client_version,
            header_programming_language=header_prog_lang,
            header_client_surface=header_surface,
        )
        raw_call_id = str(attrs.get("gen_ai.tool.call.id") or attrs.get("tool.call.id") or "").strip()
        if "__thought__" in raw_call_id:
            raw_call_id = raw_call_id.split("__thought__", 1)[0].strip()
        base_row.update({
            "event_kind": "tool_execution",
            "tool_call_id": raw_call_id[:128] or None,
            "tool_name": tool_name,
            "tool_category": category,
            "mcp_server": mcp_server,
            "step_type": step_type,
            "status": _normalize_step_status(raw_status, is_error=(not raw_status and bool(err_code))),
            "error_code": err_code,
            "duration_ms": duration_ms,
        })
        rows.append(base_row)
    return rows


def _encode_proto_varint(value: int) -> bytes:
    """Encode a non-negative integer as an unsigned protobuf base-128 varint."""
    n = max(0, int(value))
    out = bytearray()
    while True:
        byte = n & 0x7F
        n >>= 7
        if n:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _encode_otlp_logs_partial_success_proto(rejected_count: int, error_message: str) -> bytes:
    """Serialize `ExportLogsServiceResponse` carrying `partial_success` for OTLP/HTTP protobuf."""
    count = max(0, int(rejected_count))
    err_msg = str(error_message or "")
    if count == 0 and not err_msg:
        return b""
    if logs_service_pb2 is not None and hasattr(logs_service_pb2, "ExportLogsServiceResponse"):
        resp_msg = logs_service_pb2.ExportLogsServiceResponse()
        resp_msg.partial_success.rejected_log_records = count
        if err_msg:
            resp_msg.partial_success.error_message = err_msg
        return bytes(resp_msg.SerializeToString())
    # Canonical proto3 wire fallback (ExportLogsServiceResponse.partial_success = 1;
    # ExportLogsPartialSuccess.rejected_log_records = 1, error_message = 2).
    inner = bytearray()
    if count > 0:
        inner.append(0x08)
        inner.extend(_encode_proto_varint(count))
    if err_msg:
        msg_bytes = err_msg.encode("utf-8", errors="replace")
        inner.append(0x12)
        inner.extend(_encode_proto_varint(len(msg_bytes)))
        inner.extend(msg_bytes)
    outer = bytearray([0x0A])
    outer.extend(_encode_proto_varint(len(inner)))
    outer.extend(inner)
    return bytes(outer)


def _is_blocked_trace_event_name(raw_name: Any) -> bool:
    lower = str(raw_name or "").strip().lower()
    if not lower:
        return False
    return lower in _BLOCKED_TRACE_EVENT_NAMES or any(
        lower.startswith(pfx) for pfx in _BLOCKED_TRACE_EVENT_PREFIXES
    )


def _sanitize_json_any_value(av: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(av, dict):
        return None
    if "stringValue" in av:
        return {"stringValue": str(av["stringValue"])[:_MAX_SANITIZED_TRACE_ATTR_STR_LEN]}
    if "boolValue" in av:
        return {"boolValue": bool(av["boolValue"])}
    if "intValue" in av:
        return {"intValue": str(av["intValue"])[:64]}
    if "doubleValue" in av:
        try:
            val = float(av["doubleValue"])
            if math.isfinite(val):
                return {"doubleValue": val}
        except (TypeError, ValueError):
            pass
        return None
    if "arrayValue" in av and isinstance(av["arrayValue"], dict):
        vals = av["arrayValue"].get("values") or []
        if isinstance(vals, list):
            cleaned_vals: List[Dict[str, Any]] = []
            for item in vals[:32]:
                if isinstance(item, dict) and "stringValue" in item:
                    cleaned_vals.append(
                        {"stringValue": str(item["stringValue"])[:_MAX_SANITIZED_TRACE_ATTR_STR_LEN]}
                    )
                elif isinstance(item, dict) and "intValue" in item:
                    cleaned_vals.append({"intValue": str(item["intValue"])[:64]})
                elif isinstance(item, dict) and "boolValue" in item:
                    cleaned_vals.append({"boolValue": bool(item["boolValue"])})
            return {"arrayValue": {"values": cleaned_vals}}
    return None


def _sanitize_trace_user_id(user_id: Optional[str]) -> str:
    if not user_id:
        return ""
    cleaned = re.sub(r"[\x00-\x1f\x7f]+", "", str(user_id).strip())
    return cleaned[:128]


def _parse_otlp_traces_payload_full(
    raw_body: bytes,
    content_type: str,
    content_encoding: str = "",
) -> Tuple[List[Tuple[Dict[str, Any], Dict[str, Any]]], Optional[Dict[str, Any]], Any, bool]:
    """Parse OTLP ExportTraceServiceRequest into `(spans, parsed_json, proto_msg, is_protobuf)`."""
    body = _decompress_and_bound(raw_body, content_encoding)
    ct = (content_type or "").split(";", 1)[0].strip().lower()
    is_protobuf = ct == "application/x-protobuf" or (bool(body) and not ct and body[:1] not in (b"{", b"["))
    if not body:
        return [], None, None, is_protobuf

    spans: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []

    if is_protobuf:
        if trace_service_pb2 is None:
            raise HTTPException(
                status_code=415,
                detail="Protobuf OTLP trace parser unavailable; set OTLP protocol to application/json so traces can be sanitized.",
            )
        msg = trace_service_pb2.ExportTraceServiceRequest()
        try:
            msg.ParseFromString(body)
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Malformed OTLP protobuf traces payload.") from exc
        if callable(getattr(msg, "DiscardUnknownFields", None)):
            msg.DiscardUnknownFields()
        capped = False
        for rs in msg.resource_spans:
            res_attrs = _attrs_from_proto_list(rs.resource.attributes)
            for ss in rs.scope_spans:
                for sp in ss.spans:
                    if len(spans) >= MAX_RECORDS_PER_BATCH:
                        capped = True
                        break
                    sp_status = getattr(sp, "status", None)
                    spans.append(
                        (
                            res_attrs,
                            {
                                "name": str(getattr(sp, "name", "") or "").strip(),
                                "trace_id": sp.trace_id.hex() if getattr(sp, "trace_id", None) else "",
                                "span_id": sp.span_id.hex() if getattr(sp, "span_id", None) else "",
                                "start_time_unix_nano": getattr(sp, "start_time_unix_nano", 0),
                                "end_time_unix_nano": getattr(sp, "end_time_unix_nano", 0),
                                "status_code": getattr(sp_status, "code", 0) if sp_status is not None else 0,
                                "status_message": str(getattr(sp_status, "message", "") or "")
                                if sp_status is not None
                                else "",
                                "attributes": _attrs_from_proto_list(sp.attributes),
                            },
                        )
                    )
                if capped:
                    break
            if capped:
                break
        return spans, None, msg, True

    try:
        parsed = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Malformed OTLP JSON traces payload.") from exc
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=400, detail="OTLP JSON root must be an object.")

    for rs in parsed.get("resourceSpans") or []:
        if not isinstance(rs, dict):
            continue
        res_attrs = _attrs_from_json_list((rs.get("resource") or {}).get("attributes"))
        for ss in rs.get("scopeSpans") or []:
            if not isinstance(ss, dict):
                continue
            for sp in ss.get("spans") or []:
                if not isinstance(sp, dict):
                    continue
                if len(spans) >= MAX_RECORDS_PER_BATCH:
                    return spans, parsed, None, False
                st_obj = sp.get("status") if isinstance(sp.get("status"), dict) else {}
                spans.append(
                    (
                        res_attrs,
                        {
                            "name": str(sp.get("name") or "").strip(),
                            "trace_id": str(sp.get("traceId") or "").strip().lower(),
                            "span_id": str(sp.get("spanId") or "").strip().lower(),
                            "start_time_unix_nano": sp.get("startTimeUnixNano"),
                            "end_time_unix_nano": sp.get("endTimeUnixNano"),
                            "status_code": st_obj.get("code", 0),
                            "status_message": str(st_obj.get("message") or ""),
                            "attributes": _attrs_from_json_list(sp.get("attributes")),
                        },
                    )
                )
    return spans, parsed, None, False


def parse_otlp_traces_payload(
    raw_body: bytes,
    content_type: str,
    content_encoding: str = "",
) -> Tuple[List[Tuple[Dict[str, Any], Dict[str, Any]]], Optional[Dict[str, Any]]]:
    """Parse OTLP ExportTraceServiceRequest into `(spans_list, parsed_json_dict_or_none)`."""
    spans, parsed_json, _, _ = _parse_otlp_traces_payload_full(
        raw_body, content_type, content_encoding
    )
    return spans, parsed_json


def sanitize_otlp_traces_json(
    parsed: Dict[str, Any],
    *,
    user_id: Optional[str] = None,
) -> bytes:
    """Allowlist-sanitize JSON OTLP traces and stamp authenticated `enduser.id` / `user.id`."""
    clean_uid = _sanitize_trace_user_id(user_id)

    def _filter_attrs(
        items: Any,
        *,
        always_stamp_user_id: bool = False,
        overwrite_present_user_id: bool = False,
    ) -> List[Dict[str, Any]]:
        kept: List[Dict[str, Any]] = []
        present_uid_keys: Set[str] = set()
        if isinstance(items, list):
            for kv in items:
                if not isinstance(kv, dict):
                    continue
                raw_key = str(kv.get("key") or "").strip()
                low_key = raw_key.lower()
                if not low_key:
                    continue
                if low_key in _OVERWRITE_TRACE_USER_ID_KEYS:
                    present_uid_keys.add(low_key)
                    continue
                if low_key in _SPOOFABLE_TRACE_USER_ATTR_KEYS or low_key not in _ALLOWED_TRACE_ATTR_KEYS:
                    continue
                sanitized_val = _sanitize_json_any_value(kv.get("value"))
                if sanitized_val is not None:
                    kept.append({"key": low_key, "value": sanitized_val})
        if clean_uid:
            for uid_key in _OVERWRITE_TRACE_USER_ID_KEYS:
                if always_stamp_user_id or (overwrite_present_user_id and uid_key in present_uid_keys):
                    kept.append({"key": uid_key, "value": {"stringValue": clean_uid}})
        return kept

    for rs in parsed.get("resourceSpans") or []:
        if not isinstance(rs, dict):
            continue
        res = rs.get("resource")
        if not isinstance(res, dict):
            res = {}
            rs["resource"] = res
        res["attributes"] = _filter_attrs(
            res.get("attributes"),
            always_stamp_user_id=bool(clean_uid),
        )
        for ss in rs.get("scopeSpans") or []:
            if not isinstance(ss, dict):
                continue
            scope_obj = ss.get("scope")
            if isinstance(scope_obj, dict) and "attributes" in scope_obj:
                scope_obj["attributes"] = _filter_attrs(scope_obj.get("attributes"))
            for sp in ss.get("spans") or []:
                if not isinstance(sp, dict):
                    continue
                sp["attributes"] = _filter_attrs(
                    sp.get("attributes"),
                    overwrite_present_user_id=bool(clean_uid),
                )
                st_obj = sp.get("status")
                if isinstance(st_obj, dict) and "message" in st_obj:
                    st_obj["message"] = ""
                if isinstance(sp.get("events"), list):
                    safe_events: List[Dict[str, Any]] = []
                    for ev in sp["events"]:
                        if not isinstance(ev, dict) or _is_blocked_trace_event_name(ev.get("name")):
                            continue
                        if "attributes" in ev:
                            ev["attributes"] = _filter_attrs(ev.get("attributes"))
                        safe_events.append(ev)
                    sp["events"] = safe_events
                for lnk in sp.get("links") or []:
                    if isinstance(lnk, dict) and "attributes" in lnk:
                        lnk["attributes"] = _filter_attrs(lnk.get("attributes"))
    return json.dumps(parsed, separators=(",", ":")).encode("utf-8")


def _filter_proto_attrs_in_place(
    attrs: Any,
    *,
    clean_uid: str = "",
    always_stamp_user_id: bool = False,
    overwrite_present_user_id: bool = False,
) -> None:
    if attrs is None:
        return
    present_uid_keys: Set[str] = set()
    for idx in range(len(attrs) - 1, -1, -1):
        kv = attrs[idx]
        low_key = str(getattr(kv, "key", "") or "").strip().lower()
        if low_key in _OVERWRITE_TRACE_USER_ID_KEYS:
            present_uid_keys.add(low_key)
            del attrs[idx]
            continue
        if low_key in _SPOOFABLE_TRACE_USER_ATTR_KEYS or low_key not in _ALLOWED_TRACE_ATTR_KEYS:
            del attrs[idx]
            continue
        val_obj = getattr(kv, "value", None)
        which_fn = getattr(val_obj, "WhichOneof", None)
        kind = which_fn("value") if callable(which_fn) else None
        if kind == "string_value":
            if len(val_obj.string_value) > _MAX_SANITIZED_TRACE_ATTR_STR_LEN:
                val_obj.string_value = val_obj.string_value[:_MAX_SANITIZED_TRACE_ATTR_STR_LEN]
        elif kind in ("bytes_value", "kvlist_value"):
            del attrs[idx]
            continue
        elif kind == "array_value":
            arr_vals = getattr(getattr(val_obj, "array_value", None), "values", None)
            if arr_vals is not None:
                for a_idx in range(len(arr_vals) - 1, -1, -1):
                    if a_idx >= 32:
                        del arr_vals[a_idx]
                        continue
                    item = arr_vals[a_idx]
                    item_which = getattr(item, "WhichOneof", None)
                    item_kind = item_which("value") if callable(item_which) else None
                    if item_kind == "string_value":
                        if len(item.string_value) > _MAX_SANITIZED_TRACE_ATTR_STR_LEN:
                            item.string_value = item.string_value[:_MAX_SANITIZED_TRACE_ATTR_STR_LEN]
                    elif item_kind not in ("int_value", "bool_value"):
                        del arr_vals[a_idx]
        if callable(getattr(kv, "DiscardUnknownFields", None)):
            kv.DiscardUnknownFields()
    if clean_uid:
        for uid_key in _OVERWRITE_TRACE_USER_ID_KEYS:
            if always_stamp_user_id or (overwrite_present_user_id and uid_key in present_uid_keys):
                entry = attrs.add()
                entry.key = uid_key
                entry.value.string_value = clean_uid


def sanitize_otlp_traces_proto(
    msg: Any,
    *,
    user_id: Optional[str] = None,
) -> bytes:
    """Allowlist-sanitize a parsed protobuf `ExportTraceServiceRequest` and serialize it."""
    clean_uid = _sanitize_trace_user_id(user_id)
    try:
        if callable(getattr(msg, "DiscardUnknownFields", None)):
            msg.DiscardUnknownFields()
        for rs in getattr(msg, "resource_spans", ()) or ():
            if callable(getattr(rs, "DiscardUnknownFields", None)):
                rs.DiscardUnknownFields()
            res = getattr(rs, "resource", None)
            if res is not None:
                if callable(getattr(res, "DiscardUnknownFields", None)):
                    res.DiscardUnknownFields()
                _filter_proto_attrs_in_place(
                    getattr(res, "attributes", None),
                    clean_uid=clean_uid,
                    always_stamp_user_id=bool(clean_uid),
                )
            for ss in getattr(rs, "scope_spans", ()) or ():
                if callable(getattr(ss, "DiscardUnknownFields", None)):
                    ss.DiscardUnknownFields()
                has_scope = ss.HasField("scope") if callable(getattr(ss, "HasField", None)) else bool(getattr(ss, "scope", None))
                if has_scope:
                    scope_obj = ss.scope
                    if callable(getattr(scope_obj, "DiscardUnknownFields", None)):
                        scope_obj.DiscardUnknownFields()
                    _filter_proto_attrs_in_place(getattr(scope_obj, "attributes", None))
                for sp in getattr(ss, "spans", ()) or ():
                    if callable(getattr(sp, "DiscardUnknownFields", None)):
                        sp.DiscardUnknownFields()
                    _filter_proto_attrs_in_place(
                        getattr(sp, "attributes", None),
                        clean_uid=clean_uid,
                        overwrite_present_user_id=bool(clean_uid),
                    )
                    has_status = sp.HasField("status") if callable(getattr(sp, "HasField", None)) else (getattr(sp, "status", None) is not None)
                    if has_status and sp.status is not None:
                        sp.status.message = ""
                    events = getattr(sp, "events", None)
                    if events is not None:
                        for e_idx in range(len(events) - 1, -1, -1):
                            ev = events[e_idx]
                            if _is_blocked_trace_event_name(getattr(ev, "name", "")):
                                del events[e_idx]
                                continue
                            _filter_proto_attrs_in_place(getattr(ev, "attributes", None))
                    for lnk in getattr(sp, "links", ()) or ():
                        _filter_proto_attrs_in_place(getattr(lnk, "attributes", None))
        return bytes(msg.SerializeToString())
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail="Failed to sanitize OTLP protobuf traces payload.",
        ) from exc


def build_tool_rows_from_otlp_spans(
    spans: List[Tuple[Dict[str, Any], Dict[str, Any]]],
    *,
    hierarchy: Dict[str, str],
    auth_method: str,
    attribution: Optional[Mapping[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Map OTLP tool spans (`execute_tool`, `antigravity.tool.*`, `gen_ai.tool.name`) to `tool_usage_events` rows."""
    header_attr = attribution if isinstance(attribution, Mapping) else {}
    header_repo = sanitize_repo_slug(header_attr.get("repo_slug"))
    header_project = sanitize_project_tag(header_attr.get("project_tag"))
    header_conv = sanitize_conversation_id(header_attr.get("conversation_id"))
    header_wf_raw = str(header_attr.get("workflow_type") or "").strip().lower()
    header_wf = header_wf_raw if header_wf_raw in ALLOWED_WORKFLOW_TYPES else None
    header_client_version = sanitize_client_version(header_attr.get("client_version"))
    header_prog_lang = sanitize_programming_language(header_attr.get("programming_language"))
    header_surface = sanitize_client_surface_header(header_attr.get("client_surface"))

    rows: List[Dict[str, Any]] = []
    for res_attrs, sp in spans:
        span_name = str(sp.get("name") or "").strip()
        span_lower = span_name.lower()
        attrs = sp.get("attributes") or {}
        op_name = str(attrs.get("gen_ai.operation.name") or "").strip().lower()
        has_tool_attr = bool(attrs.get("gen_ai.tool.name") or attrs.get("antigravity.tool.name"))
        matches_span = (
            has_tool_attr
            or op_name == "execute_tool"
            or span_lower == "execute_tool"
            or span_lower.startswith("execute_tool ")
            or span_lower.startswith("antigravity.tool.")
            or span_lower in _TOOL_EXECUTION_EVENT_NAMES
        )
        if not matches_span:
            continue

        raw_tool = str(
            attrs.get("gen_ai.tool.name")
            or attrs.get("antigravity.tool.name")
            or attrs.get("tool.name")
            or ""
        ).strip()
        if not raw_tool:
            if span_lower.startswith("execute_tool "):
                raw_tool = span_name[len("execute_tool ") :].strip()
            elif span_lower.startswith("antigravity.tool."):
                suffix = span_name[len("antigravity.tool.") :].strip()
                if suffix and suffix.lower() != "execution":
                    raw_tool = suffix
        tool_name = sanitize_tool_name(raw_tool) or "unknown_tool"
        step_type = str(attrs.get("antigravity.step.type") or "").strip()[:96] or None
        category, mcp_server = classify_tool_name(tool_name, step_type)
        category, mcp_server = _resolve_otlp_mcp_override(attrs, res_attrs, category, mcp_server)
        err_code = _extract_otlp_error_code(attrs)

        st_code = sp.get("status_code")
        is_span_err = (
            st_code == 2
            or str(st_code or "").strip().upper() in ("2", "ERROR", "STATUS_CODE_ERROR")
        )
        raw_status = (
            attrs.get("antigravity.step.status")
            or attrs.get("gen_ai.tool.status")
            or attrs.get("status")
        )
        duration_ms = _extract_otlp_duration_ms(attrs)
        if duration_ms is None:
            start_ns = _safe_opt_int(sp.get("start_time_unix_nano"))
            end_ns = _safe_opt_int(sp.get("end_time_unix_nano"))
            if start_ns is not None and end_ns is not None and end_ns >= start_ns:
                duration_ms = (end_ns - start_ns) // 1_000_000

        arg_bytes = _safe_opt_int(
            attrs.get("gen_ai.tool.arg_bytes")
            if attrs.get("gen_ai.tool.arg_bytes") is not None
            else attrs.get("antigravity.arg_bytes")
        )
        result_bytes = _safe_opt_int(
            attrs.get("gen_ai.tool.result_bytes")
            if attrs.get("gen_ai.tool.result_bytes") is not None
            else attrs.get("antigravity.result_bytes")
        )
        result_est_tokens = _safe_opt_int(
            attrs.get("gen_ai.tool.result_est_tokens")
            if attrs.get("gen_ai.tool.result_est_tokens") is not None
            else attrs.get("antigravity.result_est_tokens")
        )
        if result_est_tokens is None and result_bytes is not None and result_bytes > 0:
            result_est_tokens = (result_bytes + 3) // 4

        trace_id = str(sp.get("trace_id") or "").strip().lower()[:64] or None
        event_ts = _unix_nano_to_iso(sp.get("end_time_unix_nano") or sp.get("start_time_unix_nano"))
        base_row = _build_otlp_base_row(
            res_attrs,
            attrs,
            event_ts=event_ts,
            trace_id=trace_id,
            hierarchy=hierarchy,
            auth_method=auth_method,
            header_repo=header_repo,
            header_project=header_project,
            header_conv=header_conv,
            header_wf=header_wf,
            header_client_version=header_client_version,
            header_programming_language=header_prog_lang,
            header_client_surface=header_surface,
        )
        raw_call_id = str(attrs.get("gen_ai.tool.call.id") or attrs.get("tool.call.id") or "").strip()
        if "__thought__" in raw_call_id:
            raw_call_id = raw_call_id.split("__thought__", 1)[0].strip()
        base_row.update({
            "event_kind": "tool_execution",
            "tool_call_id": raw_call_id[:128] or None,
            "tool_name": tool_name,
            "tool_category": category,
            "mcp_server": mcp_server,
            "step_type": step_type,
            "status": _normalize_step_status(
                raw_status, is_error=is_span_err or (not raw_status and bool(err_code))
            ),
            "error_code": err_code,
            "duration_ms": duration_ms,
            "arg_bytes": arg_bytes,
            "result_bytes": result_bytes,
            "result_est_tokens": result_est_tokens,
        })
        rows.append(base_row)
    return rows


def _extract_bearer_token(request: Request) -> str:
    auth_hdr = (request.headers.get("authorization") or "").strip()
    auth_lower = auth_hdr.lower()
    if auth_lower.startswith("bearer "):
        return auth_hdr[7:].strip()
    if auth_lower.startswith("dpop "):
        return auth_hdr[5:].strip()
    for alt in ("x-api-key", "x-goog-api-key", "api-key"):
        val = (request.headers.get(alt) or "").strip()
        if val:
            return val
    return ""


async def _authenticate_otel_request(request: Request) -> Tuple[Dict[str, str], str]:
    """Authenticate an incoming OTLP request via mTLS cert OR LiteLLM Virtual Key.

    Returns `(hierarchy_dict, auth_method)`. Raises HTTPException(401/403/503) fail-closed.
    """
    token = _extract_bearer_token(request)

    # 1. Try custom auth first (mTLS workstation cert or Zero-Exposure DPoP broker token)
    try:
        import custom_auth  # type: ignore[import-not-found]
    except Exception:
        custom_auth = None  # type: ignore[assignment]

    if custom_auth is not None:
        try:
            custom_auth_res = await custom_auth.user_api_key_auth(request, api_key=token)
            meta = getattr(custom_auth_res, "metadata", None) or {}
            hierarchy = {
                "org_id": str(meta.get("org_id", "org-default")),
                "bu_id": str(meta.get("bu_id", "bu-unassigned")),
                "team_id": str(
                    meta.get(
                        "team_id",
                        getattr(custom_auth_res, "team_id", "team-unassigned") or "team-unassigned",
                    )
                ),
                "user_id": str(
                    meta.get(
                        "user_id",
                        getattr(custom_auth_res, "user_id", "anonymous") or "anonymous",
                    )
                ),
                "user_email": str(meta.get("user_email", "unknown@corp.internal")),
            }
            return hierarchy, str(meta.get("auth_phase") or "mtls_cert")
        except ValueError:
            pass  # Delegate to standard LiteLLM virtual key auth
        except Exception as exc:
            code = int(getattr(exc, "code", 401) or 401)
            msg = str(getattr(exc, "message", None) or exc)
            raise HTTPException(status_code=code, detail=msg) from exc

    if not token:
        raise HTTPException(
            status_code=401,
            detail="Missing Authorization Bearer virtual key or workstation mTLS certificate.",
        )

    # 2. Check master key (ops probes / admin diagnostics)
    master_key = (os.getenv("LITELLM_MASTER_KEY") or "").strip()
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    if not master_key and proxy_server is not None:
        master_key = str(getattr(proxy_server, "master_key", "") or "").strip()
    if master_key and hmac.compare_digest(token, master_key):
        return {
            "org_id": "org-default",
            "bu_id": "bu-platform",
            "team_id": "team-system",
            "user_id": "system-master",
            "user_email": "ops-master@system.internal",
        }, "ops_probe"

    # 3. Validate LiteLLM Virtual Key via LiteLLM internal key lookup (route-agnostic)
    key_obj: Any = None
    if proxy_server is not None:
        prisma_client = getattr(proxy_server, "prisma_client", None)
        user_api_key_cache = getattr(proxy_server, "user_api_key_cache", None)
        proxy_logging_obj = getattr(proxy_server, "proxy_logging_obj", None)
        hashed = hashlib.sha256(token.encode("utf-8")).hexdigest()
        try:
            from litellm.proxy.auth.auth_checks import get_key_object  # type: ignore[import-not-found]

            sig = inspect.signature(get_key_object)
            call_kwargs: Dict[str, Any] = {
                "hashed_token": hashed,
                "prisma_client": prisma_client,
                "user_api_key_cache": user_api_key_cache,
                "parent_otel_span": None,
                "proxy_logging_obj": proxy_logging_obj,
            }
            filtered = {k: v for k, v in call_kwargs.items() if k in sig.parameters}
            key_obj = await get_key_object(**filtered)
        except HTTPException:
            raise
        except Exception as exc:
            logger.debug("Direct get_key_object lookup failed; trying user_api_key_auth fallback: %s", exc)
            key_obj = None

        if key_obj is None:
            # Fallback to LiteLLM's user_api_key_auth dependency if available
            try:
                from litellm.proxy.auth.user_api_key_auth import user_api_key_auth  # type: ignore[import-not-found]

                key_obj = await user_api_key_auth(request=request, api_key=token)
            except HTTPException:
                raise
            except Exception as exc:
                raise HTTPException(status_code=401, detail="Invalid or expired virtual API key.") from exc

    if key_obj is None:
        raise HTTPException(status_code=401, detail="Invalid or expired virtual API key.")

    # Check expiry if present on key_obj
    expires = getattr(key_obj, "expires", None)
    if expires is not None:
        exp_dt: Optional[dt.datetime] = None
        if isinstance(expires, dt.datetime):
            exp_dt = expires if expires.tzinfo else expires.replace(tzinfo=dt.timezone.utc)
        elif isinstance(expires, str) and expires.strip():
            try:
                parsed_exp = dt.datetime.fromisoformat(expires.strip().replace("Z", "+00:00"))
                exp_dt = parsed_exp if parsed_exp.tzinfo else parsed_exp.replace(tzinfo=dt.timezone.utc)
            except ValueError:
                exp_dt = None
        if exp_dt is not None and exp_dt <= dt.datetime.now(dt.timezone.utc):
            raise HTTPException(status_code=401, detail="Virtual API key has expired.")

    meta = getattr(key_obj, "metadata", None) or {}
    if isinstance(key_obj, dict):
        meta = key_obj.get("metadata") or {}
    auth_phase = str(meta.get("auth_phase") or meta.get("auth_method") or "virtual_key").strip().lower()

    # Respect live Phase 1 kill-switch (`agy:ops:settings.allow_phase1_static_keys`) fail-closed
    cb_mod = sys.modules.get("callbacks")
    hb = getattr(cb_mod, "hierarchical_budget", None) if cb_mod is not None else None
    redis_configured = bool(
        (hb is not None and getattr(hb, "_redis", None) is not None)
        or (custom_auth is not None and getattr(custom_auth, "_redis_client", None) is not None)
        or (os.getenv("REDIS_HOST") or "").strip()
    )

    if auth_phase == "phase1_portal" and redis_configured:
        try:
            r = await _resolve_shared_redis_client()
            raw_p1: Any = None
            if hasattr(r, "hget"):
                raw_p1 = await r.hget("agy:ops:settings", "allow_phase1_static_keys")
            elif hb is not None:
                ops_cfg = await hb._get_ops_settings()
                raw_p1 = ops_cfg.get("allow_phase1_static_keys")
            if isinstance(raw_p1, bytes):
                raw_p1 = raw_p1.decode("utf-8", errors="replace")
            if str(raw_p1 if raw_p1 is not None else "true").strip().lower() == "false":
                raise HTTPException(
                    status_code=403,
                    detail="Phase 1 static API keys are disabled by organization policy.",
                )
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("Redis Phase 1 policy lookup failed on /agy-otel/* (fail-closed): %s", exc)
            raise HTTPException(
                status_code=503,
                detail="Enterprise policy store is temporarily unavailable (fail-closed).",
            ) from exc

    hierarchy = {
        "org_id": str(meta.get("org_id", "org-default")),
        "bu_id": str(meta.get("bu_id", "bu-unassigned")),
        "team_id": str(meta.get("team_id", getattr(key_obj, "team_id", "team-unassigned") or "team-unassigned")),
        "user_id": str(meta.get("user_id", getattr(key_obj, "user_id", "anonymous") or "anonymous")),
        "user_email": str(meta.get("user_email", "unknown@corp.internal")),
    }

    # Enforce instant user revocation, active status, team_active, and cohort expiry fail-closed
    uid = hierarchy["user_id"]
    if uid and uid != "anonymous" and redis_configured:
        try:
            r = await _resolve_shared_redis_client()
            rev_raw = await r.get(f"agy:revoked:user:{uid}")
            if isinstance(rev_raw, bytes):
                rev_raw = rev_raw.decode("utf-8", errors="replace")
            if rev_raw is not None and str(rev_raw).strip().lower() not in ("", "0", "false"):
                raise HTTPException(
                    status_code=401,
                    detail="USER_REVOKED: This user account has been revoked.",
                )
            raw_user = await r.get(f"agy:user_id:{uid}")
            if isinstance(raw_user, bytes):
                raw_user = raw_user.decode("utf-8", errors="replace")
            user_rec: Optional[Dict[str, Any]] = None
            if isinstance(raw_user, str) and raw_user.strip():
                parsed_rec = json.loads(raw_user)
                if isinstance(parsed_rec, dict):
                    user_rec = parsed_rec
            elif isinstance(raw_user, dict):
                user_rec = raw_user
            if isinstance(user_rec, dict):
                u_status = str(user_rec.get("status") or user_rec.get("user_status") or "active").strip().lower()
                if u_status != "active" or user_rec.get("team_active") is False:
                    raise HTTPException(
                        status_code=403,
                        detail=f"USER_INACTIVE: User account status is '{u_status}'.",
                    )
                raw_exp = user_rec.get("cohort_expires_at")
                if raw_exp is not None and str(raw_exp).strip() != "":
                    parse_exp_fn = (
                        getattr(custom_auth, "_parse_cohort_expiry_epoch", None)
                        if custom_auth is not None
                        else None
                    ) or (
                        getattr(cb_mod, "_parse_cohort_expiry_epoch", None)
                        if cb_mod is not None
                        else None
                    )
                    parsed_exp = parse_exp_fn(raw_exp) if callable(parse_exp_fn) else None
                    if parsed_exp is None or time.time() > parsed_exp:
                        raise HTTPException(
                            status_code=403,
                            detail="COHORT_EXPIRED: Your cohort access period has expired.",
                        )
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("Redis user revocation/cohort check failed on /agy-otel/* (fail-closed): %s", exc)
            raise HTTPException(
                status_code=503,
                detail="Enterprise identity directory is temporarily unavailable (fail-closed).",
            ) from exc

    return hierarchy, (auth_phase or "virtual_key")


def resolve_bq_tool_usage_table() -> str:
    explicit = (os.getenv("BQ_TOOL_USAGE_TABLE") or "").strip()
    if explicit:
        return explicit
    finops = (os.getenv("BQ_FINOPS_TABLE") or "").strip()
    if finops and "." in finops:
        parts = finops.split(".")
        if len(parts) == 3:
            return f"{parts[0]}.{parts[1]}.tool_usage_events"
    return ""


def _relay_local_telemetry_batch_sync(
    *,
    finops_events: Optional[List[Dict[str, Any]]] = None,
    tool_usage_events: Optional[List[Dict[str, Any]]] = None,
    timeout_sec: float = 3.0,
) -> Tuple[int, int]:
    """Post a signed HMAC batch to `<CONTROL_PLANE_INTERNAL_URL>/api/v1/internal/telemetry/ingest`.

    Used ONLY as a local/non-BQ fallback when BigQuery tables are not configured.
    Non-fatal on failure; returns `(persisted_finops_count, persisted_tool_count)`.
    """
    base_url = (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip().rstrip("/")
    if not base_url:
        return 0, 0
    payload: Dict[str, Any] = {}
    finops_list = list(finops_events or [])[:MAX_RECORDS_PER_BATCH]
    tools_list = list(tool_usage_events or [])[:MAX_RECORDS_PER_BATCH]
    if finops_list:
        payload["finopsEvents"] = finops_list
    if tools_list:
        payload["toolUsageEvents"] = tools_list
    if not payload:
        return 0, 0

    relay_secret = _resolve_broker_relay_secret()
    if not relay_secret:
        logger.debug("Skipping local Control Plane telemetry relay: relay secret not configured")
        return 0, 0

    url = f"{base_url}/api/v1/internal/telemetry/ingest"
    headers = {
        "Content-Type": "application/json",
        RELAY_SECRET_HEADER: relay_secret,
    }
    try:
        eff_timeout = float(os.getenv("TELEMETRY_RELAY_TIMEOUT_SEC", str(timeout_sec)))
    except ValueError:
        eff_timeout = timeout_sec
    eff_timeout = max(0.5, min(10.0, eff_timeout))

    try:
        body_data: Any = None
        status_code = 0
        if httpx is not None:
            resp = httpx.post(url, json=payload, headers=headers, timeout=eff_timeout)
            status_code = int(getattr(resp, "status_code", 0) or 0)
            if 200 <= status_code < 300:
                try:
                    body_data = resp.json()
                except Exception:
                    body_data = None
        else:
            import urllib.request

            raw_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            req = urllib.request.Request(url, data=raw_bytes, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=eff_timeout) as resp:  # noqa: S310
                status_code = int(getattr(resp, "status", 200) or 200)
                if 200 <= status_code < 300:
                    raw_text = resp.read().decode("utf-8", errors="replace").strip()
                    if raw_text:
                        try:
                            body_data = json.loads(raw_text)
                        except Exception:
                            body_data = None
        if not (200 <= status_code < 300):
            logger.warning(
                "Non-fatal local Control Plane telemetry relay returned HTTP %s",
                status_code,
            )
            return 0, 0
        if isinstance(body_data, dict):
            persisted_finops = _safe_opt_int(body_data.get("persistedFinopsEvents"))
            persisted_tools = _safe_opt_int(body_data.get("persistedToolUsageEvents"))
            return (
                persisted_finops if persisted_finops is not None else len(finops_list),
                persisted_tools if persisted_tools is not None else len(tools_list),
            )
        return len(finops_list), len(tools_list)
    except Exception as exc:
        logger.warning("Non-fatal local Control Plane telemetry relay failed: %s", exc)
        return 0, 0


class OtlpToolIngestSink:
    """Streams parsed OTLP tool usage rows into BigQuery Plane A (`ag_finops.tool_usage_events`)."""

    def __init__(self, bq_client: Any = None, table_fqn: Optional[str] = None) -> None:
        self._explicit_table = table_fqn is not None
        self._table_fqn = (
            table_fqn if table_fqn is not None else resolve_bq_tool_usage_table()
        )
        self._bq_client = bq_client
        self._trace_client: Any = None

    def _effective_table(self) -> str:
        if self._explicit_table:
            return self._table_fqn
        return self._table_fqn or resolve_bq_tool_usage_table()

    def is_configured(self) -> bool:
        table = self._effective_table()
        if not table:
            return False
        return self._bq_client is not None or bigquery is not None

    def _get_bq_client(self) -> Any:
        if self._bq_client is not None:
            return self._bq_client
        table = self._effective_table()
        if bigquery is None or not table:
            return None
        self._bq_client = bigquery.Client()
        return self._bq_client

    def insert_rows_sync(self, rows: List[Dict[str, Any]]) -> int:
        if not rows:
            return 0
        table = self._effective_table()
        if table:
            client = self._get_bq_client()
            if not client:
                return 0
            errors = _bq_insert_rows_json(client, table, rows)
            if errors:
                logger.warning("BigQuery tool_usage_events insert errors: %s", errors[:3])
                return max(0, len(rows) - len(errors))
            return len(rows)
        # Local non-BQ fallback: ONLY when BQ_TOOL_USAGE_TABLE is unset and CONTROL_PLANE_INTERNAL_URL is set
        if (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip():
            _, persisted_tools = _relay_local_telemetry_batch_sync(tool_usage_events=rows)
            return persisted_tools
        return 0

    async def forward_traces_to_sidecar(
        self,
        raw_body: bytes,
        content_type: str,
        content_encoding: str,
    ) -> None:
        """Best-effort forward of Antigravity OTLP traces to local Cloud Run OTel sidecar."""
        if httpx is None or not raw_body:
            return
        sidecar_url = (
            os.getenv("OTEL_LOCAL_TRACES_ENDPOINT") or "http://127.0.0.1:4318/v1/traces"
        ).strip()
        if not sidecar_url:
            return
        headers = {"Content-Type": content_type or "application/x-protobuf"}
        if content_encoding:
            headers["Content-Encoding"] = content_encoding
        try:
            if self._trace_client is None or getattr(self._trace_client, "is_closed", False):
                self._trace_client = httpx.AsyncClient(timeout=3.0)
            await self._trace_client.post(sidecar_url, content=raw_body, headers=headers)
        except Exception as exc:
            logger.debug("Best-effort OTLP trace forward skipped: %s", exc)

    async def aclose(self) -> None:
        client = self._trace_client
        self._trace_client = None
        if client is not None and not getattr(client, "is_closed", False):
            aclose_fn = getattr(client, "aclose", None)
            if callable(aclose_fn):
                try:
                    await aclose_fn()
                except Exception:
                    pass


if "default_sink" not in _OTEL_SHARED_STATE:
    _OTEL_SHARED_STATE["default_sink"] = OtlpToolIngestSink()
_default_sink: OtlpToolIngestSink = _OTEL_SHARED_STATE["default_sink"]
_routes_registered = False
_trace_bg_tasks: Set[asyncio.Task[Any]] = _OTEL_SHARED_STATE.setdefault("trace_bg_tasks", set())
_TRACE_FORWARD_STATS: Dict[str, int] = _OTEL_SHARED_STATE.setdefault(
    "trace_forward_stats", {"enqueued": 0, "dropped": 0}
)
_LOOP_SEMAPHORES: Dict[str, Tuple[asyncio.AbstractEventLoop, asyncio.Semaphore]] = (
    _OTEL_SHARED_STATE.setdefault("loop_semaphores", {})
)
_RATE_COUNTERS: Dict[str, Any] = _OTEL_SHARED_STATE.setdefault("rate_counters", {})
_trace_forward_sem: Optional[Tuple[asyncio.AbstractEventLoop, asyncio.Semaphore]] = None
_otel_concurrency_sem: Optional[Tuple[asyncio.AbstractEventLoop, asyncio.Semaphore]] = None
_broker_concurrency_sem: Optional[Tuple[asyncio.AbstractEventLoop, asyncio.Semaphore]] = None
_otel_rate_counter: Optional[Any] = None
_broker_rate_counter: Optional[Any] = None
OTEL_INGEST_RATE_LIMIT_PER_MIN = int(os.getenv("OTEL_INGEST_RATE_LIMIT_PER_MIN", "600"))
OTEL_INGEST_MAX_CONCURRENCY = max(1, int(os.getenv("OTEL_INGEST_MAX_CONCURRENCY", "64")))
TRACE_FORWARD_MAX_CONCURRENCY = max(1, int(os.getenv("TRACE_FORWARD_MAX_CONCURRENCY", "32")))
TRACE_FORWARD_MAX_PENDING = max(1, int(os.getenv("TRACE_FORWARD_MAX_PENDING", "64")))
BROKER_RELAY_RATE_LIMIT_PER_MIN = int(os.getenv("BROKER_RELAY_RATE_LIMIT_PER_MIN", "600"))
BROKER_TOKEN_RATE_LIMIT_PER_MIN = int(os.getenv("BROKER_TOKEN_RATE_LIMIT_PER_MIN", "3000"))
BROKER_ENROLL_RATE_LIMIT_PER_MIN = int(os.getenv("BROKER_ENROLL_RATE_LIMIT_PER_MIN", "1800"))
BROKER_USAGE_RATE_LIMIT_PER_MIN = int(os.getenv("BROKER_USAGE_RATE_LIMIT_PER_MIN", "1200"))
BROKER_RELAY_MAX_CONCURRENCY = max(1, int(os.getenv("BROKER_RELAY_MAX_CONCURRENCY", "64")))


def get_trace_forward_dropped_count() -> int:
    """Return total OTLP trace batches dropped/rejected because the forward queue was full."""
    return int(_TRACE_FORWARD_STATS.get("dropped", 0))


def _get_trace_forward_queue(max_pending: int) -> asyncio.Queue[Tuple[Any, bytes, str, str]]:
    """Return the process-shared, event-loop-scoped bounded OTLP trace forwarding queue."""
    loop = asyncio.get_running_loop()
    cap = max(1, int(max_pending))
    cur = _OTEL_SHARED_STATE.get("trace_forward_queue")
    if cur is not None and cur[0] is loop and (cur[1] == cap or not cur[2].empty()):
        return cur[2]
    q: asyncio.Queue[Tuple[Any, bytes, str, str]] = asyncio.Queue(maxsize=cap)
    _OTEL_SHARED_STATE["trace_forward_queue"] = (loop, cap, q)
    return q


def _get_loop_semaphore(
    slot_name: str,
    limit: int,
) -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    cur = _LOOP_SEMAPHORES.get(slot_name)
    if cur is None or cur[0] is not loop:
        sem = asyncio.Semaphore(max(1, limit))
        _LOOP_SEMAPHORES[slot_name] = (loop, sem)
        globals()[slot_name] = (loop, sem)
        return sem
    globals()[slot_name] = cur
    return cur[1]


def _check_content_length_bound(request: Any, max_bytes: int, label: str) -> None:
    headers = getattr(request, "headers", None) or {}
    cl_raw = None
    for k, v in headers.items():
        if str(k).strip().lower() == "content-length":
            cl_raw = str(v).strip()
            break
    if cl_raw:
        try:
            if int(cl_raw) > max_bytes:
                raise HTTPException(
                    status_code=413,
                    detail=f"{label} payload exceeds {max_bytes} bytes limit.",
                )
        except ValueError:
            pass


async def _enforce_endpoint_rate_limit(
    request: Any,
    *,
    bucket_prefix: str,
    limit_per_min: int,
    counter_slot: str,
) -> None:
    if limit_per_min <= 0:
        return
    counter = globals().get(counter_slot)
    if counter is None:
        counter = _RATE_COUNTERS.get(counter_slot)
        if counter is None:
            counter = RelayRateCounter(key_prefix="agy:rl:relay")
            _RATE_COUNTERS[counter_slot] = counter
    caller = _relay_caller_key(request)
    count, wait_sec = await counter.count(f"{bucket_prefix}:{caller}", 60, add=True)
    if count > limit_per_min:
        raise HTTPException(
            status_code=429,
            detail=f"Too many requests from this address. Try again in {wait_sec} seconds.",
            headers={"Retry-After": str(wait_sec)},
        )


def build_otel_router(
    *,
    auth_fn: Any = None,
    sink: Optional[OtlpToolIngestSink] = None,
) -> APIRouter:
    """Create the FastAPI router serving `/agy-otel/v1/logs` and `/agy-otel/v1/traces`."""
    router = APIRouter(prefix="/agy-otel", tags=["Antigravity OTLP Telemetry"])
    active_auth = auth_fn or _authenticate_otel_request
    active_sink = sink or _default_sink

    @router.post("/v1/logs")
    async def ingest_otlp_logs(request: Request) -> Any:
        await _enforce_endpoint_rate_limit(
            request,
            bucket_prefix="otel",
            limit_per_min=OTEL_INGEST_RATE_LIMIT_PER_MIN,
            counter_slot="_otel_rate_counter",
        )
        sem = _get_loop_semaphore("_otel_concurrency_sem", OTEL_INGEST_MAX_CONCURRENCY)
        async with sem:
            hierarchy, auth_method = await active_auth(request)
            _check_content_length_bound(request, MAX_OTLP_BODY_BYTES, "OTLP")
            raw_body = await _read_relay_body(request, MAX_OTLP_BODY_BYTES)
            if raw_body is None:
                raise HTTPException(
                    status_code=413,
                    detail=f"OTLP payload exceeds {MAX_OTLP_BODY_BYTES} bytes limit.",
                )
            ct = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
            records, truncated_count = parse_otlp_logs_payload_with_stats(
                raw_body,
                request.headers.get("content-type", ""),
                request.headers.get("content-encoding", ""),
            )
            header_attribution = extract_attribution_from_headers(request.headers)
            rows = build_tool_rows_from_otlp_records(
                records,
                hierarchy=hierarchy,
                auth_method=auth_method,
                attribution=header_attribution,
            )
            accepted = 0
            bq_rejected = 0
            if rows:
                sink_configured = (
                    active_sink.is_configured()
                    if callable(getattr(active_sink, "is_configured", None))
                    else True
                )
                try:
                    accepted = await _run_in_bq_executor(
                        lambda: active_sink.insert_rows_sync(rows)
                    )
                except Exception as exc:
                    logger.warning("BigQuery insert failed on /agy-otel/v1/logs: %s", exc)
                    raise HTTPException(
                        status_code=503,
                        detail="BigQuery telemetry sink unavailable; please retry OTLP log batch.",
                    ) from exc
                if sink_configured and accepted == 0:
                    raise HTTPException(
                        status_code=503,
                        detail="BigQuery telemetry sink rejected all OTLP log rows; please retry.",
                    )
                if sink_configured:
                    bq_rejected = max(0, len(rows) - accepted)

            total_rejected = truncated_count + bq_rejected
            partial_success: Dict[str, Any] = {}
            if total_rejected > 0:
                partial_success = {
                    "rejectedLogRecords": total_rejected,
                    "errorMessage": (
                        f"{truncated_count} record(s) exceeded per-batch limit ({MAX_RECORDS_PER_BATCH})"
                        if truncated_count > 0 and bq_rejected == 0
                        else f"{total_rejected} log record(s) were not persisted"
                    ),
                }
            if ct == "application/x-protobuf" and Response is not None:
                resp_headers = {
                    "X-AGY-OTLP-Accepted": str(len(rows)),
                    "X-AGY-OTLP-Persisted": str(accepted),
                }
                resp_bytes = b""
                if total_rejected > 0:
                    resp_headers["X-AGY-OTLP-Rejected"] = str(total_rejected)
                    resp_bytes = _encode_otlp_logs_partial_success_proto(
                        total_rejected,
                        str(partial_success.get("errorMessage") or ""),
                    )
                return Response(
                    content=resp_bytes,
                    status_code=200,
                    media_type="application/x-protobuf",
                    headers=resp_headers,
                )
            return {
                "partialSuccess": partial_success,
                "acceptedRecords": len(rows),
                "persistedRows": accepted,
            }

    @router.post("/v1/metrics")
    async def ingest_otlp_metrics(request: Request) -> Any:
        await _enforce_endpoint_rate_limit(
            request,
            bucket_prefix="otel",
            limit_per_min=OTEL_INGEST_RATE_LIMIT_PER_MIN,
            counter_slot="_otel_rate_counter",
        )
        sem = _get_loop_semaphore("_otel_concurrency_sem", OTEL_INGEST_MAX_CONCURRENCY)
        async with sem:
            hierarchy, auth_method = await active_auth(request)
            _check_content_length_bound(request, MAX_OTLP_BODY_BYTES, "OTLP")
            raw_body = await _read_relay_body(request, MAX_OTLP_BODY_BYTES)
            if raw_body is None:
                raise HTTPException(
                    status_code=413,
                    detail=f"OTLP payload exceeds {MAX_OTLP_BODY_BYTES} bytes limit.",
                )
            ct = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
            datapoints = parse_otlp_metrics_payload(
                raw_body,
                request.headers.get("content-type", ""),
                request.headers.get("content-encoding", ""),
            )
            header_attribution = extract_attribution_from_headers(request.headers)
            rows = build_tool_rows_from_otlp_metrics(
                datapoints,
                hierarchy=hierarchy,
                auth_method=auth_method,
                attribution=header_attribution,
            )
            if rows:
                sink_configured = (
                    active_sink.is_configured()
                    if callable(getattr(active_sink, "is_configured", None))
                    else True
                )
                try:
                    accepted = await _run_in_bq_executor(
                        lambda: active_sink.insert_rows_sync(rows)
                    )
                except Exception as exc:
                    logger.warning("BigQuery insert failed on /agy-otel/v1/metrics: %s", exc)
                    raise HTTPException(
                        status_code=503,
                        detail="BigQuery telemetry sink unavailable; please retry OTLP metrics batch.",
                    ) from exc
                if sink_configured and accepted == 0:
                    raise HTTPException(
                        status_code=503,
                        detail="BigQuery telemetry sink rejected all OTLP metrics rows; please retry.",
                    )
            if ct == "application/x-protobuf" and Response is not None:
                return Response(content=b"", status_code=200, media_type="application/x-protobuf")
            return {}

    @router.post("/v1/traces")
    async def ingest_otlp_traces(request: Request) -> Any:
        await _enforce_endpoint_rate_limit(
            request,
            bucket_prefix="otel",
            limit_per_min=OTEL_INGEST_RATE_LIMIT_PER_MIN,
            counter_slot="_otel_rate_counter",
        )
        sem = _get_loop_semaphore("_otel_concurrency_sem", OTEL_INGEST_MAX_CONCURRENCY)
        async with sem:
            hierarchy, auth_method = await active_auth(request)
            _check_content_length_bound(request, MAX_OTLP_BODY_BYTES, "OTLP")
            raw_body = await _read_relay_body(request, MAX_OTLP_BODY_BYTES)
            if raw_body is None:
                raise HTTPException(
                    status_code=413,
                    detail=f"OTLP payload exceeds {MAX_OTLP_BODY_BYTES} bytes limit.",
                )
            ct = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
            content_type_hdr = request.headers.get("content-type", "")
            content_encoding_hdr = request.headers.get("content-encoding", "")
            decompressed_body = _decompress_and_bound(raw_body, content_encoding_hdr)
            spans, parsed_json, parsed_proto, _is_proto = _parse_otlp_traces_payload_full(
                decompressed_body, content_type_hdr, ""
            )
            auth_user_id = (
                str(hierarchy.get("user_id") or "").strip()
                if isinstance(hierarchy, Mapping)
                else ""
            )

            # Never forward raw unsanitized trace bytes (GW-14): sanitize before queueing.
            forward_body = b""
            forward_ct = "application/json"
            forward_ce = ""
            if parsed_json is not None:
                forward_body = sanitize_otlp_traces_json(parsed_json, user_id=auth_user_id or None)
                forward_ct = "application/json"
            elif parsed_proto is not None:
                forward_body = sanitize_otlp_traces_proto(parsed_proto, user_id=auth_user_id or None)
                forward_ct = "application/x-protobuf"
            elif decompressed_body:
                raise HTTPException(
                    status_code=415,
                    detail="Unsupported OTLP traces payload; cannot forward without sanitization.",
                )

            if spans:
                header_attribution = extract_attribution_from_headers(request.headers)
                span_rows = build_tool_rows_from_otlp_spans(
                    spans,
                    hierarchy=hierarchy,
                    auth_method=auth_method,
                    attribution=header_attribution,
                )
                if span_rows:
                    sink_configured = (
                        active_sink.is_configured()
                        if callable(getattr(active_sink, "is_configured", None))
                        else True
                    )
                    try:
                        accepted = await _run_in_bq_executor(
                            lambda: active_sink.insert_rows_sync(span_rows)
                        )
                    except Exception as exc:
                        logger.warning("BigQuery insert failed on /agy-otel/v1/traces: %s", exc)
                        raise HTTPException(
                            status_code=503,
                            detail="BigQuery telemetry sink unavailable; please retry OTLP traces batch.",
                        ) from exc
                    if sink_configured and accepted == 0:
                        raise HTTPException(
                            status_code=503,
                            detail="BigQuery telemetry sink rejected all OTLP trace rows; please retry.",
                        )

            if forward_body:
                max_pending = max(1, int(TRACE_FORWARD_MAX_PENDING))
                fwd_queue = _get_trace_forward_queue(max_pending)
                if len(_trace_bg_tasks) >= max_pending or fwd_queue.full():
                    _TRACE_FORWARD_STATS["dropped"] = int(_TRACE_FORWARD_STATS.get("dropped", 0)) + 1
                    _log_structured(
                        "WARNING",
                        "OTLP trace forwarding queue full; rejecting batch",
                        event="otel_trace_forward_dropped",
                        http_status=503,
                        pending=len(_trace_bg_tasks),
                        max_pending=max_pending,
                        dropped_total=_TRACE_FORWARD_STATS["dropped"],
                    )
                    raise HTTPException(
                        status_code=503,
                        detail="OTLP trace forwarding queue is full; please retry.",
                        headers={"Retry-After": "1"},
                    )
                try:
                    fwd_queue.put_nowait((active_sink, forward_body, forward_ct, forward_ce))
                except asyncio.QueueFull as exc:
                    _TRACE_FORWARD_STATS["dropped"] = int(_TRACE_FORWARD_STATS.get("dropped", 0)) + 1
                    raise HTTPException(
                        status_code=503,
                        detail="OTLP trace forwarding queue is full; please retry.",
                        headers={"Retry-After": "1"},
                    ) from exc
                _TRACE_FORWARD_STATS["enqueued"] = int(_TRACE_FORWARD_STATS.get("enqueued", 0)) + 1
                fwd_sem = _get_loop_semaphore("_trace_forward_sem", TRACE_FORWARD_MAX_CONCURRENCY)

                async def _bounded_forward() -> None:
                    popped = False
                    try:
                        async with fwd_sem:
                            try:
                                item_sink, item_body, item_ct, item_ce = fwd_queue.get_nowait()
                                popped = True
                            except asyncio.QueueEmpty:
                                return
                            try:
                                await item_sink.forward_traces_to_sidecar(
                                    item_body, item_ct, item_ce
                                )
                            finally:
                                fwd_queue.task_done()
                    except asyncio.CancelledError:
                        if not popped:
                            try:
                                fwd_queue.get_nowait()
                                fwd_queue.task_done()
                            except asyncio.QueueEmpty:
                                pass
                        raise
                    except Exception as exc:
                        logger.debug("Bounded OTLP trace forward task failed: %s", exc)

                try:
                    task = asyncio.create_task(_bounded_forward(), name="agy-otel-trace-forward")
                except BaseException:
                    try:
                        fwd_queue.get_nowait()
                        fwd_queue.task_done()
                    except asyncio.QueueEmpty:
                        pass
                    raise
                _trace_bg_tasks.add(task)
                task.add_done_callback(_trace_bg_tasks.discard)
            if ct == "application/x-protobuf" and Response is not None:
                return Response(content=b"", status_code=200, media_type="application/x-protobuf")
            return {"partialSuccess": {}}

    return router


MAX_BROKER_RELAY_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB cap for relayed broker requests
MAX_BROKER_RELAY_DOWNLOAD_BYTES = 100 * 1024 * 1024  # 100 MiB cap for relayed binary/package downloads
BROKER_RELAY_DOWNLOAD_TIMEOUT_SEC = 120.0
BROKER_ID_TOKEN_TTL_SEC = 45 * 60  # 45 minutes cache for GCE metadata Cloud Run ID tokens
GCE_METADATA_IDENTITY_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity"
)
GCE_METADATA_EMAIL_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email"
)
GCE_METADATA_TOKEN_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"
)
BROKER_SIGNED_JWT_TTL_SEC = 12 * 60  # 12 minutes cache for 15-min signed SA JWTs (Cloud Run IAP)
_BROKER_BINARY_OS_RE = re.compile(r"\A(?:darwin|linux|windows)\Z")
_BROKER_BINARY_ARCH_RE = re.compile(r"\A(?:amd64|arm64)\Z")
_BROKER_PACKAGE_FORMAT_RE = re.compile(r"\A[a-z0-9-]{1,64}\Z")
BROKER_METADATA_TIMEOUT_SEC = 5.0
_SAFE_RELAY_RESPONSE_HEADERS = (
    "cache-control",
    "content-disposition",
    "content-length",
    "etag",
    "location",
    "retry-after",
    "vary",
    "www-authenticate",
    "x-agy-min-client-version",
    "x-content-type-options",
)
# Authenticated Gateway->Control Plane relay header (prevents X-AGY-Broker-Relay spoofing)
RELAY_SECRET_HEADER = "X-AGY-Relay-Secret"
# The relay signs in to the Control Plane with its own credential in `Authorization`, so a caller's
# bearer token travels in this header instead. The Control Plane checks it like any other token.
RELAYED_BEARER_HEADER = "X-AGY-Relayed-Bearer"
# One-run token of the evaluation runner. The Control Plane checks it; the Gateway only passes it on.
EVAL_RUN_TOKEN_HEADER = "X-AGY-Eval-Run-Token"
_EVAL_RUN_TOKEN_RE = re.compile(r"\A[A-Za-z0-9_-]{32,128}\Z")
_BEARER_VALUE_RE = re.compile(r"\A[\x21-\x7e]{1,8192}\Z")


def _resolve_broker_relay_secret() -> str:
    """Resolve shared relay secret from AGY_BROKER_RELAY_SECRET or deterministic HMAC of LITELLM_MASTER_KEY."""
    explicit = (os.getenv("AGY_BROKER_RELAY_SECRET") or "").strip()
    if explicit and not re.match(r"(?i)^placeholder[-_]", explicit):
        return explicit
    master_key = _get_expected_master_key()
    if not master_key or re.match(r"(?i)^placeholder[-_]", master_key):
        return ""
    return hmac.new(
        master_key.encode("utf-8"),
        b"agy-broker-relay-v1",
        hashlib.sha256,
    ).hexdigest()


def _extract_relay_forwarded_for(request: Any, req_headers: Mapping[str, str]) -> str:
    """Extract validated caller IP to forward to Control Plane via X-Forwarded-For."""
    try:
        import custom_auth  # type: ignore[import-not-found]

        caller_ip = custom_auth._extract_caller_ip(request, req_headers)
        if caller_ip is not None:
            return str(caller_ip)
    except Exception:
        pass
    getlist = getattr(req_headers, "getlist", None) if req_headers else None
    if callable(getlist):
        xff_parts = [str(v).strip() for v in getlist("x-forwarded-for") if str(v or "").strip()]
        raw_xff = ", ".join(xff_parts)
    else:
        raw_xff = ", ".join(
            str(v).strip()
            for k, v in (req_headers or {}).items()
            if str(k).strip().lower() == "x-forwarded-for" and str(v or "").strip()
        )
    if raw_xff:
        candidates: List[str] = []
        for tok in raw_xff.split(","):
            cleaned = tok.strip().strip('"').strip("'")
            if cleaned.startswith("[") and "]" in cleaned:
                cleaned = cleaned[1 : cleaned.index("]")]
            elif cleaned.count(":") == 1 and cleaned.rsplit(":", 1)[1].isdigit():
                cleaned = cleaned.rsplit(":", 1)[0]
            try:
                ip = ipaddress.ip_address(cleaned)
                if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
                    ip = ip.ipv4_mapped
                candidates.append(str(ip))
            except ValueError:
                continue
        if candidates:
            try:
                hops = min(10, max(1, int(os.getenv("TRUSTED_PROXY_HOPS", "1") or "1")))
            except ValueError:
                hops = 1
            return candidates[max(0, len(candidates) - hops)]
    return ""


def _extract_query_string(request: Any) -> str:
    """Extract raw URL-encoded query string from FastAPI Request or test double."""
    qparams = getattr(request, "query_params", None)
    if qparams is not None:
        if isinstance(qparams, str):
            return qparams.lstrip("?")
        multi_items = getattr(qparams, "multi_items", None)
        if callable(multi_items):
            items = list(multi_items())
            return urlencode(items) if items else ""
        if isinstance(qparams, Mapping):
            return urlencode(list(qparams.items())) if qparams else ""
        text = str(qparams).lstrip("?")
        if text:
            return text
    raw_url = getattr(request, "url", None)
    if raw_url is not None:
        url_query = getattr(raw_url, "query", None)
        if isinstance(url_query, str) and url_query:
            return url_query.lstrip("?")
        raw_str = str(raw_url)
        if "?" in raw_str:
            return urlparse(raw_str).query
    return ""


def _extract_broker_access_token(req_headers: Mapping[str, str]) -> Optional[str]:
    """Extract raw `agy_bt_...` token from inbound Authorization (Bearer/DPoP) or X-AGY-Broker-Access-Token."""
    auth_val = (req_headers.get("authorization") or "").strip()
    if auth_val:
        parts = auth_val.split(None, 1)
        if len(parts) == 2 and parts[0].lower() in ("bearer", "dpop"):
            candidate = parts[1].strip()
            if (
                candidate.startswith("agy_bt_")
                and len(candidate) > len("agy_bt_")
                and not any(ch.isspace() for ch in candidate)
            ):
                return candidate
    direct_tok = (req_headers.get("x-agy-broker-access-token") or "").strip()
    if (
        direct_tok.startswith("agy_bt_")
        and len(direct_tok) > len("agy_bt_")
        and not any(ch.isspace() for ch in direct_tok)
    ):
        return direct_tok
    return None


def _extract_caller_bearer(headers: Any) -> str:
    """Return the caller's `Authorization: Bearer` token, or an empty string when there is none."""
    raw = ""
    for name, value in (headers.items() if headers is not None else ()):
        if str(name).strip().lower() == "authorization":
            raw = str(value).strip()
            break
    scheme, _, token = raw.partition(" ")
    token = token.strip()
    if scheme.lower() != "bearer" or not _BEARER_VALUE_RE.match(token):
        return ""
    return token


async def _read_relay_body(request: Any, limit: int) -> Optional[bytes]:
    """Read a request body, stopping at `limit` bytes. Returns None when the body is larger."""
    stream_fn = getattr(request, "stream", None)
    if callable(stream_fn):
        received = bytearray()
        async for chunk in stream_fn():
            received.extend(chunk)
            if len(received) > limit:
                return None
        return bytes(received)
    body_fn = getattr(request, "body", None)
    raw_body = await body_fn() if callable(body_fn) else b""
    return raw_body if len(raw_body) <= limit else None


def _relay_response_headers(
    upstream_headers: Mapping[str, str],
    allowed: Iterable[str] = _SAFE_RELAY_RESPONSE_HEADERS,
) -> Dict[str, str]:
    """Copy the response headers a caller may see.

    The HTTP client has already unpacked a compressed body, so the upstream length no longer
    matches it and must not be repeated.
    """
    unpacked = upstream_headers.get("content-encoding", "identity").lower() not in ("", "identity")
    return {
        name: upstream_headers[name]
        for name in allowed
        if upstream_headers.get(name) and not (unpacked and name == "content-length")
    }


_ASCII_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_TEAM_ID_HEADER_RE = re.compile(r"[A-Za-z0-9._:-]{1,64}")


def _extract_raw_team_id_header(req_headers_raw: Any) -> Optional[str]:
    """Return the first non-empty raw `X-AGY-Team-Id` value without stripping control chars."""
    if not req_headers_raw:
        return None
    candidates: List[str] = []
    getlist = getattr(req_headers_raw, "getlist", None)
    if callable(getlist):
        for val in getlist("x-agy-team-id"):
            if val is not None:
                candidates.append(str(val))
    if not candidates:
        items_fn = getattr(req_headers_raw, "items", None)
        if callable(items_fn):
            for k, v in items_fn():
                if str(k).strip().lower() == "x-agy-team-id" and v is not None:
                    candidates.append(str(v))
    for raw_val in candidates:
        if raw_val.strip(" "):
            return raw_val
    return None


class BrokerRelayProxy:
    """Allowlisted IAP / Cloud Run IAM relay for public `/agy-broker/*` setup and token routes."""

    def __init__(
        self,
        *,
        http_client: Any = None,
        base_url: Optional[str] = None,
        iam_audience: Optional[str] = None,
    ) -> None:
        self._http_client = http_client
        self._base_url = base_url
        self._iam_audience = iam_audience
        self._id_token_cache: Dict[str, Tuple[float, str]] = {}
        self._token_lock: Optional[Tuple[asyncio.AbstractEventLoop, asyncio.Lock]] = None

    def _get_token_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if self._token_lock is None or self._token_lock[0] is not loop:
            lock = asyncio.Lock()
            self._token_lock = (loop, lock)
            return lock
        return self._token_lock[1]

    async def aclose(self) -> None:
        client = self._http_client
        self._http_client = None
        if client is not None and not getattr(client, "is_closed", False):
            aclose_fn = getattr(client, "aclose", None)
            if callable(aclose_fn):
                try:
                    await aclose_fn()
                except Exception:
                    pass

    def _get_http_client(self) -> Any:
        if self._http_client is not None and not getattr(self._http_client, "is_closed", False):
            return self._http_client
        if httpx is None:
            raise HTTPException(
                status_code=503,
                detail="HTTP client unavailable for Control Plane broker relay.",
            )
        self._http_client = httpx.AsyncClient(timeout=60.0, follow_redirects=False)
        return self._http_client

    @staticmethod
    def _metadata_request_kwargs(client: Any) -> Dict[str, Any]:
        kwargs: Dict[str, Any] = {}
        try:
            sig = inspect.signature(client.request)
            if "timeout" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            ):
                kwargs["timeout"] = BROKER_METADATA_TIMEOUT_SEC
        except (TypeError, ValueError):
            pass
        return kwargs

    async def get_id_token(self, audience: str, *, force_refresh: bool = False) -> str:
        """Fetch and cache (45m TTL) a GCE metadata ID token for Cloud Run IAM upstream auth."""
        now_mono = time.monotonic()
        if not force_refresh:
            cached = self._id_token_cache.get(audience)
            if cached is not None and (now_mono - cached[0]) < BROKER_ID_TOKEN_TTL_SEC:
                return cached[1]

        async with self._get_token_lock():
            now_mono = time.monotonic()
            if not force_refresh:
                cached = self._id_token_cache.get(audience)
                if cached is not None and (now_mono - cached[0]) < BROKER_ID_TOKEN_TTL_SEC:
                    return cached[1]

            client = self._get_http_client()
            meta_url = f"{GCE_METADATA_IDENTITY_URL}?audience={quote(audience, safe='')}&format=full"
            extra_kw = self._metadata_request_kwargs(client)
            try:
                resp = await client.request(
                    "GET",
                    meta_url,
                    headers={"Metadata-Flavor": "Google"},
                    **extra_kw,
                )
            except Exception as exc:
                logger.warning("Failed to fetch GCE metadata ID token for broker relay: %s", exc)
                raise HTTPException(
                    status_code=502,
                    detail="Failed to obtain upstream Control Plane IAM ID token.",
                ) from exc

            status_code = int(getattr(resp, "status_code", 0) or 0)
            raw_content = getattr(resp, "content", None)
            if isinstance(raw_content, (bytes, bytearray)):
                token_text = raw_content.decode("utf-8", errors="replace").strip()
            else:
                token_text = str(getattr(resp, "text", "") or "").strip()

            if status_code != 200 or not token_text:
                raise HTTPException(
                    status_code=502,
                    detail=f"Metadata server returned HTTP {status_code} while minting IAM ID token.",
                )

            self._id_token_cache[audience] = (now_mono, token_text)
            return token_text

    async def get_signed_iap_jwt(self, base_url: str, *, force_refresh: bool = False) -> str:
        """Mint and cache (12m TTL) a self-signed SA JWT (`aud=<url>/*`) accepted by Cloud Run IAP."""
        aud = f"{base_url.rstrip('/')}/*"
        cache_key = f"signed_jwt:{aud}"
        now_mono = time.monotonic()
        if not force_refresh:
            cached = self._id_token_cache.get(cache_key)
            if cached is not None and (now_mono - cached[0]) < BROKER_SIGNED_JWT_TTL_SEC:
                return cached[1]

        async with self._get_token_lock():
            now_mono = time.monotonic()
            if not force_refresh:
                cached = self._id_token_cache.get(cache_key)
                if cached is not None and (now_mono - cached[0]) < BROKER_SIGNED_JWT_TTL_SEC:
                    return cached[1]

            client = self._get_http_client()
            extra_kw = self._metadata_request_kwargs(client)
            try:
                email_resp = await client.request(
                    "GET", GCE_METADATA_EMAIL_URL, headers={"Metadata-Flavor": "Google"}, **extra_kw
                )
                tok_resp = await client.request(
                    "GET", GCE_METADATA_TOKEN_URL, headers={"Metadata-Flavor": "Google"}, **extra_kw
                )
                sa_email = (
                    email_resp.content.decode("utf-8", errors="replace").strip()
                    if isinstance(getattr(email_resp, "content", None), (bytes, bytearray))
                    else str(getattr(email_resp, "text", "") or "").strip()
                )
                tok_raw = (
                    tok_resp.content.decode("utf-8", errors="replace")
                    if isinstance(getattr(tok_resp, "content", None), (bytes, bytearray))
                    else str(getattr(tok_resp, "text", "") or "")
                )
                access_token = json.loads(tok_raw).get("access_token", "")
                if not sa_email or not access_token:
                    raise RuntimeError("Missing SA email or metadata access_token")

                now_s = int(time.time())
                claim = json.dumps({
                    "iss": sa_email,
                    "sub": sa_email,
                    "aud": aud,
                    "iat": now_s,
                    "exp": now_s + 900,
                })
                sign_url = (
                    f"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/"
                    f"{quote(sa_email, safe='')}:signJwt"
                )
                sign_resp = await client.request(
                    "POST",
                    sign_url,
                    headers={
                        "Authorization": f"Bearer {access_token}",
                        "Content-Type": "application/json",
                    },
                    content=json.dumps({"payload": claim}).encode("utf-8"),
                    **extra_kw,
                )
                sign_raw = (
                    sign_resp.content.decode("utf-8", errors="replace")
                    if isinstance(getattr(sign_resp, "content", None), (bytes, bytearray))
                    else str(getattr(sign_resp, "text", "") or "")
                )
                signed_jwt = str(json.loads(sign_raw).get("signedJwt") or "").strip()
                if int(getattr(sign_resp, "status_code", 0) or 0) != 200 or not signed_jwt:
                    raise RuntimeError(f"signJwt HTTP {getattr(sign_resp, 'status_code', 0)}: {sign_raw[:200]}")
            except Exception as exc:
                logger.warning("Failed to mint Cloud Run IAP signed SA JWT for broker relay: %s", exc)
                raise HTTPException(
                    status_code=502,
                    detail="Failed to mint upstream Control Plane IAP JWT.",
                ) from exc

            self._id_token_cache[cache_key] = (now_mono, signed_jwt)
            return signed_jwt

    async def _attach_upstream_auth(
        self,
        upstream_headers: Dict[str, str],
        *,
        base_url: str,
        iam_audience: str,
        use_iap_signed_jwt: bool,
        forward_broker_token: bool,
        broker_token: Optional[str],
        req_headers: Mapping[str, str],
        force_refresh: bool = False,
    ) -> bool:
        """Attach Control Plane upstream auth header. Returns True if Gateway IAM/IAP token was used."""
        if use_iap_signed_jwt:
            sig = inspect.signature(self.get_signed_iap_jwt)
            if "force_refresh" in sig.parameters:
                signed_jwt = await self.get_signed_iap_jwt(base_url, force_refresh=force_refresh)
            else:
                signed_jwt = await self.get_signed_iap_jwt(base_url)
            upstream_headers["Authorization"] = f"Bearer {signed_jwt}"
            return True
        if iam_audience:
            sig = inspect.signature(self.get_id_token)
            if "force_refresh" in sig.parameters:
                id_token = await self.get_id_token(iam_audience, force_refresh=force_refresh)
            else:
                id_token = await self.get_id_token(iam_audience)
            upstream_headers["Authorization"] = f"Bearer {id_token}"
            return True
        if forward_broker_token and broker_token:
            inbound_auth = req_headers.get("authorization", "")
            upstream_headers["Authorization"] = inbound_auth if inbound_auth else f"Bearer {broker_token}"
        return False

    async def fetch_broker_jwks_json(self) -> Optional[str]:
        """Fetch Control Plane ES256 public JWKS over HTTP(S) as a fail-safe fallback when Redis lacks `agy:broker:jwks`."""
        base_url = (
            self._base_url
            if self._base_url is not None
            else (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "")
        ).strip().rstrip("/")
        if not base_url:
            return None

        iam_audience = (
            self._iam_audience
            if self._iam_audience is not None
            else (os.getenv("CONTROL_PLANE_IAM_AUDIENCE") or "")
        ).strip()
        use_iap_signed_jwt = (
            (os.getenv("CONTROL_PLANE_IAP_SIGNED_JWT") or "").strip().lower() == "true"
            or iam_audience.endswith("/*")
        )

        headers: Dict[str, str] = {
            "Accept": "application/json",
            "X-AGY-Broker-Relay": "true",
        }
        relay_secret = _resolve_broker_relay_secret()
        if relay_secret:
            headers[RELAY_SECRET_HEADER] = relay_secret
        try:
            if use_iap_signed_jwt:
                signed_jwt = await self.get_signed_iap_jwt(base_url)
                headers["Authorization"] = f"Bearer {signed_jwt}"
            elif iam_audience:
                id_token = await self.get_id_token(iam_audience)
                headers["Authorization"] = f"Bearer {id_token}"

            client = self._get_http_client()
            target_url = f"{base_url}/api/v1/broker/.well-known/jwks.json"
            resp = await client.request("GET", target_url, headers=headers)
            status_code = int(getattr(resp, "status_code", 0) or 0)
            if status_code != 200:
                logger.warning(
                    "HTTP JWKS fallback from %s returned HTTP %s",
                    target_url,
                    status_code,
                )
                return None
            raw_content = getattr(resp, "content", None)
            if isinstance(raw_content, (bytes, bytearray)):
                text = raw_content.decode("utf-8", errors="replace").strip()
            else:
                text = str(getattr(resp, "text", "") or "").strip()
            return text or None
        except Exception as exc:
            logger.warning("HTTP JWKS fallback fetch failed: %s", exc)
            return None

    async def forward(
        self,
        request: Any,
        *,
        method: str,
        upstream_path: str,
        stream_binary: bool = False,
        max_download_bytes: int = MAX_BROKER_RELAY_DOWNLOAD_BYTES,
        forward_broker_token: bool = False,
        relayed_bearer: str = "",
        max_body_bytes: int = MAX_BROKER_RELAY_BODY_BYTES,
        extra_request_headers: Optional[Mapping[str, str]] = None,
        extra_response_headers: Tuple[str, ...] = (),
    ) -> Any:
        base_url = (
            self._base_url
            if self._base_url is not None
            else (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "")
        ).strip().rstrip("/")
        if not base_url:
            raise HTTPException(
                status_code=503,
                detail="Control Plane broker relay is not configured (CONTROL_PLANE_INTERNAL_URL missing).",
            )

        iam_audience = (
            self._iam_audience
            if self._iam_audience is not None
            else (os.getenv("CONTROL_PLANE_IAM_AUDIENCE") or "")
        ).strip()
        use_iap_signed_jwt = (
            (os.getenv("CONTROL_PLANE_IAP_SIGNED_JWT") or "").strip().lower() == "true"
            or iam_audience.endswith("/*")
        )

        eff_method = method.upper()
        raw_body: Optional[bytes] = None
        if eff_method not in ("GET", "HEAD"):
            _check_content_length_bound(request, max_body_bytes, "Broker relay")
            raw_body = await _read_relay_body(request, max_body_bytes)
            if raw_body is None:
                raise HTTPException(
                    status_code=413,
                    detail=f"Broker relay payload exceeds {max_body_bytes} bytes limit.",
                )

        req_headers_raw = getattr(request, "headers", None) or {}
        req_headers = {str(k).strip().lower(): str(v).strip() for k, v in req_headers_raw.items()}
        getlist = getattr(req_headers_raw, "getlist", None)
        if callable(getlist):
            xff_list = [str(v).strip() for v in getlist("x-forwarded-for") if str(v or "").strip()]
            if xff_list:
                req_headers["x-forwarded-for"] = ", ".join(xff_list)
        upstream_headers: Dict[str, str] = {
            "X-AGY-Broker-Relay": "true",
        }
        relay_secret = _resolve_broker_relay_secret()
        if relay_secret:
            upstream_headers[RELAY_SECRET_HEADER] = relay_secret
        forwarded_ip = _extract_relay_forwarded_for(request, req_headers)
        if forwarded_ip:
            upstream_headers["X-Forwarded-For"] = forwarded_ip
        if req_headers.get("dpop"):
            upstream_headers["DPoP"] = req_headers["dpop"]
        if req_headers.get("content-type"):
            upstream_headers["Content-Type"] = req_headers["content-type"]
        if req_headers.get("accept"):
            upstream_headers["Accept"] = req_headers["accept"]
        if req_headers.get("user-agent"):
            upstream_headers["User-Agent"] = req_headers["user-agent"]
        if req_headers.get("x-agy-client-version"):
            upstream_headers["X-AGY-Client-Version"] = req_headers["x-agy-client-version"][:64]
        raw_team_hdr = _extract_raw_team_id_header(req_headers_raw)
        if raw_team_hdr is not None and not _ASCII_CTRL_RE.search(raw_team_hdr):
            team_hdr = raw_team_hdr.strip(" ")
            if _TEAM_ID_HEADER_RE.fullmatch(team_hdr):
                upstream_headers["X-AGY-Team-Id"] = team_hdr

        if forward_broker_token:
            broker_token = _extract_broker_access_token(req_headers)
            if broker_token:
                upstream_headers["X-AGY-Broker-Access-Token"] = broker_token
        else:
            broker_token = None
        if relayed_bearer:
            upstream_headers[RELAYED_BEARER_HEADER] = relayed_bearer
        upstream_headers.update(extra_request_headers or {})

        used_gateway_iam = await self._attach_upstream_auth(
            upstream_headers,
            base_url=base_url,
            iam_audience=iam_audience,
            use_iap_signed_jwt=use_iap_signed_jwt,
            forward_broker_token=forward_broker_token,
            broker_token=broker_token,
            req_headers=req_headers,
            force_refresh=False,
        )

        qs = _extract_query_string(request)
        target_url = f"{base_url}{upstream_path}" + (f"?{qs}" if qs else "")

        client = self._get_http_client()
        effective_stream_binary = stream_binary and eff_method != "HEAD"
        has_dpop = bool(req_headers.get("dpop")) or any(
            str(k).strip().lower() == "dpop" and str(v or "").strip()
            for k, v in (extra_request_headers or {}).items()
        )
        can_retry_safe = _is_safe_relay_retry(eff_method, upstream_path)
        can_retry_status = can_retry_safe and not has_dpop

        # Stream large binary artifacts (.vsix, .deb, .rpm, .pkg, .msi, native binaries)
        # without buffering whole payloads in Gateway RAM when the HTTP client supports streaming.
        if (
            effective_stream_binary
            and StreamingResponse is not None
            and callable(getattr(client, "build_request", None))
            and callable(getattr(client, "send", None))
        ):
            async def _send_stream_once() -> Any:
                build_kwargs: Dict[str, Any] = {
                    "headers": upstream_headers,
                    "content": raw_body,
                }
                try:
                    sig = inspect.signature(client.build_request)
                    if "timeout" in sig.parameters:
                        build_kwargs["timeout"] = BROKER_RELAY_DOWNLOAD_TIMEOUT_SEC
                except (TypeError, ValueError):
                    pass
                built_req = client.build_request(eff_method, target_url, **build_kwargs)
                send_kwargs: Dict[str, Any] = {"stream": True}
                try:
                    send_sig = inspect.signature(client.send)
                    if "follow_redirects" in send_sig.parameters:
                        send_kwargs["follow_redirects"] = False
                except (TypeError, ValueError):
                    pass
                return await client.send(built_req, **send_kwargs)

            stream_retried = False
            stream_initial_5xx_status: Optional[int] = None
            try:
                try:
                    resp = await _send_stream_once()
                except HTTPException:
                    raise
                except Exception as first_exc:
                    can_retry_exc = can_retry_safe and (
                        _is_pre_request_connect_exception(first_exc)
                        if has_dpop
                        else _is_transient_relay_exception(first_exc)
                    )
                    if can_retry_exc:
                        _log_relay_upstream_failed(
                            severity="WARNING",
                            method=eff_method,
                            path=upstream_path,
                            status_code=None,
                            reason=f"{type(first_exc).__name__}: {first_exc}",
                            retrying=True,
                            attempt=1,
                        )
                        if RELAY_RETRY_BACKOFF_SEC > 0:
                            await asyncio.sleep(RELAY_RETRY_BACKOFF_SEC)
                        stream_retried = True
                        resp = await _send_stream_once()
                    else:
                        raise

                resp_status_init = int(getattr(resp, "status_code", 200) or 200)
                resp_hdrs_init = {
                    str(k).strip().lower(): str(v).strip()
                    for k, v in (getattr(resp, "headers", None) or {}).items()
                }
                resp_ct_init = resp_hdrs_init.get("content-type", "").split(";", 1)[0].strip().lower()
                stream_is_iap = resp_hdrs_init.get("x-goog-iap-generated-response", "").lower() == "true"
                stream_auth_retry = (
                    stream_is_iap
                    or (resp_status_init == 503 and can_retry_status)
                    or (
                        not has_dpop
                        and resp_status_init == 401
                        and resp_ct_init not in ("application/json", "application/scim+json")
                    )
                )
                if not stream_retried and used_gateway_iam and stream_auth_retry:
                    raw_first: Optional[bytes] = None
                    aclose_first = getattr(resp, "aclose", None)
                    try:
                        if resp_status_init in RELAY_RETRYABLE_STATUS_CODES:
                            raw_first = await _read_bounded_stream_bytes(resp)
                    except Exception:
                        raw_first = None
                    finally:
                        if callable(aclose_first):
                            try:
                                await aclose_first()
                            except Exception:
                                pass
                    if resp_status_init in RELAY_RETRYABLE_STATUS_CODES:
                        _log_relay_upstream_failed(
                            severity="WARNING",
                            method=eff_method,
                            path=upstream_path,
                            status_code=resp_status_init,
                            reason=_extract_relay_response_snippet(
                                resp, raw_bytes=b"" if raw_first is None else raw_first
                            ),
                            retrying=True,
                            attempt=1,
                        )
                    if resp_status_init >= 500:
                        stream_initial_5xx_status = resp_status_init
                    await self._attach_upstream_auth(
                        upstream_headers,
                        base_url=base_url,
                        iam_audience=iam_audience,
                        use_iap_signed_jwt=use_iap_signed_jwt,
                        forward_broker_token=forward_broker_token,
                        broker_token=broker_token,
                        req_headers=req_headers,
                        force_refresh=True,
                    )
                    stream_retried = True
                    resp = await _send_stream_once()
                elif (
                    not stream_retried
                    and can_retry_status
                    and resp_status_init in RELAY_RETRYABLE_STATUS_CODES
                ):
                    raw_first = None
                    aclose_first = getattr(resp, "aclose", None)
                    try:
                        raw_first = await _read_bounded_stream_bytes(resp)
                    except Exception:
                        raw_first = None
                    finally:
                        if callable(aclose_first):
                            try:
                                await aclose_first()
                            except Exception:
                                pass
                    _log_relay_upstream_failed(
                        severity="WARNING",
                        method=eff_method,
                        path=upstream_path,
                        status_code=resp_status_init,
                        reason=_extract_relay_response_snippet(
                            resp, raw_bytes=b"" if raw_first is None else raw_first
                        ),
                        retrying=True,
                        attempt=1,
                    )
                    stream_initial_5xx_status = resp_status_init
                    if RELAY_RETRY_BACKOFF_SEC > 0:
                        await asyncio.sleep(RELAY_RETRY_BACKOFF_SEC)
                    stream_retried = True
                    resp = await _send_stream_once()
            except HTTPException:
                raise
            except Exception as exc:
                _log_relay_upstream_failed(
                    severity="ERROR",
                    method=eff_method,
                    path=upstream_path,
                    status_code=None,
                    http_status=502,
                    reason=f"{type(exc).__name__}: {exc}",
                    retrying=False,
                    attempt=2 if stream_retried else 1,
                )
                logger.warning("Broker relay streaming upstream %s %s failed: %s", eff_method, upstream_path, exc)
                raise HTTPException(
                    status_code=502,
                    detail="Control Plane broker upstream is temporarily unreachable.",
                ) from exc

            resp_headers_raw = getattr(resp, "headers", None) or {}
            resp_headers_lower = {
                str(k).strip().lower(): str(v).strip() for k, v in resp_headers_raw.items()
            }
            raw_ct = resp_headers_lower.get("content-type", "")
            media_type = raw_ct.split(";", 1)[0].strip() if raw_ct else None
            out_headers = _relay_response_headers(
                resp_headers_lower, (*_SAFE_RELAY_RESPONSE_HEADERS, *extra_response_headers)
            )

            status_code = int(getattr(resp, "status_code", 200) or 200)

            async def _close_resp() -> None:
                aclose = getattr(resp, "aclose", None)
                if callable(aclose):
                    await aclose()

            if resp_headers_lower.get("x-goog-iap-generated-response", "").lower() == "true":
                await _close_resp()
                logger.error("IAP refused broker relay credential for %s %s (HTTP %s)", eff_method, upstream_path, status_code)
                raise HTTPException(
                    status_code=502,
                    detail="Control Plane upstream IAP authentication failed.",
                )

            if status_code >= 300:
                try:
                    aread = getattr(resp, "aread", None)
                    if callable(aread):
                        err_bytes = bytes(await aread())
                    else:
                        raw_err = getattr(resp, "content", b"")
                        err_bytes = bytes(raw_err) if isinstance(raw_err, (bytes, bytearray)) else str(raw_err).encode("utf-8")
                finally:
                    await _close_resp()
                if len(err_bytes) > MAX_BROKER_RELAY_BODY_BYTES:
                    err_bytes = err_bytes[:MAX_BROKER_RELAY_BODY_BYTES]
                    out_headers.pop("content-length", None)
                if status_code >= 500 or (
                    stream_retried
                    and stream_initial_5xx_status is not None
                    and _is_dpop_replay_response(resp, raw_bytes=err_bytes)
                ):
                    _log_relay_upstream_failed(
                        severity="ERROR",
                        method=eff_method,
                        path=upstream_path,
                        status_code=status_code,
                        reason=_extract_relay_response_snippet(resp, raw_bytes=err_bytes),
                        retrying=False,
                        attempt=2 if stream_retried else 1,
                    )
                if Response is not None:
                    return Response(
                        content=err_bytes,
                        status_code=status_code,
                        media_type=media_type,
                        headers=out_headers,
                    )
                from types import SimpleNamespace

                return SimpleNamespace(
                    content=err_bytes,
                    status_code=status_code,
                    media_type=media_type,
                    headers=out_headers,
                )

            cl_raw = resp_headers_lower.get("content-length")
            if cl_raw:
                try:
                    if int(cl_raw) > max_download_bytes:
                        await _close_resp()
                        raise HTTPException(
                            status_code=502,
                            detail=f"Upstream artifact exceeds {max_download_bytes} bytes limit.",
                        )
                except ValueError:
                    pass

            async def _iter_bounded_chunks() -> Any:
                total = 0
                try:
                    aiter = resp.aiter_bytes(chunk_size=65536)
                    async for chunk in aiter:
                        if not chunk:
                            continue
                        total += len(chunk)
                        if total > max_download_bytes:
                            logger.warning(
                                "Broker relay stream for %s exceeded %d bytes mid-body; terminating cleanly.",
                                upstream_path,
                                max_download_bytes,
                            )
                            return
                        yield bytes(chunk)
                except Exception as stream_exc:
                    logger.warning(
                        "Broker relay upstream stream error mid-body for %s: %s",
                        upstream_path,
                        stream_exc,
                    )
                    return
                finally:
                    await _close_resp()

            return StreamingResponse(
                _iter_bounded_chunks(),
                status_code=status_code,
                media_type=media_type,
                headers=out_headers,
            )

        request_kwargs: Dict[str, Any] = {
            "headers": upstream_headers,
            "content": raw_body,
        }
        try:
            req_sig = inspect.signature(client.request)
            if "follow_redirects" in req_sig.parameters:
                request_kwargs["follow_redirects"] = False
        except (TypeError, ValueError):
            pass

        retried = False
        initial_5xx_status: Optional[int] = None
        try:
            try:
                resp = await client.request(
                    eff_method,
                    target_url,
                    **request_kwargs,
                )
            except HTTPException:
                raise
            except Exception as first_exc:
                can_retry_exc = can_retry_safe and (
                    _is_pre_request_connect_exception(first_exc)
                    if has_dpop
                    else _is_transient_relay_exception(first_exc)
                )
                if can_retry_exc:
                    _log_relay_upstream_failed(
                        severity="WARNING",
                        method=eff_method,
                        path=upstream_path,
                        status_code=None,
                        reason=f"{type(first_exc).__name__}: {first_exc}",
                        retrying=True,
                        attempt=1,
                    )
                    if RELAY_RETRY_BACKOFF_SEC > 0:
                        await asyncio.sleep(RELAY_RETRY_BACKOFF_SEC)
                    retried = True
                    resp = await client.request(
                        eff_method,
                        target_url,
                        **request_kwargs,
                    )
                else:
                    raise

            init_status = int(getattr(resp, "status_code", 200) or 200)
            init_hdrs = {
                str(k).strip().lower(): str(v).strip()
                for k, v in (getattr(resp, "headers", None) or {}).items()
            }
            init_ct = init_hdrs.get("content-type", "").split(";", 1)[0].strip().lower()
            is_iap_generated = init_hdrs.get("x-goog-iap-generated-response", "").lower() == "true"
            is_iap_or_infra_auth_retry = (
                is_iap_generated
                or (init_status == 503 and can_retry_status)
                or (
                    not has_dpop
                    and init_status == 401
                    and init_ct not in ("application/json", "application/scim+json")
                )
            )
            if not retried and used_gateway_iam and is_iap_or_infra_auth_retry:
                if init_status in RELAY_RETRYABLE_STATUS_CODES:
                    _log_relay_upstream_failed(
                        severity="WARNING",
                        method=eff_method,
                        path=upstream_path,
                        status_code=init_status,
                        reason=_extract_relay_response_snippet(resp),
                        retrying=True,
                        attempt=1,
                    )
                if init_status >= 500:
                    initial_5xx_status = init_status
                # Single retry with force-refreshed IAM/IAP token on IAP/infra rejection
                await self._attach_upstream_auth(
                    upstream_headers,
                    base_url=base_url,
                    iam_audience=iam_audience,
                    use_iap_signed_jwt=use_iap_signed_jwt,
                    forward_broker_token=forward_broker_token,
                    broker_token=broker_token,
                    req_headers=req_headers,
                    force_refresh=True,
                )
                request_kwargs["headers"] = upstream_headers
                retried = True
                resp = await client.request(
                    eff_method,
                    target_url,
                    **request_kwargs,
                )
            elif (
                not retried
                and can_retry_status
                and init_status in RELAY_RETRYABLE_STATUS_CODES
            ):
                _log_relay_upstream_failed(
                    severity="WARNING",
                    method=eff_method,
                    path=upstream_path,
                    status_code=init_status,
                    reason=_extract_relay_response_snippet(resp),
                    retrying=True,
                    attempt=1,
                )
                initial_5xx_status = init_status
                if RELAY_RETRY_BACKOFF_SEC > 0:
                    await asyncio.sleep(RELAY_RETRY_BACKOFF_SEC)
                retried = True
                resp = await client.request(
                    eff_method,
                    target_url,
                    **request_kwargs,
                )
        except HTTPException:
            raise
        except Exception as exc:
            _log_relay_upstream_failed(
                severity="ERROR",
                method=eff_method,
                path=upstream_path,
                status_code=None,
                http_status=502,
                reason=f"{type(exc).__name__}: {exc}",
                retrying=False,
                attempt=2 if retried else 1,
            )
            logger.warning("Broker relay upstream %s %s failed: %s", eff_method, upstream_path, exc)
            raise HTTPException(
                status_code=502,
                detail="Control Plane broker upstream is temporarily unreachable.",
            ) from exc

        resp_headers_raw = getattr(resp, "headers", None) or {}
        resp_headers_lower = {
            str(k).strip().lower(): str(v).strip() for k, v in resp_headers_raw.items()
        }
        status_code = int(getattr(resp, "status_code", 200) or 200)
        resp_is_iap = resp_headers_lower.get("x-goog-iap-generated-response", "").lower() == "true"
        if not resp_is_iap and (
            status_code >= 500
            or (
                retried
                and initial_5xx_status is not None
                and _is_dpop_replay_response(resp)
            )
        ):
            _log_relay_upstream_failed(
                severity="ERROR",
                method=eff_method,
                path=upstream_path,
                status_code=status_code,
                reason=_extract_relay_response_snippet(resp),
                retrying=False,
                attempt=2 if retried else 1,
            )
        if resp_headers_lower.get("x-goog-iap-generated-response", "").lower() == "true":
            logger.error(
                "IAP refused broker relay credential for %s %s (HTTP %s)",
                eff_method,
                upstream_path,
                status_code,
            )
            raise HTTPException(
                status_code=502,
                detail="Control Plane upstream IAP authentication failed.",
            )

        raw_ct = resp_headers_lower.get("content-type", "")
        media_type = raw_ct.split(";", 1)[0].strip() if raw_ct else None
        out_headers = _relay_response_headers(
            resp_headers_lower, (*_SAFE_RELAY_RESPONSE_HEADERS, *extra_response_headers)
        )

        if eff_method == "HEAD":
            content_bytes = b""
        else:
            raw_resp_content = getattr(resp, "content", None)
            if isinstance(raw_resp_content, (bytes, bytearray)):
                content_bytes = bytes(raw_resp_content)
            else:
                content_bytes = str(getattr(resp, "text", "") or "").encode("utf-8")

            if stream_binary and len(content_bytes) > max_download_bytes:
                raise HTTPException(
                    status_code=502,
                    detail=f"Upstream artifact exceeds {max_download_bytes} bytes limit.",
                )

        if Response is not None:
            return Response(
                content=content_bytes,
                status_code=status_code,
                media_type=media_type,
                headers=out_headers,
            )
        from types import SimpleNamespace

        return SimpleNamespace(
            content=content_bytes,
            status_code=status_code,
            media_type=media_type,
            headers=out_headers,
        )


_default_broker_relay = BrokerRelayProxy()


def build_broker_relay_router(*, proxy: Optional[BrokerRelayProxy] = None) -> APIRouter:
    """Create the allowlisted `/agy-broker/*` IAP relay router for setup & DPoP broker routes."""
    router = APIRouter(prefix="/agy-broker", tags=["Antigravity Broker Relay"])
    active_proxy = proxy or _default_broker_relay

    async def _guarded_forward(
        request: Request,
        *,
        bucket_prefix: str = "broker",
        limit_per_min: Optional[int] = None,
        **kwargs: Any,
    ) -> Any:
        effective_limit = (
            BROKER_RELAY_RATE_LIMIT_PER_MIN if limit_per_min is None else limit_per_min
        )
        await _enforce_endpoint_rate_limit(
            request,
            bucket_prefix=bucket_prefix,
            limit_per_min=effective_limit,
            counter_slot="_broker_rate_counter",
        )
        sem = _get_loop_semaphore("_broker_concurrency_sem", BROKER_RELAY_MAX_CONCURRENCY)
        async with sem:
            return await active_proxy.forward(request, **kwargs)

    def _req_method_or_get(request: Any) -> str:
        raw_m = getattr(request, "method", None)
        m = str(raw_m or "GET").strip().upper()
        return m if m in ("GET", "HEAD") else "GET"

    @router.api_route("/setup/install.sh", methods=["GET", "HEAD"])
    async def relay_setup_install_sh(request: Request) -> Any:
        return await _guarded_forward(
            request, method=_req_method_or_get(request), upstream_path="/api/v1/setup/install.sh"
        )

    @router.api_route("/setup/install.ps1", methods=["GET", "HEAD"])
    async def relay_setup_install_ps1(request: Request) -> Any:
        return await _guarded_forward(
            request, method=_req_method_or_get(request), upstream_path="/api/v1/setup/install.ps1"
        )

    @router.api_route("/setup/uninstall.sh", methods=["GET", "HEAD"])
    async def relay_setup_uninstall_sh(request: Request) -> Any:
        return await _guarded_forward(
            request, method=_req_method_or_get(request), upstream_path="/api/v1/setup/uninstall.sh"
        )

    @router.api_route("/setup/uninstall.ps1", methods=["GET", "HEAD"])
    async def relay_setup_uninstall_ps1(request: Request) -> Any:
        return await _guarded_forward(
            request, method=_req_method_or_get(request), upstream_path="/api/v1/setup/uninstall.ps1"
        )

    @router.api_route("/setup/checksums.txt", methods=["GET", "HEAD"])
    async def relay_setup_checksums_txt(request: Request) -> Any:
        return await _guarded_forward(
            request, method=_req_method_or_get(request), upstream_path="/api/v1/setup/checksums.txt"
        )

    @router.api_route("/setup/checksums.txt.sig", methods=["GET", "HEAD"])
    async def relay_setup_checksums_txt_sig(request: Request) -> Any:
        return await _guarded_forward(
            request,
            method=_req_method_or_get(request),
            upstream_path="/api/v1/setup/checksums.txt.sig",
        )

    @router.api_route("/setup/SHA256SUMS.sig", methods=["GET", "HEAD"])
    async def relay_setup_sha256sums_sig(request: Request) -> Any:
        return await _guarded_forward(
            request,
            method=_req_method_or_get(request),
            upstream_path="/api/v1/setup/SHA256SUMS.sig",
        )

    @router.api_route("/setup/manifest", methods=["GET", "HEAD"])
    async def relay_setup_manifest(request: Request) -> Any:
        return await _guarded_forward(
            request, method=_req_method_or_get(request), upstream_path="/api/v1/setup/manifest"
        )

    @router.api_route("/setup/extension.vsix", methods=["GET", "HEAD"])
    async def relay_setup_extension_vsix(request: Request) -> Any:
        return await _guarded_forward(
            request,
            method=_req_method_or_get(request),
            upstream_path="/api/v1/setup/extension.vsix",
            stream_binary=True,
        )

    @router.api_route("/setup/package/{pkg_format}", methods=["GET", "HEAD"])
    async def relay_setup_package(pkg_format: str, request: Request) -> Any:
        if not _BROKER_PACKAGE_FORMAT_RE.match(pkg_format or ""):
            raise HTTPException(
                status_code=400,
                detail="Unsupported package format.",
            )
        return await _guarded_forward(
            request,
            method=_req_method_or_get(request),
            upstream_path=f"/api/v1/setup/package/{pkg_format}",
            stream_binary=True,
            extra_response_headers=("location",),
        )

    @router.api_route("/setup/binary/{os_name}/{arch}", methods=["GET", "HEAD"])
    async def relay_setup_binary(os_name: str, arch: str, request: Request) -> Any:
        if not _BROKER_BINARY_OS_RE.match(os_name or "") or not _BROKER_BINARY_ARCH_RE.match(
            arch or ""
        ):
            raise HTTPException(
                status_code=400,
                detail="Unsupported binary os or architecture.",
            )
        return await _guarded_forward(
            request,
            method=_req_method_or_get(request),
            upstream_path=f"/api/v1/setup/binary/{os_name}/{arch}",
            stream_binary=True,
        )

    @router.get("/jwks.json")
    async def relay_broker_jwks(request: Request) -> Any:
        return await _guarded_forward(
            request, method="GET", upstream_path="/api/v1/broker/.well-known/jwks.json"
        )

    @router.get("/.well-known/jwks.json")
    async def relay_broker_well_known_jwks(request: Request) -> Any:
        return await _guarded_forward(
            request, method="GET", upstream_path="/api/v1/broker/.well-known/jwks.json"
        )

    @router.post("/device/start")
    async def relay_broker_device_start(request: Request) -> Any:
        return await _guarded_forward(
            request,
            bucket_prefix="broker_enroll",
            limit_per_min=BROKER_ENROLL_RATE_LIMIT_PER_MIN,
            method="POST",
            upstream_path="/api/v1/broker/device/start",
        )

    @router.get("/device/poll")
    async def relay_broker_device_poll(request: Request) -> Any:
        return await _guarded_forward(
            request,
            bucket_prefix="broker_enroll",
            limit_per_min=BROKER_ENROLL_RATE_LIMIT_PER_MIN,
            method="GET",
            upstream_path="/api/v1/broker/device/poll",
        )

    @router.post("/device/complete")
    async def relay_broker_device_complete(request: Request) -> Any:
        return await _guarded_forward(
            request,
            bucket_prefix="broker_enroll",
            limit_per_min=BROKER_ENROLL_RATE_LIMIT_PER_MIN,
            method="POST",
            upstream_path="/api/v1/broker/device/complete",
        )

    @router.post("/device/complete-bootstrap")
    async def relay_broker_device_complete_bootstrap(request: Request) -> Any:
        return await _guarded_forward(
            request, method="POST", upstream_path="/api/v1/broker/device/complete-bootstrap"
        )

    @router.post("/token")
    async def relay_broker_token(request: Request) -> Any:
        return await _guarded_forward(
            request,
            bucket_prefix="broker_token",
            limit_per_min=BROKER_TOKEN_RATE_LIMIT_PER_MIN,
            method="POST",
            upstream_path="/api/v1/broker/token",
        )

    @router.post("/revoke")
    async def relay_broker_revoke(request: Request) -> Any:
        return await _guarded_forward(
            request, method="POST", upstream_path="/api/v1/broker/revoke"
        )

    @router.get("/me/usage")
    async def relay_broker_me_usage(request: Request) -> Any:
        return await _guarded_forward(
            request,
            bucket_prefix="broker_usage",
            limit_per_min=BROKER_USAGE_RATE_LIMIT_PER_MIN,
            method="GET",
            upstream_path="/api/v1/broker/me/usage",
            forward_broker_token=True,
        )

    @router.post("/me/topups")
    async def relay_broker_me_topups(request: Request) -> Any:
        return await _guarded_forward(
            request,
            method="POST",
            upstream_path="/api/v1/broker/me/topups",
            forward_broker_token=True,
        )

    @router.post("/workload-exchange")
    async def relay_broker_workload_exchange(request: Request) -> Any:
        bearer = _extract_caller_bearer(getattr(request, "headers", None))
        return await _guarded_forward(
            request,
            method="POST",
            upstream_path="/api/v1/broker/workload-exchange",
            relayed_bearer=bearer,
        )

    @router.post("/internal/alerts")
    async def relay_internal_alerts(request: Request) -> Any:
        """Pass a Pub/Sub alert push on. The Control Plane checks the token and stores the alert.

        The upstream status goes back unchanged, because Pub/Sub decides from it whether to retry.
        """
        bearer = _extract_caller_bearer(getattr(request, "headers", None))
        if not bearer:
            raise HTTPException(
                status_code=401,
                detail="A sign-in token is required.",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return await _guarded_forward(
            request,
            method="POST",
            upstream_path="/api/v1/internal/alerts/ingest",
            relayed_bearer=bearer,
        )

    async def _forward_eval_runner(request: Request, action: str) -> Any:
        headers = getattr(request, "headers", None) or {}
        token = next(
            (
                str(v).strip()
                for k, v in headers.items()
                if str(k).strip().lower() == EVAL_RUN_TOKEN_HEADER.lower()
            ),
            "",
        )
        if not _EVAL_RUN_TOKEN_RE.match(token):
            raise HTTPException(status_code=401, detail="An evaluation run token is required.")
        return await _guarded_forward(
            request,
            method="POST",
            upstream_path=f"/api/v1/evals/runner/{action}",
            extra_request_headers={EVAL_RUN_TOKEN_HEADER: token},
        )

    @router.post("/evals/claim")
    async def relay_eval_claim(request: Request) -> Any:
        return await _forward_eval_runner(request, "claim")

    @router.post("/evals/heartbeat")
    async def relay_eval_heartbeat(request: Request) -> Any:
        return await _forward_eval_runner(request, "heartbeat")

    @router.post("/evals/result")
    async def relay_eval_result(request: Request) -> Any:
        return await _forward_eval_runner(request, "result")

    return router


MAX_SCIM_RELAY_BODY_BYTES = 256 * 1024  # one person's profile is a few KiB
SCIM_REQUEST_LIMIT, SCIM_REQUEST_WINDOW_SEC = 300, 60
SCIM_FAILED_SIGN_IN_LIMIT, SCIM_FAILED_SIGN_IN_WINDOW_SEC = 20, 300
MAX_LOCAL_RATE_COUNTERS = 4096
RATE_LIMIT_REDIS_RETRY_SEC = 5.0
_SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error"
_SCIM_ID_RE = re.compile(r"\A(?!\.+\Z)[A-Za-z0-9._:@-]{1,128}\Z")
_PUBLIC_HOST_RE = re.compile(r"\A[A-Za-z0-9.-]{1,253}(?::\d{1,5})?\Z")
_SCIM_COLLECTION_METHODS: Dict[str, Tuple[str, ...]] = {
    "ServiceProviderConfig": ("GET",),
    "ResourceTypes": ("GET",),
    "Schemas": ("GET",),
    "Users": ("GET", "POST"),
    "Groups": ("GET",),
}
_SCIM_ITEM_METHODS: Dict[str, Tuple[str, ...]] = {
    "Users": ("GET", "PUT", "PATCH", "DELETE"),
    "Groups": ("GET",),
}


def scim_relay_enabled() -> bool:
    return (os.getenv("SCIM_RELAY_ENABLED") or "").strip().lower() == "true"


def is_scim_path(raw_path: str) -> bool:
    """Return True for any path under `/scim`.

    LiteLLM mounts its own paid `/scim/v2` routes in the same app. They answer before any route
    added later, so these paths are taken out of its hands whether the relay is on or off.
    """
    cleaned = re.sub(r"/+", "/", "/" + str(raw_path or "").split("?", 1)[0]).lower()
    return cleaned == "/scim" or cleaned.startswith("/scim/")


class RelayRateCounter:
    """Fixed-window counters in Redis, kept in this process while Redis cannot be reached."""

    def __init__(self, *, redis_client: Any = None, key_prefix: str = "agy:rl:relay") -> None:
        self._redis_client = redis_client
        self._key_prefix = str(key_prefix or "agy:rl:relay").strip().rstrip(":")
        self._redis_retry_at = 0.0
        self._local: Dict[str, Tuple[int, float]] = {}

    async def count(self, key: str, window_sec: int, *, add: bool) -> Tuple[int, int]:
        """Return (events in the current window, seconds until it ends), adding one event if asked."""
        if time.monotonic() >= self._redis_retry_at:
            try:
                return await self._count_in_redis(f"{self._key_prefix}:{key}", window_sec, add)
            except Exception as exc:
                self._redis_retry_at = time.monotonic() + RATE_LIMIT_REDIS_RETRY_SEC
                logger.warning("Relay rate limits are counted in this process; Redis failed: %s", exc)
        return self._count_locally(key, window_sec, add)

    async def _count_in_redis(self, key: str, window_sec: int, add: bool) -> Tuple[int, int]:
        client = self._redis_client
        if client is None:
            import custom_auth  # type: ignore[import-not-found]

            client = await custom_auth._get_redis()
        pipe = client.pipeline(transaction=True)
        if add:
            # Create the counter together with its expiry, so a counter can never outlive its window.
            pipe.set(key, 0, ex=window_sec, nx=True)
            pipe.incr(key)
        else:
            pipe.get(key)
        pipe.ttl(key)
        *_, current, ttl = await pipe.execute()
        return int(current or 0), int(ttl) if int(ttl) > 0 else window_sec

    def _count_locally(self, key: str, window_sec: int, add: bool) -> Tuple[int, int]:
        now = time.monotonic()
        current, ends_at = self._local.get(key, (0, 0.0))
        if ends_at <= now:
            current, ends_at = 0, now + window_sec
        if add:
            current += 1
            if key not in self._local and len(self._local) >= MAX_LOCAL_RATE_COUNTERS:
                self._drop_oldest_local(now)
            self._local[key] = (current, ends_at)
        return current, max(1, math.ceil(ends_at - now))

    def _drop_oldest_local(self, now: float) -> None:
        live = {k: v for k, v in self._local.items() if v[1] > now}
        by_age = sorted(live, key=lambda k: live[k][1])
        for key in by_age[: max(0, len(live) - MAX_LOCAL_RATE_COUNTERS * 9 // 10)]:
            del live[key]
        self._local = live


class _AsgiRequest:
    """The parts of an incoming request the relay needs, read from ASGI before FastAPI routing."""

    def __init__(self, scope: Mapping[str, Any], receive: Any) -> None:
        self.method = str(scope.get("method") or "GET").upper()
        self.path = str(scope.get("path") or "")
        self.query_params = bytes(scope.get("query_string") or b"").decode("latin-1")
        self.client = scope.get("client")
        self.headers: Dict[str, str] = {}
        for raw_name, raw_value in scope.get("headers") or []:
            name = raw_name.decode("latin-1").lower()
            value = raw_value.decode("latin-1")
            if name == "x-forwarded-for" and name in self.headers:
                value = f"{self.headers[name]}, {value}"  # keep the hop order across repeated headers
            elif name in self.headers:
                continue
            self.headers[name] = value
        self._receive = receive

    async def stream(self) -> AsyncIterator[bytes]:
        while True:
            message = await self._receive()
            if message.get("type") == "http.disconnect":
                raise ConnectionError("The caller closed the connection.")
            yield message.get("body", b"")
            if not message.get("more_body"):
                return


def _relay_caller_key(request: Any) -> str:
    """Group requests by the last public address in X-Forwarded-For; earlier entries can be forged."""
    address: Any = None
    try:
        import custom_auth  # type: ignore[import-not-found]

        headers = getattr(request, "headers", None) or {}
        address = custom_auth._extract_caller_ip(request, headers)
    except Exception as exc:
        logger.warning("Could not read the caller address for SCIM rate limits: %s", exc)
    if isinstance(address, ipaddress.IPv6Address):
        # One subscriber usually holds a whole /64, so a single address is not a limit.
        address = ipaddress.ip_network((address, 64), strict=False)
    return hashlib.sha256(str(address or "unknown").encode("utf-8")).hexdigest()[:32]


class ScimRelay:
    """Public `/scim/v2/*` entry for identity providers that cannot pass Google IAP.

    Off unless `SCIM_RELAY_ENABLED` is "true". The Control Plane still checks the source's token.
    """

    def __init__(
        self,
        *,
        proxy: Optional[BrokerRelayProxy] = None,
        counter: Optional[RelayRateCounter] = None,
    ) -> None:
        self._proxy = proxy
        self._counter = counter or RelayRateCounter(key_prefix="agy:rl:scim")

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        status, headers, body = await self.respond(_AsgiRequest(scope, receive))
        await send({
            "type": "http.response.start",
            "status": status,
            "headers": [
                (name.lower().encode("latin-1"), value.encode("latin-1", "replace"))
                for name, value in headers.items()
            ],
        })
        await send({"type": "http.response.body", "body": body})

    async def respond(self, request: _AsgiRequest) -> Tuple[int, Dict[str, str], bytes]:
        if not scim_relay_enabled():
            return self._error(404, "Not found.")

        caller = _relay_caller_key(request)
        failures, wait = await self._counter.count(
            f"fail:{caller}", SCIM_FAILED_SIGN_IN_WINDOW_SEC, add=False
        )
        if failures >= SCIM_FAILED_SIGN_IN_LIMIT:
            return self._too_many("Too many failed sign-ins from this address.", wait)
        requests, wait = await self._counter.count(
            f"req:{caller}", SCIM_REQUEST_WINDOW_SEC, add=True
        )
        if requests > SCIM_REQUEST_LIMIT:
            return self._too_many("Too many requests from this address.", wait)

        resource, _, item_id = request.path.removeprefix("/scim/v2/").partition("/")
        has_item = "/" in request.path.removeprefix("/scim/v2/")
        methods = (_SCIM_ITEM_METHODS if has_item else _SCIM_COLLECTION_METHODS).get(resource)
        if not request.path.startswith("/scim/v2/") or methods is None:
            return self._error(404, "Not found.")
        if has_item and not _SCIM_ID_RE.match(item_id):
            return self._error(400, "The id contains characters that are not allowed.")
        if request.method not in methods:
            return self._error(
                405, "This method is not supported here.", {"Allow": ", ".join(methods)}
            )

        bearer = _extract_caller_bearer(request.headers)
        if not bearer:
            await self._count_failed_sign_in(caller)
            return self._error(
                401, "A sign-in token is required.", {"WWW-Authenticate": "Bearer"}
            )
        return await self._forward(request, caller, bearer)

    async def _forward(
        self, request: _AsgiRequest, caller: str, bearer: str
    ) -> Tuple[int, Dict[str, str], bytes]:
        public_host = request.headers.get("host", "")
        try:
            resp = await (self._proxy or _default_broker_relay).forward(
                request,
                method=request.method,
                upstream_path=request.path,  # checked above, so it holds no unsafe characters
                relayed_bearer=bearer,
                max_body_bytes=MAX_SCIM_RELAY_BODY_BYTES,
                # Lets the Control Plane build links the identity provider can open.
                extra_request_headers=(
                    {"X-Forwarded-Host": public_host} if _PUBLIC_HOST_RE.match(public_host) else None
                ),
                extra_response_headers=(
                    "location",
                    "retry-after",
                    "www-authenticate",
                    "x-goog-iap-generated-response",
                ),
            )
        except HTTPException as exc:
            if exc.status_code == 413:
                return self._error(413, "The request is too large.")
            logger.warning("SCIM relay could not reach the Control Plane: %s", exc.detail)
            return self._error(502, "The directory service cannot be reached. Try again later.")
        except ConnectionError:
            return self._error(400, "The request ended early.")

        status = int(resp.status_code)
        headers = {str(k).lower(): str(v) for k, v in dict(resp.headers).items()}
        if headers.pop("x-goog-iap-generated-response", "").lower() == "true":
            # IAP refused the gateway itself. A 401 here would send the admin after the wrong token.
            logger.error("IAP refused the SCIM relay's own credential (HTTP %s)", status)
            return self._error(502, "The directory service cannot be reached. Try again later.")
        if status == 401:
            await self._count_failed_sign_in(caller)
        if resp.media_type:
            headers["content-type"] = str(resp.media_type)
        body = getattr(resp, "body", None)
        if body is None:
            body = resp.content
        if status not in (204, 304):
            headers["content-length"] = str(len(body))
        return status, headers, bytes(body)

    async def _count_failed_sign_in(self, caller: str) -> None:
        failures, _ = await self._counter.count(
            f"fail:{caller}", SCIM_FAILED_SIGN_IN_WINDOW_SEC, add=True
        )
        if failures == SCIM_FAILED_SIGN_IN_LIMIT:
            logger.warning(
                "SCIM sign-in from caller %s is paused after %d failures", caller[:12], failures
            )

    def _too_many(self, reason: str, wait_sec: int) -> Tuple[int, Dict[str, str], bytes]:
        return self._error(
            429, f"{reason} Try again in {wait_sec} seconds.", {"Retry-After": str(wait_sec)}
        )

    @staticmethod
    def _error(
        status: int, detail: str, headers: Optional[Mapping[str, str]] = None
    ) -> Tuple[int, Dict[str, str], bytes]:
        body = json.dumps(
            {"schemas": [_SCIM_ERROR_SCHEMA], "status": str(status), "detail": detail}
        ).encode("utf-8")
        return status, {
            "content-type": "application/scim+json",
            "content-length": str(len(body)),
            "cache-control": "no-store",
            **(headers or {}),
        }, body


_default_scim_relay = ScimRelay()


_BLOCKED_PUBLIC_ADMIN_EXACT_PATHS = frozenset({
    "/ui",
    "/login",
    "/v2/login",
    "/v3/login",
    "/sso",
    "/routes",
    "/openapi.json",
    "/docs",
    "/redoc",
    "/.well-known/litellm-ui-config",
    "/register",
    "/authorize",
    "/token",
})
_BLOCKED_PUBLIC_ADMIN_PREFIXES: Tuple[str, ...] = (
    "/ui/",
    "/sso/",
    "/docs/",
    "/redoc/",
)


def is_blocked_public_admin_path(raw_path: str) -> bool:
    """Return True if a request path targets LiteLLM's public Admin UI, SSO, or route schema."""
    cleaned = str(raw_path or "").split("?", 1)[0].strip()
    if not cleaned:
        return False
    if not cleaned.startswith("/"):
        cleaned = "/" + cleaned
    cleaned = re.sub(r"/+", "/", cleaned).lower()
    if len(cleaned) > 1:
        cleaned = cleaned.rstrip("/")
    if cleaned in _BLOCKED_PUBLIC_ADMIN_EXACT_PATHS:
        return True
    return any(cleaned.startswith(prefix) for prefix in _BLOCKED_PUBLIC_ADMIN_PREFIXES)


def _extract_middleware_request_path(request: Any) -> str:
    url_obj = getattr(request, "url", None)
    if url_obj is not None:
        url_path = getattr(url_obj, "path", None)
        if isinstance(url_path, str):
            return url_path
        url_str = str(url_obj)
        if url_str:
            return urlparse(url_str).path
    raw_path = getattr(request, "path", None)
    if isinstance(raw_path, str):
        return raw_path
    scope = getattr(request, "scope", None)
    if isinstance(scope, Mapping):
        scope_path = scope.get("path")
        if isinstance(scope_path, str):
            return scope_path
    return ""


_BLOCKED_UNMETERED_EXACT_PATHS = frozenset({
    "/vertex_ai",
    "/gemini",
    "/anthropic",
    "/openai",
    "/bedrock",
    "/v1/batches",
    "/batches",
    "/v1/files",
    "/files",
    "/v1/images",
    "/images",
    "/v1/audio",
    "/audio",
    "/v1/rerank",
    "/rerank",
    "/v1/moderations",
    "/moderations",
    "/v1beta/cachedcontents",
    "/v1beta1/cachedcontents",
})
_BLOCKED_UNMETERED_PREFIXES: Tuple[str, ...] = (
    "/vertex_ai/",
    "/gemini/",
    "/anthropic/",
    "/openai/",
    "/bedrock/",
    "/v1/batches/",
    "/batches/",
    "/v1/files/",
    "/files/",
    "/v1/images/",
    "/images/",
    "/v1/audio/",
    "/audio/",
    "/v1/rerank/",
    "/v1/moderations/",
    "/v1/responses/",
    "/responses/",
    "/v1beta/cachedcontents/",
    "/v1beta1/cachedcontents/",
    "/v1beta/cachedcontents:",
    "/v1beta1/cachedcontents:",
)
_ALLOWED_EXACT_INFERENCE_PATHS = frozenset({
    "/healthz",
    "/health/liveliness",
    "/health/liveness",
    "/health/readiness",
    "/v1/chat/completions",
    "/chat/completions",
    "/v1/responses",
    "/responses",
    "/v1/messages",
    "/messages",
    "/v1/messages/count_tokens",
    "/messages/count_tokens",
    "/v1/models",
    "/models",
    "/model/info",
    "/v1/model/info",
    "/v1/embeddings",
    "/embeddings",
    "/v1beta/models",
    "/v1beta1/models",
})
_ALLOWED_INFERENCE_PREFIXES: Tuple[str, ...] = (
    "/agy-broker/",
    "/agy-internal/",
    "/agy-otel/",
)
_ALLOWED_MASTER_ONLY_PATHS = frozenset({
    "/health",
    "/key/generate",
    "/key/update",
    "/key/delete",
    "/key/info",
    "/model/new",
    "/model/update",
    "/model/delete",
    "/team/list",
    "/user/daily/activity/aggregated",
})
_ALLOWED_GENAI_MODEL_ACTION_RE = re.compile(
    r"^/(?:v1beta1?|v1)/models/[^/:?]+:(?:streamgeneratecontent|generatecontent|counttokens)$",
    re.IGNORECASE,
)
_ALLOWED_V1_GENAI_MODEL_ACTION_RE = _ALLOWED_GENAI_MODEL_ACTION_RE


def _normalize_gateway_route_path(raw_path: str) -> Tuple[str, bool]:
    """Normalize a request path and return `(normalized_lower_path, has_traversal)`."""
    path_only = str(raw_path or "").split("?", 1)[0].strip()
    if not path_only:
        return "", False
    decoded = unquote(path_only)
    if not decoded.startswith("/"):
        decoded = "/" + decoded
    collapsed = re.sub(r"/+", "/", decoded)
    has_traversal = ".." in collapsed.split("/")
    lower = collapsed.lower()
    if len(lower) > 1:
        lower = lower.rstrip("/")
    return lower, has_traversal


def is_allowed_gateway_path(raw_path: str, *, is_master: bool = False) -> bool:
    """Enforce a strict allowlist of metered inference, health, broker, and internal routes.

    Blocks unguarded passthrough/unmetered LiteLLM routes (`/vertex_ai/*`, `/gemini/*`,
    `/anthropic/*`, `/openai/*`, `/bedrock/*`, `/v1/batches*`, `/v1/files*`, `/v1/images/*`,
    `/v1/audio/*`, `/v1/rerank`, `/v1/moderations`, `/v1/responses/*`, `/v1beta/cachedContents*`)
    and any unknown endpoints fail-closed with HTTP 403 `ENDPOINT_NOT_ALLOWED`.
    Exact `/v1/responses` and `/responses` are allowed statelessly for HTTP `POST` only;
    non-`POST` methods and WebSocket upgrades are rejected by the gateway middleware.
    """
    cleaned, has_traversal = _normalize_gateway_route_path(raw_path)
    if not cleaned or has_traversal:
        return False
    if cleaned in _BLOCKED_UNMETERED_EXACT_PATHS or any(
        cleaned.startswith(prefix) for prefix in _BLOCKED_UNMETERED_PREFIXES
    ):
        return False
    if cleaned in _ALLOWED_EXACT_INFERENCE_PATHS:
        return True
    if any(cleaned.startswith(prefix) for prefix in _ALLOWED_INFERENCE_PREFIXES):
        return True
    if _ALLOWED_GENAI_MODEL_ACTION_RE.match(cleaned):
        return True
    if is_master and cleaned in _ALLOWED_MASTER_ONLY_PATHS:
        return True
    return False


_RESPONSES_EXACT_PATHS = frozenset({"/v1/responses", "/responses"})
_ENDPOINT_NOT_ALLOWED_BODY = json.dumps({
    "error": {
        "code": "ENDPOINT_NOT_ALLOWED",
        "message": "Endpoint is not allowed by enterprise gateway policy.",
    }
}).encode("utf-8")
_WEBSOCKET_NOT_ALLOWED_BODY = json.dumps({
    "error": {
        "code": "WEBSOCKET_NOT_ALLOWED",
        "type": "invalid_request_error",
        "message": "WebSocket upgrades are not allowed on /v1/responses by enterprise gateway policy.",
    }
}).encode("utf-8")
_METHOD_NOT_ALLOWED_BODY = json.dumps({
    "error": {
        "code": "METHOD_NOT_ALLOWED",
        "type": "invalid_request_error",
        "message": "Only HTTP POST is allowed on /v1/responses.",
    }
}).encode("utf-8")


def _is_responses_exact_path(raw_path: str) -> bool:
    """True when `raw_path` normalizes to exact `/v1/responses` or `/responses` without traversal."""
    cleaned, has_traversal = _normalize_gateway_route_path(raw_path)
    return (not has_traversal) and cleaned in _RESPONSES_EXACT_PATHS


def _has_websocket_upgrade_header(headers: Any) -> bool:
    """True when an HTTP header mapping or ASGI header list requests a WebSocket upgrade."""
    if not headers:
        return False
    if isinstance(headers, Mapping):
        for k, v in headers.items():
            if str(k).strip().lower() == "upgrade" and "websocket" in str(v or "").lower():
                return True
        return False
    if isinstance(headers, (list, tuple)):
        for pair in headers:
            if not isinstance(pair, (list, tuple)) or len(pair) < 2:
                continue
            raw_k, raw_v = pair[0], pair[1]
            k_str = raw_k.decode("latin-1", errors="ignore") if isinstance(raw_k, (bytes, bytearray)) else str(raw_k)
            if k_str.strip().lower() != "upgrade":
                continue
            v_str = raw_v.decode("latin-1", errors="ignore") if isinstance(raw_v, (bytes, bytearray)) else str(raw_v)
            if "websocket" in v_str.lower():
                return True
    return False


async def admin_ui_lockdown_middleware(request: Request, call_next: Any) -> Any:
    """Block public LiteLLM Admin UI, login, SSO, schema, and non-allowlisted endpoints."""
    req_path = _extract_middleware_request_path(request)
    if is_blocked_public_admin_path(req_path):
        if JSONResponse is not None:
            return JSONResponse({"detail": "Not Found"}, status_code=404)
        if Response is not None:
            return Response(
                content=json.dumps({"detail": "Not Found"}),
                status_code=404,
                media_type="application/json",
            )
        raise HTTPException(status_code=404, detail="Not Found")
    if not is_scim_path(req_path):
        tok = _extract_bearer_token(request) if hasattr(request, "headers") else ""
        if not is_allowed_gateway_path(req_path, is_master=_is_master_key_token(tok)):
            safe_req_path = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", str(req_path).split("?", 1)[0])[:256]
            _log_structured(
                "WARNING",
                "Blocked disallowed gateway route",
                agy_siem_event="policy_rejection",
                http_status=403,
                error_code="ENDPOINT_NOT_ALLOWED",
                path=safe_req_path,
            )
            if JSONResponse is not None:
                return JSONResponse(
                    {
                        "error": {
                            "code": "ENDPOINT_NOT_ALLOWED",
                            "message": "Endpoint is not allowed by enterprise gateway policy.",
                        }
                    },
                    status_code=403,
                    headers={
                        "X-AGY-Error-Code": "ENDPOINT_NOT_ALLOWED",
                        "X-AGY-Triggered-Scope": "request_validation",
                        "X-AGY-Block-Category": "system",
                    },
                )
            raise HTTPException(
                status_code=403,
                detail="ENDPOINT_NOT_ALLOWED: Endpoint is not allowed by enterprise gateway policy.",
            )
        if _is_responses_exact_path(req_path):
            safe_req_path = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", str(req_path).split("?", 1)[0])[:256]
            req_scope = getattr(request, "scope", None)
            is_ws_upgrade = (
                isinstance(req_scope, Mapping)
                and str(req_scope.get("type") or "").strip().lower() == "websocket"
            ) or _has_websocket_upgrade_header(getattr(request, "headers", None))
            if is_ws_upgrade:
                _log_structured(
                    "WARNING",
                    "Blocked WebSocket upgrade on /v1/responses",
                    agy_siem_event="policy_rejection",
                    http_status=426,
                    error_code="WEBSOCKET_NOT_ALLOWED",
                    path=safe_req_path,
                )
                ws_headers = {
                    "X-AGY-Error-Code": "WEBSOCKET_NOT_ALLOWED",
                    "X-AGY-Triggered-Scope": "request_validation",
                    "X-AGY-Block-Category": "system",
                }
                if JSONResponse is not None:
                    return JSONResponse(
                        json.loads(_WEBSOCKET_NOT_ALLOWED_BODY.decode("utf-8")),
                        status_code=426,
                        headers=ws_headers,
                    )
                raise HTTPException(
                    status_code=426,
                    detail="WEBSOCKET_NOT_ALLOWED: WebSocket upgrades are not allowed on /v1/responses by enterprise gateway policy.",
                )
            req_method = str(getattr(request, "method", None) or "GET").strip().upper()
            if req_method != "POST":
                _log_structured(
                    "WARNING",
                    "Blocked disallowed HTTP method on /v1/responses",
                    agy_siem_event="policy_rejection",
                    http_status=405,
                    error_code="METHOD_NOT_ALLOWED",
                    method=req_method,
                    path=safe_req_path,
                )
                method_headers = {
                    "Allow": "POST",
                    "X-AGY-Error-Code": "METHOD_NOT_ALLOWED",
                    "X-AGY-Triggered-Scope": "request_validation",
                    "X-AGY-Block-Category": "system",
                }
                if JSONResponse is not None:
                    return JSONResponse(
                        json.loads(_METHOD_NOT_ALLOWED_BODY.decode("utf-8")),
                        status_code=405,
                        headers=method_headers,
                    )
                raise HTTPException(
                    status_code=405,
                    detail="METHOD_NOT_ALLOWED: Only HTTP POST is allowed on /v1/responses.",
                )
    return await call_next(request)


class _AdminUiLockdownASGI:
    """Pure ASGI middleware that blocks LiteLLM Admin UI & schema endpoints with HTTP 404,
    handles `/scim` relay, and filters `GET /v1/models` and `GET /v1beta/models` per caller.

    Wraps Starlette/FastAPI `middleware_stack` directly so it works safely even when
    registered after ASGI startup (avoiding Starlette's `Cannot add middleware after
    an application has started` RuntimeError and avoiding BaseHTTPMiddleware stream buffering).
    """

    def __init__(
        self,
        app: Any,
        *,
        redis_client: Any = None,
        auth_fn: Any = None,
    ) -> None:
        self.app = app
        self._redis_client = redis_client
        self._auth_fn = auth_fn

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if isinstance(scope, Mapping) and scope.get("type") == "lifespan":
            async def _wrapped_receive() -> Any:
                msg = await receive()
                if isinstance(msg, Mapping) and msg.get("type") == "lifespan.shutdown":
                    try:
                        await shutdown_gateway_resources()
                    except Exception as exc:
                        logger.warning("Gateway lifespan shutdown cleanup error: %s", exc)
                return msg

            async def _wrapped_send(msg: Any) -> None:
                if isinstance(msg, Mapping) and msg.get("type") == "lifespan.startup.complete":
                    try:
                        start_router_sync_listener(force=False)
                    except Exception as exc:
                        logger.warning("Gateway lifespan router sync startup error: %s", exc)
                await send(msg)

            await self.app(scope, _wrapped_receive, _wrapped_send)
            return

        if isinstance(scope, Mapping) and scope.get("type") == "websocket":
            raw_ws_path = str(scope.get("path", ""))
            safe_ws_path = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", raw_ws_path.split("?", 1)[0])[:256]
            _log_structured(
                "WARNING",
                "Blocked WebSocket connection",
                agy_siem_event="policy_rejection",
                http_status=426,
                error_code="WEBSOCKET_NOT_ALLOWED",
                path=safe_ws_path,
            )
            await send({
                "type": "websocket.close",
                "code": 1008,
                "reason": "WEBSOCKET_NOT_ALLOWED",
            })
            return

        if isinstance(scope, Mapping) and scope.get("type") == "http":
            raw_path = str(scope.get("path", ""))
            if is_scim_path(raw_path):
                await _default_scim_relay(scope, receive, send)
                return
            if is_blocked_public_admin_path(raw_path):
                body = b'{"detail":"Not Found"}'
                await send({
                    "type": "http.response.start",
                    "status": 404,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode("ascii")),
                        (b"cache-control", b"no-store"),
                    ],
                })
                await send({"type": "http.response.body", "body": body})
                return
            allowlist_req = _AsgiRequest(scope, receive)
            allowlist_tok = _extract_bearer_token(allowlist_req)
            if not is_allowed_gateway_path(
                raw_path, is_master=_is_master_key_token(allowlist_tok)
            ):
                safe_raw_path = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", str(raw_path).split("?", 1)[0])[:256]
                _log_structured(
                    "WARNING",
                    "Blocked disallowed gateway route",
                    agy_siem_event="policy_rejection",
                    http_status=403,
                    error_code="ENDPOINT_NOT_ALLOWED",
                    path=safe_raw_path,
                )
                body = _ENDPOINT_NOT_ALLOWED_BODY
                await send({
                    "type": "http.response.start",
                    "status": 403,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode("ascii")),
                        (b"cache-control", b"no-store"),
                        (b"x-agy-error-code", b"ENDPOINT_NOT_ALLOWED"),
                        (b"x-agy-triggered-scope", b"request_validation"),
                        (b"x-agy-block-category", b"system"),
                    ],
                })
                await send({"type": "http.response.body", "body": body})
                return
            method = str(scope.get("method") or "GET").upper()
            if _is_responses_exact_path(raw_path):
                safe_resp_path = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", str(raw_path).split("?", 1)[0])[:256]
                if _has_websocket_upgrade_header(scope.get("headers")):
                    _log_structured(
                        "WARNING",
                        "Blocked WebSocket upgrade on /v1/responses",
                        agy_siem_event="policy_rejection",
                        http_status=426,
                        error_code="WEBSOCKET_NOT_ALLOWED",
                        path=safe_resp_path,
                    )
                    ws_body = _WEBSOCKET_NOT_ALLOWED_BODY
                    await send({
                        "type": "http.response.start",
                        "status": 426,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"content-length", str(len(ws_body)).encode("ascii")),
                            (b"cache-control", b"no-store"),
                            (b"x-agy-error-code", b"WEBSOCKET_NOT_ALLOWED"),
                            (b"x-agy-triggered-scope", b"request_validation"),
                            (b"x-agy-block-category", b"system"),
                        ],
                    })
                    await send({"type": "http.response.body", "body": ws_body})
                    return
                if method != "POST":
                    _log_structured(
                        "WARNING",
                        "Blocked disallowed HTTP method on /v1/responses",
                        agy_siem_event="policy_rejection",
                        http_status=405,
                        error_code="METHOD_NOT_ALLOWED",
                        method=method,
                        path=safe_resp_path,
                    )
                    m_body = _METHOD_NOT_ALLOWED_BODY
                    await send({
                        "type": "http.response.start",
                        "status": 405,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"content-length", str(len(m_body)).encode("ascii")),
                            (b"cache-control", b"no-store"),
                            (b"allow", b"POST"),
                            (b"x-agy-error-code", b"METHOD_NOT_ALLOWED"),
                            (b"x-agy-triggered-scope", b"request_validation"),
                            (b"x-agy-block-category", b"system"),
                        ],
                    })
                    await send({"type": "http.response.body", "body": m_body})
                    return
            models_path = is_filtered_models_list_path(raw_path) if method == "GET" else None
            if models_path is not None:
                req = _AsgiRequest(scope, receive)
                header_token = _extract_bearer_token(req)
                if _is_master_key_token(header_token):
                    if models_path in ("/v1/models", "/models"):
                        await _send_models_with_automatic_limits(self.app, scope, receive, send)
                        return
                    if models_path in ("/model/info", "/v1/model/info"):
                        await self.app(scope, receive, send)
                        return
                    status, payload = await _build_filtered_models_response(
                        models_path,
                        req,
                        is_master=True,
                        redis_client=self._redis_client,
                        auth_fn=self._auth_fn,
                    )
                else:
                    status, payload = await _build_filtered_models_response(
                        models_path,
                        req,
                        is_master=False,
                        redis_client=self._redis_client,
                        auth_fn=self._auth_fn,
                    )
                body = json.dumps(payload).encode("utf-8")
                await send({
                    "type": "http.response.start",
                    "status": status,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode("ascii")),
                        (b"cache-control", b"no-store"),
                    ],
                })
                await send({"type": "http.response.body", "body": body})
                return
            if method == "POST":
                try:
                    scope, receive = await _rewrite_genai_effort_asgi_request(
                        scope,
                        receive,
                        redis_client=self._redis_client,
                    )
                except HTTPException as exc:
                    err_status = int(exc.status_code)
                    err_code = (
                        "PAYLOAD_TOO_LARGE"
                        if err_status == 413
                        else "AUTHENTICATION_REQUIRED"
                        if err_status == 401
                        else "REQUEST_REJECTED"
                    )
                    err_body = json.dumps({
                        "error": {
                            "code": err_code,
                            "message": str(exc.detail or err_code),
                        }
                    }).encode("utf-8")
                    err_headers = [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(err_body)).encode("ascii")),
                        (b"cache-control", b"no-store"),
                        (b"x-agy-error-code", err_code.encode("ascii")),
                    ]
                    if err_status == 401:
                        err_headers.append((b"www-authenticate", b"Bearer"))
                    await send({
                        "type": "http.response.start",
                        "status": err_status,
                        "headers": err_headers,
                    })
                    await send({"type": "http.response.body", "body": err_body})
                    return
        await self.app(scope, receive, send)


# ---------------------------------------------------------------------------
# Master-Key Internal Ops (`/agy-internal/*`), SSRF Guard, Filtered Model List,
# and Multi-Worker Redis Pub/Sub Router Sync (`agy:router:sync`)
# ---------------------------------------------------------------------------

ROUTER_SYNC_CHANNEL = "agy:router:sync"
ROUTER_CACHE_EPOCH_KEY = "agy:router:cache_epoch"
CACHE_EPOCH_POLL_INTERVAL_SEC = max(1.0, float(os.getenv("CACHE_EPOCH_POLL_INTERVAL_SEC", "5.0")))
_WORKER_BOOT_PID = os.getpid()
_WORKER_BOOT_UUID: str = str(
    _OTEL_SHARED_STATE.setdefault("worker_boot_uuid", str(uuid.uuid4()))
)
_WORKER_INITIAL_ID = f"{_WORKER_BOOT_PID}-{_WORKER_BOOT_UUID}"
_WORKER_ID = _WORKER_INITIAL_ID
_CACHE_EPOCH_STATE: Dict[str, Any] = _OTEL_SHARED_STATE.setdefault(
    "cache_epoch_state", {"last_seen": None, "last_checked": 0.0}
)
_router_sync_task: Optional[asyncio.Task[Any]] = _OTEL_SHARED_STATE.get("router_sync_task")
_custom_router_reload_hook: Optional[Callable[[], Any]] = None


def _current_worker_id() -> str:
    """Return a PID-qualified worker ID so post-fork sibling workers never collide."""
    if _WORKER_ID != _WORKER_INITIAL_ID:
        return str(_WORKER_ID)
    return f"{os.getpid()}-{_WORKER_BOOT_UUID}"


def _is_production_env() -> bool:
    """Mirror `callbacks._is_production_env()` for fail-fast production startup checks."""
    return bool((os.getenv("K_SERVICE") or "").strip()) or (
        (os.getenv("ENVIRONMENT") or os.getenv("ENV") or os.getenv("NODE_ENV") or "")
        .strip()
        .lower()
        in ("prod", "production")
    )

_BLOCKED_PROBE_HOSTS = frozenset({
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
    "instance-data.ec2.internal",
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "0.0.0.0",
    "::",
})
_BLOCKED_PROBE_HOST_SUFFIXES = (
    ".metadata.google.internal",
    ".metadata.goog",
    ".localhost",
)
_PRIVATE_HOSTNAME_SUFFIXES = (
    ".internal",
    ".local",
    ".lan",
    ".corp",
    ".home",
    ".p.googleapis.com",
)
_AWS_IPV6_METADATA = ipaddress.ip_address("fd00:ec2::254")
_CGNAT_NET_V4 = ipaddress.ip_network("100.64.0.0/10")
_SECRET_REDACTION_PATTERNS: Tuple[Tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"sk-[A-Za-z0-9_-]{8,}"), "[REDACTED_KEY]"),
    (re.compile(r"AIza[A-Za-z0-9_-]{16,}"), "[REDACTED_KEY]"),
    (re.compile(r"xai-[A-Za-z0-9_-]{8,}"), "[REDACTED_KEY]"),
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r'("api_key"\s*:\s*")[^"]+(")', re.IGNORECASE), r"\1[REDACTED]\2"),
    (re.compile(r"(api_key=)[^&\s]+", re.IGNORECASE), r"\1[REDACTED]"),
)


_TRAILING_DOC_LINK_RE = re.compile(
    r"""\s*(?:For more information(?:,\s*see)?|Learn more(?: at)?|More info(?:rmation)?|See(?: also)?|Refer to)\s*:?\s*(?:https?://\S*)?\.?\s*$""",
    re.IGNORECASE,
)
_TRAILING_PARTIAL_URL_RE = re.compile(
    r"""\s*(?:(?:for more information|learn more|see|visit|at|refer to)\s*:?\s*)?https?://\S*$""",
    re.IGNORECASE,
)
_LITELLM_WRAPPER_PREFIX_RE = re.compile(
    r"""^(?:litellm\.[A-Za-z0-9_]+:\s*)+(?:[A-Za-z0-9_]+Exception\s*[-:]\s*)?""",
    re.IGNORECASE,
)
_PROVIDER_EXCEPTION_PREFIX_RE = re.compile(
    r"""^(?:Vertex_aiException|OpenAIException|AnthropicException|BedrockException)\s*[-:]\s*""",
    re.IGNORECASE,
)
_PY_BYTES_JSON_START_RE = re.compile(r"""(?<![A-Za-z0-9_])b(['"])(?=\s*[\[{])""")
_JSON_MESSAGE_QUOTED_RE = re.compile(r'"message"\s*:\s*"((?:\\.|[^"\\])*)"')
_JSON_MESSAGE_TRUNCATED_RE = re.compile(r'"message"\s*:\s*"((?:\\.|[^"\\])+)')
_EMBEDDED_HTTP_CODE_RE = re.compile(r'"code"\s*:\s*(\d{3})\b')


def _unescape_py_bytes_fragment(fragment: str) -> str:
    def _repl(m: re.Match[str]) -> str:
        esc = m.group(1)
        if esc == "n":
            return "\n"
        if esc == "r":
            return "\r"
        if esc == "t":
            return "\t"
        if esc == "'":
            return "'"
        if esc == '"':
            return '"'
        if esc == "\\":
            return "\\"
        return m.group(0)

    return re.sub(r"\\([nrt'\"\\])", _repl, fragment)


def _strip_doc_link_fluff(text: str, *, truncated: bool = False) -> str:
    cleaned = text.strip()
    if not cleaned:
        return ""
    stripped = _TRAILING_DOC_LINK_RE.sub("", cleaned).strip()
    if stripped:
        cleaned = stripped
    if truncated:
        no_url = _TRAILING_PARTIAL_URL_RE.sub("", cleaned).strip()
        if no_url:
            cleaned = no_url
    return cleaned


def _truncate_cleanly(text: str, max_len: int = 400) -> str:
    cleaned = text.strip()
    if len(cleaned) <= max_len:
        return cleaned
    if max_len <= 0:
        return ""
    head = cleaned[:max_len]

    best_sentence_end = -1
    for m in re.finditer(r"[.!?](?=\s|$)", head):
        end_pos = m.end()
        if end_pos == len(head) and len(cleaned) > max_len and not cleaned[max_len].isspace():
            continue
        best_sentence_end = end_pos
    min_sentence_len = min(60, max(20, max_len // 3))
    if best_sentence_end >= min_sentence_len:
        candidate = _strip_doc_link_fluff(head[:best_sentence_end].strip())
        if candidate:
            return candidate

    cut_mid_token = len(cleaned) > max_len and not cleaned[max_len].isspace()
    work = head
    if cut_mid_token:
        ws = work.rfind(" ")
        if ws > 20:
            work = work[:ws]
    work = _strip_doc_link_fluff(work, truncated=True)
    work = work.rstrip(" ,;:-")
    if not work:
        return head.strip()
    if work[-1] in ".!?":
        return work[:max_len]
    if len(work) + 3 <= max_len:
        return f"{work}..."
    ws2 = work[: max(1, max_len - 3)].rfind(" ")
    if ws2 > 20:
        trimmed = work[:ws2].rstrip(" ,;:-")
        if trimmed:
            return f"{trimmed}..."
    return work[:max_len].strip()


def _extract_json_error_message(obj: Any) -> Optional[str]:
    if isinstance(obj, list):
        for item in obj:
            found = _extract_json_error_message(item)
            if found:
                return found
        return None
    if isinstance(obj, dict):
        err = obj.get("error")
        if isinstance(err, dict):
            found = _extract_json_error_message(err)
            if found:
                return found
        elif isinstance(err, str) and err.strip():
            return err.strip()
        for key in ("message", "detail", "error_description"):
            val = obj.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return None


def _extract_message_from_json_text(candidate: str) -> Tuple[Optional[str], bool]:
    decoder = json.JSONDecoder()
    for m_start in re.finditer(r"[\[{]", candidate):
        try:
            obj, _ = decoder.raw_decode(candidate, m_start.start())
        except Exception:
            continue
        extracted = _extract_json_error_message(obj)
        if extracted:
            return extracted, False

    m_msg = _JSON_MESSAGE_QUOTED_RE.search(candidate)
    if m_msg:
        raw_val = m_msg.group(1)
        try:
            decoded = json.loads(f'"{raw_val}"')
            if isinstance(decoded, str) and decoded.strip():
                return decoded.strip(), False
        except Exception:
            unesc = _unescape_py_bytes_fragment(raw_val).strip()
            if unesc:
                return unesc, False

    m_trunc = _JSON_MESSAGE_TRUNCATED_RE.search(candidate)
    if m_trunc:
        raw_val = m_trunc.group(1)
        unesc = _unescape_py_bytes_fragment(raw_val).strip()
        if unesc:
            return unesc, True

    return None, False


def _unwrap_py_bytes_json(text: str) -> Tuple[Optional[str], bool]:
    m = _PY_BYTES_JSON_START_RE.search(text)
    if not m:
        return None, False
    quote_char = m.group(1)
    start = m.start()
    content_start = m.end()
    i = content_start
    n = len(text)
    end_quote: Optional[int] = None
    while i < n:
        ch = text[i]
        if ch == "\\":
            i += 2
            continue
        if ch == quote_char:
            end_quote = i
            break
        i += 1

    if end_quote is not None:
        lit = text[start : end_quote + 1]
        lit_safe = lit.replace("\r", "\\r").replace("\n", "\\n")
        decoded_text: Optional[str] = None
        try:
            val = ast.literal_eval(lit_safe)
            if isinstance(val, bytes):
                decoded_text = val.decode("utf-8", errors="replace")
        except Exception:
            decoded_text = _unescape_py_bytes_fragment(text[content_start:end_quote])

        if decoded_text is not None:
            # Handle hand-crafted fixtures with an unescaped quote inside the message
            # when a later closing quote exists after a JSON closing bracket.
            if not _extract_message_from_json_text(decoded_text)[0]:
                later_q = text.rfind(quote_char)
                if later_q > end_quote:
                    wider = _unescape_py_bytes_fragment(text[content_start:later_q])
                    if _extract_message_from_json_text(wider)[0]:
                        return wider, False
            return decoded_text, False

    return _unescape_py_bytes_fragment(text[content_start:]), True


def _extract_clean_upstream_error(raw_msg: str, max_len: int = 400) -> str:
    """Extract a clean, human-readable message from raw LiteLLM / Vertex AI exceptions.

    Unwraps Python byte-literal JSON bodies (e.g. `b'[{\\n "error": {"code": 404, "message": ...}}'`),
    parses embedded JSON error payloads (with regex fallback for truncated payloads),
    strips trailing documentation-link fluff, redacts secrets, and trims at clean
    sentence/word boundaries without mid-URL slicing.
    """
    text = str(raw_msg or "").strip()
    if not text:
        return ""

    extracted: Optional[str] = None
    was_truncated = False

    current = text
    for _ in range(2):
        unwrapped, bytes_trunc = _unwrap_py_bytes_json(current)
        if unwrapped is not None:
            was_truncated = was_truncated or bytes_trunc
            msg, msg_trunc = _extract_message_from_json_text(unwrapped)
            was_truncated = was_truncated or msg_trunc
            if msg:
                extracted = msg
                current = msg
                continue
            extracted = unwrapped
            break

        msg, msg_trunc = _extract_message_from_json_text(current)
        if msg:
            was_truncated = was_truncated or msg_trunc
            extracted = msg
            current = msg
            continue
        break

    result = extracted if extracted is not None else text
    result = _LITELLM_WRAPPER_PREFIX_RE.sub("", result).strip()
    result = _PROVIDER_EXCEPTION_PREFIX_RE.sub("", result).strip()

    for rx, repl in _SECRET_REDACTION_PATTERNS:
        result = rx.sub(repl, result)

    result = re.sub(r"[\r\n\t]+", " ", result)
    result = re.sub(r" {2,}", " ", result).strip()
    result = _strip_doc_link_fluff(result, truncated=was_truncated)
    return _truncate_cleanly(result, max_len=max_len)


def _sanitize_error_message(raw: Any, max_len: int = 400) -> str:
    text = str(raw or "").strip()
    for rx, repl in _SECRET_REDACTION_PATTERNS:
        text = rx.sub(repl, text)
    text = re.sub(r"[\r\n\t]+", " ", text).strip()
    return _truncate_cleanly(text, max_len=max_len)


def _get_expected_master_key() -> str:
    key = (os.getenv("LITELLM_MASTER_KEY") or "").strip()
    if key:
        return key
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    if proxy_server is not None:
        return str(getattr(proxy_server, "master_key", "") or "").strip()
    return ""


def _is_master_key_token(token: str) -> bool:
    expected = _get_expected_master_key()
    return bool(expected and token and hmac.compare_digest(token, expected))


def _extract_master_key_token(request: Any) -> str:
    raw_headers = getattr(request, "headers", None) or {}
    headers = {str(k).strip().lower(): str(v).strip() for k, v in raw_headers.items()}
    auth_hdr = headers.get("authorization", "")
    if auth_hdr.lower().startswith("bearer "):
        return auth_hdr[7:].strip()
    api_key_hdr = headers.get("x-api-key", "")
    if api_key_hdr:
        return api_key_hdr
    return ""


def _require_master_key(request: Any) -> str:
    """Require constant-time match against LITELLM_MASTER_KEY (Authorization Bearer or x-api-key)."""
    expected = _get_expected_master_key()
    if not expected:
        raise HTTPException(
            status_code=403,
            detail="LITELLM_MASTER_KEY is not configured on this gateway.",
        )
    token = _extract_master_key_token(request)
    if not token:
        raise HTTPException(
            status_code=401,
            detail="Master key authentication required.",
        )
    if not hmac.compare_digest(token, expected):
        raise HTTPException(
            status_code=403,
            detail="Invalid master key.",
        )
    return token


def _unwrap_ip(ip_obj: Any) -> Any:
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped is not None:
            return ip_obj.ipv4_mapped
        if ip_obj.sixtofour is not None:
            return ip_obj.sixtofour
    return ip_obj


def _classify_ip_for_probe(ip_obj: Any) -> Tuple[str, str]:
    """Classify an IP address into ('forbidden' | 'private' | 'public', reason)."""
    ip = _unwrap_ip(ip_obj)
    if ip == _AWS_IPV6_METADATA:
        return "forbidden", "Cloud metadata IPv6 address is unconditionally blocked."
    if ip.is_loopback:
        return "forbidden", "Loopback addresses are unconditionally blocked."
    if ip.is_link_local:
        return "forbidden", "Link-local and cloud metadata addresses (169.254.0.0/16, fe80::/10) are unconditionally blocked."
    if ip.is_unspecified:
        return "forbidden", "Unspecified addresses (0.0.0.0, ::) are unconditionally blocked."
    if ip.is_multicast:
        return "forbidden", "Multicast addresses are unconditionally blocked."
    if ip.is_private or ip.is_reserved:
        return "private", "Private/RFC1918 addresses require allowPrivateVpc=true."
    if isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NET_V4:
        return "private", "CGNAT/shared private addresses (100.64.0.0/10) require allowPrivateVpc=true."
    return "public", ""


def _matches_private_host_allowlist(
    host: str,
    resolved_ips: List[Any],
    allowed_hosts: Iterable[str],
) -> bool:
    patterns = [str(p).strip().lower().rstrip(".") for p in allowed_hosts if str(p or "").strip()]
    if not patterns:
        return True
    unwrapped_ips = [_unwrap_ip(ip) for ip in resolved_ips]
    for pat in patterns:
        if "/" in pat:
            try:
                net = ipaddress.ip_network(pat, strict=False)
                if any(ip.version == net.version and ip in net for ip in unwrapped_ips):
                    return True
            except ValueError:
                continue
        elif pat.startswith("*."):
            suffix = pat[1:]  # ".corp.internal"
            base = pat[2:]
            if host == base or host.endswith(suffix):
                return True
        else:
            if host == pat:
                return True
            try:
                pat_ip = _unwrap_ip(ipaddress.ip_address(pat))
                if any(ip == pat_ip for ip in unwrapped_ips):
                    return True
            except ValueError:
                pass
    return False


_PINNED_DNS_LOCK: threading.RLock = _OTEL_SHARED_STATE.setdefault(
    "pinned_dns_lock", threading.RLock()
)
_PINNED_DNS_STATE: Dict[str, Any] = _OTEL_SHARED_STATE.setdefault(
    "pinned_dns_state", {"refcount": 0, "orig": None, "hosts": {}}
)
_PINNED_DNS_HOST_LOCKS: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, Dict[str, asyncio.Lock]]" = (
    _OTEL_SHARED_STATE.setdefault("pinned_dns_host_locks", weakref.WeakKeyDictionary())
)

_BLOCKED_PROBE_PARAM_KEYS = frozenset({
    "vertex_credentials",
    "base_url",
    "aws_endpoint_url",
    "vertex_api_base",
    "ollama_base_url",
    "api_base_url",
    "endpoint_url",
    "client",
    "aclient",
    "http_client",
    "extra_body",
    "extra_query",
    "metadata",
    "mock_response",
    "guardrails",
    "callbacks",
    "success_callback",
    "failure_callback",
    "router_settings_override",
    "litellm_params",
    "ssl_verify",
    "ssl_certificate",
    "ca_certs",
})
_BLOCKED_PROBE_URL_LIKE_KEY_RE = re.compile(
    r"(?:^|_)(?:url|base|endpoint|credentials?)$",
    re.IGNORECASE,
)
_ALLOWED_PROBE_INPUT_KEYS = frozenset({
    "model",
    "api_base",
    "api_version",
    "api_key",
    "vertex_project",
    "vertex_location",
    "aws_region_name",
    "custom_llm_provider",
    "extra_headers",
    "organization",
    "provider",
    "agy_secret_ref",
    "litellm_credential_name",
    "auth_header_name",
    "auth_header_prefix",
    "agy_auth_header_name",
    "agy_auth_header_prefix",
})
_ALLOWED_PROBE_CREDENTIAL_KEYS = frozenset({
    "api_key",
    "api_version",
    "api_base",
    "aws_access_key_id",
    "aws_secret_access_key",
    "aws_session_token",
    "aws_region_name",
    "vertex_project",
    "vertex_location",
})
_ALLOWED_PROBE_FORWARD_KEYS = frozenset({
    "model",
    "api_base",
    "api_version",
    "api_key",
    "vertex_project",
    "vertex_location",
    "aws_region_name",
    "aws_access_key_id",
    "aws_secret_access_key",
    "aws_session_token",
    "custom_llm_provider",
    "extra_headers",
    "organization",
})
_BLOCKED_PROBE_HEADERS = frozenset({
    "metadata-flavor",
    "authorization",
    "proxy-authorization",
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "upgrade",
    "x-vertex-ai-llm-shared-request-type",
    "x-vertex-ai-llm-request-type",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
    "x-goog-iap-jwt-assertion",
    "x-client-cert-present",
    "x-client-cert-chain-verified",
    "x-client-cert-leaf",
    "x-client-cert-subject-dn",
    "x-client-cert-sha256-fingerprint",
})
_APPROVED_PROVIDER_PROBE_HOSTS: Dict[str, Tuple[str, ...]] = {
    "openai": ("api.openai.com",),
    "anthropic": ("api.anthropic.com",),
    "google": (
        "generativelanguage.googleapis.com",
        "aiplatform.googleapis.com",
        "*.aiplatform.googleapis.com",
        "*.prediction.vertexai.goog",
    ),
    "vertex_ai": (
        "aiplatform.googleapis.com",
        "*.aiplatform.googleapis.com",
        "*.prediction.vertexai.goog",
        "generativelanguage.googleapis.com",
    ),
    "vertex_ai_beta": (
        "aiplatform.googleapis.com",
        "*.aiplatform.googleapis.com",
        "*.prediction.vertexai.goog",
    ),
    "azure": (
        "*.openai.azure.com",
        "*.cognitiveservices.azure.com",
        "*.services.ai.azure.com",
        "*.inference.ai.azure.com",
        "models.inference.ai.azure.com",
    ),
    "azure_openai": (
        "*.openai.azure.com",
        "*.cognitiveservices.azure.com",
        "*.services.ai.azure.com",
        "*.inference.ai.azure.com",
        "models.inference.ai.azure.com",
    ),
    "bedrock": ("*.amazonaws.com",),
    "aws_bedrock": ("*.amazonaws.com",),
    "xai": ("api.x.ai",),
    "mistral": ("api.mistral.ai",),
    "deepseek": ("api.deepseek.com",),
    "groq": ("api.groq.com",),
    "together": ("api.together.xyz",),
    "together_ai": ("api.together.xyz",),
    "openrouter": ("openrouter.ai",),
    "cohere": ("api.cohere.com", "api.cohere.ai"),
    "fireworks": ("api.fireworks.ai",),
    "fireworks_ai": ("api.fireworks.ai",),
    "perplexity": ("api.perplexity.ai",),
    "cerebras": ("api.cerebras.ai",),
    "sambanova": ("api.sambanova.ai",),
    "moonshot": ("api.moonshot.ai", "api.moonshot.cn"),
    "qwen": ("dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"),
    "zai": ("open.bigmodel.cn", "api.z.ai"),
    "minimax": ("api.minimax.chat", "api.minimaxi.chat"),
    "writer": ("api.writer.com",),
    "ai21": ("api.ai21.com",),
}


def _get_unpinned_getaddrinfo() -> Callable[..., List[Any]]:
    with _PINNED_DNS_LOCK:
        orig = _PINNED_DNS_STATE.get("orig")
        if callable(orig):
            return orig
        return socket.getaddrinfo


def _pinned_getaddrinfo_wrapper(
    q_host: Any,
    q_port: Any,
    family: int = 0,
    type: int = 0,  # noqa: A002
    proto: int = 0,
    flags: int = 0,
) -> List[Any]:
    host_str = (
        q_host.decode("ascii", errors="ignore")
        if isinstance(q_host, (bytes, bytearray))
        else str(q_host or "")
    ).strip().lower().rstrip(".")
    with _PINNED_DNS_LOCK:
        pinned_ips = list(_PINNED_DNS_STATE["hosts"].get(host_str) or ())
        orig = _PINNED_DNS_STATE.get("orig")
    if pinned_ips:
        if q_port is None:
            port_int = 0
        elif isinstance(q_port, int):
            port_int = q_port
        else:
            p_str = (
                q_port.decode("ascii", errors="ignore")
                if isinstance(q_port, (bytes, bytearray))
                else str(q_port)
            ).strip()
            if p_str.isdigit():
                port_int = int(p_str)
            elif p_str.lower() == "https":
                port_int = 443
            elif p_str.lower() == "http":
                port_int = 80
            else:
                port_int = socket.getservbyname(p_str)
        eff_type = type or socket.SOCK_STREAM
        eff_proto = proto or (socket.IPPROTO_TCP if eff_type == socket.SOCK_STREAM else 0)
        out: List[Any] = []
        for ip_s in pinned_ips:
            ip_obj = ipaddress.ip_address(ip_s)
            ip_fam = socket.AF_INET6 if ip_obj.version == 6 else socket.AF_INET
            if family in (0, socket.AF_UNSPEC, ip_fam):
                sockaddr = (ip_s, port_int, 0, 0) if ip_fam == socket.AF_INET6 else (ip_s, port_int)
                out.append((ip_fam, eff_type, eff_proto, "", sockaddr))
        if out:
            return out
        raise socket.gaierror(socket.EAI_NONAME, f"No pinned address matching family for '{host_str}'")
    if callable(orig):
        return orig(q_host, q_port, family, type, proto, flags)
    raise socket.gaierror(socket.EAI_FAIL, "DNS resolver unavailable")


@asynccontextmanager
async def _pin_probe_dns(
    host: Optional[str],
    ips: Optional[List[str]],
) -> AsyncIterator[None]:
    """Pin `socket.getaddrinfo` for `host` to pre-validated `ips` (serialized per host)."""
    norm_host = str(host or "").strip().lower().rstrip(".")
    pin_list = [str(ip).strip() for ip in (ips or []) if str(ip).strip()]
    if not norm_host or not pin_list:
        yield
        return
    try:
        ipaddress.ip_address(norm_host)
        yield
        return
    except ValueError:
        pass
    loop = asyncio.get_running_loop()
    with _PINNED_DNS_LOCK:
        per_loop = _PINNED_DNS_HOST_LOCKS.get(loop)
        if per_loop is None:
            per_loop = {}
            _PINNED_DNS_HOST_LOCKS[loop] = per_loop
        host_lock = per_loop.get(norm_host)
        if host_lock is None:
            host_lock = asyncio.Lock()
            per_loop[norm_host] = host_lock
    async with host_lock:
        with _PINNED_DNS_LOCK:
            if _PINNED_DNS_STATE["refcount"] == 0:
                _PINNED_DNS_STATE["orig"] = socket.getaddrinfo
                socket.getaddrinfo = _pinned_getaddrinfo_wrapper  # type: ignore[assignment]
            _PINNED_DNS_STATE["refcount"] += 1
            _PINNED_DNS_STATE["hosts"][norm_host] = pin_list
        try:
            yield
        finally:
            with _PINNED_DNS_LOCK:
                _PINNED_DNS_STATE["hosts"].pop(norm_host, None)
                _PINNED_DNS_STATE["refcount"] = max(0, int(_PINNED_DNS_STATE["refcount"]) - 1)
                if _PINNED_DNS_STATE["refcount"] == 0 and callable(_PINNED_DNS_STATE.get("orig")):
                    socket.getaddrinfo = _PINNED_DNS_STATE["orig"]  # type: ignore[assignment]
                    _PINNED_DNS_STATE["orig"] = None


def _normalize_probe_url_parts(raw_url: str) -> Optional[Tuple[str, str, int, str]]:
    try:
        parsed = urlparse(str(raw_url or "").strip())
    except Exception:
        return None
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if scheme not in ("https", "http") or not host:
        return None
    try:
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError:
        return None
    path = re.sub(r"/+", "/", parsed.path or "").rstrip("/")
    return scheme, host, port, path


def _api_base_matches_bound(candidate_url: str, bound_url: str) -> bool:
    cand = _normalize_probe_url_parts(candidate_url)
    bound = _normalize_probe_url_parts(bound_url)
    if cand is None or bound is None:
        return False
    if cand[:3] != bound[:3]:
        return False
    return cand[3] == bound[3] or (bool(bound[3]) and cand[3].startswith(bound[3] + "/"))


def _collect_router_bound_api_bases(
    *,
    secret_ref: Optional[str] = None,
    credential_name: Optional[str] = None,
) -> List[str]:
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    llm_router = getattr(proxy_server, "llm_router", None) if proxy_server is not None else None
    model_list = getattr(llm_router, "model_list", None) if llm_router is not None else None
    if not isinstance(model_list, list):
        return []
    out: List[str] = []
    for entry in model_list:
        if not isinstance(entry, Mapping):
            continue
        lp = entry.get("litellm_params")
        if not isinstance(lp, Mapping):
            continue
        matched = False
        if secret_ref and str(lp.get("agy_secret_ref") or "").strip() == secret_ref:
            matched = True
        if credential_name and str(lp.get("litellm_credential_name") or "").strip() == credential_name:
            matched = True
        if matched:
            base = str(lp.get("api_base") or "").strip()
            if base and base not in out:
                out.append(base)
    return out


def _matches_host_patterns(host: str, patterns: Iterable[str]) -> bool:
    h = host.strip().lower().rstrip(".")
    for raw_pat in patterns:
        pat = str(raw_pat or "").strip().lower().rstrip(".")
        if not pat:
            continue
        if pat.startswith("*."):
            suffix = pat[1:]
            base = pat[2:]
            if h == base or h.endswith(suffix):
                return True
        elif h == pat:
            return True
    return False


def _verify_secret_probe_api_base(
    api_base: str,
    *,
    resolved_ips: List[str],
    model_name: str,
    explicit_provider: Optional[str],
    custom_llm_provider: Optional[str],
    allow_private_vpc: bool,
    allowed_private_hosts: List[str],
    bound_api_bases: List[str],
) -> Tuple[bool, str]:
    """Refuse sending a stored vault secret to an unapproved or non-matching `api_base`."""
    parts = _normalize_probe_url_parts(api_base)
    if parts is None:
        return False, "api_base is not a valid URL."
    scheme, host, _port, _path = parts
    ip_objs: List[Any] = []
    for ip_s in resolved_ips:
        try:
            ip_objs.append(ipaddress.ip_address(ip_s))
        except ValueError:
            pass

    if bound_api_bases:
        if any(_api_base_matches_bound(api_base, b) for b in bound_api_bases):
            return True, ""
        return (
            False,
            f"Refusing to probe stored credential against non-matching api_base host '{host}'.",
        )

    env_approved = [
        p.strip()
        for p in (os.getenv("APPROVED_MODEL_API_BASE_HOSTS") or "").split(",")
        if p.strip()
    ]
    if env_approved and _matches_private_host_allowlist(host, ip_objs, env_approved):
        return True, ""

    if allow_private_vpc and allowed_private_hosts:
        if _matches_private_host_allowlist(host, ip_objs, allowed_private_hosts):
            return True, ""

    exp_prov = str(explicit_provider or "").strip().lower()
    if exp_prov in ("custom_openai", "openai_compatible_custom"):
        return (
            False,
            f"Refusing to probe stored credential against unapproved custom api_base host '{host}'.",
        )

    if scheme == "https":
        model_prefix = str(model_name or "").strip().lower().split("/", 1)[0] if "/" in str(model_name or "") else ""
        clp = str(custom_llm_provider or "").strip().lower()
        provider_key = ""
        for cand in (exp_prov, model_prefix, clp):
            if cand and cand in _APPROVED_PROVIDER_PROBE_HOSTS:
                provider_key = cand
                break
        if provider_key and _matches_host_patterns(host, _APPROVED_PROVIDER_PROBE_HOSTS[provider_key]):
            return True, ""

    return (
        False,
        f"Refusing to probe stored credential against unapproved api_base host '{host}'.",
    )


def resolve_and_validate_probe_api_base(
    raw_url: str,
    *,
    allow_private_vpc: bool = False,
    allowed_private_hosts: Optional[Iterable[str]] = None,
    resolver: Optional[Callable[[str, int], List[Any]]] = None,
) -> Tuple[bool, str, Optional[str], Optional[List[str]]]:
    """Validate an upstream `api_base` URL and return `(ok, error, host, validated_ips)`."""
    if not isinstance(raw_url, str) or not raw_url.strip():
        return False, "api_base must be a non-empty URL string.", None, None
    cleaned = raw_url.strip()
    if len(cleaned) > 2048 or any(ch in cleaned for ch in ("\r", "\n", "\0", "\t", " ")):
        return False, "api_base contains invalid whitespace, control characters, or exceeds max length.", None, None

    try:
        parsed = urlparse(cleaned)
    except Exception:
        return False, "api_base is not a valid URL.", None, None

    scheme = (parsed.scheme or "").lower()
    if scheme not in ("https", "http"):
        return False, f"Unsupported URL scheme '{scheme or 'none'}'; only https (or http for opt-in private VPC) is permitted.", None, None
    if scheme == "http" and not allow_private_vpc:
        return False, "Plaintext http:// endpoints are blocked unless allowPrivateVpc is enabled.", None, None
    if parsed.username or parsed.password:
        return False, "Embedded credentials in api_base URL are forbidden.", None, None

    raw_host = (parsed.hostname or "").strip().lower()
    host = raw_host.rstrip(".")
    if not host:
        return False, "api_base is missing a valid hostname.", None, None

    if host in _BLOCKED_PROBE_HOSTS or any(host.endswith(sfx) for sfx in _BLOCKED_PROBE_HOST_SUFFIXES):
        return False, f"Host '{host}' is unconditionally blocked by SSRF protection.", None, None

    try:
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError:
        return False, "api_base contains an invalid port.", None, None

    allowed_list = [str(h).strip() for h in (allowed_private_hosts or []) if str(h or "").strip()]

    # Case 1: IP literal host
    try:
        ip_literal = ipaddress.ip_address(host)
    except ValueError:
        ip_literal = None

    if ip_literal is not None:
        cls, reason = _classify_ip_for_probe(ip_literal)
        if cls == "forbidden":
            return False, reason, None, None
        if cls == "private":
            if not allow_private_vpc:
                return False, reason, None, None
            if allowed_list and not _matches_private_host_allowlist(host, [ip_literal], allowed_list):
                return False, f"Private endpoint '{host}' is not in allowedPrivateHosts.", None, None
            return True, "", host, [str(_unwrap_ip(ip_literal))]
        if scheme == "http":
            return False, "Plaintext http:// is only allowed for private VPC endpoints, not public IPs.", None, None
        return True, "", host, [str(_unwrap_ip(ip_literal))]

    # Case 2: Hostname — check private hostname heuristics and resolve DNS (never via pinned wrapper)
    looks_private_host = ("." not in host) or any(host.endswith(sfx) for sfx in _PRIVATE_HOSTNAME_SUFFIXES)
    if looks_private_host and not allow_private_vpc:
        return False, f"Private/internal hostname '{host}' requires allowPrivateVpc=true.", None, None

    try:
        if resolver is not None:
            addr_infos = resolver(host, port)
        else:
            addr_infos = _get_unpinned_getaddrinfo()(host, port, type=socket.SOCK_STREAM)
    except Exception as exc:
        return False, f"DNS resolution failed for host '{host}': {type(exc).__name__}.", None, None

    resolved_ips: List[Any] = []
    for info in addr_infos or []:
        sockaddr = info[4] if isinstance(info, (tuple, list)) and len(info) >= 5 else info
        ip_str = sockaddr[0] if isinstance(sockaddr, (tuple, list)) and sockaddr else str(sockaddr)
        ip_str = ip_str.split("%", 1)[0].strip()
        if not ip_str:
            continue
        try:
            resolved_ips.append(ipaddress.ip_address(ip_str))
        except ValueError:
            continue

    if not resolved_ips:
        return False, f"DNS resolution returned no usable IP addresses for host '{host}'.", None, None

    saw_private = False
    for ip_obj in resolved_ips:
        cls, reason = _classify_ip_for_probe(ip_obj)
        if cls == "forbidden":
            return False, f"DNS for '{host}' resolved to a forbidden address: {reason}", None, None
        if cls == "private":
            saw_private = True

    if saw_private:
        if not allow_private_vpc:
            return False, f"Host '{host}' resolves to a private/RFC1918 IP address and allowPrivateVpc is disabled.", None, None
        if allowed_list and not _matches_private_host_allowlist(host, resolved_ips, allowed_list):
            return False, f"Private endpoint '{host}' is not in allowedPrivateHosts.", None, None
    else:
        if looks_private_host and allowed_list and not _matches_private_host_allowlist(host, resolved_ips, allowed_list):
            return False, f"Private endpoint '{host}' is not in allowedPrivateHosts.", None, None
        if scheme == "http":
            return False, "Plaintext http:// is only allowed for private VPC endpoints, not public hosts.", None, None

    unique_ips = list(dict.fromkeys(str(_unwrap_ip(ip)) for ip in resolved_ips))
    return True, "", host, unique_ips


def validate_probe_api_base(
    raw_url: str,
    *,
    allow_private_vpc: bool = False,
    allowed_private_hosts: Optional[Iterable[str]] = None,
    resolver: Optional[Callable[[str, int], List[Any]]] = None,
) -> Tuple[bool, str]:
    """Validate an upstream `api_base` URL against SSRF, metadata, loopback, and DNS rebinding."""
    ok, err, _, _ = resolve_and_validate_probe_api_base(
        raw_url,
        allow_private_vpc=allow_private_vpc,
        allowed_private_hosts=allowed_private_hosts,
        resolver=resolver,
    )
    return ok, err


def _extract_exc_http_status(exc: Any) -> Optional[int]:
    for obj in (exc, getattr(exc, "response", None)):
        if obj is None:
            continue
        for attr in ("status_code", "http_status", "code"):
            val = getattr(obj, attr, None)
            if isinstance(val, int) and 400 <= val <= 599:
                return val
    return None


def _classify_secret_manager_error(exc: Exception) -> Tuple[int, str, str, str]:
    if isinstance(exc, ValueError):
        return (
            403,
            "SECRET_ACCESS_DENIED",
            _sanitize_error_message(str(exc)),
            "Ensure the Secret Manager reference matches projects/<GCP_PROJECT_ID>/secrets/agy-ext-<name>/versions/<version>.",
        )
    status = _extract_exc_http_status(exc)
    exc_name = type(exc).__name__.lower()
    if status == 403:
        return (
            403,
            "SECRET_ACCESS_DENIED",
            "Gateway service account lacks Secret Manager read access for this secret.",
            "Grant roles/secretmanager.secretAccessor on this agy-ext-* secret to the Gateway service account.",
        )
    if status == 404:
        return (
            404,
            "SECRET_VERSION_NOT_FOUND",
            "Secret or secret version was not found in GCP Secret Manager.",
            "Verify the secret exists in the gateway GCP project and has an enabled version.",
        )
    if status == 504 or "timeout" in exc_name:
        return (
            504,
            "TIMEOUT",
            "Timed out accessing GCP Secret Manager.",
            "Check VPC/Private Google Access connectivity to secretmanager.googleapis.com.",
        )
    return (
        502,
        "UPSTREAM_ERROR",
        f"Failed to read secret from GCP Secret Manager ({type(exc).__name__}).",
        "Verify Secret Manager API enablement and Gateway ADC credentials.",
    )


_DEFAULT_VERTEX_FALLBACK_REGIONS: Tuple[str, ...] = (
    "global",
    "us-central1",
    "us-east5",
    "europe-west1",
)
_VERTEX_LOCATION_PATH_RE = re.compile(r"locations/([a-z0-9-]+)/publishers", re.IGNORECASE)
_VERTEX_LOCATION_PROSE_RE = re.compile(
    r"\b(?:vertex(?:\s+ai)?\s+)?(?:location|region)\s+['\"`]?([a-z]{2,}-[a-z0-9-]+|global)['\"`]?",
    re.IGNORECASE,
)
_VERTEX_PUBLISHER_MODEL_RE = re.compile(
    r"publishers/([a-z0-9_-]+)/models/([a-z0-9._@-]+)",
    re.IGNORECASE,
)
_VERTEX_PARTNER_PUBLISHERS = frozenset({
    "anthropic",
    "mistral",
    "mistralai",
    "meta",
    "deepseek",
    "deepseek-ai",
    "openai",
    "xai",
    "ai21",
    "cohere",
    "qwen",
    "zai",
    "zai-org",
    "moonshot",
    "minimax",
})
_VERTEX_PARTNER_NAME_RE = re.compile(
    r"\b(?:anthropic|mistral(?:ai)?|meta|deepseek(?:-ai)?|openai|xai|"
    r"claude-[a-z0-9._-]+|llama-?[0-9][a-z0-9._-]*|mistral-[a-z0-9._-]+|"
    r"deepseek-[a-z0-9._-]+|grok-[a-z0-9._-]+)\b",
    re.IGNORECASE,
)


def _extract_embedded_http_status(raw_msg: str) -> Optional[int]:
    m = _EMBEDDED_HTTP_CODE_RE.search(raw_msg)
    if not m:
        return None
    try:
        code = int(m.group(1))
    except ValueError:
        return None
    return code if 400 <= code <= 599 else None


def _extract_vertex_location(msg_lower: str, location: Optional[str] = None) -> Optional[str]:
    explicit = str(location or "").strip().lower()
    if explicit:
        return explicit
    m_path = _VERTEX_LOCATION_PATH_RE.search(msg_lower)
    if m_path:
        return m_path.group(1).strip().lower()
    m_prose = _VERTEX_LOCATION_PROSE_RE.search(msg_lower)
    if m_prose:
        return m_prose.group(1).strip().lower()
    return None


def _extract_vertex_publisher_and_model(msg_lower: str) -> Tuple[Optional[str], Optional[str]]:
    m = _VERTEX_PUBLISHER_MODEL_RE.search(msg_lower)
    if not m:
        return None, None
    pub = m.group(1).strip().lower()
    model_slug = m.group(2).strip().rstrip(".")
    return pub or None, model_slug or None


def _is_vertex_partner_model(
    msg_lower: str,
    *,
    provider: Optional[str] = None,
    detected_publisher: Optional[str] = None,
) -> bool:
    if detected_publisher:
        return detected_publisher != "google"
    prov = str(provider or "").strip().lower()
    if prov in _VERTEX_PARTNER_PUBLISHERS:
        return True
    if prov == "google":
        return False
    return bool(_VERTEX_PARTNER_NAME_RE.search(msg_lower))


def _format_vertex_fallback_regions(tried_location: Optional[str]) -> str:
    excluded = str(tried_location or "").strip().lower()
    candidates = [r for r in _DEFAULT_VERTEX_FALLBACK_REGIONS if r != excluded][:3]
    if not candidates:
        candidates = ["us-central1", "us-east5"]
    quoted = [f"'{r}'" for r in candidates]
    if len(quoted) == 1:
        return quoted[0]
    if len(quoted) == 2:
        return f"{quoted[0]} or {quoted[1]}"
    return f"{', '.join(quoted[:-1])}, or {quoted[-1]}"


def _infer_probe_provider(
    *,
    explicit_provider: Any = None,
    model_name: str = "",
    wire_protocol: str = "",
    custom_llm_provider: Any = None,
) -> Optional[str]:
    prov = str(explicit_provider or "").strip().lower()
    if prov and prov not in ("vertex", "vertex_ai", "vertex_ai_beta"):
        return prov
    m = str(model_name or "").strip().lower()
    wp = str(wire_protocol or "").strip().lower()
    if "/anthropic/" in m or "claude" in m or wp == "anthropic":
        return "anthropic"
    if "/mistral" in m or any(k in m for k in ("mistral", "codestral", "ministral", "pixtral", "mixtral")):
        return "mistral"
    if "/meta/" in m or "llama" in m:
        return "meta"
    if "deepseek" in m:
        return "deepseek"
    if "/xai/" in m or "grok" in m:
        return "xai"
    if "/openai/" in m or m.startswith("openai/") or "gpt-" in m:
        return "openai"
    if "/google/" in m or "gemini" in m or wp == "genai":
        return "google"
    if prov:
        return prov
    clp = str(custom_llm_provider or "").strip().lower()
    return clp or None


def _classify_probe_error(
    exc: Exception,
    location: Optional[str] = None,
    provider: Optional[str] = None,
) -> Tuple[int, str, str, str]:
    """Classify an upstream probe exception into `(status_code, error_code, error_message, remediation)`."""
    raw_msg = str(exc or "")
    status = _extract_exc_http_status(exc)
    if status is None:
        status = _extract_embedded_http_status(raw_msg)
    exc_name = type(exc).__name__.lower()
    cleaned_msg = _extract_clean_upstream_error(raw_msg)
    safe_msg = cleaned_msg or f"Upstream error ({type(exc).__name__})"
    msg_lower = f"{raw_msg}\n{cleaned_msg}".lower()
    tried_location = _extract_vertex_location(msg_lower, location=location)
    detected_publisher, detected_model_slug = _extract_vertex_publisher_and_model(msg_lower)
    is_partner_model = _is_vertex_partner_model(
        msg_lower,
        provider=provider,
        detected_publisher=detected_publisher,
    )

    if (
        isinstance(exc, (TimeoutError, asyncio.TimeoutError))
        or status == 504
        or "timeout" in exc_name
        or "timed out" in msg_lower
        or "deadline exceeded" in msg_lower
    ):
        return (
            504,
            "TIMEOUT",
            safe_msg,
            "The upstream model endpoint timed out after 30s. Verify region routing, VPC egress/NAT, and endpoint responsiveness.",
        )

    if (
        "data_sharing_enabled_provider" in msg_lower
        or "setpublishermodelconfig" in msg_lower
        or "requires data sharing" in msg_lower
        or "data sharing to be enabled" in msg_lower
    ):
        return (
            403,
            "VERTEX_DATA_SHARING_REQUIRED",
            safe_msg,
            "Enable publisher data sharing (PublisherModelConfig.data_sharing_enabled_provider) in Vertex AI Model Garden via 'Enable in Vertex AI' or setPublisherModelConfig.",
        )

    if (
        "cloudpartnerservices.goog" in msg_lower
        or "service has not been used" in msg_lower
        or "api has not been enabled" in msg_lower
        or (
            "service" in msg_lower
            and "is disabled" in msg_lower
            and "project" in msg_lower
        )
        or (
            "has not been used in project" in msg_lower
            and "disabled" in msg_lower
        )
    ):
        return (
            403,
            "VERTEX_PARTNER_SERVICE_DISABLED",
            safe_msg,
            "Enable this partner model's Google Cloud service in Vertex AI Model Garden (Service Usage) before activating it in the gateway.",
        )

    if (
        "eula" in msg_lower
        or "terms of service" in msg_lower
        or "accept the terms" in msg_lower
        or "license agreement" in msg_lower
        or "request access" in msg_lower
        or ("model garden" in msg_lower and ("enable" in msg_lower or "not enabled" in msg_lower))
        or ("publisher model" in msg_lower and "not enabled" in msg_lower)
    ):
        return (
            status or 403,
            "VERTEX_EULA_REQUIRED",
            safe_msg,
            "Open Vertex AI Model Garden in GCP Console, accept the publisher model EULA, and enable the model in this project.",
        )

    if (
        status == 429
        or "throttlingexception" in msg_lower
        or "too many requests" in msg_lower
        or "resource_exhausted" in msg_lower
        or "quota" in msg_lower
        or "limit: 0" in msg_lower
        or "rate limit" in msg_lower
    ):
        return (
            429,
            "VERTEX_QUOTA_ZERO",
            safe_msg,
            "Check Vertex AI / provider quota allocation in the selected region and request a quota increase if the limit is 0.",
        )

    if (
        "bedrock" in msg_lower
        or "accessdeniedexception" in msg_lower
        or "not authorized to perform: bedrock" in msg_lower
        or "don't have access to the model with the specified model id" in msg_lower
    ):
        return (
            status or 403,
            "BEDROCK_ACCESS_DENIED",
            safe_msg,
            "Verify AWS Bedrock model access is enabled in the target AWS region and the IAM credentials allow bedrock:InvokeModel.",
        )

    if (
        "api-version" in msg_lower
        or "api_version" in msg_lower
        or ("azure" in msg_lower and ("deployment" in msg_lower or "resource not found" in msg_lower))
    ):
        return (
            status or 400,
            "AZURE_API_VERSION_INVALID",
            safe_msg,
            "Verify the Azure OpenAI deployment name, resource endpoint URL, and supported api_version (e.g. 2024-10-21).",
        )

    is_vertex_404_no_access = (
        (status == 404 or status is None)
        and (
            "was not found or your project does not have access to it" in msg_lower
            or "was not found or your project doesn't have access to it" in msg_lower
            or (
                "not found" in msg_lower
                and ("does not have access" in msg_lower or "doesn't have access" in msg_lower)
                and (
                    "publisher model" in msg_lower
                    or "publishers/" in msg_lower
                    or "vertex" in msg_lower
                    or "aiplatform" in msg_lower
                )
            )
        )
    )
    if is_vertex_404_no_access and is_partner_model:
        fallback_regions = _format_vertex_fallback_regions(tried_location)
        if detected_model_slug and tried_location:
            access_msg = (
                f"Vertex AI reported that this project does not have access to "
                f"'{detected_model_slug}' in '{tried_location}' (or the model was not found in that region)."
            )
        elif tried_location:
            access_msg = (
                f"Vertex AI reported that this project does not have access to "
                f"this model in '{tried_location}' (or the model was not found in that region)."
            )
        elif detected_model_slug:
            access_msg = (
                f"Vertex AI reported that this project does not have access to "
                f"'{detected_model_slug}' in the selected region (or the model was not found there)."
            )
        else:
            access_msg = (
                "Vertex AI reported that this project does not have access to "
                "this model in the selected region (or the model was not found there)."
            )
        return (
            404,
            "VERTEX_MODEL_ACCESS_UNAVAILABLE",
            access_msg,
            (
                "Open Vertex AI Model Garden in Google Cloud Console to complete the model access "
                f"or Marketplace agreement for this project, or try an alternate supported region such as {fallback_regions}."
            ),
        )

    if (
        ("not found" in msg_lower or "not supported" in msg_lower or "unsupported" in msg_lower)
        and (
            "location" in msg_lower
            or "region" in msg_lower
            or "publisher model" in msg_lower
            or "vertex" in msg_lower
        )
    ):
        fallback_regions = _format_vertex_fallback_regions(tried_location)
        return (
            status or 404,
            "VERTEX_REGION_UNSUPPORTED",
            safe_msg,
            f"The model is not available in the selected Vertex AI region. Try an alternate supported region such as {fallback_regions}.",
        )

    if (
        "aiplatform.endpoints.predict" in msg_lower
        or "aiplatform.user" in msg_lower
        or (status == 403 and ("permission" in msg_lower or "iam" in msg_lower) and "vertex" in msg_lower)
    ):
        return (
            403,
            "VERTEX_IAM_MISSING",
            safe_msg,
            "Grant roles/aiplatform.user to the Gateway service account on the target Vertex AI GCP project.",
        )

    if (
        status == 401
        or "invalid_api_key" in msg_lower
        or "invalid api key" in msg_lower
        or "incorrect api key" in msg_lower
        or "authentication" in msg_lower
        or "unauthorized" in msg_lower
        or (status == 403 and ("api key" in msg_lower or "x-api-key" in msg_lower or "token" in msg_lower))
    ):
        return (
            status or 401,
            "AUTH_INVALID_KEY",
            safe_msg,
            "Verify the external provider API key (or Secret Manager version) and any custom auth header/prefix configuration.",
        )

    if (
        isinstance(exc, (ConnectionError, socket.gaierror))
        or "connect" in exc_name
        or "connection refused" in msg_lower
        or "name or service not known" in msg_lower
        or "nodename nor servname" in msg_lower
        or "could not resolve" in msg_lower
        or "certificate verify failed" in msg_lower
        or "unreachable" in msg_lower
    ):
        return (
            status or 502,
            "ENDPOINT_UNREACHABLE",
            safe_msg,
            "Verify api_base URL, DNS resolution, TLS certificate trust, and Gateway Cloud NAT / VPC egress routing.",
        )

    return (
        status or 502,
        "UPSTREAM_ERROR",
        safe_msg,
        "Inspect the upstream error message and Gateway Cloud Logging for detailed provider diagnostics.",
    )


classify_probe_error = _classify_probe_error

_PRICING_BARE_SLUG_PREFIXES: Tuple[str, ...] = (
    "claude-",
    "gemini-",
    "deepseek-",
    "llama-",
    "llama3",
    "llama4",
    "meta-llama-",
    "mistral-",
    "codestral-",
    "ministral-",
    "pixtral-",
    "mixtral-",
    "grok-",
    "glm-",
    "qwen",
    "gpt-oss-",
    "jamba-",
    "palmyra-",
    "kimi-",
    "minimax-",
)
_PRICING_SKIP_MODES = frozenset({
    "embedding",
    "image_generation",
    "audio_transcription",
    "audio_speech",
    "video_generation",
    "rerank",
    "moderation",
})
_VERTEX_REGION_PREFIX_RE = re.compile(
    r"^(?:us|europe|asia|northamerica|southamerica|australia|me|africa)-[a-z]+[0-9]+$"
)
_VERTEX_MULTI_REGION_PREFIXES = frozenset({"us", "eu"})


def _safe_nonneg_float(raw: Any) -> Optional[float]:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(val) or val < 0.0:
        return None
    return val


def _safe_pos_int(raw: Any) -> Optional[int]:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(val) or val <= 0:
        return None
    return int(val)


def _extract_pricing_hint_record(entry: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
    mode = str(entry.get("mode") or "").strip().lower()
    if mode in _PRICING_SKIP_MODES:
        return None
    in_rate = _safe_nonneg_float(entry.get("input_cost_per_token"))
    out_rate = _safe_nonneg_float(entry.get("output_cost_per_token"))
    if in_rate is None or out_rate is None:
        return None
    cache_rate = _safe_nonneg_float(entry.get("cache_read_input_token_cost"))
    if cache_rate is None:
        cache_rate = _safe_nonneg_float(entry.get("input_cost_per_cached_token"))
    max_input = _safe_pos_int(entry.get("max_input_tokens"))
    if max_input is None:
        max_input = _safe_pos_int(entry.get("max_tokens"))
    return {
        "inputUsdPer1m": round(in_rate * 1_000_000.0, 6),
        "outputUsdPer1m": round(out_rate * 1_000_000.0, 6),
        "cachedInputUsdPer1m": (
            round(cache_rate * 1_000_000.0, 6) if cache_rate is not None else None
        ),
        "maxInputTokens": max_input,
    }


def _vertex_pricing_candidates_for_key(
    raw_key: str,
    entry: Mapping[str, Any],
) -> List[Tuple[str, int]]:
    """Map a `litellm.model_cost` key to `[(normalized_slug, priority), ...]`.

    Higher priority wins on collisions:
      - `vertex_ai/<slug>` / `vertex_ai/<publisher>/<slug>`: 40 (version-stripped alias: 35)
      - `vertex_ai/global/<slug>`: 38 (alias: 33)
      - `vertex_ai_beta/<slug>`: 30 (alias: 25)
      - `vertex_ai/<region>/<slug>`: 22 (alias: 18)
      - Bare slug with `litellm_provider` starting with `vertex_ai`: 20 (alias: 16)
      - Bare Model Garden family slug (`claude-*`, `gemini-*`, ...): 10 (alias: 8)
    """
    key = raw_key.strip().lower()
    if not key or key == "sample_spec":
        return []

    base_priority = 0
    remainder = ""
    if key.startswith("vertex_ai/"):
        remainder = key[len("vertex_ai/") :].strip("/")
        base_priority = 40
    elif key.startswith("vertex_ai_beta/"):
        remainder = key[len("vertex_ai_beta/") :].strip("/")
        base_priority = 30
    else:
        if "/" in key:
            return []
        litellm_provider = str(entry.get("litellm_provider") or "").strip().lower()
        if litellm_provider.startswith("vertex_ai"):
            remainder = key
            base_priority = 20
        elif any(key.startswith(pfx) for pfx in _PRICING_BARE_SLUG_PREFIXES):
            remainder = key
            base_priority = 10
        else:
            return []

    if not remainder:
        return []

    # Strip optional leading global/regional segment under `vertex_ai/`
    if base_priority in (40, 30) and "/" in remainder:
        first_seg, rest = remainder.split("/", 1)
        if first_seg == "global":
            remainder = rest.strip("/")
            base_priority = min(base_priority, 38)
        elif _VERTEX_REGION_PREFIX_RE.match(first_seg) or first_seg in _VERTEX_MULTI_REGION_PREFIXES:
            remainder = rest.strip("/")
            base_priority = min(base_priority, 22)

    if not remainder:
        return []

    # Extract `<publisher>` and `<slug>` if full publisher resource path is present
    publisher: Optional[str] = None
    slug = remainder
    if "/models/" in remainder:
        before_models, after_models = remainder.rsplit("/models/", 1)
        slug = after_models.strip("/")
        pub_parts = [p for p in before_models.split("/") if p]
        if pub_parts:
            publisher = pub_parts[-1]
    elif "/" in remainder:
        parts = [p for p in remainder.split("/") if p]
        if len(parts) >= 2:
            publisher = parts[0]
            slug = parts[-1]
        elif parts:
            slug = parts[0]

    if not slug:
        return []

    alias_priority = max(1, base_priority - 5) if base_priority >= 15 else max(1, base_priority - 2)
    candidates: List[Tuple[str, int]] = [(slug, base_priority)]
    if publisher:
        candidates.append((f"{publisher}/{slug}", base_priority))

    if "@" in slug:
        unversioned = slug.split("@", 1)[0].strip()
        if unversioned:
            candidates.append((unversioned, alias_priority))
            if publisher:
                candidates.append((f"{publisher}/{unversioned}", alias_priority))

    return candidates


def extract_vertex_pricing_hints(
    model_cost: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Dict[str, Any]]:
    """Extract normalized Vertex AI / Model Garden per-1M token pricing hints from `litellm.model_cost`."""
    raw_map: Any = model_cost
    if raw_map is None:
        try:
            import litellm  # type: ignore[import-not-found]

            raw_map = getattr(litellm, "model_cost", None)
        except Exception:
            raw_map = None

    if not isinstance(raw_map, Mapping) or not raw_map:
        return {}

    # Track `(priority, raw_key, record)` per normalized slug so selection is deterministic
    # and `vertex_ai/*` strictly beats `vertex_ai_beta/*` and bare duplicates.
    best: Dict[str, Tuple[int, str, Dict[str, Any]]] = {}
    for raw_key in sorted(raw_map.keys(), key=lambda k: str(k)):
        if not isinstance(raw_key, str):
            continue
        entry = raw_map.get(raw_key)
        if not isinstance(entry, Mapping):
            continue
        candidates = _vertex_pricing_candidates_for_key(raw_key, entry)
        if not candidates:
            continue
        record = _extract_pricing_hint_record(entry)
        if record is None:
            continue
        key_sort = raw_key.strip().lower()
        for norm_slug, prio in candidates:
            existing = best.get(norm_slug)
            if existing is None or prio > existing[0] or (prio == existing[0] and key_sort >= existing[1]):
                best[norm_slug] = (prio, key_sort, dict(record))

    return {slug: best[slug][2] for slug in sorted(best.keys())}


def _extract_stream_chunk_text(chunk: Any) -> str:
    if chunk is None:
        return ""
    choices = chunk.get("choices") if isinstance(chunk, dict) else getattr(chunk, "choices", None)
    if isinstance(choices, list) and choices:
        c0 = choices[0]
        delta = c0.get("delta") if isinstance(c0, dict) else getattr(c0, "delta", None)
        if delta is not None:
            content = delta.get("content") if isinstance(delta, dict) else getattr(delta, "content", None)
            if isinstance(content, str):
                return content
        msg = c0.get("message") if isinstance(c0, dict) else getattr(c0, "message", None)
        if msg is not None:
            content = msg.get("content") if isinstance(msg, dict) else getattr(msg, "content", None)
            if isinstance(content, str):
                return content
    candidates = chunk.get("candidates") if isinstance(chunk, dict) else getattr(chunk, "candidates", None)
    if isinstance(candidates, list):
        out: List[str] = []
        for cand in candidates:
            content = cand.get("content") if isinstance(cand, dict) else getattr(cand, "content", None)
            parts = content.get("parts") if isinstance(content, dict) else getattr(content, "parts", None)
            if isinstance(parts, list):
                for part in parts:
                    txt = part.get("text") if isinstance(part, dict) else getattr(part, "text", None)
                    if isinstance(txt, str):
                        out.append(txt)
        return "".join(out)
    return ""


def _decrypt_db_litellm_params(
    params: Mapping[str, Any],
    proxy_config: Any = None,
) -> Dict[str, Any]:
    """Decrypt string values stored in `LiteLLM_ProxyModelTable.litellm_params`.

    LiteLLM Proxy encrypts `litellm_params` values (including `model`, `api_key`, and
    provider credentials) at rest using `LITELLM_SALT_KEY` / `LITELLM_MASTER_KEY`.
    Passing raw ciphertext straight into `llm_router.set_model_list()` causes
    `BadRequestError: LLM Provider NOT provided` on router reload.
    """
    raw = dict(params)
    if not raw:
        return raw

    resolve_param = getattr(proxy_config, "_resolve_db_litellm_param", None) if proxy_config is not None else None
    if callable(resolve_param):
        resolved: Dict[str, Any] = {}
        for k, v in raw.items():
            try:
                resolved[k] = resolve_param(key=k, value=v)
            except Exception:
                resolved[k] = v
        return resolved

    decrypt_vars = getattr(proxy_config, "decrypt_db_variables", None) if proxy_config is not None else None
    if callable(decrypt_vars):
        try:
            out = decrypt_vars(raw)
            if isinstance(out, Mapping):
                return dict(out)
        except Exception:
            pass

    try:
        from litellm.proxy.common_utils.encrypt_decrypt_utils import decrypt_value_helper  # type: ignore
    except Exception:
        decrypt_value_helper = None

    if callable(decrypt_value_helper):
        decrypted: Dict[str, Any] = {}
        for k, v in raw.items():
            if isinstance(v, str):
                try:
                    decrypted[k] = decrypt_value_helper(
                        value=v,
                        key=k,
                        return_original_value=True,
                    )
                except Exception:
                    decrypted[k] = v
            else:
                decrypted[k] = v
        return decrypted

    return raw


async def _refresh_llm_router_model_list_from_db(proxy_server: Any) -> bool:
    """Refresh `llm_router.model_list` from Prisma DB (`LiteLLM_ProxyModelTable`) when available."""
    llm_router = getattr(proxy_server, "llm_router", None)
    prisma_client = getattr(proxy_server, "prisma_client", None)
    if llm_router is None or prisma_client is None:
        return False
    db = getattr(prisma_client, "db", None)
    table = getattr(db, "litellm_proxymodeltable", None) if db is not None else None
    find_many = getattr(table, "find_many", None) if table is not None else None
    if not callable(find_many):
        return False

    try:
        rows = await find_many()
    except Exception as exc:
        logger.warning("Failed to query LiteLLM_ProxyModelTable for router reload: %s", exc)
        return False

    existing_list = getattr(llm_router, "model_list", None) or []
    static_models: List[Dict[str, Any]] = []
    for entry in existing_list:
        if not isinstance(entry, Mapping):
            continue
        m_info = entry.get("model_info")
        is_db = isinstance(m_info, Mapping) and bool(m_info.get("db_model"))
        if not is_db:
            static_models.append(dict(entry))

    proxy_config = getattr(proxy_server, "proxy_config", None)
    decrypt_list_fn = getattr(proxy_config, "decrypt_model_list_from_db", None) if proxy_config is not None else None
    db_models: List[Dict[str, Any]] = []
    used_native_decrypt_list = False
    if callable(decrypt_list_fn) and rows:
        try:
            native_models = decrypt_list_fn(list(rows))
            if isinstance(native_models, list):
                for item in native_models:
                    if isinstance(item, Mapping):
                        entry_copy = dict(item)
                        m_info = dict(entry_copy.get("model_info") or {}) if isinstance(entry_copy.get("model_info"), Mapping) else {}
                        m_info["db_model"] = True
                        entry_copy["model_info"] = m_info
                        db_models.append(entry_copy)
                used_native_decrypt_list = True
        except Exception as exc:
            logger.debug("proxy_config.decrypt_model_list_from_db failed, falling back: %s", exc)
            db_models = []

    if not used_native_decrypt_list:
        for row in rows or []:
            if isinstance(row, Mapping):
                model_name = row.get("model_name")
                litellm_params = row.get("litellm_params")
                model_info = row.get("model_info")
                model_id = row.get("model_id")
            else:
                model_name = getattr(row, "model_name", None)
                litellm_params = getattr(row, "litellm_params", None)
                model_info = getattr(row, "model_info", None)
                model_id = getattr(row, "model_id", None)
            if not model_name:
                continue
            if isinstance(litellm_params, str):
                try:
                    litellm_params = json.loads(litellm_params)
                except Exception:
                    litellm_params = {}
            if isinstance(model_info, str):
                try:
                    model_info = json.loads(model_info)
                except Exception:
                    model_info = {}
            decrypted_params = (
                _decrypt_db_litellm_params(litellm_params, proxy_config=proxy_config)
                if isinstance(litellm_params, Mapping)
                else {}
            )
            info_dict = dict(model_info) if isinstance(model_info, Mapping) else {}
            if model_id and "id" not in info_dict:
                info_dict["id"] = str(model_id)
            info_dict["db_model"] = True
            db_models.append({
                "model_name": str(model_name),
                "litellm_params": decrypted_params,
                "model_info": info_dict,
            })

    combined = static_models + db_models
    set_model_list = getattr(llm_router, "set_model_list", None)
    if callable(set_model_list):
        res = set_model_list(combined)
        if inspect.isawaitable(res):
            await res
        return True
    llm_router.model_list = combined
    return True


async def _trigger_litellm_router_reload(
    router_reload_fn: Optional[Callable[[], Any]] = None,
) -> bool:
    """Refresh LiteLLM Proxy DB models across `proxy_server`, `proxy_config`, and `llm_router`."""
    fn = router_reload_fn or _custom_router_reload_hook
    if callable(fn):
        try:
            res = fn()
            if inspect.isawaitable(res):
                await res
            return True
        except Exception as exc:
            logger.warning("Custom router reload hook failed: %s", exc)
            return False

    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    if proxy_server is None:
        return False

    # Prefer LiteLLM Proxy's canonical DB_RECONCILE_LOCK-protected `proxy_config.add_deployment`
    # when `prisma_client` and `proxy_logging_obj` are wired, since it handles encrypted
    # `LiteLLM_ProxyModelTable.litellm_params`, additions, and deletions atomically.
    proxy_config = getattr(proxy_server, "proxy_config", None)
    prisma_client = getattr(proxy_server, "prisma_client", None)
    proxy_logging_obj = getattr(proxy_server, "proxy_logging_obj", None)
    add_deployment = getattr(proxy_config, "add_deployment", None) if proxy_config is not None else None
    if callable(add_deployment) and prisma_client is not None and proxy_logging_obj is not None:
        try:
            res = add_deployment(
                prisma_client=prisma_client,
                proxy_logging_obj=proxy_logging_obj,
            )
            if inspect.isawaitable(res):
                await res
            return True
        except Exception as exc:
            logger.debug("proxy_config.add_deployment reload failed, trying fallback hooks: %s", exc)

    candidates: List[Any] = []
    for attr in (
        "update_model_list_from_db",
        "refresh_model_list",
        "reload_models_from_db",
        "_update_in_memory_models",
    ):
        c = getattr(proxy_server, attr, None)
        if callable(c):
            candidates.append(c)

    if proxy_config is not None:
        for attr in ("sync_models_from_db", "load_models_from_db", "reload_models_from_db"):
            c = getattr(proxy_config, attr, None)
            if callable(c):
                candidates.append(c)

    llm_router = getattr(proxy_server, "llm_router", None)
    if llm_router is not None:
        for attr in ("sync_model_list", "reload_models", "reload"):
            c = getattr(llm_router, attr, None)
            if callable(c):
                candidates.append(c)

    for hook in candidates:
        try:
            sig = inspect.signature(hook)
            required_params = [
                p
                for p in sig.parameters.values()
                if p.default is inspect.Parameter.empty
                and p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
            ]
            if required_params:
                continue
            res = hook()
            if inspect.isawaitable(res):
                await res
            return True
        except Exception as exc:
            logger.debug("LiteLLM router reload candidate %s failed: %s", getattr(hook, "__name__", hook), exc)
            continue

    return await _refresh_llm_router_model_list_from_db(proxy_server)


async def invalidate_local_caches(
    *,
    secret_ref: Optional[str] = None,
    reload_router: bool = False,
    router_reload_fn: Optional[Callable[[], Any]] = None,
) -> Dict[str, Any]:
    """Evict ALL local Gateway caches (secrets, models, policies, allowlists, ops, users,
    Model Armor ops, custom_auth identity/policy caches, and catalog scan cache) and optionally reload router."""
    evicted_secrets = 0
    model_cache_cleared = False
    _clear_model_catalog_scan_cache()
    _litellm_model_limits_cache.clear()

    cb_mod = sys.modules.get("callbacks")
    if cb_mod is None:
        try:
            import callbacks as cb_mod  # type: ignore[import-not-found,no-redef]
        except Exception:
            cb_mod = None

    if cb_mod is not None:
        inv_fn = getattr(cb_mod, "invalidate_external_secret_cache", None)
        if callable(inv_fn):
            evicted_secrets = int(inv_fn(secret_ref))
        hb = getattr(cb_mod, "hierarchical_budget", None)
        if hb is not None:
            if isinstance(getattr(hb, "_model_cache", None), dict):
                hb._model_cache.clear()
                model_cache_cleared = True
            if isinstance(getattr(hb, "_policy_cache", None), dict):
                hb._policy_cache.clear()
            if isinstance(getattr(hb, "_allowlist_cache", None), dict):
                hb._allowlist_cache.clear()
            if isinstance(getattr(hb, "_user_cache", None), dict):
                hb._user_cache.clear()
            if hasattr(hb, "_ops_cache"):
                hb._ops_cache = None
            if hasattr(hb, "_policies_ready_cache"):
                hb._policies_ready_cache = None
        ma_cb = getattr(cb_mod, "native_model_armor", None)
        if ma_cb is not None and hasattr(ma_cb, "_ops_cache"):
            ma_cb._ops_cache = None

    ca_mod = sys.modules.get("custom_auth")
    if ca_mod is None:
        try:
            import custom_auth as ca_mod  # type: ignore[import-not-found,no-redef]
        except Exception:
            ca_mod = None
    if ca_mod is not None:
        ca_inv = getattr(ca_mod, "invalidate_caches", None)
        if callable(ca_inv):
            try:
                ca_inv()
            except Exception:
                pass
        if isinstance(getattr(ca_mod, "_identity_cache", None), dict):
            ca_mod._identity_cache.clear()
        if hasattr(ca_mod, "_enforce_client_cache"):
            ca_mod._enforce_client_cache = None
        if hasattr(ca_mod, "_broker_enabled_cache"):
            ca_mod._broker_enabled_cache = None
        if isinstance(getattr(ca_mod, "_tool_enabled_cache", None), dict):
            ca_mod._tool_enabled_cache.clear()
        if hasattr(ca_mod, "_copilot_enabled_cache"):
            ca_mod._copilot_enabled_cache = None
        if hasattr(ca_mod, "_jwks_cache"):
            ca_mod._jwks_cache = None

    ca_shared = sys.__dict__.get("_agy_custom_auth_shared_state")
    if isinstance(ca_shared, dict):
        reset_hook = ca_shared.get("invalidate_caches") or ca_shared.get("reset_caches")
        if callable(reset_hook):
            try:
                reset_hook()
            except Exception:
                pass
        for dict_key in ("identity_cache", "tool_enabled_cache"):
            d_val = ca_shared.get(dict_key)
            if isinstance(d_val, dict):
                d_val.clear()
        for scalar_key in (
            "jwks_cache",
            "jwks_last_force_refresh_mono",
            "enforce_client_cache",
            "broker_enabled_cache",
            "copilot_enabled_cache",
            "copilot_cache_synced",
        ):
            if scalar_key in ca_shared:
                ca_shared[scalar_key] = None
        for mod_dict in ca_shared.get("module_globals") or ():
            if isinstance(mod_dict, dict):
                for attr_name in (
                    "_jwks_cache",
                    "_jwks_last_force_refresh_mono",
                    "_enforce_client_cache",
                    "_broker_enabled_cache",
                    "_copilot_enabled_cache",
                    "_copilot_cache_synced",
                ):
                    mod_dict.pop(attr_name, None)
    router_reloaded = False
    if reload_router:
        router_reloaded = await _trigger_litellm_router_reload(router_reload_fn=router_reload_fn)

    return {
        "evictedSecrets": evicted_secrets,
        "modelCacheCleared": model_cache_cleared,
        "routerReloaded": router_reloaded,
    }


async def _handle_router_sync_message(
    raw_data: Any,
    *,
    router_reload_fn: Optional[Callable[[], Any]] = None,
) -> Dict[str, Any]:
    """Process one Redis pub/sub event received on channel `agy:router:sync`."""
    if isinstance(raw_data, bytes):
        raw_data = raw_data.decode("utf-8", errors="replace")
    payload: Dict[str, Any] = {}
    if isinstance(raw_data, str) and raw_data.strip():
        try:
            parsed = json.loads(raw_data)
            if isinstance(parsed, dict):
                payload = parsed
        except Exception:
            payload = {}
    elif isinstance(raw_data, dict):
        payload = dict(raw_data)

    msg_epoch = _safe_opt_int(payload.get("epoch"))
    if payload.get("origin") == _current_worker_id():
        prev_seen = _CACHE_EPOCH_STATE.get("last_seen")
        if msg_epoch is not None and (prev_seen is None or msg_epoch > int(prev_seen)):
            _CACHE_EPOCH_STATE["last_seen"] = msg_epoch
        return {"skippedSelf": True}

    secret_ref = payload.get("secretManagerRef")
    if secret_ref is not None and not isinstance(secret_ref, str):
        secret_ref = None
    reload_router = bool(payload.get("reloadRouter", True))
    res = await invalidate_local_caches(
        secret_ref=secret_ref,
        reload_router=reload_router,
        router_reload_fn=router_reload_fn,
    )
    prev_seen = _CACHE_EPOCH_STATE.get("last_seen")
    if msg_epoch is not None and (prev_seen is None or msg_epoch > int(prev_seen)):
        _CACHE_EPOCH_STATE["last_seen"] = msg_epoch
    return res


async def check_cache_epoch(
    redis_client: Any = None,
    *,
    force: bool = False,
    reload_router: bool = True,
    router_reload_fn: Optional[Callable[[], Any]] = None,
) -> bool:
    """Poll `agy:router:cache_epoch` in Redis and invalidate local caches when it advances."""
    now_mono = time.monotonic()
    last_checked = float(_CACHE_EPOCH_STATE.get("last_checked", 0.0) or 0.0)
    if not force and (now_mono - last_checked) < CACHE_EPOCH_POLL_INTERVAL_SEC:
        return False
    _CACHE_EPOCH_STATE["last_checked"] = now_mono
    try:
        r = await _resolve_shared_redis_client(redis_client)
        get_fn = getattr(r, "get", None)
        if not callable(get_fn):
            return False
        raw = get_fn(ROUTER_CACHE_EPOCH_KEY)
        if inspect.isawaitable(raw):
            raw = await raw
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="ignore")
        remote_epoch = _safe_opt_int(raw)
        raw_last_seen = _CACHE_EPOCH_STATE.get("last_seen")
        if remote_epoch is None or remote_epoch <= 0:
            if raw_last_seen is None:
                _CACHE_EPOCH_STATE["last_seen"] = 0
            return False
        if raw_last_seen is None:
            # Cold boot: record the current epoch without triggering a spurious router reload.
            _CACHE_EPOCH_STATE["last_seen"] = remote_epoch
            return False
        last_seen = int(raw_last_seen)
        if remote_epoch > last_seen:
            _CACHE_EPOCH_STATE["last_seen"] = remote_epoch
            await invalidate_local_caches(
                reload_router=reload_router,
                router_reload_fn=router_reload_fn,
            )
            return True
    except Exception as exc:
        logger.debug("Optional Redis cache-epoch check skipped: %s", exc)
    return False


async def _resolve_shared_redis_client(explicit: Any = None) -> Any:
    if explicit is not None:
        return explicit
    cb_mod = sys.modules.get("callbacks")
    hb = getattr(cb_mod, "hierarchical_budget", None) if cb_mod is not None else None
    if hb is None:
        gw_shared = sys.__dict__.get("_agy_gateway_process_shared_state")
        if isinstance(gw_shared, dict):
            hb = gw_shared.get("singleton_hierarchical_budget")
    if hb is not None and getattr(hb, "_redis", None) is not None:
        return hb._redis
    ca_mod = sys.modules.get("custom_auth")
    if ca_mod is None:
        try:
            import custom_auth as ca_mod  # type: ignore[import-not-found,no-redef]
        except Exception:
            ca_mod = None
    if ca_mod is not None and getattr(ca_mod, "_redis_client", None) is not None:
        return ca_mod._redis_client
    ca_shared = sys.__dict__.get("_agy_custom_auth_shared_state")
    if isinstance(ca_shared, dict) and ca_shared.get("redis_client") is not None:
        return ca_shared["redis_client"]
    if hb is not None and callable(getattr(hb, "_get_redis", None)):
        return await hb._get_redis()
    if ca_mod is not None and callable(getattr(ca_mod, "_get_redis", None)):
        return await ca_mod._get_redis()
    raise RuntimeError("Redis client is unavailable")


async def _create_pubsub_redis_client() -> Any:
    """Create a dedicated Redis pub/sub client with `socket_timeout=None` (never reusing 2s-timeout clients)."""
    import redis.asyncio as aioredis_mod  # type: ignore[import-not-found]

    host = os.getenv("REDIS_HOST", "127.0.0.1")
    port = int(os.getenv("REDIS_PORT", "6379"))
    password = os.getenv("REDIS_PASSWORD") or None
    use_ssl = os.getenv("REDIS_SSL", "true").lower() == "true"
    redis_kwargs: Dict[str, Any] = {
        "host": host,
        "port": port,
        "password": password,
        "ssl": use_ssl,
        "protocol": 2,
        "decode_responses": True,
        "socket_connect_timeout": 5,
        "socket_timeout": None,
        "health_check_interval": 30,
        "retry_on_timeout": True,
    }
    if use_ssl:
        ca_path = (os.getenv("REDIS_CA_CERT_PATH") or os.getenv("REDIS_SSL_CA_CERTS") or "").strip()
        if not ca_path:
            cb_mod = sys.modules.get("callbacks")
            hb = getattr(cb_mod, "hierarchical_budget", None) if cb_mod is not None else None
            resolver = getattr(hb, "_resolve_redis_ca_cert_path", None) if hb is not None else None
            if callable(resolver):
                ca_path = resolver() or ""
        if ca_path:
            redis_kwargs["ssl_ca_certs"] = ca_path
            redis_kwargs["ssl_cert_reqs"] = "required"
    return aioredis_mod.Redis(**redis_kwargs)


async def _router_sync_listener_loop(
    *,
    redis_factory: Optional[Callable[[], Any]] = None,
    router_reload_fn: Optional[Callable[[], Any]] = None,
) -> None:
    """Background task listening on Redis pub/sub `agy:router:sync` to converge all workers <1s."""
    backoff = 1.0
    while True:
        pubsub = None
        dedicated_client = None
        try:
            if redis_factory is not None:
                client = redis_factory()
                if inspect.isawaitable(client):
                    client = await client
            else:
                dedicated_client = await _create_pubsub_redis_client()
                client = dedicated_client
            # Reconcile any missed pub/sub broadcasts before subscribing (or on reconnect).
            epoch_client = client if callable(getattr(client, "get", None)) else None
            if epoch_client is not None or redis_factory is None:
                await check_cache_epoch(
                    redis_client=epoch_client,
                    force=True,
                    reload_router=True,
                    router_reload_fn=router_reload_fn,
                )
            pubsub_fn = getattr(client, "pubsub", None)
            if not callable(pubsub_fn):
                logger.debug("Redis client does not support pubsub(); stopping router sync listener")
                return
            pubsub = pubsub_fn()
            sub_res = pubsub.subscribe(ROUTER_SYNC_CHANNEL)
            if inspect.isawaitable(sub_res):
                await sub_res
            backoff = 1.0
            poll_task: Optional[asyncio.Task[Any]] = None
            if epoch_client is not None or redis_factory is None:
                async def _periodic_epoch_poll() -> None:
                    while True:
                        await asyncio.sleep(CACHE_EPOCH_POLL_INTERVAL_SEC)
                        await check_cache_epoch(
                            redis_client=epoch_client if dedicated_client is None else None,
                            force=True,
                            reload_router=True,
                            router_reload_fn=router_reload_fn,
                        )

                poll_task = asyncio.create_task(
                    _periodic_epoch_poll(), name="agy-router-cache-epoch-poll"
                )
            try:
                listen_fn = getattr(pubsub, "listen", None)
                if callable(listen_fn):
                    async for message in listen_fn():
                        if not isinstance(message, Mapping):
                            continue
                        msg_type = str(message.get("type") or "").lower()
                        if msg_type not in ("message", "pmessage"):
                            continue
                        await _handle_router_sync_message(
                            message.get("data"),
                            router_reload_fn=router_reload_fn,
                        )
                else:
                    return
            finally:
                if poll_task is not None and not poll_task.done():
                    poll_task.cancel()
                    try:
                        await poll_task
                    except (asyncio.CancelledError, Exception):
                        pass
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("Redis pub/sub %s listener disconnected (%s); retrying in %.1fs", ROUTER_SYNC_CHANNEL, exc, backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2.0, 30.0)
        finally:
            if pubsub is not None:
                for close_attr in ("unsubscribe", "aclose", "close"):
                    close_fn = getattr(pubsub, close_attr, None)
                    if callable(close_fn):
                        try:
                            res = close_fn()
                            if inspect.isawaitable(res):
                                await res
                        except Exception:
                            pass
                        if close_attr in ("aclose", "close"):
                            break
            if dedicated_client is not None:
                for close_attr in ("aclose", "close"):
                    close_fn = getattr(dedicated_client, close_attr, None)
                    if callable(close_fn):
                        try:
                            res = close_fn()
                            if inspect.isawaitable(res):
                                await res
                        except Exception:
                            pass
                        break


async def shutdown_gateway_resources() -> None:
    """Gracefully shut down background pub/sub sync, trace tasks, telemetry, httpx, and Redis clients."""
    await stop_router_sync_listener()

    if _trace_bg_tasks:
        pending = [t for t in list(_trace_bg_tasks) if not t.done()]
        if pending:
            done, still_pending = await asyncio.wait(pending, timeout=2.0)
            for t in still_pending:
                t.cancel()
            for t in still_pending:
                try:
                    await t
                except (asyncio.CancelledError, Exception):
                    pass
            for t in done:
                try:
                    t.result()
                except Exception:
                    pass
        _trace_bg_tasks.clear()
    q_box = _OTEL_SHARED_STATE.pop("trace_forward_queue", None)
    if q_box is not None:
        q_obj = q_box[2]
        while True:
            try:
                q_obj.get_nowait()
                q_obj.task_done()
            except Exception:
                break

    try:
        await _default_broker_relay.aclose()
    except Exception:
        pass
    try:
        await _default_sink.aclose()
    except Exception:
        pass

    cb_mod = sys.modules.get("callbacks")
    gw_shared = sys.__dict__.get("_agy_gateway_process_shared_state")
    gw_shared_dict = gw_shared if isinstance(gw_shared, dict) else {}
    hb = getattr(cb_mod, "hierarchical_budget", None) if cb_mod is not None else None
    if hb is None:
        hb = gw_shared_dict.get("singleton_hierarchical_budget")
    if hb is not None and callable(getattr(hb, "shutdown", None)):
        try:
            await hb.shutdown()
        except Exception as exc:
            logger.warning("Budget callback shutdown error: %s", exc)
    ma_cb = getattr(cb_mod, "native_model_armor", None) if cb_mod is not None else None
    if ma_cb is None:
        ma_cb = gw_shared_dict.get("singleton_native_model_armor")
    if ma_cb is not None and callable(getattr(ma_cb, "shutdown", None)):
        try:
            await ma_cb.shutdown()
        except Exception as exc:
            logger.warning("Model Armor callback shutdown error: %s", exc)

    ca_mod = sys.modules.get("custom_auth")
    ca_shutdown = getattr(ca_mod, "shutdown", None) if ca_mod is not None else None
    if not callable(ca_shutdown):
        ca_shared = sys.__dict__.get("_agy_custom_auth_shared_state")
        if isinstance(ca_shared, dict):
            ca_shutdown = ca_shared.get("shutdown")
    if callable(ca_shutdown):
        try:
            res = ca_shutdown()
            if inspect.isawaitable(res):
                await res
        except Exception as exc:
            logger.warning("custom_auth shutdown error: %s", exc)


def start_router_sync_listener(
    app: Any = None,
    *,
    redis_factory: Optional[Callable[[], Any]] = None,
    router_reload_fn: Optional[Callable[[], Any]] = None,
    force: bool = False,
) -> bool:
    """Idempotently start the background Redis pub/sub `agy:router:sync` listener task."""
    global _router_sync_task
    if (os.getenv("AGY_DISABLE_ROUTER_SYNC_LISTENER") or "").strip().lower() == "true" and not force:
        return False
    existing = _OTEL_SHARED_STATE.get("router_sync_task") or _router_sync_task
    if existing is not None and not existing.done():
        _router_sync_task = existing
        return True

    def _spawn_task() -> bool:
        global _router_sync_task
        cur = _OTEL_SHARED_STATE.get("router_sync_task") or _router_sync_task
        if cur is not None and not cur.done():
            _router_sync_task = cur
            return True
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return False
        task = asyncio.create_task(
            _router_sync_listener_loop(
                redis_factory=redis_factory,
                router_reload_fn=router_reload_fn,
            ),
            name="agy-router-sync-listener",
        )
        _router_sync_task = task
        _OTEL_SHARED_STATE["router_sync_task"] = task
        return True

    if force or redis_factory is not None:
        return _spawn_task()

    # Only auto-start in production/configured environments where REDIS_HOST is set
    if not (os.getenv("REDIS_HOST") or "").strip():
        return False

    add_handler = getattr(app, "add_event_handler", None) if app is not None else None
    if callable(add_handler) and not getattr(app, "_agy_router_sync_hooks_registered", False):
        async def _on_startup() -> None:
            _spawn_task()

        async def _on_shutdown() -> None:
            await shutdown_gateway_resources()

        try:
            add_handler("startup", _on_startup)
            add_handler("shutdown", _on_shutdown)
            setattr(app, "_agy_router_sync_hooks_registered", True)
        except Exception:
            pass

    return _spawn_task()


async def stop_router_sync_listener() -> None:
    """Cancel and await the background `agy:router:sync` listener task cleanly."""
    global _router_sync_task
    task = _OTEL_SHARED_STATE.pop("router_sync_task", None) or _router_sync_task
    _router_sync_task = None
    if task is None or task.done():
        return
    task.cancel()
    try:
        await task
    except (asyncio.CancelledError, Exception):
        pass


def build_internal_ops_router(
    *,
    acompletion_fn: Optional[Callable[..., Any]] = None,
    secret_resolver: Optional[Callable[..., str]] = None,
    credential_resolver: Optional[Callable[[str], Optional[Dict[str, Any]]]] = None,
    dns_resolver: Optional[Callable[[str, int], List[Any]]] = None,
    router_reload_fn: Optional[Callable[[], Any]] = None,
    redis_client: Any = None,
    model_cost_map: Optional[Mapping[str, Any]] = None,
) -> APIRouter:
    """Build master-key-authenticated internal ops routes under `/agy-internal/*`."""
    router = APIRouter(prefix="/agy-internal", tags=["Antigravity Internal Ops"])

    def _json_response(payload: Dict[str, Any], status_code: int = 200) -> Any:
        if JSONResponse is not None:
            return JSONResponse(payload, status_code=status_code)
        if Response is not None:
            return Response(
                content=json.dumps(payload),
                status_code=status_code,
                media_type="application/json",
            )
        from types import SimpleNamespace

        return SimpleNamespace(
            status_code=status_code,
            content=json.dumps(payload).encode("utf-8"),
            media_type="application/json",
            headers={"content-type": "application/json"},
        )

    @router.post("/model-probe")
    async def internal_model_probe(request: Request) -> Any:
        _require_master_key(request)
        t0 = time.monotonic()

        raw_body = await request.body()
        try:
            body = json.loads(raw_body.decode("utf-8") if raw_body else "{}")
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON payload.") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="Probe payload must be a JSON object.")

        litellm_params = body.get("litellmParams")
        if not isinstance(litellm_params, dict) or not str(litellm_params.get("model") or "").strip():
            raise HTTPException(
                status_code=400,
                detail="litellmParams must be an object containing a non-empty 'model' field.",
            )

        wire_protocol = str(body.get("wireProtocol") or "openai").strip().lower() or "openai"
        prompt = str(body.get("prompt") or "Reply with OK.").strip() or "Reply with OK."
        raw_max_out = body.get("maxOutputTokens")
        try:
            max_out_val = int(raw_max_out) if raw_max_out is not None else 1024
        except (TypeError, ValueError):
            max_out_val = 1024
        max_tokens = max(16, min(max_out_val, 8192))
        verify_streaming = bool(body.get("verifyStreaming", False))
        allow_private_vpc = bool(body.get("allowPrivateVpc", False))
        raw_allowed_hosts = body.get("allowedPrivateHosts")
        allowed_private_hosts = (
            [str(h) for h in raw_allowed_hosts if str(h or "").strip()]
            if isinstance(raw_allowed_hosts, list)
            else []
        )

        def _fail(
            *,
            status_code: int,
            error_code: str,
            error_message: str,
            remediation: str,
            raw_error: Optional[str] = None,
        ) -> Dict[str, Any]:
            payload: Dict[str, Any] = {
                "ok": False,
                "latencyMs": int(round((time.monotonic() - t0) * 1000.0)),
                "statusCode": int(status_code),
                "httpStatus": int(status_code),
                "responseText": "",
                "modelVersion": None,
                "inputTokens": 0,
                "outputTokens": 0,
                "thinkingTokens": 0,
                "usageMetadata": {
                    "inputTokens": 0,
                    "cachedInputTokens": 0,
                    "outputTokens": 0,
                    "thinkingTokens": 0,
                },
                "errorCode": error_code,
                "errorMessage": _sanitize_error_message(error_message),
                "remediation": remediation,
                "verifiedWireProtocol": wire_protocol,
                "streamingVerified": False,
                "streamVerified": False,
            }
            if raw_error:
                payload["rawError"] = _sanitize_error_message(raw_error)
            return payload

        # 0. Strict allowlist of `litellmParams` keys (no arbitrary passthrough; block alternate URL/credential fields)
        call_params: Dict[str, Any] = {}
        for raw_k, raw_v in litellm_params.items():
            if not isinstance(raw_k, str) or not raw_k.strip():
                return _fail(
                    status_code=400,
                    error_code="INVALID_PROBE_PARAMS",
                    error_message="litellmParams keys must be non-empty strings.",
                    remediation="Remove malformed keys from litellmParams.",
                )
            k_clean = raw_k.strip()
            k_lower = k_clean.lower()
            if k_lower in _BLOCKED_PROBE_PARAM_KEYS or (
                _BLOCKED_PROBE_URL_LIKE_KEY_RE.search(k_lower)
                and k_lower not in ("api_base", "litellm_credential_name")
            ):
                return _fail(
                    status_code=400,
                    error_code="INVALID_PROBE_PARAMS",
                    error_message=f"Parameter '{k_clean}' is blocked in model probe requests.",
                    remediation="Use only allowlisted litellmParams fields (such as model and api_base).",
                )
            if k_lower not in _ALLOWED_PROBE_INPUT_KEYS:
                return _fail(
                    status_code=400,
                    error_code="INVALID_PROBE_PARAMS",
                    error_message=f"Parameter '{k_clean}' is not permitted in model probe requests.",
                    remediation="Remove unsupported keys from litellmParams.",
                )
            call_params[k_lower] = raw_v

        if "agy_auth_header_name" in call_params and "auth_header_name" not in call_params:
            call_params["auth_header_name"] = call_params["agy_auth_header_name"]
        if "agy_auth_header_prefix" in call_params and "auth_header_prefix" not in call_params:
            call_params["auth_header_prefix"] = call_params["agy_auth_header_prefix"]
        call_params.pop("agy_auth_header_name", None)
        call_params.pop("agy_auth_header_prefix", None)

        raw_extra_headers = call_params.get("extra_headers")
        if raw_extra_headers is not None:
            if not isinstance(raw_extra_headers, dict):
                return _fail(
                    status_code=400,
                    error_code="INVALID_PROBE_HEADERS",
                    error_message="extra_headers must be a JSON object.",
                    remediation="Provide extra_headers as a flat mapping of header names to strings.",
                )
            for hk, hv in raw_extra_headers.items():
                if not isinstance(hk, str) or not hk.strip():
                    return _fail(
                        status_code=400,
                        error_code="INVALID_PROBE_HEADERS",
                        error_message="extra_headers contains an empty or non-string header name.",
                        remediation="Remove invalid header names from extra_headers.",
                    )
                hk_lower = hk.strip().lower()
                if hk_lower in _BLOCKED_PROBE_HEADERS or hk_lower.startswith("x-agy-"):
                    return _fail(
                        status_code=400,
                        error_code="INVALID_PROBE_HEADERS",
                        error_message=f"Header '{hk.strip()}' is blocked in model probe requests.",
                        remediation="Remove sensitive or hop-by-hop headers (such as Metadata-Flavor or Authorization).",
                    )
                if isinstance(hv, (dict, list, bool)) or any(
                    ch in str(hv or "") for ch in ("\r", "\n", "\0")
                ):
                    return _fail(
                        status_code=400,
                        error_code="INVALID_PROBE_HEADERS",
                        error_message=f"Header '{hk.strip()}' contains an invalid value.",
                        remediation="Provide printable single-line header values.",
                    )
            call_params["extra_headers"] = dict(raw_extra_headers)

        raw_auth_hdr_name = call_params.get("auth_header_name")
        if raw_auth_hdr_name is not None and str(raw_auth_hdr_name).strip():
            ah_lower = str(raw_auth_hdr_name).strip().lower()
            if ah_lower in _BLOCKED_PROBE_HEADERS or ah_lower.startswith("x-agy-"):
                return _fail(
                    status_code=400,
                    error_code="INVALID_PROBE_HEADERS",
                    error_message=f"auth_header_name '{str(raw_auth_hdr_name).strip()}' is blocked in model probe requests.",
                    remediation="Use a non-sensitive custom auth header name (or omit to use the provider's default api_key handling).",
                )

        loop = asyncio.get_running_loop()
        pinned_host: Optional[str] = None
        pinned_ips: Optional[List[str]] = None

        raw_secret_ref = call_params.pop("agy_secret_ref", None)
        secret_ref_str = str(raw_secret_ref).strip() if raw_secret_ref is not None else ""
        raw_cred_name = call_params.pop("litellm_credential_name", None)
        cred_name_str = str(raw_cred_name).strip() if raw_cred_name is not None else ""

        # 1. Hardened SSRF & DNS validation on `api_base` (retaining validated IPs for pinning)
        caller_api_base = str(call_params.get("api_base") or "").strip()
        if caller_api_base:
            url_ok, url_err, pinned_host, pinned_ips = await loop.run_in_executor(
                None,
                lambda: resolve_and_validate_probe_api_base(
                    caller_api_base,
                    allow_private_vpc=allow_private_vpc,
                    allowed_private_hosts=allowed_private_hosts,
                    resolver=dns_resolver,
                ),
            )
            if not url_ok:
                return _fail(
                    status_code=400,
                    error_code="ENDPOINT_UNREACHABLE",
                    error_message=url_err,
                    remediation="Provide a valid HTTPS api_base URL (or enable allowPrivateVpc with an allowlisted internal host for VPC endpoints).",
                )

        # 1b. Refuse probing stored vault secrets against an unapproved/non-matching api_base
        router_bound_bases = (
            _collect_router_bound_api_bases(
                secret_ref=secret_ref_str or None,
                credential_name=cred_name_str or None,
            )
            if (secret_ref_str or cred_name_str)
            else []
        )
        if caller_api_base and (secret_ref_str or cred_name_str):
            sec_base_ok, sec_base_err = _verify_secret_probe_api_base(
                caller_api_base,
                resolved_ips=pinned_ips or [],
                model_name=str(call_params.get("model") or ""),
                explicit_provider=body.get("provider") or litellm_params.get("provider"),
                custom_llm_provider=call_params.get("custom_llm_provider"),
                allow_private_vpc=allow_private_vpc,
                allowed_private_hosts=allowed_private_hosts,
                bound_api_bases=router_bound_bases,
            )
            if not sec_base_ok:
                return _fail(
                    status_code=400,
                    error_code="SECRET_API_BASE_MISMATCH",
                    error_message=sec_base_err,
                    remediation="Probe stored credentials only against their bound or approved provider api_base (or allowlist the host explicitly).",
                )

        # 2. Live Secret Manager resolution (use_cache=False) proving gateway_sa access
        import callbacks as cb_mod  # type: ignore[import-not-found]

        if secret_ref_str:
            expected_proj = os.getenv("GCP_PROJECT_ID", "").strip()
            if expected_proj and callable(getattr(cb_mod, "validate_external_secret_ref", None)):
                ref_ok, ref_err = cb_mod.validate_external_secret_ref(secret_ref_str, expected_proj)
                if not ref_ok:
                    return _fail(
                        status_code=403,
                        error_code="SECRET_ACCESS_DENIED",
                        error_message=str(ref_err),
                        remediation="Ensure agy_secret_ref matches projects/<GCP_PROJECT_ID>/secrets/agy-ext-<name>/versions/<version>.",
                    )
            try:
                if secret_resolver is not None:
                    resolved_secret = await loop.run_in_executor(
                        None,
                        lambda: secret_resolver(secret_ref_str, use_cache=False),
                    )
                else:
                    resolved_secret = await loop.run_in_executor(
                        None,
                        lambda: cb_mod.resolve_external_secret_value(
                            secret_ref_str, use_cache=False
                        ),
                    )
            except Exception as exc:
                st, code, msg, rem = _classify_secret_manager_error(exc)
                return _fail(status_code=st, error_code=code, error_message=msg, remediation=rem)
            call_params["api_key"] = resolved_secret

        # 2b. Resolve LiteLLM encrypted vault credential (`litellm_credential_name`) if present
        if cred_name_str:
            cred_name = cred_name_str
            resolved_cred_values: Optional[Dict[str, Any]] = None
            if credential_resolver is not None:
                try:
                    val = credential_resolver(cred_name)
                    if isinstance(val, dict):
                        resolved_cred_values = val
                except Exception as exc:
                    return _fail(
                        status_code=502,
                        error_code="AUTH_INVALID_KEY",
                        error_message=f"Failed to resolve LiteLLM credential '{cred_name}': {type(exc).__name__}",
                        remediation="Re-enter or rotate the credential under Provider keys.",
                    )
            else:
                try:
                    import litellm  # type: ignore[import-not-found]

                    cred_list = getattr(litellm, "credential_list", None) or []
                    for item in cred_list:
                        item_name = (
                            item.get("credential_name")
                            if isinstance(item, dict)
                            else getattr(item, "credential_name", None)
                        )
                        if item_name == cred_name:
                            vals = (
                                item.get("credential_values")
                                if isinstance(item, dict)
                                else getattr(item, "credential_values", None)
                            )
                            if isinstance(vals, dict):
                                resolved_cred_values = vals
                            break
                    if resolved_cred_values is None:
                        getter = getattr(litellm, "get_credential_values", None)
                        if callable(getter):
                            vals = getter(cred_name)
                            if isinstance(vals, dict):
                                resolved_cred_values = vals
                except Exception:
                    resolved_cred_values = None

            if resolved_cred_values:
                cred_bound_base = str(resolved_cred_values.get("api_base") or "").strip()
                if cred_bound_base and caller_api_base and not _api_base_matches_bound(
                    caller_api_base, cred_bound_base
                ):
                    return _fail(
                        status_code=400,
                        error_code="SECRET_API_BASE_MISMATCH",
                        error_message="Refusing to send stored credential to an api_base that differs from its bound api_base.",
                        remediation="Omit api_base or match the api_base stored on the LiteLLM credential.",
                    )
                for ck, cv in resolved_cred_values.items():
                    if not isinstance(ck, str):
                        continue
                    ck_lower = ck.strip().lower()
                    if ck_lower in _ALLOWED_PROBE_CREDENTIAL_KEYS and cv is not None and (
                        ck_lower not in call_params or not call_params.get(ck_lower)
                    ):
                        call_params[ck_lower] = cv
                if not caller_api_base and str(call_params.get("api_base") or "").strip():
                    vault_base = str(call_params["api_base"]).strip()
                    url_ok, url_err, pinned_host, pinned_ips = await loop.run_in_executor(
                        None,
                        lambda: resolve_and_validate_probe_api_base(
                            vault_base,
                            allow_private_vpc=allow_private_vpc,
                            allowed_private_hosts=allowed_private_hosts,
                            resolver=dns_resolver,
                        ),
                    )
                    if not url_ok:
                        return _fail(
                            status_code=400,
                            error_code="ENDPOINT_UNREACHABLE",
                            error_message=url_err,
                            remediation="Stored credential api_base failed SSRF validation.",
                        )
            elif not call_params.get("api_key"):
                return _fail(
                    status_code=404,
                    error_code="AUTH_INVALID_KEY",
                    error_message=f"Saved LiteLLM credential '{cred_name}' was not found on the Gateway.",
                    remediation="Re-enter or rotate the credential under Provider keys before running the connection check.",
                )

        # 3. Apply custom auth_header_name/auth_header_prefix & sanitized extra_headers
        cb_mod._apply_deployment_auth_and_headers(call_params)
        if isinstance(call_params.get("extra_headers"), dict):
            call_params["extra_headers"] = {
                hk: hv
                for hk, hv in call_params["extra_headers"].items()
                if isinstance(hk, str)
                and hk.strip().lower() not in _BLOCKED_PROBE_HEADERS
                and not hk.strip().lower().startswith("x-agy-")
            }
            if not call_params["extra_headers"]:
                call_params.pop("extra_headers", None)

        probe_vertex_location = (
            str(
                call_params.get("vertex_location")
                or litellm_params.get("vertex_location")
                or body.get("vertexLocation")
                or body.get("vertex_location")
                or ""
            ).strip()
            or None
        )
        probe_provider = _infer_probe_provider(
            explicit_provider=body.get("provider") or litellm_params.get("provider"),
            model_name=str(call_params.get("model") or litellm_params.get("model") or ""),
            wire_protocol=wire_protocol,
            custom_llm_provider=call_params.get("custom_llm_provider")
            or litellm_params.get("custom_llm_provider"),
        )

        # 4. Execute direct litellm.acompletion with strictly allowlisted kwargs & pinned DNS
        active_acompletion = acompletion_fn
        if active_acompletion is None:
            try:
                import litellm  # type: ignore[import-not-found]

                active_acompletion = getattr(litellm, "acompletion", None)
            except Exception as exc:
                return _fail(
                    status_code=503,
                    error_code="UPSTREAM_ERROR",
                    error_message=f"litellm.acompletion unavailable: {type(exc).__name__}",
                    remediation="Verify LiteLLM runtime is installed inside the Gateway container.",
                )
        if not callable(active_acompletion):
            return _fail(
                status_code=503,
                error_code="UPSTREAM_ERROR",
                error_message="litellm.acompletion is not callable in this environment.",
                remediation="Verify LiteLLM runtime installation.",
            )

        completion_kwargs: Dict[str, Any] = {
            k: call_params[k]
            for k in _ALLOWED_PROBE_FORWARD_KEYS
            if k in call_params
        }
        completion_kwargs.update({
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": max_tokens,
            "timeout": 30,
            "num_retries": 0,
            "drop_params": True,
        })
        if verify_streaming:
            completion_kwargs["stream"] = True
            completion_kwargs["stream_options"] = {"include_usage": True}

        response_text = ""
        model_version: Optional[str] = None
        input_tokens = 0
        cached_input_tokens = 0
        output_tokens = 0
        thinking_tokens = 0
        streaming_verified = False

        try:
            async with _pin_probe_dns(pinned_host, pinned_ips):
                resp = await active_acompletion(**completion_kwargs)
            if verify_streaming:
                parts: List[str] = []
                chunk_count = 0
                last_usage_obj: Any = None
                if hasattr(resp, "__aiter__"):
                    async for chunk in resp:
                        chunk_count += 1
                        txt = _extract_stream_chunk_text(chunk)
                        if txt:
                            parts.append(txt)
                        mv = (
                            chunk.get("model")
                            if isinstance(chunk, dict)
                            else getattr(chunk, "model", None)
                        )
                        if isinstance(mv, str) and mv.strip():
                            model_version = mv.strip()
                        u = (
                            chunk.get("usage") or chunk.get("usageMetadata")
                            if isinstance(chunk, dict)
                            else getattr(chunk, "usage", None) or getattr(chunk, "usageMetadata", None)
                        )
                        if u is not None:
                            last_usage_obj = chunk
                else:
                    chunk_count = 1
                    txt = cb_mod.HierarchicalBudgetCallback._extract_response_text(resp)
                    if txt:
                        parts.append(txt)
                    last_usage_obj = resp
                response_text = "".join(parts)
                streaming_verified = chunk_count > 0
                if last_usage_obj is not None:
                    in_t, out_t, cache_t, think_t = cb_mod.HierarchicalBudgetCallback._extract_usage_tokens(
                        last_usage_obj
                    )
                    input_tokens, cached_input_tokens, output_tokens, thinking_tokens = (
                        in_t,
                        cache_t,
                        out_t,
                        think_t,
                    )
            else:
                response_text = cb_mod.HierarchicalBudgetCallback._extract_response_text(resp)
                mv = resp.get("model") if isinstance(resp, dict) else getattr(resp, "model", None)
                if isinstance(mv, str) and mv.strip():
                    model_version = mv.strip()
                in_t, out_t, cache_t, think_t = cb_mod.HierarchicalBudgetCallback._extract_usage_tokens(
                    resp
                )
                input_tokens, cached_input_tokens, output_tokens, thinking_tokens = (
                    in_t,
                    cache_t,
                    out_t,
                    think_t,
                )
        except Exception as exc:
            st, code, msg, rem = _classify_probe_error(
                exc,
                location=probe_vertex_location,
                provider=probe_provider,
            )
            raw_clean = _extract_clean_upstream_error(str(exc or ""))
            return _fail(
                status_code=st,
                error_code=code,
                error_message=msg,
                remediation=rem,
                raw_error=raw_clean if raw_clean and raw_clean != msg else None,
            )

        return {
            "ok": True,
            "latencyMs": int(round((time.monotonic() - t0) * 1000.0)),
            "statusCode": 200,
            "httpStatus": 200,
            "responseText": response_text[:2000],
            "modelVersion": model_version,
            "inputTokens": int(input_tokens),
            "outputTokens": int(output_tokens),
            "thinkingTokens": int(thinking_tokens),
            "usageMetadata": {
                "inputTokens": int(input_tokens),
                "cachedInputTokens": int(cached_input_tokens),
                "outputTokens": int(output_tokens),
                "thinkingTokens": int(thinking_tokens),
            },
            "errorCode": None,
            "errorMessage": None,
            "remediation": None,
            "verifiedWireProtocol": wire_protocol,
            "streamingVerified": bool(streaming_verified),
            "streamVerified": bool(streaming_verified),
        }

    @router.post("/secret-check")
    async def internal_secret_check(request: Request) -> Any:
        _require_master_key(request)
        raw_body = await request.body()
        try:
            body = json.loads(raw_body.decode("utf-8") if raw_body else "{}")
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON payload.") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="Payload must be a JSON object.")

        raw_ref = body.get("secretManagerRef") or body.get("secret_manager_ref") or ""
        if not isinstance(raw_ref, str) or not raw_ref.strip():
            raise HTTPException(status_code=400, detail="secretManagerRef is required.")

        import callbacks as cb_mod  # type: ignore[import-not-found]

        expected_proj = os.getenv("GCP_PROJECT_ID", "").strip()
        ref_ok, canonical_or_err = cb_mod.validate_external_secret_ref(raw_ref.strip(), expected_proj)
        if not ref_ok:
            return _json_response(
                {
                    "ok": False,
                    "canonicalRef": None,
                    "errorCode": "SECRET_ACCESS_DENIED",
                    "errorMessage": _sanitize_error_message(canonical_or_err),
                    "remediation": "Ensure the Secret Manager reference matches projects/<GCP_PROJECT_ID>/secrets/agy-ext-<name>/versions/<version>.",
                },
                status_code=403,
            )

        canonical_ref = canonical_or_err
        loop = asyncio.get_running_loop()
        try:
            if secret_resolver is not None:
                secret_val = await loop.run_in_executor(
                    None, lambda: secret_resolver(canonical_ref, use_cache=False)
                )
            else:
                secret_val = await loop.run_in_executor(
                    None,
                    lambda: cb_mod.resolve_external_secret_value(canonical_ref, use_cache=False),
                )
        except Exception as exc:
            st, code, msg, rem = _classify_secret_manager_error(exc)
            return _json_response(
                {
                    "ok": False,
                    "canonicalRef": canonical_ref,
                    "errorCode": code,
                    "errorMessage": msg,
                    "remediation": rem,
                },
                status_code=st,
            )

        byte_length = len(str(secret_val).encode("utf-8"))
        resolved_version = (
            canonical_ref.rsplit("/versions/", 1)[-1] if "/versions/" in canonical_ref else "latest"
        )
        return {
            "ok": True,
            "canonicalRef": canonical_ref,
            "secretRef": canonical_ref,
            "resolvedVersion": resolved_version,
            "byteLength": byte_length,
        }

    @router.post("/cache-invalidate")
    async def internal_cache_invalidate(request: Request) -> Any:
        _require_master_key(request)
        raw_body = await request.body()
        body: Dict[str, Any] = {}
        if raw_body and raw_body.strip():
            try:
                parsed = json.loads(raw_body.decode("utf-8"))
                if isinstance(parsed, dict):
                    body = parsed
            except Exception as exc:
                raise HTTPException(status_code=400, detail="Invalid JSON payload.") from exc

        secret_ref = body.get("secretManagerRef")
        if secret_ref is not None and not isinstance(secret_ref, str):
            secret_ref = None
        reload_router = bool(body.get("reloadRouter", False))

        local_res = await invalidate_local_caches(
            secret_ref=secret_ref,
            reload_router=reload_router,
            router_reload_fn=router_reload_fn,
        )

        published = False
        cache_epoch: Optional[int] = None
        try:
            r = await _resolve_shared_redis_client(redis_client)
            incr_fn = getattr(r, "incr", None)
            if callable(incr_fn):
                try:
                    inc_res = incr_fn(ROUTER_CACHE_EPOCH_KEY)
                    if inspect.isawaitable(inc_res):
                        inc_res = await inc_res
                    parsed_epoch = _safe_opt_int(inc_res)
                    if parsed_epoch is not None and parsed_epoch > 0:
                        cache_epoch = parsed_epoch
                        prev_seen = _CACHE_EPOCH_STATE.get("last_seen")
                        if prev_seen is None or parsed_epoch > int(prev_seen):
                            _CACHE_EPOCH_STATE["last_seen"] = parsed_epoch
                        _CACHE_EPOCH_STATE["last_checked"] = time.monotonic()
                except Exception as exc:
                    logger.debug("Optional Redis cache-epoch increment skipped: %s", exc)
            pub_fn = getattr(r, "publish", None)
            if callable(pub_fn):
                event_payload: Dict[str, Any] = {
                    "secretManagerRef": secret_ref,
                    "reloadRouter": reload_router,
                    "origin": _current_worker_id(),
                    "ts": int(time.time()),
                }
                if cache_epoch is not None:
                    event_payload["epoch"] = cache_epoch
                pub_res = pub_fn(ROUTER_SYNC_CHANNEL, json.dumps(event_payload))
                if inspect.isawaitable(pub_res):
                    await pub_res
                published = True
        except Exception as exc:
            logger.debug("Optional Redis pub/sub publish on %s skipped: %s", ROUTER_SYNC_CHANNEL, exc)

        return {
            "ok": True,
            "evictedSecrets": local_res["evictedSecrets"],
            "modelCacheCleared": local_res["modelCacheCleared"],
            "routerReloaded": local_res["routerReloaded"],
            "publishedSyncEvent": published,
            "cacheEpoch": cache_epoch,
        }

    @router.get("/pricing-hints")
    async def internal_pricing_hints(request: Request) -> Any:
        _require_master_key(request)
        try:
            models = extract_vertex_pricing_hints(model_cost=model_cost_map)
        except Exception as exc:
            logger.warning("Failed to extract pricing hints from litellm.model_cost: %s", exc)
            models = {}
        return {
            "ok": True,
            "source": "litellm_model_cost",
            "count": len(models),
            "models": models,
        }

    return router


def is_filtered_models_list_path(raw_path: str) -> Optional[str]:
    """Return canonical filtered list-models path for OpenAI, GenAI, and LiteLLM model-info aliases."""
    cleaned, has_traversal = _normalize_gateway_route_path(raw_path)
    if not cleaned or has_traversal:
        return None
    if cleaned in (
        "/v1/models",
        "/models",
        "/model/info",
        "/v1/model/info",
        "/v1beta/models",
        "/v1beta1/models",
    ):
        return cleaned
    return None


def _extract_models_request_token(request: Any, *, allow_query_key: bool = True) -> str:
    token = _extract_bearer_token(request)
    if token:
        return token
    if allow_query_key:
        qs = _extract_query_string(request)
        if qs:
            parsed_qs = parse_qs(qs, keep_blank_values=False)
            key_vals = parsed_qs.get("key")
            if key_vals and key_vals[0].strip():
                return key_vals[0].strip()
    return ""


async def _enforce_models_team_active_and_unexpired(
    r: Any,
    team_id: str,
    custom_auth_mod: Any = None,
    cb_mod: Any = None,
) -> None:
    """Fail-closed check of `agy:revoked:team:<id>` and `agy:policy:team:<id>` for `/v1/models`."""
    tid = str(team_id or "").strip()
    if not tid or tid == "team-unassigned":
        return
    if custom_auth_mod is not None:
        check_rev = getattr(custom_auth_mod, "_check_team_not_revoked_in_redis", None)
        check_pol = getattr(custom_auth_mod, "_check_team_policy_not_expired", None)
        try:
            if callable(check_rev):
                await check_rev(r, tid, param="authorization")
            if callable(check_pol):
                await check_pol(r, tid, param="authorization")
            return
        except HTTPException:
            raise
        except Exception as exc:
            code = getattr(exc, "code", None)
            msg = getattr(exc, "message", None)
            if isinstance(code, int) and 400 <= code <= 599:
                raise HTTPException(status_code=code, detail=str(msg or exc)) from exc
            raise HTTPException(
                status_code=503,
                detail="Enterprise identity directory is temporarily unavailable (fail-closed).",
            ) from exc

    get_fn = getattr(r, "get", None)
    if callable(get_fn):
        rev_raw = await get_fn(f"agy:revoked:team:{tid}")
        if isinstance(rev_raw, bytes):
            rev_raw = rev_raw.decode("utf-8", errors="replace")
        if rev_raw is not None and str(rev_raw).strip().lower() not in ("", "0", "false"):
            raise HTTPException(
                status_code=403,
                detail=f"TEAM_INACTIVE: Team '{tid}' has been deactivated.",
            )
    hgetall_fn = getattr(r, "hgetall", None)
    if callable(hgetall_fn):
        team_pol = await hgetall_fn(f"agy:policy:team:{tid}")
        if isinstance(team_pol, Mapping) and team_pol:
            eval_fn = getattr(cb_mod, "_evaluate_team_policy_denial", None) if cb_mod is not None else None
            if callable(eval_fn):
                denial = eval_fn(tid, team_pol, time.time())
                if denial is not None:
                    raise HTTPException(status_code=403, detail=str(denial[1]))
            else:
                def _dec(v: Any) -> str:
                    if isinstance(v, bytes):
                        return v.decode("utf-8", errors="replace")
                    return str(v or "")

                raw_ta = _dec(team_pol.get("team_active") if "team_active" in team_pol else team_pol.get(b"team_active")).strip().lower()
                raw_ts = _dec(team_pol.get("status") if "status" in team_pol else team_pol.get(b"status")).strip().lower()
                if raw_ta in ("false", "0") or raw_ts in ("inactive", "suspended", "disabled"):
                    raise HTTPException(status_code=403, detail=f"TEAM_INACTIVE: Team '{tid}' is inactive.")


async def _authenticate_models_caller(
    request: Any,
    *,
    redis_client: Any = None,
) -> Dict[str, Any]:
    """Authenticate a non-master caller for filtered `/v1/models` and `/v1beta/models`.

    Supports DPoP broker tokens (`agy_bt_...`), corporate mTLS certs (`custom_auth`),
    and LiteLLM Virtual Keys (`sk-...`). Fails closed with HTTP 503 on Redis errors and
    raises HTTPException(401/403) on auth/policy failures.
    """
    header_token = _extract_bearer_token(request)
    token = header_token or _extract_models_request_token(request, allow_query_key=True)
    if not header_token and token and _is_master_key_token(token):
        raise HTTPException(
            status_code=401,
            detail="Master key must be sent in an Authorization or x-api-key header, not the query string.",
        )

    try:
        import custom_auth  # type: ignore[import-not-found]
    except Exception:
        custom_auth = None  # type: ignore[assignment]

    cb_mod = sys.modules.get("callbacks")
    hb = getattr(cb_mod, "hierarchical_budget", None) if cb_mod is not None else None
    if hb is None:
        gw_shared = sys.__dict__.get("_agy_gateway_process_shared_state")
        if isinstance(gw_shared, dict):
            hb = gw_shared.get("singleton_hierarchical_budget")
    ca_redis = getattr(custom_auth, "_redis_client", None) if custom_auth is not None else None
    if ca_redis is None:
        ca_shared = sys.__dict__.get("_agy_custom_auth_shared_state")
        if isinstance(ca_shared, dict):
            ca_redis = ca_shared.get("redis_client")
    redis_configured = bool(
        redis_client is not None
        or (hb is not None and getattr(hb, "_redis", None) is not None)
        or ca_redis is not None
        or (os.getenv("REDIS_HOST") or "").strip()
    )

    if custom_auth is not None:
        try:
            auth_res = await custom_auth.user_api_key_auth(request, api_key=token)
            meta = getattr(auth_res, "metadata", None) or {}
            out_h: Dict[str, Any] = {
                "org_id": str(meta.get("org_id", "org-default")),
                "bu_id": str(meta.get("bu_id", "bu-unassigned")),
                "team_id": str(
                    meta.get(
                        "team_id",
                        getattr(auth_res, "team_id", "team-unassigned") or "team-unassigned",
                    )
                ),
                "user_id": str(
                    meta.get(
                        "user_id",
                        getattr(auth_res, "user_id", "anonymous") or "anonymous",
                    )
                ),
                "user_email": str(meta.get("user_email", "unknown@corp.internal")),
            }
            if meta.get("primary_team_id"):
                out_h["primary_team_id"] = str(meta["primary_team_id"])
            if isinstance(meta.get("secondary_team_ids"), list):
                out_h["secondary_team_ids"] = [str(t) for t in meta["secondary_team_ids"] if str(t).strip()]
            if "allowed_models" in meta and isinstance(meta.get("allowed_models"), (list, tuple, set, frozenset)):
                out_h["allowed_models"] = [
                    str(m).strip().lower() for m in meta["allowed_models"] if str(m).strip()
                ]
            if redis_configured and out_h.get("team_id") and out_h["team_id"] != "team-unassigned":
                try:
                    r = await _resolve_shared_redis_client(redis_client)
                    await _enforce_models_team_active_and_unexpired(
                        r, out_h["team_id"], custom_auth_mod=custom_auth, cb_mod=cb_mod
                    )
                except HTTPException:
                    raise
                except Exception as exc:
                    logger.warning("Redis team check failed on /v1/models (fail-closed): %s", exc)
                    raise HTTPException(
                        status_code=503,
                        detail="Enterprise identity directory is temporarily unavailable (fail-closed).",
                    ) from exc
            return out_h
        except HTTPException:
            raise
        except ValueError:
            pass  # Delegate to LiteLLM Virtual Key lookup
        except Exception as exc:
            code = int(getattr(exc, "code", 401) or 401)
            msg = str(getattr(exc, "message", None) or exc)
            raise HTTPException(status_code=code, detail=msg) from exc

    if not token:
        raise HTTPException(
            status_code=401,
            detail="Authentication required to list models.",
        )

    # Validate LiteLLM Virtual Key (never accepting master key here — handled before calling)
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    key_obj: Any = None
    if proxy_server is not None:
        prisma_client = getattr(proxy_server, "prisma_client", None)
        user_api_key_cache = getattr(proxy_server, "user_api_key_cache", None)
        proxy_logging_obj = getattr(proxy_server, "proxy_logging_obj", None)
        hashed = hashlib.sha256(token.encode("utf-8")).hexdigest()
        try:
            from litellm.proxy.auth.auth_checks import get_key_object  # type: ignore[import-not-found]

            sig = inspect.signature(get_key_object)
            call_kwargs: Dict[str, Any] = {
                "hashed_token": hashed,
                "prisma_client": prisma_client,
                "user_api_key_cache": user_api_key_cache,
                "parent_otel_span": None,
                "proxy_logging_obj": proxy_logging_obj,
            }
            filtered = {k: v for k, v in call_kwargs.items() if k in sig.parameters}
            key_obj = await get_key_object(**filtered)
        except HTTPException:
            raise
        except Exception:
            key_obj = None

        if key_obj is None:
            try:
                from litellm.proxy.auth.user_api_key_auth import user_api_key_auth  # type: ignore[import-not-found]

                key_obj = await user_api_key_auth(request=request, api_key=token)
            except HTTPException:
                raise
            except Exception as exc:
                raise HTTPException(status_code=401, detail="Invalid or expired virtual API key.") from exc

    if key_obj is None:
        raise HTTPException(status_code=401, detail="Invalid or expired virtual API key.")

    expires = key_obj.get("expires") if isinstance(key_obj, dict) else getattr(key_obj, "expires", None)
    if expires is not None:
        exp_dt: Optional[dt.datetime] = None
        if isinstance(expires, dt.datetime):
            exp_dt = expires if expires.tzinfo else expires.replace(tzinfo=dt.timezone.utc)
        elif isinstance(expires, str) and expires.strip():
            try:
                parsed_exp = dt.datetime.fromisoformat(expires.strip().replace("Z", "+00:00"))
                exp_dt = parsed_exp if parsed_exp.tzinfo else parsed_exp.replace(tzinfo=dt.timezone.utc)
            except ValueError:
                exp_dt = None
        if exp_dt is not None and exp_dt <= dt.datetime.now(dt.timezone.utc):
            raise HTTPException(status_code=401, detail="Virtual API key has expired.")

    meta = (key_obj.get("metadata") if isinstance(key_obj, dict) else getattr(key_obj, "metadata", None)) or {}
    auth_phase = str(meta.get("auth_phase") or meta.get("auth_method") or "virtual_key").strip().lower()

    if auth_phase == "phase1_portal" and redis_configured:
        try:
            r = await _resolve_shared_redis_client(redis_client)
            raw_p1 = await _read_scope_policy_field(r, "agy:ops:settings", "allow_phase1_static_keys")
            if isinstance(raw_p1, bytes):
                raw_p1 = raw_p1.decode("utf-8", errors="replace")
            if str(raw_p1 if raw_p1 is not None else "false").strip().lower() == "false":
                raise HTTPException(
                    status_code=403,
                    detail="Phase 1 static API keys are disabled by organization policy.",
                )
        except HTTPException:
            raise
        except Exception as exc:
            logger.warning("Redis Phase 1 policy lookup failed on /v1/models (fail-closed): %s", exc)
            raise HTTPException(
                status_code=503,
                detail="Enterprise policy store is temporarily unavailable (fail-closed).",
            ) from exc

    key_team = key_obj.get("team_id") if isinstance(key_obj, dict) else getattr(key_obj, "team_id", None)
    key_user = key_obj.get("user_id") if isinstance(key_obj, dict) else getattr(key_obj, "user_id", None)
    hierarchy: Dict[str, Any] = {
        "org_id": str(meta.get("org_id", "org-default")),
        "bu_id": str(meta.get("bu_id", "bu-unassigned")),
        "team_id": str(meta.get("team_id", key_team or "team-unassigned")),
        "user_id": str(meta.get("user_id", key_user or "anonymous")),
        "user_email": str(meta.get("user_email", "unknown@corp.internal")),
    }

    # Preserve VK-level or metadata-level allowed_models (distinct from unrestricted).
    vk_allowed: Optional[Set[str]] = None
    raw_key_models = key_obj.get("models") if isinstance(key_obj, dict) else getattr(key_obj, "models", None)
    if isinstance(raw_key_models, (list, tuple, set, frozenset)) and len(raw_key_models) > 0:
        norm_km = {str(m).strip().lower() for m in raw_key_models if str(m).strip()}
        if norm_km and not (norm_km & {"all-proxy-models", "*"}):
            vk_allowed = norm_km
    if "allowed_models" in meta and isinstance(meta.get("allowed_models"), (list, tuple, set, frozenset)):
        norm_mm = {str(m).strip().lower() for m in meta["allowed_models"] if str(m).strip()}
        vk_allowed = norm_mm if vk_allowed is None else (vk_allowed & norm_mm)
    if vk_allowed is not None:
        hierarchy["allowed_models"] = sorted(vk_allowed)

    uid = hierarchy["user_id"]
    if uid and uid != "anonymous" and redis_configured:
        try:
            r = await _resolve_shared_redis_client(redis_client)
            get_fn = getattr(r, "get", None)
            if callable(get_fn):
                rev_raw = await get_fn(f"agy:revoked:user:{uid}")
                if isinstance(rev_raw, bytes):
                    rev_raw = rev_raw.decode("utf-8", errors="replace")
                if rev_raw is not None and str(rev_raw).strip().lower() not in ("", "0", "false"):
                    raise HTTPException(
                        status_code=401,
                        detail="USER_REVOKED: This user account has been revoked.",
                    )
                raw_user = await get_fn(f"agy:user_id:{uid}")
                if isinstance(raw_user, bytes):
                    raw_user = raw_user.decode("utf-8", errors="replace")
                vk_user_rec: Optional[Dict[str, Any]] = None
                if isinstance(raw_user, str) and raw_user.strip():
                    parsed_rec = json.loads(raw_user)
                    if not isinstance(parsed_rec, dict):
                        raise ValueError("Invalid user record JSON")
                    vk_user_rec = parsed_rec
                elif isinstance(raw_user, dict):
                    vk_user_rec = raw_user
                if isinstance(vk_user_rec, dict):
                    vk_status = str(vk_user_rec.get("status") or vk_user_rec.get("user_status") or "active").strip().lower()
                    if vk_status != "active":
                        raise HTTPException(
                            status_code=403,
                            detail=f"USER_INACTIVE: Your account status is '{vk_status}'.",
                        )
                    raw_ta = vk_user_rec.get("team_active")
                    if raw_ta is False or (isinstance(raw_ta, str) and raw_ta.strip().lower() in ("false", "0")):
                        raise HTTPException(
                            status_code=403,
                            detail="TEAM_INACTIVE: Your team is inactive.",
                        )
                    raw_exp = vk_user_rec.get("cohort_expires_at")
                    if raw_exp is not None and str(raw_exp).strip() != "":
                        parse_exp_fn = (
                            getattr(custom_auth, "_parse_cohort_expiry_epoch", None)
                            if custom_auth is not None
                            else None
                        ) or (
                            getattr(cb_mod, "_parse_cohort_expiry_epoch", None)
                            if cb_mod is not None
                            else None
                        )
                        parsed_exp = parse_exp_fn(raw_exp) if callable(parse_exp_fn) else None
                        if parsed_exp is None or time.time() > parsed_exp:
                            raise HTTPException(
                                status_code=403,
                                detail="COHORT_EXPIRED: Your cohort access period has expired.",
                            )
                    if vk_user_rec.get("org_id"):
                        hierarchy["org_id"] = str(vk_user_rec["org_id"]).strip() or hierarchy["org_id"]
                    if vk_user_rec.get("bu_id"):
                        hierarchy["bu_id"] = str(vk_user_rec["bu_id"]).strip() or hierarchy["bu_id"]
                    if vk_user_rec.get("team_id"):
                        hierarchy["team_id"] = str(vk_user_rec["team_id"]).strip() or hierarchy["team_id"]
                    if vk_user_rec.get("user_email"):
                        hierarchy["user_email"] = str(vk_user_rec["user_email"]).strip() or hierarchy["user_email"]
                    if isinstance(vk_user_rec.get("secondary_team_ids"), list):
                        hierarchy["secondary_team_ids"] = [
                            str(t) for t in vk_user_rec["secondary_team_ids"] if str(t).strip()
                        ]
            await _enforce_models_team_active_and_unexpired(
                r, hierarchy["team_id"], custom_auth_mod=custom_auth, cb_mod=cb_mod
            )
        except HTTPException:
            raise
        except Exception as exc:
            logger.warning("Redis user/team lookup failed on /v1/models (fail-closed): %s", exc)
            raise HTTPException(
                status_code=503,
                detail="Enterprise identity directory is temporarily unavailable (fail-closed).",
            ) from exc
    return hierarchy


_MODEL_CATALOG_SCAN_CACHE_TTL_SEC = float(os.getenv("MODEL_CATALOG_SCAN_CACHE_TTL_SEC", "5.0"))
_model_catalog_scan_cache: Dict[int, Tuple[float, Dict[str, Dict[str, str]]]] = (
    _OTEL_SHARED_STATE.setdefault("model_catalog_scan_cache", {})
)


def _clear_model_catalog_scan_cache() -> None:
    _model_catalog_scan_cache.clear()


def _load_config_yaml_model_names() -> List[str]:
    """Read baseline callable model names from gateway/config.yaml for cold-start empty Redis fallback."""
    cfg_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.yaml")
    if not os.path.isfile(cfg_path):
        return []
    try:
        import yaml  # type: ignore[import-not-found]

        with open(cfg_path, "r", encoding="utf-8") as fh:
            parsed = yaml.safe_load(fh)
        if not isinstance(parsed, Mapping):
            return []
        names: List[str] = []
        for entry in parsed.get("model_list") or []:
            if not isinstance(entry, Mapping):
                continue
            m_name = str(entry.get("model_name") or "").strip()
            if m_name and not m_name.lower().startswith("__agy_probe_") and m_name not in names:
                names.append(m_name)
        return names
    except Exception:
        return []


async def _scan_redis_model_hashes(r: Any) -> Dict[str, Dict[str, str]]:
    """Fetch all `agy:model:*` hashes from Redis with pipelined HGETALL and a short 5s cache."""
    if callable(getattr(r, "get", None)):
        await check_cache_epoch(redis_client=r, force=False, reload_router=False)
    now_mono = time.monotonic()
    cache_key = id(r)
    cached = _model_catalog_scan_cache.get(cache_key)
    if cached is not None and now_mono < cached[0]:
        return {k: dict(v) for k, v in cached[1].items()}

    keys: List[str] = []
    scan_iter = getattr(r, "scan_iter", None)
    if callable(scan_iter):
        it = scan_iter(match="agy:model:*")
        if hasattr(it, "__aiter__"):
            async for k in it:
                keys.append(k.decode("utf-8", errors="replace") if isinstance(k, bytes) else str(k))
        else:
            for k in it:
                keys.append(k.decode("utf-8", errors="replace") if isinstance(k, bytes) else str(k))
    else:
        keys_fn = getattr(r, "keys", None)
        if callable(keys_fn):
            raw_keys = keys_fn("agy:model:*")
            if inspect.isawaitable(raw_keys):
                raw_keys = await raw_keys
            for k in raw_keys or []:
                keys.append(k.decode("utf-8", errors="replace") if isinstance(k, bytes) else str(k))
        elif isinstance(getattr(r, "hashes", None), dict):
            keys = [k for k in r.hashes.keys() if isinstance(k, str) and k.startswith("agy:model:")]

    filtered_keys: List[Tuple[str, str]] = []
    for key in sorted(set(keys)):
        if not key.startswith("agy:model:"):
            continue
        model_id = key[len("agy:model:"):].strip()
        if not model_id or model_id.lower().startswith("__agy_probe_"):
            continue
        filtered_keys.append((key, model_id))

    models: Dict[str, Dict[str, str]] = {}
    if not filtered_keys:
        if len(_model_catalog_scan_cache) >= 32:
            _model_catalog_scan_cache.clear()
        _model_catalog_scan_cache[cache_key] = (
            now_mono + _MODEL_CATALOG_SCAN_CACHE_TTL_SEC,
            {},
        )
        return models

    pipeline_fn = getattr(r, "pipeline", None)
    if callable(pipeline_fn):
        try:
            pipe = pipeline_fn(transaction=False)
            for key, _ in filtered_keys:
                pipe.hgetall(key)
            results = await pipe.execute()
            for (_, model_id), raw in zip(filtered_keys, results):
                if isinstance(raw, dict) and raw:
                    models[model_id] = {
                        (k.decode("utf-8", errors="replace") if isinstance(k, bytes) else str(k)): (
                            v.decode("utf-8", errors="replace") if isinstance(v, bytes) else str(v)
                        )
                        for k, v in raw.items()
                    }
            if len(_model_catalog_scan_cache) >= 32:
                _model_catalog_scan_cache.clear()
            _model_catalog_scan_cache[cache_key] = (
                now_mono + _MODEL_CATALOG_SCAN_CACHE_TTL_SEC,
                {k: dict(v) for k, v in models.items()},
            )
            return models
        except Exception:
            models.clear()

    hgetall_fn = getattr(r, "hgetall", None)
    if not callable(hgetall_fn):
        return models
    for key, model_id in filtered_keys:
        raw = await hgetall_fn(key)
        if isinstance(raw, dict) and raw:
            models[model_id] = {
                (k.decode("utf-8", errors="replace") if isinstance(k, bytes) else str(k)): (
                    v.decode("utf-8", errors="replace") if isinstance(v, bytes) else str(v)
                )
                for k, v in raw.items()
            }
    if len(_model_catalog_scan_cache) >= 32:
        _model_catalog_scan_cache.clear()
    _model_catalog_scan_cache[cache_key] = (
        now_mono + _MODEL_CATALOG_SCAN_CACHE_TTL_SEC,
        {k: dict(v) for k, v in models.items()},
    )
    return models


def _hierarchy_policy_keys(hierarchy: Mapping[str, Any]) -> List[str]:
    return [
        f"agy:policy:{scope}:{hierarchy[field]}"
        for scope, field in (
            ("org", "org_id"),
            ("bu", "bu_id"),
            ("team", "team_id"),
            ("user", "user_id"),
        )
        if hierarchy.get(field)
    ]


async def _read_scope_policy_field(r: Any, pkey: str, field: str) -> Any:
    hget_fn = getattr(r, "hget", None)
    if callable(hget_fn):
        return await hget_fn(pkey, field)
    hgetall_fn = getattr(r, "hgetall", None)
    if callable(hgetall_fn):
        pol = await hgetall_fn(pkey)
        if isinstance(pol, Mapping):
            val = pol.get(field)
            if val is None:
                val = pol.get(field.encode("utf-8"))
            return val
    return None


async def _compute_effective_allowed_for_models(
    r: Any,
    hierarchy: Mapping[str, Any],
) -> Optional[Set[str]]:
    """Compute strict `org ∩ bu ∩ team ∩ user ∩ caller` `allowed_models_json` intersection from Redis."""
    import callbacks as cb_mod  # type: ignore[import-not-found]

    effective: Optional[Set[str]] = None
    for pkey in _hierarchy_policy_keys(hierarchy):
        raw = await _read_scope_policy_field(r, pkey, "allowed_models_json")
        scope_allowed = cb_mod.HierarchicalBudgetCallback._parse_allowed_models_raw(raw)
        if scope_allowed is None:
            continue
        effective = set(scope_allowed) if effective is None else (effective & scope_allowed)
    caller_allowed = hierarchy.get("allowed_models")
    if isinstance(caller_allowed, (list, tuple, set, frozenset)):
        caller_set = {str(m).strip().lower() for m in caller_allowed if str(m).strip()}
        effective = set(caller_set) if effective is None else (effective & caller_set)
    return effective


async def _compute_effective_max_input_tokens_for_models(
    r: Any,
    hierarchy: Mapping[str, Any],
) -> Optional[int]:
    """Return the strictest positive `max_input_tokens_per_request` across org/bu/team/user."""
    cap: Optional[int] = None
    for pkey in _hierarchy_policy_keys(hierarchy):
        raw = await _read_scope_policy_field(r, pkey, "max_input_tokens_per_request")
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="ignore")
        parsed = _safe_pos_int(raw)
        if parsed is not None:
            cap = parsed if cap is None else min(cap, parsed)
    return cap


EFFORT_LEVELS: Tuple[str, ...] = ("low", "medium", "high", "xhigh", "max")
EFFORT_LABELS: Dict[str, str] = {
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "XHigh",
    "max": "Max",
}
_EFFORT_LEVEL_SET = frozenset(EFFORT_LEVELS)
_EFFORT_SUFFIX_RE = re.compile(r"-(low|medium|high|xhigh|max)$", re.IGNORECASE)
_NON_REASONING_MODEL_RE = re.compile(
    r"(?:^|[-_./])(flash[-_]lite|haiku|mini|nano|embed|embedding|imagen|dall-e|image|audio|tts|whisper|moderation|rerank)(?:$|[-_./])",
    re.IGNORECASE,
)
_OPENAI_OR_XAI_MODEL_RE = re.compile(r"(?:^|[-_./])(gpt-|o[1-9]|grok)", re.IGNORECASE)
_GENERIC_REASONING_MODEL_RE = re.compile(
    r"(?:deepseek-r|qwq|thinking|reasoner|reasoning|(?:^|[-_./])r1(?:$|[-_./]))",
    re.IGNORECASE,
)
_TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE = re.compile(
    r"\s*\((?:low|medium|high|x-?high|max|workhorse|balanced(?:\s+pro)?|frontier(?:\s+reasoning)?|deep\s+reasoning|reasoning|thinking|fast(?:\s+worker)?|economy|preview|public\s+preview|private\s+preview|experimental|beta)\)\s*$",
    re.IGNORECASE,
)
_GENAI_ACTION_PATH_RE = re.compile(
    r"^(?P<prefix>/(?:v1beta1?|v1)/models/)(?P<model>[^/:?]+)(?P<action>:(?:streamGenerateContent|generateContent|countTokens))$",
    re.IGNORECASE,
)
_MAX_GENAI_EFFORT_REWRITE_BODY_BYTES = 16 * 1024 * 1024


def _normalize_effort_levels(raw: Any) -> Optional[List[str]]:
    """Normalize an explicit effort-level override (list or JSON string) in canonical order.

    Returns `None` for Auto (missing/null/empty string/invalid JSON), and `[]` for explicit Off.
    """
    if raw is None:
        return None
    items: Any = raw
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str):
        cleaned = raw.strip()
        if not cleaned or cleaned.lower() in ("null", "none", "auto"):
            return None
        try:
            items = json.loads(cleaned)
        except Exception:
            return None
        if items is None:
            return None
    if not isinstance(items, (list, tuple)):
        return None
    valid: Set[str] = set()
    for item in items:
        if not isinstance(item, str):
            continue
        lvl = item.strip().lower()
        if lvl in _EFFORT_LEVEL_SET:
            valid.add(lvl)
    return [lvl for lvl in EFFORT_LEVELS if lvl in valid]


def _clean_base_model_display_name(display_name: Optional[str], model_id: str) -> str:
    """Strip trailing descriptive or effort parentheticals so `<Base> (<Effort>)` stays crisp."""
    fallback = str(model_id or "").strip()
    initial = (
        display_name.strip()
        if isinstance(display_name, str) and display_name.strip()
        else fallback
    )
    cleaned = initial
    while _TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE.search(cleaned):
        nxt = _TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE.sub("", cleaned).strip()
        if not nxt or nxt == cleaned:
            break
        cleaned = nxt
    return cleaned or initial or fallback


def _resolve_model_effort_levels(
    model_id: str,
    provider: Optional[str] = None,
    tier: Optional[str] = None,
    explicit_effort_levels: Any = None,
    *,
    supports_thinking: Optional[bool] = None,
) -> List[str]:
    """Zero-hardcode adaptive reasoning-effort resolver mirroring `packages/shared/src/modelEffort.ts`."""
    normalized_explicit = _normalize_effort_levels(explicit_effort_levels)
    if normalized_explicit is not None:
        return normalized_explicit

    mid = str(model_id or "").strip()
    if not mid or _EFFORT_SUFFIX_RE.search(mid):
        return []

    norm_tier = (
        re.sub(r"[\s-]+", "_", str(tier).strip().lower())
        if isinstance(tier, str) and tier.strip()
        else ""
    )
    if (
        supports_thinking is False
        or norm_tier == "flash_lite"
        or _NON_REASONING_MODEL_RE.search(mid)
    ):
        return []

    norm_provider = str(provider).strip().lower() if isinstance(provider, str) else ""

    if norm_provider == "anthropic" or re.search(r"claude", mid, re.IGNORECASE):
        return ["low", "medium", "high", "max"]

    if norm_provider == "google" or re.search(r"gemini", mid, re.IGNORECASE):
        if norm_tier == "frontier" and not re.search(r"(?:helium|neon|hydrogen)", mid, re.IGNORECASE):
            return ["low", "medium", "high"]
        return ["low", "medium", "high", "xhigh"]

    if norm_provider in ("openai", "xai") or _OPENAI_OR_XAI_MODEL_RE.search(mid):
        return ["low", "medium", "high", "xhigh"]

    if supports_thinking is True or _GENERIC_REASONING_MODEL_RE.search(mid):
        return ["low", "medium", "high"]

    return []


def _has_genai_credential_header(raw_headers: Iterable[Tuple[bytes, bytes]]) -> bool:
    """Lightweight pre-body check requiring Authorization / x-goog-api-key / x-api-key (or verified mTLS edge)."""
    mtls_cert_present = False
    mtls_edge_val = ""
    for raw_k, raw_v in raw_headers or ():
        k = (raw_k.decode("latin-1", errors="ignore") if isinstance(raw_k, (bytes, bytearray)) else str(raw_k)).strip().lower()
        v = (raw_v.decode("latin-1", errors="ignore") if isinstance(raw_v, (bytes, bytearray)) else str(raw_v)).strip()
        if not v:
            continue
        if k == "authorization":
            low_v = v.lower()
            if low_v.startswith("bearer "):
                if v[7:].strip():
                    return True
            elif low_v.startswith("dpop "):
                if v[5:].strip():
                    return True
            elif low_v not in ("bearer", "dpop"):
                return True
        elif k in ("x-goog-api-key", "x-api-key"):
            return True
        elif k == "x-client-cert-present" and v.lower() == "true":
            mtls_cert_present = True
        elif k == "x-agy-lb-edge-secret":
            mtls_edge_val = v
    if mtls_cert_present and (os.getenv("MTLS_TRUST_PROXY_HEADERS") or "").strip().lower() == "true":
        expected_edge = (os.getenv("MTLS_EDGE_SECRET") or "").strip()
        if expected_edge and mtls_edge_val and hmac.compare_digest(mtls_edge_val, expected_edge):
            return True
    return False


async def _rewrite_genai_effort_asgi_request(
    scope: Mapping[str, Any],
    receive: Any,
    *,
    redis_client: Any = None,
) -> Tuple[Any, Any]:
    """Rewrite `/v1beta/models/<base>-<effort>:streamGenerateContent` (and `:generateContent`)
    to `<base>` and inject `thinkingConfig` into the JSON body when absent.

    Preserves the original path on `scope["_agy_original_path"]` so RFC 9449 DPoP `htu`
    verification in `custom_auth.py` validates against the exact path signed by the client.
    Rejects unauthenticated effort-suffixed requests with HTTP 401 before touching Redis or
    reading the body, checks `router_map` before querying Redis, and rejects bodies over
    `_MAX_GENAI_EFFORT_REWRITE_BODY_BYTES` with HTTP 413.
    """
    raw_path = str(scope.get("path") or "")
    decoded_path = unquote(raw_path)
    match = _GENAI_ACTION_PATH_RE.match(decoded_path)
    if not match:
        return scope, receive

    import callbacks as cb_mod  # type: ignore[import-not-found]

    raw_model_seg = match.group("model")
    slug = cb_mod._extract_raw_model_slug(raw_model_seg)
    base_slug, effort = cb_mod._extract_model_effort_suffix(raw_model_seg)
    if not slug or not base_slug or not effort:
        return scope, receive

    raw_headers = list(scope.get("headers") or [])
    if not _has_genai_credential_header(raw_headers):
        raise HTTPException(
            status_code=401,
            detail="Authentication required (missing Authorization, x-goog-api-key, or x-api-key header).",
        )

    # Check router_map before querying Redis so arbitrary `<random>-high` slugs never thrash Redis.
    router_map_fn = getattr(cb_mod, "_get_router_model_name_map", None)
    router_map = router_map_fn() if callable(router_map_fn) else None
    if router_map is not None:
        canonical_base_pre = cb_mod.MODEL_ALIASES.get(base_slug, base_slug)
        raw_clean = str(raw_model_seg).strip()
        if "/models/" in raw_clean:
            raw_clean = raw_clean.rsplit("/models/", 1)[-1]
        if ":" in raw_clean:
            raw_clean = raw_clean.split(":", 1)[0]
        raw_lower = raw_clean.strip().lower()
        provider_prefix = (
            raw_lower[: len(raw_lower) - len(slug)]
            if raw_lower.endswith(slug) and len(raw_lower) > len(slug)
            else ""
        )
        if slug in router_map or raw_lower in router_map:
            return scope, receive
        base_candidates = {base_slug, canonical_base_pre}
        if provider_prefix:
            base_candidates.add(f"{provider_prefix}{base_slug}")
            base_candidates.add(f"{provider_prefix}{canonical_base_pre}")
        if not (base_candidates & set(router_map.keys())):
            return scope, receive

    adaptive_target = await cb_mod._resolve_adaptive_effort_target(
        raw_model_seg,
        redis_client=redis_client,
    )
    if adaptive_target is None:
        return scope, receive

    routed_base_model, canonical_base, effort_level = adaptive_target
    prefix = match.group("prefix")
    action = match.group("action")
    rewritten_path = f"{prefix}{routed_base_model}{action}"

    new_scope: Dict[str, Any] = dict(scope)
    new_scope["_agy_original_path"] = raw_path
    new_scope["path"] = rewritten_path
    if "raw_path" in new_scope:
        new_scope["raw_path"] = rewritten_path.encode("utf-8")

    if action.lower() not in (":generatecontent", ":streamgeneratecontent"):
        return new_scope, receive

    # Reject oversized Content-Length before reading body; skip rewrite for compressed payloads.
    is_compressed = False
    for k, v in raw_headers:
        kl = (k.decode("latin-1", errors="ignore") if isinstance(k, (bytes, bytearray)) else str(k)).strip().lower()
        vv = (v.decode("latin-1", errors="ignore") if isinstance(v, (bytes, bytearray)) else str(v)).strip()
        if kl == "content-length" and vv:
            try:
                if int(vv) > _MAX_GENAI_EFFORT_REWRITE_BODY_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Request body exceeds {_MAX_GENAI_EFFORT_REWRITE_BODY_BYTES} bytes limit.",
                    )
            except ValueError:
                pass
        elif kl == "content-encoding" and vv.lower() not in ("", "identity"):
            is_compressed = True
    if is_compressed:
        return new_scope, receive

    chunks: List[bytes] = []
    total_bytes = 0
    saw_disconnect = False
    while True:
        msg = await receive()
        if not isinstance(msg, Mapping):
            break
        msg_type = msg.get("type")
        if msg_type == "http.disconnect":
            saw_disconnect = True
            break
        if msg_type != "http.request":
            continue
        chunk = bytes(msg.get("body") or b"")
        if chunk:
            total_bytes += len(chunk)
            if total_bytes > _MAX_GENAI_EFFORT_REWRITE_BODY_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail=f"Request body exceeds {_MAX_GENAI_EFFORT_REWRITE_BODY_BYTES} bytes limit.",
                )
            chunks.append(chunk)
        if not msg.get("more_body", False):
            break

    raw_body = b"".join(chunks)
    out_body = raw_body
    if raw_body.strip():
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
        except Exception:
            parsed = None
        if isinstance(parsed, dict):
            injected = cb_mod._inject_effort_into_payload(
                parsed,
                target_model=canonical_base,
                effort=effort_level,
                force_genai=True,
            )
            if injected:
                out_body = json.dumps(parsed, separators=(",", ":")).encode("utf-8")
                updated_headers = [
                    (k, v)
                    for k, v in raw_headers
                    if k.lower() not in (b"content-length", b"transfer-encoding")
                ]
                updated_headers.append((b"content-length", str(len(out_body)).encode("ascii")))
                new_scope["headers"] = updated_headers

    body_delivered = False

    async def _replay_receive() -> Dict[str, Any]:
        nonlocal body_delivered
        if not body_delivered:
            body_delivered = True
            return {"type": "http.request", "body": out_body, "more_body": False}
        if saw_disconnect:
            return {"type": "http.disconnect"}
        return await receive()

    return new_scope, _replay_receive


def _get_loaded_router_models() -> Optional[Dict[str, str]]:
    """Map lowercased non-probe model names in LiteLLM's `llm_router.model_list` to the model each one calls
    (`litellm_params.model`, "" when not set), or None if unavailable."""
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    llm_router = getattr(proxy_server, "llm_router", None) if proxy_server is not None else None
    model_list = getattr(llm_router, "model_list", None) if llm_router is not None else None
    if not isinstance(model_list, list) or not model_list:
        return None
    routes: Dict[str, str] = {}
    for entry in model_list:
        if not isinstance(entry, Mapping):
            continue
        name = str(entry.get("model_name") or "").strip().lower()
        if not name or name.startswith("__agy_probe_"):
            continue
        params = entry.get("litellm_params")
        target = str(params.get("model") or "").strip() if isinstance(params, Mapping) else ""
        routes[name] = routes.get(name) or target
    return routes if routes else None


def _catalog_effort_levels(model_id: str, cfg: Mapping[str, str]) -> List[str]:
    """Effort levels of one catalog model, from the fields of its `agy:model:<id>` hash."""
    raw_explicit = cfg.get("effort_levels")
    if raw_explicit is None:
        raw_explicit = cfg.get("effort_levels_json")
    return _resolve_model_effort_levels(
        model_id,
        cfg.get("provider"),
        cfg.get("tier"),
        raw_explicit,
        supports_thinking=_parse_optional_flag(cfg.get("supports_thinking")),
    )


def _parse_optional_flag(raw: Any) -> Optional[bool]:
    cleaned = str(raw or "").strip().lower()
    if cleaned == "true":
        return True
    if cleaned == "false":
        return False
    return None


_DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000
_DEFAULT_LAPTOP_CONTEXT_WINDOW_TOKENS = 250_000
_DEFAULT_MAX_OUTPUT_TOKENS = 8_192
# Tools keep this much of the context free for the answer, so a model's full 128K would shorten the chat.
_MAX_AUTOMATIC_OUTPUT_TOKENS = 65_536
_litellm_model_limits_cache: Dict[Tuple[str, ...], Dict[str, Any]] = (
    _OTEL_SHARED_STATE.setdefault("litellm_model_limits_cache", {})
)
_litellm_model_limits_source_box: Dict[str, Any] = _OTEL_SHARED_STATE.setdefault(
    "litellm_model_limits_source", {"map": None, "len": 0}
)
_litellm_model_limits_source: Tuple[Any, int] = (
    _litellm_model_limits_source_box["map"],
    int(_litellm_model_limits_source_box["len"]),
)


def _litellm_cost_map_keys(name: str) -> List[str]:
    """Keys of `litellm.model_cost` that can describe `name`, best match first."""
    keys = [name]
    for slug, _ in _vertex_pricing_candidates_for_key(name, {}):
        keys.extend((f"vertex_ai/{slug}", slug))
    if "/" in name:
        keys.append(name.split("/", 1)[1])
    return list(dict.fromkeys(keys))


def _lookup_litellm_model_limits(names: Iterable[str]) -> Dict[str, Any]:
    """Context size, answer size, picture and tool support of a model from `litellm.model_cost`.

    The first name with a context size wins. Fields are merged over the keys of a name, because the
    router adds rows such as `vertex_ai/claude-opus-5-6` that hold only prices, while the limits
    stay in the plain `claude-opus-5-6` row.
    """
    global _litellm_model_limits_source
    try:
        import litellm  # type: ignore[import-not-found]

        cost_map: Any = getattr(litellm, "model_cost", None)
    except Exception:
        cost_map = None
    if not isinstance(cost_map, Mapping):
        return {}

    if (
        _litellm_model_limits_source_box.get("map") is not cost_map
        or int(_litellm_model_limits_source_box.get("len", 0)) != len(cost_map)
    ):
        _litellm_model_limits_cache.clear()
        _litellm_model_limits_source_box["map"] = cost_map
        _litellm_model_limits_source_box["len"] = len(cost_map)
        _litellm_model_limits_source = (cost_map, len(cost_map))

    lookup_names = tuple(dict.fromkeys(n for n in (str(raw or "").strip() for raw in names) if n))
    cached = _litellm_model_limits_cache.get(lookup_names)
    if cached is not None:
        return cached

    limits: Dict[str, Any] = {}
    for name in lookup_names:
        for key in _litellm_cost_map_keys(name):
            entry = cost_map.get(key)
            if not isinstance(entry, Mapping):
                continue
            for field in ("max_input_tokens", "max_output_tokens"):
                tokens = _safe_pos_int(entry.get(field))
                if tokens is not None:
                    limits.setdefault(field, tokens)
            for field in ("supports_vision", "supports_function_calling"):
                if isinstance(entry.get(field), bool):
                    limits.setdefault(field, entry[field])
        if "max_input_tokens" in limits:
            break
    _litellm_model_limits_cache[lookup_names] = limits
    return limits


def _safe_nonneg_int(raw: Any) -> Optional[int]:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(val) or val < 0:
        return None
    return int(val)


def _describe_model_pricing(model_id: str, cfg: Mapping[str, Any]) -> Dict[str, Any]:
    """Return catalog pricing for one model from Redis config, falling back to `callbacks` defaults."""
    cb_mod = sys.modules.get("callbacks")
    if cb_mod is None:
        try:
            import callbacks as cb_mod  # type: ignore[import-not-found,no-redef]
        except Exception:
            cb_mod = None

    normalize_fn = getattr(cb_mod, "_normalize_model_id", None) if cb_mod is not None else None
    norm_model = (
        normalize_fn(model_id) if callable(normalize_fn) else str(model_id or "").strip().lower()
    )
    fallback_map = getattr(cb_mod, "FALLBACK_PRICING_PER_1M", {}) if cb_mod is not None else {}
    static_rates = fallback_map.get(norm_model) if isinstance(fallback_map, Mapping) else None
    if static_rates is not None:
        default_in = float(static_rates[0])
        default_out = float(static_rates[1])
        default_cached = float(static_rates[2])
    else:
        env_in = _safe_nonneg_float(os.getenv("FALLBACK_INPUT_USD_PER_1M"))
        env_out = _safe_nonneg_float(os.getenv("FALLBACK_OUTPUT_USD_PER_1M"))
        env_cached = _safe_nonneg_float(os.getenv("FALLBACK_CACHED_INPUT_USD_PER_1M"))
        default_in = 2.00 if env_in is None else env_in
        default_out = 10.00 if env_out is None else env_out
        default_cached = 0.20 if env_cached is None else env_cached

    lc_map = getattr(cb_mod, "FALLBACK_LONG_CONTEXT_RULES", {}) if cb_mod is not None else {}
    lc_rule = lc_map.get(norm_model) if isinstance(lc_map, Mapping) else None
    default_lc_thresh = int(lc_rule[0]) if lc_rule is not None else 1_000_000
    default_lc_mult = float(lc_rule[1]) if lc_rule is not None else 1.0

    in_parsed = _safe_nonneg_float(cfg.get("input_usd_per_1m"))
    out_parsed = _safe_nonneg_float(cfg.get("output_usd_per_1m"))
    cached_parsed = _safe_nonneg_float(cfg.get("cached_input_usd_per_1m"))
    in_rate = default_in if in_parsed is None else in_parsed
    out_rate = default_out if out_parsed is None else out_parsed
    cached_rate = default_cached if cached_parsed is None else cached_parsed

    think_parsed = _safe_nonneg_float(cfg.get("thinking_output_usd_per_1m"))
    think_rate = think_parsed if (think_parsed is not None and think_parsed > 0.0) else out_rate

    if "cache_write_usd_per_1m" in cfg:
        cache_write_rate = _safe_nonneg_float(cfg.get("cache_write_usd_per_1m"))
        raw_eff = cfg.get("cache_write_effective_at")
        if isinstance(raw_eff, bytes):
            eff_str = raw_eff.decode("utf-8", errors="ignore").strip()
        elif raw_eff is None:
            eff_str = ""
        else:
            eff_str = str(raw_eff).strip()
        cache_write_eff: Optional[str] = eff_str or None
    else:
        cw_map = (
            getattr(cb_mod, "FALLBACK_CACHE_WRITE_SCHEDULE", {}) if cb_mod is not None else {}
        )
        cw_sched = cw_map.get(norm_model) if isinstance(cw_map, Mapping) else None
        if cw_sched is not None:
            cache_write_rate = float(cw_sched[0])
            cache_write_eff = str(cw_sched[1])
        else:
            cache_write_rate = None
            cache_write_eff = None

    thresh_parsed = _safe_nonneg_int(cfg.get("long_context_threshold"))
    lc_thresh = default_lc_thresh if thresh_parsed is None else thresh_parsed
    mult_parsed = _safe_nonneg_float(cfg.get("long_context_multiplier"))
    lc_mult = mult_parsed if (mult_parsed is not None and mult_parsed > 0.0) else default_lc_mult

    return {
        "input_usd_per_1m": float(in_rate),
        "output_usd_per_1m": float(out_rate),
        "cached_input_usd_per_1m": float(cached_rate),
        "thinking_output_usd_per_1m": float(think_rate),
        "cache_write_usd_per_1m": float(cache_write_rate) if cache_write_rate is not None else None,
        "cache_write_effective_at": cache_write_eff,
        "long_context_threshold": int(lc_thresh),
        "long_context_multiplier": float(lc_mult),
    }


def _describe_catalog_model(
    model_id: str,
    cfg: Mapping[str, str],
    routed_model: Optional[str],
    *,
    keep_prompt_room: bool = True,
    max_input_tokens_per_request: Optional[int] = None,
) -> Dict[str, Any]:
    """Name, limits and abilities of one model for the OpenAI-style list.

    An admin's own value wins, then LiteLLM's data for the model the route calls, then a safe default.
    When `keep_prompt_room` is True (developer `/v1/models`), automatic context windows cap at
    `_DEFAULT_LAPTOP_CONTEXT_WINDOW_TOKENS` unless an admin sets `context_window_tokens`, respect an
    85% headroom cap under `max_input_tokens_per_request`, and hold `max_output_tokens` below half
    of the context window.
    """
    known = _lookup_litellm_model_limits((routed_model or "", cfg.get("litellm_model") or "", model_id))
    explicit_context = _safe_pos_int(cfg.get("context_window_tokens"))
    if keep_prompt_room:
        if explicit_context is not None:
            context_window = explicit_context
        else:
            context_window = min(
                known.get("max_input_tokens") or _DEFAULT_CONTEXT_WINDOW_TOKENS,
                _DEFAULT_LAPTOP_CONTEXT_WINDOW_TOKENS,
            )
        req_cap = _safe_pos_int(max_input_tokens_per_request)
        if req_cap is not None:
            context_window = min(context_window, max(4_096, int(req_cap * 0.85)))
    else:
        context_window = (
            explicit_context
            or known.get("max_input_tokens")
            or _DEFAULT_CONTEXT_WINDOW_TOKENS
        )
    max_output_tokens = _safe_pos_int(cfg.get("max_output_tokens")) or min(
        known.get("max_output_tokens") or _DEFAULT_MAX_OUTPUT_TOKENS,
        _MAX_AUTOMATIC_OUTPUT_TOKENS,
    )
    if keep_prompt_room:
        max_output_tokens = min(max_output_tokens, max(1, (context_window - 1) // 2))
    supports_images = _parse_optional_flag(cfg.get("supports_images"))
    if supports_images is None:
        supports_images = known.get("supports_vision") is True
    levels = _catalog_effort_levels(model_id, cfg)
    return {
        "display_name": str(cfg.get("display_name") or model_id),
        "context_window": context_window,
        "max_output_tokens": max_output_tokens,
        "supports_images": supports_images,
        "supports_tools": known.get("supports_function_calling") is not False,
        "effort_levels": levels,
        "default_effort": "medium" if "medium" in levels else next(iter(levels), None),
        "pricing": _describe_model_pricing(model_id, cfg),
    }


def _add_automatic_limits(body: bytes) -> bytes:
    """Add to LiteLLM's own model list what the gateway uses when an admin sets no limits.

    The console keeps room for the prompt itself, with the context size that the admin types.
    """
    try:
        payload = json.loads(body)
        entries = [entry for entry in payload["data"] if isinstance(entry.get("id"), str)]
    except (ValueError, KeyError, TypeError, AttributeError):
        return body
    routes = _get_loaded_router_models() or {}
    for entry in entries:
        routed_model = routes.get(entry["id"].lower())
        entry.update(_describe_catalog_model(entry["id"], {}, routed_model, keep_prompt_room=False))
    return json.dumps(payload).encode("utf-8")


async def _send_models_with_automatic_limits(app: Any, scope: Any, receive: Any, send: Any) -> None:
    """Answer the console, which compares its catalog with LiteLLM's complete list."""
    start: Dict[str, Any] = {}
    chunks: List[bytes] = []

    async def _collect(msg: Dict[str, Any]) -> None:
        if msg["type"] == "http.response.start":
            start.update(msg)
            return
        chunks.append(msg.get("body", b""))
        if msg.get("more_body"):
            return
        body = b"".join(chunks)
        if start.get("status") == 200:
            body = _add_automatic_limits(body)
        headers = [(k, v) for k, v in start.get("headers", []) if k.lower() != b"content-length"]
        headers.append((b"content-length", str(len(body)).encode("ascii")))
        await send({**start, "headers": headers})
        await send({"type": "http.response.body", "body": body})

    await app(scope, receive, _collect)


async def _build_filtered_models_response(
    models_path: str,
    request: Any,
    *,
    is_master: bool,
    redis_client: Any = None,
    auth_fn: Any = None,
) -> Tuple[int, Dict[str, Any]]:
    """Build filtered OpenAI (`/v1/models`) or Google GenAI (`/v1beta/models`) response."""
    hierarchy: Optional[Dict[str, str]] = None
    if not is_master:
        try:
            if auth_fn is not None:
                auth_out = await auth_fn(request)
            else:
                auth_out = await _authenticate_models_caller(request, redis_client=redis_client)
            if isinstance(auth_out, tuple):
                hierarchy = auth_out[0]
            else:
                hierarchy = auth_out
        except HTTPException as exc:
            return int(exc.status_code), {"detail": str(exc.detail or "Unauthorized")}
        except Exception as exc:
            code = int(getattr(exc, "code", 401) or 401)
            return code, {"detail": str(getattr(exc, "message", None) or "Unauthorized")}

    try:
        r = await _resolve_shared_redis_client(redis_client)
        redis_models = await _scan_redis_model_hashes(r)
        effective_allowed = (
            await _compute_effective_allowed_for_models(r, hierarchy)
            if (not is_master and hierarchy is not None)
            else None
        )
    except Exception as exc:
        logger.warning("Failed to query Redis for filtered %s: %s", models_path, exc)
        return 503, {"detail": "Model catalog directory is temporarily unavailable (fail-closed)."}

    import callbacks as cb_mod  # type: ignore[import-not-found]

    router_models = _get_loaded_router_models()
    visible: List[Tuple[str, Dict[str, str]]] = []
    if not redis_models:
        # Cold-start graceful fallback before initial Control Plane Redis catalog sync:
        # serve static baseline models from config.yaml (filtered by router & scope allowlist).
        cold_start_names = _load_config_yaml_model_names()
        if not cold_start_names and router_models is not None:
            cold_start_names = sorted(router_models)
        for model_id in sorted(cold_start_names):
            lower_id = model_id.lower()
            if lower_id.startswith("__agy_probe_"):
                continue
            if router_models is not None and lower_id not in router_models:
                continue
            if not is_master and effective_allowed is not None and lower_id not in effective_allowed:
                continue
            visible.append((model_id, {"provider": "google", "display_name": model_id}))
    else:
        for model_id in sorted(redis_models.keys()):
            lower_id = model_id.lower()
            if lower_id.startswith("__agy_probe_"):
                continue
            if router_models is not None and lower_id not in router_models:
                continue
            cfg = redis_models[model_id]
            if not is_master:
                if str(cfg.get("enabled", "false")).strip().lower() != "true":
                    continue
                lifecycle = str(cfg.get("lifecycle_status") or "active").strip().lower()
                if lifecycle == "draft":
                    continue
                if str(cfg.get("last_live_test_status") or "").strip().lower() == "failed":
                    continue
                if lifecycle == "pilot":
                    pilot_teams = cb_mod.HierarchicalBudgetCallback._parse_pilot_team_ids(cfg)
                    caller_teams: Set[str] = set()
                    if hierarchy is not None:
                        if hierarchy.get("team_id"):
                            caller_teams.add(str(hierarchy["team_id"]))
                        if hierarchy.get("primary_team_id"):
                            caller_teams.add(str(hierarchy["primary_team_id"]))
                        for sec_t in hierarchy.get("secondary_team_ids") or []:
                            if str(sec_t).strip():
                                caller_teams.add(str(sec_t).strip())
                    if not pilot_teams or not (caller_teams & set(pilot_teams)):
                        continue
                if effective_allowed is not None and lower_id not in effective_allowed:
                    continue
            visible.append((model_id, cfg))

    if models_path in ("/v1beta/models", "/v1beta1/models"):
        expanded_models: List[Dict[str, Any]] = []
        seen_names: Set[str] = set()
        for model_id, cfg in visible:
            levels = _catalog_effort_levels(model_id, cfg)
            raw_display = cfg.get("display_name")
            if len(levels) >= 2:
                clean_base = _clean_base_model_display_name(raw_display, model_id)
                for lvl in levels:
                    variant_name = f"models/{model_id}-{lvl}"
                    if variant_name in seen_names:
                        continue
                    seen_names.add(variant_name)
                    expanded_models.append(
                        {
                            "name": variant_name,
                            "displayName": f"{clean_base} ({EFFORT_LABELS[lvl]})",
                            "supportedGenerationMethods": [
                                "generateContent",
                                "streamGenerateContent",
                            ],
                        }
                    )
            else:
                single_name = f"models/{model_id}"
                if single_name in seen_names:
                    continue
                seen_names.add(single_name)
                expanded_models.append(
                    {
                        "name": single_name,
                        "displayName": str(raw_display or model_id),
                        "supportedGenerationMethods": [
                            "generateContent",
                            "streamGenerateContent",
                        ],
                    }
                )
        return 200, {"models": expanded_models}

    if models_path in ("/model/info", "/v1/model/info"):
        return 200, {
            "data": [
                {
                    "model_name": model_id,
                    "litellm_params": {
                        "model": str(cfg.get("litellm_model") or model_id),
                    },
                    "model_info": {
                        "id": model_id,
                        "display_name": str(cfg.get("display_name") or model_id),
                        "provider": str(cfg.get("provider") or "litellm"),
                        "wire_protocol": str(cfg.get("wire_protocol") or "genai"),
                    },
                }
                for model_id, cfg in visible
            ]
        }

    max_input_cap: Optional[int] = None
    if not is_master and hierarchy is not None:
        try:
            max_input_cap = await _compute_effective_max_input_tokens_for_models(r, hierarchy)
        except Exception as exc:
            logger.debug("Optional max_input_tokens_per_request lookup failed for %s: %s", models_path, exc)

    created_ts = int(time.time())
    return 200, {
        "object": "list",
        "data": [
            {
                "id": model_id,
                "object": "model",
                "created": created_ts,
                "owned_by": str(cfg.get("provider") or "litellm"),
                **_describe_catalog_model(
                    model_id,
                    cfg,
                    (router_models or {}).get(model_id.lower()),
                    keep_prompt_room=not is_master,
                    max_input_tokens_per_request=max_input_cap,
                ),
            }
            for model_id, cfg in visible
        ],
    }


def build_healthz_router(
    *,
    redis_client: Any = None,
    db_check_fn: Optional[Callable[[], Any]] = None,
) -> APIRouter:
    """Create the `/healthz` readiness router verifying Redis and DB connectivity."""
    router = APIRouter(tags=["Gateway Health"])

    @router.get("/healthz")
    async def gateway_healthz(request: Request) -> Any:
        checks: Dict[str, str] = {}
        healthy = True

        redis_required = redis_client is not None or bool((os.getenv("REDIS_HOST") or "").strip())
        if redis_required:
            try:
                r = await _resolve_shared_redis_client(redis_client)
                ping_fn = getattr(r, "ping", None)
                if callable(ping_fn):
                    res = ping_fn()
                    if inspect.isawaitable(res):
                        res = await res
                    if res is False:
                        raise RuntimeError("Redis ping returned False")
                checks["redis"] = "ok"
            except Exception as exc:
                checks["redis"] = f"error: {type(exc).__name__}"
                healthy = False
        else:
            checks["redis"] = "unconfigured"

        db_required = db_check_fn is not None or bool((os.getenv("DATABASE_URL") or "").strip())
        if db_required:
            try:
                if db_check_fn is not None:
                    res = db_check_fn()
                    if inspect.isawaitable(res):
                        res = await res
                    if res is False:
                        raise RuntimeError("DB readiness check returned False")
                else:
                    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
                    prisma_client = (
                        getattr(proxy_server, "prisma_client", None)
                        if proxy_server is not None
                        else None
                    )
                    db = getattr(prisma_client, "db", None) if prisma_client is not None else None
                    if db is None:
                        raise RuntimeError("Prisma DB client not initialized")
                    query_raw = getattr(db, "query_raw", None)
                    is_connected = getattr(db, "is_connected", None)
                    if callable(query_raw):
                        await query_raw("SELECT 1")
                    elif callable(is_connected) and not is_connected():
                        raise RuntimeError("Prisma DB client disconnected")
                checks["database"] = "ok"
            except Exception as exc:
                checks["database"] = f"error: {type(exc).__name__}"
                healthy = False
        else:
            checks["database"] = "unconfigured"

        payload = {"status": "ok" if healthy else "degraded", "checks": checks}
        status_code = 200 if healthy else 503
        if JSONResponse is not None:
            return JSONResponse(payload, status_code=status_code)
        if Response is not None:
            return Response(
                content=json.dumps(payload),
                status_code=status_code,
                media_type="application/json",
            )
        from types import SimpleNamespace

        return SimpleNamespace(
            status_code=status_code,
            content=json.dumps(payload).encode("utf-8"),
            media_type="application/json",
            headers={"content-type": "application/json"},
        )

    return router


def register_admin_lockdown_middleware(app: Any) -> bool:
    """Idempotently attach the LiteLLM Admin UI & schema lockdown middleware to a FastAPI app."""
    if getattr(app, "_agy_admin_lockdown_registered", False):
        return True

    attached = False
    # Preferred path for real Starlette/FastAPI apps (works both before AND after startup):
    build_stack = getattr(app, "build_middleware_stack", None)
    has_stack_attr = hasattr(app, "middleware_stack")
    if callable(build_stack) or has_stack_attr:
        current_stack = getattr(app, "middleware_stack", None)
        if current_stack is not None and not isinstance(current_stack, _AdminUiLockdownASGI):
            try:
                app.middleware_stack = _AdminUiLockdownASGI(current_stack)
                attached = True
            except Exception as exc:
                logger.warning("Failed to wrap live middleware_stack directly: %s", exc)
        if callable(build_stack):
            def _wrapped_build_middleware_stack(*args: Any, **kwargs: Any) -> Any:
                stack = build_stack(*args, **kwargs)
                if isinstance(stack, _AdminUiLockdownASGI):
                    return stack
                return _AdminUiLockdownASGI(stack)
            try:
                app.build_middleware_stack = _wrapped_build_middleware_stack
                if current_stack is None or isinstance(
                    getattr(app, "middleware_stack", None), _AdminUiLockdownASGI
                ):
                    attached = True
            except Exception as exc:
                logger.warning("Failed to wrap build_middleware_stack: %s", exc)

    # Fallback for lightweight mock FastAPI objects in unit tests that only expose `.middleware("http")`:
    if not attached:
        middleware_fn = getattr(app, "middleware", None)
        if not callable(middleware_fn):
            return False
        try:
            middleware_fn("http")(admin_ui_lockdown_middleware)
            attached = True
        except RuntimeError as exc:
            logger.warning("FastAPI .middleware('http') rejected after startup: %s", exc)
            return False

    try:
        setattr(app, "_agy_admin_lockdown_registered", True)
    except Exception:
        pass
    logger.info("Registered LiteLLM Admin UI & route schema lockdown middleware (404)")
    return True


def try_register_routes() -> bool:
    """Idempotently mount `/agy-otel/*`, `/agy-broker/*`, and Admin UI lockdown middleware."""
    global _routes_registered
    if _routes_registered:
        return True
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    app = getattr(proxy_server, "app", None) if proxy_server is not None else None
    if app is None or not callable(getattr(app, "include_router", None)):
        return False
    if getattr(app, "_agy_routes_registered", False):
        _routes_registered = True
        return True
    try:
        lockdown_ok = register_admin_lockdown_middleware(app)
    except Exception as exc:
        if _is_production_env():
            logger.critical("Admin UI lockdown middleware registration failed in production: %s", exc)
            raise
        logger.warning("Admin UI lockdown middleware registration failed (continuing route mount): %s", exc)
        lockdown_ok = False
    if not lockdown_ok and _is_production_env():
        raise RuntimeError("Admin UI lockdown middleware could not be attached in production.")
    existing_paths = {getattr(r, "path", "") for r in getattr(app, "routes", [])}
    if "/agy-otel/v1/logs" not in existing_paths:
        app.include_router(build_otel_router())
        logger.info(
            "Registered Antigravity OTLP telemetry routes: POST /agy-otel/v1/logs, POST /agy-otel/v1/metrics, POST /agy-otel/v1/traces"
        )
    if "/agy-broker/jwks.json" not in existing_paths:
        app.include_router(build_broker_relay_router())
        logger.info("Registered Antigravity IAP Broker Relay routes under /agy-broker/*")
    if "/agy-internal/model-probe" not in existing_paths:
        app.include_router(build_internal_ops_router())
        logger.info(
            "Registered Antigravity internal ops routes: /agy-internal/model-probe, /agy-internal/secret-check, /agy-internal/cache-invalidate, /agy-internal/pricing-hints"
        )
    if "/healthz" not in existing_paths:
        app.include_router(build_healthz_router())
        logger.info("Registered Gateway readiness route: GET /healthz")
    try:
        start_router_sync_listener(app)
    except Exception as exc:
        logger.debug("Background agy:router:sync listener startup skipped: %s", exc)
    try:
        setattr(app, "_agy_routes_registered", True)
    except Exception:
        pass
    _routes_registered = True
    return True
