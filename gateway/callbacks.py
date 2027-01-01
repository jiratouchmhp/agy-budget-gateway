"""LiteLLM OSS custom callbacks for AI Enterprise Gateway.

Provides three production hooks:
1. AntigravityCompatCallback:
   - Preserves User-Agent, X-Goog-Api-Client, and X-Goog-Ext-525006001-bin headers
     upstream to Vertex AI so usage credits the customer's Gemini Enterprise agreement.
   - Concatenates multi-part systemInstruction text while preserving non-text parts
     (inlineData/fileData).
   - Normalizes Go protojson quirks emitted by Antigravity over native `genai`
     wire protocol (including GenAI contents functionCall/functionResponse IDs and
     OpenAI message tool_call IDs) so 3P Model Garden partner models succeed.
2. NativeGenAIModelArmorCallback:
   - Enforces Google Cloud Model Armor directly on native Google GenAI traffic
     (/v1beta/models/*:generateContent and :streamGenerateContent?alt=sse), where
     LiteLLM's built-in model_armor guardrail skips `contents` and fails closed on
     OPAQUE_SSE frames.
   - Calls regional :sanitizeUserPrompt in async_pre_call_hook and
     :sanitizeModelResponse in async_post_call_success_hook and
     async_post_call_streaming_iterator_hook (fail-closed on violations or API errors).
   - Stores true SDP verdict (PASS/MASKED/BLOCKED) and SDP-sanitized prompt/response
     snapshots in request metadata so Plane B SOC audit stays populated even with
     turn_off_message_logging: true.
3. HierarchicalBudgetCallback:
   - Executes atomic 5-scope Redis Lua budget checks with per-request ZSET inflight
     reservations and automatic NOSCRIPT script reload + retry.
   - Enforces progressive policy: 70%/85% Pub/Sub alerts, 90% auto-downgrade to
     Gemini Flash with X-AGY-* headers, and 100% fail-closed HTTP 429 with Top-Up URL.
   - Extracts token usage across OpenAI `usage`, native GenAI camelCase `usageMetadata`,
     snake_case `usage_metadata`, and captured SSE stream usage.
   - Releases inflight reservations idempotently across success, post-call failure,
     and log failure hooks, with isolated non-blocking BigQuery FinOps & SOC sinks.
"""

from __future__ import annotations

import asyncio
import base64
import codecs
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import contextlib
import datetime as dt
import fnmatch
import functools
import hashlib
import inspect
import ipaddress
import itertools
import json
import logging
import math
import os
import pathlib
import random
import re
import secrets
import string
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]
from typing import AbstractSet, Any, AsyncGenerator, Callable, Deque, Dict, Iterator, List, Mapping, Optional, Set, Tuple
from urllib.parse import quote, unquote, urlparse


def _resolve_org_tz(tz_name: Optional[str]) -> dt.tzinfo:
    """Resolve an IANA timezone name (from agy:ops:settings) safely, falling back to UTC."""
    cleaned = (tz_name or "").strip()
    if not cleaned or cleaned.upper() == "UTC" or ZoneInfo is None:
        return dt.timezone.utc
    try:
        return ZoneInfo(cleaned)
    except Exception:
        logger.warning("Invalid default_reset_timezone '%s'; falling back to UTC", cleaned)
        return dt.timezone.utc

from fastapi import HTTPException
from litellm.integrations.custom_logger import CustomLogger

try:
    import otel_ingest as _otel_ingest  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover
    _otel_ingest = None  # type: ignore[assignment]

try:
    from otel_ingest import match_mcp_server_policy as _match_mcp_server_policy  # type: ignore[import-not-found,attr-defined]
except ImportError:  # pragma: no cover
    _match_mcp_server_policy = None  # type: ignore[assignment]

try:
    import redis.asyncio as aioredis
except ImportError:  # pragma: no cover - optional for syntax checks outside container
    aioredis = None

try:
    import httpx
except ImportError:  # pragma: no cover
    httpx = None

try:
    import google.auth
    from google.auth.transport.requests import Request as GoogleAuthRequest
except ImportError:  # pragma: no cover
    google = None  # type: ignore[assignment]
    GoogleAuthRequest = None

try:
    from google.cloud import bigquery, pubsub_v1
except ImportError:  # pragma: no cover
    bigquery = None
    pubsub_v1 = None

try:
    from opentelemetry import trace as otel_trace
    from opentelemetry.trace import (
        NonRecordingSpan as OtelNonRecordingSpan,
        SpanContext as OtelSpanContext,
        StatusCode as OtelStatusCode,
        TraceFlags as OtelTraceFlags,
        set_span_in_context as otel_set_span_in_context,
    )
except ImportError:  # pragma: no cover - optional outside gateway container image
    otel_trace = None  # type: ignore[assignment]
    OtelNonRecordingSpan = None  # type: ignore[assignment]
    OtelSpanContext = None  # type: ignore[assignment]
    OtelStatusCode = None  # type: ignore[assignment]
    OtelTraceFlags = None  # type: ignore[assignment]
    otel_set_span_in_context = None  # type: ignore[assignment]

logger = logging.getLogger("agy.gateway.callbacks")

_structured_logger = logging.getLogger("agy.gateway.structured")
if not _structured_logger.handlers:
    _structured_handler = logging.StreamHandler(sys.stdout)
    _structured_handler.setFormatter(logging.Formatter("%(message)s"))
    _structured_logger.addHandler(_structured_handler)
    _structured_logger.setLevel(logging.INFO)
    _structured_logger.propagate = False

MICRO_USD = 1_000_000
RESERVATION_FLOOR_MICRO_USD = 10_000  # $0.01 floor
RESERVATION_CEILING_MICRO_USD = 500_000  # Legacy reference constant; deterministic input + bounded output never clamped below prompt cost
DEFAULT_OMITTED_MAX_OUTPUT_TOKENS = 8192
MAX_RESERVATION_OUTPUT_TOKENS = 32768
MIN_DYNAMIC_OUTPUT_CAP_TOKENS = 256
DEFAULT_USER_MAX_PARALLEL_REQUESTS = 12
_CLIENT_BLOCKED_INTERNAL_METADATA_KEYS = frozenset({
    "applied_guardrails",
    "model_group",
    "attempted_fallbacks",
    "attempted_retries",
    "max_retries",
    "agy_secret_ref",
})
_PRECALL_SANITIZED_METADATA_KEY = "_gateway_precall_sanitized"
# LiteLLM Proxy's `get_instance_fn` loads each YAML entry under `callbacks:` via
# `importlib.util.spec_from_file_location` + `exec_module`, creating separate module
# objects per callback entry (`antigravity_compat`, `hierarchical_budget`,
# `native_model_armor`). Anchor process-local secrets, marker classes, active context
# registry, and callback singletons on `sys` so all module loads in the same worker
# process share identical classes, tokens, and live request state.
_PROCESS_SHARED_STATE: Dict[str, Any] = sys.__dict__.setdefault(
    "_agy_gateway_process_shared_state",
    {},
)
_PRECALL_SANITIZED_TOKEN: str = _PROCESS_SHARED_STATE.setdefault(
    "precall_sanitized_token",
    secrets.token_urlsafe(24),
)
_SHARED_ACTIVE_CONTEXTS: Dict[str, Tuple[float, Any]] = _PROCESS_SHARED_STATE.setdefault(
    "active_contexts",
    {},
)
_SHARED_MARKER_CLASSES: Dict[str, type] = _PROCESS_SHARED_STATE.setdefault(
    "marker_classes",
    {},
)
_FINOPS_EMIT_LOCK: threading.Lock = _PROCESS_SHARED_STATE.setdefault(
    "finops_emit_lock",
    threading.Lock(),
)
_BQ_EXECUTOR_LOCK: threading.Lock = _PROCESS_SHARED_STATE.setdefault(
    "bq_executor_lock",
    threading.Lock(),
)
_AUTH_EXECUTOR_LOCK: threading.Lock = _PROCESS_SHARED_STATE.setdefault(
    "auth_executor_lock",
    threading.Lock(),
)
BQ_WRITE_EXECUTOR_MAX_WORKERS = 4
BQ_WRITE_MAX_IN_FLIGHT = 128
BQ_WRITE_TIMEOUT_SEC = 10.0
BQ_DROPPED_ROWS_KEY_PREFIX = "agy:metrics:bq_dropped_rows"
BQ_DROPPED_ROWS_TTL_SEC = 30 * 86400
MODEL_ARMOR_TOKEN_REFRESH_LEAD_SEC = 300.0
MODEL_ARMOR_TOKEN_REFRESH_BACKOFF_BASE_SEC = 5.0
MODEL_ARMOR_TOKEN_REFRESH_BACKOFF_MAX_SEC = 60.0
_FINOPS_FORBIDDEN_CONTENT_KEYS = frozenset({
    "redacted_prompt_json",
    "redacted_response_text",
    "messages",
    "contents",
    "prompt",
    "response",
})


def _get_bq_write_executor() -> ThreadPoolExecutor:
    """Return the process-shared bounded ThreadPoolExecutor for BigQuery writes.

    Stored in `_PROCESS_SHARED_STATE` so LiteLLM's multiple `exec_module` loads (and
    `otel_ingest.py`) share one 4-thread pool, keeping slow or hung BigQuery calls
    isolated from the asyncio default executor and Model Armor token refreshes.
    """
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


def _get_auth_refresh_executor() -> ThreadPoolExecutor:
    """Return the process-shared single-thread executor for Model Armor OAuth refreshes."""
    with _AUTH_EXECUTOR_LOCK:
        executor = _PROCESS_SHARED_STATE.get("auth_refresh_executor")
        if executor is None or getattr(executor, "_shutdown", False):
            executor = ThreadPoolExecutor(
                max_workers=1,
                thread_name_prefix="agy-ma-auth",
            )
            _PROCESS_SHARED_STATE["auth_refresh_executor"] = executor
        return executor


def _consume_future_exception(fut: Any) -> None:
    """Retrieve any exception on an abandoned shielded future to silence loop warnings."""
    try:
        if not fut.cancelled():
            fut.exception()
    except BaseException:
        pass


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
_ACTIVE_CONTEXT_TTL_SEC = 7200.0
_ACTIVE_CONTEXT_MAX_ENTRIES = 16384

IMAGE_EST_TOKENS = 1_120
PDF_EST_TOKENS_PER_PAGE = 560
_PDF_DECODE_MAX_BYTES = 8 * 1024 * 1024
_PDF_DECODE_MAX_REQUEST_BYTES = 16 * 1024 * 1024
_PDF_DECODE_MAX_B64_CHARS = (_PDF_DECODE_MAX_BYTES * 4) // 3 + 16
_PDF_PAGE_CAP = 200
_PDF_PAGE_MARKER_RE = re.compile(rb"/Type\s*/Page(?![A-Za-z0-9_])")
_JSON_SHORT_ESCAPE_CHARS: Tuple[str, ...] = ('"', "\\", "\b", "\f", "\n", "\r", "\t")
_JSON_UNICODE_ESCAPE_ASCII_CHARS: Tuple[str, ...] = tuple(
    chr(c) for c in range(0x20) if chr(c) not in ("\b", "\f", "\n", "\r", "\t")
)
_JSON_UNICODE_ESCAPE_ASCII_RE = re.compile(r"[\x00-\x07\x0b\x0e-\x1f]")
CACHE_SHARE_TTL_SEC = 7_200
# Google and Anthropic cache nothing that is shorter.
MIN_CACHED_PROMPT_TOKENS = 4_096
WEB_SEARCH_FREE_QUERIES_PER_MONTH = 5_000
WEB_SEARCH_COST_MICRO_USD_PER_QUERY = 14_000  # $14 per 1,000 queries
WEB_SEARCH_COUNTER_TTL_SEC = 45 * 86_400
_WEB_SEARCH_MAX_TRACKED_QUERIES = 500
_FIELDS_THAT_CHANGE_A_REQUEST: Tuple[str, ...] = (
    "extra_body",
    "extra_headers",
    "extra_query",
    "service_tier",
    "router_settings_override",
)
_BLOCKED_VERTEX_ROUTING_HEADERS = frozenset({
    "x-vertex-ai-llm-shared-request-type",
    "x-vertex-ai-llm-request-type",
})
_GOOGLE_SEARCH_TOOL_KEYS = frozenset({
    "googleSearch",
    "google_search",
    "googleSearchRetrieval",
    "google_search_retrieval",
})
_MODEL_ARMOR_INLINE_TEXT_MAX_BYTES = 256 * 1024
_MODEL_ARMOR_INLINE_TEXT_MAX_B64_CHARS = ((_MODEL_ARMOR_INLINE_TEXT_MAX_BYTES * 4) // 3) + 16
_MODEL_ARMOR_TEXT_MIME_TYPES = frozenset({
    "application/json",
    "application/xml",
    "application/javascript",
    "application/x-yaml",
    "application/yaml",
    "application/sql",
    "application/x-sh",
})
SETTLE_BG_RETRY_DELAYS_SEC: Tuple[float, ...] = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)
SETTLE_BG_RETRY_MAX_PENDING = 1_000
BUDGET_RESERVED_IN_FLIGHT_MESSAGE = "Too many calls are running at once. Try again in a few seconds."
_MODEL_ARMOR_SYNTHETIC_ERROR_CODES = frozenset({
    "MODEL_ARMOR_RESPONSE_BLOCKED",
    "MODEL_ARMOR_UNAVAILABLE",
    "MODEL_ARMOR_RATE_LIMITED",
})


def _claim_finops_emit(ctx: Any) -> bool:
    """Atomically claim FinOps usage-row emission for `ctx`, returning True at most once."""
    if not isinstance(ctx, dict) or ctx.get("_finops_emitted"):
        return False
    with _FINOPS_EMIT_LOCK:
        if ctx.get("_finops_emitted"):
            return False
        ctx["_finops_emitted"] = True
        return True


def _block_category_for_error_code(error_code: str) -> str:
    """Map a gateway rejection error code to a stable X-AGY-Block-Category enum value."""
    code = str(error_code or "").strip().upper()
    if code in ("BUDGET_EXCEEDED", "REQUEST_COST_LIMIT_EXCEEDED", "EVAL_BUDGET_DOWNGRADE_BLOCKED"):
        return "budget"
    if code.startswith("RATE_LIMIT_") or code in (
        "RATE_LIMITED",
        "REQUEST_TOKEN_LIMIT_EXCEEDED",
        "BUDGET_RESERVED_IN_FLIGHT",
        "CONCURRENCY_RESERVATION_LIMIT",
    ):
        return "rate_limit"
    if code.startswith("MODEL_ARMOR_"):
        return "guardrail"
    if code.startswith("MODEL_") or code == "WEB_SEARCH_REQUIRES_GEMINI":
        return "model_policy"
    if code.startswith("TOOL_") or code.startswith("MCP_"):
        return "tool_policy"
    return "system"


def _build_rejection_headers(
    error_code: str,
    triggered_scope: str,
    *,
    request_id: str = "",
    trace_id: str = "",
    extra: Optional[Dict[str, str]] = None,
) -> Dict[str, str]:
    """Build standard X-AGY-* rejection headers for all 4xx/5xx gateway policy rejections."""
    headers: Dict[str, str] = {
        "X-AGY-Error-Code": str(error_code),
        "X-AGY-Triggered-Scope": str(triggered_scope),
        "X-AGY-Block-Category": _block_category_for_error_code(error_code),
    }
    if request_id:
        headers["X-AGY-Request-Id"] = str(request_id)
    if trace_id:
        headers["X-AGY-Trace-Id"] = str(trace_id)
    if extra:
        headers.update(extra)
    return headers
def _parse_positive_int_env(name: str, default: int) -> int:
    """Parse a positive integer environment variable, falling back to `default` when absent/invalid."""
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except ValueError:
        return default


MODEL_ARMOR_SYS_CACHE_TTL_SEC = _parse_positive_int_env(
    "MODEL_ARMOR_VERDICT_CACHE_TTL_SEC", 86_400
)  # 24-hour Redis verdict cache for system instructions and prior turns
MODEL_ARMOR_VERDICT_TTL_SEC = MODEL_ARMOR_SYS_CACHE_TTL_SEC
MODEL_ARMOR_MAX_CONCURRENCY = 4
MODEL_ARMOR_TOOL_BATCH_MAX_CHARS = 200_000  # Safely under Model Armor's 65,536-token filter limit
MODEL_ARMOR_TOOL_BATCH_MAX_EST_TOKENS = 60_000
MODEL_ARMOR_RETRY_BACKOFFS_SEC: Tuple[float, ...] = (0.35, 0.8)  # Up to 2 retries within ~1.5s budget
MODEL_ARMOR_RETRY_MAX_BUDGET_SEC = 1.5
MODEL_ARMOR_RETRY_AFTER_CAP_SEC = 1.0
_TOOL_RESULT_PI_WITHHELD_NOTE = (
    "[Content withheld by safety check: this tool output looked like an instruction override.]"
)
MODEL_ARMOR_SSE_WINDOW_CHARS = int(os.getenv("MODEL_ARMOR_SSE_WINDOW_CHARS", "1024"))
MODEL_ARMOR_SSE_OVERLAP_CHARS = int(os.getenv("MODEL_ARMOR_SSE_OVERLAP_CHARS", "128"))
# Claude sends a chat answer in pieces of a few letters. Below this length a finished line waits for
# the next one, so that an answer full of short lines of code does not need a check for each line.
CHAT_SCAN_MIN_CHARS = 200
# A tool call is held back until it is complete. A client that hears nothing for this long gets an
# empty piece, so that it does not take the connection for dead.
STREAM_KEEPALIVE_SEC = 10.0
_OBSERVED_VIOLATION = "[OBSERVED_POLICY_VIOLATION]"
_SSE_MODEL_ARMOR_BLOCKED_FRAME = (
    'data: {"error":{"code":"MODEL_ARMOR_RESPONSE_BLOCKED",'
    '"message":"Response blocked by Model Armor policy"}}'
)
_SSE_MODEL_ARMOR_UNAVAILABLE_FRAME = (
    'data: {"error":{"code":"MODEL_ARMOR_UNAVAILABLE",'
    '"message":"Model Armor guardrail temporarily unavailable"}}'
)
REDIS_CIRCUIT_BREAKER_SEC = float(os.getenv("REDIS_CIRCUIT_BREAKER_SEC", "5.0"))
TELEMETRY_QUEUE_MAXSIZE = int(os.getenv("TELEMETRY_QUEUE_MAXSIZE", "1000"))
MAX_CACHE_ENTRIES = 4096
_DEFAULT_CLIENT_IP_HASH_SALT = "agy-soc-v1"
_EPHEMERAL_PROD_IP_SALT = secrets.token_hex(32)
# Require non-digit boundaries around periods and reject IPs, emails, URLs, and JWTs
# via `_is_sentence_boundary` so mid-token dots never cause premature SSE flushes.
_SENTENCE_BOUNDARY_RE = re.compile(r'(?:(?:(?<!\d)\.(?!\d)|[!?])["\')\]]*\s*$|\n\s*$)')
_JWT_OR_B64_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{12,}$")


def _is_sentence_boundary(text: str) -> bool:
    """Return True when `text` ends at a real sentence/line boundary, ignoring IPs/emails/URLs/JWTs."""
    if not text or not _SENTENCE_BOUNDARY_RE.search(text):
        return False
    if text.rstrip(" \t").endswith("\n"):
        return True
    stripped = text.rstrip()
    if not stripped:
        return False
    if stripped[-1] in ("!", "?"):
        return True
    # Period ending: inspect the trailing whitespace-delimited token before the closing dot/quotes
    trimmed = stripped.rstrip("\"' )]")
    if not trimmed.endswith("."):
        return True
    token = trimmed.rsplit(None, 1)[-1][:-1]  # strip trailing '.'
    if not token:
        return False
    if token[-1].isdigit():
        return False
    lower_tok = token.lower()
    if "@" in token or "://" in lower_tok or lower_tok.startswith("www."):
        return False
    # Reject multi-segment dotted technical identifiers (domains, IPs, JWTs)
    if "." in token:
        return False
    if _JWT_OR_B64_TOKEN_RE.match(token) and any(ch.isdigit() for ch in token):
        return False
    return True


def _is_word_border(text: str, pos: int) -> bool:
    """True when `pos` lies next to white space and not inside a number written with spaces.

    Nobody knows what follows the end of `text`, so a number there counts as unfinished.
    """
    if not (text[pos - 1 : pos].isspace() or text[pos : pos + 1].isspace()):
        return False
    before, after = text[max(0, pos - 64) : pos].rstrip(), text[pos : pos + 64].lstrip() or "0"
    return not (before[-1:].isdigit() and after[0].isdigit())


def _last_word_border(text: str, end: int, reach: int) -> int:
    """Go back from `end` to the next word border, at most `reach` characters. Stay at `end` without one."""
    borders = (pos for pos in range(end, max(0, end - reach), -1) if _is_word_border(text, pos))
    return next(borders, end)


_MA_TEMPLATE_LOCATION_RE = re.compile(r"^projects/[^/]+/locations/([^/]+)/templates/[^/]+$")
_KNOWN_SDP_GUARDRAIL_TOKENS = (
    "model_armor",
    "model-armor",
    "modelarmor",
    "cloud_dlp",
    "cloud-dlp",
    "google_dlp",
    "google-dlp",
)


def _bounded_cache_get(
    cache: Dict[str, Tuple[float, Any]],
    key: str,
    now_mono: float,
) -> Tuple[bool, Any]:
    """Return `(hit, value)` from a TTL cache while promoting hits for LRU eviction."""
    entry = cache.get(key)
    if entry is not None and now_mono < entry[0]:
        cache.pop(key, None)
        cache[key] = entry
        return True, entry[1]
    return False, None


def _bounded_cache_set(
    cache: Dict[str, Tuple[float, Any]],
    key: str,
    exp_ts: float,
    value: Any,
    max_size: int = MAX_CACHE_ENTRIES,
) -> None:
    """Insert into a bounded LRU dict cache, evicting oldest entries above `max_size`."""
    if key in cache:
        cache.pop(key, None)
    elif len(cache) >= max_size:
        overflow = len(cache) - max_size + 1
        for stale_key in list(cache.keys())[:overflow]:
            cache.pop(stale_key, None)
    cache[key] = (exp_ts, value)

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
_AUDIT_ACTOR_EMAIL_RE = re.compile(
    r"^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\Z"
)
_INTERNAL_AUDIT_HEADERS = frozenset({
    "x-agy-relay-secret",
    "x-agy-audit-is-test",
    "x-agy-audit-is-eval",
    "x-agy-audit-test-actor",
})

BQ_EFFORT_RECHECK_SEC = 600.0
_NO_EFFORT_COLUMN_RE = re.compile(r"no such field\W+effort\b", re.IGNORECASE)
_R1_FINOPS_OPTIONAL_FIELDS = frozenset({"cache_creation_tokens", "web_search_queries"})
_NO_R1_FINOPS_COLUMN_RE = re.compile(
    r"no such field\W+(?:cache_creation_tokens|web_search_queries)\b",
    re.IGNORECASE,
)
_SOC_AUDIT_MARKER_FIELDS = frozenset({"is_test", "is_eval", "test_actor_email"})
_NO_SOC_MARKER_COLUMN_RE = re.compile(
    r"no such field\W+(?:is_test|is_eval|test_actor_email)\b",
    re.IGNORECASE,
)

EVAL_AUTH_PHASE = "eval_runner"
EVAL_CLIENT_SURFACE = "ops-eval-runner"
PREFLIGHT_AUTH_PHASE = "model_preflight"
# Reports leave these labels out, so each one belongs to a single kind of key.
UNREPORTED_CLIENT_SURFACES: Dict[str, str] = {
    EVAL_CLIENT_SURFACE: EVAL_AUTH_PHASE,
    "ops-model-preflight": PREFLIGHT_AUTH_PHASE,
}

SCOPE_DISPLAY_LABELS: Dict[str, str] = {
    "user_daily": "Personal daily budget",
    "user_monthly": "Personal monthly budget",
    "team_monthly": "Team monthly budget",
    "bu_monthly": "Business Unit monthly budget",
    "org_monthly": "Organization monthly budget",
}

# Words for `_describe_used_up_budget`: who used it, "your" or "its", whose budget it is, and the period.
BUDGET_SCOPE_WORDS: Dict[str, Tuple[str, str, str, str]] = {
    "user_daily": ("You have", "your", "Your", "today"),
    "user_monthly": ("You have", "your", "Your", "this month"),
    "team_monthly": ("Your team has", "its", "Your team's", "this month"),
    "bu_monthly": ("Your business unit has", "its", "Your business unit's", "this month"),
    "org_monthly": ("Your company has", "its", "Your company's", "this month"),
}

# Sentinel written into `agy:model:<id>.downgrade_target_model_id` when an admin
# explicitly opts a model out of automatic budget downgrading (empty string ""
# means "inherit global default", whereas "__none__" means "never downgrade").
NO_DOWNGRADE_SENTINEL = "__none__"

DEFAULT_DOWNGRADE_MAP: Dict[str, str] = {
    "gemini-4-argon": "gemini-4-hydrogen",
    "gemini-4-carbon": "gemini-4-hydrogen",
    "gemini-4-neon": "gemini-4-hydrogen",
    "claude-fable-5-2": "gemini-4-hydrogen",
    "claude-opus-5-5": "gemini-4-hydrogen",
    "claude-sonnet-5-5": "gemini-4-hydrogen",
    "gpt-6.3-astra": "gemini-4-hydrogen",
    "gpt-6.2-sol": "gemini-4-hydrogen",
    "grok-4.7": "gemini-4-hydrogen",
}

MODEL_ALIASES: Dict[str, str] = {
    # Gemini Helium effort & shorthand aliases
    "gemini-helium-low": "gemini-helium",
    "gemini-helium-medium": "gemini-helium",
    "gemini-helium-high": "gemini-helium",
    "gemini-helium-xhigh": "gemini-helium",
    "gemini-4-helium": "gemini-helium",
    "gemini-4-helium-low": "gemini-helium",
    "gemini-4-helium-medium": "gemini-helium",
    "gemini-4-helium-high": "gemini-helium",
    "gemini-4-helium-xhigh": "gemini-helium",
    # Backwards-compatible legacy Gemini 2.5 / 3.x aliases -> Gemini 4
    "gemini-3.8-flash": "gemini-4-hydrogen",
    "gemini-3.1-flash-lite": "gemini-4-hydrogen",
    "gemini-3.1-flash-lite-preview": "gemini-4-hydrogen",
    "gemini-2.5-flash": "gemini-4-hydrogen",
    "gemini-2.5-flash-lite": "gemini-4-hydrogen",
    "gemini-3.1-pro-preview": "gemini-4-neon",
    "gemini-2.5-pro": "gemini-4-neon",
    # 3P shorthands & legacy IDs
    "gpt-6-2-astra": "gpt-6.3-astra",
    "gpt-6.2-astra": "gpt-6.3-astra",
    "grok-4-7": "grok-4.7",
    "fable-5-2": "claude-fable-5-2",
    "opus-5-5": "claude-opus-5-5",
    "claude-opus-5-5-thinking": "claude-opus-5-5",
    "sonnet-5-5": "claude-sonnet-5-5",
    "haiku-5-5": "claude-haiku-5-5",
}

MODEL_PREFIXES: Tuple[str, ...] = (
    "vertex_ai/",
    "gemini/",
    "models/",
    "google/",
    "openai_compatible/",
    "openai/",
    "anthropic/",
    "xai/",
    "meta/",
    "mistralai/",
    "mistral/",
    "deepseek-ai/",
    "deepseek/",
    "azure/",
    "qwen/",
    "bedrock/",
    "groq/",
    "together_ai/",
    "together/",
    "openrouter/",
)

EFFORT_SUFFIXES: Tuple[str, ...] = (
    "-xhigh",
    "-low",
    "-medium",
    "-high",
    "-max",
    "-thinking",
)

_ADAPTIVE_EFFORT_SUFFIXES: Tuple[str, ...] = (
    "-xhigh",
    "-low",
    "-medium",
    "-high",
    "-max",
)

_GEMINI_THINKING_LEVEL_MAP: Dict[str, str] = {
    "LOW": "LOW",
    "MEDIUM": "MEDIUM",
    "HIGH": "HIGH",
    "XHIGH": "XHIGH",
    "MAX": "XHIGH",
}

_GENAI_URL_MODEL_RE = re.compile(r"/models/([^/:?]+)(?::[a-zA-Z0-9_]+)?(?:\?|$)")
_SSE_EVENT_SPLIT_RE = re.compile(r"\r?\n\r?\n")
_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")
_TRACEPARENT_RE = re.compile(
    r"^\s*([0-9a-fA-F]{2})-([0-9a-fA-F]{32})-([0-9a-fA-F]{16})-([0-9a-fA-F]{2})\s*$"
)
_CLOUD_TRACE_RE = re.compile(r"^\s*([0-9a-fA-F]{32})(?:/(\d+))?(?:;o=([01]))?\s*$")
_HEX32_RE = re.compile(r"^[0-9a-fA-F]{32}$")
_ZERO_TRACE_ID = "0" * 32
_ZERO_SPAN_ID = "0" * 16

THINKING_LEVEL_TO_BUDGET: Dict[str, int] = {
    "MAX": 32768,
    "XHIGH": 32768,
    "HIGH": 16384,
    "MEDIUM": 8192,
    "LOW": 2048,
    "MINIMAL": 1024,
}

# Fallback USD per 1M tokens (verified December 2026 global catalog) when Redis hash `agy:model:<id>` is absent
FALLBACK_PRICING_PER_1M: Dict[str, Tuple[float, float, float]] = {
    # model_id: (input_usd, output_usd, cached_input_usd)
    "gemini-4-hydrogen": (1.50, 7.50, 0.075),
    "gemini-helium": (1.50, 7.50, 0.075),
    "gemini-4-neon": (3.00, 15.00, 0.15),
    "gemini-4-carbon": (4.00, 20.00, 0.20),
    "gemini-4-argon": (4.00, 20.00, 0.20),
    "claude-haiku-5-5": (0.10, 0.50, 0.01),
    "claude-sonnet-5-5": (2.00, 10.00, 0.10),
    "claude-opus-5-5": (4.00, 20.00, 0.20),
    "claude-fable-5-2": (8.00, 40.00, 0.20),
    "gpt-6.2-sol": (2.00, 10.00, 0.10),
    "gpt-6.3-astra": (8.00, 40.00, 0.40),
    "grok-4.7": (2.00, 6.00, 0.50),
}

# Default Gemini 4 cache-write pricing: (usd_per_1m, effective_at_iso_utc)
FALLBACK_CACHE_WRITE_SCHEDULE: Dict[str, Tuple[float, str]] = {
    "gemini-4-neon": (3.75, "2027-01-12T00:00:00Z"),
    "gemini-4-hydrogen": (1.875, "2027-01-12T00:00:00Z"),
    "gemini-helium": (1.875, "2027-01-12T00:00:00Z"),
}

# Fallback long-context rules: (threshold_input_tokens, multiplier)
FALLBACK_LONG_CONTEXT_RULES: Dict[str, Tuple[int, float]] = {
    "gemini-4-hydrogen": (1_000_000, 1.0),
    "gemini-helium": (1_000_000, 1.0),
    "gemini-4-neon": (1_000_000, 1.0),
    "gemini-4-carbon": (1_000_000, 1.0),
    "gemini-4-argon": (1_000_000, 1.0),
    "claude-haiku-5-5": (100_000, 5.0),
    "claude-sonnet-5-5": (1_000_000, 1.0),
    "claude-opus-5-5": (1_000_000, 1.0),
    "claude-fable-5-2": (1_000_000, 1.0),
    "gpt-6.2-sol": (272_000, 2.0),
    "gpt-6.3-astra": (272_000, 2.0),
    "grok-4.7": (200_000, 2.0),
}

DEFAULT_CONFIG_CACHE_TTL_SEC = 15.0

INTEGER_SCHEMA_KEYS = {
    "minItems",
    "maxItems",
    "minLength",
    "maxLength",
    "minProperties",
    "maxProperties",
    "minimum",
    "maximum",
}

GEMINI_ONLY_SCHEMA_KEYS = {"propertyOrdering", "nullable"}

# LiteLLM's router reads these keys to choose a fallback and removes them before it calls a provider.
_FALLBACK_REQUEST_KEYS = ("fallbacks", "context_window_fallbacks", "content_policy_fallbacks")
# Requests on these routes go to the provider as they are, without the router, so they cannot fall back.
_ROUTES_WITHOUT_FALLBACK = frozenset({"pass_through_endpoint", "allm_passthrough_route"})

EXTERNAL_SECRET_CACHE_TTL_SEC = 300.0
_ENV_INTERPOLATION_RE = re.compile(r"os\.environ\s*[/.\[]|\$\{[^}]*\}", re.IGNORECASE)
_SAFE_PROJECT_ID_RE = re.compile(
    r"^(?:[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?:)?[a-z][a-z0-9-]{2,62}\Z"
)
_EXTERNAL_SECRET_CACHE: Dict[str, Tuple[float, str]] = {}
_EXTERNAL_SECRET_CACHE_LOCK = threading.Lock()
_EXTERNAL_SECRET_ADC_CREDS: Any = None
_EXTERNAL_SECRET_ADC_LOCK = threading.Lock()


def invalidate_external_secret_cache(secret_ref: Optional[str] = None) -> int:
    """Evict a single Secret Manager reference (or the entire cache when None/empty).

    Returns the number of cache entries removed.
    """
    with _EXTERNAL_SECRET_CACHE_LOCK:
        if secret_ref is None or not str(secret_ref).strip():
            removed = len(_EXTERNAL_SECRET_CACHE)
            _EXTERNAL_SECRET_CACHE.clear()
            return removed
        ref = str(secret_ref).strip()
        to_remove = [
            key
            for key in _EXTERNAL_SECRET_CACHE
            if key == ref
            or key == f"{ref}/versions/latest"
            or ("/versions/" not in ref and key.startswith(f"{ref}/versions/"))
        ]
        for key in to_remove:
            _EXTERNAL_SECRET_CACHE.pop(key, None)
        return len(to_remove)


def clear_external_secret_cache() -> None:
    """Clear the in-process Secret Manager runtime key cache."""
    invalidate_external_secret_cache(None)


def validate_external_secret_ref(secret_ref: str, expected_project_id: str) -> Tuple[bool, str]:
    """Strictly validate an opt-in GCP Secret Manager reference for external provider keys.

    Enforces `^projects/<expected_project_id>/secrets/agy-ext-[A-Za-z0-9_-]+(/versions/([0-9]+|latest))?$`
    and rejects cross-project references, platform secrets (`agy-litellm-master-key`,
    `agy-pg-password`, `agy-litellm-salt-key`), path traversal, control characters, and
    `os.environ/...` interpolations.

    Returns `(True, canonical_versioned_ref)` when valid or `(False, error_reason)` when rejected.
    """
    if not isinstance(expected_project_id, str) or not expected_project_id.strip():
        return False, "expected_project_id is required to validate Secret Manager references"
    proj = expected_project_id.strip()
    if ".." in proj or "/" in proj or not _SAFE_PROJECT_ID_RE.match(proj):
        return False, "expected_project_id is not a valid GCP project ID"

    if not isinstance(secret_ref, str) or not secret_ref:
        return False, "Secret Manager reference must be a non-empty string"
    if any(ch in secret_ref for ch in ("\r", "\n", "\0", "\t", " ")):
        return False, "Secret Manager reference must not contain whitespace or control characters"
    if len(secret_ref) > 320:
        return False, "Secret Manager reference exceeds maximum allowed length"
    if _ENV_INTERPOLATION_RE.search(secret_ref):
        return False, "Environment variable interpolation is forbidden in Secret Manager references"
    if (
        ".." in secret_ref
        or "\\" in secret_ref
        or "?" in secret_ref
        or "#" in secret_ref
        or "%" in secret_ref
    ):
        return False, "Path traversal or query/escape sequences are forbidden in Secret Manager references"

    pattern = re.compile(
        rf"^projects/{re.escape(proj)}/secrets/(agy-ext-[A-Za-z0-9_-]+)(?:/versions/([0-9]+|latest))?\Z"
    )
    match = pattern.match(secret_ref)
    if not match:
        if secret_ref.startswith("projects/") and not secret_ref.startswith(
            f"projects/{proj}/secrets/"
        ):
            return False, "Cross-project Secret Manager references are forbidden"
        return (
            False,
            "Secret Manager reference must match "
            "projects/<expected_project_id>/secrets/agy-ext-<name>[/versions/<num|latest>]",
        )

    secret_name = match.group(1)
    version = match.group(2) or "latest"
    if len(secret_name) > 255:
        return False, "Secret ID exceeds maximum Secret Manager length"
    canonical_ref = f"projects/{proj}/secrets/{secret_name}/versions/{version}"
    return True, canonical_ref


def _get_secret_manager_access_token_sync() -> str:
    """Obtain a GCP OAuth2 access token via Gateway ADC (`google.auth.default`)."""
    global _EXTERNAL_SECRET_ADC_CREDS
    with _EXTERNAL_SECRET_ADC_LOCK:
        if _EXTERNAL_SECRET_ADC_CREDS is None:
            if google is None:
                raise RuntimeError("google-auth package is not installed")
            creds, _ = google.auth.default(
                scopes=["https://www.googleapis.com/auth/cloud-platform"]
            )
            _EXTERNAL_SECRET_ADC_CREDS = creds
        if not getattr(_EXTERNAL_SECRET_ADC_CREDS, "valid", False) or getattr(
            _EXTERNAL_SECRET_ADC_CREDS, "expired", True
        ):
            if GoogleAuthRequest is None:
                raise RuntimeError("google.auth.transport.requests is not available")
            _EXTERNAL_SECRET_ADC_CREDS.refresh(GoogleAuthRequest())
        token = getattr(_EXTERNAL_SECRET_ADC_CREDS, "token", None)
        if not token:
            raise RuntimeError("Unable to obtain GCP access token for Secret Manager")
        return str(token)


def _fetch_secret_manager_rest_sync(canonical_ref: str, timeout_sec: float = 10.0) -> str:
    """Fetch and base64-decode a Secret Manager version via REST API using Gateway ADC."""
    token = _get_secret_manager_access_token_sync()
    url = f"https://secretmanager.googleapis.com/v1/{canonical_ref}:access"
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
    }
    if httpx is not None:
        resp = httpx.get(url, headers=headers, timeout=timeout_sec)
        resp.raise_for_status()
        body = resp.json()
    else:
        req = urllib.request.Request(url, headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:  # noqa: S310
            body = json.loads(resp.read().decode("utf-8"))

    if not isinstance(body, dict):
        raise RuntimeError("Unexpected non-JSON-object response from Secret Manager")
    payload = body.get("payload")
    b64_data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(b64_data, str) or not b64_data:
        raise RuntimeError("Secret Manager response missing payload.data")
    return base64.b64decode(b64_data).decode("utf-8")


def _decode_fetched_secret_payload(raw_val: Any) -> str:
    """Decode plaintext, bytes, or Secret Manager JSON dict payloads without logging values."""
    if isinstance(raw_val, dict):
        payload = raw_val.get("payload")
        b64_data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(b64_data, str) or not b64_data:
            raise RuntimeError("Secret Manager payload missing data field")
        decoded = base64.b64decode(b64_data).decode("utf-8")
    elif isinstance(raw_val, (bytes, bytearray)):
        decoded = bytes(raw_val).decode("utf-8")
    elif isinstance(raw_val, str):
        decoded = raw_val
    else:
        raise RuntimeError("Unsupported Secret Manager fetcher return type")

    secret_val = decoded.strip()
    if not secret_val:
        raise RuntimeError("Resolved Secret Manager secret value is empty")
    if any(ch in secret_val for ch in ("\r", "\n", "\0")):
        raise ValueError("Resolved Secret Manager secret contains invalid control characters")
    return secret_val


def resolve_external_secret_value(
    secret_ref: str,
    *,
    expected_project_id: Optional[str] = None,
    ttl_sec: float = EXTERNAL_SECRET_CACHE_TTL_SEC,
    use_cache: bool = True,
    fetcher: Optional[Callable[..., Any]] = None,
) -> str:
    """Validate, fetch, and cache in-process (default 300s) an external provider Secret Manager key.

    NEVER logs the resolved plaintext secret or embeds secret material in error messages.
    Pass `use_cache=False` to force a live Secret Manager read (e.g. probes / credential checks).
    """
    proj = (
        expected_project_id.strip()
        if isinstance(expected_project_id, str)
        else os.getenv("GCP_PROJECT_ID", "").strip()
    )
    ok, canonical_or_err = validate_external_secret_ref(secret_ref, proj)
    if not ok:
        raise ValueError(canonical_or_err)
    canonical_ref = canonical_or_err

    effective_use_cache = bool(use_cache) and float(ttl_sec) > 0
    now_mono = time.monotonic()
    if effective_use_cache:
        with _EXTERNAL_SECRET_CACHE_LOCK:
            cached = _EXTERNAL_SECRET_CACHE.get(canonical_ref)
            if cached is not None and now_mono < cached[0]:
                return cached[1]

    raw_val = (
        fetcher(canonical_ref)
        if fetcher is not None
        else _fetch_secret_manager_rest_sync(canonical_ref)
    )
    secret_val = _decode_fetched_secret_payload(raw_val)

    if effective_use_cache:
        with _EXTERNAL_SECRET_CACHE_LOCK:
            _EXTERNAL_SECRET_CACHE[canonical_ref] = (
                time.monotonic() + float(ttl_sec),
                secret_val,
            )
    return secret_val


_SAFE_HTTP_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}\Z")
_BLOCKED_DEPLOYMENT_HEADERS = frozenset({
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "proxy-authorization",
    "te",
    "trailer",
    "upgrade",
})


def _is_safe_custom_header_name(name: str) -> bool:
    cleaned = name.strip()
    if not cleaned or not _SAFE_HTTP_HEADER_NAME_RE.match(cleaned):
        return False
    lower = cleaned.lower()
    if lower in _BLOCKED_DEPLOYMENT_HEADERS or lower.startswith("x-agy-"):
        return False
    return True


def _is_safe_custom_header_value(value: Any) -> Optional[str]:
    if value is None or isinstance(value, (dict, list, bool)):
        return None
    val_str = str(value).strip()
    if any(ch in val_str for ch in ("\r", "\n", "\0")):
        return None
    if len(val_str) > 8192:
        return None
    return val_str


def _strip_untrusted_client_secret_ref(data: Any) -> bool:
    """Strip any untrusted client-supplied `agy_secret_ref` from pre-call request payloads.

    `agy_secret_ref` is ONLY trusted when supplied by LiteLLM Router's DB/config deployment
    parameters in `async_pre_call_deployment_hook`. Never resolve it from client request data.
    """
    if not isinstance(data, dict):
        return False
    stripped = False
    if "agy_secret_ref" in data:
        data.pop("agy_secret_ref", None)
        stripped = True
    lp = data.get("litellm_params")
    if isinstance(lp, dict) and "agy_secret_ref" in lp:
        lp.pop("agy_secret_ref", None)
        stripped = True
    if stripped:
        logger.warning("Stripped untrusted client-supplied agy_secret_ref from pre-call request")
    return stripped


def _apply_deployment_auth_and_headers(target: Dict[str, Any]) -> bool:
    """Apply deployment `auth_header_name`/`auth_header_prefix` and merge `extra_headers` safely.

    Strips `auth_header_name` and `auth_header_prefix` so provider SDKs never receive unknown kwargs.
    NEVER logs secret values. Returns True if `target` was modified.
    """
    if not isinstance(target, dict):
        return False

    lp = target.get("litellm_params")
    lp_is_dict = isinstance(lp, dict)
    modified = False

    raw_hdr_name: Any = None
    if lp_is_dict and "auth_header_name" in lp:
        raw_hdr_name = lp.pop("auth_header_name", None)
        modified = True
    if "auth_header_name" in target:
        top_name = target.pop("auth_header_name", None)
        modified = True
        if raw_hdr_name is None or not str(raw_hdr_name).strip():
            raw_hdr_name = top_name

    raw_hdr_prefix: Any = None
    has_prefix_key = False
    if lp_is_dict and "auth_header_prefix" in lp:
        raw_hdr_prefix = lp.pop("auth_header_prefix", None)
        has_prefix_key = True
        modified = True
    if "auth_header_prefix" in target:
        top_prefix = target.pop("auth_header_prefix", None)
        has_prefix_key = True
        modified = True
        if raw_hdr_prefix is None:
            raw_hdr_prefix = top_prefix

    merged_headers: Dict[str, str] = {}
    existing_top = target.get("extra_headers")
    if isinstance(existing_top, dict):
        for k, v in existing_top.items():
            if not isinstance(k, str):
                continue
            cleaned_k = k.strip()
            cleaned_v = _is_safe_custom_header_value(v)
            if cleaned_k and cleaned_v is not None and _SAFE_HTTP_HEADER_NAME_RE.match(cleaned_k):
                low_k = cleaned_k.lower()
                if low_k not in _BLOCKED_DEPLOYMENT_HEADERS and not low_k.startswith("x-agy-"):
                    merged_headers[cleaned_k] = cleaned_v
                else:
                    modified = True
            else:
                modified = True

    if lp_is_dict and isinstance(lp.get("extra_headers"), dict):
        for k, v in lp["extra_headers"].items():
            if not isinstance(k, str) or not _is_safe_custom_header_name(k):
                logger.warning("Skipped unsafe deployment extra_header name")
                continue
            cleaned_v = _is_safe_custom_header_value(v)
            if cleaned_v is None:
                logger.warning("Skipped unsafe deployment extra_header value for '%s'", k.strip())
                continue
            merged_headers[k.strip()] = cleaned_v
            modified = True

    if isinstance(raw_hdr_name, str) and raw_hdr_name.strip():
        hdr_name = raw_hdr_name.strip()
        if not _is_safe_custom_header_name(hdr_name):
            logger.warning("Ignored unsafe deployment auth_header_name")
        else:
            prefix = "" if raw_hdr_prefix is None else str(raw_hdr_prefix).strip()
            is_default_auth = hdr_name.lower() == "authorization" and (
                not has_prefix_key or raw_hdr_prefix is None or prefix.lower() == "bearer"
            )
            if not is_default_auth:
                raw_key = target.get("api_key")
                if (not isinstance(raw_key, str) or not raw_key.strip()) and lp_is_dict:
                    raw_key = lp.get("api_key")
                if (
                    isinstance(raw_key, str)
                    and raw_key.strip()
                    and raw_key.strip() != "agy-sm-deferred"
                ):
                    key_clean = _is_safe_custom_header_value(raw_key)
                    if key_clean is not None:
                        merged_headers[hdr_name] = f"{prefix} {key_clean}".strip()
                        modified = True

    if merged_headers:
        target["extra_headers"] = merged_headers
        if lp_is_dict and "extra_headers" in lp:
            lp["extra_headers"] = dict(merged_headers)
    elif modified and "extra_headers" in target:
        target.pop("extra_headers", None)
        if lp_is_dict and "extra_headers" in lp:
            lp.pop("extra_headers", None)

    return modified


async def _resolve_and_inject_external_secret_key(
    data: Dict[str, Any],
    *,
    expected_project_id: Optional[str] = None,
    fetcher: Optional[Callable[..., Any]] = None,
) -> bool:
    """Resolve and inject `api_key` when `data` or `data['litellm_params']` carries `agy_secret_ref`.

    Unconditionally strips `agy_secret_ref` before forwarding upstream and never logs secret values.
    """
    if not isinstance(data, dict):
        return False

    lp = data.get("litellm_params")
    lp_is_dict = isinstance(lp, dict)

    raw_ref: Any = None
    if lp_is_dict and "agy_secret_ref" in lp:
        raw_ref = lp.pop("agy_secret_ref", None)
    if "agy_secret_ref" in data:
        top_ref = data.pop("agy_secret_ref", None)
        if raw_ref is None or (isinstance(raw_ref, str) and not raw_ref.strip()):
            raw_ref = top_ref

    if raw_ref is None or (isinstance(raw_ref, str) and not raw_ref.strip()):
        return False

    loop = asyncio.get_running_loop()
    try:
        secret_val = await loop.run_in_executor(
            None,
            lambda: resolve_external_secret_value(
                raw_ref if isinstance(raw_ref, str) else "",
                expected_project_id=expected_project_id,
                fetcher=fetcher,
            ),
        )
    except ValueError as exc:
        logger.warning("Rejected external provider secret reference: %s", exc)
        raise HTTPException(
            status_code=403,
            detail=f"Invalid external provider secret reference: {exc}",
            headers=_build_rejection_headers("INVALID_SECRET_REF", "secret_resolution"),
        ) from exc
    except Exception as exc:
        logger.error(
            "Failed to resolve external provider secret from Secret Manager (%s)",
            type(exc).__name__,
        )
        raise HTTPException(
            status_code=502,
            detail="Failed to resolve external provider credential from Secret Manager.",
            headers=_build_rejection_headers("SECRET_RESOLUTION_FAILED", "secret_resolution"),
        ) from exc

    data["api_key"] = secret_val
    if lp_is_dict:
        lp["api_key"] = secret_val
    return True


def _usage_obj_to_dict(raw: Any) -> Optional[Dict[str, Any]]:
    """Convert a dict or SDK usage object into a plain dict for safe stream merging."""
    if raw is None:
        return None
    if isinstance(raw, dict):
        return dict(raw) if raw else None
    for dump_attr in ("model_dump", "to_dict", "dict"):
        dump_fn = getattr(raw, dump_attr, None)
        if callable(dump_fn):
            try:
                dumped = dump_fn()
                if isinstance(dumped, dict) and dumped:
                    return dict(dumped)
            except Exception:
                pass
    extracted: Dict[str, Any] = {}
    for field in (
        "prompt_tokens",
        "completion_tokens",
        "input_tokens",
        "output_tokens",
        "thinking_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
        "cache_creation_1h_input_tokens",
        "cache_creation",
        "cache_creation_token_details",
        "prompt_tokens_details",
        "completion_tokens_details",
        "input_tokens_details",
        "output_tokens_details",
        "promptTokenCount",
        "prompt_token_count",
        "candidatesTokenCount",
        "candidates_token_count",
        "cachedContentTokenCount",
        "cached_content_token_count",
        "cachedContentCreationTokenCount",
        "cached_content_creation_token_count",
        "thoughtsTokenCount",
        "thoughts_token_count",
    ):
        val = getattr(raw, field, None)
        if val is not None:
            extracted[field] = val
    return extracted or None


def _merge_usage_dict_values(existing: Mapping[str, Any], incoming: Mapping[str, Any]) -> Dict[str, Any]:
    """Recursively merge usage dicts without overwriting a positive number with zero."""
    merged = dict(existing)
    for k, v in incoming.items():
        if v is None:
            continue
        if isinstance(v, (int, float)) and not isinstance(v, bool) and v == 0:
            prev = merged.get(k)
            if isinstance(prev, (int, float)) and not isinstance(prev, bool) and prev > 0:
                continue
        if isinstance(v, Mapping) and isinstance(merged.get(k), Mapping):
            merged[k] = _merge_usage_dict_values(merged[k], v)
        else:
            merged[k] = v
    return merged


def _merge_stream_usage(
    request_data: Dict[str, Any],
    frame: Any,
    *,
    ctx: Optional["_RequestState"] = None,
) -> None:
    """Capture and merge stream usage across GenAI, OpenAI, and Anthropic SSE/object frames."""
    if frame is None:
        return
    usage_meta: Optional[Dict[str, Any]] = None
    for key in ("usageMetadata", "usage_metadata", "usage"):
        candidate = _usage_obj_to_dict(_safe_field(frame, key))
        if candidate:
            usage_meta = candidate
            break
    if usage_meta is None:
        msg = _safe_field(frame, "message")
        if msg is not None:
            candidate = _usage_obj_to_dict(_safe_field(msg, "usage"))
            if candidate:
                usage_meta = candidate
    if usage_meta is None:
        resp = _safe_field(frame, "response")
        if resp is not None:
            candidate = _usage_obj_to_dict(_safe_field(resp, "usage"))
            if candidate:
                usage_meta = candidate
    if not usage_meta:
        return
    live_ctx = ctx if isinstance(ctx, _RequestState) else _resolve_global_trusted_ctx(request_data)
    raw_existing = (
        live_ctx.get("_stream_usage")
        if live_ctx is not None and isinstance(live_ctx.get("_stream_usage"), _InternalUsageDict)
        else _lookup_metadata_key(request_data, "_agy_stream_usage")
    )
    existing = (
        _usage_obj_to_dict(raw_existing)
        if isinstance(raw_existing, _InternalUsageDict)
        else None
    )
    if existing:
        merged = _merge_usage_dict_values(existing, usage_meta)
    else:
        merged = dict(usage_meta)
    internal_usage = _InternalUsageDict(merged)
    if live_ctx is not None:
        live_ctx["_stream_usage"] = internal_usage
    _sync_metadata_key(request_data, "_agy_stream_usage", internal_usage)


def _parse_cohort_expiry_epoch(raw: Any) -> Optional[float]:
    """Parse unix seconds, unix ms, or ISO-8601 string into unix epoch seconds."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        v = float(raw)
        if v <= 0:
            return None
        return v / 1000.0 if v > 1e12 else v
    s = str(raw).strip()
    if not s:
        return None
    try:
        v = float(s)
        if v <= 0:
            return None
        return v / 1000.0 if v > 1e12 else v
    except ValueError:
        pass
    try:
        parsed_dt = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        if parsed_dt.tzinfo is None:
            parsed_dt = parsed_dt.replace(tzinfo=dt.timezone.utc)
        return parsed_dt.timestamp()
    except ValueError:
        return None


def _decode_redis_text(raw: Any) -> str:
    if raw is None:
        return ""
    if isinstance(raw, bytes):
        return raw.decode("utf-8", errors="replace")
    return str(raw)


def _get_mapping_field(mapping: Mapping[Any, Any], field: str) -> Any:
    if field in mapping:
        return mapping[field]
    encoded = field.encode("utf-8")
    if encoded in mapping:
        return mapping[encoded]
    return None


def _evaluate_team_policy_denial(
    team_id: str,
    team_pol: Any,
    now: float,
) -> Optional[Tuple[str, str]]:
    """Return `(error_code, detail)` when `agy:policy:team:<teamId>` is inactive or expired."""
    if not isinstance(team_pol, Mapping) or not team_pol:
        return None
    raw_ta = _decode_redis_text(_get_mapping_field(team_pol, "team_active")).strip().lower()
    raw_ts = _decode_redis_text(_get_mapping_field(team_pol, "status")).strip().lower()
    if raw_ta in ("false", "0") or raw_ts in ("inactive", "suspended", "disabled"):
        return ("TEAM_INACTIVE", f"TEAM_INACTIVE: Team '{team_id}' is inactive.")
    raw_team_exp = _decode_redis_text(_get_mapping_field(team_pol, "cohort_expires_at")).strip()
    if not raw_team_exp:
        raw_team_exp = _decode_redis_text(_get_mapping_field(team_pol, "expires_at")).strip()
    if raw_team_exp:
        parsed_team_exp = _parse_cohort_expiry_epoch(raw_team_exp)
        if parsed_team_exp is None or parsed_team_exp <= now:
            return (
                "COHORT_EXPIRED",
                f"COHORT_EXPIRED: Team '{team_id}' cohort access period has expired.",
            )
    return None


_MODEL_VERSION_SUFFIX_RE = re.compile(r"(?:-\d{3,8}|@\d{3,8})$")


def _extract_raw_model_slug(raw_model: Any) -> str:
    """Lowercase model ID stripping path/action/provider prefixes WITHOUT stripping effort suffixes."""
    if not raw_model:
        return ""
    model = str(raw_model).strip()
    if not model:
        return ""
    if "/models/" in model:
        model = model.rsplit("/models/", 1)[-1]
    if ":" in model:
        model = model.split(":", 1)[0]
    model = model.strip().lower()
    changed = True
    while changed:
        changed = False
        for prefix in MODEL_PREFIXES:
            if model.startswith(prefix):
                model = model[len(prefix):]
                changed = True
    return model


def _extract_model_effort_suffix(raw_model: Any) -> Tuple[str, Optional[str]]:
    """Strip provider/path/`:action` wrappers and split a trailing adaptive effort suffix.

    Checks `-xhigh`, `-low`, `-medium`, `-high`, and `-max` (matching `-xhigh` before `-high`)
    and returns `(base_slug, effort_level)` (e.g. `("gemini-5-nova", "high")`,
    `("claude-opus-5-5", "max")`) or `(slug, None)`.
    """
    slug = _extract_raw_model_slug(raw_model)
    if not slug:
        return "", None
    for suffix in _ADAPTIVE_EFFORT_SUFFIXES:
        if slug.endswith(suffix):
            base_slug = slug[: -len(suffix)]
            if base_slug:
                return base_slug, suffix[1:]
    return slug, None


def _get_router_model_name_map() -> Optional[Dict[str, str]]:
    """Return `{lower_model_name: model_name}` from LiteLLM's `llm_router.model_list`, or None."""
    proxy_server = sys.modules.get("litellm.proxy.proxy_server")
    llm_router = getattr(proxy_server, "llm_router", None) if proxy_server is not None else None
    model_list = getattr(llm_router, "model_list", None) if llm_router is not None else None
    if not isinstance(model_list, list) or not model_list:
        return None
    out: Dict[str, str] = {}
    for entry in model_list:
        if not isinstance(entry, Mapping):
            continue
        name = str(entry.get("model_name") or "").strip()
        lower = name.lower()
        if lower and not lower.startswith("__agy_probe_") and lower not in out:
            out[lower] = name
    return out or None


async def _redis_has_model_key(slug: str, *, redis_client: Any = None) -> bool:
    """Return True if an explicit `agy:model:<slug>` hash exists in Redis (never raises)."""
    clean = str(slug or "").strip().lower()
    if not clean:
        return False

    if redis_client is not None:
        try:
            hgetall_fn = getattr(redis_client, "hgetall", None)
            if callable(hgetall_fn):
                raw = await hgetall_fn(f"agy:model:{clean}")
                return isinstance(raw, Mapping) and len(raw) > 0
            hashes_attr = getattr(redis_client, "hashes", None)
            if isinstance(hashes_attr, Mapping):
                val = hashes_attr.get(f"agy:model:{clean}")
                return isinstance(val, Mapping) and len(val) > 0
        except Exception:
            return False
        return False

    hb = globals().get("hierarchical_budget")
    if hb is None:
        return False
    now_mono = time.monotonic()
    hit, cached_val = _bounded_cache_get(hb._model_cache, clean, now_mono)
    if hit:
        return cached_val is not None
    r = getattr(hb, "_redis", None)
    if r is None or hb._is_redis_circuit_open():
        return False
    try:
        hgetall_fn = getattr(r, "hgetall", None)
        if not callable(hgetall_fn):
            return False
        raw = await hgetall_fn(f"agy:model:{clean}")
        parsed: Optional[Dict[str, str]] = (
            {str(k): str(v) for k, v in raw.items()}
            if isinstance(raw, Mapping) and len(raw) > 0
            else None
        )
        _bounded_cache_set(hb._model_cache, clean, now_mono + hb._config_cache_ttl_sec, parsed)
        return parsed is not None
    except Exception:
        return False


async def _resolve_adaptive_effort_target(
    raw_model: Any,
    *,
    redis_client: Any = None,
) -> Optional[Tuple[str, str, str]]:
    """Resolve an effort-suffixed model (`<base>-<effort>`) to its routed canonical base model.

    Returns `(routed_model_name, canonical_base_slug, effort_level)` ONLY when:
      1. `raw_model` ends with `-low`, `-medium`, `-high`, `-xhigh`, or `-max`,
      2. The exact suffixed slug is NOT explicitly served as its own distinct model
         in `llm_router.model_list` or Redis `agy:model:<slug>`, AND
      3. The stripped base model (or its `MODEL_ALIASES` canonical base) IS served
         in `llm_router.model_list` (or Redis when `llm_router` is unavailable).
    """
    if not raw_model:
        return None
    slug = _extract_raw_model_slug(raw_model)
    base_slug, effort = _extract_model_effort_suffix(raw_model)
    if not slug or not base_slug or not effort:
        return None

    canonical_base = MODEL_ALIASES.get(base_slug, base_slug)
    raw_clean = str(raw_model).strip()
    if "/models/" in raw_clean:
        raw_clean = raw_clean.rsplit("/models/", 1)[-1]
    if ":" in raw_clean:
        raw_clean = raw_clean.split(":", 1)[0]
    raw_lower = raw_clean.strip().lower()

    provider_prefix = ""
    if raw_lower.endswith(slug) and len(raw_lower) > len(slug):
        provider_prefix = raw_lower[: len(raw_lower) - len(slug)]

    router_map = _get_router_model_name_map()
    if router_map is not None:
        if slug in router_map or raw_lower in router_map:
            return None
        if await _redis_has_model_key(slug, redis_client=redis_client):
            return None
        if base_slug in router_map:
            return router_map[base_slug], base_slug, effort
        if provider_prefix and f"{provider_prefix}{base_slug}" in router_map:
            return router_map[f"{provider_prefix}{base_slug}"], base_slug, effort
        if canonical_base in router_map:
            return router_map[canonical_base], canonical_base, effort
        if provider_prefix and f"{provider_prefix}{canonical_base}" in router_map:
            return router_map[f"{provider_prefix}{canonical_base}"], canonical_base, effort
        return None

    if await _redis_has_model_key(slug, redis_client=redis_client):
        return None
    if await _redis_has_model_key(base_slug, redis_client=redis_client):
        return base_slug, base_slug, effort
    if canonical_base != base_slug and await _redis_has_model_key(
        canonical_base, redis_client=redis_client
    ):
        return canonical_base, canonical_base, effort
    return None


def _is_genai_effort_payload(
    payload: Mapping[str, Any],
    *,
    call_type: str = "",
    force_genai: bool = False,
) -> bool:
    """Return True when `payload` uses Google GenAI wire semantics for thinkingConfig injection."""
    if force_genai:
        return True
    if isinstance(payload.get("generationConfig"), dict) or isinstance(
        payload.get("generation_config"), dict
    ):
        return True
    if isinstance(payload.get("contents"), list):
        return True
    proxy_req = payload.get("proxy_server_request")
    if isinstance(proxy_req, Mapping):
        url = str(proxy_req.get("url") or proxy_req.get("path") or "").lower()
        if (
            "/v1beta/models/" in url
            or "/v1beta1/models/" in url
            or ":generatecontent" in url
            or ":streamgeneratecontent" in url
        ):
            return True
    ct = str(call_type or "").lower()
    return "generate_content" in ct or "google_genai" in ct


def _has_explicit_thinking_config(thinking_cfg: Mapping[str, Any]) -> bool:
    """Return True when the caller already specified a thinkingLevel or thinkingBudget."""
    for key in ("thinkingLevel", "thinking_level"):
        val = thinking_cfg.get(key)
        if isinstance(val, str) and val.strip():
            return True
    for key in ("thinkingBudget", "thinking_budget"):
        val = thinking_cfg.get(key)
        if val is not None and not isinstance(val, bool):
            return True
    return False


def _inject_effort_into_payload(
    payload: Dict[str, Any],
    *,
    target_model: str,
    effort: str,
    call_type: str = "",
    force_genai: bool = False,
) -> bool:
    """Inject reasoning effort into a GenAI or OpenAI payload ONLY if caller did not specify one.

    Returns True if `payload` was modified.
    """
    if not isinstance(payload, dict):
        return False
    effort_lower = str(effort or "").strip().lower()
    if not effort_lower:
        return False
    effort_upper = effort_lower.upper()
    is_gemini = "gemini" in str(target_model or "").lower()

    if _is_genai_effort_payload(payload, call_type=call_type, force_genai=force_genai):
        if isinstance(payload.get("generationConfig"), dict):
            gen_cfg = payload["generationConfig"]
            tc_key_default = "thinkingConfig"
        elif isinstance(payload.get("generation_config"), dict):
            gen_cfg = payload["generation_config"]
            tc_key_default = "thinking_config"
        else:
            gen_cfg = {}
            payload["generationConfig"] = gen_cfg
            tc_key_default = "thinkingConfig"

        if isinstance(gen_cfg.get("thinkingConfig"), dict):
            thinking_cfg = gen_cfg["thinkingConfig"]
        elif isinstance(gen_cfg.get("thinking_config"), dict):
            thinking_cfg = gen_cfg["thinking_config"]
        else:
            thinking_cfg = {}
            gen_cfg[tc_key_default] = thinking_cfg

        if _has_explicit_thinking_config(thinking_cfg):
            return False

        if is_gemini:
            thinking_cfg["thinkingLevel"] = _GEMINI_THINKING_LEVEL_MAP.get(effort_upper, "HIGH")
        else:
            thinking_cfg["thinkingBudget"] = THINKING_LEVEL_TO_BUDGET.get(effort_upper, 4096)
        return True

    if isinstance(payload.get("messages"), list):
        existing_re = payload.get("reasoning_effort")
        if isinstance(existing_re, str) and existing_re.strip():
            return False
        if existing_re is not None and not isinstance(existing_re, str):
            return False
        if isinstance(payload.get("thinking"), dict) and payload["thinking"]:
            return False
        openai_effort = "high" if effort_lower in ("xhigh", "max") else effort_lower
        payload["reasoning_effort"] = openai_effort
        return True

    if _is_responses_request(payload, call_type=call_type):
        existing_reasoning = payload.get("reasoning")
        if isinstance(existing_reasoning, dict) and str(existing_reasoning.get("effort") or "").strip():
            return False
        if existing_reasoning is not None and not isinstance(existing_reasoning, dict):
            return False
        if effort_lower == "max" and "gemini" in str(target_model or "").lower():
            resp_effort = "xhigh" if _supports_gemini_xhigh_effort(target_model) else "high"
        else:
            resp_effort = effort_lower
        new_reasoning = dict(existing_reasoning) if isinstance(existing_reasoning, dict) else {}
        new_reasoning["effort"] = resp_effort
        payload["reasoning"] = new_reasoning
        return True

    return False


def _resolve_request_effort(data: Any) -> Optional[str]:
    """Return the reasoning effort this request runs with, or None when it does not set one.

    An explicit level wins, then the model ID suffix. Other providers get a token budget instead of a
    level (see `AntigravityCompatCallback`), so a budget that equals a level is read back as that level.
    """
    if not isinstance(data, Mapping):
        return None
    budget = 0
    for cfg_key in ("generationConfig", "generation_config", "config"):
        cfg = data.get(cfg_key)
        if not isinstance(cfg, Mapping):
            continue
        thinking_cfg = cfg.get("thinkingConfig") or cfg.get("thinking_config")
        if not isinstance(thinking_cfg, Mapping):
            continue
        level = thinking_cfg.get("thinkingLevel") or thinking_cfg.get("thinking_level")
        if isinstance(level, str) and level.strip().upper() in THINKING_LEVEL_TO_BUDGET:
            return level.strip().lower()
        budget = budget or _safe_int(
            thinking_cfg.get("thinkingBudget") or thinking_cfg.get("thinking_budget")
        )

    level = data.get("reasoning_effort")
    if level is None and isinstance(data.get("reasoning"), Mapping):
        level = data["reasoning"].get("effort")
    if isinstance(level, str) and level.strip():
        cleaned = level.strip()
        return cleaned.lower() if cleaned.upper() in THINKING_LEVEL_TO_BUDGET else None

    raw_model = data.get("model") or _extract_model_from_proxy_request(dict(data))
    suffix = _extract_model_effort_suffix(raw_model)[1]
    if suffix:
        return suffix

    model = _extract_raw_model_slug(raw_model)
    if budget > 0 and model and "gemini" not in model:
        # Max and XHigh share one budget. Claude has Max, the other providers have XHigh.
        shared = "XHIGH" if "claude" in model else "MAX"
        for name, tokens in THINKING_LEVEL_TO_BUDGET.items():
            if tokens == budget and name != shared:
                return name.lower()
    return None


def _model_lookup_candidates(raw_model: Any) -> List[str]:
    """Return ordered unique Redis `agy:model:<key>` candidates: exact lower first, then effort-stripped."""
    if not raw_model:
        return []
    raw_str = str(raw_model).strip()
    if not raw_str:
        return []
    if "/models/" in raw_str:
        raw_str = raw_str.rsplit("/models/", 1)[-1]
    if ":" in raw_str:
        raw_str = raw_str.split(":", 1)[0]
    raw_lower = raw_str.strip().lower()
    slug = _extract_raw_model_slug(raw_model)
    norm = _normalize_model_id(raw_model)
    out: List[str] = []
    for cand in (raw_lower, slug, norm):
        if cand and cand not in out:
            out.append(cand)
    return out


def _normalize_model_id(raw_model: Any) -> str:
    """Normalize provider-prefixed, path-qualified, or effort-suffixed model IDs."""
    if not raw_model:
        return ""
    model = str(raw_model).strip()
    if not model:
        return ""

    # Handle full resource paths like projects/.../publishers/google/models/<id>:action
    if "/models/" in model:
        model = model.rsplit("/models/", 1)[-1]

    # Strip GenAI RPC action suffix (e.g. :streamGenerateContent)
    if ":" in model:
        model = model.split(":", 1)[0]

    model = model.strip().lower()

    changed = True
    while changed:
        changed = False
        for prefix in MODEL_PREFIXES:
            if model.startswith(prefix):
                model = model[len(prefix):]
                changed = True

    model = MODEL_ALIASES.get(model, model)

    if model not in FALLBACK_PRICING_PER_1M and model not in DEFAULT_DOWNGRADE_MAP:
        for suffix in EFFORT_SUFFIXES:
            if model.endswith(suffix):
                candidate = model[: -len(suffix)]
                candidate = MODEL_ALIASES.get(candidate, candidate)
                if candidate:
                    model = candidate
                break

    return MODEL_ALIASES.get(model, model)


def _extract_model_from_proxy_request(data: Dict[str, Any]) -> str:
    """Extract model ID from native GenAI /v1beta/models/{model}:action URL path."""
    proxy_req = data.get("proxy_server_request")
    if not isinstance(proxy_req, dict):
        return ""
    for key in ("url", "path"):
        raw = proxy_req.get(key)
        if isinstance(raw, str) and raw:
            match = _GENAI_URL_MODEL_RE.search(raw)
            if match:
                return match.group(1)
    return ""


def _extract_requested_model(data: Dict[str, Any], default: str = "unknown") -> str:
    """Resolve and normalize requested model from data['model'] or native GenAI URL path."""
    raw_model = data.get("model")
    if not raw_model or not str(raw_model).strip():
        raw_model = _extract_model_from_proxy_request(data)
    normalized = _normalize_model_id(raw_model)
    return normalized or default


def _ensure_metadata_dict(data: Dict[str, Any]) -> Dict[str, Any]:
    """Ensure data['metadata'] is a dict and return it."""
    md = data.get("metadata")
    if not isinstance(md, dict):
        md = {}
        data["metadata"] = md
    return md


def _sync_metadata_key(data: Dict[str, Any], key: str, value: Any) -> Dict[str, Any]:
    """Store key on data['metadata'] and mirror onto litellm_metadata / litellm_params metadata when present."""
    md = _ensure_metadata_dict(data)
    md[key] = value
    litellm_md = data.get("litellm_metadata")
    if isinstance(litellm_md, dict):
        litellm_md[key] = value
    lp = data.get("litellm_params")
    if isinstance(lp, dict):
        for lp_md_key in ("metadata", "litellm_metadata"):
            lp_md = lp.get(lp_md_key)
            if isinstance(lp_md, dict):
                lp_md[key] = value
    return md


class _RequestStateDef(dict):
    """What the budget hook remembers about a request, kept as `_agy_ctx` in its metadata.

    LiteLLM also reports failed sign-ins, with the raw JSON the caller sent. JSON never decodes to
    this type, so callers cannot pass off an entry of their own as ours.

    The process-local `_agy_ctx_token` is kept off the JSON-serialized dict items so serializing
    `ctx` alone never leaks the 256-bit secret token, while `ctx["_agy_ctx_token"]` /
    `ctx.get("_agy_ctx_token")` work seamlessly in-process and `metadata["_agy_ctx_token"]`
    preserves the token across LiteLLM metadata dict copies.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._agy_ctx_token: Optional[str] = None
        if super().__contains__("_agy_ctx_token"):
            val = super().pop("_agy_ctx_token")
            if isinstance(val, str) and val:
                self._agy_ctx_token = val

    def __setitem__(self, key: Any, value: Any) -> None:
        if key == "_agy_ctx_token":
            self._agy_ctx_token = str(value) if value is not None else None
            return
        super().__setitem__(key, value)

    def __getitem__(self, key: Any) -> Any:
        if key == "_agy_ctx_token" and not super().__contains__(key):
            if self._agy_ctx_token is not None:
                return self._agy_ctx_token
        return super().__getitem__(key)

    def get(self, key: Any, default: Any = None) -> Any:
        if key == "_agy_ctx_token" and not super().__contains__(key):
            return self._agy_ctx_token if self._agy_ctx_token is not None else default
        return super().get(key, default)

    def __contains__(self, key: object) -> bool:
        if key == "_agy_ctx_token" and self._agy_ctx_token is not None:
            return True
        return super().__contains__(key)


class _InternalUsageDictDef(dict):
    """Non-JSON-deserializable dict marker for Gateway-captured `_agy_stream_usage` / `_agy_sync_usage`.

    Client JSON payloads can never instantiate this subclass, closing metadata usage spoofing.
    """


class _InternalModelArmorStateDef(dict):
    """Non-JSON-deserializable dict marker for Gateway-captured `_agy_model_armor` state.

    Client JSON payloads can never instantiate this subclass, closing Model Armor verdict spoofing.
    """


class _InternalCtxTokenDef(str):
    """Non-JSON-deserializable str marker for process-local 256-bit `_agy_ctx_token`."""


class _InternalTraceCtxDef(tuple):
    """Non-JSON-deserializable tuple marker for Gateway-captured `_agy_trace_ctx`."""


class _InternalMcpServersDictDef(dict):
    """Non-JSON-deserializable dict marker for Gateway-captured `_agy_declared_mcp_servers`."""


class _InternalToolCallsListDef(list):
    """Non-JSON-deserializable list marker for Gateway-captured tool call summaries."""


class _InternalFlagDef(int):
    """Non-JSON-deserializable truthy int marker for Gateway-internal boolean flags."""


class _InternalSanitizedMarkerDef(str):
    """Non-JSON-deserializable str marker proving entry client-metadata stripping already ran."""


_RequestState = _SHARED_MARKER_CLASSES.setdefault("_RequestState", _RequestStateDef)
_InternalUsageDict = _SHARED_MARKER_CLASSES.setdefault("_InternalUsageDict", _InternalUsageDictDef)
_InternalModelArmorState = _SHARED_MARKER_CLASSES.setdefault(
    "_InternalModelArmorState", _InternalModelArmorStateDef
)
_InternalCtxToken = _SHARED_MARKER_CLASSES.setdefault("_InternalCtxToken", _InternalCtxTokenDef)
_InternalTraceCtx = _SHARED_MARKER_CLASSES.setdefault("_InternalTraceCtx", _InternalTraceCtxDef)
_InternalMcpServersDict = _SHARED_MARKER_CLASSES.setdefault(
    "_InternalMcpServersDict", _InternalMcpServersDictDef
)
_InternalToolCallsList = _SHARED_MARKER_CLASSES.setdefault(
    "_InternalToolCallsList", _InternalToolCallsListDef
)
_InternalFlag = _SHARED_MARKER_CLASSES.setdefault("_InternalFlag", _InternalFlagDef)
_InternalSanitizedMarker = _SHARED_MARKER_CLASSES.setdefault(
    "_InternalSanitizedMarker", _InternalSanitizedMarkerDef
)


def _is_trusted_sanitized_marker(value: Any) -> bool:
    if isinstance(value, _InternalSanitizedMarker):
        return True
    if isinstance(value, str) and value and secrets.compare_digest(value, _PRECALL_SANITIZED_TOKEN):
        return True
    return False


def _resolve_global_trusted_ctx(
    container: Any,
    *,
    pop_on_final: bool = False,
) -> Optional[_RequestState]:
    """Resolve the live in-memory `_RequestState` via the singleton budget callback's token registry."""
    budget_cb = _PROCESS_SHARED_STATE.get("singleton_hierarchical_budget") or globals().get(
        "hierarchical_budget"
    )
    if budget_cb is not None:
        resolver = getattr(budget_cb, "_resolve_trusted_ctx", None)
        if callable(resolver):
            resolved = resolver(container, pop_on_final=pop_on_final)
            if resolved is not None:
                return resolved
    raw_ctx = _lookup_metadata_key(container, "_agy_ctx")
    tok = _lookup_metadata_key(container, "_agy_ctx_token")
    if not (isinstance(tok, str) and tok) and isinstance(raw_ctx, dict):
        tok = raw_ctx.get("_agy_ctx_token")
    if isinstance(tok, str) and tok:
        entry = _SHARED_ACTIVE_CONTEXTS.get(tok)
        if entry is not None:
            if pop_on_final:
                _SHARED_ACTIVE_CONTEXTS.pop(tok, None)
            return entry[1]
    return raw_ctx if isinstance(raw_ctx, _RequestState) else None


def _resolve_trusted_ma_state(
    container: Any,
    *,
    ctx: Optional[_RequestState] = None,
) -> Optional[_InternalModelArmorState]:
    """Resolve trusted `_InternalModelArmorState` from live `_RequestState` first, else metadata."""
    live_ctx = ctx if isinstance(ctx, _RequestState) else _resolve_global_trusted_ctx(container)
    if live_ctx is not None:
        ctx_ma = live_ctx.get("_model_armor")
        if isinstance(ctx_ma, _InternalModelArmorState):
            return ctx_ma
    raw_ma = _lookup_metadata_key(container, "_agy_model_armor")
    return raw_ma if isinstance(raw_ma, _InternalModelArmorState) else None


def _resolve_trusted_stream_usage(
    container: Any,
    *,
    ctx: Optional[_RequestState] = None,
) -> Optional[_InternalUsageDict]:
    """Resolve trusted `_InternalUsageDict` stream usage from live `_RequestState` first, else metadata."""
    live_ctx = ctx if isinstance(ctx, _RequestState) else _resolve_global_trusted_ctx(container)
    if live_ctx is not None:
        ctx_su = live_ctx.get("_stream_usage")
        if isinstance(ctx_su, _InternalUsageDict):
            return ctx_su
    raw_su = _lookup_metadata_key(container, "_agy_stream_usage")
    return raw_su if isinstance(raw_su, _InternalUsageDict) else None


def _resolve_trusted_sync_usage(
    container: Any,
    *,
    ctx: Optional[_RequestState] = None,
) -> Optional[_InternalUsageDict]:
    """Resolve trusted `_InternalUsageDict` sync usage from live `_RequestState` first, else metadata."""
    live_ctx = ctx if isinstance(ctx, _RequestState) else _resolve_global_trusted_ctx(container)
    if live_ctx is not None:
        ctx_su = live_ctx.get("_sync_usage")
        if isinstance(ctx_su, _InternalUsageDict):
            return ctx_su
    raw_su = _lookup_metadata_key(container, "_agy_sync_usage")
    return raw_su if isinstance(raw_su, _InternalUsageDict) else None


def _strip_client_internal_metadata(data: Any) -> bool:
    """Recursively strip untrusted client-supplied `_agy_*` and LiteLLM internal metadata keys.

    Runs once per request at entry and stamps a process-local `_gateway_precall_sanitized` marker
    so sequential callbacks (`antigravity_compat` -> `hierarchical_budget` -> `native_model_armor`)
    never strip trusted gateway keys or LiteLLM's internal `model_group` on legitimate requests.
    """
    if not isinstance(data, dict):
        return False
    if _is_trusted_sanitized_marker(_lookup_metadata_key(data, _PRECALL_SANITIZED_METADATA_KEY)):
        return False
    stripped = _strip_untrusted_client_secret_ref(data)
    visited: Set[int] = set()
    budget_cb = globals().get("hierarchical_budget")
    active_contexts = (
        getattr(budget_cb, "_active_contexts", None)
        if budget_cb is not None
        else None
    )

    def _is_trusted_internal_value(key: str, value: Any) -> bool:
        if key == "_agy_ctx" and isinstance(value, _RequestState):
            return True
        if key == "_agy_ctx_token":
            if isinstance(value, _InternalCtxToken):
                return True
            if isinstance(value, str) and (
                value in _SHARED_ACTIVE_CONTEXTS
                or (isinstance(active_contexts, dict) and value in active_contexts)
            ):
                return True
        if key in ("_agy_stream_usage", "_agy_sync_usage") and isinstance(value, _InternalUsageDict):
            return True
        if key == "_agy_model_armor" and isinstance(value, _InternalModelArmorState):
            return True
        if key == "_agy_trace_ctx" and isinstance(value, _InternalTraceCtx):
            return True
        if key == "_agy_declared_mcp_servers" and isinstance(value, _InternalMcpServersDict):
            return True
        if key in ("_agy_stream_tool_calls", "_agy_sync_tool_calls") and isinstance(value, _InternalToolCallsList):
            return True
        if key in ("_agy_ma_503_handled", "_agy_cache_points", "_agy_wants_web_search") and isinstance(value, _InternalFlag):
            return True
        return False

    def _walk_strip(obj: Any) -> None:
        nonlocal stripped
        if isinstance(
            obj,
            (
                _RequestState,
                _InternalUsageDict,
                _InternalModelArmorState,
                _InternalTraceCtx,
                _InternalMcpServersDict,
                _InternalToolCallsList,
            ),
        ):
            return
        obj_id = id(obj)
        if obj_id in visited:
            return
        if isinstance(obj, dict):
            visited.add(obj_id)
            for key in list(obj.keys()):
                val = obj.get(key)
                key_str = str(key)
                if key_str == _PRECALL_SANITIZED_METADATA_KEY:
                    if not _is_trusted_sanitized_marker(val):
                        obj.pop(key, None)
                        stripped = True
                    continue
                if key_str.startswith("_agy_"):
                    if not _is_trusted_internal_value(key_str, val):
                        obj.pop(key, None)
                        stripped = True
                    continue
                if key_str in _CLIENT_BLOCKED_INTERNAL_METADATA_KEYS:
                    obj.pop(key, None)
                    stripped = True
                    continue
                if isinstance(val, (dict, list)):
                    _walk_strip(val)
        elif isinstance(obj, list):
            visited.add(obj_id)
            for item in obj:
                if isinstance(item, (dict, list)):
                    _walk_strip(item)

    for md_key in ("metadata", "litellm_metadata"):
        md = data.get(md_key)
        if isinstance(md, dict):
            _walk_strip(md)
    lp = data.get("litellm_params")
    if isinstance(lp, dict):
        for md_key in ("metadata", "litellm_metadata"):
            md = lp.get(md_key)
            if isinstance(md, dict):
                _walk_strip(md)

    if stripped:
        logger.warning("Stripped untrusted client-supplied internal metadata from pre-call request")
    _sync_metadata_key(
        data,
        _PRECALL_SANITIZED_METADATA_KEY,
        _InternalSanitizedMarker(_PRECALL_SANITIZED_TOKEN),
    )
    return stripped


def _ensure_openai_stream_include_usage(data: Dict[str, Any], call_type: str = "") -> bool:
    """Auto-inject `stream_options: {"include_usage": True}` on OpenAI-compatible streaming calls."""
    if not isinstance(data, dict) or data.get("stream") is not True:
        return False
    if _is_genai_effort_payload(data, call_type=call_type):
        return False
    if _is_responses_request(data, call_type=call_type):
        return False
    ct = str(call_type or "").strip().lower()
    if "anthropic" in ct:
        return False
    proxy_req = data.get("proxy_server_request")
    if isinstance(proxy_req, Mapping):
        url = str(proxy_req.get("url") or proxy_req.get("path") or "").lower()
        if "/v1/messages" in url or "/v1beta/" in url or "/v1beta1/" in url:
            return False
    is_openai_like = (
        isinstance(data.get("messages"), list)
        or data.get("prompt") is not None
        or ct in ("completion", "acompletion", "text_completion", "atext_completion")
    )
    if not is_openai_like:
        return False
    existing_so = data.get("stream_options")
    if isinstance(existing_so, dict) and existing_so.get("include_usage") is True:
        return False
    new_so = dict(existing_so) if isinstance(existing_so, dict) else {}
    new_so["include_usage"] = True
    data["stream_options"] = new_so
    return True


def _lookup_metadata_key(container: Any, key: str) -> Any:
    """Look up a metadata key across metadata / litellm_metadata / litellm_params dicts."""
    if not isinstance(container, dict):
        return None
    for md_key in ("metadata", "litellm_metadata"):
        md = container.get(md_key)
        if isinstance(md, dict) and key in md:
            return md[key]
    lp = container.get("litellm_params")
    if isinstance(lp, dict):
        for md_key in ("metadata", "litellm_metadata"):
            md = lp.get(md_key)
            if isinstance(md, dict) and key in md:
                return md[key]
    return None


def _collect_request_headers(data: Any) -> Dict[str, str]:
    """Collect incoming request headers across proxy_server_request, metadata, and extra_headers."""
    headers: Dict[str, Any] = {}
    if isinstance(data, dict):
        proxy_req = data.get("proxy_server_request")
        if isinstance(proxy_req, dict) and isinstance(proxy_req.get("headers"), dict):
            headers.update(proxy_req["headers"])
        for md_key in ("metadata", "litellm_metadata"):
            md = data.get(md_key)
            if isinstance(md, dict) and isinstance(md.get("headers"), dict):
                headers.update(md["headers"])
        lp = data.get("litellm_params")
        if isinstance(lp, dict):
            for md_key in ("metadata", "litellm_metadata"):
                md = lp.get(md_key)
                if isinstance(md, dict) and isinstance(md.get("headers"), dict):
                    headers.update(md["headers"])
        extra_headers = data.get("extra_headers")
        if isinstance(extra_headers, dict):
            headers.update(extra_headers)
    return {str(k).lower(): str(v) for k, v in headers.items() if v is not None}


def _normalize_trace_id(raw: Any) -> str:
    """Return a valid lowercase 32-hex W3C trace ID, or empty string if invalid."""
    if not raw:
        return ""
    cleaned = str(raw).strip().replace("-", "")
    if _HEX32_RE.match(cleaned) and cleaned != _ZERO_TRACE_ID:
        return cleaned.lower()
    return ""


def _extract_trace_context(data: Any) -> Tuple[str, str]:
    """Extract W3C 32-hex trace_id and optional 16-hex span_id from headers, OTel, or metadata."""
    cached = _lookup_metadata_key(data, "_agy_trace_ctx")
    if (
        isinstance(cached, (tuple, list))
        and len(cached) == 2
        and _normalize_trace_id(cached[0])
    ):
        return _normalize_trace_id(cached[0]), str(cached[1] or "").lower()

    trace_id = ""
    span_id = ""

    # 1. LiteLLM parent OTel span (when present on metadata)
    parent_span = _lookup_metadata_key(data, "litellm_parent_otel_span")
    if parent_span is not None:
        get_ctx = getattr(parent_span, "get_span_context", None)
        if callable(get_ctx):
            try:
                sc = get_ctx()
                if getattr(sc, "is_valid", False) and getattr(sc, "trace_id", 0):
                    trace_id = f"{int(sc.trace_id):032x}"
                    sid = int(getattr(sc, "span_id", 0) or 0)
                    if sid:
                        span_id = f"{sid:016x}"
            except Exception:
                pass

    # 2. Incoming W3C traceparent / GCP X-Cloud-Trace-Context headers
    if not trace_id:
        lower_headers = _collect_request_headers(data)
        tp = lower_headers.get("traceparent", "")
        if tp:
            m = _TRACEPARENT_RE.match(tp)
            if m and m.group(2) != _ZERO_TRACE_ID:
                trace_id = m.group(2).lower()
                if m.group(3) != _ZERO_SPAN_ID:
                    span_id = m.group(3).lower()
        if not trace_id:
            ctc = lower_headers.get("x-cloud-trace-context", "")
            if ctc:
                m = _CLOUD_TRACE_RE.match(ctc)
                if m and m.group(1) != _ZERO_TRACE_ID:
                    trace_id = m.group(1).lower()
                    if m.group(2):
                        try:
                            dec_span = int(m.group(2)) & 0xFFFFFFFFFFFFFFFF
                            if dec_span > 0:
                                span_id = f"{dec_span:016x}"
                        except ValueError:
                            pass

    # 3. Active OpenTelemetry current span
    if not trace_id and otel_trace is not None:
        try:
            cur_span = otel_trace.get_current_span()
            sc = cur_span.get_span_context() if cur_span is not None else None
            if sc is not None and getattr(sc, "is_valid", False) and getattr(sc, "trace_id", 0):
                trace_id = f"{int(sc.trace_id):032x}"
                sid = int(getattr(sc, "span_id", 0) or 0)
                if sid:
                    span_id = f"{sid:016x}"
        except Exception:
            pass

    # 4. Existing valid 32-hex / UUID trace_id in metadata
    if not trace_id:
        trace_id = _normalize_trace_id(_lookup_metadata_key(data, "trace_id"))

    # 5. Valid W3C 32-hex fallback (never empty or legacy tr-*)
    if not trace_id:
        trace_id = uuid.uuid4().hex

    if isinstance(data, dict):
        _sync_metadata_key(data, "_agy_trace_ctx", _InternalTraceCtx((trace_id, span_id)))
    return trace_id, span_id


_INTERNAL_PROXY_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),
    _CGNAT_NETWORK,
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


def _is_trusted_proxy_ip(raw_ip: str) -> bool:
    """Return True if an IP belongs to RFC1918/loopback/link-local/CGNAT or TRUSTED_PROXY_CIDRS."""
    cleaned = raw_ip.strip().strip("[]")
    if not cleaned:
        return False
    try:
        ip = ipaddress.ip_address(cleaned)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_unspecified or ip.is_multicast:
        return True
    for net in _INTERNAL_PROXY_NETWORKS:
        if ip.version == net.version and ip in net:
            return True
    extra_cidrs = (os.getenv("TRUSTED_PROXY_CIDRS") or "").strip()
    if extra_cidrs:
        for cidr in extra_cidrs.split(","):
            cidr_s = cidr.strip()
            if not cidr_s:
                continue
            try:
                net = ipaddress.ip_network(cidr_s, strict=False)
                if ip.version == net.version and ip in net:
                    return True
            except ValueError:
                continue
    return False


def _strip_ip_port(candidate: str) -> str:
    """Normalize an X-Forwarded-For token (stripping quotes and optional :port)."""
    s = candidate.strip().strip('"').strip("'")
    if not s:
        return ""
    if s.startswith("["):
        end_bracket = s.find("]")
        if end_bracket > 1:
            return s[1:end_bracket]
    # Strip IPv4:port (exactly one colon)
    if s.count(":") == 1:
        host_part, port_part = s.split(":", 1)
        if port_part.isdigit():
            s = host_part
    return s.strip()


def _select_untrusted_xff_ip(xff_header: str) -> str:
    """Select the right-most untrusted IP from X-Forwarded-For (GFE/Cloud Run safe)."""
    candidates: List[str] = []
    for raw_tok in xff_header.split(","):
        cleaned = _strip_ip_port(raw_tok)
        if not cleaned:
            continue
        try:
            ipaddress.ip_address(cleaned)
            candidates.append(cleaned)
        except ValueError:
            continue
    if not candidates:
        return ""

    raw_hops = (os.getenv("TRUSTED_PROXY_HOPS") or "").strip()
    configured_hops: Optional[int] = None
    if raw_hops:
        try:
            parsed_hops = int(raw_hops)
            if parsed_hops >= 1:
                configured_hops = min(10, parsed_hops)
        except ValueError:
            configured_hops = None

    if configured_hops is not None:
        # Align with custom_auth.py / otel_ingest.py / Control Plane / Terraform:
        # 1 = direct Cloud Run GFE, 2 = Cloud Run behind one additional LB.
        return candidates[max(0, len(candidates) - configured_hops)]

    # Unset (or 0): safe default for direct Cloud Run — walk right-to-left skipping
    # trusted proxy ranges, falling back to rightmost for purely internal VPC traffic.
    for ip_str in reversed(candidates):
        if _is_trusted_proxy_ip(ip_str):
            continue
        return ip_str
    return candidates[-1]


def _is_production_env() -> bool:
    return bool((os.getenv("K_SERVICE") or "").strip()) or (
        (os.getenv("ENVIRONMENT") or os.getenv("ENV") or os.getenv("NODE_ENV") or "")
        .strip()
        .lower()
        in ("prod", "production")
    )


def _warn_if_default_ip_salt() -> bool:
    """Warn loudly at startup if CLIENT_IP_HASH_SALT is unset or default in production."""
    salt = (os.getenv("CLIENT_IP_HASH_SALT") or "").strip()
    if _is_production_env() and (not salt or salt == _DEFAULT_CLIENT_IP_HASH_SALT):
        logger.warning(
            "SECURITY WARNING: CLIENT_IP_HASH_SALT is unset or using the default salt '%s' in "
            "production; using an ephemeral per-process salt until a dedicated Secret Manager "
            "salt is configured via CLIENT_IP_HASH_SALT.",
            _DEFAULT_CLIENT_IP_HASH_SALT,
        )
        return True
    return False


def _extract_client_ip_hash(data: Any) -> Optional[str]:
    """Return a privacy-safe salted SHA-256 hash of the caller IP for Plane B SOC audit."""
    lower_headers = _collect_request_headers(data)
    raw_ip = ""
    xff = lower_headers.get("x-forwarded-for", "")
    if xff:
        raw_ip = _select_untrusted_xff_ip(xff)
    if not raw_ip:
        raw_ip = (
            _strip_ip_port(lower_headers.get("x-real-ip", ""))
            or _strip_ip_port(lower_headers.get("x-envoy-external-address", ""))
        )
    if not raw_ip and isinstance(data, dict):
        proxy_req = data.get("proxy_server_request")
        if isinstance(proxy_req, dict):
            client_val = proxy_req.get("client_host") or proxy_req.get("client")
            if isinstance(client_val, str):
                raw_ip = _strip_ip_port(client_val)
            elif isinstance(client_val, (tuple, list)) and client_val:
                raw_ip = _strip_ip_port(str(client_val[0]))
            elif isinstance(client_val, dict) and client_val.get("host"):
                raw_ip = _strip_ip_port(str(client_val["host"]))
    if not raw_ip:
        return None
    env_salt = (os.getenv("CLIENT_IP_HASH_SALT") or "").strip()
    if env_salt and env_salt != _DEFAULT_CLIENT_IP_HASH_SALT:
        salt = env_salt
    elif _is_production_env():
        salt = _EPHEMERAL_PROD_IP_SALT
    else:
        salt = env_salt or _DEFAULT_CLIENT_IP_HASH_SALT
    digest = hashlib.sha256(f"{salt}:{raw_ip}".encode("utf-8")).hexdigest()[:32]
    return f"sha256:{digest}"


def _extract_auth_method(user_api_key_dict: Any) -> str:
    """Resolve workstation authentication mechanism for FinOps & SLO observability."""
    meta = getattr(user_api_key_dict, "metadata", None) or {}
    if isinstance(user_api_key_dict, dict):
        meta = user_api_key_dict.get("metadata") or {}
    auth_phase = str(meta.get("auth_phase") or meta.get("auth_method") or "").strip().lower()
    if auth_phase in (
        "mtls_cert",
        "citizen_dpop",
        "ci_workload",
        "phase1_portal",
        "phase2_broker",
        "phase2_loopback",
        EVAL_AUTH_PHASE,
        PREFLIGHT_AUTH_PHASE,
    ):
        return auth_phase
    api_key = (
        user_api_key_dict.get("api_key", "")
        if isinstance(user_api_key_dict, dict)
        else getattr(user_api_key_dict, "api_key", "")
    )
    api_key_str = str(api_key or "")
    if api_key_str.startswith("mtls:"):
        return "mtls_cert"
    if api_key_str.startswith("dpop:"):
        return "citizen_dpop"
    if api_key_str.startswith("sa:"):
        return "ci_workload"
    if auth_phase:
        return auth_phase
    return "virtual_key"


def _extract_failure_status_and_code(exc: Any, response_obj: Any = None) -> Tuple[int, str]:
    """Derive canonical HTTP status and error_code for upstream/gateway failures."""
    raw_status: Any = None
    for obj in (exc, response_obj, getattr(exc, "response", None)):
        if obj is None:
            continue
        for attr in ("status_code", "http_status", "code"):
            val = _safe_field(obj, attr)
            if isinstance(val, int) and 400 <= val <= 599:
                raw_status = val
                break
        if raw_status is not None:
            break

    exc_name = type(exc).__name__.lower() if exc is not None else ""
    exc_text = str(exc or "").lower()
    is_timeout = "timeout" in exc_name or "timed out" in exc_text or "deadline" in exc_text

    status = int(raw_status) if raw_status is not None else (504 if is_timeout else 500)
    if status == 429:
        # LiteLLM raises this class when the caller's own key is over its limit.
        own_limit = type(exc).__name__ == "ProxyRateLimitError"
        return 429, "RATE_LIMIT_KEY" if own_limit else "UPSTREAM_RATE_LIMIT"
    if status == 504 or is_timeout:
        return status, "UPSTREAM_TIMEOUT"
    if status == 503:
        return 503, "UPSTREAM_UNAVAILABLE"
    if status == 502:
        return 502, "UPSTREAM_BAD_GATEWAY"
    if status == 400:
        return 400, "UPSTREAM_BAD_REQUEST"
    if status in (401, 403):
        return status, "UPSTREAM_AUTH_ERROR"
    if status == 499:
        return 499, "CLIENT_DISCONNECTED"
    if status >= 500:
        return status, "UPSTREAM_ERROR"
    return status, "REQUEST_FAILED"


def _extract_stream_error(frame: Any) -> Optional[Tuple[int, str, str]]:
    """Extract `(http_status, error_code, message)` from an upstream error frame inside an SSE stream.

    Ignores Model Armor's own synthetic terminal frames, which are already settled and logged
    by `NativeGenAIModelArmorCallback`.
    """
    target = frame
    if isinstance(target, list):
        if len(target) == 1 and isinstance(target[0], dict):
            target = target[0]
        else:
            return None
    if target is None or isinstance(target, (str, bytes, bytearray, int, float, bool)):
        return None
    err = _safe_field(target, "error")
    if not err:
        return None
    if isinstance(err, str):
        msg = err.strip()[:300]
        return (502, "UPSTREAM_ERROR", msg) if msg else None
    raw_code = _safe_field(err, "code")
    code_upper = str(raw_code or "").strip().upper()
    if code_upper in _MODEL_ARMOR_SYNTHETIC_ERROR_CODES:
        return None
    raw_status = str(_safe_field(err, "status") or "").strip().upper()
    raw_type = str(_safe_field(err, "type") or "").strip().lower()
    raw_msg = str(_safe_field(err, "message") or "").strip()[:300]

    parsed_int_code: Optional[int] = None
    if isinstance(raw_code, int) and not isinstance(raw_code, bool) and 400 <= raw_code <= 599:
        parsed_int_code = raw_code
    elif isinstance(raw_code, str) and raw_code.strip().isdigit():
        cand = int(raw_code.strip())
        if 400 <= cand <= 599:
            parsed_int_code = cand

    if parsed_int_code is not None:
        http_status, error_code = _extract_failure_status_and_code({"status_code": parsed_int_code})
        return http_status, error_code, raw_msg

    code_lower = code_upper.lower()
    if raw_status == "RESOURCE_EXHAUSTED" or "rate_limit" in raw_type or "rate_limit" in code_lower:
        return 429, "UPSTREAM_RATE_LIMIT", raw_msg
    if raw_status == "UNAVAILABLE" or "overloaded" in raw_type or "overloaded" in code_lower:
        return 503, "UPSTREAM_UNAVAILABLE", raw_msg
    if raw_status == "DEADLINE_EXCEEDED" or "timeout" in raw_type or "timeout" in code_lower:
        return 504, "UPSTREAM_TIMEOUT", raw_msg
    if raw_status == "INVALID_ARGUMENT" or "invalid_request" in raw_type or "invalid_request" in code_lower:
        return 400, "UPSTREAM_BAD_REQUEST", raw_msg
    if raw_status in ("UNAUTHENTICATED", "PERMISSION_DENIED") or "auth" in raw_type or "permission" in raw_type:
        return 403, "UPSTREAM_AUTH_ERROR", raw_msg
    return 502, "UPSTREAM_ERROR", raw_msg


def _log_structured(
    severity: str,
    message: str,
    *,
    trace_id: str = "",
    span_id: str = "",
    **fields: Any,
) -> None:
    """Emit a single-line JSON structured log correlated with Google Cloud Trace."""
    payload: Dict[str, Any] = {
        "severity": str(severity or "INFO").upper(),
        "message": message,
        "component": "agy-litellm-gateway",
    }
    gcp_project = os.getenv("GCP_PROJECT_ID", "").strip()
    norm_tid = _normalize_trace_id(trace_id)
    if gcp_project and norm_tid:
        payload["logging.googleapis.com/trace"] = f"projects/{gcp_project}/traces/{norm_tid}"
    if span_id:
        payload["logging.googleapis.com/spanId"] = str(span_id)
    for k, v in fields.items():
        if v is not None:
            payload[k] = v
    try:
        _structured_logger.info(json.dumps(payload, default=str, ensure_ascii=False))
    except Exception:
        pass


def _get_otel_tracer() -> Any:
    """Resolve LiteLLM's active OTel tracer when available, falling back to global OTel tracer."""
    if otel_trace is None:
        return None
    litellm_mod = sys.modules.get("litellm")
    if litellm_mod is not None:
        candidates: List[Any] = []
        for attr in ("callbacks", "success_callback", "_async_success_callback"):
            val = getattr(litellm_mod, attr, None)
            if isinstance(val, (list, tuple, set)):
                candidates.extend(val)
        mgr = getattr(litellm_mod, "logging_callback_manager", None)
        if mgr is not None:
            for attr in ("_async_success_callbacks", "_success_callbacks", "custom_logger_callbacks"):
                val = getattr(mgr, attr, None)
                if isinstance(val, (list, tuple, set)):
                    candidates.extend(val)
        for cb in candidates:
            tracer = getattr(cb, "tracer", None)
            if tracer is not None and callable(getattr(tracer, "start_as_current_span", None)):
                return tracer
    try:
        return otel_trace.get_tracer("agy.gateway")
    except Exception:
        return None


@contextlib.contextmanager
def _otel_span(
    name: str,
    data: Any = None,
    attributes: Optional[Dict[str, Any]] = None,
) -> Iterator[Any]:
    """Start a real OpenTelemetry child span linked to the incoming trace context."""
    tracer = _get_otel_tracer()
    if tracer is None or otel_trace is None:
        yield None
        return

    parent_ctx: Any = None
    try:
        parent_span = _lookup_metadata_key(data, "litellm_parent_otel_span")
        if parent_span is not None and otel_set_span_in_context is not None:
            get_sc = getattr(parent_span, "get_span_context", None)
            if callable(get_sc) and getattr(get_sc(), "is_valid", False):
                parent_ctx = otel_set_span_in_context(parent_span)
        if parent_ctx is None:
            cur_span = otel_trace.get_current_span()
            cur_sc = cur_span.get_span_context() if cur_span is not None else None
            if cur_sc is None or not getattr(cur_sc, "is_valid", False):
                tid, sid = _extract_trace_context(data)
                if (
                    tid
                    and OtelSpanContext is not None
                    and OtelNonRecordingSpan is not None
                    and OtelTraceFlags is not None
                    and otel_set_span_in_context is not None
                ):
                    sid_int = 0
                    if sid and len(sid) == 16:
                        try:
                            sid_int = int(sid, 16)
                        except ValueError:
                            sid_int = 0
                    if sid_int == 0:
                        sid_int = int(uuid.uuid4().hex[:16], 16) or 1
                    sc = OtelSpanContext(
                        trace_id=int(tid, 16),
                        span_id=sid_int,
                        is_remote=True,
                        trace_flags=OtelTraceFlags(OtelTraceFlags.SAMPLED),
                    )
                    parent_ctx = otel_set_span_in_context(OtelNonRecordingSpan(sc))
    except Exception:
        parent_ctx = None

    cm = (
        tracer.start_as_current_span(name, context=parent_ctx)
        if parent_ctx is not None
        else tracer.start_as_current_span(name)
    )
    with cm as span:
        if span is not None and attributes:
            for k, v in attributes.items():
                if v is None:
                    continue
                try:
                    if isinstance(v, (bool, int, float, str)):
                        span.set_attribute(k, v)
                    elif isinstance(v, (list, tuple)):
                        span.set_attribute(k, ",".join(str(x) for x in v))
                    else:
                        span.set_attribute(k, str(v))
                except Exception:
                    pass
        try:
            yield span
        except Exception as exc:
            if span is not None and OtelStatusCode is not None:
                try:
                    span.set_status(OtelStatusCode.ERROR, str(exc)[:256])
                except Exception:
                    pass
            raise


def _is_eval_key(user_api_key_dict: Any) -> bool:
    """True for the short-lived keys of the evaluation runner. Decided by the key alone."""
    return HierarchicalBudgetCallback._extract_auth_phase(user_api_key_dict) == EVAL_AUTH_PHASE


def _is_truthy_bool_flag(raw: Any) -> bool:
    """Parse an explicit boolean marker (`True`, `1`, `'true'`, `'1'`)."""
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, int):
        return raw == 1
    if isinstance(raw, str):
        return raw.strip().lower() in ("true", "1")
    return False


def _is_eval_audit_caller(user_api_key_dict: Any) -> bool:
    """Return True only when verified auth metadata marks the caller as an evaluation key."""
    if _is_eval_key(user_api_key_dict):
        return True
    if user_api_key_dict is None:
        return False
    is_mapping = isinstance(user_api_key_dict, Mapping)
    top_flag = (
        user_api_key_dict.get("is_eval_runner")
        if is_mapping
        else getattr(user_api_key_dict, "is_eval_runner", None)
    )
    if _is_truthy_bool_flag(top_flag):
        return True
    meta = (
        user_api_key_dict.get("metadata")
        if is_mapping
        else getattr(user_api_key_dict, "metadata", None)
    )
    if isinstance(meta, Mapping):
        return _is_truthy_bool_flag(meta.get("is_eval_runner")) or _is_truthy_bool_flag(
            meta.get("is_eval")
        )
    return False


def _collect_incoming_audit_headers(data: Any) -> Dict[str, str]:
    """Read incoming HTTP headers for internal audit markers, ignoring `extra_headers`.

    When `proxy_server_request.headers` is populated, use only those headers so request-body
    metadata cannot override or inject fields alongside a trusted caller's headers.
    """
    if not isinstance(data, dict):
        return {}
    proxy_req = data.get("proxy_server_request")
    if isinstance(proxy_req, dict):
        proxy_headers = proxy_req.get("headers")
        if isinstance(proxy_headers, Mapping) and proxy_headers:
            return {
                str(k).lower(): str(v)
                for k, v in proxy_headers.items()
                if v is not None
            }
    headers: Dict[str, str] = {}
    lp = data.get("litellm_params")
    sources: List[Any] = []
    if isinstance(lp, dict):
        for md_key in ("litellm_metadata", "metadata"):
            md = lp.get(md_key)
            if isinstance(md, dict):
                sources.append(md.get("headers"))
    for md_key in ("litellm_metadata", "metadata"):
        md = data.get(md_key)
        if isinstance(md, dict):
            sources.append(md.get("headers"))
    for src in sources:
        if isinstance(src, Mapping):
            for k, v in src.items():
                if v is not None:
                    headers[str(k).lower()] = str(v)
    return headers


def _strip_internal_audit_extra_headers(data: Any) -> None:
    """Prevent internal relay secret, audit-marker, and blocked Vertex routing headers from leaking upstream."""
    if not isinstance(data, dict):
        return
    top_extra = data.get("extra_headers")
    if isinstance(top_extra, dict):
        for key in list(top_extra.keys()):
            if str(key).strip().lower() in _BLOCKED_VERTEX_ROUTING_HEADERS:
                top_extra.pop(key, None)
    containers: List[Dict[str, Any]] = [data]
    lp = data.get("litellm_params")
    if isinstance(lp, dict):
        containers.append(lp)
    for container in containers:
        extra = container.get("extra_headers")
        if not isinstance(extra, dict):
            continue
        for key in list(extra.keys()):
            if str(key).strip().lower() in _INTERNAL_AUDIT_HEADERS:
                extra.pop(key, None)


def _sanitize_audit_actor_email(raw: Any) -> Optional[str]:
    """Validate and normalize an admin actor email from `X-AGY-Audit-Test-Actor`."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    if not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val or len(val) > 254:
        return None
    if any(ch in val for ch in ("\r", "\n", "\0", "\t", " ")):
        return None
    if not _AUDIT_ACTOR_EMAIL_RE.match(val):
        return None
    return val.lower()


def _is_trusted_control_plane_request(
    headers: Mapping[str, str],
    user_api_key_dict: Any = None,
) -> bool:
    """Return True only when authenticated with the master key or `X-AGY-Relay-Secret`."""
    if _is_master_key(user_api_key_dict):
        return True
    expected = HierarchicalBudgetCallback._resolve_local_relay_secret()
    if not expected or re.match(r"(?i)^placeholder[-_]", expected):
        return False
    presented = str(headers.get("x-agy-relay-secret") or "").strip()
    if not presented:
        return False
    return secrets.compare_digest(
        presented.encode("utf-8"),
        expected.encode("utf-8"),
    )


def _resolve_soc_audit_markers(
    data: Any,
    user_api_key_dict: Any = None,
) -> Tuple[bool, bool, Optional[str]]:
    """Return `(is_test, is_eval, test_actor_email)` from verified auth and Control Plane secret."""
    is_eval = _is_eval_audit_caller(user_api_key_dict)
    headers = _collect_incoming_audit_headers(data)
    if _is_truthy_bool_flag(
        headers.get("x-agy-audit-is-test")
    ) and _is_trusted_control_plane_request(headers, user_api_key_dict):
        return True, is_eval, _sanitize_audit_actor_email(
            headers.get("x-agy-audit-test-actor")
        )
    return False, is_eval, None


def _exclusive_output_tokens(
    output_tokens: int,
    thinking_tokens: int,
    usage_format: str,
) -> int:
    """Return non-thinking output tokens for telemetry storage.

    OpenAI-shaped usage (including LiteLLM's Gemini translation) folds reasoning tokens
    into `completion_tokens`/`output_tokens`, matching `_compute_cost_micro_usd`.
    GenAI, Anthropic, and character-estimated counts already keep them separate.
    """
    safe_out = max(0, int(output_tokens or 0))
    safe_think = max(0, int(thinking_tokens or 0))
    if str(usage_format or "genai").strip().lower() == "openai":
        return max(safe_out - safe_think, 0)
    return safe_out


def _total_tokens_for_tpm(
    input_tokens: int,
    output_tokens: int,
    cached_tokens: int,
    thinking_tokens: int,
    cache_creation_tokens: int,
    usage_format: str,
) -> int:
    """Count every token of a call once for the tokens-per-minute limit.

    Only Anthropic reports cache reads and writes next to its input tokens. The other formats
    already count them as input.
    """
    total = (
        input_tokens
        + _exclusive_output_tokens(output_tokens, thinking_tokens, usage_format)
        + thinking_tokens
    )
    if usage_format == "anthropic":
        total += cached_tokens + cache_creation_tokens
    return total


def _is_master_key(user_api_key_dict: Any) -> bool:
    raw = (
        user_api_key_dict.get("api_key")
        if isinstance(user_api_key_dict, dict)
        else getattr(user_api_key_dict, "api_key", None)
    )
    api_key = str(raw or "").strip()
    if not api_key:
        return False
    # LiteLLM replaces the master key with this name; older versions pass its hash.
    if api_key == "litellm_proxy_master_key":
        return True
    master_key = (os.getenv("LITELLM_MASTER_KEY") or "").strip()
    return bool(master_key) and (
        secrets.compare_digest(api_key.encode("utf-8"), master_key.encode("utf-8"))
        or secrets.compare_digest(
            api_key.encode("utf-8"),
            hashlib.sha256(master_key.encode("utf-8")).hexdigest().encode("utf-8"),
        )
    )


def _extract_client_surface(data: Any, user_api_key_dict: Any = None) -> str:
    """Return the client_surface label for reports.

    Reports leave evaluations and model checks out, so only their own keys and the master key may use
    those labels.
    """
    if _is_eval_key(user_api_key_dict):
        return EVAL_CLIENT_SURFACE
    surface = _claimed_client_surface(data, user_api_key_dict)
    owner = UNREPORTED_CLIENT_SURFACES.get(surface)
    if (
        owner
        and HierarchicalBudgetCallback._extract_auth_phase(user_api_key_dict) != owner
        and not _is_master_key(user_api_key_dict)
    ):
        return "api"
    return surface


def _claimed_client_surface(data: Any, user_api_key_dict: Any = None) -> str:
    """Derive a clean FinOps client_surface label from headers, auth metadata, or User-Agent."""
    lower_headers = _collect_request_headers(data)
    explicit = lower_headers.get("x-agy-client-surface", "").strip().lower()
    if explicit:
        return re.sub(r"[^a-z0-9._-]", "-", explicit)[:48]

    if user_api_key_dict is not None:
        meta = (
            user_api_key_dict.get("metadata")
            if isinstance(user_api_key_dict, dict)
            else getattr(user_api_key_dict, "metadata", None)
        )
        if isinstance(meta, dict):
            auth_surface = str(meta.get("client_surface") or "").strip().lower()
            if auth_surface:
                return re.sub(r"[^a-z0-9._-]", "-", auth_surface)[:48]

    md_surface = str(_lookup_metadata_key(data, "client_surface") or "").strip().lower()
    if md_surface:
        return re.sub(r"[^a-z0-9._-]", "-", md_surface)[:48]

    ua = lower_headers.get("user-agent", "").strip().lower()
    if not ua:
        return "antigravity"
    if "copilot-agent-runtime" in ua:
        return "copilot-cli"
    if "githubcopilot" in ua:
        return "copilot-vscode"
    if "claude-code" in ua or "claude-cli" in ua:
        return "claude-code"
    if "codex_vscode" in ua or "codex-vscode" in ua:
        return "codex-vscode"
    if "codex_cli_rs" in ua or "codex-cli" in ua or "openai-codex" in ua:
        return "codex-cli"
    if "vscode" in ua or "visual studio" in ua:
        return "vscode"
    if "jetbrains" in ua or "intellij" in ua or "acp" in ua or "zed" in ua:
        return "jetbrains-acp"
    if "desktop" in ua or "electron" in ua or "hub" in ua:
        return "desktop"
    if "antigravity" in ua or "agy" in ua or "cli" in ua:
        return "agy-cli"
    if "curl" in ua or "python" in ua or "httpx" in ua or "node" in ua:
        return "api"
    return "antigravity"


def _sanitize_attribution_token(
    raw: Any,
    charset_re: re.Pattern[str],
    max_len: int,
    *,
    strip_slashes: bool = False,
    reject_traversal: bool = False,
) -> Optional[str]:
    """Validate and bound a FinOps attribution header token, rejecting injection/control chars."""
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


def _extract_attribution_headers(
    data: Any,
    client_surface: Optional[str] = None,
    user_api_key_dict: Any = None,
) -> Dict[str, Optional[str]]:
    """Extract sanitized repo, project, workflow, and session attribution headers from request data.

    Reads optional headers case-insensitively from `proxy_server_request.headers` or `metadata.headers`:
      - `X-AGY-Repo` -> `repo_slug` (`[a-zA-Z0-9._/-]{1,128}`)
      - `X-AGY-Project` -> `project_tag` (`[a-zA-Z0-9._:-]{1,64}`)
      - `X-AGY-Workflow` -> `workflow_type` (`interactive_ide|ci_agent|background_subagent|api`)
      - `X-AGY-Conversation-Id` / `X-AGY-Session-Id` -> `conversation_id` (`[a-zA-Z0-9._:-]{1,128}`)
    """
    lower_headers = _collect_request_headers(data)
    repo_slug = _sanitize_attribution_token(
        lower_headers.get("x-agy-repo"),
        _ATTRIBUTION_REPO_CHARSET_RE,
        128,
        strip_slashes=True,
        reject_traversal=True,
    )
    project_tag = _sanitize_attribution_token(
        lower_headers.get("x-agy-project"),
        _ATTRIBUTION_TAG_CHARSET_RE,
        64,
    )

    raw_conv = lower_headers.get("x-agy-conversation-id")
    if raw_conv is None or not str(raw_conv).strip():
        raw_conv = lower_headers.get("x-agy-session-id")
    conversation_id = _sanitize_attribution_token(
        raw_conv,
        _ATTRIBUTION_TAG_CHARSET_RE,
        128,
    )

    eff_surface = (
        str(client_surface).strip().lower()
        if client_surface is not None and str(client_surface).strip()
        else _extract_client_surface(data, user_api_key_dict)
    )
    default_workflow = "ci_agent" if eff_surface == "ci_workload" else "interactive_ide"
    raw_workflow = str(lower_headers.get("x-agy-workflow") or "").strip().lower()
    workflow_type = (
        raw_workflow if raw_workflow in ALLOWED_WORKFLOW_TYPES else default_workflow
    )

    return {
        "repo_slug": repo_slug,
        "project_tag": project_tag,
        "workflow_type": workflow_type,
        "conversation_id": conversation_id,
    }


def _chat_id(data: Any) -> str:
    """The chat this call belongs to. Antigravity names it in every request (`labels.trajectory_id`)."""
    labels = data.get("labels") if isinstance(data, Mapping) else None
    raw = labels.get("trajectory_id") if isinstance(labels, Mapping) else None
    return _sanitize_attribution_token(raw, _ATTRIBUTION_TAG_CHARSET_RE, 128) or ""


def _parse_iso_utc_epoch(raw: Any) -> Optional[float]:
    """Parse an ISO-8601 UTC datetime (or YYYY-MM-DD) into unix epoch seconds."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    s = str(raw).strip()
    if not s:
        return None
    if len(s) == 10 and s[4:5] == "-" and s[7:8] == "-":
        s = f"{s}T00:00:00+00:00"
    elif s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.timestamp()


def _resolve_cache_write_rate(
    model: str,
    pricing_override: Optional[Mapping[str, Any]] = None,
    now_ts: Optional[float] = None,
) -> Optional[float]:
    """Return active cache-write USD/1M rate for `model`, or None when unset or not yet effective."""
    eff_now = float(time.time() if now_ts is None else now_ts)
    if isinstance(pricing_override, Mapping) and "cache_write_usd_per_1m" in pricing_override:
        raw_rate = pricing_override.get("cache_write_usd_per_1m")
        if isinstance(raw_rate, bytes):
            raw_str = raw_rate.decode("utf-8", errors="ignore").strip()
        elif raw_rate is None:
            raw_str = ""
        else:
            raw_str = str(raw_rate).strip()
        if not raw_str:
            return None
        try:
            rate = float(raw_str)
        except ValueError:
            return None
        if not math.isfinite(rate) or rate <= 0:
            return None
        raw_eff = pricing_override.get("cache_write_effective_at")
    else:
        sched = FALLBACK_CACHE_WRITE_SCHEDULE.get(_normalize_model_id(model))
        if sched is None:
            return None
        rate, raw_eff = sched

    if isinstance(raw_eff, bytes):
        eff_str = raw_eff.decode("utf-8", errors="ignore").strip()
    elif raw_eff is None:
        eff_str = ""
    else:
        eff_str = str(raw_eff).strip()
    if eff_str:
        eff_epoch = _parse_iso_utc_epoch(eff_str)
        if eff_epoch is None or eff_now < eff_epoch:
            return None
    return rate


def _has_google_search_tool(data: Any) -> bool:
    """True when `data['tools']` declares a Gemini Google Search grounding tool."""
    if not isinstance(data, Mapping):
        return False
    tools = data.get("tools")
    if not isinstance(tools, list):
        return False
    return any(
        isinstance(tool, Mapping) and any(k in tool for k in _GOOGLE_SEARCH_TOOL_KEYS)
        for tool in tools
    )


def _is_text_inline_mime(mime_type: str) -> bool:
    """True for inlineData MIME types whose decoded UTF-8 text should be scanned by Model Armor."""
    return mime_type.startswith("text/") or mime_type in _MODEL_ARMOR_TEXT_MIME_TYPES


def _decode_inline_text_b64(raw_b64: str) -> str:
    """Safely base64-decode inline text data up to 256 KiB; return empty string on invalid input."""
    compact = "".join(raw_b64.split())
    if not compact:
        return ""
    if len(compact) > _MODEL_ARMOR_INLINE_TEXT_MAX_B64_CHARS:
        compact = compact[: (_MODEL_ARMOR_INLINE_TEXT_MAX_B64_CHARS // 4) * 4]
    if not compact:
        return ""
    # Support standard and URL-safe base64 (protobuf JSON allows '-' and '_').
    if "-" in compact or "_" in compact:
        compact = compact.replace("-", "+").replace("_", "/")
    padded = compact + ("=" * ((-len(compact)) % 4))
    try:
        decoded = base64.b64decode(padded, validate=True)
    except Exception:
        return ""
    if len(decoded) > _MODEL_ARMOR_INLINE_TEXT_MAX_BYTES:
        decoded = decoded[:_MODEL_ARMOR_INLINE_TEXT_MAX_BYTES]
    return decoded.decode("utf-8", errors="replace")


def _extract_web_search_queries(obj: Any) -> List[str]:
    """Extract unique Google Search grounding query strings from a response or stream chunk."""
    if obj is None or obj == "redacted-by-litellm" or isinstance(obj, (str, bytes, bytearray, int, float, bool)):
        return []
    found: List[str] = []
    seen: Set[str] = set()

    def _collect_meta(meta: Any) -> None:
        if meta is None:
            return
        if isinstance(meta, list):
            for entry in meta:
                _collect_meta(entry)
            return
        raw_queries = _safe_field(meta, "webSearchQueries")
        if raw_queries is None:
            raw_queries = _safe_field(meta, "web_search_queries")
        if isinstance(raw_queries, (list, tuple)):
            for q in raw_queries:
                if isinstance(q, str):
                    cleaned = q.strip()
                    if cleaned and cleaned not in seen and len(found) < _WEB_SEARCH_MAX_TRACKED_QUERIES:
                        seen.add(cleaned)
                        found.append(cleaned)

    def _collect_container(node: Any) -> None:
        if node is None or isinstance(node, (str, bytes, bytearray, int, float, bool)):
            return
        for key in ("groundingMetadata", "grounding_metadata", "vertex_ai_grounding_metadata"):
            _collect_meta(_safe_field(node, key))
        psf = _safe_field(node, "provider_specific_fields")
        if psf is not None:
            for key in ("groundingMetadata", "grounding_metadata", "vertex_ai_grounding_metadata"):
                _collect_meta(_safe_field(psf, key))

    if isinstance(obj, list):
        for item in obj:
            for q in _extract_web_search_queries(item):
                if q not in seen and len(found) < _WEB_SEARCH_MAX_TRACKED_QUERIES:
                    seen.add(q)
                    found.append(q)
        return found

    _collect_meta(obj)
    _collect_container(obj)
    hidden = _safe_field(obj, "_hidden_params")
    if hidden is not None:
        _collect_container(hidden)
    candidates = _safe_field(obj, "candidates")
    if isinstance(candidates, list):
        for cand in candidates:
            _collect_container(cand)
    choices = _safe_field(obj, "choices")
    if isinstance(choices, list):
        for choice in choices:
            _collect_container(choice)
            _collect_container(_safe_field(choice, "message"))
            _collect_container(_safe_field(choice, "delta"))
    return found


def _record_web_search_queries(ctx: Optional[Dict[str, Any]], obj: Any) -> None:
    """Merge unique web search grounding queries from `obj` into `ctx` without storing them in BQ/logs."""
    if not isinstance(ctx, dict) or obj is None or obj == "redacted-by-litellm":
        return
    queries = _extract_web_search_queries(obj)
    if not queries:
        return
    tracked = ctx.get("_web_search_queries")
    if not isinstance(tracked, list):
        tracked = []
        ctx["_web_search_queries"] = tracked
    existing = set(tracked)
    for q in queries:
        if q not in existing and len(tracked) < _WEB_SEARCH_MAX_TRACKED_QUERIES:
            existing.add(q)
            tracked.append(q)


def _extract_client_version(data: Any) -> Optional[str]:
    """Extract sanitized `X-AGY-Client-Version` (`[a-zA-Z0-9._+-]{1,48}`) from request headers."""
    lower_headers = _collect_request_headers(data)
    return _sanitize_attribution_token(
        lower_headers.get("x-agy-client-version"),
        _CLIENT_VERSION_CHARSET_RE,
        48,
    )


def _extract_programming_language(data: Any) -> Optional[str]:
    """Extract sanitized `X-AGY-Programming-Language` (`[a-z0-9._+-]{1,48}`) from request headers."""
    lower_headers = _collect_request_headers(data)
    raw = lower_headers.get("x-agy-programming-language")
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    if isinstance(raw, str):
        raw = raw.strip().lower()
    return _sanitize_attribution_token(
        raw,
        _PROGRAMMING_LANGUAGE_CHARSET_RE,
        48,
    )


def _parse_billing_cycle_start_day(raw: Any) -> int:
    """Parse `billing_cycle_start_day` from `agy:ops:settings` (integer 1..28, default 1)."""
    if raw is None or isinstance(raw, bool):
        return 1
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    s = str(raw).strip()
    if not s:
        return 1
    try:
        val = int(float(s))
    except (TypeError, ValueError):
        return 1
    return val if 1 <= val <= 28 else 1


def _resolve_effective_billing_cycle_start_day(
    ops_cfg: Optional[Mapping[str, Any]],
    now_utc: dt.datetime,
) -> int:
    """Resolve active billing start day, activating a pending switch when `now_utc >= effective_at`."""
    if not isinstance(ops_cfg, Mapping):
        return 1
    current_day = _parse_billing_cycle_start_day(ops_cfg.get("billing_cycle_start_day"))
    raw_pending = ops_cfg.get("pending_billing_cycle_start_day")
    raw_effective = ops_cfg.get("pending_billing_cycle_effective_at")
    if isinstance(raw_pending, bytes):
        raw_pending = raw_pending.decode("utf-8", errors="replace")
    if isinstance(raw_effective, bytes):
        raw_effective = raw_effective.decode("utf-8", errors="replace")
    if raw_pending is None or isinstance(raw_pending, bool) or not str(raw_pending).strip():
        return current_day
    if raw_effective is None or isinstance(raw_effective, bool) or not str(raw_effective).strip():
        return current_day
    try:
        pending_day = int(float(str(raw_pending).strip()))
    except (TypeError, ValueError):
        return current_day
    if not (1 <= pending_day <= 28):
        return current_day
    eff_epoch = _parse_cohort_expiry_epoch(raw_effective)
    if eff_epoch is None:
        return current_day
    now_epoch = (
        now_utc.replace(tzinfo=dt.timezone.utc).timestamp()
        if now_utc.tzinfo is None
        else now_utc.astimezone(dt.timezone.utc).timestamp()
    )
    return pending_day if now_epoch >= eff_epoch else current_day


def _current_period_keys(
    now_utc: dt.datetime,
    org_tz: Optional[dt.tzinfo] = None,
    billing_cycle_start_day: int = 1,
) -> Tuple[str, str]:
    """Compute `(day_key, billing_month_key)` in `org_tz` honoring custom `billing_cycle_start_day` (1..28).

    When `billing_cycle_start_day == 1`, `billing_month_key` is identical to calendar `YYYY-MM`.
    When `billing_cycle_start_day > 1`, days `< billing_cycle_start_day` belong to the previous
    billing cycle (rolling back from January to December of the prior year), and `-d{day}`
    (unpadded, e.g. `2026-12-d15`) is appended so mid-month schedule changes never collide with
    the old counter.
    """
    local_dt = now_utc.astimezone(org_tz) if org_tz is not None else now_utc
    day_key = local_dt.strftime("%Y-%m-%d")
    start_day = _parse_billing_cycle_start_day(billing_cycle_start_day)
    cycle_year = local_dt.year
    cycle_month = local_dt.month
    if start_day > 1 and local_dt.day < start_day:
        if cycle_month == 1:
            cycle_year -= 1
            cycle_month = 12
        else:
            cycle_month -= 1
    month_key = f"{cycle_year:04d}-{cycle_month:02d}"
    if start_day != 1:
        month_key = f"{month_key}-d{start_day}"
    return day_key, month_key


def _next_budget_reset(
    triggered_scope: str,
    now_utc: dt.datetime,
    org_tz: Optional[dt.tzinfo] = None,
    billing_cycle_start_day: int = 1,
) -> dt.datetime:
    """Return when the budget of a scope starts over: 00:00 in `org_tz` on the next day, or on the
    next billing cycle start day for the monthly scopes."""
    tz = org_tz if org_tz is not None else dt.timezone.utc
    local_dt = now_utc.astimezone(tz)
    if triggered_scope == "user_daily":
        next_day = local_dt.date() + dt.timedelta(days=1)
        return dt.datetime(next_day.year, next_day.month, next_day.day, 0, 0, 0, tzinfo=tz)
    start_day = _parse_billing_cycle_start_day(billing_cycle_start_day)
    if start_day > 1 and local_dt.day < start_day:
        next_year = local_dt.year
        next_month = local_dt.month
    else:
        if local_dt.month == 12:
            next_year = local_dt.year + 1
            next_month = 1
        else:
            next_year = local_dt.year
            next_month = local_dt.month + 1
    return dt.datetime(next_year, next_month, start_day, 0, 0, 0, tzinfo=tz)


def _seconds_until_budget_reset(
    triggered_scope: str,
    now_utc: dt.datetime,
    org_tz: Optional[dt.tzinfo] = None,
    billing_cycle_start_day: int = 1,
) -> int:
    """Compute seconds until `_next_budget_reset` (min 60s)."""
    next_reset = _next_budget_reset(triggered_scope, now_utc, org_tz, billing_cycle_start_day)
    delta_sec = int(
        (
            next_reset.astimezone(dt.timezone.utc)
            - now_utc.astimezone(dt.timezone.utc)
        ).total_seconds()
    )
    return max(60, delta_sec)


def _seconds_until_month_reset(
    now_utc: dt.datetime,
    org_tz: Optional[dt.tzinfo] = None,
    billing_cycle_start_day: int = 1,
) -> int:
    """Compute seconds until the next billing cycle start day at 00:00:00 in `org_tz` (min 60s)."""
    return _seconds_until_budget_reset("org_monthly", now_utc, org_tz, billing_cycle_start_day)


def _describe_used_up_budget(
    triggered_scope: str,
    spend_usd: Optional[float],
    limit_usd: Optional[float],
    next_reset: dt.datetime,
    team_name: Optional[str] = None,
) -> str:
    """Tell a developer in plain words which budget stopped the request and when it starts over."""
    who_has, its, whose, period = BUDGET_SCOPE_WORDS.get(
        triggered_scope, BUDGET_SCOPE_WORDS["user_monthly"]
    )
    clean_team = str(team_name or "").strip()
    if triggered_scope == "team_monthly" and clean_team:
        if limit_usd is not None and limit_usd <= 0:
            return f"The {clean_team} budget for {period} is $0."
        if limit_usd is not None:
            used = f"The {clean_team} budget of ${limit_usd:,.2f} for {period} is used up."
        else:
            used = f"The {clean_team} budget for {period} is used up."
        zone = str(next_reset.tzinfo).replace("_", " ")
        zone_label = zone if zone == "UTC" else f"{zone} time"
        return f"{used} It resets on {next_reset:%B} {next_reset.day} at 00:00 ({zone_label})."
    if limit_usd is not None and limit_usd <= 0:
        return f"{whose} budget for {period} is $0."
    if spend_usd is None or limit_usd is None:
        used = f"{who_has} used {its} budget for {period}."
    elif spend_usd < limit_usd:
        used = (
            f"{who_has} used ${spend_usd:,.2f} of {its} ${limit_usd:,.2f} budget for {period}, "
            "and there is not enough left for this request."
        )
    else:
        used = f"{who_has} used {its} ${limit_usd:,.2f} budget for {period}."
    zone = str(next_reset.tzinfo).replace("_", " ")
    zone_label = zone if zone == "UTC" else f"{zone} time"
    return f"{used} It resets on {next_reset:%B} {next_reset.day} at 00:00 ({zone_label})."


def _safe_field(obj: Any, key: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _set_field(obj: Any, key: str, value: Any) -> None:
    if isinstance(obj, dict):
        obj[key] = value
    else:
        setattr(obj, key, value)


def _can_set_field(obj: Any, key: str) -> bool:
    if isinstance(obj, dict):
        return True
    attr = getattr(type(obj), key, None)
    if isinstance(attr, property) and attr.fset is None:
        return False
    return True


def _safe_int(val: Any) -> int:
    try:
        return int(val or 0)
    except (TypeError, ValueError):
        return 0


def _safe_int_default(val: Any, default: int) -> int:
    if val is None or val == "":
        return default
    try:
        return int(float(val))
    except (TypeError, ValueError):
        return default


def _safe_float(val: Any, default: float) -> float:
    if val is None or val == "":
        return default
    try:
        parsed = float(val)
        return parsed if parsed == parsed else default
    except (TypeError, ValueError):
        return default


def _is_safe_webhook_url(raw_url: str) -> bool:
    """SSRF guard for Slack/Teams alert webhooks: allows HTTPS public hosts only."""
    if not raw_url or not isinstance(raw_url, str):
        return False
    url = raw_url.strip()
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme.lower() != "https":
        return False
    if parsed.username or parsed.password:
        return False
    host = (parsed.hostname or "").strip().lower().strip("[]")
    if not host:
        return False
    if (
        host in ("localhost", "metadata", "metadata.google.internal")
        or host.endswith(".internal")
        or host.endswith(".local")
        or host.endswith(".localhost")
    ):
        return False
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        # Must be a multi-label public domain name (reject single-label internal names like "redis")
        return "." in host
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NETWORK:
        return False
    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    ):
        return False
    return True


def _json_string_content_bytes(s: str) -> int:
    """Return the UTF-8 byte length of `s` inside a JSON string literal (excluding outer quotes)."""
    if s.isascii():
        extra = sum(s.count(ch) for ch in _JSON_SHORT_ESCAPE_CHARS)
        if _JSON_UNICODE_ESCAPE_ASCII_RE.search(s) is not None:
            extra += 5 * sum(s.count(ch) for ch in _JSON_UNICODE_ESCAPE_ASCII_CHARS)
        return len(s) + extra
    return max(0, len(json.dumps(s, ensure_ascii=False).encode("utf-8", errors="ignore")) - 2)


def _approx_base64_decoded_bytes(b64_data: str) -> int:
    """Estimate decoded byte count of a base64 string without allocating a full decoded copy."""
    length = len(b64_data)
    if length == 0:
        return 0
    padding = 2 if b64_data.endswith("==") else (1 if b64_data.endswith("=") else 0)
    return max(0, (length * 3) // 4 - padding)


def _approx_base64_decoded_bytes_ignoring_ws(b64_data: str) -> Tuple[int, bool]:
    """Return `(approx_decoded_bytes, has_whitespace)` without copying large strings."""
    has_ws = "\n" in b64_data or "\r" in b64_data or " " in b64_data or "\t" in b64_data
    if not has_ws:
        return _approx_base64_decoded_bytes(b64_data), False
    ws_count = (
        b64_data.count("\n")
        + b64_data.count("\r")
        + b64_data.count(" ")
        + b64_data.count("\t")
    )
    non_ws = max(0, len(b64_data) - ws_count)
    if non_ws == 0:
        return 0, True
    tail = b64_data[max(0, len(b64_data) - 64) :].rstrip(" \t\r\n")
    padding = 2 if tail.endswith("==") else (1 if tail.endswith("=") else 0)
    return max(0, (non_ws * 3) // 4 - padding), True


def _estimate_pdf_pages_from_base64(
    b64_data: str,
    decode_budget: Optional[List[int]] = None,
) -> int:
    """Estimate PDF page count by decoding up to 8 MB per PDF (16 MB/request) and counting `/Type /Page` markers."""
    remaining = (
        max(0, int(decode_budget[0]))
        if decode_budget is not None
        else _PDF_DECODE_MAX_BYTES
    )
    allowed_bytes = min(_PDF_DECODE_MAX_BYTES, remaining)
    approx_raw, has_ws = _approx_base64_decoded_bytes_ignoring_ws(b64_data)
    if allowed_bytes <= 0 or approx_raw > allowed_bytes:
        return max(1, min(_PDF_PAGE_CAP, approx_raw // 65_536))
    allowed_b64_chars = (allowed_bytes * 4) // 3 + 16
    if len(b64_data) > allowed_b64_chars * 2:
        return max(1, min(_PDF_PAGE_CAP, approx_raw // 65_536))
    compact = re.sub(r"\s+", "", b64_data) if has_ws else b64_data
    if has_ws:
        approx_raw = _approx_base64_decoded_bytes(compact)
        if approx_raw > allowed_bytes:
            return max(1, min(_PDF_PAGE_CAP, approx_raw // 65_536))
    if decode_budget is not None:
        decode_budget[0] = max(0, remaining - approx_raw)
    try:
        raw = base64.b64decode(compact, validate=False)
    except Exception:
        return max(1, min(_PDF_PAGE_CAP, approx_raw // 65_536))
    if decode_budget is not None and len(raw) > approx_raw:
        decode_budget[0] = max(0, decode_budget[0] - (len(raw) - approx_raw))
    if len(raw) <= allowed_bytes:
        pages = len(_PDF_PAGE_MARKER_RE.findall(raw))
        if pages > 0:
            return max(1, min(_PDF_PAGE_CAP, pages))
    return max(1, min(_PDF_PAGE_CAP, len(raw) // 65_536))


def _parse_base64_data_uri(uri: str) -> Optional[Tuple[str, str]]:
    """Parse `data:[mime][;...];base64,<payload>` into `(mime_lower, b64_payload)`."""
    comma = uri.find(",", 5, 256)
    if comma < 0:
        return None
    header = uri[5:comma].strip()
    if not header.lower().endswith(";base64"):
        return None
    mime = header[:-7].split(";", 1)[0].strip().lower()
    payload = uri[comma + 1 :]
    if not payload:
        return None
    return mime, payload


def _classify_base64_media(
    b64_part: str,
    mime: str,
    *,
    default_kind: str,
    json_escaped: bool = True,
    pdf_decode_budget: Optional[List[int]] = None,
) -> Tuple[int, int]:
    """Return `(stripped_bytes, est_media_tokens)` for a base64 attachment, or `(0, 0)` for text."""
    clean_mime = mime.split(";", 1)[0].strip().lower() if mime else ""
    if clean_mime.startswith("text/") or clean_mime == "application/json":
        return 0, 0
    s_bytes = (
        _json_string_content_bytes(b64_part)
        if json_escaped
        else len(b64_part.encode("utf-8", errors="ignore"))
    )
    if clean_mime.startswith("image/") or (not clean_mime and default_kind == "image"):
        return s_bytes, IMAGE_EST_TOKENS
    if clean_mime == "application/pdf" or (not clean_mime and default_kind == "document"):
        return s_bytes, PDF_EST_TOKENS_PER_PAGE * _estimate_pdf_pages_from_base64(
            b64_part, decode_budget=pdf_decode_budget
        )
    if clean_mime.startswith("audio/") or (not clean_mime and default_kind == "audio"):
        raw_bytes = _approx_base64_decoded_bytes(b64_part)
        return s_bytes, max(32, min(32_768, raw_bytes // 512))
    if clean_mime.startswith("video/") or clean_mime == "application/octet-stream":
        raw_bytes = _approx_base64_decoded_bytes(b64_part)
        return s_bytes, max(256, min(32_768, raw_bytes // 1024))
    return 0, 0


def _mime_from_filename(filename: str) -> str:
    lower = filename.strip().lower()
    if lower.endswith(".pdf"):
        return "application/pdf"
    if lower.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff")):
        return "image/png"
    if lower.endswith((".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac", ".opus")):
        return "audio/mpeg"
    if lower.endswith((".mp4", ".webm", ".mov", ".avi", ".mkv")):
        return "video/mp4"
    return ""


def _scan_multimodal_media(obj: Any) -> Tuple[int, int]:
    """Iteratively traverse `obj` for inline media across Gemini, OpenAI, and Claude payloads.

    Returns `(stripped_json_bytes, est_media_tokens)` so callers can remove raw base64 payloads
    from plain-text byte estimates and add fixed multimodal token weights instead.
    """
    if not isinstance(obj, (dict, list)):
        return 0, 0
    stripped = 0
    media_tokens = 0
    pdf_decode_budget: List[int] = [_PDF_DECODE_MAX_REQUEST_BYTES]
    stack: List[Tuple[Any, int]] = [(obj, 0)]
    while stack:
        node, depth = stack.pop()
        if depth > 64:
            continue
        if isinstance(node, list):
            for item in node:
                if isinstance(item, (dict, list)):
                    stack.append((item, depth + 1))
            continue
        if not isinstance(node, dict):
            continue
        node_type = str(node.get("type") or "").strip().lower()

        # 1. Claude / Anthropic: {"type": "image"|"document", "source": {"type": "base64", ...}}
        if node_type in ("image", "document"):
            src = node.get("source")
            if isinstance(src, dict) and str(src.get("type") or "").strip().lower() == "base64":
                raw_b64 = src.get("data")
                mime = str(src.get("media_type") or "").strip().lower()
                if isinstance(raw_b64, str) and raw_b64:
                    s_bytes, tok = _classify_base64_media(
                        raw_b64, mime, default_kind=node_type, pdf_decode_budget=pdf_decode_budget
                    )
                    if s_bytes > 0 or tok > 0:
                        stripped += s_bytes
                        media_tokens += tok
                        for k, v in node.items():
                            if k != "source" and isinstance(v, (dict, list)):
                                stack.append((v, depth + 1))
                        continue

        # 2. OpenAI: {"type": "image_url"|"input_image", "image_url": {"url": "data:..."} | "data:..."}
        if node_type in ("image_url", "input_image") or (not node_type and "image_url" in node):
            img_val = node.get("image_url")
            url_str = img_val.get("url") if isinstance(img_val, dict) else img_val
            if isinstance(url_str, str) and url_str.startswith("data:"):
                parsed_uri = _parse_base64_data_uri(url_str)
                if parsed_uri is not None:
                    mime, b64_part = parsed_uri
                    s_bytes, tok = _classify_base64_media(
                        b64_part, mime, default_kind="image", pdf_decode_budget=pdf_decode_budget
                    )
                    if s_bytes > 0 or tok > 0:
                        stripped += s_bytes
                        media_tokens += tok
                        for k, v in node.items():
                            if k != "image_url" and isinstance(v, (dict, list)):
                                stack.append((v, depth + 1))
                        continue

        # 3. OpenAI: {"type": "input_audio", "input_audio": {"data": "<b64>", "format": "wav"}}
        if node_type == "input_audio":
            audio_obj = node.get("input_audio")
            raw_b64 = audio_obj.get("data") if isinstance(audio_obj, dict) else None
            if isinstance(raw_b64, str) and raw_b64:
                s_bytes, tok = _classify_base64_media(
                    raw_b64, "audio/mpeg", default_kind="audio", pdf_decode_budget=pdf_decode_budget
                )
                stripped += s_bytes
                media_tokens += tok
                for k, v in node.items():
                    if k != "input_audio" and isinstance(v, (dict, list)):
                        stack.append((v, depth + 1))
                continue

        # 4. OpenAI: {"type": "file", "file": {"file_data": ..., "filename": ...}} or input_file
        if node_type in ("file", "input_file"):
            file_obj = node.get("file") if node_type == "file" else node
            fd = file_obj.get("file_data") if isinstance(file_obj, dict) else None
            if isinstance(fd, str) and fd:
                assert isinstance(file_obj, dict)
                fname = str(file_obj.get("filename") or "")
                mime = str(file_obj.get("mime_type") or file_obj.get("mimeType") or "").strip().lower()
                b64_part = fd
                if fd.startswith("data:"):
                    parsed_uri = _parse_base64_data_uri(fd)
                    if parsed_uri is not None:
                        mime = parsed_uri[0] or mime
                        b64_part = parsed_uri[1]
                if not mime and fname:
                    mime = _mime_from_filename(fname)
                s_bytes, tok = _classify_base64_media(
                    b64_part, mime, default_kind="file", pdf_decode_budget=pdf_decode_budget
                )
                if s_bytes > 0 or tok > 0:
                    stripped += s_bytes
                    media_tokens += tok
                    for k, v in node.items():
                        if k not in ("file", "file_data") and isinstance(v, (dict, list)):
                            stack.append((v, depth + 1))
                    continue

        # 5. Gemini: {"inlineData"|"inline_data": {"mimeType"|"mime_type": ..., "data": "<b64>"}}
        #    (Also catches attachments nested inside functionResponse.parts / function_response.parts.)
        inline_key: Optional[str] = None
        if isinstance(node.get("inlineData"), dict):
            inline_key = "inlineData"
        elif isinstance(node.get("inline_data"), dict):
            inline_key = "inline_data"
        if inline_key is not None:
            inner = node[inline_key]
            raw_b64 = inner.get("data")
            mime = str(inner.get("mimeType") or inner.get("mime_type") or "").strip().lower()
            if isinstance(raw_b64, str) and raw_b64:
                b64_part = raw_b64
                if raw_b64.startswith("data:"):
                    parsed_uri = _parse_base64_data_uri(raw_b64)
                    if parsed_uri is not None:
                        mime = parsed_uri[0] or mime
                        b64_part = parsed_uri[1]
                s_bytes, tok = _classify_base64_media(
                    b64_part, mime, default_kind="file", pdf_decode_budget=pdf_decode_budget
                )
                if s_bytes > 0 or tok > 0:
                    stripped += s_bytes
                    media_tokens += tok
                    for k, v in node.items():
                        if k != inline_key and isinstance(v, (dict, list)):
                            stack.append((v, depth + 1))
                    continue

        for v in node.values():
            if isinstance(v, (dict, list)):
                stack.append((v, depth + 1))
    return stripped, media_tokens


def _measure_json_text_and_media(obj: Any) -> Tuple[int, int, int]:
    """Return `(raw_utf8_bytes, stripped_media_bytes, est_media_tokens)` without retaining content."""
    if obj is None:
        return 0, 0, 0
    if isinstance(obj, str):
        nbytes = len(obj.encode("utf-8", errors="ignore"))
        if obj.startswith("data:"):
            parsed_uri = _parse_base64_data_uri(obj)
            if parsed_uri is not None:
                mime, b64_part = parsed_uri
                s_bytes, media_tok = _classify_base64_media(
                    b64_part, mime, default_kind="file", json_escaped=False
                )
                return nbytes, s_bytes, media_tok
        return nbytes, 0, 0
    try:
        nbytes = len(json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8", errors="ignore"))
    except Exception:
        nbytes = len(str(obj).encode("utf-8", errors="ignore"))
        return nbytes, 0, 0
    stripped, media_tok = _scan_multimodal_media(obj)
    return nbytes, stripped, media_tok


def _estimate_json_bytes_and_tokens(obj: Any) -> Tuple[int, int]:
    """Estimate UTF-8 byte size and multimodal-aware token count without retaining content."""
    nbytes, stripped, media_tok = _measure_json_text_and_media(obj)
    text_bytes = max(0, nbytes - stripped)
    text_tokens = ((text_bytes + 3) // 4) if text_bytes > 0 else 0
    return nbytes, text_tokens + media_tok


def _classify_wire_tool(tool_name: Any, step_type: Optional[str] = None) -> Tuple[str, str, Optional[str]]:
    """Sanitize and classify a wire tool name using shared otel_ingest taxonomy."""
    if _otel_ingest is not None:
        clean = _otel_ingest.sanitize_tool_name(tool_name)
        cat, mcp_srv = _otel_ingest.classify_tool_name(clean, step_type)
        return clean, cat, mcp_srv
    clean = re.sub(r"[\x00-\x1f\x7f\s]+", "_", str(tool_name or "").strip())[:128]
    return clean, "other", None


def _normalize_tool_call_id(raw_id: Any) -> Optional[str]:
    """Strip Gemini/Vertex `__thought__<sig>` suffixes so Layer 1 wire IDs match Layer 2 OTLP IDs."""
    s = str(raw_id or "").strip()
    if not s:
        return None
    if "__thought__" in s:
        s = s.split("__thought__", 1)[0].strip()
    return s[:128] or None


def extract_tool_declarations(data: Any) -> List[Dict[str, Any]]:
    """Extract normalized tool declarations `(tool_name, tool_category, mcp_server)` from request `tools`."""
    declared: List[Dict[str, Any]] = []
    if not isinstance(data, dict):
        return declared
    tools = data.get("tools")
    if not isinstance(tools, list) or not tools:
        return declared

    def _normalize_server(raw_srv: Any) -> Optional[str]:
        s = str(raw_srv or "").strip().lower()
        if not s:
            return None
        cleaned = re.sub(r"[^a-z0-9._-]", "-", s)[:64]
        return cleaned or None

    for entry in tools:
        if not isinstance(entry, dict):
            continue
        entry_srv = _normalize_server(entry.get("mcp_server") or entry.get("server_label"))
        fn_decls = entry.get("functionDeclarations") or entry.get("function_declarations")
        if isinstance(fn_decls, list):
            for fd in fn_decls:
                if not isinstance(fd, dict):
                    continue
                raw_name = fd.get("name")
                clean, cat, mcp_srv = _classify_wire_tool(raw_name)
                explicit_srv = _normalize_server(fd.get("mcp_server") or fd.get("server_label")) or entry_srv
                if explicit_srv and not mcp_srv:
                    mcp_srv = explicit_srv
                    cat = "mcp"
                declared.append({
                    "tool_name": clean,
                    "tool_category": cat,
                    "mcp_server": mcp_srv,
                })
            continue
        fn_obj = entry.get("function")
        if isinstance(fn_obj, dict):
            raw_name = fn_obj.get("name")
            clean, cat, mcp_srv = _classify_wire_tool(raw_name)
            explicit_srv = (
                _normalize_server(fn_obj.get("mcp_server") or fn_obj.get("server_label"))
                or entry_srv
            )
            if explicit_srv and not mcp_srv:
                mcp_srv = explicit_srv
                cat = "mcp"
            declared.append({
                "tool_name": clean,
                "tool_category": cat,
                "mcp_server": mcp_srv,
            })
            continue
        if str(entry.get("type") or "").strip().lower() == "mcp" and entry_srv:
            raw_name = entry.get("name") or f"mcp:{entry_srv}"
            clean, _, _ = _classify_wire_tool(raw_name)
            declared.append({
                "tool_name": clean or f"mcp:{entry_srv}",
                "tool_category": "mcp",
                "mcp_server": entry_srv,
            })
            continue
        if entry.get("name"):
            clean, cat, mcp_srv = _classify_wire_tool(entry.get("name"))
            if entry_srv and not mcp_srv:
                mcp_srv = entry_srv
                cat = "mcp"
            declared.append({
                "tool_name": clean,
                "tool_category": cat,
                "mcp_server": mcp_srv,
            })
    return declared


def _resolve_declared_mcp_server(
    tool_name: str,
    cat: str,
    mcp_srv: Optional[str],
    declared_mcp_servers: Optional[Mapping[str, str]],
) -> Tuple[str, Optional[str]]:
    """Enrich a tool classification using explicit per-request declared `{tool_name -> mcp_server}`."""
    if mcp_srv or not declared_mcp_servers or not tool_name:
        return cat, mcp_srv
    mapped = declared_mcp_servers.get(tool_name)
    if not mapped:
        low = tool_name.lower()
        for k, v in declared_mcp_servers.items():
            if k.lower() == low:
                mapped = v
                break
    if mapped:
        return "mcp", str(mapped)
    return cat, mcp_srv


def _extract_request_tool_metadata(data: Any) -> Dict[str, Any]:
    """Extract metadata-only tool declarations & trailing tool results from an LLM request.

    Never retains prompts, tool arguments, file contents, or tool stdout/stderr.
    """
    out: Dict[str, Any] = {
        "declared_tool_count": 0,
        "declared_mcp_tool_count": 0,
        "tool_schema_est_tokens": 0,
        "declared_tools": [],
        "declared_mcp_servers": {},
        "tool_results": [],
    }
    if not isinstance(data, dict):
        return out

    # 1. Declared tool inventory & schema token tax
    declared_mcp_servers: Dict[str, str] = {}
    tools = data.get("tools")
    if isinstance(tools, list) and tools:
        _, schema_tokens = _estimate_json_bytes_and_tokens(tools)
        out["tool_schema_est_tokens"] = schema_tokens
        declared_tools = extract_tool_declarations(data)
        out["declared_tools"] = declared_tools
        out["declared_tool_count"] = len(declared_tools)
        out["declared_mcp_tool_count"] = sum(
            1 for item in declared_tools if item.get("tool_category") == "mcp"
        )
        for item in declared_tools:
            tname = str(item.get("tool_name") or "").strip()
            msrv = item.get("mcp_server")
            if tname and msrv:
                declared_mcp_servers[tname] = str(msrv)
        out["declared_mcp_servers"] = declared_mcp_servers

    # 2. Trailing GenAI functionResponse parts (ONLY turns after the last model/assistant turn)
    tool_results: List[Dict[str, Any]] = []
    contents = data.get("contents")
    if isinstance(contents, list) and contents:
        trailing_turns: List[Dict[str, Any]] = []
        prev_model_turn: Optional[Dict[str, Any]] = None
        for turn in reversed(contents):
            if not isinstance(turn, dict):
                continue
            role = str(turn.get("role") or "").strip().lower()
            if role in ("model", "assistant"):
                prev_model_turn = turn
                break
            trailing_turns.append(turn)
        prev_call_ids_by_name: Dict[str, List[str]] = {}
        if prev_model_turn is not None:
            for p in prev_model_turn.get("parts") or []:
                if not isinstance(p, dict):
                    continue
                fc = p.get("functionCall") or p.get("function_call")
                if not isinstance(fc, dict):
                    continue
                fc_name, _, _ = _classify_wire_tool(fc.get("name"))
                fc_id = _normalize_tool_call_id(fc.get("id"))
                if fc_name and fc_id:
                    prev_call_ids_by_name.setdefault(fc_name, []).append(fc_id)
        for turn in reversed(trailing_turns):
            for part in turn.get("parts") or []:
                if not isinstance(part, dict):
                    continue
                fr = part.get("functionResponse") or part.get("function_response")
                if not isinstance(fr, dict):
                    continue
                name, cat, mcp_srv = _classify_wire_tool(fr.get("name"))
                if not name:
                    continue
                cat, mcp_srv = _resolve_declared_mcp_server(name, cat, mcp_srv, declared_mcp_servers)
                resp_payload = fr.get("response")
                res_bytes, res_tokens = _estimate_json_bytes_and_tokens(resp_payload)
                is_err = False
                if isinstance(resp_payload, dict):
                    err_val = resp_payload.get("error")
                    status_val = str(resp_payload.get("status") or "").strip().lower()
                    is_err = bool(
                        (err_val not in (None, False, "", 0))
                        or resp_payload.get("is_error") is True
                        or resp_payload.get("isError") is True
                        or status_val in ("error", "failed", "denied")
                    )
                resolved_call_id = _normalize_tool_call_id(fr.get("id"))
                if not resolved_call_id:
                    queue = prev_call_ids_by_name.get(name)
                    if queue:
                        resolved_call_id = queue.pop(0)
                tool_results.append({
                    "tool_name": name,
                    "tool_category": cat,
                    "mcp_server": mcp_srv,
                    "tool_call_id": resolved_call_id,
                    "result_bytes": res_bytes,
                    "result_est_tokens": res_tokens,
                    "is_error": is_err,
                })

    # 3. Trailing OpenAI role="tool" & Anthropic `tool_result` blocks (ONLY messages after the last assistant message)
    messages = data.get("messages")
    if isinstance(messages, list) and messages:
        last_assistant_idx = -1
        for idx, msg in enumerate(messages):
            if isinstance(msg, dict) and str(msg.get("role") or "").strip().lower() == "assistant":
                last_assistant_idx = idx

        # Build lookback map {tool_call_id -> tool_name} from preceding assistant tool_calls / tool_use blocks
        id_to_tool_name: Dict[str, str] = {}
        if last_assistant_idx >= 0:
            for msg in messages[: last_assistant_idx + 1]:
                if not isinstance(msg, dict):
                    continue
                if str(msg.get("role") or "").strip().lower() != "assistant":
                    continue
                tcs = msg.get("tool_calls")
                if isinstance(tcs, list):
                    for tc in tcs:
                        if not isinstance(tc, dict):
                            continue
                        tc_id = _normalize_tool_call_id(tc.get("id"))
                        fn = tc.get("function")
                        fn_name = fn.get("name") if isinstance(fn, dict) else tc.get("name")
                        if tc_id and fn_name:
                            id_to_tool_name[tc_id] = str(fn_name)
                msg_content = msg.get("content")
                if isinstance(msg_content, list):
                    for blk in msg_content:
                        if not isinstance(blk, dict):
                            continue
                        if str(blk.get("type") or "").strip().lower() == "tool_use":
                            tu_id = _normalize_tool_call_id(blk.get("id"))
                            tu_name = blk.get("name")
                            if tu_id and tu_name:
                                id_to_tool_name[tu_id] = str(tu_name)

        trailing_msgs = messages[last_assistant_idx + 1 :] if last_assistant_idx >= 0 else messages
        for msg in trailing_msgs:
            if not isinstance(msg, dict):
                continue
            role = str(msg.get("role") or "").strip().lower()
            if role == "tool":
                call_id = _normalize_tool_call_id(msg.get("tool_call_id"))
                raw_name = msg.get("name")
                if not raw_name or not str(raw_name).strip():
                    raw_name = id_to_tool_name.get(call_id) if call_id else None
                name, cat, mcp_srv = _classify_wire_tool(raw_name or "tool")
                name = name or "tool"
                cat, mcp_srv = _resolve_declared_mcp_server(name, cat, mcp_srv, declared_mcp_servers)
                res_bytes, res_tokens = _estimate_json_bytes_and_tokens(msg.get("content"))
                is_err = bool(msg.get("is_error") is True or msg.get("isError") is True)
                tool_results.append({
                    "tool_name": name,
                    "tool_category": cat,
                    "mcp_server": mcp_srv,
                    "tool_call_id": call_id,
                    "result_bytes": res_bytes,
                    "result_est_tokens": res_tokens,
                    "is_error": is_err,
                })
                continue

            msg_content = msg.get("content")
            if isinstance(msg_content, list):
                for blk in msg_content:
                    if not isinstance(blk, dict):
                        continue
                    if str(blk.get("type") or "").strip().lower() != "tool_result":
                        continue
                    call_id = _normalize_tool_call_id(blk.get("tool_use_id") or blk.get("id"))
                    raw_name = blk.get("name") or (id_to_tool_name.get(call_id) if call_id else None)
                    name, cat, mcp_srv = _classify_wire_tool(raw_name or "tool")
                    name = name or "tool"
                    cat, mcp_srv = _resolve_declared_mcp_server(name, cat, mcp_srv, declared_mcp_servers)
                    res_bytes, res_tokens = _estimate_json_bytes_and_tokens(blk.get("content"))
                    is_err = bool(blk.get("is_error") is True or blk.get("isError") is True)
                    tool_results.append({
                        "tool_name": name,
                        "tool_category": cat,
                        "mcp_server": mcp_srv,
                        "tool_call_id": call_id,
                        "result_bytes": res_bytes,
                        "result_est_tokens": res_tokens,
                        "is_error": is_err,
                    })

    out["tool_results"] = tool_results
    return out


def _extract_response_tool_calls(
    response_obj: Any,
    stream_tool_calls: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    """Extract metadata-only tool calls proposed by the model (GenAI, OpenAI, Anthropic, Responses API)."""
    found: List[Dict[str, Any]] = []

    if response_obj is not None and response_obj != "redacted-by-litellm":
        # 1. Native GenAI candidates[*].content.parts[*].functionCall
        candidates = _safe_field(response_obj, "candidates")
        if isinstance(candidates, list):
            for cand in candidates:
                content = _safe_field(cand, "content")
                parts = _safe_field(content, "parts")
                if not isinstance(parts, list):
                    continue
                for part in parts:
                    fc = _safe_field(part, "functionCall") or _safe_field(part, "function_call")
                    if fc is None:
                        continue
                    raw_name = _safe_field(fc, "name")
                    name, cat, mcp_srv = _classify_wire_tool(raw_name)
                    if not name:
                        continue
                    arg_bytes, _ = _estimate_json_bytes_and_tokens(_safe_field(fc, "args"))
                    found.append({
                        "tool_name": name,
                        "tool_category": cat,
                        "mcp_server": mcp_srv,
                        "tool_call_id": _normalize_tool_call_id(_safe_field(fc, "id")),
                        "arg_bytes": arg_bytes,
                    })

        # 2. OpenAI choices[*].message.tool_calls & legacy choices[*].message.function_call
        choices = _safe_field(response_obj, "choices")
        if isinstance(choices, list):
            for ch in choices:
                msg = _safe_field(ch, "message")
                tcs = _safe_field(msg, "tool_calls")
                if isinstance(tcs, list):
                    for tc in tcs:
                        fn = _safe_field(tc, "function")
                        raw_name = _safe_field(fn, "name") if fn is not None else _safe_field(tc, "name")
                        name, cat, mcp_srv = _classify_wire_tool(raw_name)
                        if not name:
                            continue
                        raw_args = _safe_field(fn, "arguments") if fn is not None else _safe_field(tc, "arguments")
                        arg_bytes, _ = _estimate_json_bytes_and_tokens(raw_args)
                        found.append({
                            "tool_name": name,
                            "tool_category": cat,
                            "mcp_server": mcp_srv,
                            "tool_call_id": _normalize_tool_call_id(_safe_field(tc, "id")),
                            "arg_bytes": arg_bytes,
                        })
                legacy_fc = _safe_field(msg, "function_call")
                if legacy_fc is not None:
                    raw_name = _safe_field(legacy_fc, "name")
                    name, cat, mcp_srv = _classify_wire_tool(raw_name)
                    if name:
                        raw_args = _safe_field(legacy_fc, "arguments")
                        arg_bytes, _ = _estimate_json_bytes_and_tokens(raw_args)
                        found.append({
                            "tool_name": name,
                            "tool_category": cat,
                            "mcp_server": mcp_srv,
                            "tool_call_id": None,
                            "arg_bytes": arg_bytes,
                        })

        # 3. Anthropic content[*]` blocks with `type == "tool_use"`
        content_blocks = _safe_field(response_obj, "content")
        if isinstance(content_blocks, list):
            for blk in content_blocks:
                if str(_safe_field(blk, "type") or "").strip().lower() != "tool_use":
                    continue
                raw_name = _safe_field(blk, "name")
                name, cat, mcp_srv = _classify_wire_tool(raw_name)
                if not name:
                    continue
                arg_bytes, _ = _estimate_json_bytes_and_tokens(_safe_field(blk, "input"))
                found.append({
                    "tool_name": name,
                    "tool_category": cat,
                    "mcp_server": mcp_srv,
                    "tool_call_id": _normalize_tool_call_id(_safe_field(blk, "id")),
                    "arg_bytes": arg_bytes,
                })

        # 4. OpenAI Responses API `output[*]` (`type in ("function_call", "mcp_call")`)
        output_items = _safe_field(response_obj, "output")
        if isinstance(output_items, list):
            for item in output_items:
                item_type = str(_safe_field(item, "type") or "").strip().lower()
                if item_type not in ("function_call", "mcp_call"):
                    continue
                raw_name = _safe_field(item, "name")
                name, cat, mcp_srv = _classify_wire_tool(raw_name)
                if not name:
                    continue
                if item_type == "mcp_call":
                    srv_label = _safe_field(item, "server_label") or _safe_field(item, "mcp_server")
                    if srv_label:
                        cleaned_srv = re.sub(r"[^a-z0-9._-]", "-", str(srv_label).strip().lower())[:64]
                        if cleaned_srv:
                            mcp_srv = cleaned_srv
                            cat = "mcp"
                    elif not mcp_srv:
                        cat = "mcp"
                        mcp_srv = "mcp-server"
                raw_args = _safe_field(item, "arguments")
                if raw_args is None:
                    raw_args = _safe_field(item, "input")
                arg_bytes, _ = _estimate_json_bytes_and_tokens(raw_args)
                call_id = _safe_field(item, "call_id") or _safe_field(item, "id")
                found.append({
                    "tool_name": name,
                    "tool_category": cat,
                    "mcp_server": mcp_srv,
                    "tool_call_id": _normalize_tool_call_id(call_id),
                    "arg_bytes": arg_bytes,
                })

    if not found and isinstance(stream_tool_calls, list):
        for item in stream_tool_calls:
            if not isinstance(item, dict):
                continue
            name, cat, mcp_srv = _classify_wire_tool(item.get("tool_name"))
            if not name:
                continue
            explicit_srv = item.get("mcp_server")
            if explicit_srv and not mcp_srv:
                cleaned_srv = re.sub(r"[^a-z0-9._-]", "-", str(explicit_srv).strip().lower())[:64]
                if cleaned_srv:
                    mcp_srv = cleaned_srv
                    cat = "mcp"
            found.append({
                "tool_name": name,
                "tool_category": cat,
                "mcp_server": mcp_srv,
                "tool_call_id": _normalize_tool_call_id(item.get("tool_call_id")),
                "arg_bytes": int(item.get("arg_bytes") or 0),
            })

    return found


def _scan_sse_payload_for_tools(
    frame: Any,
    genai_calls: List[Dict[str, Any]],
    openai_accum: Dict[int, Dict[str, Any]],
    request_data: Dict[str, Any],
) -> None:
    """Inspect a parsed JSON SSE chunk or structured chunk for tool calls & usageMetadata."""
    if frame is None:
        return
    _merge_stream_usage(request_data, frame)

    # 1. Native GenAI candidates[*].content.parts[*].functionCall (including partialArgs / willContinue)
    candidates = _safe_field(frame, "candidates")
    if isinstance(candidates, list):
        for cand in candidates:
            content = _safe_field(cand, "content")
            parts = _safe_field(content, "parts")
            if not isinstance(parts, list):
                continue
            for part_idx, part in enumerate(parts):
                fc = _safe_field(part, "functionCall") or _safe_field(part, "function_call")
                if fc is None:
                    continue
                raw_name = _safe_field(fc, "name")
                fc_id = _normalize_tool_call_id(_safe_field(fc, "id"))
                fc_args = _safe_field(fc, "args")
                partial_args = _safe_field(fc, "partialArgs") or _safe_field(fc, "partial_args")
                will_continue = bool(_safe_field(fc, "willContinue") or _safe_field(fc, "will_continue"))
                arg_bytes = 0
                if fc_args is not None:
                    arg_bytes += _estimate_json_bytes_and_tokens(fc_args)[0]
                if partial_args is not None:
                    arg_bytes += _estimate_json_bytes_and_tokens(partial_args)[0]

                clean_name, cat, mcp_srv = _classify_wire_tool(raw_name) if raw_name else ("", "other", None)
                matched_open: Optional[Dict[str, Any]] = None
                for existing in reversed(genai_calls):
                    if not existing.get("_will_continue"):
                        continue
                    if fc_id and existing.get("tool_call_id") == fc_id:
                        matched_open = existing
                        break
                    if clean_name and existing.get("tool_name") == clean_name:
                        matched_open = existing
                        break
                    if not clean_name and existing.get("_part_index") == part_idx:
                        matched_open = existing
                        break
                if matched_open is None and not clean_name:
                    for existing in reversed(genai_calls):
                        if existing.get("_will_continue"):
                            matched_open = existing
                            break

                if matched_open is not None:
                    matched_open["arg_bytes"] = int(matched_open.get("arg_bytes") or 0) + arg_bytes
                    if fc_id and not matched_open.get("tool_call_id"):
                        matched_open["tool_call_id"] = fc_id
                    matched_open["_will_continue"] = will_continue
                    continue

                if not clean_name:
                    continue
                entry_g: Dict[str, Any] = {
                    "tool_name": clean_name,
                    "tool_category": cat,
                    "mcp_server": mcp_srv,
                    "tool_call_id": fc_id,
                    "arg_bytes": arg_bytes,
                }
                if will_continue:
                    entry_g["_will_continue"] = True
                    entry_g["_part_index"] = part_idx
                genai_calls.append(entry_g)

    # 2. Anthropic SSE `content_block_start` (`tool_use`) + `content_block_delta` (`input_json_delta`)
    frame_type = str(_safe_field(frame, "type") or "").strip().lower()
    if frame_type == "content_block_start":
        cb = _safe_field(frame, "content_block")
        if cb is not None and str(_safe_field(cb, "type") or "").strip().lower() == "tool_use":
            idx = _safe_int(_safe_field(frame, "index", 0))
            name, cat, mcp_srv = _classify_wire_tool(_safe_field(cb, "name"))
            init_input = _safe_field(cb, "input")
            init_bytes = 0
            if init_input not in (None, {}, "", []):
                init_bytes, _ = _estimate_json_bytes_and_tokens(init_input)
            openai_accum[idx] = {
                "tool_name": name,
                "tool_category": cat,
                "mcp_server": mcp_srv,
                "tool_call_id": _normalize_tool_call_id(_safe_field(cb, "id")),
                "arg_bytes": init_bytes,
                "_source": "anthropic",
            }
    elif frame_type == "content_block_delta":
        delta_blk = _safe_field(frame, "delta")
        if (
            delta_blk is not None
            and str(_safe_field(delta_blk, "type") or "").strip().lower() == "input_json_delta"
        ):
            idx = _safe_int(_safe_field(frame, "index", 0))
            partial = _safe_field(delta_blk, "partial_json")
            if isinstance(partial, str) and partial:
                entry = openai_accum.get(idx)
                if entry is not None:
                    entry["arg_bytes"] = int(entry.get("arg_bytes") or 0) + len(
                        partial.encode("utf-8", errors="ignore")
                    )

    # 2b. OpenAI Responses API SSE `response.output_item.added` / `response.output_item.done` (deduplicated)
    elif frame_type in ("response.output_item.added", "response.output_item.done"):
        item = _safe_field(frame, "item")
        item_type = str(_safe_field(item, "type") or "").strip().lower() if item is not None else ""
        if item is not None and item_type in ("function_call", "mcp_call"):
            raw_name = _safe_field(item, "name")
            name, cat, mcp_srv = _classify_wire_tool(raw_name) if raw_name else ("", "other", None)
            if item_type == "mcp_call":
                srv_label = _safe_field(item, "server_label") or _safe_field(item, "mcp_server")
                if srv_label:
                    cleaned_srv = re.sub(r"[^a-z0-9._-]", "-", str(srv_label).strip().lower())[:64]
                    if cleaned_srv:
                        mcp_srv = cleaned_srv
                        cat = "mcp"
                elif not mcp_srv:
                    cat = "mcp"
                    mcp_srv = "mcp-server"
            raw_item_id = _normalize_tool_call_id(_safe_field(item, "id"))
            raw_call_id = _normalize_tool_call_id(_safe_field(item, "call_id"))
            dedup_id = raw_call_id or raw_item_id
            raw_args = _safe_field(item, "arguments")
            if raw_args is None:
                raw_args = _safe_field(item, "input")
            arg_bytes = 0
            if raw_args not in (None, {}, "", []):
                arg_bytes = (
                    len(raw_args.encode("utf-8", errors="ignore"))
                    if isinstance(raw_args, str)
                    else _estimate_json_bytes_and_tokens(raw_args)[0]
                )
            matched_idx: Optional[int] = None
            for existing_idx, existing_entry in openai_accum.items():
                if existing_entry.get("_source") != "responses":
                    continue
                if (dedup_id and existing_entry.get("tool_call_id") == dedup_id) or (
                    raw_item_id and existing_entry.get("_item_id") == raw_item_id
                ):
                    matched_idx = existing_idx
                    break
            raw_out_idx = _safe_field(frame, "output_index")
            if matched_idx is None:
                if raw_out_idx is not None:
                    cand_idx = _safe_int(raw_out_idx)
                    existing_at_idx = openai_accum.get(cand_idx)
                    if existing_at_idx is None:
                        matched_idx = cand_idx
                    elif (
                        existing_at_idx.get("_source") == "responses"
                        and not dedup_id
                        and not raw_item_id
                        and not existing_at_idx.get("tool_call_id")
                        and not existing_at_idx.get("_item_id")
                    ):
                        matched_idx = cand_idx
                if matched_idx is None:
                    matched_idx = (max(openai_accum.keys()) + 1) if openai_accum else 0
            existing = openai_accum.get(matched_idx)
            is_done_ev = frame_type == "response.output_item.done"
            if existing is not None and existing.get("_source") == "responses":
                if name and not existing.get("tool_name"):
                    existing["tool_name"] = name
                    existing["tool_category"] = cat
                    existing["mcp_server"] = mcp_srv
                if dedup_id and not existing.get("tool_call_id"):
                    existing["tool_call_id"] = dedup_id
                if raw_item_id and not existing.get("_item_id"):
                    existing["_item_id"] = raw_item_id
                if arg_bytes > int(existing.get("arg_bytes") or 0):
                    existing["arg_bytes"] = arg_bytes
                if is_done_ev:
                    existing["_saw_done"] = True
            elif name:
                openai_accum[matched_idx] = {
                    "tool_name": name,
                    "tool_category": cat,
                    "mcp_server": mcp_srv,
                    "tool_call_id": dedup_id,
                    "arg_bytes": arg_bytes,
                    "_item_id": raw_item_id,
                    "_source": "responses",
                    "_saw_done": is_done_ev,
                }
    elif frame_type == "response.function_call_arguments.delta":
        delta_str = _safe_field(frame, "delta")
        if isinstance(delta_str, str) and delta_str:
            target_item_id = _normalize_tool_call_id(_safe_field(frame, "item_id"))
            target_entry: Optional[Dict[str, Any]] = None
            if target_item_id:
                for existing_entry in openai_accum.values():
                    if existing_entry.get("_source") == "responses" and (
                        existing_entry.get("_item_id") == target_item_id
                        or existing_entry.get("tool_call_id") == target_item_id
                    ):
                        target_entry = existing_entry
                        break
            if target_entry is None and _safe_field(frame, "output_index") is not None:
                cand_entry = openai_accum.get(_safe_int(_safe_field(frame, "output_index")))
                if cand_entry is not None and cand_entry.get("_source") == "responses":
                    target_entry = cand_entry
            if target_entry is not None and not target_entry.get("_saw_done"):
                target_entry["arg_bytes"] = int(target_entry.get("arg_bytes") or 0) + len(
                    delta_str.encode("utf-8", errors="ignore")
                )

    # 3. OpenAI choices[*].delta.tool_calls / terminal choices[*].message.tool_calls (deduplicated)
    choices = _safe_field(frame, "choices")
    if isinstance(choices, list):
        for ch in choices:
            delta_obj = _safe_field(ch, "delta")
            msg_obj = _safe_field(ch, "message")
            delta_tcs = _safe_field(delta_obj, "tool_calls") if delta_obj is not None else None
            msg_tcs = _safe_field(msg_obj, "tool_calls") if msg_obj is not None else None

            if isinstance(delta_tcs, list):
                for pos, tc in enumerate(delta_tcs):
                    idx = _safe_int(_safe_field(tc, "index", pos))
                    entry = openai_accum.setdefault(
                        idx,
                        {"tool_name": "", "tool_call_id": None, "arg_bytes": 0},
                    )
                    entry["_saw_delta"] = True
                    tc_id = _safe_field(tc, "id")
                    if tc_id:
                        entry["tool_call_id"] = _normalize_tool_call_id(tc_id)
                    fn = _safe_field(tc, "function")
                    if fn is not None:
                        fn_name = _safe_field(fn, "name")
                        if fn_name:
                            entry["tool_name"] = str(entry["tool_name"]) + str(fn_name)
                        fn_args = _safe_field(fn, "arguments")
                        if isinstance(fn_args, str):
                            entry["arg_bytes"] = int(entry["arg_bytes"]) + len(
                                fn_args.encode("utf-8", errors="ignore")
                            )
            elif isinstance(msg_tcs, list):
                for pos, tc in enumerate(msg_tcs):
                    idx = _safe_int(_safe_field(tc, "index", pos))
                    entry = openai_accum.setdefault(
                        idx,
                        {"tool_name": "", "tool_call_id": None, "arg_bytes": 0},
                    )
                    # Prevent duplicate concatenation when terminal message.tool_calls follows delta.tool_calls
                    if entry.get("_saw_delta"):
                        tc_id = _safe_field(tc, "id")
                        if tc_id and not entry.get("tool_call_id"):
                            entry["tool_call_id"] = _normalize_tool_call_id(tc_id)
                        fn = _safe_field(tc, "function")
                        if fn is not None:
                            fn_name = _safe_field(fn, "name")
                            if fn_name and not entry.get("tool_name"):
                                entry["tool_name"] = str(fn_name)
                            fn_args = _safe_field(fn, "arguments")
                            if isinstance(fn_args, str) and int(entry.get("arg_bytes") or 0) == 0:
                                entry["arg_bytes"] = len(fn_args.encode("utf-8", errors="ignore"))
                        continue
                    tc_id = _safe_field(tc, "id")
                    if tc_id:
                        entry["tool_call_id"] = _normalize_tool_call_id(tc_id)
                    fn = _safe_field(tc, "function")
                    if fn is not None:
                        fn_name = _safe_field(fn, "name")
                        if fn_name:
                            entry["tool_name"] = str(fn_name)
                        fn_args = _safe_field(fn, "arguments")
                        if isinstance(fn_args, str):
                            entry["arg_bytes"] = len(fn_args.encode("utf-8", errors="ignore"))
                        elif fn_args is not None:
                            entry["arg_bytes"] = _estimate_json_bytes_and_tokens(fn_args)[0]


def _normalize_protojson_schema(node: Any) -> Any:
    """Fix Antigravity Go protojson schema serialization quirks for 3P models."""
    if isinstance(node, list):
        return [_normalize_protojson_schema(item) for item in node]
    if not isinstance(node, dict):
        return node

    cleaned: Dict[str, Any] = {}
    for key, val in node.items():
        if key in GEMINI_ONLY_SCHEMA_KEYS:
            continue
        if key == "type" and isinstance(val, str):
            cleaned[key] = val.lower()
        elif key in INTEGER_SCHEMA_KEYS and isinstance(val, str) and val.isdigit():
            cleaned[key] = int(val)
        else:
            cleaned[key] = _normalize_protojson_schema(val)
    return cleaned


def _with_unique_tool_call_ids(messages: List[Any]) -> List[Any]:
    """Return the chat messages with a different id on every tool call.

    LiteLLM builds these ids from the tool name when it translates Gemini `contents`. A tool that was
    called twice then has the same id twice, and Claude refuses the whole request.
    """
    used: Set[str] = set()
    times: Dict[str, int] = {}
    waiting: Dict[str, List[str]] = {}
    result: List[Any] = []
    for msg in messages:
        if isinstance(msg, dict) and isinstance(msg.get("tool_calls"), list):
            waiting = {}  # tool results always follow the message that made the calls
            calls: List[Any] = []
            for call in msg["tool_calls"]:
                old_id = call.get("id") if isinstance(call, dict) else None
                if isinstance(old_id, str) and old_id:
                    times[old_id] = times.get(old_id, 0) + 1
                    new_id = old_id
                    while new_id in used:
                        new_id = f"{old_id}-{times[old_id]}"
                        times[old_id] += 1
                    used.add(new_id)
                    waiting.setdefault(old_id, []).append(new_id)
                    call = {**call, "id": new_id}
                calls.append(call)
            msg = {**msg, "tool_calls": calls}
        elif isinstance(msg, dict) and waiting.get(str(msg.get("tool_call_id"))):
            msg = {**msg, "tool_call_id": waiting[str(msg["tool_call_id"])].pop(0)}
        result.append(msg)
    return result


def _extract_proxy_request_path(data: Any) -> str:
    """Return the normalized lowercase request path from LiteLLM's `proxy_server_request`."""
    if not isinstance(data, Mapping):
        return ""
    raw = ""
    proxy_req = data.get("proxy_server_request")
    if isinstance(proxy_req, Mapping):
        raw = str(proxy_req.get("url") or proxy_req.get("path") or "").strip()
    if not raw:
        lp = data.get("litellm_params")
        if isinstance(lp, Mapping):
            lp_req = lp.get("proxy_server_request")
            if isinstance(lp_req, Mapping):
                raw = str(lp_req.get("url") or lp_req.get("path") or "").strip()
    if not raw:
        return ""
    path_only = raw.split("?", 1)[0].strip()
    if "://" in path_only:
        path_only = urlparse(path_only).path or ""
    if not path_only:
        return ""
    decoded = unquote(path_only)
    if not decoded.startswith("/"):
        decoded = "/" + decoded
    cleaned = re.sub(r"/+", "/", decoded).lower()
    if len(cleaned) > 1:
        cleaned = cleaned.rstrip("/")
    return cleaned


def _is_count_tokens_request(data: Any, call_type: str = "") -> bool:
    """True for Anthropic `/v1/messages/count_tokens` or `/messages/count_tokens`."""
    path = _extract_proxy_request_path(data)
    if path:
        if ".." in path.split("/"):
            return False
        return path in ("/v1/messages/count_tokens", "/messages/count_tokens")
    return str(call_type or "").strip().lower() in ("count_tokens", "acount_tokens")


def _is_anthropic_messages_request(data: Any, call_type: str = "") -> bool:
    """True for Anthropic Messages API routes (`/v1/messages`, `/messages`, and `count_tokens`)."""
    path = _extract_proxy_request_path(data)
    if path:
        if ".." in path.split("/"):
            return False
        return path in (
            "/v1/messages",
            "/messages",
            "/v1/messages/count_tokens",
            "/messages/count_tokens",
        )
    return str(call_type or "").strip().lower() in (
        "anthropic_messages",
        "messages",
        "count_tokens",
        "acount_tokens",
    )


def _anthropic_error_type_for_status(status_code: int) -> str:
    if status_code == 429:
        return "rate_limit_error"
    if status_code in (400, 413):
        return "invalid_request_error"
    if status_code == 403:
        return "permission_error"
    if status_code == 401:
        return "authentication_error"
    if status_code in (503, 529):
        return "overloaded_error"
    return "api_error"


def _format_refusal_detail(
    status_code: int,
    message: str,
    *,
    data: Any = None,
    call_type: str = "",
) -> Any:
    """Format an HTTP refusal in Anthropic's error envelope for `/v1/messages` requests."""
    if _is_anthropic_messages_request(data, call_type):
        return {
            "type": "error",
            "error": {
                "type": _anthropic_error_type_for_status(status_code),
                "message": message,
            },
        }
    return message


def _is_responses_request(data: Any, call_type: str = "") -> bool:
    """True for exact OpenAI Responses API routes (`/v1/responses`, `/responses`)."""
    path = _extract_proxy_request_path(data)
    if path:
        if ".." in path.split("/"):
            return False
        return path in ("/v1/responses", "/responses")
    return str(call_type or "").strip().lower() in (
        "responses",
        "aresponses",
        "responses_api",
        "aresponses_api",
    )


def _is_chat_completions_request(data: Mapping[str, Any], call_type: str = "") -> bool:
    """True for `/v1/chat/completions`, the route of GitHub Copilot and other OpenAI-style tools."""
    proxy_req = data.get("proxy_server_request")
    url = (
        str(proxy_req.get("url") or proxy_req.get("path") or "").lower()
        if isinstance(proxy_req, Mapping)
        else ""
    )
    if url:
        return "/chat/completions" in url
    return str(call_type or "").strip().lower() == "acompletion" and isinstance(data.get("messages"), list)


def _calls_claude(data: Dict[str, Any]) -> bool:
    """True when the requested model is a Claude model, by its own name or by the model its route calls."""
    if "claude" in _extract_requested_model(data, default=""):
        return True
    routes = _otel_ingest._get_loaded_router_models() if _otel_ingest is not None else None
    routed_model = (routes or {}).get(str(data.get("model") or "").strip().lower())
    return "claude" in str(routed_model or "").lower()


_GEMINI_LEVELS = ((4096, "LOW"), (8192, "MEDIUM"), (16384, "HIGH"))


def _uses_gemini_thinking_levels(model_name: Any) -> bool:
    """True for Gemini 4-family models (including Helium) that require thinkingLevel over thinkingBudget."""
    lower = str(model_name or "").strip().lower()
    return "gemini-4" in lower or "gemini-helium" in lower


def _supports_gemini_xhigh_effort(model_name: Any) -> bool:
    """True for Gemini models that accept `xhigh` / `XHIGH` effort in LiteLLM/Vertex."""
    lower = str(model_name or "").strip().lower()
    return any(tok in lower for tok in ("gemini-4-hydrogen", "gemini-4-neon", "gemini-helium"))


def _thinking_level_for_gemini(config: Any, *, allow_xhigh: bool = True) -> Optional[Dict[str, Any]]:
    """Return a copy of the Gemini `config` with a thinking level instead of a token budget, or None.

    `AntigravityCompatCallback` turns the level into a budget for Claude. When the budget hook or a
    fallback then picks Gemini 4, the budget has to become a level again: Gemini 4 answers 400 to it.
    """
    if not isinstance(config, Mapping):
        return None
    key = "thinkingConfig" if "thinkingConfig" in config else "thinking_config"
    thinking = config.get(key)
    if not isinstance(thinking, Mapping):
        return None
    budget = _safe_int(thinking.get("thinkingBudget") or thinking.get("thinking_budget"))
    if budget <= 0:
        return None
    top_level = "XHIGH" if allow_xhigh else "HIGH"
    level = next((name for top, name in _GEMINI_LEVELS if budget <= top), top_level)
    rest = {k: v for k, v in thinking.items() if k not in ("thinkingBudget", "thinking_budget")}
    return {**config, key: {**rest, "thinkingLevel": level}}


def _came_by_gemini_route(data: Mapping[str, Any]) -> bool:
    """True for `:generateContent` and `:streamGenerateContent`, the route of Antigravity."""
    proxy_req = data.get("proxy_server_request")
    if not isinstance(proxy_req, Mapping):
        lp = data.get("litellm_params")
        proxy_req = lp.get("proxy_server_request") if isinstance(lp, Mapping) else None
    url = str(proxy_req.get("url") or "").lower() if isinstance(proxy_req, Mapping) else ""
    return ":generatecontent" in url or ":streamgeneratecontent" in url


def _has_cache_marks(data: Mapping[str, Any]) -> bool:
    """True when the caller already decided what the provider should cache."""
    if data.get("cache_control_injection_points") or data.get("cache_control"):
        return True
    nodes: List[Any] = []
    tools = data.get("tools")
    for tool in tools if isinstance(tools, list) else []:
        nodes.extend((tool, _safe_field(tool, "function")))
    for msg in data.get("messages") or []:
        nodes.append(msg)
        for key in ("content", "tool_calls"):
            parts = _safe_field(msg, key)
            if isinstance(parts, list):
                nodes.extend(parts)
    return any(isinstance(node, dict) and node.get("cache_control") for node in nodes)


def _can_carry_cache_mark(message: Any) -> bool:
    """False for a message that ends in blank text, because Claude refuses a cache mark there."""
    content = message.get("content") if isinstance(message, dict) else None
    last = content[-1] if isinstance(content, list) and content else content
    if isinstance(last, dict) and last.get("type") == "text":
        last = last.get("text")
    return bool(last.strip() if isinstance(last, str) else last)


def _claude_cache_points(messages: List[Any]) -> List[Dict[str, Any]]:
    """Ask LiteLLM to put a cache mark on the last system message and on the last message.

    LiteLLM adds the marks to its own copy when it calls Claude, so the messages that are scanned,
    counted and logged here do not change.
    """
    markable = [idx for idx, msg in enumerate(messages) if _can_carry_cache_mark(msg)]
    system = [
        idx
        for idx in markable
        if str(messages[idx].get("role") or "").strip().lower() in ("system", "developer")
    ]
    return [
        {"location": "message", "index": idx, "control": {"type": "ephemeral"}}
        for idx in sorted({*system[-1:], *markable[-1:]})
    ]


def _thinking_for_a_changed_chat(kwargs: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
    """Return the `thinking` setting that lets Claude drop old thoughts instead of refusing the chat.

    Claude 5.5 and newer sign each thought together with everything before it. Copilot shortens long
    chats and we mask answers, so that text changes. Without this setting every later request fails.
    """
    messages = kwargs.get("messages")
    own = kwargs.get("thinking") or {}
    effort = kwargs.get("reasoning_effort")
    if isinstance(effort, dict):
        effort = effort.get("effort")
    if (
        not isinstance(messages, list)
        or not isinstance(own, dict)
        or "block_binding" in own
        or own.get("type") == "disabled"
        or effort == "none"
        or not any(
            _safe_field(msg, "role") == "assistant" and _safe_field(msg, "thinking_blocks")
            for msg in messages
        )
    ):
        return None
    model = str(kwargs.get("model") or "")
    provider = kwargs.get("custom_llm_provider") or (model.partition("/")[0] if "/" in model else "")
    try:
        from litellm.llms.anthropic.common_utils import AnthropicModelInfo

        if not AnthropicModelInfo.supports_model_capability(
            model, "supports_thinking_block_binding", provider
        ):
            return None
    except Exception:
        return None  # an older LiteLLM, which does not know this setting
    return {
        "type": "adaptive",
        "display": "summarized",  # without it Claude sends empty thoughts
        **own,
        "block_binding": {"prefix_mismatch_behavior": "drop_block"},
    }


class AntigravityCompatCallback(CustomLogger):
    """Preserves Antigravity billing headers and normalizes protojson payloads."""

    def __init__(self, *, redis_client: Any = None) -> None:
        super().__init__()
        self._redis_client = redis_client

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        # 0. Immediately strip client-injected `_agy_*` and internal LiteLLM metadata keys
        _strip_client_internal_metadata(data)
        _ensure_openai_stream_include_usage(data, call_type)

        # 0b. Read incoming HTTP headers from proxy_server_request / metadata BEFORE stripping
        #     caller-supplied override fields (including `extra_headers` and `extra_body`).
        proxy_req = data.get("proxy_server_request")
        incoming_headers: Dict[str, Any] = (
            {str(k).lower(): v for k, v in (proxy_req.get("headers") or {}).items()}
            if isinstance(proxy_req, Mapping) and isinstance(proxy_req.get("headers"), Mapping)
            else {}
        )
        if not incoming_headers:
            for md_key in ("metadata", "litellm_metadata"):
                md = data.get(md_key)
                if isinstance(md, Mapping) and isinstance(md.get("headers"), Mapping):
                    incoming_headers = {str(k).lower(): v for k, v in md["headers"].items()}
                    break
        if not incoming_headers:
            lp_in = data.get("litellm_params")
            if isinstance(lp_in, Mapping):
                for md_key in ("metadata", "litellm_metadata"):
                    md = lp_in.get(md_key)
                    if isinstance(md, Mapping) and isinstance(md.get("headers"), Mapping):
                        incoming_headers = {str(k).lower(): v for k, v in md["headers"].items()}
                        break

        stripped_overrides: List[str] = []
        for field in (*_FIELDS_THAT_CHANGE_A_REQUEST, "serviceTier"):
            if field in data:
                if data.pop(field, None) is not None:
                    stripped_overrides.append(field)
        if stripped_overrides:
            _log_structured(
                "WARNING",
                "Stripped disallowed request override fields",
                stripped_fields=sorted(stripped_overrides),
                model=_extract_requested_model(data, default="unknown"),
            )

        # 0c. Reject malformed `contents` (must be a list when supplied and non-null)
        if "contents" in data and data["contents"] is not None and not isinstance(data["contents"], list):
            raise HTTPException(
                status_code=400,
                detail="Request field 'contents' must be a list.",
                headers=_build_rejection_headers("INVALID_REQUEST", "request_validation"),
            )

        # 1. Preserve AI Enterprise Gateway attribution headers upstream (allowlist only)
        extra_headers: Dict[str, Any] = {}
        for hdr_lower, hdr_canonical in (
            ("user-agent", "User-Agent"),
            ("x-goog-api-client", "X-Goog-Api-Client"),
            ("x-goog-ext-525006001-bin", "X-Goog-Ext-525006001-bin"),
        ):
            if hdr_lower not in _BLOCKED_VERTEX_ROUTING_HEADERS and incoming_headers.get(hdr_lower):
                extra_headers[hdr_canonical] = incoming_headers[hdr_lower]
        if extra_headers:
            data["extra_headers"] = extra_headers
        _strip_internal_audit_extra_headers(data)

        # 2. Join multi-part systemInstruction text while preserving non-text parts
        sys_inst = data.get("systemInstruction") or data.get("system_instruction")
        if isinstance(sys_inst, dict) and isinstance(sys_inst.get("parts"), list):
            text_segments: List[str] = []
            non_text_parts: List[Any] = []
            for part in sys_inst["parts"]:
                if not isinstance(part, dict):
                    non_text_parts.append(part)
                    continue
                other_keys = {k: v for k, v in part.items() if k != "text"}
                if part.get("text"):
                    text_segments.append(str(part["text"]))
                if other_keys:
                    non_text_parts.append(other_keys)
            rebuilt: List[Any] = []
            if text_segments:
                rebuilt.append({"text": "\n".join(text_segments)})
            rebuilt.extend(non_text_parts)
            if rebuilt:
                sys_inst["parts"] = rebuilt

        # 2b. Universal zero-hardcode adaptive effort-suffix routing & effort injection
        raw_model_input = data.get("model")
        if not raw_model_input or not str(raw_model_input).strip():
            raw_model_input = _extract_model_from_proxy_request(data)
        adaptive_target = await _resolve_adaptive_effort_target(
            raw_model_input,
            redis_client=self._redis_client,
        )
        if adaptive_target is not None:
            routed_base_model, canonical_base, effort_level = adaptive_target
            data["model"] = routed_base_model
            _inject_effort_into_payload(
                data,
                target_model=canonical_base,
                effort=effort_level,
                call_type=call_type,
            )

        # 2c. Preserve web-search intent so budget routing can switch Claude -> Gemini or reject
        if _has_google_search_tool(data):
            _sync_metadata_key(data, "_agy_wants_web_search", _InternalFlag(1))

        # 3. Normalize tool schemas & tool call IDs for strict 3P providers
        model_name = _extract_requested_model(data, default="").lower()
        is_third_party = bool(model_name) and "gemini" not in model_name
        if is_third_party:
            if "tools" in data and isinstance(data["tools"], list):
                data["tools"] = _normalize_protojson_schema(data["tools"])

            # 4. Translate Gemini thinkingLevel -> token budget when routing to 3P models
            gen_cfg = data.get("generationConfig")
            if isinstance(gen_cfg, dict):
                thinking_cfg = gen_cfg.get("thinkingConfig")
                if isinstance(thinking_cfg, dict) and "thinkingLevel" in thinking_cfg:
                    level = str(thinking_cfg.pop("thinkingLevel")).strip().upper()
                    if level in THINKING_LEVEL_TO_BUDGET:
                        thinking_cfg["thinkingBudget"] = THINKING_LEVEL_TO_BUDGET[level]
                    else:
                        # `agy` sends Claude Max as the number 200. Keep the budget step 2b
                        # already derived from the model ID suffix instead of lowering it.
                        thinking_cfg.setdefault("thinkingBudget", 4096)

            # 5. Synthesize deterministic tool_call IDs in OpenAI messages
            messages = data.get("messages")
            if isinstance(messages, list):
                call_idx = 0
                last_call_ids: Dict[str, List[str]] = {}
                for msg in messages:
                    if not isinstance(msg, dict):
                        continue
                    for tc in msg.get("tool_calls") or []:
                        if isinstance(tc, dict) and not tc.get("id"):
                            fn_name = (tc.get("function") or {}).get("name", "tool")
                            call_idx += 1
                            synth_id = f"call_{fn_name}_{call_idx}"
                            tc["id"] = synth_id
                            last_call_ids.setdefault(fn_name, []).append(synth_id)
                    if msg.get("role") == "tool" and not msg.get("tool_call_id"):
                        fn_name = msg.get("name", "tool")
                        queue = last_call_ids.get(fn_name)
                        if queue:
                            msg["tool_call_id"] = queue.pop(0)

            # 6. Synthesize deterministic IDs for GenAI contents functionCall/functionResponse
            contents = data.get("contents")
            if isinstance(contents, list):
                genai_call_idx = 0
                genai_call_ids: Dict[str, List[str]] = {}
                for turn in contents:
                    if not isinstance(turn, dict):
                        continue
                    for part in turn.get("parts") or []:
                        if not isinstance(part, dict):
                            continue
                        fc = part.get("functionCall") or part.get("function_call")
                        if isinstance(fc, dict) and not fc.get("id"):
                            fn_name = str(fc.get("name") or "tool")
                            genai_call_idx += 1
                            synth_id = f"call_{fn_name}_{genai_call_idx}"
                            fc["id"] = synth_id
                            genai_call_ids.setdefault(fn_name, []).append(synth_id)
                        fr = part.get("functionResponse") or part.get("function_response")
                        if isinstance(fr, dict) and not fr.get("id"):
                            fn_name = str(fr.get("name") or "tool")
                            queue = genai_call_ids.get(fn_name)
                            if queue:
                                fr["id"] = queue.pop(0)

        # 7. Strip any untrusted client-supplied `agy_secret_ref` without resolving it.
        #    Trusted deployment `agy_secret_ref` is resolved in `async_pre_call_deployment_hook`.
        _strip_untrusted_client_secret_ref(data)

        # 8. One answer per request, because the budget hold counts the price of only one.
        if _safe_int(data.get("n")) > 1:
            data["n"] = 1
        clamped_candidates: List[str] = []
        for container_name, container in (
            ("top_level", data),
            ("config", data.get("config")),
            ("generationConfig", data.get("generationConfig")),
            ("generation_config", data.get("generation_config")),
        ):
            if not isinstance(container, dict):
                continue
            for cand_key in ("candidateCount", "candidate_count"):
                if cand_key not in container or container[cand_key] is None:
                    continue
                raw_cand = container[cand_key]
                parsed_cand = _safe_int(raw_cand) if not isinstance(raw_cand, bool) else 0
                needs_clamp = parsed_cand > 1
                if not needs_clamp and (not isinstance(raw_cand, int) or isinstance(raw_cand, bool)):
                    if isinstance(raw_cand, bool):
                        needs_clamp = raw_cand is True
                    else:
                        try:
                            float_cand = float(str(raw_cand).strip())
                            needs_clamp = (not math.isfinite(float_cand)) or float_cand > 1
                        except (TypeError, ValueError):
                            needs_clamp = True
                if needs_clamp:
                    container[cand_key] = 1
                    clamped_candidates.append(f"{container_name}.{cand_key}")
        if clamped_candidates:
            _log_structured(
                "WARNING",
                "Clamped candidateCount to 1",
                fields=clamped_candidates,
                model=_extract_requested_model(data, default="unknown"),
            )

        # 9. Let Claude reuse the start of a chat. Copilot repeats about 40,000 tokens at every step,
        #    and reading them from the cache costs about a tenth.
        if (
            _is_chat_completions_request(data, call_type)
            and isinstance(data.get("messages"), list)
            and _calls_claude(data)
            and not _has_cache_marks(data)
        ):
            cache_points = _claude_cache_points(data["messages"])
            if cache_points:
                data["cache_control_injection_points"] = cache_points
                _sync_metadata_key(data, "_agy_cache_points", _InternalFlag(1))

        return data

    async def async_pre_call_deployment_hook(
        self, kwargs: Dict[str, Any], call_type: Any
    ) -> Optional[Dict[str, Any]]:
        """Resolve deployment secrets/custom headers for ALL models and adapt payloads to the chosen model.

        Runs BEFORE provider dispatch so LiteLLM Router's DB-merged `litellm_params` (including
        `agy_secret_ref`, `auth_header_name`, `auth_header_prefix`, and `extra_headers`) are
        resolved for every model — including Gemini AI Studio (`gemini/...`) and fallback targets.
        Always returns a shallow copy when modifying so shared deployment kwargs are never mutated.
        """
        if not isinstance(kwargs, dict):
            return None

        lp = kwargs.get("litellm_params")
        lp_is_dict = isinstance(lp, dict)
        has_secret_ref = ("agy_secret_ref" in kwargs) or (lp_is_dict and "agy_secret_ref" in lp)
        has_custom_auth_or_headers = (
            ("auth_header_name" in kwargs)
            or ("auth_header_prefix" in kwargs)
            or (lp_is_dict and (
                "auth_header_name" in lp
                or "auth_header_prefix" in lp
                or isinstance(lp.get("extra_headers"), dict)
            ))
        )

        model = str(_lookup_metadata_key(kwargs, "model_group") or kwargs.get("model") or "").lower()
        needs_3p_adapt = bool(model) and "gemini" not in model
        # The budget hook or a fallback can send a Claude chat to another model. For Gemini, LiteLLM
        # would turn the cache marks into a stored cache that costs extra.
        drop_cache_points = (
            "cache_control_injection_points" in kwargs
            and "claude" not in str(kwargs.get("model") or "").lower()
            and bool(_lookup_metadata_key(kwargs, "_agy_cache_points"))
        )
        thinking = _thinking_for_a_changed_chat(kwargs)
        target_model_lower = str(kwargs.get("model") or "").lower()
        raw_effort = kwargs.get("reasoning_effort")
        allow_xhigh = _supports_gemini_xhigh_effort(target_model_lower)
        # Only Claude has the effort "max". LiteLLM refuses it for Gemini; map to xhigh where supported, else high.
        max_on_gemini = (
            isinstance(raw_effort, str)
            and raw_effort.strip().lower() == "max"
            and "gemini" in target_model_lower
        )
        raw_reasoning = kwargs.get("reasoning")
        reasoning_max_on_gemini = (
            isinstance(raw_reasoning, dict)
            and isinstance(raw_reasoning.get("effort"), str)
            and raw_reasoning["effort"].strip().lower() == "max"
            and "gemini" in target_model_lower
        )
        gemini_configs = {
            key: fixed
            for key in ("config", "generationConfig", "generation_config")
            if _uses_gemini_thinking_levels(target_model_lower)
            and (fixed := _thinking_level_for_gemini(kwargs.get(key), allow_xhigh=allow_xhigh))
        }
        # Antigravity's chat, already turned into messages by LiteLLM's Gemini route.
        cache_points = (
            _claude_cache_points(kwargs["messages"])
            if "claude" in target_model_lower
            and isinstance(kwargs.get("messages"), list)
            and _came_by_gemini_route(kwargs)
            and not _has_cache_marks({**kwargs, "cache_control_injection_points": None})
            else None
        )

        def _mark_forwarded() -> None:
            live_ctx = _resolve_global_trusted_ctx(kwargs)
            if isinstance(live_ctx, dict):
                live_ctx["_forwarded_upstream"] = True

        if (
            not has_secret_ref
            and not has_custom_auth_or_headers
            and not needs_3p_adapt
            and not drop_cache_points
            and thinking is None
            and not cache_points
            and not gemini_configs
            and not max_on_gemini
            and not reasoning_max_on_gemini
        ):
            _mark_forwarded()
            return None

        adapted = dict(kwargs)
        adapted.update(gemini_configs)
        if max_on_gemini:
            adapted["reasoning_effort"] = "xhigh" if allow_xhigh else "high"
        if reasoning_max_on_gemini and isinstance(raw_reasoning, dict):
            adapted_reasoning = dict(raw_reasoning)
            adapted_reasoning["effort"] = "xhigh" if allow_xhigh else "high"
            adapted["reasoning"] = adapted_reasoning
        if cache_points:
            adapted["cache_control_injection_points"] = cache_points
        if drop_cache_points:
            adapted.pop("cache_control_injection_points")
        if thinking is not None:
            adapted["thinking"] = thinking
        if lp_is_dict:
            adapted["litellm_params"] = dict(lp)
        if isinstance(kwargs.get("extra_headers"), dict):
            adapted["extra_headers"] = dict(kwargs["extra_headers"])

        # 1. Resolve trusted deployment `agy_secret_ref` -> `api_key` BEFORE the Gemini early-return guard
        if has_secret_ref:
            await _resolve_and_inject_external_secret_key(adapted)

        # 2. Apply custom deployment `auth_header_name`/`auth_header_prefix` and merge `extra_headers`
        if has_custom_auth_or_headers:
            _apply_deployment_auth_and_headers(adapted)

        # 3. Adapt non-Gemini tool schemas and tool call IDs on a copy
        if needs_3p_adapt:
            if isinstance(kwargs.get("tools"), list):
                adapted["tools"] = _normalize_protojson_schema(kwargs["tools"])
            if isinstance(kwargs.get("messages"), list):
                adapted["messages"] = _with_unique_tool_call_ids(kwargs["messages"])

        _mark_forwarded()
        return adapted


# GitHub's Copilot and its coding agent. The address of anybody else stays personal data.
_COPILOT_BOT_NUMBERS = ("223556219", "198982749")
_COPILOT_BOT_DOMAIN = "users.noreply.github.com"
_COPILOT_BOT_HINT_RE = re.compile(r"\+copilot@", re.IGNORECASE | re.ASCII)
# The number may follow a JSON escape, because the arguments of an unfinished tool call are scanned as
# raw JSON. The last part matches an address that is cut off inside its domain at the end of a piece.
_COPILOT_BOT_EMAIL_RE = re.compile(
    r"(?:(?<![a-z0-9._%+-])|(?<=\\[nrt])|(?<=\\u[0-9a-f]{4}))(?:"
    + "|".join(_COPILOT_BOT_NUMBERS)
    + r")\+copilot@(?:"
    + re.escape(_COPILOT_BOT_DOMAIN)
    + r"(?![a-z0-9-]|\.[a-z0-9])|(?:"
    + "|".join(re.escape(_COPILOT_BOT_DOMAIN[:size]) for size in range(len(_COPILOT_BOT_DOMAIN)))
    + r")\Z)",
    re.IGNORECASE | re.ASCII,
)
_COPILOT_BOT_PLACEHOLDER_RE = re.compile(r"\[copilot-bot-[a-z]+\]")


def _find_copilot_bot_emails(text: str) -> Iterator[re.Match[str]]:
    """Look for "+copilot@" and match only there, because hardly any of the scanned texts has it."""
    for hint in _COPILOT_BOT_HINT_RE.finditer(text):
        start = max(0, hint.start() - len(_COPILOT_BOT_NUMBERS[0]))
        match = _COPILOT_BOT_EMAIL_RE.match(text, start)
        if match:
            yield match


def _hide_copilot_bot_emails(text: str) -> Tuple[str, Dict[str, str]]:
    """Replace the address of GitHub's Copilot bot by a placeholder that is not personal data.

    Copilot adds `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` to its
    instructions and to every commit, and Model Armor masks that address like a person's.

    Returns the text to scan and the original text of each placeholder.
    """
    matches = list(_find_copilot_bot_emails(text))
    if not matches:
        return text, {}
    taken = set(_COPILOT_BOT_PLACEHOLDER_RE.findall(text))
    names = (
        f"[copilot-bot-{''.join(letters)}]"
        for size in itertools.count(1)
        for letters in itertools.product(string.ascii_lowercase, repeat=size)
    )
    unused_names = (name for name in names if name not in taken)
    placeholders: Dict[str, str] = {}
    pieces: List[str] = []
    pos = 0
    for match in matches:
        original = match.group()
        if original not in placeholders:
            placeholders[original] = next(unused_names)
        pieces.extend((text[pos : match.start()], placeholders[original]))
        pos = match.end()
    pieces.append(text[pos:])
    return "".join(pieces), {name: original for original, name in placeholders.items()}


def _restore_copilot_bot_emails(text: str, originals: Mapping[str, str]) -> str:
    if not originals:
        return text
    return _COPILOT_BOT_PLACEHOLDER_RE.sub(lambda match: originals.get(match.group(), match.group()), text)


def _answer_texts(message: Any) -> Iterator[Tuple[str, Any, str]]:
    """Find the text of a chat message or piece: (kind, holder, field)."""
    for kind in ("content", "refusal"):
        value = _safe_field(message, kind)
        places = [(item, "text") for item in value] if isinstance(value, list) else [(message, kind)]
        for holder, field in places:
            text = _safe_field(holder, field)
            if isinstance(text, str) and text not in ("", "redacted-by-litellm"):
                yield kind, holder, field


def _tool_call_arguments(message: Any) -> Iterator[Tuple[Any, Any, str]]:
    """Find the arguments of each tool call of a chat message or piece: (call, holder, field)."""
    calls = _safe_field(message, "tool_calls")
    for position, call in enumerate(calls if isinstance(calls, list) else []):
        index = _safe_field(call, "index")
        custom = _safe_field(call, "custom")
        holder = _safe_field(call, "function") if custom is None else custom
        if holder is not None:
            yield position if index is None else index, holder, "arguments" if custom is None else "input"
    legacy_call = _safe_field(message, "function_call")
    if legacy_call is not None:
        yield "function_call", legacy_call, "arguments"


def _read_thoughts(message: Any) -> str:
    """Return the thinking text of a chat message or piece, also when only the signed blocks have it."""
    text = _safe_field(message, "reasoning_content")
    if not text:
        blocks = _safe_field(message, "thinking_blocks")
        text = "".join(
            str(_safe_field(block, "thinking") or "") for block in (blocks if isinstance(blocks, list) else [])
        )
    return text if isinstance(text, str) and text != "redacted-by-litellm" else ""


def _drop_thinking_blocks(message: Any) -> None:
    """Remove the signed copy of the thoughts. Its signature no longer fits after they were masked."""
    extra_fields = _safe_field(message, "provider_specific_fields")
    if isinstance(extra_fields, dict):
        extra_fields.pop("thinking_blocks", None)
    if _safe_field(message, "thinking_blocks") is not None:
        _set_field(message, "thinking_blocks", None)


def _replace_thoughts(message: Any, masked: str) -> None:
    _set_field(message, "reasoning_content", masked)
    _drop_thinking_blocks(message)


def _is_complete_json(text: str) -> bool:
    try:
        json.loads(text)
    except ValueError:
        return False
    return True


class NativeGenAIModelArmorCallback(CustomLogger):
    """Direct regional Google Cloud Model Armor enforcement for native GenAI & OpenAI/Anthropic.

    LiteLLM v1.113+ built-in `model_armor` skips native GenAI `contents` on pre_call
    and classifies raw Gemini SSE streams as OPAQUE_SSE (failing closed with HTTP 500).
    This callback calls regional Model Armor REST endpoints directly on:
      - Incremental turns after the last `model`/`assistant` turn (never re-scanning old history)
      - System instructions and prior turns cached in Redis (`agy:ma:v1:<sha256>`, 24-hour TTL, renewed on hit)
      - Non-native `/v1/chat/completions` and `/v1/messages` payloads so nothing bypasses scanning
      - Non-streaming responses, complete streamed tool calls, and buffered text windows (~1,024 chars / sentence / EOF)
        with incremental UTF-8 decoding safe for split multibyte Thai/emoji sequences.
    """

    def __init__(self) -> None:
        super().__init__()
        self._project_id = os.getenv("GCP_PROJECT_ID", "").strip()
        self._location = (
            os.getenv("MODEL_ARMOR_LOCATION") or os.getenv("GCP_REGION") or ""
        ).strip()
        self._template_id = os.getenv("MODEL_ARMOR_TEMPLATE_ID", "").strip()
        self._enabled = os.getenv("MODEL_ARMOR_ENABLED", "true").strip().lower() not in (
            "0",
            "false",
            "no",
            "off",
        )
        self._fail_on_error = os.getenv("MODEL_ARMOR_FAIL_ON_ERROR", "true").strip().lower() not in (
            "0",
            "false",
            "no",
            "off",
        )
        self._timeout_sec = float(os.getenv("MODEL_ARMOR_TIMEOUT_SEC", "15.0"))
        self._sse_scan_window_chars = max(64, MODEL_ARMOR_SSE_WINDOW_CHARS)
        self._sse_overlap_chars = min(max(0, MODEL_ARMOR_SSE_OVERLAP_CHARS), 8192)
        self._max_concurrency = max(1, MODEL_ARMOR_MAX_CONCURRENCY)
        self._sys_cache_ttl_sec = _parse_positive_int_env(
            "MODEL_ARMOR_VERDICT_CACHE_TTL_SEC", MODEL_ARMOR_SYS_CACHE_TTL_SEC
        )
        self._creds: Any = None
        self._creds_lock = asyncio.Lock()
        self._token_refresh_task: Optional[asyncio.Task[Any]] = None
        self._token_refresh_lead_sec: float = MODEL_ARMOR_TOKEN_REFRESH_LEAD_SEC
        self._token_refresh_failures: int = 0
        self._token_refresh_next_retry_monotonic: float = 0.0
        self._http_client: Any = None
        self._http_lock = asyncio.Lock()
        self._redis: Any = None
        self._ops_cache: Optional[Tuple[float, Dict[str, str]]] = None
        self._config_cache_ttl_sec: float = DEFAULT_CONFIG_CACHE_TTL_SEC
        self._known_enabled: bool = bool(
            self._enabled and self._template_id and (self._project_id or self._template_id.startswith("projects/"))
        )
        self._last_known_template_id: str = self._template_id

    async def shutdown(self) -> None:
        """Close the Model Armor httpx.AsyncClient cleanly on worker shutdown."""
        refresh_task = self._token_refresh_task
        self._token_refresh_task = None
        if refresh_task is not None and not refresh_task.done():
            refresh_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await refresh_task
        client = self._http_client
        self._http_client = None
        if client is not None and not getattr(client, "is_closed", False):
            aclose = getattr(client, "aclose", None)
            if callable(aclose):
                try:
                    await aclose()
                except Exception:
                    pass

    def _get_cache_redis(self) -> Any:
        """Return an already-available Redis handle for best-effort verdict caching without stalling."""
        if self._redis is not None:
            return self._redis
        budget_cb = globals().get("hierarchical_budget")
        if budget_cb is not None:
            if callable(getattr(budget_cb, "_is_redis_circuit_open", None)) and budget_cb._is_redis_circuit_open():
                return None
            return getattr(budget_cb, "_redis", None)
        return None

    def _record_live_ops_state(self, ops: Dict[str, str]) -> None:
        raw_mode = str(ops.get("model_armor_mode", "") or "").strip().lower()
        live_tpl = str(ops.get("model_armor_template_id", "") or "").strip()
        if raw_mode in ("disabled", "off", "none"):
            self._known_enabled = False
            return
        eff_tpl = live_tpl or self._template_id
        if self._enabled and eff_tpl:
            self._known_enabled = True
            self._last_known_template_id = eff_tpl

    async def _get_live_ops_settings(self) -> Dict[str, str]:
        """Read live `agy:ops:settings` hash from Redis (15s TTL cache, fail-closed when previously enabled)."""
        ops: Dict[str, str] = {}
        if self._redis is not None:
            now_mono = time.monotonic()
            if self._ops_cache is not None and now_mono < self._ops_cache[0]:
                ops = self._ops_cache[1]
            else:
                hgetall_fn = getattr(self._redis, "hgetall", None)
                if callable(hgetall_fn):
                    try:
                        raw = await hgetall_fn("agy:ops:settings")
                        ops = {str(k): str(v) for k, v in (raw or {}).items()} if isinstance(raw, dict) else {}
                        self._ops_cache = (now_mono + self._config_cache_ttl_sec, ops)
                        self._record_live_ops_state(ops)
                    except Exception as exc:
                        logger.warning("Failed to read agy:ops:settings from Redis: %s", exc)
                        if self._known_enabled and self._fail_on_error:
                            raise HTTPException(
                                status_code=503,
                                detail="Enterprise Model Armor policy store temporarily unavailable (fail-closed).",
                                headers=_build_rejection_headers(
                                    "MODEL_ARMOR_UNAVAILABLE",
                                    "model_armor_policy",
                                    extra={"Retry-After": "5"},
                                ),
                            ) from exc
                        ops = self._ops_cache[1] if self._ops_cache is not None else {}
        else:
            budget_cb = globals().get("hierarchical_budget")
            if budget_cb is not None and (
                getattr(budget_cb, "_redis", None) is not None
                or bool(os.getenv("REDIS_HOST", "").strip())
            ):
                if (
                    callable(getattr(budget_cb, "_is_redis_circuit_open", None))
                    and budget_cb._is_redis_circuit_open()
                ):
                    if self._known_enabled and self._fail_on_error:
                        raise HTTPException(
                            status_code=503,
                            detail="Enterprise Model Armor policy store temporarily unavailable (fail-closed).",
                            headers=_build_rejection_headers(
                                "MODEL_ARMOR_UNAVAILABLE",
                                "model_armor_policy",
                                extra={"Retry-After": "5"},
                            ),
                        )
                ops = await budget_cb._get_ops_settings()
                if (
                    callable(getattr(budget_cb, "_is_redis_circuit_open", None))
                    and budget_cb._is_redis_circuit_open()
                    and self._known_enabled
                    and self._fail_on_error
                ):
                    raise HTTPException(
                        status_code=503,
                        detail="Enterprise Model Armor policy store temporarily unavailable (fail-closed).",
                        headers=_build_rejection_headers(
                            "MODEL_ARMOR_UNAVAILABLE",
                            "model_armor_policy",
                            extra={"Retry-After": "5"},
                        ),
                    )
                if ops:
                    self._record_live_ops_state(ops)
        return ops

    async def _get_model_armor_mode(self) -> str:
        """Read live `model_armor_mode` from Redis `agy:ops:settings` (15s TTL cache)."""
        ops = await self._get_live_ops_settings()
        mode = str(ops.get("model_armor_mode", "enforce_mask")).strip().lower()
        if mode in ("disabled", "off", "none"):
            return "disabled"
        if mode in ("observe_only", "audit"):
            return "observe_only"
        if mode in ("enforce_mask", "enforce", "block"):
            return "enforce_mask"
        return "enforce_mask"

    async def _get_effective_template_id(self) -> str:
        """Read live `model_armor_template_id` from Redis `agy:ops:settings`, falling back to env var."""
        ops = await self._get_live_ops_settings()
        live_tpl = str(ops.get("model_armor_template_id", "") or "").strip()
        return live_tpl or self._template_id

    async def _get_template_updated_at(self) -> str:
        """Read live `model_armor_template_updated_at` from Redis `agy:ops:settings` (empty if absent)."""
        ops = await self._get_live_ops_settings()
        return str(ops.get("model_armor_template_updated_at", "") or "").strip()

    async def _get_tool_result_pi_action(self) -> str:
        """Read live `model_armor_tool_result_pi_action` from Redis `agy:ops:settings` (default `leave_out`)."""
        ops = await self._get_live_ops_settings()
        raw = str(ops.get("model_armor_tool_result_pi_action", "") or "").strip().lower()
        return "stop_call" if raw == "stop_call" else "leave_out"

    @staticmethod
    def _extract_location_from_template(tpl: str) -> str:
        m = _MA_TEMPLATE_LOCATION_RE.match((tpl or "").strip())
        return m.group(1).strip() if m else ""

    def _resolve_location(self, tpl: str) -> str:
        if tpl.startswith("projects/"):
            parsed_loc = self._extract_location_from_template(tpl)
            if parsed_loc:
                return parsed_loc
        if self._location:
            return self._location
        env_loc = (os.getenv("MODEL_ARMOR_LOCATION") or os.getenv("GCP_REGION") or "").strip()
        return env_loc or "global"

    def _is_configured(self, template_override: Optional[str] = None) -> bool:
        tpl = (template_override if template_override is not None else self._template_id).strip()
        if not self._enabled or not tpl:
            return False
        if tpl.startswith("projects/"):
            return True
        return bool(self._project_id)

    def _endpoint_url(self, method: str, template_override: Optional[str] = None) -> str:
        tpl = (template_override if template_override is not None else self._template_id).strip()
        loc = self._resolve_location(tpl)
        if loc == "global":
            host = "https://modelarmor.googleapis.com"
        else:
            host = f"https://modelarmor.{loc}.rep.googleapis.com"
        if tpl.startswith("projects/"):
            return f"{host}/v1/{tpl}:{method}"
        return (
            f"{host}/v1/projects/{self._project_id}/locations/{loc}"
            f"/templates/{tpl}:{method}"
        )

    @staticmethod
    def _is_native_genai_request(data: Any, call_type: str = "") -> bool:
        if not isinstance(data, dict):
            return False
        if isinstance(data.get("contents"), list):
            return True
        if isinstance(data.get("systemInstruction"), dict) or isinstance(
            data.get("system_instruction"), dict
        ):
            return True
        proxy_req = data.get("proxy_server_request")
        if isinstance(proxy_req, dict):
            url = str(proxy_req.get("url") or proxy_req.get("path") or "")
            if (
                "/v1beta/models/" in url
                or ":generateContent" in url
                or ":streamGenerateContent" in url
            ):
                return True
        ct = str(call_type or "").lower()
        return "generate_content" in ct or "google_genai" in ct

    @staticmethod
    def _is_non_native_chat_request(data: Any, call_type: str = "") -> bool:
        if not isinstance(data, dict):
            return False
        if _is_responses_request(data, call_type):
            return True
        if isinstance(data.get("messages"), list):
            return True
        if isinstance(data.get("system"), (str, list)):
            return True
        proxy_req = data.get("proxy_server_request")
        if isinstance(proxy_req, dict):
            url = str(proxy_req.get("url") or proxy_req.get("path") or "").lower()
            if "/chat/completions" in url or "/v1/messages" in url or url.endswith("/messages"):
                return True
        ct = str(call_type or "").lower()
        return ct in ("completion", "acompletion", "anthropic_messages", "messages")

    @classmethod
    def _is_scannable_request(cls, data: Any, call_type: str = "") -> bool:
        if cls._is_native_genai_request(data, call_type) or cls._is_non_native_chat_request(
            data, call_type
        ):
            return True
        if not isinstance(data, dict):
            return False
        ct = str(call_type or "").strip().lower()
        if ct in ("aembedding", "embedding", "atext_completion", "text_completion"):
            return True
        proxy_req = data.get("proxy_server_request")
        if isinstance(proxy_req, dict):
            url = str(proxy_req.get("url") or proxy_req.get("path") or "").lower()
            if "/v1/embeddings" in url or "/v1/completions" in url:
                return True
        if data.get("contents") is not None and not isinstance(data.get("contents"), list):
            return True
        if isinstance(data.get("systemInstruction"), str) or isinstance(
            data.get("system_instruction"), str
        ):
            return True
        return data.get("input") is not None or data.get("prompt") is not None

    @staticmethod
    def _creds_seconds_until_expiry(creds: Any) -> Optional[float]:
        """Return seconds remaining until `creds.expiry` (handles naive or aware UTC datetimes)."""
        expiry = getattr(creds, "expiry", None)
        if expiry is None:
            return None
        if isinstance(expiry, dt.datetime):
            expiry_utc = (
                expiry.replace(tzinfo=dt.timezone.utc)
                if expiry.tzinfo is None
                else expiry.astimezone(dt.timezone.utc)
            )
            return (expiry_utc - dt.datetime.now(dt.timezone.utc)).total_seconds()
        if isinstance(expiry, (int, float)):
            return float(expiry) - time.time()
        return None

    def _schedule_background_token_refresh(self) -> None:
        """Start at most one background OAuth refresh task without blocking callers."""
        existing = self._token_refresh_task
        if existing is not None and not existing.done():
            return
        if time.monotonic() < self._token_refresh_next_retry_monotonic:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task = loop.create_task(
            self._refresh_access_token_background(),
            name="agy-ma-token-refresh",
        )
        self._token_refresh_task = task

        def _clear(done_task: asyncio.Task[Any]) -> None:
            if self._token_refresh_task is done_task:
                self._token_refresh_task = None

        task.add_done_callback(_clear)

    async def _refresh_access_token_background(self) -> None:
        """Refresh Model Armor ADC credentials on the dedicated auth executor before expiry."""
        try:
            async with self._creds_lock:
                creds = self._creds
                if creds is None or GoogleAuthRequest is None:
                    return
                remaining = self._creds_seconds_until_expiry(creds)
                is_valid = bool(getattr(creds, "valid", False)) and not bool(
                    getattr(creds, "expired", True)
                )
                if is_valid and remaining is not None and remaining > self._token_refresh_lead_sec:
                    self._token_refresh_failures = 0
                    self._token_refresh_next_retry_monotonic = 0.0
                    return
                loop = asyncio.get_running_loop()
                await loop.run_in_executor(
                    _get_auth_refresh_executor(),
                    lambda: creds.refresh(GoogleAuthRequest()),
                )
                self._token_refresh_failures = 0
                self._token_refresh_next_retry_monotonic = 0.0
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self._token_refresh_failures += 1
            delay = min(
                MODEL_ARMOR_TOKEN_REFRESH_BACKOFF_MAX_SEC,
                MODEL_ARMOR_TOKEN_REFRESH_BACKOFF_BASE_SEC
                * (2 ** (self._token_refresh_failures - 1)),
            )
            self._token_refresh_next_retry_monotonic = time.monotonic() + delay
            logger.warning(
                "Background Model Armor OAuth token refresh failed (attempt %d, backoff %.0fs): %s",
                self._token_refresh_failures,
                delay,
                exc,
            )

    async def _get_access_token(self) -> str:
        # Fast path: serve a valid cached token without waiting behind an in-flight background
        # refresh, and kick off early renewal once `<= _token_refresh_lead_sec` (default 300s) remain.
        cached_creds = self._creds
        if (
            cached_creds is not None
            and getattr(cached_creds, "valid", False)
            and not getattr(cached_creds, "expired", True)
        ):
            cached_token = getattr(cached_creds, "token", None)
            if cached_token:
                remaining = self._creds_seconds_until_expiry(cached_creds)
                if remaining is not None and remaining <= self._token_refresh_lead_sec:
                    self._schedule_background_token_refresh()
                return str(cached_token)

        async with self._creds_lock:
            auth_executor = _get_auth_refresh_executor()
            if self._creds is None:
                if google is None:
                    raise RuntimeError("google-auth package is not installed")
                loop = asyncio.get_running_loop()
                creds, _ = await loop.run_in_executor(
                    auth_executor,
                    lambda: google.auth.default(
                        scopes=["https://www.googleapis.com/auth/cloud-platform"]
                    ),
                )
                self._creds = creds
            if not getattr(self._creds, "valid", False) or getattr(self._creds, "expired", True):
                if GoogleAuthRequest is None:
                    raise RuntimeError("google.auth.transport.requests is not available")
                loop = asyncio.get_running_loop()
                creds_ref = self._creds
                await loop.run_in_executor(
                    auth_executor, lambda: creds_ref.refresh(GoogleAuthRequest())
                )
                self._token_refresh_failures = 0
                self._token_refresh_next_retry_monotonic = 0.0
            else:
                remaining = self._creds_seconds_until_expiry(self._creds)
                if remaining is not None and remaining <= self._token_refresh_lead_sec:
                    self._schedule_background_token_refresh()
            token = getattr(self._creds, "token", None)
            if not token:
                raise RuntimeError("Unable to obtain GCP access token for Model Armor")
            return str(token)

    async def _get_http_client(self) -> Any:
        if self._http_client is not None and not getattr(self._http_client, "is_closed", False):
            return self._http_client
        async with self._http_lock:
            if self._http_client is not None and not getattr(self._http_client, "is_closed", False):
                return self._http_client
            if httpx is None:
                raise RuntimeError("httpx package is not installed")
            self._http_client = httpx.AsyncClient(timeout=self._timeout_sec)
            return self._http_client

    @staticmethod
    def _extract_retry_after_seconds(obj: Any) -> Optional[float]:
        """Parse a numeric `Retry-After` header (in seconds) from a response or exception, if present."""
        if obj is None:
            return None
        headers = getattr(obj, "headers", None)
        if not headers:
            return None
        raw: Any = None
        if hasattr(headers, "get"):
            raw = headers.get("retry-after")
            if raw is None:
                raw = headers.get("Retry-After")
        if raw is None and isinstance(headers, Mapping):
            for k, v in headers.items():
                if str(k).lower() == "retry-after":
                    raw = v
                    break
        if raw is None:
            return None
        try:
            val = float(str(raw).strip())
            return val if math.isfinite(val) and val >= 0.0 else None
        except ValueError:
            return None

    @staticmethod
    def _response_has_resource_exhausted(resp: Any) -> bool:
        """Return True when an HTTP response body reports `RESOURCE_EXHAUSTED`."""
        if resp is None:
            return False
        raw_text = getattr(resp, "text", None)
        if isinstance(raw_text, str) and "RESOURCE_EXHAUSTED" in raw_text.upper():
            return True
        json_fn = getattr(resp, "json", None)
        if callable(json_fn):
            try:
                body = json_fn()
                if isinstance(body, dict) and "RESOURCE_EXHAUSTED" in json.dumps(body).upper():
                    return True
            except Exception:
                pass
        return False

    @staticmethod
    def _compute_retry_delay(
        attempt: int,
        retry_after_sec: Optional[float],
        total_slept: float,
    ) -> Optional[float]:
        """Compute bounded backoff delay for retry `attempt`, honoring `Retry-After` when <= 1.0s."""
        remaining = MODEL_ARMOR_RETRY_MAX_BUDGET_SEC - total_slept
        if remaining <= 0.0:
            return None
        if retry_after_sec is not None and 0.0 <= retry_after_sec <= MODEL_ARMOR_RETRY_AFTER_CAP_SEC:
            delay = retry_after_sec
        else:
            delay = MODEL_ARMOR_RETRY_BACKOFFS_SEC[attempt] + random.uniform(0.0, 0.08)
        return min(delay, remaining)

    @classmethod
    def _is_rate_limited_error(cls, exc: BaseException) -> bool:
        if getattr(exc, "_agy_ma_rate_limited", False):
            return True
        exc_resp = getattr(exc, "response", None)
        status = getattr(exc, "status_code", None)
        if status is None and exc_resp is not None:
            status = getattr(exc_resp, "status_code", None)
        if status == 429:
            return True
        if "RESOURCE_EXHAUSTED" in str(exc).upper():
            return True
        return exc_resp is not None and cls._response_has_resource_exhausted(exc_resp)

    @staticmethod
    def _got_no_answer(exc: BaseException, status: Any) -> bool:
        """True after a timeout or a broken connection, when there is no verdict at all."""
        return (
            status == 504
            or isinstance(exc, (TimeoutError, ConnectionError))
            or (httpx is not None and isinstance(exc, httpx.TransportError))
        )

    @staticmethod
    def _mark_rate_limited(exc: BaseException, retry_after_sec: Optional[float] = None) -> None:
        try:
            setattr(exc, "_agy_ma_rate_limited", True)
            if retry_after_sec is not None:
                setattr(exc, "_agy_ma_retry_after", retry_after_sec)
        except Exception:
            pass

    async def _call_model_armor(self, method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        token = await self._get_access_token()
        client = await self._get_http_client()
        template_id = await self._get_effective_template_id()
        url = self._endpoint_url(method, template_id)
        req_headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        }
        max_retries = len(MODEL_ARMOR_RETRY_BACKOFFS_SEC)
        total_slept = 0.0
        for attempt in range(max_retries + 1):
            resp: Any = None
            status_code: Any = None
            try:
                resp = await client.post(url, headers=req_headers, json=payload)
                status_code = getattr(resp, "status_code", 200)
                if status_code in (429, 503):
                    is_rate_limited = status_code == 429 or self._response_has_resource_exhausted(resp)
                    retry_after_sec = self._extract_retry_after_seconds(resp)
                    if attempt < max_retries:
                        delay = self._compute_retry_delay(attempt, retry_after_sec, total_slept)
                        if delay is not None:
                            total_slept += delay
                            await asyncio.sleep(delay)
                            continue
                    try:
                        resp.raise_for_status()
                    except Exception as status_exc:
                        if is_rate_limited:
                            self._mark_rate_limited(status_exc, retry_after_sec)
                        raise
                    err = RuntimeError(f"Model Armor HTTP {status_code}")
                    if is_rate_limited:
                        self._mark_rate_limited(err, retry_after_sec)
                    raise err
                resp.raise_for_status()
                body = resp.json()
                if not isinstance(body, dict):
                    raise RuntimeError("Unexpected non-JSON-object response from Model Armor")
                return body
            except Exception as exc:
                if status_code in (429, 503):
                    raise
                exc_resp = getattr(exc, "response", None)
                exc_status = getattr(exc, "status_code", None)
                if exc_status is None and exc_resp is not None:
                    exc_status = getattr(exc_resp, "status_code", None)
                is_rate_limited = self._is_rate_limited_error(exc)
                # An answer is already paid for, so it is not cut before a lost check was tried again.
                is_lost_check = (
                    attempt == 0
                    and method == "sanitizeModelResponse"
                    and self._got_no_answer(exc, exc_status)
                )
                if not (is_rate_limited or exc_status == 503 or is_lost_check):
                    raise
                retry_after_sec = self._extract_retry_after_seconds(exc_resp or exc)
                if attempt < max_retries:
                    delay = self._compute_retry_delay(attempt, retry_after_sec, total_slept)
                    if delay is not None:
                        total_slept += delay
                        await asyncio.sleep(delay)
                        continue
                if is_rate_limited:
                    self._mark_rate_limited(exc, retry_after_sec)
                raise
        raise RuntimeError("Model Armor request exhausted retries")

    @staticmethod
    def _has_match_found(node: Any) -> bool:
        """Recursively check whether any nested filter result dict reports MATCH_FOUND."""
        if isinstance(node, dict):
            if str(node.get("matchState") or "").upper() == "MATCH_FOUND":
                return True
            return any(
                NativeGenAIModelArmorCallback._has_match_found(v) for v in node.values()
            )
        if isinstance(node, list):
            return any(NativeGenAIModelArmorCallback._has_match_found(v) for v in node)
        return False

    @staticmethod
    def _has_execution_skipped(node: Any) -> bool:
        """Recursively check whether any nested filter result dict reports EXECUTION_SKIPPED."""
        if isinstance(node, dict):
            if str(node.get("executionState") or "").upper() == "EXECUTION_SKIPPED":
                return True
            return any(
                NativeGenAIModelArmorCallback._has_execution_skipped(v) for v in node.values()
            )
        if isinstance(node, list):
            return any(NativeGenAIModelArmorCallback._has_execution_skipped(v) for v in node)
        return False

    @staticmethod
    def _is_only_pi_and_jailbreak(filters: List[str]) -> bool:
        return bool(filters) and all(f == "pi_and_jailbreak" for f in filters)

    @classmethod
    def _evaluate_sanitization_result(
        cls,
        api_resp: Dict[str, Any],
        original_text: str,
        *,
        direction: str = "prompt",
    ) -> Tuple[str, str, List[str]]:
        """Interpret Model Armor sanitizationResult into (verdict, text, matched_filters).

        Verdicts:
          - "BLOCKED": non-SDP violation (PI/jailbreak on prompt, RAI, CSAM, malicious URI),
                       SDP match without a de-identified text replacement, or any filter
                       whose execution was skipped (EXECUTION_SKIPPED / PARTIAL without detail).
          - "MASKED":  SDP deidentifyResult matched and produced replacement text, with
                       zero blocking filter violations.
          - "PASS":    No blocking or masking filters matched (on `direction="response"`,
                       `pi_and_jailbreak` is recorded in `matched_filters` without blocking).
        """
        san = api_resp.get("sanitizationResult")
        if not isinstance(san, dict):
            raise RuntimeError("Missing sanitizationResult in Model Armor response")

        invocation_result = str(san.get("invocationResult") or "SUCCESS").upper()
        if invocation_result == "FAILURE":
            raise RuntimeError("Model Armor invocationResult=FAILURE")

        overall_match = str(san.get("filterMatchState") or "NO_MATCH_FOUND").upper()
        filter_results = san.get("filterResults")
        if not isinstance(filter_results, dict):
            filter_results = {}

        blocked_filters: List[str] = []
        recorded_findings: List[str] = []
        sdp_masked = False
        sanitized_text = original_text
        sdp_info_types: List[str] = []

        for filter_name, filter_val in filter_results.items():
            fname = str(filter_name)
            if fname == "sdp":
                if cls._has_execution_skipped(filter_val):
                    blocked_filters.append("sdp_skipped")
                sdp_inner = (
                    filter_val.get("sdpFilterResult", filter_val)
                    if isinstance(filter_val, dict)
                    else {}
                )
                if not isinstance(sdp_inner, dict):
                    continue
                deidentify = sdp_inner.get("deidentifyResult")
                if isinstance(deidentify, dict):
                    deid_state = str(deidentify.get("matchState") or "").upper()
                    if deid_state == "MATCH_FOUND":
                        deid_data = deidentify.get("data")
                        masked_candidate = (
                            deid_data.get("text") if isinstance(deid_data, dict) else None
                        )
                        if isinstance(masked_candidate, str):
                            sdp_masked = True
                            sanitized_text = masked_candidate
                            sdp_info_types = [
                                str(t) for t in (deidentify.get("infoTypes") or [])
                            ]
                        else:
                            blocked_filters.append("sdp")
                inspect = sdp_inner.get("inspectResult")
                if isinstance(inspect, dict) and not sdp_masked:
                    if str(inspect.get("matchState") or "").upper() == "MATCH_FOUND":
                        blocked_filters.append("sdp")
            else:
                if cls._has_execution_skipped(filter_val):
                    blocked_filters.append(f"{fname}_skipped")
                if cls._has_match_found(filter_val):
                    if direction == "response" and fname == "pi_and_jailbreak":
                        if fname not in recorded_findings:
                            recorded_findings.append(fname)
                    else:
                        blocked_filters.append(fname)

        if invocation_result == "PARTIAL" and not any(
            f.endswith("_skipped") for f in blocked_filters
        ):
            blocked_filters.append("model_armor_partial")

        if blocked_filters:
            all_blocked = list(blocked_filters)
            for rf in recorded_findings:
                if rf not in all_blocked:
                    all_blocked.append(rf)
            return "BLOCKED", "", all_blocked
        if sdp_masked:
            masked_filters = list(sdp_info_types or ["sdp"])
            for rf in recorded_findings:
                if rf not in masked_filters:
                    masked_filters.append(rf)
            return "MASKED", sanitized_text, masked_filters
        if overall_match == "MATCH_FOUND":
            if recorded_findings:
                return "PASS", original_text, list(recorded_findings)
            return "BLOCKED", "", ["model_armor_match"]
        if recorded_findings:
            return "PASS", original_text, list(recorded_findings)
        return "PASS", original_text, []

    @staticmethod
    def _system_cache_key(
        effective_tpl: str,
        text: str,
        template_updated_at: str = "",
    ) -> str:
        updated = str(template_updated_at or "").strip()
        material = f"{effective_tpl}@{updated}:{text}" if updated else f"{effective_tpl}:{text}"
        digest = hashlib.sha256(material.encode("utf-8")).hexdigest()
        # An older result ("v1") may still mask the address of the Copilot bot.
        version = "v2" if next(_find_copilot_bot_emails(text), None) else "v1"
        return f"agy:ma:{version}:{digest}"

    @staticmethod
    def _serialize_cached_verdict(
        verdict: str,
        sanitized_text: str,
        filters: List[str],
        *,
        tool_result_pi_withheld: bool = False,
    ) -> str:
        if verdict == "PASS":
            # Never store a copy of clean prompt text in Redis.
            payload: Dict[str, Any] = {"verdict": "PASS", "filters": list(filters)}
        else:
            payload = {
                "verdict": verdict,
                "sanitized_text": sanitized_text,
                "filters": list(filters),
            }
            if tool_result_pi_withheld:
                payload["tool_result_pi_withheld"] = True
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

    @staticmethod
    def _parse_cached_verdict(
        raw: Any,
        original_text: str,
        *,
        is_tool_result: bool = False,
        tool_result_pi_action: str = "leave_out",
        observe_only: bool = False,
    ) -> Optional[Tuple[str, str, List[str]]]:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        if not isinstance(raw, str) or not raw.strip():
            return None
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            return None
        verdict = str(parsed.get("verdict") or "")
        if verdict not in ("PASS", "MASKED", "BLOCKED"):
            return None
        filters = [str(f) for f in (parsed.get("filters") or [])]
        if verdict == "PASS":
            sanitized_text = (
                str(parsed["sanitized_text"]) if "sanitized_text" in parsed else original_text
            )
            return verdict, sanitized_text, filters
        if parsed.get("tool_result_pi_withheld"):
            if not is_tool_result or tool_result_pi_action != "leave_out" or observe_only:
                return "BLOCKED", "", filters or ["pi_and_jailbreak"]
        sanitized_text = str(parsed.get("sanitized_text", original_text))
        return verdict, sanitized_text, filters

    async def _renew_cached_verdict_ttls(self, keys: List[str]) -> None:
        """Best-effort TTL renewal for verdict cache hits (pipelined when supported)."""
        if not keys or self._sys_cache_ttl_sec <= 0:
            return
        r = self._get_cache_redis()
        if r is None:
            return
        expire_fn = getattr(r, "expire", None)
        if not callable(expire_fn):
            return
        unique_keys = list(dict.fromkeys(keys))
        pipeline_fn = getattr(r, "pipeline", None)
        if len(unique_keys) > 1 and callable(pipeline_fn):
            try:
                pipe = pipeline_fn(transaction=False)
                if callable(getattr(pipe, "expire", None)):
                    for key in unique_keys:
                        pipe.expire(key, self._sys_cache_ttl_sec)
                    await pipe.execute()
                    return
            except Exception:
                pass
        for key in unique_keys:
            try:
                await expire_fn(key, self._sys_cache_ttl_sec)
            except Exception:
                pass

    async def _get_cached_system_verdict(
        self,
        effective_tpl: str,
        text: str,
        *,
        template_updated_at: str = "",
        is_tool_result: bool = False,
        tool_result_pi_action: str = "leave_out",
        observe_only: bool = False,
    ) -> Optional[Tuple[str, str, List[str]]]:
        r = self._get_cache_redis()
        if r is None:
            return None
        get_fn = getattr(r, "get", None)
        if not callable(get_fn):
            return None
        key = self._system_cache_key(effective_tpl, text, template_updated_at)
        try:
            raw = await get_fn(key)
            parsed = self._parse_cached_verdict(
                raw,
                text,
                is_tool_result=is_tool_result,
                tool_result_pi_action=tool_result_pi_action,
                observe_only=observe_only,
            )
            if parsed is not None:
                await self._renew_cached_verdict_ttls([key])
            return parsed
        except Exception:
            return None

    async def _get_cached_verdicts_batch(
        self,
        effective_tpl: str,
        entries: List[Tuple[int, Dict[str, Any]]],
        *,
        template_updated_at: str = "",
        tool_result_pi_action: str = "leave_out",
        observe_only: bool = False,
    ) -> Dict[int, Tuple[str, str, List[str]]]:
        """Fetch cached verdicts for multiple items using one MGET call and renew hit TTLs."""
        if not entries:
            return {}
        r = self._get_cache_redis()
        if r is None:
            return {}
        mget_fn = getattr(r, "mget", None)
        get_fn = getattr(r, "get", None)
        if not callable(mget_fn) and not callable(get_fn):
            return {}

        item_keys: List[Tuple[int, Dict[str, Any], str]] = []
        unique_keys: List[str] = []
        seen_keys: Set[str] = set()
        for idx, item in entries:
            key = self._system_cache_key(effective_tpl, item["text"], template_updated_at)
            item_keys.append((idx, item, key))
            if key not in seen_keys:
                seen_keys.add(key)
                unique_keys.append(key)

        raw_by_key: Dict[str, Any] = {}
        try:
            if callable(mget_fn):
                raw_vals = await mget_fn(unique_keys)
                if isinstance(raw_vals, (list, tuple)) and len(raw_vals) == len(unique_keys):
                    raw_by_key = dict(zip(unique_keys, raw_vals))
            else:
                for key in unique_keys:
                    raw_by_key[key] = await get_fn(key)  # type: ignore[misc]
        except Exception:
            return {}

        hits: Dict[int, Tuple[str, str, List[str]]] = {}
        hit_keys: List[str] = []
        for idx, item, key in item_keys:
            raw = raw_by_key.get(key)
            if raw is None:
                continue
            try:
                parsed = self._parse_cached_verdict(
                    raw,
                    item["text"],
                    is_tool_result=bool(item.get("is_tool_result")),
                    tool_result_pi_action=tool_result_pi_action,
                    observe_only=observe_only,
                )
            except Exception:
                parsed = None
            if parsed is not None:
                hits[idx] = parsed
                hit_keys.append(key)

        if hit_keys:
            await self._renew_cached_verdict_ttls(hit_keys)
        return hits

    async def _set_cached_system_verdict(
        self,
        effective_tpl: str,
        text: str,
        verdict: str,
        sanitized_text: str,
        filters: List[str],
        *,
        template_updated_at: str = "",
        tool_result_pi_withheld: bool = False,
    ) -> None:
        r = self._get_cache_redis()
        if r is None:
            return
        set_fn = getattr(r, "set", None)
        if not callable(set_fn):
            return
        key = self._system_cache_key(effective_tpl, text, template_updated_at)
        payload = self._serialize_cached_verdict(
            verdict,
            sanitized_text,
            filters,
            tool_result_pi_withheld=tool_result_pi_withheld,
        )
        try:
            await set_fn(key, payload, ex=self._sys_cache_ttl_sec)
        except Exception:
            pass

    async def _set_cached_verdicts_batch(
        self,
        effective_tpl: str,
        entries: List[Tuple[str, str, str, List[str], bool]],
        *,
        template_updated_at: str = "",
    ) -> None:
        """Persist multiple verdicts with TTL, pipelining when the Redis client supports it."""
        if not entries:
            return
        r = self._get_cache_redis()
        if r is None:
            return
        set_fn = getattr(r, "set", None)
        if not callable(set_fn):
            return
        prepared: Dict[str, str] = {}
        for text, verdict, sanitized_text, filters, withheld in entries:
            key = self._system_cache_key(effective_tpl, text, template_updated_at)
            prepared[key] = self._serialize_cached_verdict(
                verdict,
                sanitized_text,
                filters,
                tool_result_pi_withheld=withheld,
            )
        pipeline_fn = getattr(r, "pipeline", None)
        if len(prepared) > 1 and callable(pipeline_fn):
            try:
                pipe = pipeline_fn(transaction=False)
                if callable(getattr(pipe, "set", None)):
                    for key, payload in prepared.items():
                        pipe.set(key, payload, ex=self._sys_cache_ttl_sec)
                    await pipe.execute()
                    return
            except Exception:
                pass
        for key, payload in prepared.items():
            try:
                await set_fn(key, payload, ex=self._sys_cache_ttl_sec)
            except Exception:
                pass

    async def _sanitize_text(
        self,
        method: str,
        text: str,
        *,
        direction: Optional[str] = None,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
        handle_unavailable: bool = True,
    ) -> Tuple[str, str, List[str]]:
        if not text:
            return "PASS", text, []
        eff_method = method
        if not eff_method and direction:
            eff_method = (
                "sanitizeUserPrompt" if direction == "prompt" else "sanitizeModelResponse"
            )
        if direction == "prompt":
            body_key = "userPromptData"
        elif direction == "response":
            body_key = "modelResponseData"
        else:
            body_key = (
                "userPromptData" if eff_method == "sanitizeUserPrompt" else "modelResponseData"
            )
        stage = "prompt" if body_key == "userPromptData" else "response"
        scan_text, bot_emails = _hide_copilot_bot_emails(text)
        try:
            api_resp = await self._call_model_armor(eff_method, {body_key: {"text": scan_text}})
            verdict, sanitized_text, filters = self._evaluate_sanitization_result(
                api_resp, text, direction=stage
            )
            return verdict, _restore_copilot_bot_emails(sanitized_text, bot_emails), filters
        except HTTPException as exc:
            if handle_unavailable and exc.status_code == 503 and isinstance(request_data, dict):
                await self._handle_model_armor_unavailable(
                    user_api_key_dict=user_api_key_dict,
                    data=request_data,
                    stage=stage,
                )
            raise
        except Exception as exc:
            logger.exception("Native GenAI Model Armor %s failed: %s", eff_method, exc)
            if self._fail_on_error:
                is_rate_limited = self._is_rate_limited_error(exc)
                error_code = (
                    "MODEL_ARMOR_RATE_LIMITED" if is_rate_limited else "MODEL_ARMOR_UNAVAILABLE"
                )
                event_name = "model_armor_quota_exceeded" if is_rate_limited else None
                upstream_ra = getattr(exc, "_agy_ma_retry_after", None)
                if upstream_ra is None:
                    upstream_ra = self._extract_retry_after_seconds(
                        getattr(exc, "response", None) or exc
                    )
                retry_after_hdr = (
                    str(max(1, min(60, int(math.ceil(float(upstream_ra))))))
                    if isinstance(upstream_ra, (int, float)) and upstream_ra > 0
                    else "5"
                )
                if handle_unavailable:
                    if isinstance(request_data, dict):
                        await self._handle_model_armor_unavailable(
                            user_api_key_dict=user_api_key_dict,
                            data=request_data,
                            stage=stage,
                            error_code=error_code,
                            event=event_name,
                        )
                    elif is_rate_limited:
                        _log_structured(
                            "ERROR",
                            f"Model Armor quota exceeded during {stage} scan (fail-closed 503)",
                            event="model_armor_quota_exceeded",
                            error_code="MODEL_ARMOR_RATE_LIMITED",
                            triggered_scope=f"model_armor_{stage}",
                            http_status=503,
                        )
                detail = (
                    "Enterprise Model Armor quota temporarily exceeded (fail-closed)."
                    if is_rate_limited
                    else "Enterprise Model Armor guardrail temporarily unavailable (fail-closed)."
                )
                raise HTTPException(
                    status_code=503,
                    detail=detail,
                    headers=_build_rejection_headers(
                        error_code,
                        f"model_armor_{stage}",
                        extra={"Retry-After": retry_after_hdr},
                    ),
                ) from exc
            return "PASS", text, []

    async def _handle_model_armor_unavailable(
        self,
        *,
        user_api_key_dict: Any,
        data: Dict[str, Any],
        stage: str,
        response_obj: Any = None,
        streamed_output_chars: int = 0,
        streamed_thinking_chars: int = 0,
        error_code: str = "MODEL_ARMOR_UNAVAILABLE",
        event: Optional[str] = None,
    ) -> None:
        """Settle pre-call inflight reservation and emit FinOps 503 telemetry on Model Armor outage.

        On `stage="response"`, the upstream LLM already generated tokens, so consumed token cost
        is settled honestly rather than unconditionally refunding to $0.00.
        """
        if not isinstance(data, dict):
            return
        budget_cb = globals().get("hierarchical_budget")
        ctx = _resolve_global_trusted_ctx(data)
        if (ctx is not None and ctx.get("_ma_503_handled")) or _lookup_metadata_key(
            data, "_agy_ma_503_handled"
        ):
            return
        if ctx is not None:
            ctx["_ma_503_handled"] = True
        _sync_metadata_key(data, "_agy_ma_503_handled", _InternalFlag(1))

        ma_state = _resolve_trusted_ma_state(data, ctx=ctx)
        model_armor_ms: Optional[int] = None
        if ma_state is not None:
            total_ma = float(ma_state.get("prompt_ms") or 0.0) + float(
                ma_state.get("response_ms") or 0.0
            )
            if total_ma > 0:
                model_armor_ms = int(round(total_ma))

        actual_micro_usd = 0
        actual_tokens: Tuple[int, int, int, int] = (0, 0, 0, 0)
        actual_total_tokens_for_tpm = 0
        extracted_trace_id, extracted_span_id = _extract_trace_context(data)
        already_emitted = False
        if ctx is not None and ctx.get("hierarchy"):
            hierarchy = ctx["hierarchy"]
            request_id = str(ctx.get("request_id") or uuid.uuid4())
            trace_id = _normalize_trace_id(ctx.get("trace_id")) or extracted_trace_id
            span_id = str(ctx.get("span_id") or extracted_span_id)
            requested_model = str(
                ctx.get("requested_model")
                or _extract_requested_model(data, default="unknown")
            )
            served_model = str(ctx.get("served_model") or requested_model)
            started_ms = int(ctx.get("started_at_ms") or int(time.time() * 1000))
            latency_ms = max(int(time.time() * 1000) - started_ms, 0)
            auth_method = str(ctx.get("auth_method") or _extract_auth_method(user_api_key_dict))
            client_surface = str(
                ctx.get("client_surface") or _extract_client_surface(data, user_api_key_dict)
            )
            budget_check_ms = ctx.get("budget_check_ms")
            ttft_ms = ctx.get("ttft_ms")
            already_emitted = not _claim_finops_emit(ctx)

            if stage == "response":
                stream_usage = _resolve_trusted_stream_usage(data, ctx=ctx)
                usage_info = HierarchicalBudgetCallback._extract_usage_details(
                    response_obj,
                    stream_usage=stream_usage,
                    wire_protocol=(
                        (ctx.get("request_wire_protocol") or ctx.get("wire_protocol"))
                        if ctx
                        else HierarchicalBudgetCallback._infer_request_wire_protocol(data, "", None)
                    ),
                )
                in_t = usage_info["input_tokens"]
                out_t = usage_info["output_tokens"]
                cache_t = usage_info["cached_tokens"]
                think_t = usage_info["thinking_tokens"]
                cache_create_t = usage_info["cache_creation_tokens"]
                usage_fmt = usage_info["usage_format"]
                if not (in_t or out_t or cache_t or think_t or cache_create_t):
                    est_out_chars = max(
                        int(streamed_output_chars or 0),
                        int(ctx.get("streamed_output_chars") or 0),
                        len(str((ma_state or {}).get("sanitized_response") or "")),
                        len(HierarchicalBudgetCallback._extract_response_text(response_obj)),
                    )
                    est_think_chars = max(
                        int(streamed_thinking_chars or 0),
                        int(ctx.get("streamed_thinking_chars") or 0),
                    )
                    if est_out_chars > 0 or est_think_chars > 0:
                        in_t = int(ctx.get("prompt_est_input_tokens") or 0)
                        if in_t > 0 and budget_cb is not None:
                            cached_share = await budget_cb._lookup_cached_share_best_effort(
                                ctx, served_model
                            )
                            cache_t = int(round(in_t * cached_share))
                        out_t = (est_out_chars + 3) // 4 if est_out_chars > 0 else 0
                        think_t = (est_think_chars + 3) // 4 if est_think_chars > 0 else 0
                        usage_fmt = "genai"
                        ctx["_usage_estimated"] = True
                if in_t or out_t or cache_t or think_t or cache_create_t:
                    pricing_ovr = None
                    if budget_cb is not None:
                        for cand in _model_lookup_candidates(served_model):
                            cached_m = budget_cb._model_cache.get(cand)
                            if cached_m is not None and cached_m[1] is not None:
                                pricing_ovr = cached_m[1]
                                break
                    actual_micro_usd = HierarchicalBudgetCallback._compute_cost_micro_usd(
                        served_model,
                        in_t,
                        out_t,
                        cache_t,
                        think_t,
                        pricing_override=pricing_ovr,
                        usage_format=usage_fmt,
                        cache_creation_tokens=cache_create_t,
                    )
                    actual_tokens = (
                        in_t,
                        cache_t,
                        _exclusive_output_tokens(out_t, think_t, usage_fmt),
                        think_t,
                    )
                    actual_total_tokens_for_tpm = _total_tokens_for_tpm(
                        in_t, out_t, cache_t, think_t, cache_create_t, usage_fmt
                    )

            if budget_cb is not None and not ctx.get("_settled"):
                try:
                    ctx["_actual_tokens_for_tpm"] = actual_total_tokens_for_tpm
                    await budget_cb._settle_once(ctx, actual_micro_usd)
                except Exception as exc:
                    logger.warning(
                        "Failed to settle inflight reservation after Model Armor 503: %s",
                        exc,
                    )
        else:
            hierarchy = HierarchicalBudgetCallback._extract_hierarchy(user_api_key_dict)
            request_id = str(uuid.uuid4())
            trace_id = extracted_trace_id
            span_id = extracted_span_id
            requested_model = _extract_requested_model(data, default="unknown")
            served_model = requested_model
            latency_ms = model_armor_ms or 0
            auth_method = _extract_auth_method(user_api_key_dict)
            client_surface = _extract_client_surface(data, user_api_key_dict)
            budget_check_ms = None
            ttft_ms = None

        if already_emitted:
            return

        if ctx is not None and ctx:
            fallback_attr = _extract_attribution_headers(
                data, client_surface=client_surface, user_api_key_dict=user_api_key_dict
            )
            repo_slug = ctx.get("repo_slug") if "repo_slug" in ctx else fallback_attr["repo_slug"]
            project_tag = ctx.get("project_tag") if "project_tag" in ctx else fallback_attr["project_tag"]
            workflow_type = ctx.get("workflow_type") or fallback_attr["workflow_type"]
            conversation_id = (
                ctx.get("conversation_id")
                if "conversation_id" in ctx
                else fallback_attr["conversation_id"]
            )
        else:
            fallback_attr = _extract_attribution_headers(
                data, client_surface=client_surface, user_api_key_dict=user_api_key_dict
            )
            repo_slug = fallback_attr["repo_slug"]
            project_tag = fallback_attr["project_tag"]
            workflow_type = fallback_attr["workflow_type"]
            conversation_id = fallback_attr["conversation_id"]

        effort = ctx.get("effort") if ctx else _resolve_request_effort(data)
        in_logged, cache_logged, out_logged, think_logged = actual_tokens
        cost_usd_logged = actual_micro_usd / MICRO_USD

        _log_structured(
            "ERROR",
            (
                f"Model Armor quota exceeded during {stage} scan (fail-closed 503)"
                if error_code == "MODEL_ARMOR_RATE_LIMITED"
                else f"Model Armor unavailable during {stage} scan (fail-closed 503)"
            ),
            event=event,
            trace_id=trace_id,
            span_id=span_id,
            request_id=request_id,
            user_email=hierarchy["user_email"],
            bu_id=hierarchy["bu_id"],
            team_id=hierarchy["team_id"],
            auth_method=auth_method,
            repo_slug=repo_slug,
            project_tag=project_tag,
            workflow_type=workflow_type,
            conversation_id=conversation_id,
            requested_model=requested_model,
            served_model=served_model,
            budget_action="BLOCK",
            triggered_scope=f"model_armor_{stage}",
            http_status=503,
            error_code=error_code,
            input_tokens=in_logged or None,
            cached_input_tokens=cache_logged or None,
            output_tokens=out_logged or None,
            thinking_tokens=think_logged or None,
            estimated_usd=round(cost_usd_logged, 6) if cost_usd_logged > 0 else None,
            latency_ms=latency_ms,
            ttft_ms=ttft_ms,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
        )

        if budget_cb is None or not budget_cb._has_finops_sink():
            return

        budget_cb._enqueue_finops_row(
            request_id=request_id,
            trace_id=trace_id,
            hierarchy=hierarchy,
            requested_model=requested_model,
            served_model=served_model,
            budget_action="BLOCK",
            triggered_scope=f"model_armor_{stage}",
            tokens=actual_tokens,
            cost_usd=cost_usd_logged,
            latency_ms=latency_ms,
            http_status=503,
            client_surface=client_surface,
            auth_method=auth_method,
            error_code=error_code,
            ttft_ms=ttft_ms,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
            repo_slug=repo_slug,
            project_tag=project_tag,
            workflow_type=workflow_type,
            conversation_id=conversation_id,
            effort=effort,
            label="BigQuery FinOps insert on Model Armor 503",
            has_cost=cost_usd_logged > 0,
        )

    @staticmethod
    def _ensure_ma_state(data: Dict[str, Any]) -> Dict[str, Any]:
        ctx = _resolve_global_trusted_ctx(data)
        existing = _resolve_trusted_ma_state(data, ctx=ctx)
        if isinstance(existing, _InternalModelArmorState):
            existing.setdefault("prompt_ms", 0.0)
            existing.setdefault("response_ms", 0.0)
            existing.setdefault("scanned_count", 0)
            existing.setdefault("recorded_findings", [])
            if ctx is not None:
                ctx["_model_armor"] = existing
            _sync_metadata_key(data, "_agy_model_armor", existing)
            return existing
        state: Dict[str, Any] = _InternalModelArmorState({
            "verdict": "SKIPPED",
            "prompt_verdict": "SKIPPED",
            "response_verdict": "SKIPPED",
            "sanitized_prompt": [],
            "sanitized_response": "",
            "sanitized_response_chunks": [],
            "matched_filters": [],
            "recorded_findings": [],
            "prompt_ms": 0.0,
            "response_ms": 0.0,
            "scanned_count": 0,
        })
        if ctx is not None:
            ctx["_model_armor"] = state
        _sync_metadata_key(data, "_agy_model_armor", state)
        return state

    @staticmethod
    def _record_ma_filters(
        ma_state: Dict[str, Any],
        filters: List[str],
        *,
        record_non_blocking_pi: bool = False,
    ) -> None:
        if not filters:
            return
        matched = ma_state.setdefault("matched_filters", [])
        recorded = ma_state.setdefault("recorded_findings", [])
        for flt in filters:
            if flt not in matched:
                matched.append(flt)
            if record_non_blocking_pi and flt == "pi_and_jailbreak" and flt not in recorded:
                recorded.append(flt)

    @staticmethod
    def _merge_verdict(current: str, incoming: str) -> str:
        rank = {"SKIPPED": -1, "PASS": 0, "MASKED": 1, "BLOCKED": 2}
        return incoming if rank.get(incoming, -1) > rank.get(current, -1) else current

    async def _emit_blocked_audit(
        self,
        *,
        user_api_key_dict: Any,
        data: Dict[str, Any],
        stage: str,
        matched_filters: List[str],
        sanitized_prompt: List[Dict[str, str]],
        response_obj: Any = None,
        streamed_output_chars: int = 0,
        streamed_thinking_chars: int = 0,
    ) -> None:
        """Persist Plane A (400 metadata) and Plane B (SOC BLOCKED) rows when Model Armor blocks a call.

        On `stage="response"` blocks, the upstream LLM already generated tokens, so actual
        consumed token cost is settled in Redis and recorded in `inference_usage_events`.
        """
        budget_cb = globals().get("hierarchical_budget")
        ctx = _resolve_global_trusted_ctx(data)
        ma_state = _resolve_trusted_ma_state(data, ctx=ctx)
        model_armor_ms: Optional[int] = None
        if ma_state is not None:
            total_ma = float(ma_state.get("prompt_ms") or 0.0) + float(
                ma_state.get("response_ms") or 0.0
            )
            if total_ma > 0:
                model_armor_ms = int(round(total_ma))

        actual_micro_usd = 0
        actual_tokens: Tuple[int, int, int, int] = (0, 0, 0, 0)
        actual_total_tokens_for_tpm = 0
        extracted_trace_id, extracted_span_id = _extract_trace_context(data)
        should_emit_finops = True
        if ctx is not None and ctx.get("hierarchy"):
            hierarchy = ctx["hierarchy"]
            request_id = str(ctx.get("request_id") or uuid.uuid4())
            trace_id = _normalize_trace_id(ctx.get("trace_id")) or extracted_trace_id
            span_id = str(ctx.get("span_id") or extracted_span_id)
            requested_model = str(
                ctx.get("requested_model") or _extract_requested_model(data, default="unknown")
            )
            served_model = str(ctx.get("served_model") or requested_model)
            started_ms = int(ctx.get("started_at_ms") or int(time.time() * 1000))
            latency_ms = max(int(time.time() * 1000) - started_ms, 0)
            auth_method = str(ctx.get("auth_method") or _extract_auth_method(user_api_key_dict))
            client_ip_hash = ctx.get("client_ip_hash") or _extract_client_ip_hash(data)
            budget_check_ms = ctx.get("budget_check_ms")
            ttft_ms = ctx.get("ttft_ms")
            should_emit_finops = _claim_finops_emit(ctx)

            if stage == "response":
                stream_usage = _resolve_trusted_stream_usage(data, ctx=ctx)
                usage_info = HierarchicalBudgetCallback._extract_usage_details(
                    response_obj,
                    stream_usage=stream_usage,
                    wire_protocol=(
                        (ctx.get("request_wire_protocol") or ctx.get("wire_protocol"))
                        if ctx
                        else HierarchicalBudgetCallback._infer_request_wire_protocol(data, "", None)
                    ),
                )
                in_t = usage_info["input_tokens"]
                out_t = usage_info["output_tokens"]
                cache_t = usage_info["cached_tokens"]
                think_t = usage_info["thinking_tokens"]
                cache_create_t = usage_info["cache_creation_tokens"]
                usage_fmt = usage_info["usage_format"]
                if not (in_t or out_t or cache_t or think_t or cache_create_t):
                    in_t = int(ctx.get("prompt_est_input_tokens") or 0)
                    if in_t > 0 and budget_cb is not None:
                        cached_share = await budget_cb._lookup_cached_share_best_effort(
                            ctx, served_model
                        )
                        cache_t = int(round(in_t * cached_share))
                    est_chars = max(
                        int(streamed_output_chars or 0),
                        int(ctx.get("streamed_output_chars") or 0),
                        len(str((ma_state or {}).get("sanitized_response") or "")),
                    )
                    est_think_chars = max(
                        int(streamed_thinking_chars or 0),
                        int(ctx.get("streamed_thinking_chars") or 0),
                    )
                    out_t = est_chars // 4
                    think_t = (est_think_chars + 3) // 4 if est_think_chars > 0 else 0
                    usage_fmt = "genai"
                    ctx["_usage_estimated"] = True
                if in_t or out_t or cache_t or think_t or cache_create_t:
                    pricing_ovr = None
                    if budget_cb is not None:
                        for cand in _model_lookup_candidates(served_model):
                            cached_m = budget_cb._model_cache.get(cand)
                            if cached_m is not None and cached_m[1] is not None:
                                pricing_ovr = cached_m[1]
                                break
                    actual_micro_usd = HierarchicalBudgetCallback._compute_cost_micro_usd(
                        served_model,
                        in_t,
                        out_t,
                        cache_t,
                        think_t,
                        pricing_override=pricing_ovr,
                        usage_format=usage_fmt,
                        cache_creation_tokens=cache_create_t,
                    )
                    actual_tokens = (
                        in_t,
                        cache_t,
                        _exclusive_output_tokens(out_t, think_t, usage_fmt),
                        think_t,
                    )
                    actual_total_tokens_for_tpm = _total_tokens_for_tpm(
                        in_t, out_t, cache_t, think_t, cache_create_t, usage_fmt
                    )

            # Settle reservation: $0 on prompt block (LLM never called), actual consumed cost on response block
            if budget_cb is not None:
                try:
                    ctx["_actual_tokens_for_tpm"] = actual_total_tokens_for_tpm
                    await budget_cb._settle_once(ctx, actual_micro_usd=actual_micro_usd)
                except Exception as exc:
                    logger.warning(
                        "Failed to settle budget reservation after Model Armor block: %s", exc
                    )
        else:
            hierarchy = HierarchicalBudgetCallback._extract_hierarchy(user_api_key_dict)
            request_id = str(uuid.uuid4())
            trace_id = extracted_trace_id
            span_id = extracted_span_id
            requested_model = _extract_requested_model(data, default="unknown")
            served_model = requested_model
            latency_ms = model_armor_ms or 0
            auth_method = _extract_auth_method(user_api_key_dict)
            client_ip_hash = _extract_client_ip_hash(data)
            budget_check_ms = None
            ttft_ms = None
            if stage == "response":
                stream_usage = _resolve_trusted_stream_usage(data, ctx=ctx)
                usage_info = HierarchicalBudgetCallback._extract_usage_details(
                    response_obj,
                    stream_usage=stream_usage,
                    wire_protocol=(
                        (ctx.get("request_wire_protocol") or ctx.get("wire_protocol"))
                        if ctx
                        else HierarchicalBudgetCallback._infer_request_wire_protocol(data, "", None)
                    ),
                )
                in_t = usage_info["input_tokens"]
                out_t = usage_info["output_tokens"]
                cache_t = usage_info["cached_tokens"]
                think_t = usage_info["thinking_tokens"]
                cache_create_t = usage_info["cache_creation_tokens"]
                if in_t or out_t or cache_t or think_t or cache_create_t:
                    actual_micro_usd = HierarchicalBudgetCallback._compute_cost_micro_usd(
                        served_model,
                        in_t,
                        out_t,
                        cache_t,
                        think_t,
                        usage_format=usage_info["usage_format"],
                        cache_creation_tokens=cache_create_t,
                    )
                    actual_tokens = (
                        in_t,
                        cache_t,
                        _exclusive_output_tokens(out_t, think_t, usage_info["usage_format"]),
                        think_t,
                    )

        error_code = f"MODEL_ARMOR_{stage.upper()}_BLOCKED"
        filter_label = ",".join(matched_filters) if matched_filters else "policy"
        redacted_prompt = sanitized_prompt or [
            {"role": "user", "text": f"[BLOCKED_BY_MODEL_ARMOR:{filter_label}]"}
        ]
        redacted_response = f"[BLOCKED_BY_MODEL_ARMOR:{stage}:{filter_label}]"
        client_surface = (
            str(ctx.get("client_surface") or "")
            if isinstance(ctx, dict) and ctx
            else _extract_client_surface(data, user_api_key_dict)
        ) or "antigravity"
        fallback_attr = _extract_attribution_headers(
            data, client_surface=client_surface, user_api_key_dict=user_api_key_dict
        )
        if isinstance(ctx, dict) and ctx:
            repo_slug = ctx.get("repo_slug") if "repo_slug" in ctx else fallback_attr["repo_slug"]
            project_tag = ctx.get("project_tag") if "project_tag" in ctx else fallback_attr["project_tag"]
            workflow_type = ctx.get("workflow_type") or fallback_attr["workflow_type"]
            conversation_id = (
                ctx.get("conversation_id")
                if "conversation_id" in ctx
                else fallback_attr["conversation_id"]
            )
            declared_tool_count = int(ctx.get("declared_tool_count") or 0)
            tool_schema_est_tokens = int(ctx.get("tool_schema_est_tokens") or 0)
            request_tool_results = list(ctx.get("request_tool_results") or [])
            declared_mcp_servers = ctx.get("declared_mcp_servers") or _lookup_metadata_key(
                data, "_agy_declared_mcp_servers"
            )
            client_version = ctx.get("client_version") or _extract_client_version(data)
            programming_language = ctx.get("programming_language") or _extract_programming_language(data)
        else:
            repo_slug = fallback_attr["repo_slug"]
            project_tag = fallback_attr["project_tag"]
            workflow_type = fallback_attr["workflow_type"]
            conversation_id = fallback_attr["conversation_id"]
            fb_tool_meta = _extract_request_tool_metadata(data)
            declared_tool_count = int(fb_tool_meta["declared_tool_count"] or 0)
            tool_schema_est_tokens = int(fb_tool_meta["tool_schema_est_tokens"] or 0)
            request_tool_results = list(fb_tool_meta["tool_results"] or [])
            declared_mcp_servers = fb_tool_meta["declared_mcp_servers"]
            client_version = _extract_client_version(data)
            programming_language = _extract_programming_language(data)

        effort = ctx.get("effort") if ctx else _resolve_request_effort(data)
        in_logged, cache_logged, out_logged, think_logged = actual_tokens
        cost_usd_logged = actual_micro_usd / MICRO_USD

        _log_structured(
            "WARNING",
            f"Model Armor blocked {stage}",
            trace_id=trace_id,
            span_id=span_id,
            request_id=request_id,
            user_email=hierarchy["user_email"],
            bu_id=hierarchy["bu_id"],
            team_id=hierarchy["team_id"],
            auth_method=auth_method,
            repo_slug=repo_slug,
            project_tag=project_tag,
            workflow_type=workflow_type,
            conversation_id=conversation_id,
            requested_model=requested_model,
            served_model=served_model,
            budget_action="BLOCK",
            triggered_scope=f"model_armor_{stage}",
            http_status=400,
            error_code=error_code,
            model_armor_verdict="BLOCKED",
            detected_findings=list(matched_filters),
            input_tokens=in_logged or None,
            cached_input_tokens=cache_logged or None,
            output_tokens=out_logged or None,
            thinking_tokens=think_logged or None,
            estimated_usd=round(cost_usd_logged, 6) if cost_usd_logged > 0 else None,
            declared_tool_count=declared_tool_count or None,
            tool_schema_est_tokens=tool_schema_est_tokens or None,
            latency_ms=latency_ms,
            model_armor_ms=model_armor_ms,
            budget_check_ms=budget_check_ms,
        )

        if budget_cb is None:
            return

        if should_emit_finops and budget_cb._has_finops_sink():
            budget_cb._enqueue_finops_row(
                request_id=request_id,
                trace_id=trace_id,
                hierarchy=hierarchy,
                requested_model=requested_model,
                served_model=served_model,
                budget_action="BLOCK",
                triggered_scope=f"model_armor_{stage}",
                tokens=actual_tokens,
                cost_usd=cost_usd_logged,
                latency_ms=latency_ms,
                http_status=400,
                client_surface=client_surface,
                auth_method=auth_method,
                error_code=error_code,
                ttft_ms=ttft_ms,
                budget_check_ms=budget_check_ms,
                model_armor_ms=model_armor_ms,
                declared_tool_count=declared_tool_count or None,
                tool_schema_est_tokens=tool_schema_est_tokens or None,
                repo_slug=repo_slug,
                project_tag=project_tag,
                workflow_type=workflow_type,
                conversation_id=conversation_id,
                effort=effort,
                label="BigQuery FinOps insert on Model Armor BLOCK",
                has_cost=cost_usd_logged > 0,
            )
        if stage == "response" and request_tool_results and budget_cb._has_tool_sink():
            budget_cb._enqueue_telemetry(
                lambda: budget_cb._emit_tool_usage_rows(
                    request_id=request_id,
                    trace_id=trace_id,
                    hierarchy=hierarchy,
                    served_model=served_model,
                    client_surface=client_surface,
                    auth_method=auth_method,
                    cost_usd=cost_usd_logged,
                    declared_tool_count=declared_tool_count,
                    tool_schema_est_tokens=tool_schema_est_tokens,
                    proposed_tools=[],
                    tool_results=request_tool_results,
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    client_version=client_version,
                    programming_language=programming_language,
                    declared_mcp_servers=declared_mcp_servers,
                ),
                label="BigQuery gateway_wire tool telemetry insert on Model Armor response BLOCK",
                client=budget_cb._bq_client or "local_relay",
            )
        if isinstance(ctx, _RequestState) and "audit_is_test" in ctx:
            audit_is_test = bool(ctx.get("audit_is_test"))
            audit_is_eval = bool(ctx.get("audit_is_eval"))
            audit_test_actor_email = ctx.get("audit_test_actor_email")
        else:
            audit_is_test, audit_is_eval, audit_test_actor_email = _resolve_soc_audit_markers(
                data, user_api_key_dict
            )

        if getattr(budget_cb, "_bq_client", None) is not None:
            budget_cb._enqueue_telemetry(
                lambda: budget_cb._emit_soc_audit_row(
                    request_id=request_id,
                    trace_id=trace_id,
                    hierarchy=hierarchy,
                    served_model=served_model,
                    model_armor_verdict="BLOCKED",
                    redacted_prompt=redacted_prompt,
                    redacted_response=redacted_response,
                    client_ip_hash=client_ip_hash,
                    detected_findings=list(matched_filters),
                    is_test=audit_is_test,
                    is_eval=audit_is_eval,
                    test_actor_email=audit_test_actor_email,
                ),
                label="BigQuery SOC audit insert on Model Armor BLOCK",
                client=budget_cb._bq_client,
            )

    @staticmethod
    def _extract_prompt_scan_items(data: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Collect system prompts, prior turns (cacheable via agy:ma:v1:<sha256>), and fresh turns."""
        items: List[Dict[str, Any]] = []

        # 1. Native GenAI systemInstruction / system_instruction (top-level and inside `config`)
        sys_containers: List[Dict[str, Any]] = [data]
        cfg_obj = data.get("config")
        if isinstance(cfg_obj, dict):
            sys_containers.append(cfg_obj)
        for container in sys_containers:
            for sys_key in ("systemInstruction", "system_instruction"):
                sys_inst = container.get(sys_key)
                if isinstance(sys_inst, str) and sys_inst:
                    items.append({
                        "role": "system",
                        "text": sys_inst,
                        "is_system": True,
                        "is_prior_turn": False,
                        "is_tool_result": False,
                        "apply_mask": lambda masked, d=container, k=sys_key: d.__setitem__(k, masked),
                    })
                elif isinstance(sys_inst, dict) and isinstance(sys_inst.get("parts"), (list, dict)):
                    sys_parts = (
                        sys_inst["parts"]
                        if isinstance(sys_inst["parts"], list)
                        else [sys_inst["parts"]]
                    )
                    for part in sys_parts:
                        if isinstance(part, dict) and isinstance(part.get("text"), str) and part["text"]:
                            items.append({
                                "role": "system",
                                "text": part["text"],
                                "is_system": True,
                                "is_prior_turn": False,
                                "is_tool_result": False,
                                "apply_mask": lambda masked, p=part: p.__setitem__("text", masked),
                            })

        # 2. Native GenAI contents: scan ALL turns; prior turns (<= last model turn) use
        #    Redis verdict cache `agy:ma:v1:<sha256>` so synthetic multi-turn injection cannot bypass
        #    scanning while legitimate conversation history remains O(1) cache hits.
        contents = data.get("contents")
        if isinstance(contents, str) and contents:
            items.append({
                "role": "user",
                "text": contents,
                "is_system": False,
                "is_prior_turn": False,
                "is_tool_result": False,
                "apply_mask": lambda masked, d=data: d.__setitem__("contents", masked),
            })
        elif isinstance(contents, (list, dict)):
            content_turns = contents if isinstance(contents, list) else [contents]
            last_model_idx = -1
            for idx, turn in enumerate(content_turns):
                if (
                    isinstance(turn, dict)
                    and str(turn.get("role") or "").strip().lower() in ("model", "assistant")
                ):
                    last_model_idx = idx
            for idx, turn in enumerate(content_turns):
                if isinstance(turn, str) and turn and isinstance(contents, list):
                    items.append({
                        "role": "user",
                        "text": turn,
                        "is_system": False,
                        "is_prior_turn": idx <= last_model_idx,
                        "is_tool_result": False,
                        "apply_mask": lambda masked, c=contents, i=idx: c.__setitem__(i, masked),
                    })
                    continue
                if not isinstance(turn, dict):
                    continue
                is_prior = idx <= last_model_idx
                role = str(turn.get("role") or "user")
                raw_parts = turn.get("parts")
                parts_iter = (
                    raw_parts
                    if isinstance(raw_parts, list)
                    else ([raw_parts] if isinstance(raw_parts, dict) else [])
                )
                for p_idx, part in enumerate(parts_iter):
                    if isinstance(part, str) and part and isinstance(raw_parts, list):
                        items.append({
                            "role": role,
                            "text": part,
                            "is_system": False,
                            "is_prior_turn": is_prior,
                            "is_tool_result": role.strip().lower() == "tool",
                            "apply_mask": lambda masked, rp=raw_parts, i=p_idx: rp.__setitem__(i, masked),
                        })
                        continue
                    if not isinstance(part, dict):
                        continue
                    if isinstance(part.get("text"), str) and part["text"]:
                        items.append({
                            "role": role,
                            "text": part["text"],
                            "is_system": False,
                            "is_prior_turn": is_prior,
                            "is_tool_result": role.strip().lower() == "tool",
                            "apply_mask": lambda masked, p=part: p.__setitem__("text", masked),
                        })
                    fr = part.get("functionResponse") or part.get("function_response")
                    if isinstance(fr, dict) and "response" in fr:
                        resp_val = fr.get("response")
                        if isinstance(resp_val, str) and resp_val:
                            items.append({
                                "role": "tool",
                                "text": resp_val,
                                "is_system": False,
                                "is_prior_turn": is_prior,
                                "is_tool_result": True,
                                "apply_mask": lambda masked, f=fr: f.__setitem__("response", masked),
                            })
                        elif isinstance(resp_val, dict) and resp_val:
                            serialized = json.dumps(resp_val, ensure_ascii=False, default=str)

                            def _apply_fr_dict(masked: str, f: Dict[str, Any] = fr) -> None:
                                try:
                                    parsed = json.loads(masked)
                                    f["response"] = parsed if isinstance(parsed, dict) else {"output": masked}
                                except Exception:
                                    f["response"] = {"output": masked}

                            items.append({
                                "role": "tool",
                                "text": serialized,
                                "is_system": False,
                                "is_prior_turn": is_prior,
                                "is_tool_result": True,
                                "apply_mask": _apply_fr_dict,
                            })
                    exec_code = part.get("executableCode") or part.get("executable_code")
                    if isinstance(exec_code, dict) and isinstance(exec_code.get("code"), str) and exec_code["code"]:
                        items.append({
                            "role": role,
                            "text": exec_code["code"],
                            "is_system": False,
                            "is_prior_turn": is_prior,
                            "is_tool_result": role.strip().lower() == "tool",
                            "apply_mask": lambda masked, ec=exec_code: ec.__setitem__("code", masked),
                        })
                    inline_data = part.get("inlineData") or part.get("inline_data")
                    if isinstance(inline_data, dict):
                        raw_mime = (
                            str(inline_data.get("mimeType") or inline_data.get("mime_type") or "")
                            .split(";", 1)[0]
                            .strip()
                            .lower()
                        )
                        raw_b64 = inline_data.get("data")
                        if isinstance(raw_b64, str) and raw_b64 and _is_text_inline_mime(raw_mime):
                            decoded_text = _decode_inline_text_b64(raw_b64)
                            if decoded_text:
                                def _apply_inline_mask(
                                    masked: str, ind: Dict[str, Any] = inline_data
                                ) -> None:
                                    ind["data"] = base64.b64encode(
                                        masked.encode("utf-8", errors="replace")
                                    ).decode("ascii")

                                items.append({
                                    "role": role,
                                    "text": decoded_text,
                                    "is_system": False,
                                    "is_prior_turn": is_prior,
                                    "is_tool_result": role.strip().lower() == "tool",
                                    "apply_mask": _apply_inline_mask,
                                })

        # 3. Non-native Anthropic top-level `system` (string or text blocks)
        raw_sys = data.get("system")
        if isinstance(raw_sys, str) and raw_sys:
            items.append({
                "role": "system",
                "text": raw_sys,
                "is_system": True,
                "is_prior_turn": False,
                "is_tool_result": False,
                "apply_mask": lambda masked, d=data: d.__setitem__("system", masked),
            })
        elif isinstance(raw_sys, list):
            for block in raw_sys:
                if isinstance(block, dict) and isinstance(block.get("text"), str) and block["text"]:
                    items.append({
                        "role": "system",
                        "text": block["text"],
                        "is_system": True,
                        "is_prior_turn": False,
                        "is_tool_result": False,
                        "apply_mask": lambda masked, b=block: b.__setitem__("text", masked),
                    })

        # 4. Non-native OpenAI / Anthropic `messages`
        messages = data.get("messages")
        if isinstance(messages, list):
            def _append_msg_content(
                msg_obj: Dict[str, Any],
                role_lbl: str,
                *,
                is_sys: bool,
                is_prior: bool = False,
            ) -> None:
                role_is_tool = (not is_sys) and (role_lbl == "tool")
                content = msg_obj.get("content")
                if isinstance(content, str) and content:
                    items.append({
                        "role": role_lbl,
                        "text": content,
                        "is_system": is_sys,
                        "is_prior_turn": is_prior,
                        "is_tool_result": role_is_tool,
                        "apply_mask": lambda masked, m=msg_obj: m.__setitem__("content", masked),
                    })
                elif isinstance(content, list):
                    for block in content:
                        if not isinstance(block, dict):
                            continue
                        if isinstance(block.get("text"), str) and block["text"]:
                            items.append({
                                "role": role_lbl,
                                "text": block["text"],
                                "is_system": is_sys,
                                "is_prior_turn": is_prior,
                                "is_tool_result": role_is_tool,
                                "apply_mask": lambda masked, b=block: b.__setitem__("text", masked),
                            })
                        elif block.get("type") == "tool_result":
                            tr_content = block.get("content")
                            if isinstance(tr_content, str) and tr_content:
                                items.append({
                                    "role": "tool",
                                    "text": tr_content,
                                    "is_system": False,
                                    "is_prior_turn": is_prior,
                                    "is_tool_result": True,
                                    "apply_mask": lambda masked, b=block: b.__setitem__("content", masked),
                                })
                            elif isinstance(tr_content, list):
                                for sub in tr_content:
                                    if isinstance(sub, dict) and isinstance(sub.get("text"), str) and sub["text"]:
                                        items.append({
                                            "role": "tool",
                                            "text": sub["text"],
                                            "is_system": False,
                                            "is_prior_turn": is_prior,
                                            "is_tool_result": True,
                                            "apply_mask": lambda masked, s=sub: s.__setitem__("text", masked),
                                        })

            # Cacheable system / developer messages
            for msg in messages:
                if not isinstance(msg, dict):
                    continue
                role = str(msg.get("role") or "").strip().lower()
                if role in ("system", "developer"):
                    _append_msg_content(msg, "system", is_sys=True, is_prior=False)

            # Prior turns (<= last assistant message) are scanned with Redis cache backing;
            # trailing user / tool turns are always scanned live and cached for future turns.
            last_assistant_idx = -1
            for idx, msg in enumerate(messages):
                if isinstance(msg, dict) and str(msg.get("role") or "").strip().lower() == "assistant":
                    last_assistant_idx = idx
            for idx, msg in enumerate(messages):
                if not isinstance(msg, dict):
                    continue
                role = str(msg.get("role") or "user").strip().lower()
                if role in ("system", "developer"):
                    continue
                is_prior = idx <= last_assistant_idx
                if role == "assistant" and not is_prior:
                    continue
                _append_msg_content(msg, role or "user", is_sys=False, is_prior=is_prior)

        # 5. Legacy `/v1/completions` `prompt` (defense-in-depth)
        raw_prompt = data.get("prompt")
        if isinstance(raw_prompt, str) and raw_prompt:
            items.append({
                "role": "user",
                "text": raw_prompt,
                "is_system": False,
                "is_prior_turn": False,
                "is_tool_result": False,
                "apply_mask": lambda masked, d=data: d.__setitem__("prompt", masked),
            })
        elif isinstance(raw_prompt, list):
            for idx, entry in enumerate(raw_prompt):
                if isinstance(entry, str) and entry:
                    items.append({
                        "role": "user",
                        "text": entry,
                        "is_system": False,
                        "is_prior_turn": False,
                        "is_tool_result": False,
                        "apply_mask": lambda masked, arr=raw_prompt, i=idx: arr.__setitem__(i, masked),
                    })

        # 5b. OpenAI Responses API `instructions` and `input`
        raw_instructions = data.get("instructions")
        if isinstance(raw_instructions, str) and raw_instructions:
            items.append({
                "role": "system",
                "text": raw_instructions,
                "is_system": True,
                "is_prior_turn": False,
                "is_tool_result": False,
                "apply_mask": lambda masked, d=data: d.__setitem__("instructions", masked),
            })

        raw_input = data.get("input")
        handled_responses_input = False
        is_responses_payload = (
            _is_responses_request(data)
            or data.get("instructions") is not None
            or (
                isinstance(raw_input, list)
                and any(
                    isinstance(entry, dict)
                    and ("type" in entry or "role" in entry or "content" in entry)
                    for entry in raw_input
                )
            )
        )
        if is_responses_payload and isinstance(raw_input, (str, list)):
            handled_responses_input = True
            if isinstance(raw_input, str):
                if raw_input:
                    items.append({
                        "role": "user",
                        "text": raw_input,
                        "is_system": False,
                        "is_prior_turn": False,
                        "is_tool_result": False,
                        "apply_mask": lambda masked, d=data: d.__setitem__("input", masked),
                    })
            else:
                last_assistant_idx = -1
                for idx, it in enumerate(raw_input):
                    if (
                        isinstance(it, dict)
                        and str(it.get("role") or "").strip().lower() == "assistant"
                    ):
                        last_assistant_idx = idx
                def _append_responses_tool_output(
                    out_val: Any, owner: Dict[str, Any], prior_flag: bool
                ) -> None:
                    if isinstance(out_val, str) and out_val:
                        items.append({
                            "role": "tool",
                            "text": out_val,
                            "is_system": False,
                            "is_prior_turn": prior_flag,
                            "is_tool_result": True,
                            "apply_mask": lambda masked, obj=owner: obj.__setitem__("output", masked),
                        })
                    elif isinstance(out_val, list):
                        for b_idx, blk in enumerate(out_val):
                            if isinstance(blk, str) and blk:
                                items.append({
                                    "role": "tool",
                                    "text": blk,
                                    "is_system": False,
                                    "is_prior_turn": prior_flag,
                                    "is_tool_result": True,
                                    "apply_mask": lambda masked, arr=out_val, i=b_idx: arr.__setitem__(i, masked),
                                })
                            elif isinstance(blk, dict) and isinstance(blk.get("text"), str) and blk["text"]:
                                items.append({
                                    "role": "tool",
                                    "text": blk["text"],
                                    "is_system": False,
                                    "is_prior_turn": prior_flag,
                                    "is_tool_result": True,
                                    "apply_mask": lambda masked, b=blk: b.__setitem__("text", masked),
                                })

                for idx, it in enumerate(raw_input):
                    is_prior = idx <= last_assistant_idx
                    if isinstance(it, str):
                        if it:
                            items.append({
                                "role": "user",
                                "text": it,
                                "is_system": False,
                                "is_prior_turn": is_prior,
                                "is_tool_result": False,
                                "apply_mask": lambda masked, arr=raw_input, i=idx: arr.__setitem__(i, masked),
                            })
                        continue
                    if not isinstance(it, dict):
                        continue
                    it_type = str(it.get("type") or "").strip().lower()
                    if it_type == "function_call":
                        args_val = it.get("arguments")
                        if isinstance(args_val, str) and args_val:
                            items.append({
                                "role": "assistant",
                                "text": args_val,
                                "is_system": False,
                                "is_prior_turn": is_prior,
                                "is_tool_result": False,
                                "apply_mask": lambda masked, obj=it: obj.__setitem__("arguments", masked),
                            })
                        continue
                    if it_type == "custom_tool_call":
                        in_val = it.get("input")
                        if isinstance(in_val, str) and in_val:
                            items.append({
                                "role": "assistant",
                                "text": in_val,
                                "is_system": False,
                                "is_prior_turn": is_prior,
                                "is_tool_result": False,
                                "apply_mask": lambda masked, obj=it: obj.__setitem__("input", masked),
                            })
                        elif isinstance(in_val, (dict, list)):
                            for slot_txt, slot_setter in NativeGenAIModelArmorCallback._collect_json_string_slots(
                                in_val
                            ):
                                items.append({
                                    "role": "assistant",
                                    "text": slot_txt,
                                    "is_system": False,
                                    "is_prior_turn": is_prior,
                                    "is_tool_result": False,
                                    "apply_mask": slot_setter,
                                })
                        continue
                    if it_type == "mcp_call":
                        args_val = it.get("arguments")
                        if isinstance(args_val, str) and args_val:
                            items.append({
                                "role": "assistant",
                                "text": args_val,
                                "is_system": False,
                                "is_prior_turn": is_prior,
                                "is_tool_result": False,
                                "apply_mask": lambda masked, obj=it: obj.__setitem__("arguments", masked),
                            })
                        elif isinstance(args_val, (dict, list)):
                            for slot_txt, slot_setter in NativeGenAIModelArmorCallback._collect_json_string_slots(
                                args_val
                            ):
                                items.append({
                                    "role": "assistant",
                                    "text": slot_txt,
                                    "is_system": False,
                                    "is_prior_turn": is_prior,
                                    "is_tool_result": False,
                                    "apply_mask": slot_setter,
                                })
                        _append_responses_tool_output(it.get("output"), it, is_prior)
                        continue
                    if it_type == "local_shell_call":
                        action = it.get("action")
                        if isinstance(action, list):
                            for c_idx, c_val in enumerate(action):
                                if isinstance(c_val, str) and c_val:
                                    items.append({
                                        "role": "assistant",
                                        "text": c_val,
                                        "is_system": False,
                                        "is_prior_turn": is_prior,
                                        "is_tool_result": False,
                                        "apply_mask": lambda masked, arr=action, i=c_idx: arr.__setitem__(i, masked),
                                    })
                        elif isinstance(action, dict):
                            cmd = action.get("command")
                            if isinstance(cmd, str) and cmd:
                                items.append({
                                    "role": "assistant",
                                    "text": cmd,
                                    "is_system": False,
                                    "is_prior_turn": is_prior,
                                    "is_tool_result": False,
                                    "apply_mask": lambda masked, a=action: a.__setitem__("command", masked),
                                })
                            elif isinstance(cmd, list):
                                for c_idx, c_val in enumerate(cmd):
                                    if isinstance(c_val, str) and c_val:
                                        items.append({
                                            "role": "assistant",
                                            "text": c_val,
                                            "is_system": False,
                                            "is_prior_turn": is_prior,
                                            "is_tool_result": False,
                                            "apply_mask": lambda masked, arr=cmd, i=c_idx: arr.__setitem__(i, masked),
                                        })
                        continue
                    if it_type in (
                        "function_call_output",
                        "custom_tool_call_output",
                        "local_shell_call_output",
                    ):
                        _append_responses_tool_output(it.get("output"), it, is_prior)
                        continue
                    if it_type == "reasoning":
                        for section_key in ("summary", "content"):
                            blocks = it.get(section_key)
                            if isinstance(blocks, list):
                                for blk in blocks:
                                    if isinstance(blk, dict) and isinstance(blk.get("text"), str) and blk["text"]:
                                        items.append({
                                            "role": "assistant",
                                            "text": blk["text"],
                                            "is_system": False,
                                            "is_prior_turn": is_prior,
                                            "is_tool_result": False,
                                            "apply_mask": lambda masked, b=blk: b.__setitem__("text", masked),
                                        })
                        continue
                    if "content" in it or it_type == "message":
                        role = str(it.get("role") or "user").strip().lower() or "user"
                        is_sys = role in ("system", "developer")
                        role_lbl = "system" if is_sys else role
                        msg_prior = False if is_sys else is_prior
                        content = it.get("content")
                        if isinstance(content, str) and content:
                            items.append({
                                "role": role_lbl,
                                "text": content,
                                "is_system": is_sys,
                                "is_prior_turn": msg_prior,
                                "is_tool_result": False,
                                "apply_mask": lambda masked, obj=it: obj.__setitem__("content", masked),
                            })
                        elif isinstance(content, list):
                            for blk in content:
                                if not isinstance(blk, dict):
                                    continue
                                blk_type = str(blk.get("type") or "").strip().lower()
                                if (
                                    blk_type == "refusal"
                                    and isinstance(blk.get("refusal"), str)
                                    and blk["refusal"]
                                ):
                                    items.append({
                                        "role": role_lbl,
                                        "text": blk["refusal"],
                                        "is_system": is_sys,
                                        "is_prior_turn": msg_prior,
                                        "is_tool_result": False,
                                        "apply_mask": lambda masked, b=blk: b.__setitem__("refusal", masked),
                                    })
                                elif (
                                    blk_type in ("input_text", "output_text", "text", "refusal")
                                    or isinstance(blk.get("text"), str)
                                ) and isinstance(blk.get("text"), str) and blk["text"]:
                                    items.append({
                                        "role": role_lbl,
                                        "text": blk["text"],
                                        "is_system": is_sys,
                                        "is_prior_turn": msg_prior,
                                        "is_tool_result": False,
                                        "apply_mask": lambda masked, b=blk: b.__setitem__("text", masked),
                                    })
                        continue
                    if isinstance(it.get("text"), str) and it["text"]:
                        items.append({
                            "role": "user",
                            "text": it["text"],
                            "is_system": False,
                            "is_prior_turn": is_prior,
                            "is_tool_result": False,
                            "apply_mask": lambda masked, obj=it: obj.__setitem__("text", masked),
                        })

        # 6. `/v1/embeddings` `input` (str or list of str/dict with `text`)
        if not handled_responses_input:
            if isinstance(raw_input, str) and raw_input:
                items.append({
                    "role": "user",
                    "text": raw_input,
                    "is_system": False,
                    "is_prior_turn": False,
                    "is_tool_result": False,
                    "apply_mask": lambda masked, d=data: d.__setitem__("input", masked),
                })
            elif isinstance(raw_input, list):
                for idx, entry in enumerate(raw_input):
                    if isinstance(entry, str) and entry:
                        items.append({
                            "role": "user",
                            "text": entry,
                            "is_system": False,
                            "is_prior_turn": False,
                            "is_tool_result": False,
                            "apply_mask": lambda masked, arr=raw_input, i=idx: arr.__setitem__(i, masked),
                        })
                    elif isinstance(entry, dict) and isinstance(entry.get("text"), str) and entry["text"]:
                        items.append({
                            "role": "user",
                            "text": entry["text"],
                            "is_system": False,
                            "is_prior_turn": False,
                            "is_tool_result": False,
                            "apply_mask": lambda masked, e=entry: e.__setitem__("text", masked),
                        })

        return items

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        _strip_client_internal_metadata(data)
        if not self._is_scannable_request(data, call_type):
            return data
        try:
            effective_tpl = await self._get_effective_template_id()
            if not self._is_configured(effective_tpl):
                return data
            mode = await self._get_model_armor_mode()
            if mode == "disabled":
                return data
            template_updated_at = await self._get_template_updated_at()
            tool_result_pi_action = await self._get_tool_result_pi_action()
        except HTTPException as exc:
            if exc.status_code == 503:
                await self._handle_model_armor_unavailable(
                    user_api_key_dict=user_api_key_dict,
                    data=data,
                    stage="prompt",
                )
            raise
        observe_only = mode == "observe_only"
        if not observe_only and not self._is_native_genai_request(data, call_type):
            # They list every word of the answer again, also the ones that get masked.
            data.pop("logprobs", None)
            data.pop("top_logprobs", None)
        if not observe_only and isinstance(data.get("include"), list):
            filtered_include = [
                entry
                for entry in data["include"]
                if str(entry).strip().lower() != "message.output_text.logprobs"
            ]
            if len(filtered_include) != len(data["include"]):
                if filtered_include:
                    data["include"] = filtered_include
                else:
                    data.pop("include", None)

        ma_state = self._ensure_ma_state(data)
        scan_items = self._extract_prompt_scan_items(data)
        if not scan_items:
            return data

        sanitized_prompt: List[Dict[str, str]] = []
        t0 = time.monotonic()
        with _otel_span(
            "agy.model_armor.prompt",
            data,
            {
                "agy.model_armor.mode": mode,
                "agy.requested_model": _extract_requested_model(data, default="unknown"),
                "agy.model_armor.parts_count": len(scan_items),
            },
        ) as span:
            try:
                # Resolve Redis verdict cache (`agy:ma:v1:<sha256>`) in one MGET for system prompts and prior turns
                resolved: List[Optional[Tuple[str, str, List[str]]]] = [None] * len(scan_items)
                cacheable_entries: List[Tuple[int, Dict[str, Any]]] = [
                    (idx, item)
                    for idx, item in enumerate(scan_items)
                    if item["is_system"] or item.get("is_prior_turn")
                ]
                if cacheable_entries:
                    cached_hits = await self._get_cached_verdicts_batch(
                        effective_tpl,
                        cacheable_entries,
                        template_updated_at=template_updated_at,
                        tool_result_pi_action=tool_result_pi_action,
                        observe_only=observe_only,
                    )
                    for hit_idx, hit_res in cached_hits.items():
                        resolved[hit_idx] = hit_res

                uncached_by_text: Dict[str, List[int]] = {}
                for idx, item in enumerate(scan_items):
                    if resolved[idx] is None:
                        uncached_by_text.setdefault(item["text"], []).append(idx)

                if uncached_by_text:
                    sem = asyncio.Semaphore(self._max_concurrency)

                    async def _scan_unique(
                        raw_text: str,
                    ) -> Tuple[str, Tuple[str, str, List[str]]]:
                        async with sem:
                            res = await self._sanitize_text(
                                "sanitizeUserPrompt",
                                raw_text,
                                direction="prompt",
                                request_data=data,
                                user_api_key_dict=user_api_key_dict,
                            )
                        return raw_text, res

                    gathered = await asyncio.gather(*(_scan_unique(t) for t in uncached_by_text))
                    to_cache: List[Tuple[str, str, str, List[str], bool]] = []
                    for raw_text, raw_res in gathered:
                        target_indices = uncached_by_text[raw_text]
                        raw_verdict, raw_sanitized, raw_filters = raw_res
                        is_pi_only_block = (
                            raw_verdict == "BLOCKED"
                            and self._is_only_pi_and_jailbreak(raw_filters)
                        )
                        all_tool_withheld = (
                            is_pi_only_block
                            and tool_result_pi_action == "leave_out"
                            and not observe_only
                            and all(scan_items[i].get("is_tool_result") for i in target_indices)
                        )
                        is_transient_skip = any(
                            f == "model_armor_partial" or f.endswith("_skipped")
                            for f in raw_filters
                        )
                        if all_tool_withheld:
                            to_cache.append((
                                raw_text,
                                "MASKED",
                                _TOOL_RESULT_PI_WITHHELD_NOTE,
                                ["pi_and_jailbreak"],
                                True,
                            ))
                        elif not is_transient_skip:
                            to_cache.append((
                                raw_text,
                                raw_verdict,
                                raw_sanitized,
                                list(raw_filters),
                                False,
                            ))
                        for target_idx in target_indices:
                            resolved[target_idx] = raw_res
                    await self._set_cached_verdicts_batch(
                        effective_tpl,
                        to_cache,
                        template_updated_at=template_updated_at,
                    )

                blocked_triggered = False
                for idx, item in enumerate(scan_items):
                    res = resolved[idx]
                    if res is None:
                        continue
                    verdict, sanitized_text, filters = res
                    if (
                        verdict == "BLOCKED"
                        and item.get("is_tool_result")
                        and tool_result_pi_action == "leave_out"
                        and not observe_only
                        and self._is_only_pi_and_jailbreak(filters)
                    ):
                        verdict = "MASKED"
                        sanitized_text = _TOOL_RESULT_PI_WITHHELD_NOTE
                        filters = ["pi_and_jailbreak"]
                    ma_state["scanned_count"] = int(ma_state.get("scanned_count") or 0) + 1
                    self._record_ma_filters(
                        ma_state,
                        filters,
                        record_non_blocking_pi=(verdict != "BLOCKED"),
                    )
                    if verdict == "BLOCKED":
                        ma_state["verdict"] = "BLOCKED"
                        ma_state["prompt_verdict"] = "BLOCKED"
                        if not observe_only:
                            sanitized_prompt.append(
                                {
                                    "role": item["role"],
                                    "text": f"[BLOCKED_BY_MODEL_ARMOR:{','.join(filters) or 'policy'}]",
                                }
                            )
                            blocked_triggered = True
                            break
                        sanitized_prompt.append({"role": item["role"], "text": "[OBSERVED_POLICY_VIOLATION]"})
                        continue
                    if verdict == "MASKED":
                        ma_state["prompt_verdict"] = self._merge_verdict(
                            ma_state["prompt_verdict"], "MASKED"
                        )
                        ma_state["verdict"] = self._merge_verdict(ma_state["verdict"], "MASKED")
                        if not observe_only:
                            item["apply_mask"](sanitized_text)
                        sanitized_prompt.append({"role": item["role"], "text": sanitized_text})
                        continue
                    ma_state["prompt_verdict"] = self._merge_verdict(
                        ma_state["prompt_verdict"], "PASS"
                    )
                    ma_state["verdict"] = self._merge_verdict(ma_state["verdict"], "PASS")
                    sanitized_prompt.append({"role": item["role"], "text": item["text"]})

                if blocked_triggered:
                    ma_state["prompt_ms"] = round((time.monotonic() - t0) * 1000.0, 2)
                    ma_state["sanitized_prompt"] = sanitized_prompt
                    if span is not None:
                        try:
                            span.set_attribute("agy.model_armor.verdict", "BLOCKED")
                            span.set_attribute(
                                "agy.model_armor.findings",
                                ",".join(ma_state["matched_filters"]),
                            )
                        except Exception:
                            pass
                    await self._emit_blocked_audit(
                        user_api_key_dict=user_api_key_dict,
                        data=data,
                        stage="prompt",
                        matched_filters=list(ma_state["matched_filters"]),
                        sanitized_prompt=sanitized_prompt,
                    )
                    ma_extra_hdrs: Dict[str, str] = {"X-AGY-Model-Armor-Verdict": "BLOCKED"}
                    if ma_state["matched_filters"]:
                        ma_extra_hdrs["X-AGY-Model-Armor-Findings"] = ",".join(
                            str(f) for f in ma_state["matched_filters"]
                        )
                    ctx_ma = _resolve_global_trusted_ctx(data)
                    raise HTTPException(
                        status_code=400,
                        detail=_format_refusal_detail(
                            400,
                            "Request blocked by Enterprise Model Armor policy.",
                            data=data,
                            call_type=call_type,
                        ),
                        headers=_build_rejection_headers(
                            "MODEL_ARMOR_PROMPT_BLOCKED",
                            "model_armor_prompt",
                            request_id=str((ctx_ma or {}).get("request_id") or ""),
                            trace_id=str((ctx_ma or {}).get("trace_id") or ""),
                            extra=ma_extra_hdrs,
                        ),
                    )
            except HTTPException as exc:
                if exc.status_code == 503:
                    ma_state["prompt_ms"] = round((time.monotonic() - t0) * 1000.0, 2)
                    await self._handle_model_armor_unavailable(
                        user_api_key_dict=user_api_key_dict,
                        data=data,
                        stage="prompt",
                    )
                raise
            finally:
                ma_state["prompt_ms"] = round((time.monotonic() - t0) * 1000.0, 2)
                if span is not None:
                    try:
                        span.set_attribute("agy.model_armor.verdict", str(ma_state["prompt_verdict"]))
                        span.set_attribute("agy.model_armor.prompt_ms", ma_state["prompt_ms"])
                        if ma_state["matched_filters"]:
                            span.set_attribute(
                                "agy.model_armor.findings",
                                ",".join(ma_state["matched_filters"]),
                            )
                    except Exception:
                        pass

        ma_state["sanitized_prompt"] = sanitized_prompt
        return data

    @classmethod
    def _collect_json_string_slots(cls, node: Any) -> List[Tuple[str, Callable[[str], None]]]:
        """Recursively collect mutable non-empty string leaves from nested dicts/lists."""
        slots: List[Tuple[str, Callable[[str], None]]] = []
        if isinstance(node, dict):
            for key, val in list(node.items()):
                if isinstance(val, str):
                    if val and val != "redacted-by-litellm":
                        slots.append((val, lambda masked, d=node, k=key: d.__setitem__(k, masked)))
                elif isinstance(val, (dict, list)):
                    slots.extend(cls._collect_json_string_slots(val))
        elif isinstance(node, list):
            for idx, val in enumerate(node):
                if isinstance(val, str):
                    if val and val != "redacted-by-litellm":
                        slots.append((val, lambda masked, arr=node, i=idx: arr.__setitem__(i, masked)))
                elif isinstance(val, (dict, list)):
                    slots.extend(cls._collect_json_string_slots(val))
        return slots

    async def _scan_response_text_slot(
        self,
        text: str,
        setter: Callable[[str], None],
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> Tuple[bool, str]:
        """Scan one response text leaf via Model Armor and apply BLOCKED/MASKED/PASS handling."""
        # A character has at most 4 bytes, and 4 bytes are counted as one token.
        limit = MODEL_ARMOR_TOOL_BATCH_MAX_CHARS if text.isascii() else MODEL_ARMOR_TOOL_BATCH_MAX_EST_TOKENS
        if len(text) > limit:
            return await self._scan_long_text(
                text,
                limit,
                setter,
                ma_state,
                observe_only=observe_only,
                request_data=request_data,
                user_api_key_dict=user_api_key_dict,
            )
        t0 = time.monotonic()
        try:
            verdict, sanitized_text, filters = await self._sanitize_text(
                "sanitizeModelResponse",
                text,
                direction="response",
                request_data=request_data,
                user_api_key_dict=user_api_key_dict,
            )
        finally:
            ma_state["response_ms"] = round(
                float(ma_state.get("response_ms") or 0.0)
                + (time.monotonic() - t0) * 1000.0,
                2,
            )
        ma_state["scanned_count"] = int(ma_state.get("scanned_count") or 0) + 1
        self._record_ma_filters(
            ma_state,
            filters,
            record_non_blocking_pi=(verdict != "BLOCKED"),
        )
        if verdict == "BLOCKED":
            ma_state["verdict"] = "BLOCKED"
            ma_state["response_verdict"] = "BLOCKED"
            if not observe_only:
                resp_extra: Dict[str, str] = {"X-AGY-Model-Armor-Verdict": "BLOCKED"}
                if ma_state.get("matched_filters"):
                    resp_extra["X-AGY-Model-Armor-Findings"] = ",".join(
                        str(f) for f in ma_state["matched_filters"]
                    )
                ctx_ma = _resolve_global_trusted_ctx(request_data)
                raise HTTPException(
                    status_code=400,
                    detail=_format_refusal_detail(
                        400,
                        "MODEL_ARMOR_RESPONSE_BLOCKED: Response blocked by Enterprise Model Armor policy.",
                        data=request_data,
                    ),
                    headers=_build_rejection_headers(
                        "MODEL_ARMOR_RESPONSE_BLOCKED",
                        "model_armor_response",
                        request_id=str((ctx_ma or {}).get("request_id") or ""),
                        trace_id=str((ctx_ma or {}).get("trace_id") or ""),
                        extra=resp_extra,
                    ),
                )
            return False, _OBSERVED_VIOLATION
        if verdict == "MASKED":
            mutated = False
            if not observe_only:
                setter(sanitized_text)
                mutated = True
            ma_state["response_verdict"] = self._merge_verdict(
                ma_state["response_verdict"], "MASKED"
            )
            ma_state["verdict"] = self._merge_verdict(ma_state["verdict"], "MASKED")
            return mutated, sanitized_text
        ma_state["response_verdict"] = self._merge_verdict(
            ma_state["response_verdict"], "PASS"
        )
        ma_state["verdict"] = self._merge_verdict(ma_state["verdict"], "PASS")
        return False, text

    async def _scan_long_text(
        self, text: str, limit: int, setter: Callable[[str], None], ma_state: Dict[str, Any], **who: Any
    ) -> Tuple[bool, str]:
        """Check a text that is too long for one call in several windows."""
        window = max(limit // 2, limit - 2 * self._sse_overlap_chars)  # leaves room for the longest overlap
        state: Dict[str, str] = {}
        checked: List[str] = []
        any_masked = False
        start = 0
        while start < len(text):
            end = start + window
            if end < len(text):
                end = max(start + 1, _last_word_border(text, end, min(self._sse_overlap_chars, end - start - 1)))
            masked, part = await self._check_window(text[start:end], state, ma_state, **who)
            any_masked = any_masked or masked
            checked.append(part)
            start = end
        if any_masked:
            setter("".join(checked))
        return any_masked, "".join(checked)

    def _overlap_tail(self, text: str) -> str:
        """Return the end of a window that is scanned again together with the next one.

        It starts between two words, because half a word can look like personal data.
        """
        size = self._sse_overlap_chars
        return text[_last_word_border(text, max(0, len(text) - size), size) :]

    async def _check_window(
        self, new_text: str, state: Dict[str, str], ma_state: Dict[str, Any], **who: Any
    ) -> Tuple[bool, str]:
        """Check the next part of a text together with the end of the part before it (`state["tail"]`).

        Returns whether something was masked, and what to use instead of `new_text`.
        """
        overlap = state.get("tail", "")
        text = overlap + new_text
        masked, checked = await self._scan_response_text_slot(text, lambda _: None, ma_state, **who)
        state["tail"] = self._overlap_tail(checked if masked else text)
        if checked == text:
            checked = new_text
        elif masked:
            checked = await self._without_overlap(overlap, new_text, checked, **who)
        elif checked != _OBSERVED_VIOLATION:
            checked = checked[len(os.path.commonprefix([checked, overlap])) :]
        return masked, checked

    async def _without_overlap(self, overlap: str, new_text: str, masked: str, **who: Any) -> str:
        """Return the part of a masked window that the client does not have yet."""
        if masked.startswith(overlap):
            return masked[len(overlap) :]
        if masked.endswith(new_text):
            return new_text  # only text that is already sent was masked
        same = len(os.path.commonprefix([masked, overlap]))
        rest = masked[same:]
        if not any(overlap[pos : pos + 4] in rest for pos in range(same, len(overlap) - 3)):
            return rest  # it starts with an item that begins in the overlap and ends in the new text

        # Text that is already sent is still in `rest`. Mask both parts alone to find where it ends.
        alone = []
        for part in (overlap, new_text):
            verdict, part_masked, _ = await self._sanitize_text(
                "sanitizeModelResponse",
                part,
                direction="response",
                request_data=who.get("request_data"),
                user_api_key_dict=who.get("user_api_key_dict"),
            )
            alone.append(part_masked if verdict == "MASKED" else part)
        if masked.endswith(alone[1]):
            return alone[1]
        return masked[len(os.path.commonprefix([masked, alone[0]])) :]

    async def _scan_response_text_slots_batched(
        self,
        slots: List[Tuple[str, Callable[[str], None]]],
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> Tuple[bool, List[str]]:
        """Scan tool-call string leaves in nonce-delimited batches under the 65,536-token limit.

        Falls back to per-leaf scanning within a chunk only when the joined check returns MASKED
        or BLOCKED (or triggers a non-rate-limit error), so masking and blocking apply to the
        exact leaf without corrupting JSON structure or delimiters.
        """
        if not slots:
            return False, []
        if len(slots) == 1:
            leaf_text, leaf_setter = slots[0]
            did_mutate, san_txt = await self._scan_response_text_slot(
                leaf_text,
                leaf_setter,
                ma_state,
                observe_only=observe_only,
                request_data=request_data,
                user_api_key_dict=user_api_key_dict,
            )
            return did_mutate, [san_txt]

        marker = f"<<<AGY_FIELD_SEP_{secrets.token_hex(8)}>>>"
        while any(marker in txt for txt, _ in slots):
            marker = f"<<<AGY_FIELD_SEP_{secrets.token_hex(8)}>>>"
        sep = f"\n{marker}\n"
        sep_chars = len(sep)
        sep_tokens = (len(sep.encode("utf-8")) + 3) // 4

        chunks: List[List[Tuple[str, Callable[[str], None]]]] = []
        cur_chunk: List[Tuple[str, Callable[[str], None]]] = []
        cur_chars = 0
        cur_tokens = 0
        for slot in slots:
            txt = slot[0]
            t_chars = len(txt)
            t_tokens = (len(txt.encode("utf-8", errors="ignore")) + 3) // 4
            add_chars = t_chars + (sep_chars if cur_chunk else 0)
            add_tokens = t_tokens + (sep_tokens if cur_chunk else 0)
            if cur_chunk and (
                cur_chars + add_chars > MODEL_ARMOR_TOOL_BATCH_MAX_CHARS
                or cur_tokens + add_tokens > MODEL_ARMOR_TOOL_BATCH_MAX_EST_TOKENS
            ):
                chunks.append(cur_chunk)
                cur_chunk = [slot]
                cur_chars = t_chars
                cur_tokens = t_tokens
            else:
                cur_chunk.append(slot)
                cur_chars += add_chars
                cur_tokens += add_tokens
        if cur_chunk:
            chunks.append(cur_chunk)

        mutated = False
        out_texts: List[str] = []
        for chunk in chunks:
            if len(chunk) == 1:
                leaf_text, leaf_setter = chunk[0]
                did_mutate, san_txt = await self._scan_response_text_slot(
                    leaf_text,
                    leaf_setter,
                    ma_state,
                    observe_only=observe_only,
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                )
                mutated = mutated or did_mutate
                out_texts.append(san_txt)
                continue

            joined = sep.join(txt for txt, _ in chunk)
            t0 = time.monotonic()
            probe_ok = False
            probe_verdict = "BLOCKED"
            probe_filters: List[str] = []
            try:
                probe_verdict, _, probe_filters = await self._sanitize_text(
                    "sanitizeModelResponse",
                    joined,
                    direction="response",
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                    handle_unavailable=False,
                )
                probe_ok = True
            except HTTPException as exc:
                err_code = str((exc.headers or {}).get("X-AGY-Error-Code") or "")
                if exc.status_code == 503 and err_code == "MODEL_ARMOR_RATE_LIMITED":
                    if isinstance(request_data, dict):
                        await self._handle_model_armor_unavailable(
                            user_api_key_dict=user_api_key_dict,
                            data=request_data,
                            stage="response",
                            error_code="MODEL_ARMOR_RATE_LIMITED",
                            event="model_armor_quota_exceeded",
                        )
                    else:
                        _log_structured(
                            "ERROR",
                            "Model Armor quota exceeded during response scan (fail-closed 503)",
                            event="model_armor_quota_exceeded",
                            error_code="MODEL_ARMOR_RATE_LIMITED",
                            triggered_scope="model_armor_response",
                            http_status=503,
                        )
                    raise
                logger.warning(
                    "Batched Model Armor tool-call check failed (status=%s); falling back to per-field scan",
                    exc.status_code,
                )
            except Exception as exc:
                logger.warning(
                    "Batched Model Armor tool-call check failed (%s); falling back to per-field scan",
                    exc,
                )
            finally:
                ma_state["response_ms"] = round(
                    float(ma_state.get("response_ms") or 0.0)
                    + (time.monotonic() - t0) * 1000.0,
                    2,
                )

            if probe_ok and probe_verdict == "PASS":
                ma_state["scanned_count"] = int(ma_state.get("scanned_count") or 0) + len(chunk)
                self._record_ma_filters(ma_state, probe_filters, record_non_blocking_pi=True)
                ma_state["response_verdict"] = self._merge_verdict(
                    ma_state["response_verdict"], "PASS"
                )
                ma_state["verdict"] = self._merge_verdict(ma_state["verdict"], "PASS")
                out_texts.extend(txt for txt, _ in chunk)
                continue

            for leaf_text, leaf_setter in chunk:
                did_mutate, san_txt = await self._scan_response_text_slot(
                    leaf_text,
                    leaf_setter,
                    ma_state,
                    observe_only=observe_only,
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                )
                mutated = mutated or did_mutate
                out_texts.append(san_txt)

        return mutated, out_texts

    async def _sanitize_tool_args_value(
        self,
        value: Any,
        write_back: Callable[[Any], None],
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> Tuple[bool, List[str]]:
        """Sanitize structured dict/list or JSON-string tool-call arguments preserving valid JSON."""
        if isinstance(value, (dict, list)):
            slots = self._collect_json_string_slots(value)
            if not slots:
                return False, []
            return await self._scan_response_text_slots_batched(
                slots,
                ma_state,
                observe_only=observe_only,
                request_data=request_data,
                user_api_key_dict=user_api_key_dict,
            )

        if isinstance(value, str) and value and value != "redacted-by-litellm":
            parsed: Any = None
            parsed_ok = False
            try:
                parsed = json.loads(value)
                parsed_ok = True
            except Exception:
                parsed_ok = False

            if parsed_ok and isinstance(parsed, (dict, list)):
                slots = self._collect_json_string_slots(parsed)
                if not slots:
                    return False, []
                mutated, out_texts = await self._scan_response_text_slots_batched(
                    slots,
                    ma_state,
                    observe_only=observe_only,
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                )
                if mutated and not observe_only:
                    write_back(json.dumps(parsed, ensure_ascii=False))
                return mutated, out_texts

            if parsed_ok and isinstance(parsed, str):
                if not parsed or parsed == "redacted-by-litellm":
                    return False, []
                box = [parsed]
                did_mutate, san_txt = await self._scan_response_text_slot(
                    parsed,
                    lambda masked: box.__setitem__(0, masked),
                    ma_state,
                    observe_only=observe_only,
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                )
                if did_mutate and not observe_only:
                    write_back(json.dumps(box[0], ensure_ascii=False))
                return did_mutate, [san_txt]

            # Raw non-JSON or partial JSON string fallback
            did_mutate, san_txt = await self._scan_response_text_slot(
                value,
                write_back,
                ma_state,
                observe_only=observe_only,
                request_data=request_data,
                user_api_key_dict=user_api_key_dict,
            )
            return did_mutate, [san_txt]

        return False, []

    async def _sanitize_genai_candidates(
        self,
        response_obj: Any,
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> Tuple[bool, List[str]]:
        """Sanitize candidates[*].content.parts[*].text and functionCall.args in-place."""
        candidates = _safe_field(response_obj, "candidates")
        if not isinstance(candidates, list):
            return False, []

        mutated = False
        sanitized_texts: List[str] = []
        for cand in candidates:
            content = _safe_field(cand, "content")
            parts = _safe_field(content, "parts")
            if not isinstance(parts, list):
                continue
            for part in parts:
                text = _safe_field(part, "text")
                if isinstance(text, str) and text and text != "redacted-by-litellm":
                    setter: Callable[[str], None] = (
                        (lambda m_txt, p=part: p.__setitem__("text", m_txt))
                        if isinstance(part, dict)
                        else (lambda m_txt, p=part: setattr(p, "text", m_txt))
                    )
                    did_mutate, san_txt = await self._scan_response_text_slot(
                        text,
                        setter,
                        ma_state,
                        observe_only=observe_only,
                        request_data=request_data,
                        user_api_key_dict=user_api_key_dict,
                    )
                    mutated = mutated or did_mutate
                    sanitized_texts.append(san_txt)

                fc = _safe_field(part, "functionCall") or _safe_field(part, "function_call")
                if fc is not None:
                    args = _safe_field(fc, "args")
                    if args is not None:
                        write_args: Callable[[Any], None] = (
                            (lambda val, f=fc: f.__setitem__("args", val))
                            if isinstance(fc, dict)
                            else (lambda val, f=fc: setattr(f, "args", val))
                        )
                        fc_mutated, fc_texts = await self._sanitize_tool_args_value(
                            args,
                            write_args,
                            ma_state,
                            observe_only=observe_only,
                            request_data=request_data,
                            user_api_key_dict=user_api_key_dict,
                        )
                        mutated = mutated or fc_mutated
                        sanitized_texts.extend(fc_texts)
        return mutated, sanitized_texts

    async def _sanitize_responses_output_item(
        self,
        item: Any,
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> Tuple[bool, List[str]]:
        """Sanitize one OpenAI Responses API output item (dict or object) in-place."""
        if item is None:
            return False, []
        mutated = False
        sanitized_texts: List[str] = []
        who = {
            "observe_only": observe_only,
            "request_data": request_data,
            "user_api_key_dict": user_api_key_dict,
        }
        item_type = str(_safe_field(item, "type") or "").strip().lower()
        if item_type == "function_call":
            raw_args = _safe_field(item, "arguments")
            if raw_args is not None:
                fc_mut, fc_texts = await self._sanitize_tool_args_value(
                    raw_args,
                    functools.partial(_set_field, item, "arguments"),
                    ma_state,
                    **who,
                )
                mutated = mutated or fc_mut
                sanitized_texts.extend(fc_texts)
        elif item_type == "mcp_call":
            for arg_key in ("arguments", "input"):
                raw_args = _safe_field(item, arg_key)
                if raw_args is not None:
                    mc_mut, mc_texts = await self._sanitize_tool_args_value(
                        raw_args,
                        functools.partial(_set_field, item, arg_key),
                        ma_state,
                        **who,
                    )
                    mutated = mutated or mc_mut
                    sanitized_texts.extend(mc_texts)
        elif item_type == "custom_tool_call":
            raw_input = _safe_field(item, "input")
            if raw_input is not None:
                ct_mut, ct_texts = await self._sanitize_tool_args_value(
                    raw_input,
                    functools.partial(_set_field, item, "input"),
                    ma_state,
                    **who,
                )
                mutated = mutated or ct_mut
                sanitized_texts.extend(ct_texts)
        elif item_type == "local_shell_call":
            action = _safe_field(item, "action")
            if isinstance(action, list):
                ls_mut, ls_texts = await self._sanitize_tool_args_value(
                    action,
                    functools.partial(_set_field, item, "action"),
                    ma_state,
                    **who,
                )
                mutated = mutated or ls_mut
                sanitized_texts.extend(ls_texts)
            elif action is not None:
                cmd = _safe_field(action, "command")
                if cmd is not None:
                    ls_mut, ls_texts = await self._sanitize_tool_args_value(
                        cmd,
                        functools.partial(_set_field, action, "command"),
                        ma_state,
                        **who,
                    )
                    mutated = mutated or ls_mut
                    sanitized_texts.extend(ls_texts)
        elif item_type == "message":
            content = _safe_field(item, "content")
            if isinstance(content, list):
                for blk in content:
                    for txt_key in ("text", "refusal"):
                        txt = _safe_field(blk, txt_key)
                        if isinstance(txt, str) and txt and txt != "redacted-by-litellm":
                            did_mut, san_txt = await self._scan_response_text_slot(
                                txt,
                                functools.partial(_set_field, blk, txt_key),
                                ma_state,
                                **who,
                            )
                            mutated = mutated or did_mut
                            sanitized_texts.append(san_txt)
        elif item_type == "reasoning":
            for section_key in ("summary", "content"):
                blocks = _safe_field(item, section_key)
                if isinstance(blocks, list):
                    for blk in blocks:
                        txt = _safe_field(blk, "text")
                        if isinstance(txt, str) and txt and txt != "redacted-by-litellm":
                            did_mut, _ = await self._scan_response_text_slot(
                                txt,
                                functools.partial(_set_field, blk, "text"),
                                ma_state,
                                **who,
                            )
                            mutated = mutated or did_mut
        return mutated, sanitized_texts

    async def _sanitize_responses_envelope(
        self,
        container: Any,
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> Tuple[bool, List[str]]:
        """Sanitize an OpenAI Responses API response object (`output[*]` and `output_text`)."""
        if container is None:
            return False, []
        mutated = False
        sanitized_texts: List[str] = []
        who = {
            "observe_only": observe_only,
            "request_data": request_data,
            "user_api_key_dict": user_api_key_dict,
        }
        output_items = _safe_field(container, "output")
        has_output_items = isinstance(output_items, list) and len(output_items) > 0
        if isinstance(output_items, list):
            for item in output_items:
                it_mut, it_texts = await self._sanitize_responses_output_item(
                    item, ma_state, **who
                )
                mutated = mutated or it_mut
                sanitized_texts.extend(it_texts)
        top_out_txt = _safe_field(container, "output_text")
        if isinstance(top_out_txt, str) and top_out_txt and top_out_txt != "redacted-by-litellm":
            if _can_set_field(container, "output_text"):
                ot_mut, ot_txt = await self._scan_response_text_slot(
                    top_out_txt,
                    functools.partial(_set_field, container, "output_text"),
                    ma_state,
                    **who,
                )
                mutated = mutated or ot_mut
                if not has_output_items:
                    sanitized_texts.append(ot_txt)
            elif not has_output_items:
                ot_mut, ot_txt = await self._scan_response_text_slot(
                    top_out_txt,
                    lambda _masked: None,
                    ma_state,
                    **who,
                )
                mutated = mutated or ot_mut
                sanitized_texts.append(ot_txt)
        return mutated, sanitized_texts

    async def _sanitize_non_native_response(
        self,
        response_obj: Any,
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> Tuple[bool, List[str]]:
        """Sanitize OpenAI text/thoughts/tool_calls and Anthropic text/tool_use inputs in-place."""
        mutated = False
        sanitized_texts: List[str] = []
        who = {
            "observe_only": observe_only,
            "request_data": request_data,
            "user_api_key_dict": user_api_key_dict,
        }

        # 1. OpenAI choices[*].message / choices[*].delta (thoughts, content, refusal, all kinds of tool calls)
        choices = _safe_field(response_obj, "choices")
        if isinstance(choices, list):
            for ch in choices:
                seen_objs: List[int] = []
                for container in (_safe_field(ch, "message"), _safe_field(ch, "delta")):
                    if container is None or id(container) in seen_objs:
                        continue
                    seen_objs.append(id(container))

                    thoughts = _read_thoughts(container)
                    if thoughts:
                        did_mutate, _ = await self._scan_response_text_slot(
                            thoughts, functools.partial(_replace_thoughts, container), ma_state, **who
                        )
                        mutated = mutated or did_mutate

                    for _, holder, field in _answer_texts(container):
                        did_mutate, san_txt = await self._scan_response_text_slot(
                            _safe_field(holder, field),
                            functools.partial(_set_field, holder, field),
                            ma_state,
                            **who,
                        )
                        mutated = mutated or did_mutate
                        sanitized_texts.append(san_txt)

                    for _, holder, field in _tool_call_arguments(container):
                        tc_mut, tc_texts = await self._sanitize_tool_args_value(
                            _safe_field(holder, field),
                            functools.partial(_set_field, holder, field),
                            ma_state,
                            **who,
                        )
                        mutated = mutated or tc_mut
                        sanitized_texts.extend(tc_texts)

        # 2. Anthropic content[*] (`text` and `tool_use.input`)
        anth_content = _safe_field(response_obj, "content")
        if isinstance(anth_content, list):
            for block in anth_content:
                txt = _safe_field(block, "text")
                if isinstance(txt, str) and txt and txt != "redacted-by-litellm":
                    b_setter: Callable[[str], None] = (
                        (lambda m_txt, b=block: b.__setitem__("text", m_txt))
                        if isinstance(block, dict)
                        else (lambda m_txt, b=block: setattr(b, "text", m_txt))
                    )
                    did_mutate, san_txt = await self._scan_response_text_slot(
                        txt,
                        b_setter,
                        ma_state,
                        observe_only=observe_only,
                        request_data=request_data,
                        user_api_key_dict=user_api_key_dict,
                    )
                    mutated = mutated or did_mutate
                    sanitized_texts.append(san_txt)

                if str(_safe_field(block, "type") or "").strip().lower() == "tool_use":
                    tool_input = _safe_field(block, "input")
                    if tool_input is not None:
                        write_input: Callable[[Any], None] = (
                            (lambda val, b=block: b.__setitem__("input", val))
                            if isinstance(block, dict)
                            else (lambda val, b=block: setattr(b, "input", val))
                        )
                        tu_mut, tu_texts = await self._sanitize_tool_args_value(
                            tool_input,
                            write_input,
                            ma_state,
                            observe_only=observe_only,
                            request_data=request_data,
                            user_api_key_dict=user_api_key_dict,
                        )
                        mutated = mutated or tu_mut
                        sanitized_texts.extend(tu_texts)

        # 3. Anthropic streaming content_block (`tool_use.input`) or delta (`text` / `partial_json`)
        content_block = _safe_field(response_obj, "content_block")
        if (
            content_block is not None
            and str(_safe_field(content_block, "type") or "").strip().lower() == "tool_use"
        ):
            cb_input = _safe_field(content_block, "input")
            if cb_input is not None:
                write_cb_in: Callable[[Any], None] = (
                    (lambda val, b=content_block: b.__setitem__("input", val))
                    if isinstance(content_block, dict)
                    else (lambda val, b=content_block: setattr(b, "input", val))
                )
                cb_mut, cb_texts = await self._sanitize_tool_args_value(
                    cb_input,
                    write_cb_in,
                    ma_state,
                    observe_only=observe_only,
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                )
                mutated = mutated or cb_mut
                sanitized_texts.extend(cb_texts)

        top_delta = _safe_field(response_obj, "delta")
        if top_delta is not None:
            d_txt = _safe_field(top_delta, "text")
            if isinstance(d_txt, str) and d_txt and d_txt != "redacted-by-litellm":
                d_setter: Callable[[str], None] = (
                    (lambda m_txt, d=top_delta: d.__setitem__("text", m_txt))
                    if isinstance(top_delta, dict)
                    else (lambda m_txt, d=top_delta: setattr(d, "text", m_txt))
                )
                did_mutate, san_txt = await self._scan_response_text_slot(
                    d_txt,
                    d_setter,
                    ma_state,
                    observe_only=observe_only,
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                )
                mutated = mutated or did_mutate
                sanitized_texts.append(san_txt)

            p_json = _safe_field(top_delta, "partial_json")
            if isinstance(p_json, str) and p_json and p_json != "redacted-by-litellm":
                write_pj: Callable[[Any], None] = (
                    (lambda val, d=top_delta: d.__setitem__("partial_json", val))
                    if isinstance(top_delta, dict)
                    else (lambda val, d=top_delta: setattr(d, "partial_json", val))
                )
                pj_mut, pj_texts = await self._sanitize_tool_args_value(
                    p_json,
                    write_pj,
                    ma_state,
                    observe_only=observe_only,
                    request_data=request_data,
                    user_api_key_dict=user_api_key_dict,
                )
                mutated = mutated or pj_mut
                sanitized_texts.extend(pj_texts)

        # 4. OpenAI Responses API `output[*]`, `output_text`, and non-SSE Responses event objects
        if isinstance(_safe_field(response_obj, "output"), list) or isinstance(
            _safe_field(response_obj, "output_text"), str
        ):
            r_mut, r_texts = await self._sanitize_responses_envelope(response_obj, ma_state, **who)
            mutated = mutated or r_mut
            sanitized_texts.extend(r_texts)

        resp_ev_type = str(_safe_field(response_obj, "type") or "")
        if resp_ev_type in ("response.output_text.delta", "response.refusal.delta"):
            if isinstance(top_delta, str) and top_delta and top_delta != "redacted-by-litellm":
                did_mut, san_txt = await self._scan_response_text_slot(
                    top_delta,
                    functools.partial(_set_field, response_obj, "delta"),
                    ma_state,
                    **who,
                )
                mutated = mutated or did_mut
                sanitized_texts.append(san_txt)
        elif resp_ev_type in (
            "response.reasoning_summary_text.delta",
            "response.reasoning_text.delta",
        ):
            if isinstance(top_delta, str) and top_delta and top_delta != "redacted-by-litellm":
                did_mut, _ = await self._scan_response_text_slot(
                    top_delta,
                    functools.partial(_set_field, response_obj, "delta"),
                    ma_state,
                    **who,
                )
                mutated = mutated or did_mut
        elif resp_ev_type in (
            "response.function_call_arguments.delta",
            "response.mcp_call_arguments.delta",
            "response.custom_tool_call_input.delta",
        ):
            if isinstance(top_delta, str) and top_delta and top_delta != "redacted-by-litellm":
                fc_mut, fc_texts = await self._sanitize_tool_args_value(
                    top_delta,
                    functools.partial(_set_field, response_obj, "delta"),
                    ma_state,
                    **who,
                )
                mutated = mutated or fc_mut
                sanitized_texts.extend(fc_texts)
        elif resp_ev_type in (
            "response.function_call_arguments.done",
            "response.mcp_call_arguments.done",
        ):
            done_args = _safe_field(response_obj, "arguments")
            if done_args is not None:
                fc_mut, fc_texts = await self._sanitize_tool_args_value(
                    done_args,
                    functools.partial(_set_field, response_obj, "arguments"),
                    ma_state,
                    **who,
                )
                mutated = mutated or fc_mut
                sanitized_texts.extend(fc_texts)
        elif resp_ev_type == "response.custom_tool_call_input.done":
            done_input = _safe_field(response_obj, "input")
            if done_input is not None:
                ct_mut, ct_texts = await self._sanitize_tool_args_value(
                    done_input,
                    functools.partial(_set_field, response_obj, "input"),
                    ma_state,
                    **who,
                )
                mutated = mutated or ct_mut
                sanitized_texts.extend(ct_texts)
        elif resp_ev_type in (
            "response.output_text.done",
            "response.reasoning_summary_text.done",
            "response.reasoning_text.done",
        ):
            done_txt = _safe_field(response_obj, "text")
            if isinstance(done_txt, str) and done_txt and done_txt != "redacted-by-litellm":
                did_mut, san_txt = await self._scan_response_text_slot(
                    done_txt,
                    functools.partial(_set_field, response_obj, "text"),
                    ma_state,
                    **who,
                )
                mutated = mutated or did_mut
                if resp_ev_type == "response.output_text.done":
                    sanitized_texts.append(san_txt)
        elif resp_ev_type == "response.refusal.done":
            done_ref = _safe_field(response_obj, "refusal")
            if isinstance(done_ref, str) and done_ref and done_ref != "redacted-by-litellm":
                did_mut, san_txt = await self._scan_response_text_slot(
                    done_ref,
                    functools.partial(_set_field, response_obj, "refusal"),
                    ma_state,
                    **who,
                )
                mutated = mutated or did_mut
                sanitized_texts.append(san_txt)
        elif resp_ev_type in ("response.content_part.done", "response.content_part.added"):
            ev_part = _safe_field(response_obj, "part")
            if ev_part is not None:
                for txt_key in ("text", "refusal"):
                    p_txt = _safe_field(ev_part, txt_key)
                    if isinstance(p_txt, str) and p_txt and p_txt != "redacted-by-litellm":
                        did_mut, san_txt = await self._scan_response_text_slot(
                            p_txt,
                            functools.partial(_set_field, ev_part, txt_key),
                            ma_state,
                            **who,
                        )
                        mutated = mutated or did_mut
                        sanitized_texts.append(san_txt)
        elif resp_ev_type in (
            "response.reasoning_summary_part.done",
            "response.reasoning_summary_part.added",
        ):
            ev_part = _safe_field(response_obj, "part")
            if ev_part is not None:
                p_txt = _safe_field(ev_part, "text")
                if isinstance(p_txt, str) and p_txt and p_txt != "redacted-by-litellm":
                    did_mut, _ = await self._scan_response_text_slot(
                        p_txt,
                        functools.partial(_set_field, ev_part, "text"),
                        ma_state,
                        **who,
                    )
                    mutated = mutated or did_mut
        elif resp_ev_type == "response.output_item.done":
            ev_item = _safe_field(response_obj, "item")
            if ev_item is not None:
                it_mut, it_texts = await self._sanitize_responses_output_item(
                    ev_item, ma_state, **who
                )
                mutated = mutated or it_mut
                sanitized_texts.extend(it_texts)
        elif resp_ev_type in ("response.completed", "response.incomplete", "response.failed"):
            inner_resp = _safe_field(response_obj, "response")
            if inner_resp is not None:
                ir_mut, ir_texts = await self._sanitize_responses_envelope(
                    inner_resp, ma_state, **who
                )
                mutated = mutated or ir_mut
                sanitized_texts.extend(ir_texts)

        return mutated, sanitized_texts

    async def async_post_call_success_hook(
        self,
        data: Dict[str, Any],
        user_api_key_dict: Any,
        response: Any,
        **kwargs: Any,
    ) -> Any:
        effective_tpl = await self._get_effective_template_id()
        if not self._is_configured(effective_tpl):
            return response

        has_candidates = _safe_field(response, "candidates") is not None
        has_non_native = (
            _safe_field(response, "choices") is not None
            or isinstance(_safe_field(response, "content"), list)
            or isinstance(_safe_field(response, "output"), list)
            or isinstance(_safe_field(response, "output_text"), str)
        )
        if not has_candidates and not has_non_native:
            return response

        mode = await self._get_model_armor_mode()
        if mode == "disabled":
            return response

        req_data = data if isinstance(data, dict) else {}
        ma_state = self._ensure_ma_state(req_data)
        with _otel_span(
            "agy.model_armor.response",
            data,
            {"agy.model_armor.mode": mode, "agy.model_armor.streaming": False},
        ) as span:
            try:
                if has_candidates:
                    _, texts = await self._sanitize_genai_candidates(
                        response,
                        ma_state,
                        observe_only=(mode == "observe_only"),
                        request_data=req_data,
                        user_api_key_dict=user_api_key_dict,
                    )
                else:
                    _, texts = await self._sanitize_non_native_response(
                        response,
                        ma_state,
                        observe_only=(mode == "observe_only"),
                        request_data=req_data,
                        user_api_key_dict=user_api_key_dict,
                    )
            except HTTPException as exc:
                if span is not None:
                    try:
                        span.set_attribute("agy.model_armor.verdict", str(ma_state.get("response_verdict") or "BLOCKED"))
                        span.set_attribute("agy.model_armor.response_ms", float(ma_state.get("response_ms") or 0.0))
                    except Exception:
                        pass
                if exc.status_code == 400 and ma_state.get("response_verdict") == "BLOCKED":
                    await self._emit_blocked_audit(
                        user_api_key_dict=user_api_key_dict,
                        data=req_data,
                        stage="response",
                        matched_filters=list(ma_state.get("matched_filters") or []),
                        sanitized_prompt=list(ma_state.get("sanitized_prompt") or []),
                        response_obj=response,
                    )
                elif exc.status_code == 503:
                    await self._handle_model_armor_unavailable(
                        user_api_key_dict=user_api_key_dict,
                        data=req_data,
                        stage="response",
                        response_obj=response,
                    )
                raise
            if span is not None:
                try:
                    span.set_attribute("agy.model_armor.verdict", str(ma_state.get("response_verdict") or "SKIPPED"))
                    span.set_attribute("agy.model_armor.response_ms", float(ma_state.get("response_ms") or 0.0))
                    if ma_state.get("matched_filters"):
                        span.set_attribute(
                            "agy.model_armor.findings",
                            ",".join(str(f) for f in ma_state["matched_filters"]),
                        )
                except Exception:
                    pass
        if texts:
            ma_state["sanitized_response"] = "".join(texts)
        return response

    async def async_post_call_response_headers_hook(
        self,
        data: Dict[str, Any],
        user_api_key_dict: Any,
        response: Any,
        request_headers: Optional[Dict[str, str]] = None,
        **kwargs: Any,
    ) -> Dict[str, str]:
        ma_state = _resolve_trusted_ma_state(data)
        if not isinstance(ma_state, _InternalModelArmorState):
            return {}
        headers: Dict[str, str] = {
            "X-AGY-Model-Armor-Verdict": str(ma_state.get("verdict") or "SKIPPED"),
        }
        findings = ma_state.get("matched_filters") or []
        if isinstance(findings, list) and findings:
            headers["X-AGY-Model-Armor-Findings"] = ",".join(str(f) for f in findings)
        return headers

    @classmethod
    def _extract_responses_event_channels(cls, frame: Any) -> Optional[Dict[str, Any]]:
        """Extract buffered channel entries and structured slots for a Responses `response.*` event."""
        ev_type = str(_safe_field(frame, "type") or "")
        if not ev_type.startswith("response."):
            return None

        texts: List[Tuple[Tuple[Any, ...], str, Callable[[Any], None]]] = []
        structured_tool_slots: List[Tuple[str, Callable[[str], None]]] = []
        flush_channels: List[Tuple[Any, ...]] = []
        is_terminal = False

        def _collect_responses_output_item_slots(item_obj: Any) -> None:
            if item_obj is None:
                return
            item_type = str(_safe_field(item_obj, "type") or "").strip().lower()
            if item_type == "function_call":
                raw_args = _safe_field(item_obj, "arguments")
                if isinstance(raw_args, (dict, list)):
                    structured_tool_slots.extend(cls._collect_json_string_slots(raw_args))
                elif isinstance(raw_args, str) and raw_args:
                    structured_tool_slots.append(
                        (raw_args, functools.partial(_set_field, item_obj, "arguments"))
                    )
            elif item_type == "mcp_call":
                for arg_key in ("arguments", "input"):
                    raw_args = _safe_field(item_obj, arg_key)
                    if isinstance(raw_args, (dict, list)):
                        structured_tool_slots.extend(cls._collect_json_string_slots(raw_args))
                    elif isinstance(raw_args, str) and raw_args:
                        structured_tool_slots.append(
                            (raw_args, functools.partial(_set_field, item_obj, arg_key))
                        )
            elif item_type == "custom_tool_call":
                raw_in = _safe_field(item_obj, "input")
                if isinstance(raw_in, (dict, list)):
                    structured_tool_slots.extend(cls._collect_json_string_slots(raw_in))
                elif isinstance(raw_in, str) and raw_in:
                    structured_tool_slots.append(
                        (raw_in, functools.partial(_set_field, item_obj, "input"))
                    )
            elif item_type == "local_shell_call":
                action = _safe_field(item_obj, "action")
                if isinstance(action, list):
                    structured_tool_slots.extend(cls._collect_json_string_slots(action))
                elif action is not None:
                    cmd = _safe_field(action, "command")
                    if isinstance(cmd, (dict, list)):
                        structured_tool_slots.extend(cls._collect_json_string_slots(cmd))
                    elif isinstance(cmd, str) and cmd:
                        structured_tool_slots.append(
                            (cmd, functools.partial(_set_field, action, "command"))
                        )
            elif item_type == "message":
                content_list = _safe_field(item_obj, "content")
                if isinstance(content_list, list):
                    for blk in content_list:
                        if blk is None:
                            continue
                        for txt_key in ("text", "refusal"):
                            txt_val = _safe_field(blk, txt_key)
                            if isinstance(txt_val, str) and txt_val:
                                structured_tool_slots.append(
                                    (txt_val, functools.partial(_set_field, blk, txt_key))
                                )
            elif item_type == "reasoning":
                for section_key in ("summary", "content"):
                    blocks = _safe_field(item_obj, section_key)
                    if isinstance(blocks, list):
                        for blk in blocks:
                            if blk is None:
                                continue
                            txt_val = _safe_field(blk, "text")
                            if isinstance(txt_val, str) and txt_val:
                                structured_tool_slots.append(
                                    (txt_val, functools.partial(_set_field, blk, "text"))
                                )

        def _responses_tool_key(src: Any, fallback_src: Any, key_name: str = "item_id") -> Any:
            val = _safe_field(src, key_name)
            if val is not None and val != "":
                return val
            return _safe_field(fallback_src, "output_index")

        if ev_type in ("response.output_text.delta", "response.refusal.delta"):
            r_delta = _safe_field(frame, "delta")
            if isinstance(r_delta, str) and r_delta:
                texts.append(((0, "content"), r_delta, functools.partial(_set_field, frame, "delta")))
        elif ev_type in (
            "response.reasoning_summary_text.delta",
            "response.reasoning_text.delta",
        ):
            r_delta = _safe_field(frame, "delta")
            if isinstance(r_delta, str) and r_delta:
                texts.append(((0, "thoughts"), r_delta, functools.partial(_set_field, frame, "delta")))
        elif ev_type in (
            "response.function_call_arguments.delta",
            "response.mcp_call_arguments.delta",
            "response.custom_tool_call_input.delta",
        ):
            r_delta = _safe_field(frame, "delta")
            if isinstance(r_delta, str):
                texts.append((
                    (0, "tool", _responses_tool_key(frame, frame)),
                    r_delta,
                    functools.partial(_set_field, frame, "delta"),
                ))
        elif ev_type in (
            "response.function_call_arguments.done",
            "response.mcp_call_arguments.done",
        ):
            r_args = _safe_field(frame, "arguments")
            if isinstance(r_args, str) and r_args:
                structured_tool_slots.append(
                    (r_args, functools.partial(_set_field, frame, "arguments"))
                )
            elif isinstance(r_args, (dict, list)):
                structured_tool_slots.extend(cls._collect_json_string_slots(r_args))
            flush_channels.append((0, "tool", _responses_tool_key(frame, frame)))
        elif ev_type == "response.custom_tool_call_input.done":
            r_in = _safe_field(frame, "input")
            if isinstance(r_in, str) and r_in:
                structured_tool_slots.append(
                    (r_in, functools.partial(_set_field, frame, "input"))
                )
            elif isinstance(r_in, (dict, list)):
                structured_tool_slots.extend(cls._collect_json_string_slots(r_in))
            flush_channels.append((0, "tool", _responses_tool_key(frame, frame)))
        elif ev_type == "response.output_text.done":
            r_txt = _safe_field(frame, "text")
            if isinstance(r_txt, str) and r_txt:
                structured_tool_slots.append((r_txt, functools.partial(_set_field, frame, "text")))
            flush_channels.append((0, "content"))
        elif ev_type == "response.refusal.done":
            r_ref = _safe_field(frame, "refusal")
            if isinstance(r_ref, str) and r_ref:
                structured_tool_slots.append((r_ref, functools.partial(_set_field, frame, "refusal")))
            flush_channels.append((0, "content"))
        elif ev_type in (
            "response.reasoning_summary_text.done",
            "response.reasoning_text.done",
        ):
            r_txt = _safe_field(frame, "text")
            if isinstance(r_txt, str) and r_txt:
                structured_tool_slots.append((r_txt, functools.partial(_set_field, frame, "text")))
            flush_channels.append((0, "thoughts"))
        elif ev_type in ("response.content_part.done", "response.content_part.added"):
            part_obj = _safe_field(frame, "part")
            if part_obj is not None:
                for txt_key in ("text", "refusal"):
                    p_txt = _safe_field(part_obj, txt_key)
                    if isinstance(p_txt, str) and p_txt and p_txt != "redacted-by-litellm":
                        structured_tool_slots.append(
                            (p_txt, functools.partial(_set_field, part_obj, txt_key))
                        )
            if ev_type == "response.content_part.done":
                flush_channels.append((0, "content"))
        elif ev_type in (
            "response.reasoning_summary_part.done",
            "response.reasoning_summary_part.added",
        ):
            part_obj = _safe_field(frame, "part")
            if part_obj is not None:
                p_txt = _safe_field(part_obj, "text")
                if isinstance(p_txt, str) and p_txt and p_txt != "redacted-by-litellm":
                    structured_tool_slots.append(
                        (p_txt, functools.partial(_set_field, part_obj, "text"))
                    )
            if ev_type == "response.reasoning_summary_part.done":
                flush_channels.append((0, "thoughts"))
        elif ev_type == "response.output_item.done":
            item_obj = _safe_field(frame, "item")
            if item_obj is not None:
                item_type = str(_safe_field(item_obj, "type") or "").strip().lower()
                _collect_responses_output_item_slots(item_obj)
                if item_type in ("function_call", "mcp_call", "custom_tool_call", "local_shell_call"):
                    flush_channels.append((0, "tool", _responses_tool_key(item_obj, frame, "id")))
                elif item_type == "message":
                    flush_channels.append((0, "content"))
                elif item_type == "reasoning":
                    flush_channels.append((0, "thoughts"))
        elif ev_type in ("response.completed", "response.incomplete", "response.failed"):
            is_terminal = True
            resp_obj = _safe_field(frame, "response")
            if resp_obj is not None:
                resp_output = _safe_field(resp_obj, "output")
                if isinstance(resp_output, list):
                    for out_item in resp_output:
                        _collect_responses_output_item_slots(out_item)
                resp_out_txt = _safe_field(resp_obj, "output_text")
                if isinstance(resp_out_txt, str) and resp_out_txt:
                    ot_setter: Callable[[str], None] = (
                        functools.partial(_set_field, resp_obj, "output_text")
                        if _can_set_field(resp_obj, "output_text")
                        else (lambda _masked: None)
                    )
                    structured_tool_slots.append((resp_out_txt, ot_setter))

        return {
            "frame": frame,
            "other_lines": [],
            "texts": texts,
            "structured_tool_slots": structured_tool_slots,
            "is_terminal": is_terminal,
            "flush_channels": flush_channels,
            "closed_block_index": None,
        }

    @classmethod
    def _parse_sse_frame_channels(
        cls,
        raw_event: str,
        request_data: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Parse one SSE event: its texts as in `_read_chat_texts`, and structured tool arguments."""
        lines = raw_event.splitlines()
        data_lines: List[str] = []
        other_lines: List[str] = []
        for line in lines:
            if line.startswith("data:"):
                data_lines.append(line[5:].lstrip(" "))
            else:
                other_lines.append(line)

        empty_res: Dict[str, Any] = {
            "frame": None,
            "other_lines": other_lines,
            "texts": [],
            "structured_tool_slots": [],
            "is_terminal": False,
            "flush_channels": [],
            "closed_block_index": None,
        }
        if not data_lines:
            return empty_res

        payload_str = "\n".join(data_lines).strip()
        if not payload_str or payload_str == "[DONE]":
            empty_res["is_terminal"] = payload_str == "[DONE]"
            return empty_res

        try:
            frame = json.loads(payload_str)
        except json.JSONDecodeError:
            return empty_res

        if not isinstance(frame, dict):
            return empty_res

        # Capture stream usageMetadata / OpenAI usage / Anthropic message_start usage
        _merge_stream_usage(request_data, frame)

        texts: List[Tuple[Tuple[Any, ...], str, Callable[[Any], None]]] = []
        structured_tool_slots: List[Tuple[str, Callable[[str], None]]] = []
        is_terminal = False
        flush_channels: List[Tuple[Any, ...]] = []
        closed_block_index: Any = None

        # 1. Native GenAI candidates[*].content.parts[*].text & functionCall.args
        candidates = frame.get("candidates")
        if isinstance(candidates, list):
            for cand in candidates:
                if not isinstance(cand, dict):
                    continue
                if cand.get("finishReason") or cand.get("finish_reason"):
                    is_terminal = True
                content = cand.get("content")
                parts = content.get("parts") if isinstance(content, dict) else None
                if not isinstance(parts, list):
                    continue
                for part in parts:
                    if not isinstance(part, dict):
                        continue
                    if isinstance(part.get("text"), str) and part["text"]:
                        texts.append(((0, "content"), part["text"], functools.partial(_set_field, part, "text")))
                    fc = part.get("functionCall") or part.get("function_call")
                    if isinstance(fc, dict) and fc.get("args") is not None:
                        args_val = fc.get("args")
                        if isinstance(args_val, (dict, list)):
                            structured_tool_slots.extend(cls._collect_json_string_slots(args_val))
                        elif isinstance(args_val, str) and args_val:
                            structured_tool_slots.append(
                                (args_val, lambda val, f=fc: f.__setitem__("args", val))
                            )

        # 2. OpenAI choices[*].delta / message (content + tool_calls[*].function.arguments)
        choices = frame.get("choices")
        if isinstance(choices, list):
            for channel, text, replace in cls._read_chat_texts(choices):
                if isinstance(text, str):
                    texts.append((channel, text, replace))
                else:
                    structured_tool_slots.extend(cls._collect_json_string_slots(text))
            for ch in choices:
                if not isinstance(ch, dict):
                    continue
                if ch.get("finish_reason"):
                    is_terminal = True
                msg = ch.get("message")
                if isinstance(msg, dict) and not isinstance(ch.get("delta"), dict):
                    if isinstance(msg.get("content"), str) and msg["content"]:
                        texts.append(((0, "content"), msg["content"], functools.partial(_set_field, msg, "content")))
                    for _, fn, field in _tool_call_arguments(msg):
                        raw_args = _safe_field(fn, field)
                        if isinstance(raw_args, (dict, list)):
                            structured_tool_slots.extend(cls._collect_json_string_slots(raw_args))
                        elif isinstance(raw_args, str) and raw_args:
                            structured_tool_slots.append((raw_args, functools.partial(_set_field, fn, field)))

        # 3. Anthropic SSE frames (content_block_start / content_block_delta / content_block_stop)
        ev_type = str(frame.get("type") or "")
        if ev_type == "content_block_delta":
            delta = frame.get("delta")
            if isinstance(delta, dict):
                if isinstance(delta.get("text"), str) and delta["text"]:
                    texts.append(((0, "content"), delta["text"], functools.partial(_set_field, delta, "text")))
                if isinstance(delta.get("thinking"), str) and delta["thinking"]:
                    texts.append(
                        ((0, "thoughts"), delta["thinking"], functools.partial(_set_field, delta, "thinking"))
                    )
                if isinstance(delta.get("partial_json"), str):
                    channel = (0, "tool", frame.get("index"))
                    texts.append((channel, delta["partial_json"], functools.partial(_set_field, delta, "partial_json")))
        elif ev_type == "content_block_start":
            cb_obj = frame.get("content_block")
            if (
                isinstance(cb_obj, dict)
                and str(cb_obj.get("type") or "").strip().lower() == "tool_use"
                and cb_obj.get("input") is not None
            ):
                cb_in = cb_obj.get("input")
                if isinstance(cb_in, (dict, list)):
                    structured_tool_slots.extend(cls._collect_json_string_slots(cb_in))
                elif isinstance(cb_in, str) and cb_in:
                    structured_tool_slots.append(
                        (cb_in, lambda val, b=cb_obj: b.__setitem__("input", val))
                    )
        elif ev_type == "content_block_stop":
            closed_block_index = frame.get("index")
            if closed_block_index is not None:
                flush_channels.append((0, "tool", closed_block_index))
            flush_channels.append((0, "thoughts"))
            flush_channels.append((0, "content"))
        elif ev_type in ("message_stop", "message_delta"):
            is_terminal = True

        # 4. Anthropic non-delta `content[*]` tool_use blocks inside an SSE frame
        anth_content = frame.get("content")
        if isinstance(anth_content, list):
            for blk in anth_content:
                if not isinstance(blk, dict):
                    continue
                if str(blk.get("type") or "").strip().lower() == "tool_use" and blk.get("input") is not None:
                    b_in = blk.get("input")
                    if isinstance(b_in, (dict, list)):
                        structured_tool_slots.extend(cls._collect_json_string_slots(b_in))
                    elif isinstance(b_in, str) and b_in:
                        structured_tool_slots.append(
                            (b_in, lambda val, b=blk: b.__setitem__("input", val))
                        )

        # 5. OpenAI Responses API SSE frames
        resp_ch = cls._extract_responses_event_channels(frame)
        if resp_ch is not None:
            texts.extend(resp_ch["texts"])
            structured_tool_slots.extend(resp_ch["structured_tool_slots"])
            flush_channels.extend(resp_ch["flush_channels"])
            is_terminal = is_terminal or bool(resp_ch["is_terminal"])

        return {
            "frame": frame,
            "other_lines": other_lines,
            "texts": texts,
            "structured_tool_slots": structured_tool_slots,
            "is_terminal": is_terminal,
            "flush_channels": flush_channels,
            "closed_block_index": closed_block_index,
        }

    @classmethod
    def _parse_sse_frame_text(
        cls,
        raw_event: str,
        request_data: Dict[str, Any],
    ) -> Tuple[Optional[Dict[str, Any]], List[str], str, List[Callable[[str], None]], bool]:
        """Parse one SSE event, capture usage metadata, and extract mutable text & tool-arg slots.

        Returns `(frame, other_lines, combined_text, slot_setters, is_terminal)`.
        """
        ch = cls._parse_sse_frame_channels(raw_event, request_data)
        frame = ch["frame"]
        if frame is None:
            return None, ch["other_lines"], "", [], bool(ch["is_terminal"])

        slots = [(text, setter) for _, text, setter in ch["texts"]] + ch["structured_tool_slots"]
        return (
            frame,
            ch["other_lines"],
            "".join(text for text, _ in slots),
            [setter for _, setter in slots],
            bool(ch["is_terminal"]),
        )

    @staticmethod
    def _read_chat_texts(choices: List[Any]) -> List[Tuple[Tuple[Any, ...], Any, Callable[[Any], None]]]:
        """List what has to be checked in a piece of a chat answer: (channel, text, how to replace it).

        Each channel is checked on its own: the text, a refusal or the thoughts of an answer, or one tool call.
        """
        texts: List[Tuple[Tuple[Any, ...], Any, Callable[[Any], None]]] = []
        for choice in choices:
            delta = _safe_field(choice, "delta")
            answer = _safe_field(choice, "index") or 0
            thoughts = _read_thoughts(delta)
            if thoughts:
                texts.append(((answer, "thoughts"), thoughts, functools.partial(_replace_thoughts, delta)))
            for kind, holder, field in _answer_texts(delta):
                texts.append(
                    ((answer, kind), _safe_field(holder, field), functools.partial(_set_field, holder, field))
                )
            for call, holder, field in _tool_call_arguments(delta):
                arguments = _safe_field(holder, field)
                texts.append(
                    (
                        (answer, "tool", call),
                        "" if arguments is None else arguments,
                        functools.partial(_set_field, holder, field),
                    )
                )
        return texts

    @classmethod
    def _read_chat_piece(cls, chunk: Any) -> Optional[Dict[str, Any]]:
        """Read one piece of a streamed chat answer, which LiteLLM hands over as an object.

        Returns the same as `_parse_sse_frame_channels`, or None for an object that is checked alone.
        """
        choices = _safe_field(chunk, "choices")
        if not isinstance(choices, list):
            return cls._extract_responses_event_channels(chunk)
        if any(_safe_field(choice, "message") for choice in choices):
            return None
        texts = cls._read_chat_texts(choices)
        if not all(isinstance(text, str) for _, text, _ in texts):
            return None
        return {
            "frame": chunk,
            "other_lines": [],
            "texts": texts,
            "structured_tool_slots": [],
            "is_terminal": any(_safe_field(choice, "finish_reason") for choice in choices),
        }

    @staticmethod
    def _empty_chat_piece(chunk: Any) -> Any:
        """Return a piece without content, which tells a waiting client that the answer goes on."""
        fields = {key: _safe_field(chunk, key) for key in ("id", "object", "created", "model")}
        # LiteLLM drops an empty piece unless it has this field.
        return type(chunk)(**fields, choices=[], provider_specific_fields={})

    @staticmethod
    def _rebuild_event(piece: Dict[str, Any]) -> Any:
        """Return a held back piece, with the changes that were made to it."""
        if not piece["changed"] or not isinstance(piece["raw"], str):
            return piece["raw"]  # a chat piece is changed in place
        data_line = f"data: {json.dumps(piece['frame'], ensure_ascii=False)}"
        return "\n".join([*piece["other_lines"], data_line])

    def _count_finished(self, texts: List[Tuple[Any, str, Any]]) -> int:
        """Count the texts up to the last complete word, so that half a number does not leave before its rest."""
        joined = "".join(text for _, text, _ in texts)
        end = len(joined)
        for count in range(len(texts), 0, -1):
            if _is_word_border(joined, end):
                return count
            end -= len(texts[count - 1][1])
            if len(joined) - end > self._sse_overlap_chars:
                break
        return len(texts)

    async def _sanitize_sse_structured_tools(
        self,
        frame: Any,
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
        request_data: Optional[Dict[str, Any]] = None,
        user_api_key_dict: Any = None,
    ) -> bool:
        """Sanitize structured tool-call objects (GenAI functionCall.args / Anthropic tool_use.input / Responses frames) in-place."""
        mutated = False
        texts: List[str] = []
        candidates = _safe_field(frame, "candidates")
        if isinstance(candidates, list):
            for cand in candidates:
                if not isinstance(cand, dict):
                    continue
                content = cand.get("content")
                parts = content.get("parts") if isinstance(content, dict) else None
                if not isinstance(parts, list):
                    continue
                for part in parts:
                    if not isinstance(part, dict):
                        continue
                    fc = part.get("functionCall") or part.get("function_call")
                    if isinstance(fc, dict) and fc.get("args") is not None:
                        fc_mut, fc_texts = await self._sanitize_tool_args_value(
                            fc["args"],
                            lambda val, f=fc: f.__setitem__("args", val),
                            ma_state,
                            observe_only=observe_only,
                            request_data=request_data,
                            user_api_key_dict=user_api_key_dict,
                        )
                        mutated = mutated or fc_mut
                        texts.extend(fc_texts)

        choices = _safe_field(frame, "choices")
        if isinstance(choices, list):
            for ch in choices:
                if not isinstance(ch, dict):
                    continue
                for container in (ch.get("message"), ch.get("delta")):
                    if not isinstance(container, dict):
                        continue
                    tcs = container.get("tool_calls")
                    if not isinstance(tcs, list):
                        continue
                    for tc in tcs:
                        if not isinstance(tc, dict):
                            continue
                        fn = tc.get("function")
                        if not isinstance(fn, dict):
                            continue
                        raw_args = fn.get("arguments")
                        # Only scan dict/list args or non-delta message args here (delta str is buffered)
                        if isinstance(raw_args, (dict, list)) or (
                            container is ch.get("message") and isinstance(raw_args, str) and raw_args
                        ):
                            tc_mut, tc_texts = await self._sanitize_tool_args_value(
                                raw_args,
                                lambda val, f=fn: f.__setitem__("arguments", val),
                                ma_state,
                                observe_only=observe_only,
                                request_data=request_data,
                                user_api_key_dict=user_api_key_dict,
                            )
                            mutated = mutated or tc_mut
                            texts.extend(tc_texts)

        cb_obj = _safe_field(frame, "content_block")
        if (
            isinstance(cb_obj, dict)
            and str(cb_obj.get("type") or "").strip().lower() == "tool_use"
            and cb_obj.get("input") is not None
        ):
            cb_mut, cb_texts = await self._sanitize_tool_args_value(
                cb_obj["input"],
                lambda val, b=cb_obj: b.__setitem__("input", val),
                ma_state,
                observe_only=observe_only,
                request_data=request_data,
                user_api_key_dict=user_api_key_dict,
            )
            mutated = mutated or cb_mut
            texts.extend(cb_texts)

        content_blocks = _safe_field(frame, "content")
        if isinstance(content_blocks, list):
            for blk in content_blocks:
                if (
                    isinstance(blk, dict)
                    and str(blk.get("type") or "").strip().lower() == "tool_use"
                    and blk.get("input") is not None
                ):
                    b_mut, b_texts = await self._sanitize_tool_args_value(
                        blk["input"],
                        lambda val, b=blk: b.__setitem__("input", val),
                        ma_state,
                        observe_only=observe_only,
                        request_data=request_data,
                        user_api_key_dict=user_api_key_dict,
                    )
                    mutated = mutated or b_mut
                    texts.extend(b_texts)

        ev_type = str(_safe_field(frame, "type") or "")
        if ev_type in (
            "response.function_call_arguments.done",
            "response.mcp_call_arguments.done",
            "response.custom_tool_call_input.done",
            "response.output_text.done",
            "response.refusal.done",
            "response.reasoning_summary_text.done",
            "response.reasoning_text.done",
            "response.content_part.done",
            "response.content_part.added",
            "response.reasoning_summary_part.done",
            "response.reasoning_summary_part.added",
            "response.output_item.done",
            "response.completed",
            "response.incomplete",
            "response.failed",
        ):
            r_mut, r_texts = await self._sanitize_non_native_response(
                frame,
                ma_state,
                observe_only=observe_only,
                request_data=request_data,
                user_api_key_dict=user_api_key_dict,
            )
            mutated = mutated or r_mut
            texts.extend(r_texts)

        if texts:
            ma_state["sanitized_response_chunks"].extend(texts)
            ma_state["sanitized_response"] = "".join(ma_state["sanitized_response_chunks"])
        return mutated

    async def async_post_call_streaming_iterator_hook(
        self,
        user_api_key_dict: Any,
        response: Any,
        request_data: Dict[str, Any],
        **kwargs: Any,
    ) -> AsyncGenerator[Any, None]:
        effective_tpl = await self._get_effective_template_id()
        if not self._is_configured(effective_tpl) or not self._is_scannable_request(request_data):
            async for chunk in response:
                yield chunk
            return

        mode = await self._get_model_armor_mode()
        if mode == "disabled":
            async for chunk in response:
                yield chunk
            return
        observe_only = mode == "observe_only"

        req_data = request_data if isinstance(request_data, dict) else {}
        ma_state = self._ensure_ma_state(req_data)
        who = {
            "observe_only": observe_only,
            "request_data": req_data,
            "user_api_key_dict": user_api_key_dict,
        }
        utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        buffer = ""
        emit_bytes: Optional[bool] = None
        # Pieces leave in the order they came, each one after everything in it was checked.
        held: Deque[Dict[str, Any]] = deque()
        # What still has to be checked, by channel: (piece, text, how to replace it).
        waiting: Dict[Tuple[Any, ...], List[Tuple[Dict[str, Any], str, Callable[[Any], None]]]] = {}
        overlaps: Dict[Tuple[Any, ...], Dict[str, str]] = {}
        thoughts_masked = False
        last_sent = time.monotonic()
        streamed_content_started = False
        streamed_raw_chars = 0
        streamed_thinking_chars = 0

        def _encode_out(event_text: Any) -> Any:
            if not isinstance(event_text, str):
                return event_text  # a chat piece, which LiteLLM turns into text itself
            out_frame = f"{event_text}\n\n"
            return out_frame.encode("utf-8") if emit_bytes else out_frame

        def _log_checked(texts: List[str]) -> None:
            ma_state["sanitized_response_chunks"].extend(texts)
            ma_state["sanitized_response"] = "".join(ma_state["sanitized_response_chunks"])

        async def _check(channel: Tuple[Any, ...], *, finished: bool = True) -> None:
            """Check what waits in a channel. While its text goes on, the last word waits for the next check."""
            nonlocal thoughts_masked
            texts = waiting.pop(channel)
            if not finished:
                count = self._count_finished(texts)
                if texts[count:]:
                    waiting[channel] = texts[count:]
                texts = texts[:count]
            joined = "".join(text for _, text, _ in texts)
            if channel[1] == "tool":
                new_texts = [joined]
                masked, checked = await self._sanitize_tool_args_value(joined, new_texts.append, ma_state, **who)
                _log_checked(checked)
            else:
                masked, new_text = await self._check_window(
                    joined, overlaps.setdefault(channel, {}), ma_state, **who
                )
                new_texts = [new_text]
                if channel[1] == "thoughts":
                    thoughts_masked = thoughts_masked or masked
                else:
                    _log_checked(new_texts)
            for number, (piece, _, replace) in enumerate(texts):
                piece["unchecked"] -= 1
                if masked:
                    replace(new_texts[-1] if number == 0 else "")
                    piece["changed"] = True

        def _release() -> List[Tuple[bool, Any]]:
            """Take out the pieces that are completely checked, in order."""
            released: List[Tuple[bool, Any]] = []
            while held and not held[0]["unchecked"]:
                piece = held.popleft()
                if thoughts_masked:
                    for choice in _safe_field(piece["raw"], "choices") or []:
                        _drop_thinking_blocks(_safe_field(choice, "delta"))
                released.append((piece["is_content"], _encode_out(self._rebuild_event(piece))))
            return released

        async def _check_alone(chunk: Any) -> List[Tuple[bool, Any]]:
            """Check a complete answer, or an object of another protocol."""
            nonlocal streamed_raw_chars
            for channel in list(waiting):
                await _check(channel)
            texts: List[str] = []
            ev_type = str(_safe_field(chunk, "type") or "")
            if _safe_field(chunk, "candidates") is not None:
                _, texts = await self._sanitize_genai_candidates(chunk, ma_state, **who)
            elif (
                _safe_field(chunk, "choices") is not None
                or isinstance(_safe_field(chunk, "content"), list)
                or isinstance(_safe_field(chunk, "output"), list)
                or isinstance(_safe_field(chunk, "output_text"), str)
                or _safe_field(chunk, "content_block") is not None
                or _safe_field(chunk, "delta") is not None
                or ev_type.startswith("response.")
            ):
                _, texts = await self._sanitize_non_native_response(chunk, ma_state, **who)
            if texts:
                streamed_raw_chars += sum(len(text) for text in texts)
                _log_checked(texts)
            return [*_release(), (True, chunk)]

        async def _handle_piece(raw: Any, ch: Dict[str, Any]) -> List[Tuple[bool, Any]]:
            """Hold a piece back until there is enough for one check. Returns what can be sent now."""
            nonlocal streamed_raw_chars, streamed_thinking_chars
            frame, texts = ch["frame"], ch["texts"]
            if _safe_field(frame, "type") == "ping":
                return [(False, _encode_out(raw))]  # it may come in the middle of a tool call

            if frame is not None:
                f_out, f_think = HierarchicalBudgetCallback._count_frame_chars_breakdown(frame)
                answer_chars = sum(len(text) for channel, text, _ in texts if channel[1] != "thoughts")
                streamed_raw_chars += max(f_out, answer_chars)
                streamed_thinking_chars += f_think

            channels = {channel for channel, _, _ in texts}
            flush_channels = set(ch.get("flush_channels") or ())
            closed_block_index = ch.get("closed_block_index")
            has_structured_tools = bool(ch["structured_tool_slots"])
            for channel in list(waiting):
                if closed_block_index is not None:
                    should_flush = channel in flush_channels or (
                        channel[1] == "tool" and len(channel) > 2 and channel[2] == closed_block_index
                    )
                else:
                    should_flush = (
                        has_structured_tools
                        or channel in flush_channels
                        or _has_ended(channel, channels)
                    )
                if should_flush:
                    await _check(channel)
                    if channel in flush_channels or closed_block_index is not None:
                        overlaps.pop(channel, None)

            piece = {
                "raw": raw,
                "frame": frame,
                "other_lines": ch["other_lines"],
                "changed": False,
                "unchecked": 0,
                "is_content": has_structured_tools or any(text for _, text, _ in texts),
            }
            if has_structured_tools:
                piece["changed"] = await self._sanitize_sse_structured_tools(frame, ma_state, **who)
            held.append(piece)
            for channel, text, replace in texts:
                if text:
                    waiting.setdefault(channel, []).append((piece, text, replace))
                    piece["unchecked"] += 1

            for channel in list(waiting):
                if ch["is_terminal"]:
                    await _check(channel)
                elif channel[1] != "tool":
                    size = sum(len(text) for _, text, _ in waiting[channel])
                    if channel[1] != "thoughts" and _ends_a_sentence(raw, waiting[channel], size):
                        await _check(channel)
                    elif size >= self._sse_scan_window_chars:
                        await _check(channel, finished=False)
            return _release()

        def _has_ended(channel: Tuple[Any, ...], new_channels: Set[Tuple[Any, ...]]) -> bool:
            """True when a held text or tool call ends before a piece that belongs to `new_channels`."""
            same_answer = {new for new in new_channels if new[0] == channel[0]}
            if channel in new_channels or (new_channels and not same_answer):
                return False
            if channel[1] == "tool" and any(new[1] == "tool" for new in same_answer):
                # Usually the next tool call starts here, but some models write several at the same time.
                return _is_complete_json("".join(text for _, text, _ in waiting[channel]))
            return True

        def _ends_a_sentence(raw: Any, texts: List[Tuple[Dict[str, Any], str, Any]], size: int) -> bool:
            if isinstance(raw, str):
                newest = texts[-1][0]
                return _is_sentence_boundary("".join(text for piece, text, _ in texts if piece is newest))
            return size >= CHAT_SCAN_MIN_CHARS and _is_sentence_boundary(
                "".join(text for _, text, _ in texts[-16:])
            )

        def _keep_alive(raw: Any, ch: Dict[str, Any]) -> List[Tuple[bool, Any]]:
            """Return something harmless for a client that has not heard anything for a while."""
            if time.monotonic() - last_sent < STREAM_KEEPALIVE_SEC:
                return []
            if not isinstance(raw, (str, bytes, bytearray)):
                if str(_safe_field(ch["frame"], "type") or "").startswith("response."):
                    return []
                return [(False, self._empty_chat_piece(raw))]
            ev_type = str(_safe_field(ch["frame"], "type") or "")
            if ev_type.startswith("content_block"):
                return [(False, _encode_out('event: ping\ndata: {"type": "ping"}'))]
            if ev_type.startswith("response.") or (
                isinstance(raw, str)
                and raw.lstrip().startswith(("event:", "data:"))
                and "response." in raw
            ) or (
                isinstance(raw, (bytes, bytearray))
                and bytes(raw).lstrip().startswith((b"event:", b"data:"))
                and b"response." in bytes(raw)
            ):
                if isinstance(raw, (bytes, bytearray)):
                    return [(False, b": keepalive\n\n")]
                return [(False, _encode_out(": keepalive"))]
            return []

        def _split(chunk: Any) -> Iterator[Tuple[Any, Optional[Dict[str, Any]]]]:
            """Read the complete SSE events in a chunk, or an object that LiteLLM hands over."""
            nonlocal buffer, emit_bytes
            if isinstance(chunk, (bytes, bytearray)):
                emit_bytes = True
                buffer += utf8_decoder.decode(bytes(chunk), final=False)
            elif isinstance(chunk, str):
                if emit_bytes is None:
                    emit_bytes = False
                buffer += chunk
            else:
                _merge_stream_usage(req_data, chunk)
                yield chunk, self._read_chat_piece(chunk)
                return
            *events, buffer = _SSE_EVENT_SPLIT_RE.split(buffer)
            for event_body in events:
                if event_body.strip():
                    yield event_body, self._parse_sse_frame_channels(event_body, req_data)

        try:
            source = response.__aiter__()
            source_error: Optional[Exception] = None
            while True:
                try:
                    chunk = await source.__anext__()
                except StopAsyncIteration:
                    break
                except Exception as exc:
                    # The model's stream broke. What is held back is charged, so it is still checked and sent.
                    source_error = exc
                    break
                for raw, ch in _split(chunk):
                    if ch is None:
                        ready = await _check_alone(raw)
                    else:
                        ready = await _handle_piece(raw, ch) or _keep_alive(raw, ch)
                    for is_content, out_chunk in ready:
                        yield out_chunk
                        last_sent = time.monotonic()
                        streamed_content_started = streamed_content_started or is_content

            if source_error is None:
                # Flush incremental UTF-8 decoder at EOF (zero split-byte corruption)
                if emit_bytes:
                    buffer += utf8_decoder.decode(b"", final=True)

                # Flush trailing partial event at EOF if present
                if buffer.strip():
                    ch = self._parse_sse_frame_channels(buffer, req_data)
                    for is_content, out_chunk in await _handle_piece(buffer, ch):
                        yield out_chunk
                        streamed_content_started = streamed_content_started or is_content

            for channel in list(waiting):
                await _check(channel)
                for is_content, out_chunk in _release():
                    yield out_chunk
                    streamed_content_started = streamed_content_started or is_content
            if source_error is not None:
                raise source_error
        except HTTPException as exc:
            if exc.status_code == 400 and ma_state.get("response_verdict") == "BLOCKED":
                await self._emit_blocked_audit(
                    user_api_key_dict=user_api_key_dict,
                    data=req_data,
                    stage="response",
                    matched_filters=list(ma_state.get("matched_filters") or []),
                    sanitized_prompt=list(ma_state.get("sanitized_prompt") or []),
                    streamed_output_chars=streamed_raw_chars,
                    streamed_thinking_chars=streamed_thinking_chars,
                )
                if emit_bytes is not None and streamed_content_started:
                    yield _encode_out(_SSE_MODEL_ARMOR_BLOCKED_FRAME)
                    return
            elif exc.status_code == 503:
                await self._handle_model_armor_unavailable(
                    user_api_key_dict=user_api_key_dict,
                    data=req_data,
                    stage="response",
                    streamed_output_chars=streamed_raw_chars,
                    streamed_thinking_chars=streamed_thinking_chars,
                )
                if emit_bytes is not None and streamed_content_started:
                    yield _encode_out(_SSE_MODEL_ARMOR_UNAVAILABLE_FRAME)
                    return
            raise
        finally:
            if ma_state.get("sanitized_response_chunks"):
                ma_state["sanitized_response"] = "".join(ma_state["sanitized_response_chunks"])
            if float(ma_state.get("response_ms") or 0.0) > 0.0:
                with _otel_span(
                    "agy.model_armor.response",
                    req_data,
                    {
                        "agy.model_armor.mode": mode,
                        "agy.model_armor.streaming": True,
                        "agy.model_armor.verdict": str(ma_state.get("response_verdict") or "SKIPPED"),
                        "agy.model_armor.response_ms": float(ma_state.get("response_ms") or 0.0),
                        "agy.model_armor.findings": ",".join(
                            str(f) for f in (ma_state.get("matched_filters") or [])
                        )
                        or None,
                    },
                ):
                    pass


_LUA_CHECK_RETURN_SENTINEL = (
    '  if rate_limit_reason ~= "" then\n'
    '    local rl_pct = (rate_limit_reason == "BUDGET_RESERVED_IN_FLIGHT") and highest_pct or 100\n'
    '    return { "BLOCK", triggered_scope, rl_pct, "", "", rate_limit_reason, retry_after }\n'
    '  end\n'
    '  if shadow_action ~= "" then\n'
    '    return { action, triggered_scope, highest_pct, table.concat(new_alerts, ","), "", "", 0, shadow_action, shadow_scope }\n'
    '  end\n'
    '  return { action, triggered_scope, highest_pct, table.concat(new_alerts, ",") }'
)
_LUA_CHECK_RETURN_LEGACY_SENTINEL = (
    '  return { action, triggered_scope, highest_pct, table.concat(new_alerts, ",") }'
)

_LUA_USER_SNAPSHOT_RETURN_BLOCK = """\
  local user_snap = ""
  if KEYS[1] and KEYS[4] then
    local function read_user_scope_snapshot(spend_key, inflight_key, policy_key, idx)
      local spend_m = tonumber(redis.call("GET", spend_key)) or 0
      local inflight_m = 0
      if pruned_scopes[idx] or (action ~= "BLOCK" and est_micro > 0) then
        inflight_m = tonumber(redis.call("GET", inflight_key)) or 0
      else
        inflight_m = prune_and_get_inflight(inflight_key, now_sec, key_ttl)
      end
      local raw_lim = redis.call("HGET", policy_key, "limit_micro_usd")
      local is_uncapped = (redis.call("HGET", policy_key, "monthly_uncapped") == "1")
      local lim_val = tonumber(raw_lim)
      local eff_lim = -1
      if is_uncapped then
        eff_lim = -1
      elseif lim_val and lim_val >= 0 then
        eff_lim = lim_val + sum_active_topups(policy_key, now_sec)
      end
      local total_m = spend_m + inflight_m
      if action == "BLOCK" and rate_limit_reason == "" and triggered_scope == ARGV[5 + idx] and eff_lim > 0 then
        total_m = spend_m
      end
      return total_m, eff_lim, (is_uncapped and 1 or 0)
    end
    local ud_spend, ud_limit, ud_uncapped = read_user_scope_snapshot(KEYS[1], KEYS[2], KEYS[3], 0)
    local um_spend, um_limit, um_uncapped = read_user_scope_snapshot(KEYS[4], KEYS[5], KEYS[6], 1)
    user_snap = table.concat({
      string.format("%.0f", math.floor(um_spend)),
      string.format("%.0f", math.floor(um_limit)),
      tostring(um_uncapped),
      string.format("%.0f", math.floor(ud_spend)),
      string.format("%.0f", math.floor(ud_limit)),
      tostring(ud_uncapped),
    }, "|")
  end
  if rate_limit_reason ~= "" then
    local rl_pct = (rate_limit_reason == "BUDGET_RESERVED_IN_FLIGHT") and highest_pct or 100
    return { "BLOCK", triggered_scope, rl_pct, "", user_snap, rate_limit_reason, retry_after }
  end
  if shadow_action ~= "" then
    return { action, triggered_scope, highest_pct, table.concat(new_alerts, ","), user_snap, "", 0, shadow_action, shadow_scope }
  end
  return { action, triggered_scope, highest_pct, table.concat(new_alerts, ","), user_snap }"""


def _augment_budget_lua_with_user_snapshot(raw_lua: str) -> str:
    """Extend CHECK_AND_RESERVE return tuple with atomic user monthly/daily snapshot (zero extra RTTs)."""
    if raw_lua.count(_LUA_CHECK_RETURN_SENTINEL) == 1:
        return raw_lua.replace(_LUA_CHECK_RETURN_SENTINEL, _LUA_USER_SNAPSHOT_RETURN_BLOCK, 1)
    if raw_lua.count(_LUA_CHECK_RETURN_LEGACY_SENTINEL) == 1:
        legacy_block = _LUA_USER_SNAPSHOT_RETURN_BLOCK.replace(
            ' and rate_limit_reason == ""', ""
        ).replace(
            '  if rate_limit_reason ~= "" then\n'
            '    local rl_pct = (rate_limit_reason == "BUDGET_RESERVED_IN_FLIGHT") and highest_pct or 100\n'
            '    return { "BLOCK", triggered_scope, rl_pct, "", user_snap, rate_limit_reason, retry_after }\n'
            '  end\n',
            "",
        )
        return raw_lua.replace(_LUA_CHECK_RETURN_LEGACY_SENTINEL, legacy_block, 1)
    return raw_lua


class HierarchicalBudgetCallback(CustomLogger):
    """Atomic 5-scope USD budget enforcement, graceful Flash downgrade & split-plane logging."""

    def __init__(self) -> None:
        super().__init__()
        self._redis: Any = None
        self._lua_sha: Optional[str] = None
        self._redis_lock = asyncio.Lock()
        self._temp_ca_path: Optional[str] = None
        self._lua_source = _augment_budget_lua_with_user_snapshot(
            (pathlib.Path(__file__).parent / "redis_budget.lua").read_text(
                encoding="utf-8"
            )
        )
        self._fail_open = os.getenv("BUDGET_FAIL_OPEN", "false").lower() == "true"
        self._portal_url = (os.getenv("CONTROL_PLANE_PORTAL_URL") or "").strip()
        self._alerts_topic = os.getenv("BUDGET_ALERTS_TOPIC", "")
        self._bq_finops_table = os.getenv("BQ_FINOPS_TABLE", "")
        self._bq_effort_missing_until = 0.0
        self._bq_effort_missing_logged = False
        self._bq_r1_cols_missing_until = 0.0
        self._bq_r1_cols_missing_logged = False
        self._bq_soc_table = os.getenv("BQ_SOC_AUDIT_TABLE", "")
        self._bq_soc_markers_missing_until = 0.0
        self._bq_soc_markers_missing_logged = False
        self._bq_tool_usage_table = (
            _otel_ingest.resolve_bq_tool_usage_table()
            if _otel_ingest is not None
            else os.getenv("BQ_TOOL_USAGE_TABLE", "").strip()
        )
        self._pubsub_client = (
            pubsub_v1.PublisherClient() if (pubsub_v1 and self._alerts_topic) else None
        )
        self._bq_client = (
            bigquery.Client()
            if (bigquery and (self._bq_finops_table or self._bq_soc_table or self._bq_tool_usage_table))
            else None
        )
        self._bq_write_timeout_sec: float = BQ_WRITE_TIMEOUT_SEC
        self._est_reservation_micro_usd = int(
            os.getenv("BUDGET_EST_RESERVATION_MICRO_USD", "250000")
        )  # Legacy fallback constant; active reservations are dynamically sized per payload
        self._reservation_ttl_sec = int(
            os.getenv("BUDGET_RESERVATION_TTL_SEC", "3600")
        )  # Align with 60m streaming timeout
        self._config_cache_ttl_sec: float = DEFAULT_CONFIG_CACHE_TTL_SEC
        self._user_cache_ttl_sec: float = float(os.getenv("MTLS_IDENTITY_CACHE_TTL_SEC", "5"))
        self._model_cache: Dict[str, Tuple[float, Optional[Dict[str, str]]]] = {}
        self._allowlist_cache: Dict[str, Tuple[float, Optional[Set[str]]]] = {}
        self._policy_cache: Dict[str, Tuple[float, Dict[str, str]]] = {}
        self._user_cache: Dict[str, Tuple[float, Optional[Dict[str, Any]]]] = {}
        self._ops_cache: Optional[Tuple[float, Dict[str, str]]] = None
        self._policies_ready_cache: Optional[Tuple[float, bool]] = None
        self._bg_tasks: Set[asyncio.Task[Any]] = set()
        # Process-local trusted `_RequestState` registry keyed by 256-bit secret token.
        # Survives LiteLLM dict-copying of `metadata` into plain dicts while rejecting forged client dicts.
        self._active_contexts: Dict[str, Tuple[float, _RequestState]] = {}
        self._active_context_ttl_sec: float = _ACTIVE_CONTEXT_TTL_SEC
        self._active_context_max_entries: int = _ACTIVE_CONTEXT_MAX_ENTRIES
        self._stream_settle_watchdog_delay_sec: float = float(
            os.getenv("STREAM_SETTLE_WATCHDOG_DELAY_SEC", "3.0")
        )
        self._webhook_client: Any = None
        self._webhook_lock = asyncio.Lock()
        # GW-07: Lightweight 5s Redis connection circuit breaker
        self._redis_circuit_open_until: float = 0.0
        self._redis_circuit_cooldown_sec: float = REDIS_CIRCUIT_BREAKER_SEC
        # GW-04: Bounded non-blocking rejection/alert telemetry queue (maxsize=1000)
        self._telemetry_queue_maxsize: int = max(1, TELEMETRY_QUEUE_MAXSIZE)
        self._telemetry_queue: Optional[asyncio.Queue[Any]] = None
        self._telemetry_queue_loop: Optional[asyncio.AbstractEventLoop] = None
        self._telemetry_worker: Optional[asyncio.Task[Any]] = None
        self._telemetry_dropped: int = 0
        self._bq_dropped_counter_task: Optional[asyncio.Task[Any]] = None
        self._force_async_telemetry: bool = False
        # GW-08: Settlement retry jitter base delay (seconds) & bounded background backoff
        self._settle_retry_base_delay_sec: float = 0.05
        self._settle_bg_retry_delays_sec: Tuple[float, ...] = SETTLE_BG_RETRY_DELAYS_SEC
        self._settle_bg_retry_max_pending: int = SETTLE_BG_RETRY_MAX_PENDING
        self._pending_settle_retries: Set[asyncio.Task[Any]] = set()
        self._settle_bg_retries_dropped: int = 0
        self._count_tokens_rl_local: Dict[str, Tuple[int, float]] = {}

    def _register_trusted_ctx(self, ctx: _RequestState, data: Dict[str, Any]) -> str:
        """Register a live `_RequestState` under a 256-bit process-local token and sync metadata."""
        now_mono = time.monotonic()
        cutoff = now_mono - self._active_context_ttl_sec
        if self._active_contexts:
            expired_tokens = [
                k for k, (ts, _) in self._active_contexts.items() if ts < cutoff
            ]
            for expired_tok in expired_tokens:
                self._active_contexts.pop(expired_tok, None)
            while len(self._active_contexts) >= self._active_context_max_entries:
                try:
                    oldest_tok = next(iter(self._active_contexts))
                except StopIteration:
                    break
                self._active_contexts.pop(oldest_tok, None)
        tok = _InternalCtxToken(secrets.token_urlsafe(32))
        tok_str = str(tok)
        ctx["_agy_ctx_token"] = tok_str
        self._active_contexts[tok_str] = (now_mono, ctx)
        if _SHARED_ACTIVE_CONTEXTS:
            expired_shared = [
                k for k, (ts, _) in _SHARED_ACTIVE_CONTEXTS.items() if ts < cutoff
            ]
            for expired_tok in expired_shared:
                _SHARED_ACTIVE_CONTEXTS.pop(expired_tok, None)
            while len(_SHARED_ACTIVE_CONTEXTS) >= self._active_context_max_entries:
                try:
                    oldest_tok = next(iter(_SHARED_ACTIVE_CONTEXTS))
                except StopIteration:
                    break
                _SHARED_ACTIVE_CONTEXTS.pop(oldest_tok, None)
        _SHARED_ACTIVE_CONTEXTS[tok_str] = (now_mono, ctx)
        _sync_metadata_key(data, "_agy_ctx", ctx)
        _sync_metadata_key(data, "_agy_ctx_token", tok)
        return tok_str

    def _pop_trusted_ctx(self, ctx: Optional[_RequestState]) -> None:
        """Remove a finalized `_RequestState` from the process-local active context registry."""
        if ctx is None:
            return
        tok = ctx.get("_agy_ctx_token")
        if isinstance(tok, str) and tok:
            self._active_contexts.pop(tok, None)
            _SHARED_ACTIVE_CONTEXTS.pop(tok, None)

    def _resolve_trusted_ctx(
        self,
        container: Any,
        *,
        pop_on_final: bool = False,
    ) -> Optional[_RequestState]:
        """Resolve the exact live in-memory `_RequestState` for a request container.

        1. Look up the 256-bit process-local `_agy_ctx_token` (in metadata or inside a copied
           plain-dict `_agy_ctx`) against `self._active_contexts` and `_SHARED_ACTIVE_CONTEXTS`.
        2. Fallback to direct `_RequestState` instances (e.g. unit tests constructing `_RequestState`).
        3. Otherwise return None, rejecting client-forged plain dicts.
        """
        raw_ctx = _lookup_metadata_key(container, "_agy_ctx")
        tok = _lookup_metadata_key(container, "_agy_ctx_token")
        if not (isinstance(tok, str) and tok) and isinstance(raw_ctx, dict):
            tok = raw_ctx.get("_agy_ctx_token")
        if isinstance(tok, str) and tok:
            entry = self._active_contexts.get(tok) or _SHARED_ACTIVE_CONTEXTS.get(tok)
            if entry is not None:
                if pop_on_final:
                    self._active_contexts.pop(tok, None)
                    _SHARED_ACTIVE_CONTEXTS.pop(tok, None)
                return entry[1]
        if isinstance(raw_ctx, _RequestState):
            return raw_ctx
        return None

    @staticmethod
    def _cancel_stream_settle_watchdog(ctx: Any) -> None:
        watchdog = getattr(ctx, "_settle_watchdog_task", None)
        if watchdog is not None and not watchdog.done():
            try:
                if watchdog is not asyncio.current_task():
                    watchdog.cancel()
            except RuntimeError:
                pass

    def _lookup_cached_model_pricing(self, served_model: str) -> Optional[Dict[str, str]]:
        for cand in _model_lookup_candidates(served_model):
            cached_m = self._model_cache.get(cand)
            if cached_m is not None and cached_m[1] is not None:
                return cached_m[1]
        return None

    @staticmethod
    def _cache_share_redis_key(ctx: Mapping[str, Any], served_model: str = "") -> Optional[str]:
        user_id = str(
            ctx.get("user_id") or (ctx.get("hierarchy") or {}).get("user_id") or ""
        ).strip()
        if not user_id or user_id == "anonymous":
            return None
        conv_id = str(ctx.get("conversation_id") or "").strip()
        raw_model = served_model or str(ctx.get("served_model") or ctx.get("requested_model") or "")
        norm_model = _normalize_model_id(raw_model) or raw_model.strip()
        suffix = conv_id or norm_model
        if ctx.get("chat_id"):
            # A cache belongs to one model, so another model in the same chat starts at 0 again.
            suffix = f"{ctx['chat_id']}:{norm_model}"
        if not suffix:
            return None
        return f"agy:cache_share:{user_id}:{suffix}"

    async def _store_cached_share_best_effort(
        self,
        ctx: Mapping[str, Any],
        served_model: str,
        *,
        input_tokens: int,
        cached_tokens: int,
        usage_format: str = "genai",
        cache_creation_tokens: int = 0,
    ) -> None:
        if self._is_redis_circuit_open() or ctx.get("fail_open") or ctx.get("skip_user_scopes"):
            return
        if self._redis is None:
            return
        fmt = str(usage_format or "genai").strip().lower()
        safe_in = max(0, int(input_tokens or 0))
        safe_cached = max(0, int(cached_tokens or 0))
        safe_cc = max(0, int(cache_creation_tokens or 0))
        total_in = (safe_in + safe_cached + safe_cc) if fmt == "anthropic" else safe_in
        if total_in <= 0:
            return
        share = min(1.0, max(0.0, safe_cached / float(total_in)))
        key = self._cache_share_redis_key(ctx, served_model)
        if not key:
            return
        set_fn = getattr(self._redis, "set", None)
        if not callable(set_fn):
            return
        try:
            await asyncio.wait_for(
                set_fn(key, f"{share:.6f}", ex=CACHE_SHARE_TTL_SEC),
                timeout=0.5,
            )
        except Exception:
            pass

    async def _lookup_cached_share_best_effort(
        self,
        ctx: Mapping[str, Any],
        served_model: str,
    ) -> float:
        if self._is_redis_circuit_open() or ctx.get("fail_open") or ctx.get("skip_user_scopes"):
            return 0.0
        if self._redis is None:
            return 0.0
        key = self._cache_share_redis_key(ctx, served_model)
        if not key:
            return 0.0
        get_fn = getattr(self._redis, "get", None)
        if not callable(get_fn):
            return 0.0
        try:
            raw = await asyncio.wait_for(get_fn(key), timeout=0.5)
        except Exception:
            return 0.0
        if raw is None or raw is False:
            return 0.0
        if isinstance(raw, (bytes, bytearray)):
            raw = raw.decode("utf-8", errors="replace")
        try:
            val = float(str(raw).strip())
        except (TypeError, ValueError):
            return 0.0
        if not math.isfinite(val):
            return 0.0
        return min(1.0, max(0.0, val))

    def _compute_stream_error_settlement(
        self,
        *,
        served_model: str,
        streamed_output_chars: int,
        streamed_thinking_chars: int,
        usage_info: Optional[Mapping[str, Any]] = None,
    ) -> Tuple[int, Tuple[int, int, int, int], int]:
        """Price an errored stream strictly on delivered output/thinking tokens (0 when none sent)."""
        info = usage_info or {}
        out_t = _safe_int(info.get("output_tokens"))
        think_t = _safe_int(info.get("thinking_tokens"))
        has_out_usage = bool(out_t > 0 or think_t > 0)
        usage_fmt = str(info.get("usage_format") or "genai") if has_out_usage else "genai"
        if not has_out_usage:
            out_t = (streamed_output_chars + 3) // 4 if streamed_output_chars > 0 else 0
            think_t = (streamed_thinking_chars + 3) // 4 if streamed_thinking_chars > 0 else 0
        if out_t <= 0 and think_t <= 0:
            return 0, (0, 0, 0, 0), 0
        pricing_ovr = self._lookup_cached_model_pricing(served_model)
        cost_micro = self._compute_cost_micro_usd(
            served_model,
            0,
            out_t,
            0,
            think_t,
            pricing_override=pricing_ovr,
            usage_format=usage_fmt,
        )
        tokens = (0, 0, _exclusive_output_tokens(out_t, think_t, usage_fmt), think_t)
        return cost_micro, tokens, sum(tokens)

    def _schedule_stream_settle_watchdog(
        self,
        ctx: _RequestState,
        req_data: Dict[str, Any],
        *,
        delay_sec: Optional[float] = None,
    ) -> None:
        """Belt-and-suspenders guard: settle and log an abandoned stream if LiteLLM skips completion hooks."""
        if ctx.get("fail_open"):
            return
        if ctx.get("_settled") and ctx.get("_finops_emitted"):
            return
        existing_task = getattr(ctx, "_settle_watchdog_task", None)
        if existing_task is not None and not existing_task.done():
            return
        eff_delay = (
            float(delay_sec)
            if delay_sec is not None
            else max(0.0, float(self._stream_settle_watchdog_delay_sec))
        )

        async def _watchdog() -> None:
            try:
                if eff_delay > 0:
                    await asyncio.sleep(eff_delay)
            except asyncio.CancelledError:
                return
            stream_err = ctx.get("_stream_error")
            was_settled = bool(ctx.get("_settled"))
            if was_settled and (ctx.get("_finops_emitted") or stream_err is None):
                return
            try:
                served_model = str(
                    ctx.get("served_model")
                    or ctx.get("requested_model")
                    or "unknown"
                )
                pricing_ovr = self._lookup_cached_model_pricing(served_model)
                stream_usage = _resolve_trusted_stream_usage(req_data, ctx=ctx)
                usage_info = self._extract_usage_details(
                    None,
                    stream_usage=stream_usage,
                    wire_protocol=ctx.get("request_wire_protocol") or ctx.get("wire_protocol"),
                )
                in_t = usage_info["input_tokens"]
                out_t = usage_info["output_tokens"]
                cache_t = usage_info["cached_tokens"]
                think_t = usage_info["thinking_tokens"]
                cache_create_t = usage_info["cache_creation_tokens"]
                cache_create_1h_t = int(usage_info.get("cache_creation_1h_tokens") or 0)
                usage_fmt = usage_info["usage_format"]
                had_real_usage = bool(in_t or out_t or cache_t or think_t or cache_create_t)
                wd_cache_create_t = 0
                wd_web_search_queries = self._get_ctx_web_search_query_count(ctx)
                wd_http_status = 200
                wd_error_code: Optional[str] = None
                total_out_chars = max(
                    int(ctx.get("streamed_output_chars") or 0),
                    int(ctx.get("response_output_chars") or 0),
                )
                total_think_chars = int(ctx.get("streamed_thinking_chars") or 0)

                if stream_err is not None:
                    wd_http_status = int(stream_err[0])
                    wd_error_code = str(stream_err[1])
                    if was_settled:
                        cost_micro = int(ctx.get("_partial_settled_cost_micro") or 0)
                        raw_pt = ctx.get("_partial_settled_tokens")
                        wd_tokens: Tuple[int, int, int, int] = (
                            tuple(int(x) for x in raw_pt[:4])  # type: ignore[assignment]
                            if isinstance(raw_pt, (tuple, list)) and len(raw_pt) >= 4
                            else (0, 0, 0, 0)
                        )
                        total_tokens_for_tpm = int(ctx.get("_actual_tokens_for_tpm") or 0)
                    else:
                        cost_micro, wd_tokens, total_tokens_for_tpm = (
                            self._compute_stream_error_settlement(
                                served_model=served_model,
                                streamed_output_chars=total_out_chars,
                                streamed_thinking_chars=total_think_chars,
                                usage_info=usage_info if had_real_usage else None,
                            )
                        )
                elif had_real_usage:
                    cost_micro = self._compute_cost_micro_usd(
                        served_model,
                        in_t,
                        out_t,
                        cache_t,
                        think_t,
                        pricing_override=pricing_ovr,
                        usage_format=usage_fmt,
                        cache_creation_tokens=cache_create_t,
                        cache_creation_1h_tokens=cache_create_1h_t,
                    )
                    wd_cache_create_t = self._effective_cache_creation_tokens(
                        served_model,
                        in_t,
                        cache_t,
                        cache_create_t,
                        usage_format=usage_fmt,
                        pricing_override=pricing_ovr,
                    )
                    wd_tokens = (
                        in_t,
                        cache_t,
                        _exclusive_output_tokens(out_t, think_t, usage_fmt),
                        think_t,
                    )
                    total_tokens_for_tpm = _total_tokens_for_tpm(
                        in_t, out_t, cache_t, think_t, cache_create_t, usage_fmt
                    )
                else:
                    est_in = int(ctx.get("prompt_est_input_tokens") or 0)
                    est_out = (total_out_chars + 3) // 4 if total_out_chars > 0 else 0
                    est_think = (total_think_chars + 3) // 4 if total_think_chars > 0 else 0
                    char_est_cost = self._compute_cost_micro_usd(
                        served_model,
                        est_in,
                        est_out,
                        0,
                        est_think,
                        pricing_override=pricing_ovr,
                        usage_format="genai",
                    )
                    reserved_micro = int(ctx.get("reserved_micro_usd") or 0)
                    cost_micro = max(char_est_cost, reserved_micro)
                    wd_tokens = (est_in, 0, est_out, est_think)
                    total_tokens_for_tpm = est_in + est_out + est_think

                if not was_settled:
                    if stream_err is None and wd_web_search_queries > 0:
                        cost_micro += await self._bill_web_search_queries_micro_usd(
                            ctx, wd_web_search_queries
                        )
                    ctx["_actual_tokens_for_tpm"] = total_tokens_for_tpm
                    settled = await self._settle_once(ctx, cost_micro)
                    if settled:
                        logger.warning(
                            "Stream settlement watchdog settled request %s after %.1fs "
                            "(async_log_success_event not received; cost_micro=%d)",
                            ctx.get("request_id"),
                            eff_delay,
                            cost_micro,
                        )

                if had_real_usage and stream_err is None:
                    await self._store_cached_share_best_effort(
                        ctx,
                        served_model,
                        input_tokens=in_t,
                        cached_tokens=cache_t,
                        usage_format=usage_fmt,
                        cache_creation_tokens=cache_create_t,
                    )

                if _claim_finops_emit(ctx) and self._has_finops_sink():
                    hierarchy = ctx.get("hierarchy")
                    if isinstance(hierarchy, dict):
                        latency_ms = max(
                            int(time.time() * 1000) - int(ctx.get("started_at_ms") or 0), 0
                        )
                        trace_id = (
                            _normalize_trace_id(ctx.get("trace_id"))
                            or _extract_trace_context(req_data)[0]
                        )
                        stream_tools = ctx.get("_stream_tool_calls") or _lookup_metadata_key(
                            req_data, "_agy_stream_tool_calls"
                        )
                        proposed_tools = _extract_response_tool_calls(
                            None, stream_tool_calls=stream_tools
                        )
                        proposed_tool_names = [t["tool_name"] for t in proposed_tools]
                        ma_ms = self._extract_model_armor_ms(req_data, ctx=ctx)
                        declared_count = int(ctx.get("declared_tool_count") or 0)
                        schema_tokens = int(ctx.get("tool_schema_est_tokens") or 0)
                        wd_cost_usd = cost_micro / MICRO_USD
                        self._enqueue_finops_row(
                            request_id=str(ctx.get("request_id") or ""),
                            trace_id=trace_id,
                            hierarchy=hierarchy,
                            requested_model=str(ctx.get("requested_model") or served_model),
                            served_model=served_model,
                            budget_action=str(ctx.get("budget_action") or "ALLOW"),
                            triggered_scope=str(ctx.get("triggered_scope") or ""),
                            tokens=wd_tokens,
                            cost_usd=wd_cost_usd,
                            latency_ms=latency_ms,
                            http_status=wd_http_status,
                            client_surface=str(ctx.get("client_surface") or "antigravity"),
                            auth_method=str(ctx.get("auth_method") or "virtual_key"),
                            error_code=wd_error_code,
                            ttft_ms=ctx.get("ttft_ms"),
                            budget_check_ms=ctx.get("budget_check_ms"),
                            model_armor_ms=ma_ms,
                            tool_call_count=len(proposed_tools),
                            tool_names=proposed_tool_names,
                            declared_tool_count=declared_count or None,
                            tool_schema_est_tokens=schema_tokens or None,
                            repo_slug=ctx.get("repo_slug"),
                            project_tag=ctx.get("project_tag"),
                            workflow_type=ctx.get("workflow_type"),
                            conversation_id=ctx.get("conversation_id"),
                            effort=ctx.get("effort"),
                            cache_creation_tokens=wd_cache_create_t,
                            web_search_queries=wd_web_search_queries if stream_err is None else 0,
                            label="BigQuery FinOps insert on stream watchdog",
                            has_cost=cost_micro > 0,
                        )
            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.warning(
                    "Stream settlement watchdog failed for request %s: %s",
                    ctx.get("request_id"),
                    exc,
                )
            finally:
                if ctx.get("_settled") and ctx.get("_finops_emitted"):
                    self._pop_trusted_ctx(ctx)

        try:
            task = asyncio.create_task(_watchdog())
        except RuntimeError:
            return
        setattr(ctx, "_settle_watchdog_task", task)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    def _is_redis_circuit_open(self) -> bool:
        """Return True while the 5-second Redis connection circuit breaker is open."""
        return time.monotonic() < self._redis_circuit_open_until

    def _is_redis_connection_error(self, exc: Exception) -> bool:
        """Identify Redis connection/timeout/availability errors that should trip the circuit breaker."""
        if self._is_noscript_error(exc):
            return False
        if isinstance(exc, (ConnectionError, TimeoutError, asyncio.TimeoutError, OSError)):
            return True
        name = type(exc).__name__
        if name in (
            "ConnectionError",
            "TimeoutError",
            "BusyLoadingError",
            "ClusterDownError",
            "ReadOnlyError",
        ):
            return True
        msg = str(exc or "").lower()
        return any(
            token in msg
            for token in (
                "timeout",
                "timed out",
                "connection",
                "refused",
                "unavailable",
                "broken pipe",
                "reset by peer",
            )
        )

    def _trip_redis_circuit(self, exc: Exception) -> None:
        if self._is_redis_connection_error(exc):
            self._redis_circuit_open_until = time.monotonic() + self._redis_circuit_cooldown_sec

    def _close_redis_circuit(self) -> None:
        self._redis_circuit_open_until = 0.0

    def _should_use_async_telemetry_queue(self, client: Any = None) -> bool:
        """Use non-blocking background Queue in production; fall back inline for mock/sync unit tests."""
        if self._force_async_telemetry:
            return True
        if (os.getenv("TELEMETRY_SYNC_FALLBACK") or "").strip().lower() == "true":
            return False
        target = client if client is not None else self._bq_client
        if target is None:
            return False
        if target == "local_relay":
            return True
        if bigquery is not None and isinstance(target, getattr(bigquery, "Client", ())):
            return True
        if pubsub_v1 is not None and isinstance(target, getattr(pubsub_v1, "PublisherClient", ())):
            return True
        return False

    def _has_finops_sink(self) -> bool:
        if self._bq_client and self._bq_finops_table:
            return True
        return (not self._bq_finops_table) and bool(
            (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip()
        )

    def _has_tool_sink(self) -> bool:
        if self._bq_client and self._bq_tool_usage_table:
            return True
        return (not self._bq_tool_usage_table) and bool(
            (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip()
        )

    @staticmethod
    def _resolve_local_relay_secret() -> str:
        if _otel_ingest is not None and callable(
            getattr(_otel_ingest, "_resolve_broker_relay_secret", None)
        ):
            return str(_otel_ingest._resolve_broker_relay_secret() or "")
        explicit = (os.getenv("AGY_BROKER_RELAY_SECRET") or "").strip()
        if explicit and not re.match(r"(?i)^placeholder[-_]", explicit):
            return explicit
        master_key = (os.getenv("LITELLM_MASTER_KEY") or "").strip()
        if not master_key or re.match(r"(?i)^placeholder[-_]", master_key):
            return ""
        import hmac as _hmac

        return _hmac.new(
            master_key.encode("utf-8"),
            b"agy-broker-relay-v1",
            hashlib.sha256,
        ).hexdigest()

    def _relay_local_telemetry_rows(
        self,
        *,
        finops_events: Optional[List[Dict[str, Any]]] = None,
        tool_usage_events: Optional[List[Dict[str, Any]]] = None,
        timeout_sec: float = 3.0,
    ) -> bool:
        """Non-fatal local Control Plane telemetry relay invoked ONLY when BigQuery tables are unset."""
        base_url = (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip().rstrip("/")
        if not base_url:
            return False
        payload: Dict[str, Any] = {}
        if finops_events:
            payload["finopsEvents"] = list(finops_events)[:512]
        if tool_usage_events:
            payload["toolUsageEvents"] = list(tool_usage_events)[:512]
        if not payload:
            return False
        relay_secret = self._resolve_local_relay_secret()
        if not relay_secret:
            logger.debug("Skipping local Control Plane telemetry relay: relay secret unavailable")
            return False

        url = f"{base_url}/api/v1/internal/telemetry/ingest"
        headers = {
            "Content-Type": "application/json",
            "X-AGY-Relay-Secret": relay_secret,
        }
        try:
            eff_timeout = float(os.getenv("TELEMETRY_RELAY_TIMEOUT_SEC", str(timeout_sec)))
        except ValueError:
            eff_timeout = timeout_sec
        eff_timeout = max(0.5, min(10.0, eff_timeout))

        try:
            if httpx is not None:
                resp = httpx.post(url, json=payload, headers=headers, timeout=eff_timeout)
                status_code = int(getattr(resp, "status_code", 0) or 0)
            else:
                raw_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
                req = urllib.request.Request(url, data=raw_bytes, headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=eff_timeout) as resp:  # noqa: S310
                    status_code = int(getattr(resp, "status", 200) or 200)
            if 200 <= status_code < 300:
                return True
            logger.warning(
                "Non-fatal local Control Plane telemetry relay returned HTTP %s",
                status_code,
            )
            return False
        except Exception as exc:
            logger.warning("Non-fatal local Control Plane telemetry relay failed: %s", exc)
            return False

    def _ensure_telemetry_worker(self) -> Optional[asyncio.Queue[Any]]:
        """Lazily bind a bounded asyncio.Queue(maxsize=1000) and worker task to the running loop."""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return None
        if (
            self._telemetry_queue is None
            or self._telemetry_queue_loop is not loop
            or self._telemetry_worker is None
            or self._telemetry_worker.done()
        ):
            self._telemetry_queue = asyncio.Queue(maxsize=self._telemetry_queue_maxsize)
            self._telemetry_queue_loop = loop
            self._telemetry_worker = loop.create_task(
                self._telemetry_worker_loop(self._telemetry_queue)
            )
        return self._telemetry_queue

    async def _run_in_bq_executor(
        self,
        fn: Callable[[], Any],
        *,
        timeout_sec: Optional[float] = None,
    ) -> Any:
        """Run a blocking BigQuery/telemetry callable on the dedicated bounded pool with deadline."""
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
        effective_timeout = (
            self._bq_write_timeout_sec if timeout_sec is None else float(timeout_sec)
        )
        try:
            fut = loop.run_in_executor(_get_bq_write_executor(), _guarded)
        except BaseException:
            fn_slot[0] = None
            _release_once()
            raise
        fut.add_done_callback(_consume_future_exception)
        try:
            return await asyncio.wait_for(asyncio.shield(fut), timeout=effective_timeout)
        except BaseException:
            with state_lock:
                cancelled = True
                if not started:
                    fn_slot[0] = None
            raise

    @staticmethod
    def _was_drop_recorded(drop_state: Dict[str, Any]) -> bool:
        with _FINOPS_EMIT_LOCK:
            return bool(drop_state.get("recorded"))

    async def _increment_bq_dropped_rows_counter(
        self, event_ts: Optional[str] = None
    ) -> None:
        """Increment `agy:metrics:bq_dropped_rows:{YYYY-MM-DD}` with a 30-day TTL."""
        if self._is_redis_circuit_open():
            return
        redis_client = self._redis
        if redis_client is None:
            if not (os.getenv("REDIS_HOST") or "").strip():
                return
            try:
                redis_client = await self._get_redis()
            except Exception:
                return
        day_str = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        if isinstance(event_ts, str) and len(event_ts) >= 10:
            candidate = event_ts[:10]
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", candidate):
                day_str = candidate
        key = f"{BQ_DROPPED_ROWS_KEY_PREFIX}:{day_str}"
        try:
            pipe_fn = getattr(redis_client, "pipeline", None)
            if callable(pipe_fn):
                pipe = pipe_fn(transaction=True)
                pipe.incr(key)
                pipe.expire(key, BQ_DROPPED_ROWS_TTL_SEC)
                await pipe.execute()
                return
            incr_fn = getattr(redis_client, "incr", None)
            if callable(incr_fn):
                await incr_fn(key)
                expire_fn = getattr(redis_client, "expire", None)
                if callable(expire_fn):
                    await expire_fn(key, BQ_DROPPED_ROWS_TTL_SEC)
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Non-fatal Redis bq_dropped_rows counter increment failed: %s", exc)

    def _record_bq_usage_row_dropped(
        self,
        row: Mapping[str, Any],
        error: Any,
        *,
        drop_state: Optional[Dict[str, Any]] = None,
        schedule_redis: bool = True,
    ) -> bool:
        """Emit a structured ERROR line for a dropped `inference_usage_events` row (metadata only)."""
        if drop_state is not None:
            with _FINOPS_EMIT_LOCK:
                if drop_state.get("recorded"):
                    return False
                drop_state["recorded"] = True
        safe_row = {
            k: v for k, v in row.items() if k not in _FINOPS_FORBIDDEN_CONTENT_KEYS
        }
        event_id = str(safe_row.get("event_id") or safe_row.get("request_id") or "").strip()
        _log_structured(
            "ERROR",
            "BigQuery usage row dropped",
            trace_id=str(safe_row.get("trace_id") or ""),
            event="bq_usage_row_dropped",
            table="inference_usage_events",
            table_fqn=self._bq_finops_table or None,
            event_id=event_id or None,
            request_id=safe_row.get("request_id"),
            error=str(error)[:1000],
            row=safe_row,
        )
        if schedule_redis and not self._is_redis_circuit_open():
            existing_task = getattr(self, "_bq_dropped_counter_task", None)
            if existing_task is None or existing_task.done():
                try:
                    loop = asyncio.get_running_loop()
                except RuntimeError:
                    loop = None
                if loop is not None:
                    task = loop.create_task(
                        self._increment_bq_dropped_rows_counter(safe_row.get("event_ts"))
                    )
                    self._bq_dropped_counter_task = task
                    self._bg_tasks.add(task)

                    def _clear_counter_task(done_task: asyncio.Task[Any]) -> None:
                        self._bg_tasks.discard(done_task)
                        if getattr(self, "_bq_dropped_counter_task", None) is done_task:
                            self._bq_dropped_counter_task = None

                    task.add_done_callback(_clear_counter_task)
        return True

    async def _telemetry_worker_loop(self, queue: asyncio.Queue[Any]) -> None:
        while True:
            item = await queue.get()
            label, fn = item[0], item[1]
            drop_info = item[3] if len(item) >= 4 else None
            try:
                await self._run_in_bq_executor(fn)
            except asyncio.TimeoutError as exc:
                err_msg = (
                    str(exc)
                    or f"BigQuery insert timed out after {self._bq_write_timeout_sec:.1f}s"
                )
                if drop_info is not None:
                    self._record_bq_usage_row_dropped(
                        drop_info[0],
                        err_msg,
                        drop_state=drop_info[1],
                        schedule_redis=False,
                    )
                logger.warning("Non-fatal background telemetry timed out (%s): %s", label, err_msg)
            except Exception as exc:
                if drop_info is not None:
                    self._record_bq_usage_row_dropped(
                        drop_info[0],
                        exc,
                        drop_state=drop_info[1],
                        schedule_redis=False,
                    )
                logger.warning("Non-fatal background telemetry error (%s): %s", label, exc)
            finally:
                if (
                    drop_info is not None
                    and self._was_drop_recorded(drop_info[1])
                    and not self._is_redis_circuit_open()
                ):
                    await self._increment_bq_dropped_rows_counter(drop_info[0].get("event_ts"))
                queue.task_done()

    def _enqueue_telemetry(
        self,
        fn: Callable[[], Any],
        *,
        label: str,
        client: Any = None,
        has_cost: bool = False,
        drop_info: Optional[Tuple[Dict[str, Any], Dict[str, Any]]] = None,
    ) -> None:
        """Schedule a non-blocking BQ/PubSub write on the bounded Queue (or inline fallback in tests).

        When the queue is full and `has_cost` is True, evict the oldest zero-cost entry so
        billed stopped/blocked usage rows are not dropped behind zero-cost rejection bursts.
        """
        if self._should_use_async_telemetry_queue(client):
            queue = self._ensure_telemetry_worker()
            if queue is not None:
                entry: Tuple[Any, ...] = (
                    (label, fn, bool(has_cost), drop_info)
                    if drop_info is not None
                    else (label, fn, bool(has_cost))
                )
                try:
                    queue.put_nowait(entry)
                    return
                except asyncio.QueueFull:
                    dropped_label = label
                    dropped_entry: Optional[Tuple[Any, ...]] = entry
                    if has_cost:
                        buffered: List[Any] = []
                        while True:
                            try:
                                buffered.append(queue.get_nowait())
                                queue.task_done()
                            except asyncio.QueueEmpty:
                                break
                        evict_idx = next(
                            (
                                idx
                                for idx, it in enumerate(buffered)
                                if not (isinstance(it, tuple) and len(it) >= 3 and bool(it[2]))
                            ),
                            None,
                        )
                        if evict_idx is not None:
                            evicted = buffered.pop(evict_idx)
                            dropped_label = str(evicted[0]) if isinstance(evicted, tuple) and evicted else "zero-cost"
                            dropped_entry = evicted if isinstance(evicted, tuple) else None
                            buffered.append(entry)
                        for it in buffered:
                            try:
                                queue.put_nowait(it)
                            except asyncio.QueueFull:
                                self._telemetry_dropped += 1
                                if isinstance(it, tuple) and len(it) >= 4 and it[3] is not None:
                                    self._record_bq_usage_row_dropped(
                                        it[3][0],
                                        f"Telemetry queue full (maxsize={self._telemetry_queue_maxsize})",
                                        drop_state=it[3][1],
                                        schedule_redis=True,
                                    )
                    if (
                        isinstance(dropped_entry, tuple)
                        and len(dropped_entry) >= 4
                        and dropped_entry[3] is not None
                    ):
                        self._record_bq_usage_row_dropped(
                            dropped_entry[3][0],
                            f"Telemetry queue full (maxsize={self._telemetry_queue_maxsize})",
                            drop_state=dropped_entry[3][1],
                            schedule_redis=True,
                        )
                    self._telemetry_dropped += 1
                    if self._telemetry_dropped == 1 or self._telemetry_dropped % 100 == 0:
                        logger.warning(
                            "Telemetry queue full (maxsize=%d); dropped %d event(s) (%s)",
                            self._telemetry_queue_maxsize,
                            self._telemetry_dropped,
                            dropped_label,
                        )
                    return
        # Graceful fallback for synchronous or in-memory unit-test doubles
        try:
            fn()
        except Exception as exc:
            logger.warning("Non-fatal %s error: %s", label, exc)

    async def flush_telemetry(self, timeout: float = 5.0) -> None:
        """Wait for any queued background telemetry writes to drain (used in tests/shutdown)."""
        if self._telemetry_queue is None:
            return
        try:
            await asyncio.wait_for(self._telemetry_queue.join(), timeout=timeout)
        except asyncio.TimeoutError:
            logger.warning("Timed out waiting for telemetry queue flush")

    async def shutdown(self, timeout: float = 5.0) -> None:
        """Gracefully flush telemetry, close httpx/Redis clients, and remove temporary CA files."""
        await self.flush_telemetry(timeout=timeout)

        worker = self._telemetry_worker
        self._telemetry_worker = None
        if worker is not None and not worker.done():
            worker.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await worker

        if self._bg_tasks:
            pending = [t for t in list(self._bg_tasks) if not t.done()]
            if pending:
                done, still_pending = await asyncio.wait(pending, timeout=min(timeout, 2.0))
                for t in still_pending:
                    t.cancel()
                for t in still_pending:
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await t
                for t in done:
                    with contextlib.suppress(Exception):
                        t.result()
            self._bg_tasks.clear()
        self._active_contexts.clear()

        wh_client = self._webhook_client
        self._webhook_client = None
        if wh_client is not None and not getattr(wh_client, "is_closed", False):
            aclose = getattr(wh_client, "aclose", None)
            if callable(aclose):
                with contextlib.suppress(Exception):
                    await aclose()

        ma_cb = globals().get("native_model_armor")
        if ma_cb is not None and callable(getattr(ma_cb, "shutdown", None)):
            with contextlib.suppress(Exception):
                await ma_cb.shutdown()

        redis_client = self._redis
        self._redis = None
        self._lua_sha = None
        if redis_client is not None:
            await self._close_redis_client(redis_client)

        ca_path = self._temp_ca_path
        self._temp_ca_path = None
        if ca_path and os.path.isfile(ca_path):
            with contextlib.suppress(OSError):
                os.unlink(ca_path)

    @staticmethod
    def _extract_requested_base_output_tokens(data: Dict[str, Any]) -> int:
        """Extract requested max output tokens across GenAI/OpenAI/Anthropic.

        Honors explicit caps up to `MAX_RESERVATION_OUTPUT_TOKENS` (32768) and uses
        conservative `DEFAULT_OMITTED_MAX_OUTPUT_TOKENS` (8192) when omitted.
        """
        raw_val: Any = None
        if isinstance(data, dict):
            for cfg_key in ("generationConfig", "generation_config"):
                cfg = data.get(cfg_key)
                if isinstance(cfg, dict):
                    raw_val = cfg.get("maxOutputTokens") or cfg.get("max_output_tokens")
                    if raw_val is not None:
                        break
            if raw_val is None:
                raw_val = (
                    data.get("max_output_tokens")
                    or data.get("max_completion_tokens")
                    or data.get("max_tokens")
                )
        parsed = _safe_int(raw_val)
        # Antigravity asks for the longest answer (64,000 or 65,536 tokens) in every call, so that says
        # as little about the real length as no limit at all.
        if 0 < parsed < MAX_RESERVATION_OUTPUT_TOKENS:
            return parsed
        return DEFAULT_OMITTED_MAX_OUTPUT_TOKENS

    @staticmethod
    def _extract_requested_thinking_tokens(data: Dict[str, Any]) -> int:
        """Extract requested thinking/reasoning token budget across GenAI, Anthropic, and OpenAI."""
        if not isinstance(data, dict):
            return 0
        raw_budget: Any = None
        # 1. Google GenAI generationConfig.thinkingConfig.{thinkingBudget, thinkingLevel}
        for cfg_key in ("generationConfig", "generation_config"):
            cfg = data.get(cfg_key)
            if not isinstance(cfg, dict):
                continue
            tc = cfg.get("thinkingConfig") or cfg.get("thinking_config")
            if isinstance(tc, dict):
                tb = tc.get("thinkingBudget")
                if tb is None:
                    tb = tc.get("thinking_budget")
                if tb is not None and not isinstance(tb, bool):
                    parsed_tb = _safe_int(tb)
                    if parsed_tb > 0:
                        raw_budget = parsed_tb
                        break
                tl = tc.get("thinkingLevel") or tc.get("thinking_level")
                if isinstance(tl, str) and tl.strip():
                    mapped = THINKING_LEVEL_TO_BUDGET.get(tl.strip().upper(), 0)
                    if mapped > 0:
                        raw_budget = mapped
                        break

        # 2. Anthropic `thinking: {"type": "enabled", "budget_tokens": N}`
        if raw_budget is None:
            anth_thinking = data.get("thinking")
            if isinstance(anth_thinking, dict):
                bt = _safe_int(anth_thinking.get("budget_tokens"))
                if bt > 0:
                    raw_budget = bt

        # 3. OpenAI `reasoning_effort` or `reasoning: {"effort": "..."}`
        if raw_budget is None:
            re_val = data.get("reasoning_effort")
            if re_val is None and isinstance(data.get("reasoning"), dict):
                re_val = data["reasoning"].get("effort")
            if isinstance(re_val, str) and re_val.strip():
                mapped = THINKING_LEVEL_TO_BUDGET.get(re_val.strip().upper(), 0)
                if mapped > 0:
                    raw_budget = mapped

        parsed = _safe_int(raw_budget)
        return min(parsed, MAX_RESERVATION_OUTPUT_TOKENS) if parsed > 0 else 0

    @classmethod
    def _extract_requested_max_output_tokens(cls, data: Dict[str, Any]) -> int:
        """Extract total reserved output + thinking tokens across GenAI/OpenAI/Anthropic."""
        base_out = cls._extract_requested_base_output_tokens(data)
        thinking_out = cls._extract_requested_thinking_tokens(data)
        return base_out + thinking_out

    @staticmethod
    def _measure_prompt_payload_bytes(data: Dict[str, Any]) -> int:
        """Measure multimodal-adjusted byte weight of prompt-bearing fields (excluding metadata/headers).

        Raw base64 payloads for images and PDFs are removed from the plain-text byte count and
        replaced with fixed token-equivalent byte weights (`tokens * 4`) so downstream
        `bytes // 4` estimates do not count raw binary file size.
        """
        total_text_bytes = 0
        total_media_tokens = 0
        for key in (
            "contents",
            "messages",
            "systemInstruction",
            "system_instruction",
            "system",
            "instructions",
            "tools",
            "prompt",
            "input",
        ):
            val = data.get(key)
            if val is not None:
                nbytes, stripped, media_tok = _measure_json_text_and_media(val)
                total_text_bytes += max(0, nbytes - stripped)
                total_media_tokens += media_tok
        return total_text_bytes + (total_media_tokens * 4)

    @classmethod
    def _estimate_price_micro_usd(
        cls,
        data: Mapping[str, Any],
        model: str,
        model_cfg: Optional[Dict[str, str]],
        input_tokens: int,
        output_tokens: int = 0,
        thinking_tokens: int = 0,
        cached_share: float = 0.0,
        *,
        now_ts: Optional[float] = None,
    ) -> int:
        """Price of a request that has not run yet.

        `cached_share` is the part of the last prompt of the same chat that came from the cache.
        With cache points, Claude may write the rest to its cache, which costs more than reading it.
        For non-Claude models with an active cache-write rate and prompts at or above
        `MIN_CACHED_PROMPT_TOKENS`, `_compute_cost_micro_usd` prices uncached input at that rate.
        """
        cached = int(input_tokens * min(1.0, max(0.0, cached_share)))
        # `contents` is Antigravity's format. Its cache marks are set later, in the deployment hook.
        will_be_marked = data.get("cache_control_injection_points") or isinstance(data.get("contents"), list)
        if will_be_marked and _calls_claude({"model": model}):
            return cls._compute_cost_micro_usd(
                model,
                0,
                output_tokens,
                cached,
                thinking_tokens,
                pricing_override=model_cfg,
                usage_format="anthropic",
                cache_creation_tokens=input_tokens - cached,
                now_ts=now_ts,
            )
        return cls._compute_cost_micro_usd(
            model,
            input_tokens,
            output_tokens,
            cached,
            thinking_tokens,
            pricing_override=model_cfg,
            now_ts=now_ts,
        )

    def _estimate_raw_cost_micro_usd(
        self,
        data: Dict[str, Any],
        requested_model: str,
        model_cfg: Optional[Dict[str, str]] = None,
        *,
        payload_bytes: Optional[int] = None,
    ) -> int:
        """Compute unclamped pre-call estimated request cost in micro-USD (input + output + thinking)."""
        measured_bytes = (
            payload_bytes if payload_bytes is not None else self._measure_prompt_payload_bytes(data)
        )
        est_input_tokens = max(64, measured_bytes // 4)
        est_output_tokens = self._extract_requested_base_output_tokens(data)
        est_thinking_tokens = self._extract_requested_thinking_tokens(data)
        return self._estimate_price_micro_usd(
            data, requested_model, model_cfg, est_input_tokens, est_output_tokens, est_thinking_tokens
        )

    @classmethod
    def _estimate_request_tokens_for_tpm(
        cls,
        data: Dict[str, Any],
        prompt_est_input_tokens: int,
    ) -> int:
        """Estimate request token footprint for pre-call TPM bucket accounting."""
        explicit_out: Any = None
        if isinstance(data, dict):
            for cfg_key in ("generationConfig", "generation_config"):
                cfg = data.get(cfg_key)
                if isinstance(cfg, dict):
                    explicit_out = cfg.get("maxOutputTokens") or cfg.get("max_output_tokens")
                    if explicit_out is not None:
                        break
            if explicit_out is None:
                explicit_out = (
                    data.get("max_output_tokens")
                    or data.get("max_completion_tokens")
                    or data.get("max_tokens")
                )
        parsed_out = _safe_int(explicit_out)
        clamped_out = min(parsed_out, MAX_RESERVATION_OUTPUT_TOKENS) if parsed_out > 0 else 0
        thinking_out = cls._extract_requested_thinking_tokens(data)
        total = max(0, int(prompt_est_input_tokens)) + clamped_out + thinking_out
        return max(1, total)

    def _estimate_reservation_micro_usd(
        self,
        data: Dict[str, Any],
        requested_model: str,
        model_cfg: Optional[Dict[str, str]] = None,
        *,
        payload_bytes: Optional[int] = None,
        cached_share: float = 0.0,
    ) -> Tuple[int, int]:
        """Estimate pre-call budget reservation honoring bounded output/thinking and deterministic input floor.

        NEVER clamps reservation below deterministic prompt input cost (`est_input_tokens * input_rate * lc_mult`),
        uses 8192 conservative default when `max_tokens` is omitted, and honors up to 32768 output + thinking tokens.

        Returns `(reservation_micro_usd, raw_prompt_est_input_tokens)`.
        """
        measured_bytes = (
            payload_bytes if payload_bytes is not None else self._measure_prompt_payload_bytes(data)
        )
        raw_prompt_est_tokens = (measured_bytes // 4) if measured_bytes > 0 else 0
        est_input_tokens = max(64, measured_bytes // 4)
        est_output_tokens = self._extract_requested_base_output_tokens(data)
        est_thinking_tokens = self._extract_requested_thinking_tokens(data)
        deterministic_input_cost = self._estimate_price_micro_usd(
            data, requested_model, model_cfg, est_input_tokens, cached_share=cached_share
        )
        raw_est = self._estimate_price_micro_usd(
            data,
            requested_model,
            model_cfg,
            est_input_tokens,
            est_output_tokens,
            est_thinking_tokens,
            cached_share=cached_share,
        )
        reservation = max(RESERVATION_FLOOR_MICRO_USD, deterministic_input_cost, raw_est)
        return reservation, raw_prompt_est_tokens

    def _cap_outgoing_output_tokens_for_remaining_budget(
        self,
        data: Dict[str, Any],
        *,
        served_model: str,
        served_model_cfg: Optional[Dict[str, str]],
        user_snapshot: Mapping[str, Any],
        effective_reserved_micro: int,
        prompt_est_input_tokens: int,
        call_type: str = "",
        cached_share: float = 0.0,
    ) -> Optional[int]:
        """Proportionally cap outgoing `max_tokens`/`maxOutputTokens` when remaining user budget is tight.

        Ensures a single allowed call cannot generate unbounded tokens past a low remaining personal cap,
        while preserving a sensible floor (`MIN_DYNAMIC_OUTPUT_CAP_TOKENS = 256`) and never raising a
        smaller explicit caller limit. Returns the applied cap or None if no cap was needed.
        """
        if not isinstance(data, dict) or not isinstance(user_snapshot, Mapping) or not user_snapshot:
            return None

        remaining_candidates: List[int] = []
        um_lim = user_snapshot.get("user_monthly_limit_usd")
        um_spend = user_snapshot.get("user_monthly_spend_usd")
        if (
            not user_snapshot.get("user_monthly_uncapped", False)
            and isinstance(um_lim, (int, float))
            and isinstance(um_spend, (int, float))
        ):
            rem_m = int(round((float(um_lim) - float(um_spend)) * MICRO_USD)) + int(
                effective_reserved_micro or 0
            )
            remaining_candidates.append(max(0, rem_m))

        ud_lim = user_snapshot.get("user_daily_limit_usd")
        ud_spend = user_snapshot.get("user_daily_spend_usd")
        if isinstance(ud_lim, (int, float)) and isinstance(ud_spend, (int, float)):
            rem_d = int(round((float(ud_lim) - float(ud_spend)) * MICRO_USD)) + int(
                effective_reserved_micro or 0
            )
            remaining_candidates.append(max(0, rem_d))

        if not remaining_candidates:
            return None

        tightest_remaining_micro = min(remaining_candidates)
        est_in = max(64, int(prompt_est_input_tokens or 0))
        det_input_micro = self._estimate_price_micro_usd(
            data, served_model, served_model_cfg, est_in, cached_share=cached_share
        )
        remaining_for_output_micro = max(0, tightest_remaining_micro - det_input_micro)

        # Compute effective per-1M output cost (including long-context output multiplier)
        one_m_out_cost = self._estimate_price_micro_usd(
            data, served_model, served_model_cfg, est_in, 1_000_000, cached_share=cached_share
        ) - det_input_micro
        out_micro_per_token = max(float(one_m_out_cost) / 1_000_000.0, 0.01)

        # Inspect UNCLAMPED caller-requested max tokens so requests asking for 65536+ tokens
        # are ALWAYS capped proportionally when remaining budget cannot cover them!
        raw_caller_max: Any = None
        for cfg_key in ("generationConfig", "generation_config"):
            cfg = data.get(cfg_key)
            if isinstance(cfg, dict):
                raw_caller_max = cfg.get("maxOutputTokens") or cfg.get("max_output_tokens")
                if raw_caller_max is not None:
                    break
        if raw_caller_max is None:
            raw_caller_max = (
                data.get("max_output_tokens")
                or data.get("max_completion_tokens")
                or data.get("max_tokens")
            )
        unclamped_caller_out = _safe_int(raw_caller_max)
        est_max_out_tokens = max(
            unclamped_caller_out,
            self._extract_requested_base_output_tokens(data),
            MAX_RESERVATION_OUTPUT_TOKENS,
        )
        est_max_out_cost_micro = int(round(est_max_out_tokens * out_micro_per_token))
        if remaining_for_output_micro >= est_max_out_cost_micro:
            return None

        affordable_tokens = max(
            MIN_DYNAMIC_OUTPUT_CAP_TOKENS,
            int(remaining_for_output_micro / out_micro_per_token),
        )

        if _is_genai_effort_payload(data, call_type=call_type):
            if isinstance(data.get("generationConfig"), dict):
                gen_cfg = data["generationConfig"]
                out_key = "max_output_tokens" if "max_output_tokens" in gen_cfg else "maxOutputTokens"
            elif isinstance(data.get("generation_config"), dict):
                gen_cfg = data["generation_config"]
                out_key = "maxOutputTokens" if "maxOutputTokens" in gen_cfg else "max_output_tokens"
            else:
                gen_cfg = {}
                data["generationConfig"] = gen_cfg
                out_key = "maxOutputTokens"
            existing_val = _safe_int(gen_cfg.get(out_key))
            if existing_val <= 0 or existing_val > affordable_tokens:
                gen_cfg[out_key] = affordable_tokens
            tc = gen_cfg.get("thinkingConfig") or gen_cfg.get("thinking_config")
            if isinstance(tc, dict):
                for tk in ("thinkingBudget", "thinking_budget"):
                    cur_tb = _safe_int(tc.get(tk))
                    if cur_tb > affordable_tokens:
                        tc[tk] = affordable_tokens
            return affordable_tokens

        target_key = "max_output_tokens" if _is_responses_request(data, call_type) else "max_tokens"
        for cand_key in ("max_completion_tokens", "max_output_tokens", "max_tokens"):
            if cand_key in data and data.get(cand_key) is not None:
                target_key = cand_key
                break
        existing_val = _safe_int(data.get(target_key))
        if existing_val <= 0 or existing_val > affordable_tokens:
            data[target_key] = affordable_tokens
        if isinstance(data.get("thinking"), dict):
            cur_bt = _safe_int(data["thinking"].get("budget_tokens"))
            if cur_bt > affordable_tokens:
                data["thinking"]["budget_tokens"] = affordable_tokens
        return affordable_tokens

    @staticmethod
    def _parse_allowed_models_raw(raw: Any) -> Optional[Set[str]]:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        if isinstance(raw, str) and raw.strip():
            parsed = json.loads(raw)
            if isinstance(parsed, list) and len(parsed) > 0:
                allowed: Set[str] = set()
                for item in parsed:
                    slug = _extract_raw_model_slug(item)
                    if slug:
                        allowed.add(MODEL_ALIASES.get(slug, slug))
                    else:
                        norm = _normalize_model_id(item)
                        if norm:
                            allowed.add(norm)
                if allowed:
                    return allowed
        return None

    @staticmethod
    def _parse_string_list_field(raw: Any, *, lowercase: bool = True) -> Optional[List[str]]:
        """Parse a Redis policy hash list field (JSON array or comma-separated string)."""
        if raw is None:
            return None
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        items: List[str] = []
        if isinstance(raw, list):
            items = [str(x).strip() for x in raw if str(x or "").strip()]
        elif isinstance(raw, str):
            trimmed = raw.strip()
            if not trimmed or trimmed.lower() in ("null", "none", "[]"):
                return None
            if trimmed.startswith("["):
                try:
                    parsed = json.loads(trimmed)
                    if isinstance(parsed, list):
                        items = [str(x).strip() for x in parsed if str(x or "").strip()]
                except Exception:
                    return None
            else:
                items = [part.strip() for part in trimmed.split(",") if part.strip()]
        if not items:
            return None
        return [item.lower() for item in items] if lowercase else items

    @staticmethod
    def _parse_positive_int_field(raw: Any) -> Optional[int]:
        if raw is None or isinstance(raw, bool):
            return None
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        s = str(raw).strip()
        if not s or s.lower() in ("null", "none"):
            return None
        try:
            val = int(float(s))
            return val if val > 0 else None
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _parse_positive_float_field(raw: Any) -> Optional[float]:
        if raw is None or isinstance(raw, bool):
            return None
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        s = str(raw).strip()
        if not s or s.lower() in ("null", "none"):
            return None
        try:
            val = float(s)
            return val if (math.isfinite(val) and val > 0.0) else None
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _parse_non_negative_float_field(raw: Any) -> Optional[float]:
        if raw is None or isinstance(raw, bool):
            return None
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        s = str(raw).strip()
        if not s or s.lower() in ("null", "none"):
            return None
        try:
            val = float(s)
            return val if (math.isfinite(val) and val >= 0.0) else None
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _matches_blocked_tool_pattern(tool_name: str, patterns: Set[str]) -> Optional[str]:
        """Match tool name against blocked_tools (exact match or `*` suffix/glob patterns)."""
        clean = str(tool_name or "").strip().lower()
        if not clean or not patterns:
            return None
        candidates = [clean]
        if clean.startswith("default_api:"):
            candidates.append(clean[len("default_api:") :])
        elif clean.startswith("functions."):
            candidates.append(clean[len("functions.") :])
        for pat in sorted(patterns):
            if not pat:
                continue
            for cand in candidates:
                if pat == cand:
                    return pat
                if pat.endswith("*") and "*" not in pat[:-1]:
                    if cand.startswith(pat[:-1]):
                        return pat
                elif "*" in pat or "?" in pat:
                    if fnmatch.fnmatchcase(cand, pat):
                        return pat
        return None

    async def _prefetch_precall_config(
        self,
        requested_model: str,
        hierarchy: Dict[str, str],
    ) -> None:
        """Pipeline cold pre-call model, ops settings, and 4 policy hash lookups in 1 Redis RTT."""
        if self._is_redis_circuit_open():
            return
        now_mono = time.monotonic()
        model_candidates = _model_lookup_candidates(requested_model)
        missing_models = [
            cand
            for cand in model_candidates
            if cand not in self._model_cache or now_mono >= self._model_cache[cand][0]
        ]
        need_ops = self._ops_cache is None or now_mono >= self._ops_cache[0]
        need_ready = (
            self._policies_ready_cache is None
            or now_mono >= self._policies_ready_cache[0]
            or not self._policies_ready_cache[1]
        )
        policy_keys = [
            f"agy:policy:org:{hierarchy['org_id']}",
            f"agy:policy:bu:{hierarchy['bu_id']}",
            f"agy:policy:team:{hierarchy['team_id']}",
            f"agy:policy:user:{hierarchy['user_id']}",
        ]
        missing_policies = [
            pk
            for pk in policy_keys
            if (
                pk not in self._policy_cache
                or now_mono >= self._policy_cache[pk][0]
                or pk not in self._allowlist_cache
                or now_mono >= self._allowlist_cache[pk][0]
            )
        ]
        if not missing_models and not need_ops and not need_ready and not missing_policies:
            return
        try:
            r = await self._get_redis()
            pipeline_fn = getattr(r, "pipeline", None)
            if not callable(pipeline_fn):
                return
            pipe = pipeline_fn(transaction=False)
            order: List[Tuple[str, str]] = []
            for cand in missing_models:
                pipe.hgetall(f"agy:model:{cand}")
                order.append(("model", cand))
            if need_ops:
                pipe.hgetall("agy:ops:settings")
                order.append(("ops", "agy:ops:settings"))
            if need_ready and callable(getattr(pipe, "get", None)):
                pipe.get("agy:bootstrap:policies_ready")
                order.append(("ready", "agy:bootstrap:policies_ready"))
            for pk in missing_policies:
                pipe.hgetall(pk)
                order.append(("policy", pk))
            results = await pipe.execute()
            self._close_redis_circuit()
            exp_ts = time.monotonic() + self._config_cache_ttl_sec
            for (kind, key_id), raw_res in zip(order, results):
                if isinstance(raw_res, Exception):
                    continue
                if kind == "model":
                    parsed_m = (
                        {str(k): str(v) for k, v in raw_res.items()}
                        if isinstance(raw_res, dict) and len(raw_res) > 0
                        else None
                    )
                    _bounded_cache_set(self._model_cache, key_id, exp_ts, parsed_m)
                elif kind == "ops":
                    parsed_o = (
                        {str(k): str(v) for k, v in raw_res.items()}
                        if isinstance(raw_res, dict) and len(raw_res) > 0
                        else {}
                    )
                    self._ops_cache = (exp_ts, parsed_o)
                elif kind == "ready":
                    ready_raw = raw_res
                    if isinstance(ready_raw, bytes):
                        ready_raw = ready_raw.decode("utf-8", errors="replace")
                    if str(ready_raw or "").strip() == "1":
                        self._policies_ready_cache = (exp_ts, True)
                    else:
                        self._policies_ready_cache = None
                elif kind == "policy":
                    parsed_p = (
                        {str(k): str(v) for k, v in raw_res.items()}
                        if isinstance(raw_res, dict) and len(raw_res) > 0
                        else {}
                    )
                    _bounded_cache_set(self._policy_cache, key_id, exp_ts, parsed_p)
                    _bounded_cache_set(
                        self._allowlist_cache,
                        key_id,
                        exp_ts,
                        self._parse_allowed_models_raw(parsed_p.get("allowed_models_json")),
                    )
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Optional pipelined Redis pre-call config prefetch failed: %s", exc)

    async def _get_scope_policy_hash(self, policy_key: str) -> Dict[str, str]:
        """Read full Redis policy hash `agy:policy:<scope>:<id>` with 15s TTL cache."""
        now_mono = time.monotonic()
        hit, cached_val = _bounded_cache_get(self._policy_cache, policy_key, now_mono)
        if hit:
            return cached_val
        cached = self._policy_cache.get(policy_key)
        if self._is_redis_circuit_open():
            return cached[1] if cached is not None else {}
        try:
            r = await self._get_redis()
            hgetall_fn = getattr(r, "hgetall", None)
            if not callable(hgetall_fn):
                return {}
            raw = await hgetall_fn(policy_key)
            parsed = (
                {str(k): str(v) for k, v in raw.items()}
                if isinstance(raw, dict) and len(raw) > 0
                else {}
            )
            _bounded_cache_set(
                self._policy_cache, policy_key, now_mono + self._config_cache_ttl_sec, parsed
            )
            return parsed
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Optional Redis policy hash read failed for %s: %s", policy_key, exc)
            return cached[1] if cached is not None else {}

    async def _get_effective_governance_policy(self, hierarchy: Dict[str, str]) -> Dict[str, Any]:
        """Aggregate active MCP/tool governance & per-request caps across org -> bu -> team -> user."""
        policy_keys = [
            f"agy:policy:org:{hierarchy['org_id']}",
            f"agy:policy:bu:{hierarchy['bu_id']}",
            f"agy:policy:team:{hierarchy['team_id']}",
            f"agy:policy:user:{hierarchy['user_id']}",
        ]
        allowed_mcp: Optional[Set[str]] = None
        blocked_mcp: Set[str] = set()
        blocked_tools: Set[str] = set()
        max_tool_schema_tokens: Optional[int] = None
        max_input_tokens: Optional[int] = None
        max_cost_usd: Optional[float] = None

        for pkey in policy_keys:
            pol = await self._get_scope_policy_hash(pkey)
            if not pol:
                continue

            raw_allowed_mcp = pol.get("allowed_mcp_servers")
            if raw_allowed_mcp is None or str(raw_allowed_mcp).strip() == "":
                raw_allowed_mcp = pol.get("allowed_mcp_servers_json")
            scope_allowed_mcp = self._parse_string_list_field(raw_allowed_mcp, lowercase=True)
            if scope_allowed_mcp is not None:
                scope_set = set(scope_allowed_mcp)
                allowed_mcp = scope_set if allowed_mcp is None else (allowed_mcp & scope_set)

            raw_blocked_mcp = pol.get("blocked_mcp_servers")
            if raw_blocked_mcp is None or str(raw_blocked_mcp).strip() == "":
                raw_blocked_mcp = pol.get("blocked_mcp_servers_json")
            scope_blocked_mcp = self._parse_string_list_field(raw_blocked_mcp, lowercase=True)
            if scope_blocked_mcp:
                blocked_mcp.update(scope_blocked_mcp)

            raw_blocked_tools = pol.get("blocked_tools")
            if raw_blocked_tools is None or str(raw_blocked_tools).strip() == "":
                raw_blocked_tools = pol.get("blocked_tools_json")
            scope_blocked_tools = self._parse_string_list_field(raw_blocked_tools, lowercase=True)
            if scope_blocked_tools:
                blocked_tools.update(scope_blocked_tools)

            s_schema = self._parse_positive_int_field(pol.get("max_tool_schema_est_tokens"))
            if s_schema is not None:
                max_tool_schema_tokens = (
                    s_schema
                    if max_tool_schema_tokens is None
                    else min(max_tool_schema_tokens, s_schema)
                )

            s_input = self._parse_positive_int_field(pol.get("max_input_tokens_per_request"))
            if s_input is not None:
                max_input_tokens = (
                    s_input if max_input_tokens is None else min(max_input_tokens, s_input)
                )

            s_cost = self._parse_positive_float_field(pol.get("max_cost_usd_per_request"))
            if s_cost is None:
                s_cost_micro = self._parse_positive_int_field(
                    pol.get("max_cost_micro_usd_per_request")
                )
                if s_cost_micro is not None:
                    s_cost = s_cost_micro / MICRO_USD
            if s_cost is not None:
                max_cost_usd = s_cost if max_cost_usd is None else min(max_cost_usd, s_cost)

        return {
            "allowed_mcp_servers": allowed_mcp,
            "blocked_mcp_servers": blocked_mcp,
            "blocked_tools": blocked_tools,
            "max_tool_schema_est_tokens": max_tool_schema_tokens,
            "max_input_tokens_per_request": max_input_tokens,
            "max_cost_usd_per_request": max_cost_usd,
        }

    async def _get_scope_allowed_models(self, policy_key: str) -> Optional[Set[str]]:
        """Read `allowed_models_json` from a Redis policy hash (15s TTL). None = inherit all."""
        now_mono = time.monotonic()
        hit, cached_val = _bounded_cache_get(self._allowlist_cache, policy_key, now_mono)
        if hit:
            return cached_val
        cached = self._allowlist_cache.get(policy_key)
        if self._is_redis_circuit_open():
            return cached[1] if cached is not None else None
        try:
            r = await self._get_redis()
            hget_fn = getattr(r, "hget", None)
            if not callable(hget_fn):
                return None
            raw = await hget_fn(policy_key, "allowed_models_json")
            allowed = self._parse_allowed_models_raw(raw)
            _bounded_cache_set(
                self._allowlist_cache, policy_key, now_mono + self._config_cache_ttl_sec, allowed
            )
            return allowed
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Optional Redis allowlist read failed for %s: %s", policy_key, exc)
            return cached[1] if cached is not None else None

    async def _is_policies_ready(self) -> bool:
        """Check whether Redis bootstrap sentinel `agy:bootstrap:policies_ready == '1'` is set."""
        now_mono = time.monotonic()
        if (
            self._policies_ready_cache is not None
            and self._policies_ready_cache[1]
            and now_mono < self._policies_ready_cache[0]
        ):
            return True
        if self._is_redis_circuit_open():
            return False
        try:
            r = await self._get_redis()
            get_fn = getattr(r, "get", None)
            if not callable(get_fn):
                return False
            raw = await get_fn("agy:bootstrap:policies_ready")
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", errors="replace")
            is_ready = str(raw or "").strip() == "1"
            if is_ready:
                self._policies_ready_cache = (now_mono + self._config_cache_ttl_sec, True)
            else:
                self._policies_ready_cache = None
            return is_ready
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Optional Redis policies_ready check failed: %s", exc)
            return False

    @classmethod
    def _parse_metadata_allowed_models(cls, raw: Any) -> Optional[Set[str]]:
        """Parse optional `allowed_models` metadata (e.g. workload SA allowlist).

        Returns None when unset, `set()` when explicitly empty (fail-closed), or normalized model IDs.
        """
        if raw is None:
            return None
        if isinstance(raw, list):
            allowed: Set[str] = set()
            for item in raw:
                slug = _extract_raw_model_slug(item)
                if slug:
                    allowed.add(MODEL_ALIASES.get(slug, slug))
                else:
                    norm = _normalize_model_id(item)
                    if norm:
                        allowed.add(norm)
            return allowed
        return cls._parse_allowed_models_raw(raw)

    async def _get_effective_allowed_models(
        self,
        hierarchy: Dict[str, str],
        user_api_key_dict: Any = None,
    ) -> Optional[Set[str]]:
        """Compute strict intersection of non-empty allowedModelIds across org -> bu -> team -> user -> SA metadata."""
        policy_keys = [
            f"agy:policy:org:{hierarchy['org_id']}",
            f"agy:policy:bu:{hierarchy['bu_id']}",
            f"agy:policy:team:{hierarchy['team_id']}",
            f"agy:policy:user:{hierarchy['user_id']}",
        ]
        effective: Optional[Set[str]] = None
        for pkey in policy_keys:
            scope_allowed = await self._get_scope_allowed_models(pkey)
            if scope_allowed is None:
                continue
            effective = set(scope_allowed) if effective is None else (effective & scope_allowed)
        if user_api_key_dict is not None:
            meta = (
                user_api_key_dict.get("metadata")
                if isinstance(user_api_key_dict, dict)
                else getattr(user_api_key_dict, "metadata", None)
            )
            if isinstance(meta, Mapping) and "allowed_models" in meta:
                sa_allowed = self._parse_metadata_allowed_models(meta.get("allowed_models"))
                if sa_allowed is not None:
                    effective = set(sa_allowed) if effective is None else (effective & sa_allowed)
        return effective

    @staticmethod
    def _extract_model_routing_metadata(
        model_cfg: Optional[Dict[str, str]],
    ) -> Tuple[Optional[str], Optional[str]]:
        """Read optional dynamic routing metadata (`egress_boundary`, `wire_protocol`) from `agy:model:<id>`."""
        if not isinstance(model_cfg, dict) or not model_cfg:
            return None, None
        raw_egress = str(model_cfg.get("egress_boundary") or "").strip().lower()
        raw_proto = str(model_cfg.get("wire_protocol") or "").strip().lower()
        return (raw_egress or None), (raw_proto or None)

    async def _get_model_config(self, model_id: str) -> Optional[Dict[str, str]]:
        """Read live model config hash `agy:model:<id>` with 15s TTL cache.

        Checks exact `agy:model:{raw.lower()}` BEFORE stripping effort suffixes (`-low`/`-medium`/
        `-high`/`-xhigh`/`-max`/`-thinking`) so dynamic models like `o3-mini-high` or
        `claude-3-7-sonnet-thinking` never miss their Redis configuration.
        """
        candidates = _model_lookup_candidates(model_id)
        if not candidates:
            return None
        now_mono = time.monotonic()
        r: Any = None
        hgetall_fn: Any = None
        for cand in candidates:
            hit, cached_val = _bounded_cache_get(self._model_cache, cand, now_mono)
            if hit:
                if cached_val is not None:
                    return cached_val
                continue
            cached = self._model_cache.get(cand)
            if self._is_redis_circuit_open():
                if cached is not None and cached[1] is not None:
                    return cached[1]
                continue
            try:
                if r is None:
                    r = await self._get_redis()
                    hgetall_fn = getattr(r, "hgetall", None)
                if not callable(hgetall_fn):
                    return None
                raw = await hgetall_fn(f"agy:model:{cand}")
                data: Optional[Dict[str, str]] = (
                    {str(k): str(v) for k, v in raw.items()}
                    if isinstance(raw, dict) and len(raw) > 0
                    else None
                )
                _bounded_cache_set(
                    self._model_cache, cand, now_mono + self._config_cache_ttl_sec, data
                )
                if data is not None:
                    return data
            except Exception as exc:
                self._trip_redis_circuit(exc)
                logger.debug("Optional Redis model config read failed for %s: %s", cand, exc)
                if cached is not None and cached[1] is not None:
                    return cached[1]
                return None
        return None

    _load_model_config = _get_model_config

    async def _get_ops_settings(self) -> Dict[str, str]:
        """Read live Ops guardrail settings hash `agy:ops:settings` with 15s TTL cache."""
        now_mono = time.monotonic()
        if self._ops_cache is not None and now_mono < self._ops_cache[0]:
            return self._ops_cache[1]
        if self._is_redis_circuit_open():
            return self._ops_cache[1] if self._ops_cache is not None else {}
        try:
            r = await self._get_redis()
            hgetall_fn = getattr(r, "hgetall", None)
            if not callable(hgetall_fn):
                return {}
            raw = await hgetall_fn("agy:ops:settings")
            data = (
                {str(k): str(v) for k, v in raw.items()}
                if isinstance(raw, dict) and len(raw) > 0
                else {}
            )
            self._ops_cache = (now_mono + self._config_cache_ttl_sec, data)
            return data
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Optional Redis ops settings read failed: %s", exc)
            return self._ops_cache[1] if self._ops_cache is not None else {}

    async def _get_webhook_client(self) -> Any:
        if self._webhook_client is not None and not getattr(self._webhook_client, "is_closed", False):
            return self._webhook_client
        async with self._webhook_lock:
            if self._webhook_client is not None and not getattr(self._webhook_client, "is_closed", False):
                return self._webhook_client
            if httpx is None:
                return None
            self._webhook_client = httpx.AsyncClient(timeout=5.0)
            return self._webhook_client

    async def _post_webhook(self, provider: str, url: str, alert_obj: Dict[str, Any]) -> bool:
        """Send one budget alert to Slack or Teams. Returns True only when the channel accepted it."""
        if not _is_safe_webhook_url(url):
            logger.warning("Blocked unsafe %s webhook URL by SSRF guard", provider)
            return False
        client = await self._get_webhook_client()
        if client is None:
            return False
        if alert_obj.get("alertType") == "hourly_runaway":
            summary = (
                f"[AGY Hourly Runaway Alert] User {alert_obj.get('userEmail') or alert_obj.get('scopeId')} "
                f"spent ${alert_obj.get('hourlySpendUsd', alert_obj.get('spendUsd', 0)):.4f} in hour "
                f"{alert_obj.get('hourBucket', '')}Z (threshold "
                f"${alert_obj.get('runawayThresholdUsd', alert_obj.get('effectiveLimitUsd', 0)):.2f}/hr, "
                f"{alert_obj.get('actualPct', 100)}%) on {alert_obj.get('requestedModel', 'unknown')}"
            )
            teams_title = "Antigravity AI Hourly Runaway Burst Alert"
        else:
            summary = (
                f"[AGY Budget {alert_obj['actionTaken']}] Scope {alert_obj['scopeName']} crossed "
                f"{alert_obj['thresholdPct']}% ({alert_obj['actualPct']}% used) on "
                f"{alert_obj['requestedModel']} ({alert_obj.get('userEmail') or 'unknown'})"
            )
            teams_title = f"Antigravity AI Budget Alert ({alert_obj['thresholdPct']}%)"
        if provider == "teams":
            body: Dict[str, Any] = {
                "@type": "MessageCard",
                "@context": "https://schema.org/extensions",
                "summary": summary,
                "title": teams_title,
                "text": summary,
            }
        else:
            body = {"text": summary}
        try:
            resp = await client.post(url, json=body)
            if getattr(resp, "status_code", 200) >= 400:
                logger.warning(
                    "Budget alert %s webhook returned HTTP %s",
                    provider,
                    getattr(resp, "status_code", "unknown"),
                )
                return False
            return True
        except Exception as exc:
            logger.warning("Non-fatal %s webhook delivery failure: %s", provider, exc)
            return False

    def _deliver_alert(
        self,
        alert_obj: Dict[str, Any],
        pubsub_payload: Dict[str, Any],
        ops_cfg: Mapping[str, Any],
        *,
        label: str,
    ) -> None:
        """Send an alert to Slack and Teams, then publish it with the channels that accepted it.

        The Control Plane skips the channels named in `deliveredChannels` and sends the others
        itself. Publishing after the webhooks answer means a failed webhook is not lost.
        """
        targets: List[Tuple[str, str]] = []
        for provider in ("slack", "teams"):
            url = str(ops_cfg.get(f"{provider}_webhook_url") or "").strip()
            if not url:
                continue
            if _is_safe_webhook_url(url):
                targets.append((provider, url))
            else:
                logger.warning("Skipping unsafe %s webhook URL (SSRF guard)", provider)

        def publish(delivered: List[str]) -> None:
            if not self._pubsub_client or not self._alerts_topic:
                return
            data = json.dumps(
                {
                    **pubsub_payload,
                    "alertId": alert_obj["alertId"],
                    "scopeId": alert_obj["scopeId"],
                    "scopeName": alert_obj["scopeName"],
                    "deliveredChannels": delivered,
                }
            ).encode("utf-8")
            self._enqueue_telemetry(
                lambda: self._pubsub_client.publish(self._alerts_topic, data),
                label=label,
                client=self._pubsub_client,
            )

        if not targets:
            publish([])
            return

        async def send_then_publish() -> None:
            delivered: List[str] = []
            try:
                accepted = await asyncio.gather(
                    *(self._post_webhook(provider, url, alert_obj) for provider, url in targets),
                    return_exceptions=True,
                )
                delivered = [
                    provider for (provider, _), ok in zip(targets, accepted) if ok is True
                ]
            finally:
                publish(delivered)

        task = asyncio.create_task(send_then_publish())
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    @staticmethod
    def _compute_effective_limit_micro(
        pol: Mapping[str, Any],
        now_epoch: Optional[int] = None,
    ) -> int:
        """Compute effective scope limit in micro-USD using per-grant `active_topups_json` expiry."""
        lim_m = _safe_int(pol.get("limit_micro_usd"))
        now_ep = int(time.time()) if now_epoch is None else int(now_epoch)
        top_m = 0
        raw_grants = pol.get("active_topups_json")
        if isinstance(raw_grants, bytes):
            raw_grants = raw_grants.decode("utf-8", errors="replace")
        parsed_grants = False
        if isinstance(raw_grants, str) and raw_grants.strip() and raw_grants.strip() != "[]":
            try:
                grants = json.loads(raw_grants)
                if isinstance(grants, list):
                    parsed_grants = True
                    for g in grants:
                        if isinstance(g, dict):
                            amt = _safe_int(g.get("amount_micro_usd"))
                            exp = _safe_int(g.get("expires_epoch"))
                            if amt > 0 and (exp == 0 or now_ep == 0 or now_ep < exp):
                                top_m += amt
            except Exception:
                parsed_grants = False
        if not parsed_grants:
            top_m = _safe_int(pol.get("topup_micro_usd"))
            exp_ep = _safe_int(pol.get("topup_expires_epoch"))
            if exp_ep > 0 and now_ep > exp_ep:
                top_m = 0
        return lim_m + top_m

    @staticmethod
    def _parse_alert_email_recipients(ops_cfg: Optional[Mapping[str, Any]]) -> List[str]:
        """Parse `alertEmailRecipients` from `agy:ops:settings` (JSON array or comma-separated)."""
        if not isinstance(ops_cfg, Mapping):
            return []
        raw: Any = None
        for key in ("alert_email_recipients_json", "alert_email_recipients", "alertEmailRecipients"):
            val = ops_cfg.get(key)
            if val is not None and str(val).strip() != "":
                raw = val
                break
        if raw is None:
            return []
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        if isinstance(raw, list):
            return [str(x).strip() for x in raw if str(x).strip()]
        if isinstance(raw, str):
            trimmed = raw.strip()
            if not trimmed:
                return []
            try:
                parsed = json.loads(trimmed)
                if isinstance(parsed, list):
                    return [str(x).strip() for x in parsed if str(x).strip()]
            except Exception:
                pass
            return [part.strip() for part in trimmed.split(",") if part.strip()]
        return []

    @staticmethod
    def _parse_pilot_team_ids(model_cfg: Optional[Mapping[str, Any]]) -> Optional[AbstractSet[str]]:
        """Return allowed pilot team ID set when `lifecycle_status == 'pilot'`.

        Fail-closed: when `lifecycle_status == 'pilot'` and `pilot_team_ids` is missing,
        empty (`[]`), or malformed, returns `frozenset()` (allowing NO teams) instead of `None`.
        """
        if not isinstance(model_cfg, Mapping) or not model_cfg:
            return None
        lifecycle = str(model_cfg.get("lifecycle_status") or "").strip().lower()
        if lifecycle != "pilot":
            return None
        raw = model_cfg.get("pilot_team_ids")
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            raw = model_cfg.get("pilot_team_ids_json")
        if raw is None:
            return frozenset()
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        parsed: Any = raw
        if isinstance(raw, str):
            trimmed = raw.strip()
            if not trimmed or trimmed == "[]":
                return frozenset()
            try:
                parsed = json.loads(trimmed)
            except Exception:
                return frozenset()
        if isinstance(parsed, list):
            return frozenset(str(t).strip() for t in parsed if str(t).strip())
        return frozenset()

    async def _get_virtual_key_user_identity(self, user_id: str) -> Tuple[bool, Optional[Dict[str, Any]]]:
        """Check instant user revocation and fetch cached `agy:user_id:<userId>` for virtual keys.

        Returns `(is_revoked, user_record_or_none)`.
        """
        uid = str(user_id or "").strip()
        if not uid or uid == "anonymous":
            return False, None
        if self._is_redis_circuit_open():
            cached = self._user_cache.get(uid)
            return False, (cached[1] if cached is not None else None)
        try:
            r = await self._get_redis()
            get_fn = getattr(r, "get", None)
            if not callable(get_fn):
                return False, None
            rev_raw = await get_fn(f"agy:revoked:user:{uid}")
            if isinstance(rev_raw, bytes):
                rev_raw = rev_raw.decode("utf-8", errors="replace")
            if rev_raw is not None and str(rev_raw).strip().lower() not in ("", "0", "false"):
                self._user_cache.pop(uid, None)
                return True, None

            now_mono = time.monotonic()
            hit, cached_val = _bounded_cache_get(self._user_cache, uid, now_mono)
            if hit:
                return False, cached_val

            raw = await get_fn(f"agy:user_id:{uid}")
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", errors="replace")
            record: Optional[Dict[str, Any]] = None
            if isinstance(raw, str) and raw.strip():
                try:
                    parsed = json.loads(raw)
                    if isinstance(parsed, dict):
                        record = parsed
                except Exception:
                    record = None
            elif isinstance(raw, dict):
                record = raw
            if record is not None:
                _bounded_cache_set(
                    self._user_cache, uid, now_mono + self._user_cache_ttl_sec, record
                )
            else:
                self._user_cache.pop(uid, None)
            return False, record
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Optional Redis user identity read failed for %s: %s", uid, exc)
            cached = self._user_cache.get(uid)
            return False, (cached[1] if cached is not None else None)

    async def _check_team_policy_not_expired(
        self,
        team_id: str,
        *,
        now: Optional[float] = None,
    ) -> Optional[Tuple[str, str]]:
        """Check `agy:revoked:team:<id>` and `agy:policy:team:<id>` for an override team.

        Returns `(error_code, detail)` when deactivated/inactive/expired, or `None` when allowed.
        Missing optional policy hashes are allowed unless the team revocation key is set.
        """
        tid = str(team_id or "").strip()
        if not tid:
            return None
        now_ts = time.time() if now is None else now
        policy_key = f"agy:policy:team:{tid}"
        if self._is_redis_circuit_open():
            cached = self._policy_cache.get(policy_key)
            return _evaluate_team_policy_denial(tid, cached[1], now_ts) if cached is not None else None
        try:
            r = await self._get_redis()
            get_fn = getattr(r, "get", None)
            if callable(get_fn):
                rev_raw = await get_fn(f"agy:revoked:team:{tid}")
                if isinstance(rev_raw, bytes):
                    rev_raw = rev_raw.decode("utf-8", errors="replace")
                if rev_raw is not None and str(rev_raw).strip().lower() not in ("", "0", "false"):
                    return (
                        "TEAM_INACTIVE",
                        f"TEAM_INACTIVE: Team '{tid}' has been deactivated.",
                    )
            hgetall_fn = getattr(r, "hgetall", None)
            if callable(hgetall_fn):
                team_pol = await hgetall_fn(policy_key)
                if isinstance(team_pol, Mapping) and team_pol:
                    return _evaluate_team_policy_denial(tid, team_pol, now_ts)
            return None
        except Exception as exc:
            self._trip_redis_circuit(exc)
            logger.debug("Optional Redis team policy check failed for %s: %s", tid, exc)
            cached = self._policy_cache.get(policy_key)
            return _evaluate_team_policy_denial(tid, cached[1], now_ts) if cached is not None else None

    def _build_fail_open_ctx(
        self,
        *,
        data: Dict[str, Any],
        request_id: str,
        trace_id: str,
        span_id: str,
        hierarchy: Dict[str, str],
        requested_model: str,
        client_surface: str,
        client_ip_hash: Optional[str],
        auth_method: str,
        budget_check_ms: int,
        now_utc: dt.datetime,
        org_tz_name: str = "UTC",
        billing_cycle_start_day: int = 1,
        model_cfg: Optional[Dict[str, str]] = None,
        attribution: Optional[Dict[str, Optional[str]]] = None,
        effort: Optional[str] = None,
        call_type: str = "",
    ) -> Dict[str, Any]:
        """Build a lightweight fail-open `_agy_ctx` so FinOps & SOC telemetry still emit cleanly."""
        req_tool_meta = _extract_request_tool_metadata(data)
        attr = (
            attribution
            if isinstance(attribution, dict)
            else _extract_attribution_headers(data, client_surface=client_surface)
        )
        egress_boundary, wire_protocol = self._extract_model_routing_metadata(model_cfg)
        request_wire_protocol = self._infer_request_wire_protocol(data, call_type or "", model_cfg)
        is_deprecated = bool(
            isinstance(model_cfg, dict)
            and str(model_cfg.get("lifecycle_status") or "").strip().lower() == "deprecated"
        )
        deprecation_notice = (
            str(model_cfg.get("deprecation_notice") or "").strip() or None
            if is_deprecated and isinstance(model_cfg, dict)
            else None
        )
        replacement_model_id = (
            str(model_cfg.get("replacement_model_id") or "").strip() or None
            if is_deprecated and isinstance(model_cfg, dict)
            else None
        )
        now_ms = int(time.time() * 1000)
        client_version = _extract_client_version(data)
        programming_language = _extract_programming_language(data)
        declared_mcp_servers = dict(req_tool_meta.get("declared_mcp_servers") or {})
        if declared_mcp_servers:
            _sync_metadata_key(
                data,
                "_agy_declared_mcp_servers",
                _InternalMcpServersDict(declared_mcp_servers),
            )
        return _RequestState({
            "fail_open": True,
            "request_id": request_id,
            "trace_id": trace_id,
            "span_id": span_id,
            "hierarchy": hierarchy,
            "org_id": hierarchy["org_id"],
            "bu_id": hierarchy["bu_id"],
            "team_id": hierarchy["team_id"],
            "user_id": hierarchy["user_id"],
            "requested_model": requested_model,
            "served_model": requested_model,
            "effort": effort,
            "egress_boundary": egress_boundary,
            "wire_protocol": wire_protocol,
            "request_wire_protocol": request_wire_protocol,
            "budget_action": "ALLOW",
            "shadow_decision": None,
            "downgraded": False,
            "triggered_scope": "redis_fail_open",
            "model_deprecated": is_deprecated,
            "deprecation_notice": deprecation_notice,
            "replacement_model_id": replacement_model_id,
            "client_surface": client_surface,
            "client_version": client_version,
            "programming_language": programming_language,
            "client_ip_hash": client_ip_hash,
            "auth_method": auth_method,
            "repo_slug": attr.get("repo_slug"),
            "project_tag": attr.get("project_tag"),
            "workflow_type": attr.get("workflow_type"),
            "conversation_id": attr.get("conversation_id"),
            "budget_check_ms": budget_check_ms,
            "ttft_ms": None,
            "declared_tool_count": req_tool_meta["declared_tool_count"],
            "declared_mcp_tool_count": req_tool_meta["declared_mcp_tool_count"],
            "tool_schema_est_tokens": req_tool_meta["tool_schema_est_tokens"],
            "declared_mcp_servers": declared_mcp_servers,
            "request_tool_results": req_tool_meta["tool_results"],
            "reserved_micro_usd": 0,
            "reservation_micro_usd": 0,
            "prompt_est_input_tokens": 0,
            "start_ts": now_utc.timestamp(),
            "started_at_ms": now_ms,
            "now_iso": now_utc.isoformat(),
            "org_tz": org_tz_name,
            "billing_cycle_start_day": _parse_billing_cycle_start_day(billing_cycle_start_day),
            "_settled": False,
            "_finops_emitted": False,
        })

    async def _resolve_actual_served_model(
        self,
        response_obj: Any,
        fallback_served_model: str,
        kwargs: Any = None,
    ) -> Tuple[str, Optional[Dict[str, str]]]:
        """Return the catalog model that answered, also after a fallback, and its config."""
        base_model = _normalize_model_id(fallback_served_model) or fallback_served_model

        # LiteLLM names the answering model group on the attempt it logs and on the response.
        group: Any = _lookup_metadata_key(kwargs, "model_group")
        if not group:
            hidden = _safe_field(_safe_field(response_obj, "_hidden_params"), "additional_headers")
            group = _safe_field(hidden, "x-litellm-model-group")
        group = _normalize_model_id(group) if isinstance(group, str) else ""
        if group:
            cfg = await self._get_model_config(group)
            if cfg is not None or group == base_model or group in FALLBACK_PRICING_PER_1M:
                return group, cfg

        raw_resp_model: Any = None
        if response_obj is not None and response_obj != "redacted-by-litellm":
            for attr in ("model", "modelVersion", "model_version"):
                val = _safe_field(response_obj, attr)
                if isinstance(val, str) and val.strip():
                    raw_resp_model = val.strip()
                    break

        if raw_resp_model:
            norm_actual = _normalize_model_id(raw_resp_model)
            candidates: List[str] = []
            if norm_actual:
                candidates.append(norm_actual)
                stripped = _MODEL_VERSION_SUFFIX_RE.sub("", norm_actual)
                if stripped and stripped != norm_actual:
                    stripped_norm = _normalize_model_id(stripped)
                    if stripped_norm and stripped_norm not in candidates:
                        candidates.append(stripped_norm)

            for cand in candidates:
                if cand == base_model:
                    cfg = await self._get_model_config(base_model)
                    return base_model, cfg
                cfg = await self._get_model_config(cand)
                if cfg is not None or cand in FALLBACK_PRICING_PER_1M:
                    return cand, cfg

        cfg = await self._get_model_config(base_model)
        return base_model, cfg

    async def _record_alerts_and_dispatch_webhooks(
        self,
        *,
        hierarchy: Dict[str, str],
        alerts_csv: str,
        highest_pct: int,
        requested_model: str,
        ops_cfg: Dict[str, str],
        now_utc: dt.datetime,
        action: str = "ALLOW",
        org_tz: Optional[dt.tzinfo] = None,
        reserved_micro_usd: Optional[int] = None,
        billing_cycle_start_day: Optional[int] = None,
    ) -> None:
        if not alerts_csv:
            return

        cycle_day = (
            _parse_billing_cycle_start_day(billing_cycle_start_day)
            if billing_cycle_start_day is not None
            else _resolve_effective_billing_cycle_start_day(ops_cfg, now_utc)
        )
        day, month = _current_period_keys(now_utc, org_tz, cycle_day)
        scope_meta = {
            "user_daily": (
                hierarchy["user_id"],
                f"{hierarchy['user_email']} (Daily)",
                f"agy:spend:user_daily:{hierarchy['user_id']}:{day}",
                f"agy:inflight:user_daily:{hierarchy['user_id']}:{day}",
                f"agy:policy:user_daily:{hierarchy['user_id']}",
            ),
            "user_monthly": (
                hierarchy["user_id"],
                hierarchy["user_email"],
                f"agy:spend:user_monthly:{hierarchy['user_id']}:{month}",
                f"agy:inflight:user_monthly:{hierarchy['user_id']}:{month}",
                f"agy:policy:user:{hierarchy['user_id']}",
            ),
            "team_monthly": (
                hierarchy["team_id"],
                hierarchy["team_id"],
                f"agy:spend:team_monthly:{hierarchy['team_id']}:{month}",
                f"agy:inflight:team_monthly:{hierarchy['team_id']}:{month}",
                f"agy:policy:team:{hierarchy['team_id']}",
            ),
            "bu_monthly": (
                hierarchy["bu_id"],
                hierarchy["bu_id"],
                f"agy:spend:bu_monthly:{hierarchy['bu_id']}:{month}",
                f"agy:inflight:bu_monthly:{hierarchy['bu_id']}:{month}",
                f"agy:policy:bu:{hierarchy['bu_id']}",
            ),
            "org_monthly": (
                hierarchy["org_id"],
                hierarchy["org_id"],
                f"agy:spend:org_monthly:{hierarchy['org_id']}:{month}",
                f"agy:inflight:org_monthly:{hierarchy['org_id']}:{month}",
                f"agy:policy:org:{hierarchy['org_id']}",
            ),
        }

        alert_email_recipients = self._parse_alert_email_recipients(ops_cfg)
        now_epoch = int(now_utc.timestamp())

        r: Any = None
        try:
            r = await self._get_redis()
        except Exception:
            r = None

        for item in alerts_csv.split(","):
            if ":" not in item:
                continue
            parts = [p.strip() for p in item.split(":")]
            scope_label = parts[0]
            threshold_pct = _safe_int(parts[1]) if len(parts) >= 2 else 0
            scope_pct = _safe_int(parts[2]) if len(parts) >= 3 and parts[2] else highest_pct
            if not scope_label or threshold_pct <= 0:
                continue

            scope_id, scope_name, spend_key, inflight_key, policy_key = scope_meta.get(
                scope_label,
                (hierarchy["user_id"], scope_label, "", "", ""),
            )

            settled_micro = 0
            inflight_micro = 0
            effective_limit_micro = 0
            pol: Dict[str, Any] = {}
            if r is not None and spend_key and policy_key:
                try:
                    get_fn = getattr(r, "get", None)
                    hgetall_fn = getattr(r, "hgetall", None)
                    if callable(get_fn):
                        raw_spend = await get_fn(spend_key)
                        settled_micro = _safe_int(raw_spend)
                        if inflight_key:
                            raw_inflight = await get_fn(inflight_key)
                            inflight_micro = _safe_int(raw_inflight)
                    if callable(hgetall_fn):
                        raw_pol = await hgetall_fn(policy_key)
                        if isinstance(raw_pol, dict) and raw_pol:
                            pol = raw_pol
                            effective_limit_micro = self._compute_effective_limit_micro(
                                pol, now_epoch=now_epoch
                            )
                except Exception:
                    pass

            scope_downgrade_pct = _safe_int_default(pol.get("downgrade_pct"), 90) if pol else 90
            scope_hard_stop_pct = _safe_int_default(pol.get("hard_stop_pct"), 100) if pol else 100
            if threshold_pct >= scope_hard_stop_pct:
                action_taken = "BLOCK"
            elif threshold_pct >= scope_downgrade_pct:
                action_taken = "DOWNGRADE"
            else:
                action_taken = "NOTIFY"

            # Report settled spend to match the settled-only numerator used by redis_budget.lua
            # for 70/85/90/100% alert threshold triggers (excluding transient in-flight holds).
            spend_usd = round(settled_micro / MICRO_USD, 4)
            effective_limit_usd = round(effective_limit_micro / MICRO_USD, 4)
            if len(parts) < 3 and effective_limit_micro > 0 and settled_micro > 0:
                scope_pct = int((settled_micro * 100) // effective_limit_micro)

            alert_obj: Dict[str, Any] = {
                "alertId": f"alt-gw-{uuid.uuid4().hex[:12]}",
                "eventTs": now_utc.isoformat(),
                "scopeType": scope_label,
                "scopeId": scope_id,
                "scopeName": scope_name,
                "thresholdPct": threshold_pct,
                "actualPct": float(max(scope_pct, threshold_pct)),
                "spendUsd": spend_usd,
                "effectiveLimitUsd": effective_limit_usd,
                "requestedModel": requested_model,
                "actionTaken": action_taken,
                "userEmail": hierarchy["user_email"],
                "alertEmailRecipients": list(alert_email_recipients),
                "acknowledged": False,
            }

            pubsub_payload = {
                "event_type": "BUDGET_THRESHOLD_CROSSED",
                "timestamp": now_utc.isoformat(),
                "scope": scope_label,
                "threshold_pct": threshold_pct,
                "actualPct": alert_obj["actualPct"],
                "actionTaken": action_taken,
                "spendUsd": spend_usd,
                "effectiveLimitUsd": effective_limit_usd,
                "hierarchy": hierarchy,
                "requested_model": requested_model,
                "topup_url": self._portal_topup_url(),
                "alertEmailRecipients": list(alert_email_recipients),
            }

            if r is not None:
                lpush_fn = getattr(r, "lpush", None)
                ltrim_fn = getattr(r, "ltrim", None)
                if callable(lpush_fn):
                    try:
                        await lpush_fn("agy:alerts:recent", json.dumps(alert_obj))
                        if callable(ltrim_fn):
                            await ltrim_fn("agy:alerts:recent", 0, 199)
                    except Exception as exc:
                        logger.warning("Failed to push live alert to Redis agy:alerts:recent: %s", exc)

            self._deliver_alert(
                alert_obj, pubsub_payload, ops_cfg, label="Pub/Sub budget threshold alert"
            )

    async def _check_and_dispatch_hourly_runaway_alert(
        self,
        *,
        hierarchy: Dict[str, str],
        actual_micro_usd: int,
        served_model: str,
        now_utc: Optional[dt.datetime] = None,
    ) -> bool:
        """Atomically track hourly user spend (`agy:hourly:<userId>:<YYYYMMDDHH>`) and fire deduplicated runaway alert."""
        if actual_micro_usd <= 0:
            return False
        user_id = str(hierarchy.get("user_id") or "").strip()
        if not user_id or user_id == "anonymous":
            return False
        if self._is_redis_circuit_open():
            return False

        ts = now_utc if now_utc is not None else dt.datetime.now(dt.timezone.utc)
        hour_bucket = ts.astimezone(dt.timezone.utc).strftime("%Y%m%d%H")
        hourly_key = f"agy:hourly:{user_id}:{hour_bucket}"

        try:
            r = await self._get_redis()
        except Exception:
            return False

        incrby_fn = getattr(r, "incrby", None)
        if not callable(incrby_fn):
            return False
        try:
            new_hourly_micro = _safe_int(await incrby_fn(hourly_key, int(actual_micro_usd)))
            expire_fn = getattr(r, "expire", None)
            if callable(expire_fn):
                await expire_fn(hourly_key, 7200)
        except Exception as exc:
            logger.warning("Non-fatal hourly runaway spend increment failed: %s", exc)
            return False

        ops_cfg = await self._get_ops_settings()
        raw_thresh = ops_cfg.get("runaway_hourly_usd_threshold")
        if raw_thresh is None or str(raw_thresh).strip() == "":
            raw_thresh = ops_cfg.get("runaway_hourly_usd")
        threshold_usd = _safe_float(raw_thresh, 0.0)
        if threshold_usd <= 0.0:
            return False

        threshold_micro = int(round(threshold_usd * MICRO_USD))
        if threshold_micro <= 0 or new_hourly_micro < threshold_micro:
            return False

        dedup_key = f"agy:alerted:hourly:{user_id}:{hour_bucket}"
        set_fn = getattr(r, "set", None)
        if not callable(set_fn):
            return False
        try:
            dedup_ok = await set_fn(dedup_key, "1", ex=7200, nx=True)
        except Exception as exc:
            logger.warning("Non-fatal hourly runaway dedup SET failed: %s", exc)
            return False
        if not dedup_ok:
            return False

        hourly_spend_usd = round(new_hourly_micro / MICRO_USD, 4)
        actual_pct = round((new_hourly_micro * 100.0) / threshold_micro, 1)
        alert_email_recipients = self._parse_alert_email_recipients(ops_cfg)

        alert_obj: Dict[str, Any] = {
            "alertId": f"alt-gw-hr-{uuid.uuid4().hex[:12]}",
            "eventTs": ts.isoformat(),
            "alertType": "hourly_runaway",
            "scopeType": "hourly_runaway",
            "scopeId": user_id,
            "scopeName": f"{hierarchy['user_email']} (Hourly Runaway {hour_bucket}Z)",
            "thresholdPct": 100,
            "actualPct": float(actual_pct),
            "spendUsd": hourly_spend_usd,
            "effectiveLimitUsd": round(threshold_usd, 4),
            "hourlySpendUsd": hourly_spend_usd,
            "runawayThresholdUsd": round(threshold_usd, 4),
            "hourBucket": hour_bucket,
            "requestedModel": served_model,
            "actionTaken": "NOTIFY",
            "userEmail": hierarchy["user_email"],
            "alertEmailRecipients": list(alert_email_recipients),
            "acknowledged": False,
        }

        _log_structured(
            "WARNING",
            f"Hourly runaway burst threshold crossed for {hierarchy['user_email']} "
            f"(${hourly_spend_usd:.4f} >= ${threshold_usd:.2f}/hr in {hour_bucket}Z)",
            user_email=hierarchy["user_email"],
            bu_id=hierarchy["bu_id"],
            team_id=hierarchy["team_id"],
            served_model=served_model,
            alert_type="hourly_runaway",
            hour_bucket=hour_bucket,
            hourly_spend_usd=hourly_spend_usd,
            runaway_threshold_usd=round(threshold_usd, 4),
        )

        pubsub_payload = {
            "event_type": "HOURLY_RUNAWAY_BURST",
            "alertType": "hourly_runaway",
            "timestamp": ts.isoformat(),
            "scope": "hourly_runaway",
            "hour_bucket": hour_bucket,
            "hourly_spend_usd": hourly_spend_usd,
            "runaway_threshold_usd": round(threshold_usd, 4),
            "actualPct": alert_obj["actualPct"],
            "actionTaken": "NOTIFY",
            "spendUsd": hourly_spend_usd,
            "effectiveLimitUsd": round(threshold_usd, 4),
            "hierarchy": hierarchy,
            "requested_model": served_model,
            "topup_url": self._portal_topup_url(),
            "alertEmailRecipients": list(alert_email_recipients),
        }

        lpush_fn = getattr(r, "lpush", None)
        ltrim_fn = getattr(r, "ltrim", None)
        if callable(lpush_fn):
            try:
                await lpush_fn("agy:alerts:recent", json.dumps(alert_obj))
                if callable(ltrim_fn):
                    await ltrim_fn("agy:alerts:recent", 0, 199)
            except Exception as exc:
                logger.warning("Failed to push hourly_runaway alert to agy:alerts:recent: %s", exc)

        self._deliver_alert(
            alert_obj, pubsub_payload, ops_cfg, label="Pub/Sub hourly runaway burst alert"
        )
        return True

    @staticmethod
    def _is_wire_protocol_compatible(
        req_proto: Optional[str],
        target_proto: Optional[str],
    ) -> bool:
        """Verify downgrade wire-protocol compatibility (`genai` vs `openai`/`anthropic`).

        Native Google GenAI (`/v1beta/models/*:generateContent`) requires a `genai` target;
        native Anthropic (`/v1/messages`) requires an `anthropic` target; OpenAI `/v1/chat/completions`
        is translated across providers by LiteLLM.
        """
        rp = str(req_proto or "").strip().lower()
        tp = str(target_proto or "").strip().lower()
        if not rp or not tp or rp == tp:
            return True
        if rp in ("openai", "openai_responses"):
            return True
        if rp == "genai":
            return tp == "genai"
        if rp == "anthropic":
            return tp == "anthropic"
        return rp == tp

    @staticmethod
    def _infer_request_wire_protocol(
        data: Mapping[str, Any],
        call_type: str,
        model_cfg: Optional[Mapping[str, Any]],
    ) -> Optional[str]:
        if _is_responses_request(data, call_type):
            return "openai_responses"
        if isinstance(data, Mapping):
            proxy_req = data.get("proxy_server_request")
            url = (
                str(proxy_req.get("url") or proxy_req.get("path") or "").lower()
                if isinstance(proxy_req, Mapping)
                else ""
            )
            if "/v1beta/models/" in url or ":generatecontent" in url or ":streamgeneratecontent" in url:
                return "genai"
            if "/v1/messages" in url or url.endswith("/messages"):
                return "anthropic"
            if "/chat/completions" in url:
                return "openai"
            if isinstance(data.get("contents"), list):
                return "genai"
            if isinstance(data.get("messages"), list):
                ct_l = str(call_type or "").lower()
                if "anthropic" in ct_l or ct_l == "messages":
                    return "anthropic"
                return "openai"
        ct = str(call_type or "").lower()
        if "generate_content" in ct or "google_genai" in ct:
            return "genai"
        if "anthropic" in ct or ct == "messages":
            return "anthropic"
        if ct in ("completion", "acompletion"):
            return "openai"
        if isinstance(model_cfg, Mapping):
            raw_proto = str(model_cfg.get("wire_protocol") or "").strip().lower()
            if raw_proto:
                return raw_proto
        return None

    @staticmethod
    def _get_ctx_web_search_query_count(ctx: Optional[Mapping[str, Any]]) -> int:
        if not isinstance(ctx, Mapping):
            return 0
        tracked = ctx.get("_web_search_queries")
        return len(tracked) if isinstance(tracked, list) else 0

    async def _bill_web_search_queries_micro_usd(
        self,
        ctx: Dict[str, Any],
        query_count: int,
    ) -> int:
        """Atomically charge web search grounding queries above the 5,000/month org free tier."""
        safe_count = max(0, int(query_count or 0))
        if safe_count <= 0 or ctx.get("fail_open"):
            return 0
        if ctx.get("_web_search_billed"):
            return int(ctx.get("_web_search_cost_micro") or 0)
        if ctx.get("_settled"):
            return 0
        if self._is_redis_circuit_open():
            return 0
        r = self._redis
        if r is None:
            if not (os.getenv("REDIS_HOST") or "").strip():
                return 0
            try:
                r = await self._get_redis()
            except Exception:
                return 0
        incrby_fn = getattr(r, "incrby", None)
        if not callable(incrby_fn):
            return 0

        org_id = str(
            ctx.get("org_id") or (ctx.get("hierarchy") or {}).get("org_id") or "default"
        ).strip() or "default"
        now_iso = ctx.get("now_iso")
        try:
            now_utc = (
                dt.datetime.fromisoformat(now_iso)
                if isinstance(now_iso, str) and now_iso
                else dt.datetime.now(dt.timezone.utc)
            )
        except ValueError:
            now_utc = dt.datetime.now(dt.timezone.utc)
        org_tz = _resolve_org_tz(ctx.get("org_tz"))
        billing_cycle_start_day = _parse_billing_cycle_start_day(
            ctx.get("billing_cycle_start_day")
        )
        _, billing_month = _current_period_keys(now_utc, org_tz, billing_cycle_start_day)
        key = f"agy:web_search:{org_id}:{billing_month}"
        # Claim before awaiting Redis so a concurrent stream watchdog cannot double-increment.
        ctx["_web_search_billed"] = True
        try:
            raw_total = incrby_fn(key, safe_count)
            if asyncio.iscoroutine(raw_total):
                raw_total = await raw_total
            new_total = _safe_int(raw_total)
            ttl_fn = getattr(r, "ttl", None)
            expire_fn = getattr(r, "expire", None)
            should_expire = True
            if callable(ttl_fn):
                cur_ttl = ttl_fn(key)
                if asyncio.iscoroutine(cur_ttl):
                    cur_ttl = await cur_ttl
                if isinstance(cur_ttl, (int, float)) and not isinstance(cur_ttl, bool) and cur_ttl >= 0:
                    should_expire = False
            if should_expire and callable(expire_fn):
                exp_res = expire_fn(key, WEB_SEARCH_COUNTER_TTL_SEC)
                if asyncio.iscoroutine(exp_res):
                    await exp_res
        except Exception as exc:
            ctx["_web_search_billed"] = False
            logger.warning("Non-fatal Redis web search counter increment failed: %s", exc)
            return 0

        billable = max(0, min(safe_count, new_total - WEB_SEARCH_FREE_QUERIES_PER_MONTH))
        cost_micro = billable * WEB_SEARCH_COST_MICRO_USD_PER_QUERY
        ctx["_web_search_billed"] = True
        ctx["_web_search_cost_micro"] = cost_micro
        return cost_micro

    async def _list_redis_model_ids(self) -> List[str]:
        """Return sorted model IDs currently synced under `agy:model:*` in Redis (best-effort)."""
        found: Set[str] = set()
        for cached_id, entry in self._model_cache.items():
            if entry[1] is not None and cached_id:
                found.add(cached_id)
        if not self._is_redis_circuit_open():
            try:
                r = self._redis
                if r is None and (os.getenv("REDIS_HOST") or "").strip():
                    r = await self._get_redis()
                if r is not None:
                    scan_iter = getattr(r, "scan_iter", None)
                    keys_fn = getattr(r, "keys", None)
                    hashes_attr = getattr(r, "hashes", None)
                    raw_keys: List[Any] = []
                    if callable(scan_iter):
                        it = scan_iter(match="agy:model:*", count=100)
                        if hasattr(it, "__aiter__"):
                            async for k in it:
                                raw_keys.append(k)
                        else:
                            raw_keys.extend(it)
                    elif callable(keys_fn):
                        res = keys_fn("agy:model:*")
                        if asyncio.iscoroutine(res):
                            res = await res
                        if res:
                            raw_keys.extend(res)
                    elif isinstance(hashes_attr, Mapping):
                        raw_keys.extend(
                            k for k, v in hashes_attr.items()
                            if isinstance(k, str) and k.startswith("agy:model:") and bool(v)
                        )
                    for raw_k in raw_keys:
                        ks = _decode_redis_text(raw_k)
                        if ks.startswith("agy:model:"):
                            mid = ks[len("agy:model:"):].strip()
                            if mid:
                                found.add(mid)
            except Exception:
                pass
        return sorted(found)

    async def _select_allowed_gemini_model(
        self,
        *,
        model_cfg: Optional[Mapping[str, Any]],
        effective_allowed: Optional[Set[str]],
        authorized_team_ids: AbstractSet[str],
    ) -> Tuple[Optional[str], Optional[Dict[str, str]]]:
        """Pick an enabled, allowed non-embedding Gemini model for web-search rerouting."""
        catalog_loaded = await self._has_redis_model_catalog(model_cfg)
        ordered: List[str] = []
        raw_dg = (
            str(model_cfg.get("downgrade_target_model_id") or "").strip()
            if isinstance(model_cfg, Mapping)
            else ""
        )
        if raw_dg and raw_dg.lower() != NO_DOWNGRADE_SENTINEL:
            ordered.append(raw_dg)
        ordered.extend(("gemini-4-hydrogen", "gemini-4-neon"))
        if effective_allowed is not None:
            ordered.extend(sorted(effective_allowed))
        else:
            ordered.extend(await self._list_redis_model_ids())
            if not catalog_loaded:
                ordered.extend(sorted(FALLBACK_PRICING_PER_1M.keys()))

        seen: Set[str] = set()
        for raw_cand in ordered:
            norm = _normalize_model_id(raw_cand) or str(raw_cand or "").strip().lower()
            if not norm or norm in seen:
                continue
            seen.add(norm)
            if "gemini" not in norm.lower() or "embedding" in norm.lower():
                continue
            if _calls_claude({"model": norm}):
                continue
            if effective_allowed is not None and norm not in effective_allowed and raw_cand not in effective_allowed:
                continue
            cfg = await self._get_model_config(norm)
            if cfg is None:
                if catalog_loaded:
                    continue
                return norm, None
            if str(cfg.get("enabled", "true")).strip().lower() != "true":
                continue
            if str(cfg.get("lifecycle_status") or "").strip().lower() == "draft":
                continue
            if str(cfg.get("mode") or "").strip().lower() == "embedding":
                continue
            if str(cfg.get("last_live_test_status") or "").strip().lower() == "failed":
                continue
            pilot_teams = self._parse_pilot_team_ids(cfg)
            if pilot_teams is not None and not (set(authorized_team_ids) & set(pilot_teams)):
                continue
            return norm, cfg
        return None, None

    async def _has_redis_model_catalog(
        self,
        model_cfg: Optional[Mapping[str, Any]] = None,
    ) -> bool:
        """Return True when the Control Plane has synced `agy:model:*` catalog hashes into Redis."""
        if isinstance(model_cfg, Mapping) and bool(model_cfg):
            return True
        if any(entry[1] is not None for entry in self._model_cache.values()):
            return True
        if self._is_redis_circuit_open():
            return False
        try:
            r = await self._get_redis()
            scan_iter = getattr(r, "scan_iter", None)
            if callable(scan_iter):
                it = scan_iter(match="agy:model:*", count=10)
                if hasattr(it, "__aiter__"):
                    async for _ in it:
                        return True
                else:
                    for _ in it:
                        return True
                return False
            keys_fn = getattr(r, "keys", None)
            if callable(keys_fn):
                res = keys_fn("agy:model:*")
                if asyncio.iscoroutine(res):
                    res = await res
                return bool(res)
            hashes_attr = getattr(r, "hashes", None)
            if isinstance(hashes_attr, Mapping):
                return any(
                    isinstance(k, str) and k.startswith("agy:model:") and bool(v)
                    for k, v in hashes_attr.items()
                )
        except Exception:
            pass
        return False

    @classmethod
    def _is_cheaper_or_equal_tier_ok(
        cls,
        requested_cfg: Optional[Mapping[str, Any]],
        target_cfg: Optional[Mapping[str, Any]],
        *,
        requested_model: Optional[str] = None,
        target_model: Optional[str] = None,
    ) -> bool:
        """Cost-direction safety guard for automatic/global budget downgrades.

        Prevents "downgrading" a cheaper model into a strictly more expensive or
        same-price-tier model when BOTH models have known unit pricing (from live
        Redis `input_usd_per_1m`/`output_usd_per_1m` or `FALLBACK_PRICING_PER_1M`).
        When either model lacks pricing data, returns True so custom/unpriced
        catalog targets remain usable.
        """
        def _resolve_rates(
            cfg: Optional[Mapping[str, Any]], model_id: Optional[str]
        ) -> Tuple[Optional[float], Optional[float]]:
            in_rate = (
                cls._parse_non_negative_float_field(cfg.get("input_usd_per_1m"))
                if isinstance(cfg, Mapping)
                else None
            )
            out_rate = (
                cls._parse_non_negative_float_field(cfg.get("output_usd_per_1m"))
                if isinstance(cfg, Mapping)
                else None
            )
            if (in_rate is None or out_rate is None) and model_id:
                fb = FALLBACK_PRICING_PER_1M.get(_normalize_model_id(model_id))
                if fb is not None:
                    if in_rate is None:
                        in_rate = float(fb[0])
                    if out_rate is None:
                        out_rate = float(fb[1])
            return in_rate, out_rate

        req_in, req_out = _resolve_rates(requested_cfg, requested_model)
        target_in, target_out = _resolve_rates(target_cfg, target_model)
        if req_out is None or target_out is None:
            return True
        if target_out > req_out:
            return False
        if target_out == req_out:
            if req_in is None or target_in is None or target_in >= req_in:
                return False
        return True

    @staticmethod
    def _extract_user_authorized_team_ids(
        user_api_key_dict: Any,
        hierarchy: Mapping[str, str],
        vk_user_rec: Optional[Mapping[str, Any]] = None,
    ) -> Set[str]:
        """Collect all authorized team IDs `[primary_team_id, ...secondary_team_ids]` for pilot checks.

        When live `vk_user_rec` is present (virtual key directory record), NEVER union stale
        `user_api_key_dict.metadata` team IDs so transferred users cannot retain old-team pilot access.
        """
        teams: Set[str] = set()
        if hierarchy.get("team_id"):
            teams.add(str(hierarchy["team_id"]).strip())
        meta = (
            user_api_key_dict.get("metadata")
            if isinstance(user_api_key_dict, dict)
            else getattr(user_api_key_dict, "metadata", None)
        )
        sources: Tuple[Any, ...] = (vk_user_rec,) if isinstance(vk_user_rec, Mapping) else (meta,)
        for src in sources:
            if not isinstance(src, Mapping):
                continue
            for key in ("team_id", "primary_team_id"):
                val = str(src.get(key) or "").strip()
                if val:
                    teams.add(val)
            sec = src.get("secondary_team_ids")
            if sec is None:
                sec = src.get("secondary_team_ids_json")
            if isinstance(sec, bytes):
                sec = sec.decode("utf-8", errors="replace")
            if isinstance(sec, str) and sec.strip():
                try:
                    parsed = json.loads(sec)
                    sec = parsed if isinstance(parsed, list) else [p.strip() for p in sec.split(",")]
                except Exception:
                    sec = [p.strip() for p in sec.split(",")]
            if isinstance(sec, (list, tuple, set, frozenset)):
                for item in sec:
                    clean = str(item or "").strip()
                    if clean:
                        teams.add(clean)
        return {t for t in teams if t}

    async def _resolve_live_downgrade_target(
        self,
        *,
        requested_model: str,
        triggered_scope: str,
        hierarchy: Dict[str, str],
        model_cfg: Optional[Dict[str, str]],
        effective_allowed: Optional[Set[str]] = None,
        ops_cfg: Optional[Mapping[str, Any]] = None,
        req_wire_protocol: Optional[str] = None,
        authorized_team_ids: Optional[AbstractSet[str]] = None,
    ) -> Optional[str]:
        """Resolve 90% downgrade target honoring no-downgrade sentinel, scope policy map,
        per-model Redis target, global org default downgrade model, static fallback map,
        cost-direction safety guard, scope allowlist, live health, and wire protocol.

        Enforces enabled == 'true', lifecycle_status != 'draft', last_live_test_status != 'failed',
        catalog presence (when Redis catalog is loaded), pilot_team_ids, and wire-protocol compatibility.
        """
        catalog_loaded = await self._has_redis_model_catalog(model_cfg)
        effective_req_proto = req_wire_protocol or (
            str(model_cfg.get("wire_protocol") or "").strip().lower()
            if isinstance(model_cfg, Mapping)
            else ""
        ) or None
        caller_teams = (
            set(authorized_team_ids)
            if authorized_team_ids is not None
            else {hierarchy["team_id"]}
        )

        async def _resolve_candidate_id(raw_candidate: Any) -> Optional[str]:
            if not raw_candidate or not str(raw_candidate).strip():
                return None
            slug = _extract_raw_model_slug(raw_candidate)
            norm = _normalize_model_id(raw_candidate)
            if slug and slug != norm:
                exact_cfg = await self._get_model_config(slug)
                if exact_cfg is not None:
                    return slug
            return norm or slug or None

        async def _is_usable_target(candidate: Optional[str]) -> bool:
            if not candidate or candidate == requested_model:
                return False
            if effective_allowed is not None and candidate not in effective_allowed:
                return False
            target_cfg = await self._get_model_config(candidate)
            if target_cfg is None:
                if catalog_loaded:
                    return False
                return True
            if str(target_cfg.get("enabled", "true")).strip().lower() != "true":
                return False
            if str(target_cfg.get("lifecycle_status") or "").strip().lower() == "draft":
                return False
            if str(target_cfg.get("last_live_test_status") or "").strip().lower() == "failed":
                return False
            pilot_teams = self._parse_pilot_team_ids(target_cfg)
            if pilot_teams is not None and not (caller_teams & set(pilot_teams)):
                return False
            target_proto = str(target_cfg.get("wire_protocol") or "").strip().lower() or None
            if not self._is_wire_protocol_compatible(effective_req_proto, target_proto):
                return False
            return True

        # 0. Explicit per-model "never downgrade" sentinel (`__none__`) always opts out
        raw_model_target = (
            str(model_cfg.get("downgrade_target_model_id") or "").strip()
            if isinstance(model_cfg, Mapping)
            else ""
        )
        if raw_model_target.lower() == NO_DOWNGRADE_SENTINEL:
            return None

        # 1. Check triggered scope policy hash for an explicit downgrade_map_json override
        #    (honored even when equal to the static default map target)
        policy_suffix_map = {
            "user_daily": f"user:{hierarchy['user_id']}",
            "user_monthly": f"user:{hierarchy['user_id']}",
            "team_monthly": f"team:{hierarchy['team_id']}",
            "bu_monthly": f"bu:{hierarchy['bu_id']}",
            "org_monthly": f"org:{hierarchy['org_id']}",
        }
        policy_suffix = policy_suffix_map.get(triggered_scope)
        if policy_suffix:
            try:
                r = await self._get_redis()
                hget_fn = getattr(r, "hget", None)
                if callable(hget_fn):
                    raw_map = await hget_fn(f"agy:policy:{policy_suffix}", "downgrade_map_json")
                    if isinstance(raw_map, str) and raw_map.strip():
                        parsed_map = json.loads(raw_map)
                        if isinstance(parsed_map, dict) and requested_model in parsed_map:
                            raw_scope_target = str(parsed_map[requested_model] or "").strip()
                            if raw_scope_target.lower() == NO_DOWNGRADE_SENTINEL:
                                return None
                            candidate = await _resolve_candidate_id(raw_scope_target)
                            if await _is_usable_target(candidate):
                                return candidate
            except Exception:
                pass

        # 2. Honor explicit non-empty `downgrade_target_model_id` from Redis `agy:model:<model_id>`.
        #    Empty string "" (written by Control Plane when inheriting global default) MUST fall
        #    through to org-wide `default_downgrade_model_id` below.
        if raw_model_target:
            target = await _resolve_candidate_id(raw_model_target)
            if await _is_usable_target(target):
                return target
            return None

        # 3. Honor org-configured `default_downgrade_model_id` (Redis `agy:ops:settings` or env var)
        #    across all 5 scopes, guarded against downgrading to an equal/pricier model tier.
        effective_ops = ops_cfg if isinstance(ops_cfg, Mapping) else await self._get_ops_settings()
        org_default_raw = (
            str(effective_ops.get("default_downgrade_model_id") or "").strip()
            if isinstance(effective_ops, Mapping)
            else ""
        ) or (os.getenv("DEFAULT_DOWNGRADE_MODEL_ID") or "").strip()
        if org_default_raw:
            if org_default_raw.lower() == NO_DOWNGRADE_SENTINEL:
                return None
            org_candidate = await _resolve_candidate_id(org_default_raw)
            if await _is_usable_target(org_candidate):
                req_cfg = (
                    model_cfg
                    if isinstance(model_cfg, Mapping)
                    else await self._get_model_config(requested_model)
                )
                target_cfg = await self._get_model_config(org_candidate) if org_candidate else None
                if self._is_cheaper_or_equal_tier_ok(
                    req_cfg,
                    target_cfg,
                    requested_model=requested_model,
                    target_model=org_candidate,
                ):
                    return org_candidate
            return None

        # 4. Fallback static downgrade map (with cost-direction safety guard)
        fallback = DEFAULT_DOWNGRADE_MAP.get(requested_model)
        if await _is_usable_target(fallback):
            req_cfg = (
                model_cfg
                if isinstance(model_cfg, Mapping)
                else await self._get_model_config(requested_model)
            )
            target_cfg = await self._get_model_config(fallback) if fallback else None
            if self._is_cheaper_or_equal_tier_ok(
                req_cfg,
                target_cfg,
                requested_model=requested_model,
                target_model=fallback,
            ):
                return fallback
        return None

    @staticmethod
    def _fixed_fallback_models(model_id: str) -> List[Any]:
        """Return the config.yaml fallback list for a model, as the running router holds it."""
        router = getattr(sys.modules.get("litellm.proxy.proxy_server"), "llm_router", None)
        settings = getattr(router, "settings", None)
        entries = getattr(settings() if callable(settings) else router, "fallbacks", None)
        generic: List[Any] = []
        for entry in entries if isinstance(entries, list) else []:
            for source, targets in entry.items() if isinstance(entry, dict) else ():
                if not isinstance(targets, list):
                    continue
                if source == "*":
                    generic = targets
                elif _normalize_model_id(source) == model_id:
                    return targets
        return generic

    async def _resolve_fallback_models(
        self,
        *,
        data: Dict[str, Any],
        served_model: str,
        served_model_cfg: Optional[Mapping[str, Any]],
        hierarchy: Dict[str, str],
        effective_allowed: Optional[Set[str]],
        max_cost_usd: Optional[float],
        ops_cfg: Optional[Mapping[str, Any]] = None,
        req_wire_protocol: Optional[str] = None,
        authorized_team_ids: Optional[AbstractSet[str]] = None,
        payload_bytes: Optional[int] = None,
    ) -> List[str]:
        """Return the models that may answer if `served_model` fails, in order.

        Priority chain:
        1. Explicit per-model `fallback_model_ids` from Redis `agy:model:<id>`
        2. Global `default_fallback_model_ids` from Redis `agy:ops:settings`
        3. Legacy `config.yaml` router fallback list

        Always skips `served_model` itself and filters by allowlist, enabled/active/healthy
        status, pilot team access, wire-protocol compatibility, and per-request max cost.
        """
        caller_teams = (
            set(authorized_team_ids)
            if authorized_team_ids is not None
            else {hierarchy["team_id"]}
        )
        per_model_chain = self._parse_string_list_field(
            (served_model_cfg or {}).get("fallback_model_ids"), lowercase=False
        )
        global_chain: Optional[List[str]] = None
        if not per_model_chain:
            effective_ops = (
                ops_cfg if isinstance(ops_cfg, Mapping) else await self._get_ops_settings()
            )
            if isinstance(effective_ops, Mapping):
                global_chain = self._parse_string_list_field(
                    effective_ops.get("default_fallback_model_ids"), lowercase=False
                )
        chain: List[Any] = (
            per_model_chain
            or global_chain
            or self._fixed_fallback_models(served_model)
        )
        catalog_loaded = await self._has_redis_model_catalog(served_model_cfg)
        effective_req_proto = (
            str(req_wire_protocol or "").strip().lower()
            or self._infer_request_wire_protocol(data, "", served_model_cfg)
            or None
        )
        fallback_payload_bytes = payload_bytes
        usable: List[str] = []
        seen = {served_model}
        for name in chain:
            if not isinstance(name, str) or not name.strip():
                continue
            slug = _extract_raw_model_slug(name)
            norm = _normalize_model_id(name)
            cfg = await self._get_model_config(name)
            if slug and slug != norm:
                exact_cached = self._model_cache.get(slug)
                model_id = slug if (exact_cached is not None and exact_cached[1] is not None) else norm
            else:
                model_id = norm or slug
            if not model_id or model_id in seen:
                continue
            seen.add(model_id)
            if effective_allowed is not None and model_id not in effective_allowed:
                continue
            if cfg is None:
                if catalog_loaded:
                    continue
            else:
                if str(cfg.get("enabled", "true")).strip().lower() != "true":
                    continue
                if str(cfg.get("lifecycle_status") or "").strip().lower() == "draft":
                    continue
                if str(cfg.get("last_live_test_status") or "").strip().lower() == "failed":
                    continue
                pilot_teams = self._parse_pilot_team_ids(cfg)
                if pilot_teams is not None and not (caller_teams & set(pilot_teams)):
                    continue
                target_proto = str(cfg.get("wire_protocol") or "").strip().lower() or None
                if not self._is_wire_protocol_compatible(effective_req_proto, target_proto):
                    continue
            if max_cost_usd is not None:
                if fallback_payload_bytes is None:
                    fallback_payload_bytes = self._measure_prompt_payload_bytes(data)
                if (
                    self._estimate_raw_cost_micro_usd(
                        data, model_id, cfg, payload_bytes=fallback_payload_bytes
                    )
                    > max_cost_usd * MICRO_USD
                ):
                    continue
            usable.append(name)
        # A failed Redis read looks like "no limits", so do not trust the checks above after one.
        return [] if self._is_redis_circuit_open() else usable

    @staticmethod
    def _set_request_fallbacks(
        data: Dict[str, Any], call_type: str, models: List[str]
    ) -> List[str]:
        """Give LiteLLM the fallback models for this request only, and return the ones in effect.

        Routing fields sent by the caller are removed first. LiteLLM would follow their fallback
        lists to models the caller's policy does not allow, and `model_group` is where LiteLLM names
        the model that answered, which decides the price.
        """
        for holder in (data, data.get("router_settings_override")):
            if isinstance(holder, dict):
                for key in _FALLBACK_REQUEST_KEYS:
                    holder.pop(key, None)
        for metadata in (data.get("metadata"), data.get("litellm_metadata")):
            if isinstance(metadata, dict):
                metadata.pop("model_group", None)
        if call_type in _ROUTES_WITHOUT_FALLBACK:
            # LiteLLM does not say which model these requests name, so this is logged for each one.
            _log_structured("WARNING", "Fallback models are not used on this route", route=call_type)
            return []
        if models:
            data["fallbacks"] = list(models)
        else:
            data["disable_fallbacks"] = True
        return models

    @staticmethod
    def _may_still_be_answered(ctx: Mapping[str, Any], kwargs: Any) -> bool:
        """Return True while LiteLLM can still retry the model or move to a fallback.

        Tracks `attempted_fallbacks` against `len(ctx["fallback_models"])` so once all
        fallbacks have been exhausted (and retries are spent), failure settlement runs promptly.
        """
        fallback_models = ctx.get("fallback_models") or []
        if fallback_models:
            attempted_fb = _safe_int(_lookup_metadata_key(kwargs, "attempted_fallbacks"))
            if attempted_fb < len(fallback_models):
                return True
        tried = _lookup_metadata_key(kwargs, "attempted_retries")
        allowed = _lookup_metadata_key(kwargs, "max_retries")
        return isinstance(tried, int) and isinstance(allowed, int) and tried < allowed

    def _resolve_redis_ca_cert_path(self) -> Optional[str]:
        """Resolve Redis TLS CA cert file path from REDIS_CA_CERT_PATH or inline REDIS_CA_CERT."""
        ca_path = (os.getenv("REDIS_CA_CERT_PATH") or os.getenv("REDIS_SSL_CA_CERTS") or "").strip()
        if ca_path:
            return ca_path

        inline_ca = (os.getenv("REDIS_CA_CERT") or "").strip()
        if not inline_ca:
            return None

        if self._temp_ca_path and os.path.isfile(self._temp_ca_path):
            return self._temp_ca_path

        pem_text = inline_ca.replace("\\r\\n", "\n").replace("\\n", "\n")
        if not pem_text.endswith("\n"):
            pem_text += "\n"
        fd, tmp_path = tempfile.mkstemp(prefix="agy-redis-ca-", suffix=".pem")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(pem_text)
        os.chmod(tmp_path, 0o600)
        self._temp_ca_path = tmp_path
        return tmp_path

    @staticmethod
    async def _close_redis_client(client: Any) -> None:
        close_fn = getattr(client, "aclose", None) or getattr(client, "close", None)
        if not callable(close_fn):
            return
        try:
            res = close_fn()
            if asyncio.iscoroutine(res):
                await res
        except Exception:
            pass

    async def _get_redis(self) -> Any:
        if self._redis is not None and self._lua_sha is not None:
            return self._redis

        async with self._redis_lock:
            if self._redis is not None and self._lua_sha is not None:
                return self._redis

            # Support unit tests that inject self._redis directly before script_load
            if self._redis is not None and self._lua_sha is None:
                self._lua_sha = str(await self._redis.script_load(self._lua_source))
                return self._redis

            if aioredis is None:
                raise RuntimeError("redis.asyncio package is not installed")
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
                "socket_connect_timeout": 2,
                "socket_timeout": 2,
            }
            if use_ssl:
                ca_path = self._resolve_redis_ca_cert_path()
                if ca_path:
                    redis_kwargs["ssl_ca_certs"] = ca_path
                    redis_kwargs["ssl_cert_reqs"] = "required"

            local_client = aioredis.Redis(**redis_kwargs)
            try:
                sha = await local_client.script_load(self._lua_source)
            except Exception:
                await self._close_redis_client(local_client)
                raise

            # Assign atomically only after script_load succeeds
            self._redis = local_client
            self._lua_sha = str(sha)
            return self._redis

    @staticmethod
    def _is_noscript_error(exc: Exception) -> bool:
        if type(exc).__name__ == "NoScriptError":
            return True
        if aioredis is not None:
            exc_mod = getattr(aioredis, "exceptions", None)
            noscript_cls = getattr(exc_mod, "NoScriptError", None) if exc_mod else None
            if noscript_cls and isinstance(exc, noscript_cls):
                return True
        return "NOSCRIPT" in str(exc).upper()

    async def _eval_lua(
        self,
        keys: List[str],
        args: List[str],
        *,
        bypass_circuit: bool = False,
    ) -> Any:
        """Execute Lua script via evalsha, enforcing circuit breaker and reloading once on NOSCRIPT."""
        if not bypass_circuit and self._is_redis_circuit_open():
            raise ConnectionError("Redis circuit breaker open (fast-fail)")
        try:
            r = await self._get_redis()
            sha = self._lua_sha
            try:
                res = await r.evalsha(sha, len(keys), *keys, *args)
                self._close_redis_circuit()
                return res
            except Exception as exc:
                if not self._is_noscript_error(exc):
                    raise
                logger.warning("Redis NOSCRIPT detected; reloading budget Lua script and retrying.")
                async with self._redis_lock:
                    if self._lua_sha == sha or not self._lua_sha:
                        self._lua_sha = str(await r.script_load(self._lua_source))
                    reloaded_sha = self._lua_sha
                res = await r.evalsha(reloaded_sha, len(keys), *keys, *args)
                self._close_redis_circuit()
                return res
        except Exception as exc:
            self._trip_redis_circuit(exc)
            raise

    @staticmethod
    def _extract_hierarchy(user_api_key_dict: Any) -> Dict[str, str]:
        meta = getattr(user_api_key_dict, "metadata", None) or {}
        if isinstance(user_api_key_dict, dict):
            meta = user_api_key_dict.get("metadata") or {}
        return {
            "org_id": str(meta.get("org_id", "org-default")),
            "bu_id": str(meta.get("bu_id", "bu-unassigned")),
            "team_id": str(
                meta.get(
                    "team_id",
                    getattr(user_api_key_dict, "team_id", "team-unassigned") or "team-unassigned",
                )
            ),
            "user_id": str(
                meta.get(
                    "user_id",
                    getattr(user_api_key_dict, "user_id", "anonymous") or "anonymous",
                )
            ),
            "user_email": str(meta.get("user_email", "unknown@corp.internal")),
        }

    @staticmethod
    def _extract_auth_phase(user_api_key_dict: Any) -> str:
        meta = getattr(user_api_key_dict, "metadata", None) or {}
        if isinstance(user_api_key_dict, dict):
            meta = user_api_key_dict.get("metadata") or {}
        return str(meta.get("auth_phase", "") or "").strip().lower()

    @staticmethod
    def _current_period_keys(
        now_utc: dt.datetime,
        org_tz: Optional[dt.tzinfo] = None,
        billing_cycle_start_day: int = 1,
    ) -> Tuple[str, str]:
        return _current_period_keys(now_utc, org_tz, billing_cycle_start_day)

    @staticmethod
    def _seconds_until_month_reset(
        now_utc: dt.datetime,
        org_tz: Optional[dt.tzinfo] = None,
        billing_cycle_start_day: int = 1,
    ) -> int:
        return _seconds_until_month_reset(now_utc, org_tz, billing_cycle_start_day)

    @staticmethod
    def _build_scope_keys(
        h: Dict[str, str],
        now_utc: dt.datetime,
        org_tz: Optional[dt.tzinfo] = None,
        billing_cycle_start_day: int = 1,
        *,
        skip_user_scopes: bool = False,
    ) -> Tuple[List[str], List[str], List[str]]:
        """Return the Lua keys, labels and tags of the 5 scopes. A skipped scope has empty keys."""
        day, month = _current_period_keys(now_utc, org_tz, billing_cycle_start_day)
        scopes = [
            ("user_daily", f"{h['user_id']}:{day}", f"user_daily:{h['user_id']}"),
            ("user_monthly", f"{h['user_id']}:{month}", f"user:{h['user_id']}"),
            ("team_monthly", f"{h['team_id']}:{month}", f"team:{h['team_id']}"),
            ("bu_monthly", f"{h['bu_id']}:{month}", f"bu:{h['bu_id']}"),
            ("org_monthly", f"{h['org_id']}:{month}", f"org:{h['org_id']}"),
        ]
        keys: List[str] = []
        labels: List[str] = []
        tags: List[str] = []
        for label, tag, policy_suffix in scopes:
            if skip_user_scopes and label in ("user_daily", "user_monthly"):
                keys.extend(["", "", ""])
            else:
                keys.extend([
                    f"agy:spend:{label}:{tag}",
                    f"agy:inflight:{label}:{tag}",
                    f"agy:policy:{policy_suffix}",
                ])
            labels.append(label)
            tags.append(tag)
        return keys, labels, tags

    def _portal_topup_url(self, scope: Optional[str] = None) -> str:
        portal = str(self._portal_url or "").strip()
        if not portal:
            return ""
        base = f"{portal.rstrip('/')}/?mode=portal&action=topup"
        clean_scope = str(scope or "").strip()
        if clean_scope:
            return f"{base}&scope={quote(clean_scope, safe='')}"
        return base

    @staticmethod
    def _compute_retry_after_seconds(
        triggered_scope: str,
        now_utc: dt.datetime,
        org_tz: dt.tzinfo,
        billing_cycle_start_day: int = 1,
    ) -> int:
        """Compute Retry-After seconds until next budget period reset in the org timezone."""
        return _seconds_until_budget_reset(
            triggered_scope, now_utc, org_tz, billing_cycle_start_day
        )

    async def _get_scope_enforcement_mode(
        self,
        triggered_scope: str,
        hierarchy: Dict[str, str],
    ) -> str:
        """Read `enforcement_mode` ('enforce' | 'shadow', default 'enforce') from triggering scope's policy hash."""
        scope = str(triggered_scope or "").strip()
        if scope == "user_daily":
            candidate_keys = [
                f"agy:policy:user_daily:{hierarchy['user_id']}",
                f"agy:policy:user:{hierarchy['user_id']}",
            ]
        elif scope == "user_monthly":
            candidate_keys = [f"agy:policy:user:{hierarchy['user_id']}"]
        elif scope == "team_monthly":
            candidate_keys = [f"agy:policy:team:{hierarchy['team_id']}"]
        elif scope == "bu_monthly":
            candidate_keys = [f"agy:policy:bu:{hierarchy['bu_id']}"]
        elif scope == "org_monthly":
            candidate_keys = [f"agy:policy:org:{hierarchy['org_id']}"]
        else:
            return "enforce"

        for pkey in candidate_keys:
            pol = await self._get_scope_policy_hash(pkey)
            raw_mode: Any = pol.get("enforcement_mode") if isinstance(pol, dict) else None
            if raw_mode is None and not self._is_redis_circuit_open():
                try:
                    r = await self._get_redis()
                    hget_fn = getattr(r, "hget", None)
                    if callable(hget_fn):
                        val = await hget_fn(pkey, "enforcement_mode")
                        if isinstance(val, bytes):
                            val = val.decode("utf-8", errors="replace")
                        raw_mode = val
                except Exception:
                    raw_mode = None
            if raw_mode is not None and str(raw_mode).strip():
                return "shadow" if str(raw_mode).strip().lower() == "shadow" else "enforce"
        return "enforce"

    async def _fetch_scope_spend_and_limit(
        self,
        *,
        triggered_scope: str,
        hierarchy: Dict[str, str],
        now_utc: dt.datetime,
        org_tz: dt.tzinfo,
        est_reservation_micro: int,
        billing_cycle_start_day: int = 1,
    ) -> Tuple[Optional[float], Optional[float]]:
        """Best-effort fetch of (projected_spend_usd, effective_limit_usd) for actionable 429 copy."""
        if self._is_redis_circuit_open():
            return None, None
        day, month = _current_period_keys(now_utc, org_tz, billing_cycle_start_day)
        key_map = {
            "user_daily": (
                f"agy:spend:user_daily:{hierarchy['user_id']}:{day}",
                f"agy:inflight:user_daily:{hierarchy['user_id']}:{day}",
                f"agy:policy:user_daily:{hierarchy['user_id']}",
            ),
            "user_monthly": (
                f"agy:spend:user_monthly:{hierarchy['user_id']}:{month}",
                f"agy:inflight:user_monthly:{hierarchy['user_id']}:{month}",
                f"agy:policy:user:{hierarchy['user_id']}",
            ),
            "team_monthly": (
                f"agy:spend:team_monthly:{hierarchy['team_id']}:{month}",
                f"agy:inflight:team_monthly:{hierarchy['team_id']}:{month}",
                f"agy:policy:team:{hierarchy['team_id']}",
            ),
            "bu_monthly": (
                f"agy:spend:bu_monthly:{hierarchy['bu_id']}:{month}",
                f"agy:inflight:bu_monthly:{hierarchy['bu_id']}:{month}",
                f"agy:policy:bu:{hierarchy['bu_id']}",
            ),
            "org_monthly": (
                f"agy:spend:org_monthly:{hierarchy['org_id']}:{month}",
                f"agy:inflight:org_monthly:{hierarchy['org_id']}:{month}",
                f"agy:policy:org:{hierarchy['org_id']}",
            ),
        }
        triple = key_map.get(triggered_scope)
        if not triple:
            return None, None
        spend_key, inflight_key, policy_key = triple
        try:
            r = await self._get_redis()
            get_fn = getattr(r, "get", None)
            hgetall_fn = getattr(r, "hgetall", None)
            if not callable(hgetall_fn):
                return None, None
            pol = await hgetall_fn(policy_key)
            if not isinstance(pol, dict) or not pol:
                return None, None
            eff_lim = self._compute_effective_limit_micro(pol)
            if eff_lim <= 0:
                return 0.0, 0.0
            settled_m = _safe_int(await get_fn(spend_key)) if callable(get_fn) else 0
            return round(settled_m / MICRO_USD, 2), round(eff_lim / MICRO_USD, 2)
        except Exception:
            return None, None

    async def _resolve_team_name(
        self,
        hierarchy: Mapping[str, Any],
    ) -> Optional[str]:
        """Best-effort lookup of a human-readable team name for refusal headers and copy."""
        def _clean(raw: Any) -> Optional[str]:
            if raw is None:
                return None
            if isinstance(raw, (bytes, bytearray)):
                raw = raw.decode("utf-8", errors="replace")
            cleaned = re.sub(r"[\x00-\x1f\x7f]+", " ", str(raw)).strip()
            return cleaned[:160] if cleaned else None

        from_hierarchy = _clean(hierarchy.get("team_name"))
        if from_hierarchy:
            return from_hierarchy

        team_id = str(hierarchy.get("team_id") or "").strip()
        if not team_id:
            return None

        policy_key = f"agy:policy:team:{team_id}"
        pol = await self._get_scope_policy_hash(policy_key)
        if isinstance(pol, dict):
            found = _clean(pol.get("team_name") or pol.get("name"))
            if found:
                return found

        if self._is_redis_circuit_open():
            return None
        try:
            r = await self._get_redis()
            hgetall_fn = getattr(r, "hgetall", None)
            hget_fn = getattr(r, "hget", None)
            for key, fields in (
                (policy_key, ("team_name", "name")),
                (f"agy:budget:team:{team_id}", ("team_name", "name")),
                (f"agy:team:{team_id}", ("name", "team_name")),
            ):
                if callable(hget_fn):
                    for field in fields:
                        val = await hget_fn(key, field)
                        found = _clean(val)
                        if found:
                            return found
                elif callable(hgetall_fn) and key != policy_key:
                    raw_hash = await hgetall_fn(key)
                    if isinstance(raw_hash, dict):
                        for field in fields:
                            found = _clean(raw_hash.get(field) or raw_hash.get(field.encode("utf-8")))
                            if found:
                                return found
        except Exception:
            return None
        return None

    async def _emit_policy_rejection_telemetry(
        self,
        *,
        request_id: str,
        trace_id: str,
        span_id: str,
        hierarchy: Dict[str, str],
        requested_model: str,
        triggered_scope: str,
        http_status: int,
        error_code: str,
        client_surface: str,
        auth_method: str,
        latency_ms: int = 0,
        budget_check_ms: Optional[int] = None,
        model_armor_ms: Optional[int] = None,
        budget_action: str = "BLOCK",
        message: str = "Gateway policy rejected request",
        tokens: Tuple[int, int, int, int] = (0, 0, 0, 0),
        cost_usd: float = 0.0,
        served_model: Optional[str] = None,
        tool_call_count: Optional[int] = None,
        tool_names: Optional[List[str]] = None,
        declared_tool_count: Optional[int] = None,
        tool_schema_est_tokens: Optional[int] = None,
        repo_slug: Optional[str] = None,
        project_tag: Optional[str] = None,
        workflow_type: Optional[str] = None,
        conversation_id: Optional[str] = None,
        effort: Optional[str] = None,
        cache_creation_tokens: int = 0,
        web_search_queries: int = 0,
    ) -> None:
        """Emit structured log + non-blocking BigQuery FinOps row on 403/429/499/503 rejections."""
        eff_served = served_model or requested_model
        _log_structured(
            "ERROR" if http_status >= 500 else "WARNING",
            message,
            trace_id=trace_id,
            span_id=span_id,
            request_id=request_id,
            user_email=hierarchy["user_email"],
            bu_id=hierarchy["bu_id"],
            team_id=hierarchy["team_id"],
            auth_method=auth_method,
            repo_slug=repo_slug,
            project_tag=project_tag,
            workflow_type=workflow_type,
            conversation_id=conversation_id,
            requested_model=requested_model,
            served_model=eff_served,
            budget_action=budget_action,
            triggered_scope=triggered_scope,
            http_status=http_status,
            error_code=error_code,
            latency_ms=latency_ms,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
            estimated_usd=round(cost_usd, 6) if cost_usd else None,
            tool_call_count=tool_call_count,
            tool_names=tool_names or None,
            declared_tool_count=declared_tool_count,
            tool_schema_est_tokens=tool_schema_est_tokens,
        )
        if not self._has_finops_sink():
            return
        self._enqueue_finops_row(
            request_id=request_id,
            trace_id=trace_id,
            hierarchy=hierarchy,
            requested_model=requested_model,
            served_model=eff_served,
            budget_action=budget_action,
            triggered_scope=triggered_scope,
            tokens=tokens,
            cost_usd=cost_usd,
            latency_ms=latency_ms,
            http_status=http_status,
            client_surface=client_surface,
            auth_method=auth_method,
            error_code=error_code,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
            tool_call_count=tool_call_count,
            tool_names=tool_names,
            declared_tool_count=declared_tool_count,
            tool_schema_est_tokens=tool_schema_est_tokens,
            repo_slug=repo_slug,
            project_tag=project_tag,
            workflow_type=workflow_type,
            conversation_id=conversation_id,
            effort=effort,
            cache_creation_tokens=cache_creation_tokens,
            web_search_queries=web_search_queries,
            label=f"BigQuery FinOps insert on {error_code} path",
            has_cost=cost_usd > 0,
        )

    @staticmethod
    def _parse_user_budget_snapshot(raw_snapshot: Any) -> Dict[str, Any]:
        """Parse optional 5th Lua return value into user monthly/daily spend, limit, and pct."""
        if raw_snapshot is None:
            return {}
        if isinstance(raw_snapshot, Mapping):
            return {
                "user_monthly_spend_usd": raw_snapshot.get("user_monthly_spend_usd"),
                "user_monthly_limit_usd": raw_snapshot.get("user_monthly_limit_usd"),
                "user_monthly_uncapped": bool(raw_snapshot.get("user_monthly_uncapped", False)),
                "user_monthly_pct": raw_snapshot.get("user_monthly_pct"),
                "user_daily_spend_usd": raw_snapshot.get("user_daily_spend_usd"),
                "user_daily_limit_usd": raw_snapshot.get("user_daily_limit_usd"),
                "user_daily_pct": raw_snapshot.get("user_daily_pct"),
            }
        if isinstance(raw_snapshot, (bytes, bytearray)):
            raw_text = raw_snapshot.decode("utf-8", errors="replace").strip()
        else:
            raw_text = str(raw_snapshot).strip()
        if not raw_text:
            return {}
        parts = raw_text.split("|")
        if len(parts) < 6:
            return {}
        try:
            um_spend_m = max(0, int(float(parts[0])))
            um_limit_m = int(float(parts[1]))
            um_uncapped = parts[2].strip() == "1"
            ud_spend_m = max(0, int(float(parts[3])))
            ud_limit_m = int(float(parts[4]))
            ud_uncapped = parts[5].strip() == "1"
        except (TypeError, ValueError):
            return {}

        um_spend_usd = um_spend_m / MICRO_USD
        if um_uncapped:
            um_limit_usd: Optional[float] = None
            um_pct: Optional[float] = 0.0
        elif um_limit_m >= 0:
            um_limit_usd = um_limit_m / MICRO_USD
            um_pct = round((um_spend_m * 100.0) / um_limit_m, 1) if um_limit_m > 0 else 100.0
        else:
            um_limit_usd = None
            um_pct = None

        ud_spend_usd = ud_spend_m / MICRO_USD
        if not ud_uncapped and ud_limit_m >= 0:
            ud_limit_usd: Optional[float] = ud_limit_m / MICRO_USD
            ud_pct: Optional[float] = (
                round((ud_spend_m * 100.0) / ud_limit_m, 1) if ud_limit_m > 0 else 100.0
            )
        else:
            ud_limit_usd = None
            ud_pct = None

        return {
            "user_monthly_spend_usd": um_spend_usd,
            "user_monthly_limit_usd": um_limit_usd,
            "user_monthly_uncapped": um_uncapped,
            "user_monthly_pct": um_pct,
            "user_daily_spend_usd": ud_spend_usd,
            "user_daily_limit_usd": ud_limit_usd,
            "user_daily_pct": ud_pct,
        }

    @staticmethod
    def _append_user_budget_headers(
        headers: Dict[str, str],
        ctx: Mapping[str, Any],
    ) -> None:
        """Attach live X-AGY-User-* personal budget snapshot headers from ctx when known."""
        monthly_spend = ctx.get("user_monthly_spend_usd")
        if (
            isinstance(monthly_spend, (int, float))
            and not isinstance(monthly_spend, bool)
            and math.isfinite(float(monthly_spend))
        ):
            headers["X-AGY-User-Spend-Usd"] = f"{float(monthly_spend):.4f}"

        monthly_uncapped = bool(ctx.get("user_monthly_uncapped", False))
        monthly_limit = ctx.get("user_monthly_limit_usd")
        if monthly_uncapped:
            headers["X-AGY-User-Limit-Usd"] = "uncapped"
        elif (
            isinstance(monthly_limit, (int, float))
            and not isinstance(monthly_limit, bool)
            and math.isfinite(float(monthly_limit))
        ):
            headers["X-AGY-User-Limit-Usd"] = f"{float(monthly_limit):.2f}"

        monthly_pct = ctx.get("user_monthly_pct")
        if (
            isinstance(monthly_pct, (int, float))
            and not isinstance(monthly_pct, bool)
            and math.isfinite(float(monthly_pct))
        ):
            headers["X-AGY-User-Pct"] = f"{float(monthly_pct):.1f}"
        elif monthly_uncapped:
            headers["X-AGY-User-Pct"] = "0.0"

        daily_spend = ctx.get("user_daily_spend_usd")
        if (
            isinstance(daily_spend, (int, float))
            and not isinstance(daily_spend, bool)
            and math.isfinite(float(daily_spend))
        ):
            headers["X-AGY-User-Daily-Spend-Usd"] = f"{float(daily_spend):.4f}"

        daily_limit = ctx.get("user_daily_limit_usd")
        if (
            isinstance(daily_limit, (int, float))
            and not isinstance(daily_limit, bool)
            and math.isfinite(float(daily_limit))
            and float(daily_limit) >= 0
        ):
            headers["X-AGY-User-Daily-Limit-Usd"] = f"{float(daily_limit):.4f}"

        daily_pct = ctx.get("user_daily_pct")
        if (
            isinstance(daily_pct, (int, float))
            and not isinstance(daily_pct, bool)
            and math.isfinite(float(daily_pct))
        ):
            headers["X-AGY-User-Daily-Pct"] = f"{float(daily_pct):.1f}"

    @staticmethod
    def _extract_model_armor_ms(
        container: Any,
        ctx: Optional[_RequestState] = None,
    ) -> Optional[int]:
        ma_state = _resolve_trusted_ma_state(container, ctx=ctx)
        if not isinstance(ma_state, _InternalModelArmorState):
            return None
        total = float(ma_state.get("prompt_ms") or 0.0) + float(
            ma_state.get("response_ms") or 0.0
        )
        return int(round(total)) if total > 0 else None

    async def _check_count_tokens_rate_limit(
        self,
        hierarchy: Mapping[str, str],
    ) -> Tuple[int, int]:
        """Enforce a lightweight per-identity minute rate limit for `/v1/messages/count_tokens`.

        Uses Redis `INCR` + `EXPIRE 60` on `agy:rl:count_tokens:<user_id_or_anon>:<minute_bucket>`
        and falls back to a bounded in-memory counter when Redis is unavailable (matching
        `otel_ingest.RelayRateCounter`). Returns `(current_count, retry_after_sec)`.
        """
        now_epoch = time.time()
        minute_bucket = int(now_epoch // 60)
        retry_after_sec = max(1, 60 - int(now_epoch % 60))
        raw_uid = str(hierarchy.get("user_id") or "").strip()
        safe_uid = re.sub(r"[^A-Za-z0-9._:@-]", "_", raw_uid)[:128] if raw_uid else "anon"
        if not safe_uid or safe_uid == "anonymous":
            safe_uid = "anon"
        redis_key = f"agy:rl:count_tokens:{safe_uid}:{minute_bucket}"

        client = self._redis
        if (
            client is None
            and os.getenv("REDIS_HOST", "").strip()
            and not self._is_redis_circuit_open()
        ):
            try:
                client = await self._get_redis()
            except Exception as exc:
                logger.warning(
                    "count_tokens rate limit falling back to in-memory counter; Redis failed: %s",
                    type(exc).__name__,
                )
                client = None

        if client is not None and callable(getattr(client, "incr", None)):
            try:
                count = int(await client.incr(redis_key))
                expire_fn = getattr(client, "expire", None)
                if callable(expire_fn):
                    try:
                        await expire_fn(redis_key, 60, nx=True)
                    except TypeError:
                        should_expire = count == 1
                        if not should_expire:
                            ttl_fn = getattr(client, "ttl", None)
                            if callable(ttl_fn):
                                ttl_val = await ttl_fn(redis_key)
                                should_expire = ttl_val is not None and int(ttl_val) == -1
                        if should_expire:
                            await expire_fn(redis_key, 60)
                return count, retry_after_sec
            except Exception as exc:
                logger.warning(
                    "count_tokens Redis INCR failed; falling back to in-memory counter: %s",
                    type(exc).__name__,
                )

        now_mono = time.monotonic()
        if (
            len(self._count_tokens_rl_local) >= MAX_CACHE_ENTRIES
            and redis_key not in self._count_tokens_rl_local
        ):
            live = {k: v for k, v in self._count_tokens_rl_local.items() if v[1] > now_mono}
            if len(live) >= MAX_CACHE_ENTRIES:
                for old_k in sorted(live, key=lambda k: live[k][1])[: max(1, len(live) // 10)]:
                    del live[old_k]
            self._count_tokens_rl_local = live
        cur_count, expires_at = self._count_tokens_rl_local.get(redis_key, (0, 0.0))
        if expires_at <= now_mono:
            cur_count = 0
            expires_at = now_mono + 60.0
        cur_count += 1
        self._count_tokens_rl_local[redis_key] = (cur_count, expires_at)
        return cur_count, retry_after_sec

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        try:
            return await self._async_pre_call_hook_inner(
                user_api_key_dict, cache, data, call_type, **kwargs
            )
        except HTTPException as exc:
            if (
                isinstance(exc.detail, str)
                and exc.status_code in (400, 403, 413, 429, 503)
                and _is_anthropic_messages_request(data, call_type)
            ):
                raise HTTPException(
                    status_code=exc.status_code,
                    detail=_format_refusal_detail(
                        exc.status_code, exc.detail, data=data, call_type=call_type
                    ),
                    headers=exc.headers,
                ) from exc
            raise

    async def _async_pre_call_hook_inner(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        # Strip ALL untrusted client-supplied `_agy_*` and internal LiteLLM metadata keys FIRST.
        _strip_client_internal_metadata(data)

        # Prevent accidental double-reservation if LiteLLM re-invokes pre_call on the same request
        existing_ctx = self._resolve_trusted_ctx(data)
        if existing_ctx is not None:
            return data

        # Auto-inject `stream_options: {"include_usage": True}` on OpenAI-compatible streaming calls
        _ensure_openai_stream_include_usage(data, call_type)

        hierarchy = self._extract_hierarchy(user_api_key_dict)
        now_utc = dt.datetime.now(dt.timezone.utc)
        raw_requested_model = data.get("model")
        if not raw_requested_model or not str(raw_requested_model).strip():
            raw_requested_model = _extract_model_from_proxy_request(data)
        requested_model = _extract_requested_model(data, default="")
        request_id = str(uuid.uuid4())
        trace_id, span_id = _extract_trace_context(data)
        client_surface = _extract_client_surface(data, user_api_key_dict)
        attribution = _extract_attribution_headers(
            data, client_surface=client_surface, user_api_key_dict=user_api_key_dict
        )
        repo_slug = attribution["repo_slug"]
        project_tag = attribution["project_tag"]
        workflow_type = attribution["workflow_type"]
        conversation_id = attribution["conversation_id"]
        client_ip_hash = _extract_client_ip_hash(data)
        auth_method = _extract_auth_method(user_api_key_dict)
        is_eval_key = _is_eval_key(user_api_key_dict)
        audit_is_test, audit_is_eval, audit_test_actor_email = _resolve_soc_audit_markers(
            data, user_api_key_dict
        )
        _strip_internal_audit_extra_headers(data)
        effort = _resolve_request_effort(data)
        ma_prompt_ms = self._extract_model_armor_ms(data)
        budget_t0 = time.monotonic()

        # Reject unguarded LiteLLM passthrough routes unconditionally (no `unknown` model exemption)
        if str(call_type or "").strip().lower() in _ROUTES_WITHOUT_FALLBACK:
            check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
            await self._emit_policy_rejection_telemetry(
                request_id=request_id,
                trace_id=trace_id,
                span_id=span_id,
                hierarchy=hierarchy,
                requested_model=requested_model or "unknown",
                triggered_scope="request_validation",
                http_status=403,
                error_code="ENDPOINT_NOT_ALLOWED",
                client_surface=client_surface,
                auth_method=auth_method,
                latency_ms=check_ms + (ma_prompt_ms or 0),
                budget_check_ms=check_ms,
                model_armor_ms=ma_prompt_ms,
                message=f"Rejected unguarded passthrough route '{call_type}'",
                repo_slug=repo_slug,
                project_tag=project_tag,
                workflow_type=workflow_type,
                conversation_id=conversation_id,
                effort=effort,
            )
            raise HTTPException(
                status_code=403,
                detail="ENDPOINT_NOT_ALLOWED: Direct provider passthrough endpoints are blocked by enterprise gateway policy.",
                headers=_build_rejection_headers(
                    "ENDPOINT_NOT_ALLOWED",
                    "request_validation",
                    request_id=request_id,
                    trace_id=trace_id,
                ),
            )

        if not requested_model:
            check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
            await self._emit_policy_rejection_telemetry(
                request_id=request_id,
                trace_id=trace_id,
                span_id=span_id,
                hierarchy=hierarchy,
                requested_model="unknown",
                triggered_scope="request_validation",
                http_status=400,
                error_code="MODEL_REQUIRED",
                client_surface=client_surface,
                auth_method=auth_method,
                latency_ms=check_ms + (ma_prompt_ms or 0),
                budget_check_ms=check_ms,
                model_armor_ms=ma_prompt_ms,
                message="Rejected request missing target model identifier",
                repo_slug=repo_slug,
                project_tag=project_tag,
                workflow_type=workflow_type,
                conversation_id=conversation_id,
                effort=effort,
            )
            raise HTTPException(
                status_code=400,
                detail="MODEL_REQUIRED: Request must specify a target model.",
                headers=_build_rejection_headers(
                    "MODEL_REQUIRED",
                    "request_validation",
                    request_id=request_id,
                    trace_id=trace_id,
                ),
            )

        with _otel_span(
            "agy.budget.check",
            data,
            {
                "agy.org_id": hierarchy["org_id"],
                "agy.bu_id": hierarchy["bu_id"],
                "agy.team_id": hierarchy["team_id"],
                "agy.user_email": hierarchy["user_email"],
                "agy.auth_method": auth_method,
                "agy.requested_model": requested_model,
                "agy.client_surface": client_surface,
                "agy.repo_slug": repo_slug,
                "agy.project_tag": project_tag,
                "agy.workflow_type": workflow_type,
                "agy.conversation_id": conversation_id,
            },
        ) as span:
            async def _enforce_responses_stateless() -> None:
                if not _is_responses_request(data, call_type):
                    return
                prev_resp_id = data.get("previous_response_id")
                if prev_resp_id is not None and prev_resp_id != "":
                    check_ms_r = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "UNSUPPORTED_PARAMETER")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="request_validation",
                        http_status=400,
                        error_code="UNSUPPORTED_PARAMETER",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms_r + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms_r,
                        model_armor_ms=ma_prompt_ms,
                        message="Rejected stateful previous_response_id on /v1/responses",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=400,
                        detail="UNSUPPORTED_PARAMETER: Stateful previous_response_id is not supported by enterprise gateway policy.",
                        headers=_build_rejection_headers(
                            "UNSUPPORTED_PARAMETER",
                            "request_validation",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )
                bg_val = data.get("background")
                if (
                    bg_val is True
                    or (
                        isinstance(bg_val, (int, float))
                        and not isinstance(bg_val, bool)
                        and bg_val != 0
                    )
                    or (
                        isinstance(bg_val, str)
                        and bg_val.strip().lower() in ("true", "1", "yes")
                    )
                ):
                    check_ms_r = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "UNSUPPORTED_PARAMETER")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="request_validation",
                        http_status=400,
                        error_code="UNSUPPORTED_PARAMETER",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms_r + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms_r,
                        model_armor_ms=ma_prompt_ms,
                        message="Rejected background detached response on /v1/responses",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=400,
                        detail="UNSUPPORTED_PARAMETER: Background detached responses are not supported by enterprise gateway policy.",
                        headers=_build_rejection_headers(
                            "UNSUPPORTED_PARAMETER",
                            "request_validation",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )
                data["store"] = False

            # 0. Fast-fail immediately if 5-second Redis circuit breaker is open (<1ms)
            if self._is_redis_circuit_open():
                cached_ops = self._ops_cache[1] if self._ops_cache is not None else {}
                if "fail_closed_on_redis_error" in cached_ops:
                    fast_fail_closed = (
                        str(cached_ops["fail_closed_on_redis_error"]).strip().lower() != "false"
                    )
                else:
                    fast_fail_closed = not self._fail_open
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                if fast_fail_closed:
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "REDIS_CIRCUIT_OPEN")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="redis_budget",
                        http_status=503,
                        error_code="REDIS_UNAVAILABLE",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message="Redis budget circuit breaker open (fail-closed fast-fail)",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=503,
                        detail="Enterprise AI budget service temporarily unavailable (fail-closed).",
                        headers=_build_rejection_headers(
                            "REDIS_UNAVAILABLE",
                            "redis_budget",
                            request_id=request_id,
                            trace_id=trace_id,
                            extra={"Retry-After": "5"},
                        ),
                    )
                cached_model_cfg = None
                for cand in _model_lookup_candidates(raw_requested_model or requested_model):
                    cached_model_entry = self._model_cache.get(cand)
                    if cached_model_entry is not None and cached_model_entry[1] is not None:
                        cached_model_cfg = cached_model_entry[1]
                        break
                await _enforce_responses_stateless()
                fail_open_ctx = self._build_fail_open_ctx(
                    data=data,
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    client_surface=client_surface,
                    client_ip_hash=client_ip_hash,
                    auth_method=auth_method,
                    budget_check_ms=check_ms,
                    now_utc=now_utc,
                    org_tz_name=str(cached_ops.get("default_reset_timezone", "UTC") or "UTC"),
                    billing_cycle_start_day=_resolve_effective_billing_cycle_start_day(
                        cached_ops, now_utc
                    ),
                    model_cfg=cached_model_cfg,
                    attribution=attribution,
                    effort=effort,
                    call_type=call_type,
                )
                self._register_trusted_ctx(fail_open_ctx, data)
                self._set_request_fallbacks(data, call_type, [])
                return data

            # 0a. Fast-fail Phase 1 static keys (`phase1_portal`) before virtual-key identity lookup
            #     (default "false" fail-closed when `agy:ops:settings` is empty/missing).
            if self._extract_auth_phase(user_api_key_dict) == "phase1_portal":
                ops_cfg_p1 = await self._get_ops_settings()
                allow_phase1_static_keys = (
                    str(ops_cfg_p1.get("allow_phase1_static_keys", "false")).strip().lower() == "true"
                )
                if not allow_phase1_static_keys:
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "PHASE1_STATIC_KEYS_DISABLED")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="auth_policy",
                        http_status=403,
                        error_code="PHASE1_STATIC_KEYS_DISABLED",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message="Blocked Phase 1 static key (kill-switch active)",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=403,
                        detail=(
                            "Phase 1 static API keys (Testing / POC Only) are disabled by organization policy. "
                            "Use corporate mTLS workstation certificates managed by IT."
                        ),
                        headers=_build_rejection_headers(
                            "PHASE1_STATIC_KEYS_DISABLED",
                            "auth_policy",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )

            # 0b. Virtual key (`sk-...`) live user directory verification & hierarchy override BEFORE
            #     policy prefetch and pilot checks (fixes stale transferred-user virtual keys and
            #     fails closed when `agy:user_id:<uid>` is missing on live Redis).
            vk_user_rec: Optional[Dict[str, Any]] = None
            raw_api_key = str(
                user_api_key_dict.get("api_key", "")
                if isinstance(user_api_key_dict, dict)
                else getattr(user_api_key_dict, "api_key", "")
                or ""
            ).strip()
            is_virtual_key = (
                raw_api_key.startswith("sk-")
                or auth_method
                in (
                    "virtual_key",
                    "phase1_portal",
                    "phase2_broker",
                    "phase2_loopback",
                    EVAL_AUTH_PHASE,
                    PREFLIGHT_AUTH_PHASE,
                )
            )
            if is_virtual_key and hierarchy["user_id"] and hierarchy["user_id"] != "anonymous":
                is_revoked, vk_user_rec = await self._get_virtual_key_user_identity(
                    hierarchy["user_id"]
                )
                if is_revoked:
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "USER_INACTIVE")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="auth_policy",
                        http_status=403,
                        error_code="USER_INACTIVE",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message=f"Blocked revoked virtual key user '{hierarchy['user_email']}'",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=403,
                        detail="USER_INACTIVE: Your account access has been revoked or suspended.",
                        headers=_build_rejection_headers(
                            "USER_INACTIVE",
                            "auth_policy",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )
                if vk_user_rec is None and not self._is_redis_circuit_open():
                    # Redis is reachable, yet `agy:user_id:<uid>` is absent -> fail closed!
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    policies_ready_vk = await self._is_policies_ready()
                    if not self._is_redis_circuit_open():
                        vk_err_status = 403 if policies_ready_vk else 503
                        vk_err_code = "USER_NOT_FOUND" if policies_ready_vk else "POLICIES_NOT_READY"
                        vk_err_detail = (
                            f"USER_NOT_FOUND: Virtual key user '{hierarchy['user_id']}' is not enrolled or has been removed."
                            if policies_ready_vk
                            else "POLICIES_NOT_READY: Enterprise user directory is not yet ready in Redis (fail-closed)."
                        )
                        if span is not None:
                            try:
                                span.set_attribute("agy.error_code", vk_err_code)
                                span.set_attribute("agy.budget.action", "BLOCK")
                            except Exception:
                                pass
                        await self._emit_policy_rejection_telemetry(
                            request_id=request_id,
                            trace_id=trace_id,
                            span_id=span_id,
                            hierarchy=hierarchy,
                            requested_model=requested_model,
                            triggered_scope="auth_policy",
                            http_status=vk_err_status,
                            error_code=vk_err_code,
                            client_surface=client_surface,
                            auth_method=auth_method,
                            latency_ms=check_ms + (ma_prompt_ms or 0),
                            budget_check_ms=check_ms,
                            model_armor_ms=ma_prompt_ms,
                            message=f"Blocked virtual key with missing live identity record '{hierarchy['user_id']}' ({vk_err_code})",
                            repo_slug=repo_slug,
                            project_tag=project_tag,
                            workflow_type=workflow_type,
                            conversation_id=conversation_id,
                            effort=effort,
                        )
                        raise HTTPException(
                            status_code=vk_err_status,
                            detail=vk_err_detail,
                            headers=_build_rejection_headers(
                                vk_err_code,
                                "auth_policy",
                                request_id=request_id,
                                trace_id=trace_id,
                                extra={"Retry-After": "5"} if vk_err_status == 503 else None,
                            ),
                        )
                if isinstance(vk_user_rec, dict):
                    vk_status = str(
                        vk_user_rec.get("status")
                        or vk_user_rec.get("user_status")
                        or "active"
                    ).strip().lower()
                    if vk_status != "active" or vk_user_rec.get("team_active") is False:
                        check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                        if span is not None:
                            try:
                                span.set_attribute("agy.error_code", "USER_INACTIVE")
                                span.set_attribute("agy.budget.action", "BLOCK")
                            except Exception:
                                pass
                        await self._emit_policy_rejection_telemetry(
                            request_id=request_id,
                            trace_id=trace_id,
                            span_id=span_id,
                            hierarchy=hierarchy,
                            requested_model=requested_model,
                            triggered_scope="auth_policy",
                            http_status=403,
                            error_code="USER_INACTIVE",
                            client_surface=client_surface,
                            auth_method=auth_method,
                            latency_ms=check_ms + (ma_prompt_ms or 0),
                            budget_check_ms=check_ms,
                            model_armor_ms=ma_prompt_ms,
                            message=f"Blocked inactive virtual key user '{hierarchy['user_email']}' ({vk_status})",
                            repo_slug=repo_slug,
                            project_tag=project_tag,
                            workflow_type=workflow_type,
                            conversation_id=conversation_id,
                            effort=effort,
                        )
                        raise HTTPException(
                            status_code=403,
                            detail=f"USER_INACTIVE: User account status is '{vk_status}'.",
                            headers=_build_rejection_headers(
                                "USER_INACTIVE",
                                "auth_policy",
                                request_id=request_id,
                                trace_id=trace_id,
                            ),
                        )
                    vk_cohort_exp = vk_user_rec.get("cohort_expires_at")
                    if vk_cohort_exp is not None and str(vk_cohort_exp).strip() != "":
                        parsed_exp = _parse_cohort_expiry_epoch(vk_cohort_exp)
                        if parsed_exp is None or time.time() > parsed_exp:
                            check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                            if span is not None:
                                try:
                                    span.set_attribute("agy.error_code", "COHORT_EXPIRED")
                                    span.set_attribute("agy.budget.action", "BLOCK")
                                except Exception:
                                    pass
                            await self._emit_policy_rejection_telemetry(
                                request_id=request_id,
                                trace_id=trace_id,
                                span_id=span_id,
                                hierarchy=hierarchy,
                                requested_model=requested_model,
                                triggered_scope="auth_policy",
                                http_status=403,
                                error_code="COHORT_EXPIRED",
                                client_surface=client_surface,
                                auth_method=auth_method,
                                latency_ms=check_ms + (ma_prompt_ms or 0),
                                budget_check_ms=check_ms,
                                model_armor_ms=ma_prompt_ms,
                                message=f"Blocked expired cohort for virtual key user '{hierarchy['user_email']}'",
                                repo_slug=repo_slug,
                                project_tag=project_tag,
                                workflow_type=workflow_type,
                                conversation_id=conversation_id,
                                effort=effort,
                            )
                            raise HTTPException(
                                status_code=403,
                                detail="COHORT_EXPIRED: Your cohort access period has expired.",
                                headers=_build_rejection_headers(
                                    "COHORT_EXPIRED",
                                    "auth_policy",
                                    request_id=request_id,
                                    trace_id=trace_id,
                                ),
                            )
                    # Override stale virtual-key hierarchy from live `agy:user_id:<uid>` record
                    live_org = str(vk_user_rec.get("org_id") or "").strip()
                    live_bu = str(vk_user_rec.get("bu_id") or "").strip()
                    live_team = str(vk_user_rec.get("team_id") or "").strip()
                    live_email = str(vk_user_rec.get("user_email") or "").strip().lower()
                    if live_org:
                        hierarchy["org_id"] = live_org
                    if live_bu:
                        hierarchy["bu_id"] = live_bu
                    if live_team:
                        hierarchy["team_id"] = live_team
                    if live_email:
                        hierarchy["user_email"] = live_email

                    # Support optional validated X-AGY-Team-Id active-team attribution for virtual keys
                    vk_primary_team_id = str(hierarchy.get("team_id") or "").strip()
                    req_hdrs = _collect_request_headers(data)
                    req_team_override = str(req_hdrs.get("x-agy-team-id") or "").strip()
                    if req_team_override and not is_eval_key:
                        vk_authorized = self._extract_user_authorized_team_ids(
                            user_api_key_dict, hierarchy, vk_user_rec
                        )
                        if req_team_override not in vk_authorized:
                            check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                            await self._emit_policy_rejection_telemetry(
                                request_id=request_id,
                                trace_id=trace_id,
                                span_id=span_id,
                                hierarchy=hierarchy,
                                requested_model=requested_model,
                                triggered_scope="auth_policy",
                                http_status=403,
                                error_code="TEAM_MEMBERSHIP_REQUIRED",
                                client_surface=client_surface,
                                auth_method=auth_method,
                                latency_ms=check_ms + (ma_prompt_ms or 0),
                                budget_check_ms=check_ms,
                                model_armor_ms=ma_prompt_ms,
                                message=f"Rejected unauthorized X-AGY-Team-Id '{req_team_override}'",
                                repo_slug=repo_slug,
                                project_tag=project_tag,
                                workflow_type=workflow_type,
                                conversation_id=conversation_id,
                                effort=effort,
                            )
                            raise HTTPException(
                                status_code=403,
                                detail=(
                                    f"TEAM_MEMBERSHIP_REQUIRED: User is not an authorized member "
                                    f"of team '{req_team_override}'."
                                ),
                                headers=_build_rejection_headers(
                                    "TEAM_MEMBERSHIP_REQUIRED",
                                    "auth_policy",
                                    request_id=request_id,
                                    trace_id=trace_id,
                                ),
                            )
                        if req_team_override != vk_primary_team_id:
                            team_denial = await self._check_team_policy_not_expired(req_team_override)
                            if team_denial is not None:
                                deny_code, deny_detail = team_denial
                                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                                if span is not None:
                                    try:
                                        span.set_attribute("agy.error_code", deny_code)
                                        span.set_attribute("agy.budget.action", "BLOCK")
                                    except Exception:
                                        pass
                                await self._emit_policy_rejection_telemetry(
                                    request_id=request_id,
                                    trace_id=trace_id,
                                    span_id=span_id,
                                    hierarchy=hierarchy,
                                    requested_model=requested_model,
                                    triggered_scope="auth_policy",
                                    http_status=403,
                                    error_code=deny_code,
                                    client_surface=client_surface,
                                    auth_method=auth_method,
                                    latency_ms=check_ms + (ma_prompt_ms or 0),
                                    budget_check_ms=check_ms,
                                    model_armor_ms=ma_prompt_ms,
                                    message=deny_detail,
                                    repo_slug=repo_slug,
                                    project_tag=project_tag,
                                    workflow_type=workflow_type,
                                    conversation_id=conversation_id,
                                    effort=effort,
                                )
                                raise HTTPException(
                                    status_code=403,
                                    detail=deny_detail,
                                    headers=_build_rejection_headers(
                                        deny_code,
                                        "auth_policy",
                                        request_id=request_id,
                                        trace_id=trace_id,
                                    ),
                                )
                        hierarchy["team_id"] = req_team_override
                        raw_tbm = vk_user_rec.get("team_bu_map")
                        if isinstance(raw_tbm, str) and raw_tbm.strip():
                            try:
                                raw_tbm = json.loads(raw_tbm)
                            except Exception:
                                raw_tbm = {}
                        if isinstance(raw_tbm, Mapping) and raw_tbm.get(req_team_override):
                            hierarchy["bu_id"] = str(raw_tbm[req_team_override]).strip()

            authorized_team_ids = self._extract_user_authorized_team_ids(
                user_api_key_dict, hierarchy, vk_user_rec
            )

            # 0c. Stateless guard for OpenAI Responses API (`/v1/responses`, `/responses`)
            await _enforce_responses_stateless()

            # Pipeline cold pre-call model, ops, bootstrap-ready, and scope allowlist lookups in 1 Redis RTT
            lookup_model_input = str(raw_requested_model or requested_model)
            await self._prefetch_precall_config(lookup_model_input, hierarchy)

            # 1. Live Redis model enablement, unregistered, draft & pilot team scoping check (fail-closed HTTP 403)
            model_cfg = await self._get_model_config(lookup_model_input)
            # If an exact dynamic model key (e.g. `o3-mini-high` or `claude-3-7-sonnet-thinking`)
            # exists in Redis before effort-suffix stripping, preserve it as canonical `requested_model`.
            raw_slug = _extract_raw_model_slug(lookup_model_input)
            if raw_slug and raw_slug != requested_model:
                exact_entry = self._model_cache.get(raw_slug)
                if exact_entry is not None and exact_entry[1] is not None:
                    requested_model = raw_slug
            if model_cfg is None:
                if await self._has_redis_model_catalog() and await self._is_policies_ready():
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "MODEL_NOT_REGISTERED")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="model_catalog",
                        http_status=403,
                        error_code="MODEL_NOT_REGISTERED",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message=f"Blocked unregistered model '{requested_model}' (absent from synced Redis catalog)",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=403,
                        detail=(
                            f"MODEL_NOT_REGISTERED: Model '{requested_model}' is not registered "
                            f"in the enterprise model catalog."
                        ),
                        headers=_build_rejection_headers(
                            "MODEL_NOT_REGISTERED",
                            "model_catalog",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )
            if (
                model_cfg is not None
                and str(model_cfg.get("enabled", "true")).strip().lower() == "false"
            ):
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                if span is not None:
                    try:
                        span.set_attribute("agy.error_code", "MODEL_DISABLED")
                        span.set_attribute("agy.budget.action", "BLOCK")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope="model_catalog",
                    http_status=403,
                    error_code="MODEL_DISABLED",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=check_ms,
                    model_armor_ms=ma_prompt_ms,
                    message=f"Blocked disabled model '{requested_model}'",
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                raise HTTPException(
                    status_code=403,
                    detail=f"Model '{requested_model}' is disabled by enterprise policy",
                    headers=_build_rejection_headers(
                        "MODEL_DISABLED",
                        "model_catalog",
                        request_id=request_id,
                        trace_id=trace_id,
                    ),
                )

            if (
                model_cfg is not None
                and str(model_cfg.get("lifecycle_status") or "").strip().lower() == "draft"
            ):
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                if span is not None:
                    try:
                        span.set_attribute("agy.error_code", "MODEL_DRAFT_NOT_ACTIVE")
                        span.set_attribute("agy.budget.action", "BLOCK")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope="model_catalog",
                    http_status=403,
                    error_code="MODEL_DRAFT_NOT_ACTIVE",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=check_ms,
                    model_armor_ms=ma_prompt_ms,
                    message=f"Blocked draft model '{requested_model}' (not active)",
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                raise HTTPException(
                    status_code=403,
                    detail=(
                        f"MODEL_DRAFT_NOT_ACTIVE: Model '{requested_model}' is in draft status "
                        f"and cannot serve traffic until verified and activated."
                    ),
                    headers=_build_rejection_headers(
                        "MODEL_DRAFT_NOT_ACTIVE",
                        "model_catalog",
                        request_id=request_id,
                        trace_id=trace_id,
                    ),
                )

            pilot_team_ids = self._parse_pilot_team_ids(model_cfg)
            if pilot_team_ids is not None and not (authorized_team_ids & set(pilot_team_ids)):
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                if span is not None:
                    try:
                        span.set_attribute("agy.error_code", "MODEL_PILOT_RESTRICTED")
                        span.set_attribute("agy.budget.action", "BLOCK")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope="model_pilot",
                    http_status=403,
                    error_code="MODEL_PILOT_RESTRICTED",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=check_ms,
                    model_armor_ms=ma_prompt_ms,
                    message=f"Model '{requested_model}' restricted to pilot teams",
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                raise HTTPException(
                    status_code=403,
                    detail=(
                        f"MODEL_PILOT_RESTRICTED: Model '{requested_model}' is restricted to "
                        f"designated pilot teams and not enabled for team '{hierarchy['team_id']}'."
                    ),
                    headers=_build_rejection_headers(
                        "MODEL_PILOT_RESTRICTED",
                        "model_pilot",
                        request_id=request_id,
                        trace_id=trace_id,
                    ),
                )

            # 2. Refresh live Ops guardrail settings (15s TTL cached, already fetched in step 0a)
            ops_cfg = await self._get_ops_settings()

            # 3. Per-scope model allowlist enforcement (strict intersection: org ∩ bu ∩ team ∩ user ∩ workload SA)
            effective_allowed = await self._get_effective_allowed_models(
                hierarchy, user_api_key_dict
            )
            if effective_allowed is not None and requested_model not in effective_allowed:
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                if span is not None:
                    try:
                        span.set_attribute("agy.error_code", "MODEL_NOT_ALLOWED_FOR_SCOPE")
                        span.set_attribute("agy.budget.action", "BLOCK")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope="model_allowlist",
                    http_status=403,
                    error_code="MODEL_NOT_ALLOWED_FOR_SCOPE",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=check_ms,
                    model_armor_ms=ma_prompt_ms,
                    message=f"Model '{requested_model}' denied by scope allowlist",
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                raise HTTPException(
                    status_code=403,
                    detail=(
                        f"Model '{requested_model}' is not permitted by your "
                        "organization/BU/team model allowlist."
                    ),
                    headers=_build_rejection_headers(
                        "MODEL_NOT_ALLOWED_FOR_SCOPE",
                        "model_allowlist",
                        request_id=request_id,
                        trace_id=trace_id,
                    ),
                )

            # 3.5. Token-counting endpoints execute after auth/status/catalog/allowlist gates
            #      (Steps 0-3), enforce their own per-user RPM limit, and bypass budget holds,
            #      downgrades, and web-search rerouting so $0-budget callers can still count tokens.
            if _is_count_tokens_request(data, call_type):
                if self._is_redis_circuit_open():
                    if "fail_closed_on_redis_error" in ops_cfg:
                        ct_fail_closed = (
                            str(ops_cfg["fail_closed_on_redis_error"]).strip().lower() != "false"
                        )
                    else:
                        ct_fail_closed = not self._fail_open
                    if ct_fail_closed:
                        check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                        if span is not None:
                            try:
                                span.set_attribute("agy.error_code", "REDIS_CIRCUIT_OPEN")
                                span.set_attribute("agy.budget.action", "BLOCK")
                            except Exception:
                                pass
                        await self._emit_policy_rejection_telemetry(
                            request_id=request_id,
                            trace_id=trace_id,
                            span_id=span_id,
                            hierarchy=hierarchy,
                            requested_model=requested_model,
                            triggered_scope="redis_budget",
                            http_status=503,
                            error_code="REDIS_UNAVAILABLE",
                            client_surface=client_surface,
                            auth_method=auth_method,
                            latency_ms=check_ms + (ma_prompt_ms or 0),
                            budget_check_ms=check_ms,
                            model_armor_ms=ma_prompt_ms,
                            message="Redis policy/budget service unavailable during count_tokens (fail-closed)",
                            repo_slug=repo_slug,
                            project_tag=project_tag,
                            workflow_type=workflow_type,
                            conversation_id=conversation_id,
                            effort=effort,
                        )
                        raise HTTPException(
                            status_code=503,
                            detail="Enterprise AI budget service temporarily unavailable (fail-closed).",
                            headers=_build_rejection_headers(
                                "REDIS_UNAVAILABLE",
                                "redis_budget",
                                request_id=request_id,
                                trace_id=trace_id,
                                extra={"Retry-After": "5"},
                            ),
                        )
                rpm_limit = _parse_positive_int_env("COUNT_TOKENS_RPM_LIMIT", 120)
                req_count, retry_after_ct = await self._check_count_tokens_rate_limit(hierarchy)
                if req_count > rpm_limit:
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "RATE_LIMITED")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="count_tokens_rate_limit",
                        http_status=429,
                        error_code="RATE_LIMITED",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message=(
                            f"count_tokens rate limit exceeded ({req_count}/{rpm_limit} rpm); "
                            f"retry after {retry_after_ct}s"
                        ),
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=429,
                        detail=_format_refusal_detail(
                            429,
                            f"RATE_LIMITED: Too many token-count requests. Try again in {retry_after_ct} seconds.",
                            data=data,
                            call_type=call_type,
                        ),
                        headers=_build_rejection_headers(
                            "RATE_LIMITED",
                            "count_tokens_rate_limit",
                            request_id=request_id,
                            trace_id=trace_id,
                            extra={"Retry-After": str(retry_after_ct)},
                        ),
                    )
                return data

            # 3a. Web search on Claude requires rerouting to an allowed Gemini model or rejecting 403
            routing_model = requested_model
            web_search_rerouted = False
            wants_web_search = bool(_lookup_metadata_key(data, "_agy_wants_web_search")) or _has_google_search_tool(data)
            if wants_web_search and _calls_claude({"model": requested_model}):
                gemini_target, gemini_cfg = await self._select_allowed_gemini_model(
                    model_cfg=model_cfg,
                    effective_allowed=effective_allowed,
                    authorized_team_ids=authorized_team_ids,
                )
                if gemini_target is None:
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "WEB_SEARCH_REQUIRES_GEMINI")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="model_allowlist",
                        http_status=403,
                        error_code="WEB_SEARCH_REQUIRES_GEMINI",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message=(
                            f"Web search on '{requested_model}' rejected: no enabled Gemini model is allowed"
                        ),
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=403,
                        detail=(
                            "Web search needs a Gemini model, and none is allowed for your team. "
                            "Ask your admin to allow one."
                        ),
                        headers=_build_rejection_headers(
                            "WEB_SEARCH_REQUIRES_GEMINI",
                            "model_allowlist",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )
                routing_model = gemini_target
                model_cfg = gemini_cfg
                data["model"] = gemini_target
                web_search_rerouted = True

            # 3b. Active MCP Server & Tool Governance + Per-Request Token/Cost Caps
            req_tool_meta = _extract_request_tool_metadata(data)
            governance = await self._get_effective_governance_policy(hierarchy)
            allowed_mcp_servers: Optional[Set[str]] = governance["allowed_mcp_servers"]
            blocked_mcp_servers: Set[str] = governance["blocked_mcp_servers"]
            blocked_tools: Set[str] = governance["blocked_tools"]
            max_tool_schema_est_tokens: Optional[int] = governance["max_tool_schema_est_tokens"]
            max_input_tokens_per_request: Optional[int] = governance["max_input_tokens_per_request"]
            max_cost_usd_per_request: Optional[float] = governance["max_cost_usd_per_request"]

            declared_tools: List[Dict[str, Any]] = list(req_tool_meta.get("declared_tools") or [])
            tool_schema_est_tokens = int(req_tool_meta.get("tool_schema_est_tokens") or 0)

            mcp_matcher = (
                getattr(_otel_ingest, "match_mcp_server_policy", None)
                if _otel_ingest is not None
                else None
            ) or _match_mcp_server_policy
            for decl in declared_tools:
                decl_name = str(decl.get("tool_name") or "").strip()
                decl_mcp = decl.get("mcp_server")
                mcp_match: Optional[Tuple[str, str]] = None
                if callable(mcp_matcher):
                    mcp_match = mcp_matcher(
                        decl_name,
                        decl_mcp,
                        blocked_servers=blocked_mcp_servers,
                        allowed_servers=allowed_mcp_servers,
                        client_surface=client_surface,
                    )
                elif decl_mcp:
                    mcp_norm_fb = str(decl_mcp).strip().lower()
                    if mcp_norm_fb in blocked_mcp_servers:
                        mcp_match = (mcp_norm_fb, "blocked")
                    elif allowed_mcp_servers is not None and mcp_norm_fb not in allowed_mcp_servers:
                        mcp_match = (mcp_norm_fb, "not_allowed")
                if mcp_match is not None:
                    mcp_norm = str(mcp_match[0]).strip().lower()
                    mcp_reason = str(mcp_match[1]).strip().lower()
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    reason_detail = (
                        "blocked by enterprise MCP blocklist"
                        if mcp_reason == "blocked"
                        else "not permitted by effective MCP server allowlist"
                    )
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "MCP_SERVER_BLOCKED")
                            span.set_attribute("agy.budget.action", "BLOCK")
                            span.set_attribute("agy.mcp_server", mcp_norm)
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="mcp_governance",
                        http_status=403,
                        error_code="MCP_SERVER_BLOCKED",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message=f"Blocked MCP server '{mcp_norm}' ({reason_detail})",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=403,
                        detail=(
                            f"MCP_SERVER_BLOCKED: MCP server '{mcp_norm}' "
                            f"(declared tool '{decl_name}') is {reason_detail}."
                        ),
                        headers=_build_rejection_headers(
                            "MCP_SERVER_BLOCKED",
                            "mcp_governance",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )

                matched_tool_rule = self._matches_blocked_tool_pattern(decl_name, blocked_tools)
                if matched_tool_rule is not None:
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "TOOL_BLOCKED")
                            span.set_attribute("agy.budget.action", "BLOCK")
                            span.set_attribute("agy.blocked_tool", decl_name)
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="tool_governance",
                        http_status=403,
                        error_code="TOOL_BLOCKED",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message=f"Blocked declared tool '{decl_name}' (rule '{matched_tool_rule}')",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=403,
                        detail=(
                            f"TOOL_BLOCKED: Declared tool '{decl_name}' is blocked by "
                            f"enterprise governance policy (matched '{matched_tool_rule}')."
                        ),
                        headers=_build_rejection_headers(
                            "TOOL_BLOCKED",
                            "tool_governance",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )

            if (
                max_tool_schema_est_tokens is not None
                and tool_schema_est_tokens > max_tool_schema_est_tokens
            ):
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                if span is not None:
                    try:
                        span.set_attribute("agy.error_code", "TOOL_SCHEMA_LIMIT_EXCEEDED")
                        span.set_attribute("agy.budget.action", "BLOCK")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope="tool_governance",
                    http_status=400,
                    error_code="TOOL_SCHEMA_LIMIT_EXCEEDED",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=check_ms,
                    model_armor_ms=ma_prompt_ms,
                    message=(
                        f"Declared tool schemas (~{tool_schema_est_tokens} tokens) exceed "
                        f"limit ({max_tool_schema_est_tokens})"
                    ),
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"TOOL_SCHEMA_LIMIT_EXCEEDED: Declared tool schema overhead "
                        f"(~{tool_schema_est_tokens} est. tokens) exceeds policy ceiling of "
                        f"{max_tool_schema_est_tokens} tokens."
                    ),
                    headers=_build_rejection_headers(
                        "TOOL_SCHEMA_LIMIT_EXCEEDED",
                        "tool_governance",
                        request_id=request_id,
                        trace_id=trace_id,
                    ),
                )

            if "fail_closed_on_redis_error" in ops_cfg:
                fail_closed = (
                    str(ops_cfg["fail_closed_on_redis_error"]).strip().lower() != "false"
                )
            else:
                fail_closed = not self._fail_open
            auto_downgrade_enabled = (
                str(ops_cfg.get("auto_downgrade_enabled", "true")).strip().lower() != "false"
            )

            org_tz_name = str(ops_cfg.get("default_reset_timezone", "UTC") or "UTC").strip()
            org_tz = _resolve_org_tz(org_tz_name)
            billing_cycle_start_day = _resolve_effective_billing_cycle_start_day(
                ops_cfg, now_utc
            )
            keys, labels, tags = self._build_scope_keys(
                hierarchy,
                now_utc,
                org_tz,
                billing_cycle_start_day,
                skip_user_scopes=is_eval_key,
            )

            prompt_payload_bytes = self._measure_prompt_payload_bytes(data)
            chat_id = _chat_id(data)
            cached_share = 0.0
            if not web_search_rerouted and prompt_payload_bytes >= 4 * MIN_CACHED_PROMPT_TOKENS:
                cached_share = await self._lookup_cached_share_best_effort(
                    {
                        "user_id": hierarchy["user_id"],
                        "chat_id": chat_id,
                        "conversation_id": conversation_id,
                        "skip_user_scopes": is_eval_key,
                    },
                    routing_model,
                )
            est_reservation_micro, prompt_est_input_tokens = self._estimate_reservation_micro_usd(
                data,
                routing_model,
                model_cfg,
                payload_bytes=prompt_payload_bytes,
                cached_share=cached_share,
            )
            raw_est_cost_micro = self._estimate_raw_cost_micro_usd(
                data, routing_model, model_cfg, payload_bytes=prompt_payload_bytes
            )
            effective_est_cost_micro = max(est_reservation_micro, raw_est_cost_micro)

            if (
                max_input_tokens_per_request is not None
                and prompt_est_input_tokens > max_input_tokens_per_request
            ):
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                if span is not None:
                    try:
                        span.set_attribute("agy.error_code", "REQUEST_TOKEN_LIMIT_EXCEEDED")
                        span.set_attribute("agy.budget.action", "BLOCK")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope="request_limits",
                    http_status=400,
                    error_code="REQUEST_TOKEN_LIMIT_EXCEEDED",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=check_ms,
                    model_armor_ms=ma_prompt_ms,
                    message=(
                        f"Estimated prompt input (~{prompt_est_input_tokens} tokens) exceeds "
                        f"per-request cap ({max_input_tokens_per_request})"
                    ),
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"REQUEST_TOKEN_LIMIT_EXCEEDED: Estimated prompt input "
                        f"(~{prompt_est_input_tokens} tokens) exceeds per-request cap of "
                        f"{max_input_tokens_per_request} tokens."
                    ),
                    headers=_build_rejection_headers(
                        "REQUEST_TOKEN_LIMIT_EXCEEDED",
                        "request_limits",
                        request_id=request_id,
                        trace_id=trace_id,
                    ),
                )

            if max_cost_usd_per_request is not None:
                max_cost_micro = int(round(max_cost_usd_per_request * MICRO_USD))
                # The price of the prompt is known. The answer cannot cost more than the rest, because
                # its longest length is lowered to what the rest pays for.
                effective_est_cost_micro = self._estimate_price_micro_usd(
                    data,
                    routing_model,
                    model_cfg,
                    max(64, prompt_est_input_tokens),
                    MIN_DYNAMIC_OUTPUT_CAP_TOKENS,
                    cached_share=cached_share,
                )
                if effective_est_cost_micro <= max_cost_micro:
                    self._cap_outgoing_output_tokens_for_remaining_budget(
                        data,
                        served_model=routing_model,
                        served_model_cfg=model_cfg,
                        user_snapshot={
                            "user_daily_limit_usd": max_cost_usd_per_request,
                            "user_daily_spend_usd": 0.0,
                            "user_monthly_uncapped": True,
                        },
                        effective_reserved_micro=0,
                        prompt_est_input_tokens=prompt_est_input_tokens,
                        call_type=call_type,
                        cached_share=cached_share,
                    )
                else:
                    check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "REQUEST_COST_LIMIT_EXCEEDED")
                            span.set_attribute("agy.budget.action", "BLOCK")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="request_limits",
                        http_status=400,
                        error_code="REQUEST_COST_LIMIT_EXCEEDED",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message=(
                            f"Estimated request cost (${effective_est_cost_micro / MICRO_USD:.4f}) "
                            f"exceeds per-request cap (${max_cost_usd_per_request:.4f})"
                        ),
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=400,
                        detail=(
                            f"REQUEST_COST_LIMIT_EXCEEDED: Estimated request cost "
                            f"(${effective_est_cost_micro / MICRO_USD:.4f}) exceeds per-request "
                            f"cap of ${max_cost_usd_per_request:.4f}."
                        ),
                        headers=_build_rejection_headers(
                            "REQUEST_COST_LIMIT_EXCEEDED",
                            "request_limits",
                            request_id=request_id,
                            trace_id=trace_id,
                        ),
                    )

            est_tokens = self._estimate_request_tokens_for_tpm(data, prompt_est_input_tokens)
            check_now_sec = int(time.time())
            tpm_minute_bucket = str(check_now_sec // 60)

            try:
                result = await self._eval_lua(
                    keys,
                    [
                        "CHECK_AND_RESERVE",
                        str(est_reservation_micro),
                        str(check_now_sec),
                        "agy:alerted",
                        *labels,
                        *tags,
                        request_id,
                        str(self._reservation_ttl_sec),
                        str(est_tokens),
                    ],
                )
                action, triggered_scope, highest_pct, alerts_csv = (
                    str(result[0]),
                    str(result[1]),
                    int(result[2]),
                    str(result[3]),
                )
                user_snapshot = self._parse_user_budget_snapshot(
                    result[4] if len(result) >= 5 and not is_eval_key else None
                )
                rate_limit_reason = ""
                rate_limit_retry_after: Optional[int] = None
                policies_not_ready = False
                lua_shadow_action = ""
                lua_shadow_scope = ""
                if len(result) >= 6 and str(result[5]) == "POLICIES_NOT_READY":
                    policies_not_ready = True
                    if len(result) >= 7:
                        rate_limit_retry_after = max(1, _safe_int(result[6]))
                elif len(result) >= 6 and str(result[5]) in (
                    "RATE_LIMIT_RPM",
                    "RATE_LIMIT_TPM",
                    "RATE_LIMIT_CONCURRENCY",
                    "BUDGET_RESERVED_IN_FLIGHT",
                ):
                    rate_limit_reason = str(result[5])
                    if len(result) >= 7:
                        rate_limit_retry_after = max(1, _safe_int(result[6]))
                elif alerts_csv in (
                    "RATE_LIMIT_RPM",
                    "RATE_LIMIT_TPM",
                    "RATE_LIMIT_CONCURRENCY",
                    "BUDGET_RESERVED_IN_FLIGHT",
                ):
                    rate_limit_reason = alerts_csv
                    alerts_csv = ""
                    rate_limit_retry_after = max(1, highest_pct)
                if len(result) >= 9 and str(result[7]) in ("SHADOW_BLOCK", "SHADOW_DOWNGRADE"):
                    lua_shadow_action = str(result[7])
                    lua_shadow_scope = str(result[8])
            except Exception as exc:
                check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))
                logger.exception("Redis hierarchical budget check failed: %s", exc)
                if fail_closed:
                    if span is not None:
                        try:
                            span.set_attribute("agy.error_code", "REDIS_UNAVAILABLE")
                        except Exception:
                            pass
                    await self._emit_policy_rejection_telemetry(
                        request_id=request_id,
                        trace_id=trace_id,
                        span_id=span_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        triggered_scope="redis_budget",
                        http_status=503,
                        error_code="REDIS_UNAVAILABLE",
                        client_surface=client_surface,
                        auth_method=auth_method,
                        latency_ms=check_ms + (ma_prompt_ms or 0),
                        budget_check_ms=check_ms,
                        model_armor_ms=ma_prompt_ms,
                        message="Redis budget service unavailable (fail-closed)",
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        effort=effort,
                    )
                    raise HTTPException(
                        status_code=503,
                        detail="Enterprise AI budget service temporarily unavailable (fail-closed).",
                        headers=_build_rejection_headers(
                            "REDIS_UNAVAILABLE",
                            "redis_budget",
                            request_id=request_id,
                            trace_id=trace_id,
                            extra={"Retry-After": "5"},
                        ),
                    ) from exc
                await _enforce_responses_stateless()
                fail_open_ctx = self._build_fail_open_ctx(
                    data=data,
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    client_surface=client_surface,
                    client_ip_hash=client_ip_hash,
                    auth_method=auth_method,
                    budget_check_ms=check_ms,
                    now_utc=now_utc,
                    org_tz_name=org_tz_name,
                    billing_cycle_start_day=billing_cycle_start_day,
                    model_cfg=model_cfg,
                    attribution=attribution,
                    effort=effort,
                    call_type=call_type,
                )
                if web_search_rerouted:
                    fail_open_ctx["served_model"] = routing_model
                self._register_trusted_ctx(fail_open_ctx, data)
                self._set_request_fallbacks(data, call_type, [])
                return data

            budget_check_ms = int(round((time.monotonic() - budget_t0) * 1000.0))

            # Fire deduplicated Pub/Sub notifications (with alertEmailRecipients), push to Redis
            # `agy:alerts:recent` & dispatch Slack/Teams webhooks
            if alerts_csv:
                await self._record_alerts_and_dispatch_webhooks(
                    hierarchy=hierarchy,
                    alerts_csv=alerts_csv,
                    highest_pct=highest_pct,
                    requested_model=requested_model,
                    ops_cfg=ops_cfg,
                    now_utc=now_utc,
                    action=action,
                    org_tz=org_tz,
                    reserved_micro_usd=est_reservation_micro,
                    billing_cycle_start_day=billing_cycle_start_day,
                )

            if action == "BLOCK" and policies_not_ready:
                retry_after_pr = rate_limit_retry_after if rate_limit_retry_after is not None else 5
                if span is not None:
                    try:
                        span.set_attribute("agy.budget.action", "BLOCK")
                        span.set_attribute("agy.budget.triggered_scope", triggered_scope)
                        span.set_attribute("agy.error_code", "POLICIES_NOT_READY")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope=triggered_scope or "redis_bootstrap",
                    http_status=503,
                    error_code="POLICIES_NOT_READY",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=budget_check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=budget_check_ms,
                    model_armor_ms=ma_prompt_ms,
                    budget_action="BLOCK",
                    message=(
                        f"Budget policies not ready in Redis at scope '{triggered_scope or 'redis_bootstrap'}' (fail-closed 503)"
                    ),
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                raise HTTPException(
                    status_code=503,
                    detail=(
                        f"POLICIES_NOT_READY: Enterprise AI budget policies are not ready in Redis "
                        f"(scope='{triggered_scope or 'redis_bootstrap'}'). Retry after {retry_after_pr}s."
                    ),
                    headers=_build_rejection_headers(
                        "POLICIES_NOT_READY",
                        triggered_scope or "redis_bootstrap",
                        request_id=request_id,
                        trace_id=trace_id,
                        extra={"Retry-After": str(retry_after_pr)},
                    ),
                )

            # Evaluate rate limits strictly BEFORE shadow budget mode conversion so RPM/TPM/concurrency
            # DoS protections are ALWAYS enforced even when a scope's USD budget is in shadow mode.
            scope_enforcement_mode = (
                await self._get_scope_enforcement_mode(triggered_scope, hierarchy)
                if action in ("BLOCK", "DOWNGRADE") and triggered_scope and not rate_limit_reason
                else "enforce"
            )
            shadow_decision: Optional[str] = None
            effective_reserved_micro = est_reservation_micro

            if action == "BLOCK" and rate_limit_reason:
                retry_after_rl = (
                    rate_limit_retry_after
                    if rate_limit_retry_after is not None
                    else (
                        5
                        if rate_limit_reason in ("RATE_LIMIT_CONCURRENCY", "BUDGET_RESERVED_IN_FLIGHT")
                        else 60
                    )
                )
                is_inflight_hold = rate_limit_reason == "BUDGET_RESERVED_IN_FLIGHT"
                if span is not None:
                    try:
                        span.set_attribute("agy.budget.action", "BLOCK")
                        span.set_attribute("agy.budget.triggered_scope", triggered_scope)
                        span.set_attribute("agy.budget.check_ms", budget_check_ms)
                        span.set_attribute("agy.error_code", rate_limit_reason)
                        span.set_attribute("agy.rate_limit.retry_after", retry_after_rl)
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope=triggered_scope,
                    http_status=429,
                    error_code=rate_limit_reason,
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=budget_check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=budget_check_ms,
                    model_armor_ms=ma_prompt_ms,
                    budget_action="BLOCK",
                    message=(
                        BUDGET_RESERVED_IN_FLIGHT_MESSAGE
                        if is_inflight_hold
                        else (
                            f"Rate limit '{rate_limit_reason}' exceeded at scope "
                            f"'{triggered_scope}' (retry after {retry_after_rl}s)"
                        )
                    ),
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                rl_headers: Dict[str, str] = _build_rejection_headers(
                    rate_limit_reason,
                    triggered_scope,
                    request_id=request_id,
                    trace_id=trace_id,
                    extra={
                        "Retry-After": str(retry_after_rl),
                        "X-AGY-Rate-Limit-Scope": triggered_scope,
                        "X-AGY-Rate-Limit-Reason": rate_limit_reason,
                        "X-AGY-Requested-Model": requested_model,
                        "X-AGY-Served-Model": requested_model,
                        "X-AGY-Budget-Action": "blocked",
                    },
                )
                self._append_user_budget_headers(rl_headers, user_snapshot)
                if is_inflight_hold:
                    rl_detail = BUDGET_RESERVED_IN_FLIGHT_MESSAGE
                else:
                    rl_human = {
                        "RATE_LIMIT_RPM": "Requests-per-minute (RPM) limit exceeded",
                        "RATE_LIMIT_TPM": "Tokens-per-minute (TPM) limit exceeded",
                        "RATE_LIMIT_CONCURRENCY": "Maximum parallel concurrent requests limit exceeded",
                    }.get(rate_limit_reason, "Rate limit exceeded")
                    rl_detail = (
                        f"{rate_limit_reason}: {rl_human} at scope '{triggered_scope}'. "
                        f"Retry after {retry_after_rl}s (request_id={request_id})"
                    )
                raise HTTPException(
                    status_code=429,
                    detail=rl_detail,
                    headers=rl_headers,
                )
            elif action == "BLOCK" and scope_enforcement_mode == "shadow":
                shadow_decision = "SHADOW_BLOCK"
                effective_action = "SHADOW_BLOCK"
                served_model = requested_model
                downgraded = False
                effective_reserved_micro = 0
                logger.info(
                    "Shadow mode active on scope '%s'; suppressing BLOCK -> SHADOW_BLOCK for %s on %s (%d%%)",
                    triggered_scope,
                    hierarchy["user_email"],
                    requested_model,
                    highest_pct,
                )
            elif action == "BLOCK":
                if span is not None:
                    try:
                        span.set_attribute("agy.budget.action", "BLOCK")
                        span.set_attribute("agy.budget.triggered_scope", triggered_scope)
                        span.set_attribute("agy.budget.highest_pct", highest_pct)
                        span.set_attribute("agy.budget.check_ms", budget_check_ms)
                        span.set_attribute("agy.error_code", "BUDGET_EXCEEDED")
                    except Exception:
                        pass
                await self._emit_policy_rejection_telemetry(
                    request_id=request_id,
                    trace_id=trace_id,
                    span_id=span_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    triggered_scope=triggered_scope,
                    http_status=429,
                    error_code="BUDGET_EXCEEDED",
                    client_surface=client_surface,
                    auth_method=auth_method,
                    latency_ms=budget_check_ms + (ma_prompt_ms or 0),
                    budget_check_ms=budget_check_ms,
                    model_armor_ms=ma_prompt_ms,
                    budget_action="BLOCK",
                    message=f"Budget exceeded at scope '{triggered_scope}' ({highest_pct}%)",
                    repo_slug=repo_slug,
                    project_tag=project_tag,
                    workflow_type=workflow_type,
                    conversation_id=conversation_id,
                    effort=effort,
                )
                scope_label_human = SCOPE_DISPLAY_LABELS.get(
                    triggered_scope, f"AI budget ({triggered_scope})"
                )
                if (
                    triggered_scope == "user_monthly"
                    and user_snapshot.get("user_monthly_spend_usd") is not None
                    and user_snapshot.get("user_monthly_limit_usd") is not None
                ):
                    spend_usd_opt: Optional[float] = round(
                        float(user_snapshot["user_monthly_spend_usd"]), 2
                    )
                    limit_usd_opt: Optional[float] = round(
                        float(user_snapshot["user_monthly_limit_usd"]), 2
                    )
                elif (
                    triggered_scope == "user_daily"
                    and user_snapshot.get("user_daily_spend_usd") is not None
                    and user_snapshot.get("user_daily_limit_usd") is not None
                ):
                    spend_usd_opt = round(float(user_snapshot["user_daily_spend_usd"]), 2)
                    limit_usd_opt = round(float(user_snapshot["user_daily_limit_usd"]), 2)
                else:
                    spend_usd_opt, limit_usd_opt = await self._fetch_scope_spend_and_limit(
                        triggered_scope=triggered_scope,
                        hierarchy=hierarchy,
                        now_utc=now_utc,
                        org_tz=org_tz,
                        est_reservation_micro=est_reservation_micro,
                        billing_cycle_start_day=billing_cycle_start_day,
                    )
                usage_summary = (
                    f"${spend_usd_opt:.2f} / ${limit_usd_opt:.2f}, {highest_pct}% used"
                    if (spend_usd_opt is not None and limit_usd_opt is not None)
                    else f"{highest_pct}% used"
                )
                reset_cadence = "daily" if triggered_scope == "user_daily" else "monthly"
                retry_after_sec = self._compute_retry_after_seconds(
                    triggered_scope, now_utc, org_tz, billing_cycle_start_day
                )
                topup_url = self._portal_topup_url(triggered_scope)
                checked_team_id = re.sub(
                    r"[^\x20-\x7e]+",
                    "",
                    re.sub(r"[\x00-\x1f\x7f]+", "", str(hierarchy.get("team_id") or "")),
                ).strip()[:64]
                checked_team_name = (
                    await self._resolve_team_name(hierarchy) if checked_team_id else None
                )
                checked_team_name_header = (
                    re.sub(r"\s+", " ", re.sub(r"[^\x20-\x7e]+", " ", checked_team_name)).strip()[
                        :128
                    ]
                    if checked_team_name
                    else ""
                )
                extra_block_headers: Dict[str, str] = {
                    "Retry-After": str(retry_after_sec),
                    "X-AGY-Requested-Model": requested_model,
                    "X-AGY-Served-Model": requested_model,
                    "X-AGY-Budget-Action": "blocked",
                }
                if checked_team_id:
                    extra_block_headers["X-AGY-Team-Id"] = checked_team_id
                if checked_team_name_header:
                    extra_block_headers["X-AGY-Team-Name"] = checked_team_name_header
                block_headers: Dict[str, str] = _build_rejection_headers(
                    "BUDGET_EXCEEDED",
                    triggered_scope,
                    request_id=request_id,
                    trace_id=trace_id,
                    extra=extra_block_headers,
                )
                block_ctx: Dict[str, Any] = dict(user_snapshot)
                if (
                    triggered_scope == "user_monthly"
                    and block_ctx.get("user_monthly_spend_usd") is None
                    and spend_usd_opt is not None
                    and limit_usd_opt is not None
                ):
                    block_ctx["user_monthly_spend_usd"] = spend_usd_opt
                    block_ctx["user_monthly_limit_usd"] = limit_usd_opt
                    block_ctx["user_monthly_uncapped"] = False
                    block_ctx["user_monthly_pct"] = (
                        round((spend_usd_opt * 100.0) / limit_usd_opt, 1)
                        if limit_usd_opt > 0
                        else 100.0
                    )
                elif (
                    triggered_scope == "user_daily"
                    and block_ctx.get("user_daily_spend_usd") is None
                    and spend_usd_opt is not None
                    and limit_usd_opt is not None
                ):
                    block_ctx["user_daily_spend_usd"] = spend_usd_opt
                    block_ctx["user_daily_limit_usd"] = limit_usd_opt
                    block_ctx["user_daily_pct"] = (
                        round((spend_usd_opt * 100.0) / limit_usd_opt, 1)
                        if limit_usd_opt > 0
                        else 100.0
                    )
                if (
                    triggered_scope == "user_daily"
                    and block_ctx.get("user_daily_limit_usd") is None
                    and limit_usd_opt is not None
                ):
                    block_ctx["user_daily_limit_usd"] = limit_usd_opt
                self._append_user_budget_headers(block_headers, block_ctx)
                next_reset = _next_budget_reset(
                    triggered_scope, now_utc, org_tz, billing_cycle_start_day
                )
                plain_reason = _describe_used_up_budget(
                    triggered_scope,
                    spend_usd_opt,
                    limit_usd_opt,
                    next_reset,
                    team_name=checked_team_name,
                )
                if _is_anthropic_messages_request(data, call_type):
                    if topup_url:
                        block_headers["X-AGY-Topup-Url"] = topup_url
                    raise HTTPException(
                        status_code=429,
                        detail=_format_refusal_detail(
                            429, plain_reason, data=data, call_type=call_type
                        ),
                        headers=block_headers,
                    )
                if _is_responses_request(data, call_type):
                    if topup_url:
                        block_headers["X-AGY-Topup-Url"] = topup_url
                    raise HTTPException(
                        status_code=429,
                        detail={
                            "error": {
                                "message": plain_reason,
                                "type": "rate_limit_error",
                                "code": "BUDGET_EXCEEDED",
                            }
                        },
                        headers=block_headers,
                    )
                if _is_chat_completions_request(data, call_type):
                    # Chat tools show this text to the developer as it is, so the link for a top-up
                    # goes into a header.
                    if topup_url:
                        block_headers["X-AGY-Topup-Url"] = topup_url
                    raise HTTPException(
                        status_code=429,
                        detail=plain_reason,
                        headers=block_headers,
                    )
                if triggered_scope == "org_monthly":
                    refusal_detail = (
                        f"{plain_reason} Your admins have been told. (request_id={request_id})"
                    )
                else:
                    topup_hint = (
                        f"Request a temporary top-up at {topup_url} "
                        if topup_url
                        else "Contact your administrator to request a temporary top-up "
                    )
                    refusal_detail = f"{plain_reason} {topup_hint}(request_id={request_id})"
                raise HTTPException(
                    status_code=429,
                    detail=refusal_detail,
                    headers=block_headers,
                )
            else:
                served_model = routing_model
                effective_action = action
                downgraded = False
                if action == "ALLOW" and lua_shadow_action in ("SHADOW_BLOCK", "SHADOW_DOWNGRADE"):
                    shadow_decision = lua_shadow_action
                    effective_action = lua_shadow_action
                    triggered_scope = lua_shadow_scope or triggered_scope
                    logger.info(
                        "Shadow mode active on scope '%s'; recorded %s while higher enforce scopes passed for %s on %s (%d%%)",
                        triggered_scope,
                        shadow_decision,
                        hierarchy["user_email"],
                        requested_model,
                        highest_pct,
                    )
                elif action == "DOWNGRADE":
                    if scope_enforcement_mode == "shadow":
                        shadow_decision = "SHADOW_DOWNGRADE"
                        effective_action = "SHADOW_DOWNGRADE"
                        served_model = routing_model
                        downgraded = False
                        logger.info(
                            "Shadow mode active on scope '%s'; suppressing DOWNGRADE -> SHADOW_DOWNGRADE for %s on %s (%d%%)",
                            triggered_scope,
                            hierarchy["user_email"],
                            requested_model,
                            highest_pct,
                        )
                    elif not auto_downgrade_enabled:
                        effective_action = "ALLOW"
                        downgraded = False
                        if lua_shadow_action in ("SHADOW_BLOCK", "SHADOW_DOWNGRADE"):
                            shadow_decision = lua_shadow_action
                            effective_action = lua_shadow_action
                            triggered_scope = lua_shadow_scope or triggered_scope
                        logger.info(
                            "Auto-downgrade disabled via agy:ops:settings; allowing %s for %s (%s=%d%%)",
                            requested_model,
                            hierarchy["user_email"],
                            triggered_scope,
                            highest_pct,
                        )
                    else:
                        if lua_shadow_action in ("SHADOW_BLOCK", "SHADOW_DOWNGRADE"):
                            shadow_decision = lua_shadow_action
                        req_proto = self._infer_request_wire_protocol(data, call_type, model_cfg)
                        downgrade_target = await self._resolve_live_downgrade_target(
                            requested_model=routing_model,
                            triggered_scope=triggered_scope,
                            hierarchy=hierarchy,
                            model_cfg=model_cfg,
                            effective_allowed=effective_allowed,
                            ops_cfg=ops_cfg,
                            req_wire_protocol=req_proto,
                            authorized_team_ids=authorized_team_ids,
                        )
                        if wants_web_search and downgrade_target and _calls_claude({"model": downgrade_target}):
                            downgrade_target = None
                        if downgrade_target and downgrade_target != routing_model:
                            if is_eval_key:
                                # CHECK_AND_RESERVE already booked an in-flight hold and concurrency
                                # slot because Lua returned DOWNGRADE instead of BLOCK; release both
                                # with $0 actual spend before rejecting the request.
                                await self._settle_once(
                                    {
                                        "request_id": request_id,
                                        "hierarchy": hierarchy,
                                        "now_iso": now_utc.isoformat(),
                                        "org_tz": org_tz_name,
                                        "billing_cycle_start_day": billing_cycle_start_day,
                                        "skip_user_scopes": is_eval_key,
                                        "reserved_micro_usd": effective_reserved_micro,
                                        "est_tokens": est_tokens,
                                        "tpm_minute_bucket": tpm_minute_bucket,
                                        "fail_open": False,
                                        "_settled": False,
                                    },
                                    actual_micro_usd=0,
                                )
                                scope_label_human = SCOPE_DISPLAY_LABELS.get(
                                    triggered_scope, f"AI budget ({triggered_scope})"
                                )
                                spend_usd_opt, limit_usd_opt = (
                                    await self._fetch_scope_spend_and_limit(
                                        triggered_scope=triggered_scope,
                                        hierarchy=hierarchy,
                                        now_utc=now_utc,
                                        org_tz=org_tz,
                                        est_reservation_micro=est_reservation_micro,
                                        billing_cycle_start_day=billing_cycle_start_day,
                                    )
                                )
                                if spend_usd_opt is not None and limit_usd_opt is not None:
                                    scope_pct = (
                                        int(
                                            math.floor(
                                                (spend_usd_opt * 100.0) / limit_usd_opt + 1e-9
                                            )
                                        )
                                        if limit_usd_opt > 0
                                        else highest_pct
                                    )
                                    usage_summary = (
                                        f"${spend_usd_opt:.2f} / ${limit_usd_opt:.2f}, "
                                        f"{scope_pct}% used"
                                    )
                                else:
                                    scope_pct = highest_pct
                                    usage_summary = f"{highest_pct}% used"
                                reset_cadence = (
                                    "daily" if triggered_scope == "user_daily" else "monthly"
                                )
                                retry_after_sec = self._compute_retry_after_seconds(
                                    triggered_scope, now_utc, org_tz, billing_cycle_start_day
                                )
                                topup_url = self._portal_topup_url(triggered_scope)
                                topup_hint = (
                                    f"Request a temporary top-up at {topup_url} "
                                    if topup_url
                                    else "Contact your administrator to request a temporary top-up "
                                )
                                if span is not None:
                                    try:
                                        span.set_attribute("agy.budget.action", "BLOCK")
                                        span.set_attribute(
                                            "agy.budget.triggered_scope", triggered_scope
                                        )
                                        span.set_attribute("agy.budget.highest_pct", highest_pct)
                                        span.set_attribute("agy.budget.check_ms", budget_check_ms)
                                        span.set_attribute(
                                            "agy.error_code", "EVAL_BUDGET_DOWNGRADE_BLOCKED"
                                        )
                                        span.set_attribute("agy.served_model", requested_model)
                                        span.set_attribute(
                                            "agy.downgrade_target", downgrade_target
                                        )
                                    except Exception:
                                        pass
                                await self._emit_policy_rejection_telemetry(
                                    request_id=request_id,
                                    trace_id=trace_id,
                                    span_id=span_id,
                                    hierarchy=hierarchy,
                                    requested_model=requested_model,
                                    triggered_scope=triggered_scope,
                                    http_status=429,
                                    error_code="EVAL_BUDGET_DOWNGRADE_BLOCKED",
                                    client_surface=client_surface,
                                    auth_method=auth_method,
                                    latency_ms=budget_check_ms + (ma_prompt_ms or 0),
                                    budget_check_ms=budget_check_ms,
                                    model_armor_ms=ma_prompt_ms,
                                    budget_action="BLOCK",
                                    message=(
                                        f"Blocked evaluation downgrade at scope "
                                        f"'{triggered_scope}' ({scope_pct}%): "
                                        f"{requested_model} -> {downgrade_target}"
                                    ),
                                    served_model=requested_model,
                                    repo_slug=repo_slug,
                                    project_tag=project_tag,
                                    workflow_type=workflow_type,
                                    conversation_id=conversation_id,
                                    effort=effort,
                                )
                                # Keep X-AGY-Budget-Action="downgraded" so eval-runner and
                                # evalScoring classify this as a budget downgrade rather than a
                                # Model Armor block; X-AGY-Served-Model stays requested_model
                                # because no upstream model was called.
                                downgrade_block_headers: Dict[str, str] = _build_rejection_headers(
                                    "EVAL_BUDGET_DOWNGRADE_BLOCKED",
                                    triggered_scope,
                                    request_id=request_id,
                                    trace_id=trace_id,
                                    extra={
                                        "Retry-After": str(retry_after_sec),
                                        "X-AGY-Requested-Model": requested_model,
                                        "X-AGY-Served-Model": requested_model,
                                        "X-AGY-Downgrade-Target": downgrade_target,
                                        "X-AGY-Budget-Action": "downgraded",
                                    },
                                )
                                raise HTTPException(
                                    status_code=429,
                                    detail=(
                                        f"EVAL_BUDGET_DOWNGRADE_BLOCKED: {scope_label_human} "
                                        f"reached its downgrade threshold at scope "
                                        f"'{triggered_scope}' ({usage_summary}; would route "
                                        f"'{requested_model}' to '{downgrade_target}'; resets "
                                        f"{reset_cadence} in {org_tz_name}). Evaluation calls are "
                                        f"not switched to another model. "
                                        f"{topup_hint}"
                                        f"(request_id={request_id})"
                                    ),
                                    headers=downgrade_block_headers,
                                )
                            served_model = downgrade_target
                            data["model"] = served_model
                            downgraded = True
                            logger.info(
                                "Downgraded request %s for %s (%s=%d%%): %s -> %s",
                                request_id,
                                hierarchy["user_email"],
                                triggered_scope,
                                highest_pct,
                                requested_model,
                                served_model,
                            )
                        else:
                            effective_action = "ALLOW"
                            downgraded = False

            served_model_cfg = (
                model_cfg
                if served_model == routing_model
                else await self._get_model_config(served_model)
            )
            effective_cached_share = cached_share if served_model == requested_model else 0.0
            # When remaining user budget is tight, proportionally cap outgoing max_tokens / maxOutputTokens
            # so a single request cannot generate unbounded output past the remaining cap.
            self._cap_outgoing_output_tokens_for_remaining_budget(
                data,
                served_model=served_model,
                served_model_cfg=served_model_cfg,
                user_snapshot=user_snapshot,
                effective_reserved_micro=effective_reserved_micro,
                prompt_est_input_tokens=prompt_est_input_tokens,
                call_type=call_type,
                cached_share=effective_cached_share,
            )
            egress_boundary, wire_protocol = self._extract_model_routing_metadata(served_model_cfg)
            fallback_req_proto = self._infer_request_wire_protocol(
                data, call_type, served_model_cfg
            )
            resolved_fallbacks = await self._resolve_fallback_models(
                data=data,
                served_model=served_model,
                served_model_cfg=served_model_cfg,
                hierarchy=hierarchy,
                effective_allowed=effective_allowed,
                max_cost_usd=max_cost_usd_per_request,
                ops_cfg=ops_cfg,
                req_wire_protocol=fallback_req_proto,
                authorized_team_ids=authorized_team_ids,
                payload_bytes=prompt_payload_bytes,
            )
            if wants_web_search:
                resolved_fallbacks = [
                    m for m in resolved_fallbacks if "gemini" in str(m or "").lower() and "embedding" not in str(m or "").lower()
                ]
            fallback_models = self._set_request_fallbacks(
                data,
                call_type,
                resolved_fallbacks,
            )

            dep_cfg: Optional[Dict[str, str]] = None
            if (
                isinstance(served_model_cfg, dict)
                and str(served_model_cfg.get("lifecycle_status") or "").strip().lower() == "deprecated"
            ):
                dep_cfg = served_model_cfg
            elif (
                isinstance(model_cfg, dict)
                and str(model_cfg.get("lifecycle_status") or "").strip().lower() == "deprecated"
            ):
                dep_cfg = model_cfg
            model_deprecated = dep_cfg is not None
            deprecation_notice = (
                str(dep_cfg.get("deprecation_notice") or "").strip() or None
                if dep_cfg is not None
                else None
            )
            replacement_model_id = (
                str(dep_cfg.get("replacement_model_id") or "").strip() or None
                if dep_cfg is not None
                else None
            )

            if span is not None:
                try:
                    span.set_attribute("agy.budget.action", effective_action)
                    span.set_attribute("agy.budget.triggered_scope", triggered_scope)
                    span.set_attribute("agy.budget.highest_pct", highest_pct)
                    span.set_attribute("agy.budget.check_ms", budget_check_ms)
                    span.set_attribute("agy.served_model", served_model)
                    if shadow_decision:
                        span.set_attribute("agy.budget.shadow_decision", shadow_decision)
                    if egress_boundary:
                        span.set_attribute("agy.egress_boundary", egress_boundary)
                    if wire_protocol:
                        span.set_attribute("agy.wire_protocol", wire_protocol)
                except Exception:
                    pass

        # Attach tracking state in metadata for post-call settlement & headers
        client_version = _extract_client_version(data)
        programming_language = _extract_programming_language(data)
        declared_mcp_servers = dict(req_tool_meta.get("declared_mcp_servers") or {})
        if declared_mcp_servers:
            _sync_metadata_key(
                data,
                "_agy_declared_mcp_servers",
                _InternalMcpServersDict(declared_mcp_servers),
            )
        ctx = _RequestState({
            "request_id": request_id,
            "trace_id": trace_id,
            "span_id": span_id,
            "hierarchy": hierarchy,
            "org_id": hierarchy["org_id"],
            "bu_id": hierarchy["bu_id"],
            "team_id": hierarchy["team_id"],
            "user_id": hierarchy["user_id"],
            "requested_model": requested_model,
            "served_model": served_model,
            "effort": effort,
            "skip_user_scopes": is_eval_key,
            "audit_is_test": audit_is_test,
            "audit_is_eval": audit_is_eval,
            "audit_test_actor_email": audit_test_actor_email,
            "fallback_models": fallback_models,
            "egress_boundary": egress_boundary,
            "wire_protocol": wire_protocol
            or ("openai_responses" if fallback_req_proto == "openai_responses" else None),
            "request_wire_protocol": fallback_req_proto,
            "budget_action": effective_action,
            "shadow_decision": shadow_decision,
            "downgraded": downgraded,
            "triggered_scope": triggered_scope,
            "model_deprecated": model_deprecated,
            "deprecation_notice": deprecation_notice,
            "replacement_model_id": replacement_model_id,
            "user_monthly_spend_usd": user_snapshot.get("user_monthly_spend_usd"),
            "user_monthly_limit_usd": user_snapshot.get("user_monthly_limit_usd"),
            "user_monthly_uncapped": bool(user_snapshot.get("user_monthly_uncapped", False)),
            "user_monthly_pct": user_snapshot.get("user_monthly_pct"),
            "user_daily_spend_usd": user_snapshot.get("user_daily_spend_usd"),
            "user_daily_limit_usd": user_snapshot.get("user_daily_limit_usd"),
            "user_daily_pct": user_snapshot.get("user_daily_pct"),
            "client_surface": client_surface,
            "client_version": client_version,
            "programming_language": programming_language,
            "client_ip_hash": client_ip_hash,
            "auth_method": auth_method,
            "repo_slug": repo_slug,
            "project_tag": project_tag,
            "workflow_type": workflow_type,
            "conversation_id": conversation_id,
            "chat_id": chat_id,
            "cached_share": effective_cached_share,
            "_prompt_is_contents": isinstance(data.get("contents"), list),
            "_has_cache_points": bool(data.get("cache_control_injection_points")),
            "_web_search_queries": [],
            "budget_check_ms": budget_check_ms,
            "ttft_ms": None,
            "declared_tool_count": req_tool_meta["declared_tool_count"],
            "declared_mcp_tool_count": req_tool_meta["declared_mcp_tool_count"],
            "tool_schema_est_tokens": req_tool_meta["tool_schema_est_tokens"],
            "declared_mcp_servers": declared_mcp_servers,
            "request_tool_results": req_tool_meta["tool_results"],
            "reserved_micro_usd": effective_reserved_micro,
            "reservation_micro_usd": effective_reserved_micro,
            "prompt_est_input_tokens": prompt_est_input_tokens,
            "est_tokens": est_tokens,
            "tpm_minute_bucket": tpm_minute_bucket,
            "streamed_output_chars": 0,
            "streamed_thinking_chars": 0,
            "response_output_chars": 0,
            "_stream_completed": False,
            "start_ts": now_utc.timestamp(),
            "started_at_ms": int(time.time() * 1000),
            "now_iso": now_utc.isoformat(),
            "org_tz": org_tz_name,
            "billing_cycle_start_day": billing_cycle_start_day,
            "fail_open": False,
            "_settled": False,
            "_finops_emitted": False,
        })
        self._register_trusted_ctx(ctx, data)
        return data

    async def async_post_call_success_hook(
        self,
        data: Dict[str, Any],
        user_api_key_dict: Any,
        response: Any,
        **kwargs: Any,
    ) -> Any:
        """Capture pre-redaction usage & proposed tool calls before `turn_off_message_logging` strips them."""
        if isinstance(data, dict) and response is not None and response != "redacted-by-litellm":
            raw_ctx = self._resolve_trusted_ctx(data)
            sync_wire_proto = (
                (raw_ctx.get("request_wire_protocol") or raw_ctx.get("wire_protocol"))
                if raw_ctx is not None
                else self._infer_request_wire_protocol(
                    data, str(kwargs.get("call_type") or ""), None
                )
            )
            usage_details = self._extract_usage_details(response, wire_protocol=sync_wire_proto)
            if (
                usage_details["input_tokens"]
                or usage_details["output_tokens"]
                or usage_details["cached_tokens"]
                or usage_details["thinking_tokens"]
                or usage_details["cache_creation_tokens"]
            ):
                internal_sync_usage = _InternalUsageDict(usage_details)
                if raw_ctx is not None:
                    raw_ctx["_sync_usage"] = internal_sync_usage
                _sync_metadata_key(data, "_agy_sync_usage", internal_sync_usage)
            if raw_ctx is not None:
                _record_web_search_queries(raw_ctx, response)
                out_c, think_c = self._count_frame_chars_breakdown(response)
                if out_c > 0:
                    raw_ctx["response_output_chars"] = max(
                        int(raw_ctx.get("response_output_chars") or 0), out_c
                    )
                if think_c > 0:
                    raw_ctx["streamed_thinking_chars"] = max(
                        int(raw_ctx.get("streamed_thinking_chars") or 0), think_c
                    )
            proposed_tools = _extract_response_tool_calls(response)
            if proposed_tools:
                internal_sync_tools = _InternalToolCallsList(proposed_tools)
                if raw_ctx is not None:
                    raw_ctx["_sync_tool_calls"] = internal_sync_tools
                _sync_metadata_key(data, "_agy_sync_tool_calls", internal_sync_tools)
        return response

    @staticmethod
    def _count_frame_chars_breakdown(frame: Any) -> Tuple[int, int]:
        """Count `(output_chars, thinking_chars)` across GenAI, OpenAI, and Anthropic frames.

        Includes visible text, tool-call names & argument JSON/deltas (`tool_calls[].function.arguments`,
        Anthropic `partial_json`, GenAI `functionCall.args`), and reasoning/thinking deltas
        (`reasoning_content`, `reasoning`, `thinking`, GenAI `parts[].thought == True`).
        """
        if frame is None or frame == "redacted-by-litellm":
            return 0, 0
        output_chars = 0
        thinking_chars = 0

        def _val_char_len(val: Any) -> int:
            if val is None or val == "redacted-by-litellm":
                return 0
            if isinstance(val, str):
                return len(val)
            try:
                return len(json.dumps(val, ensure_ascii=False, default=str))
            except Exception:
                return len(str(val))

        # 1. Google GenAI candidates[].content.parts[]
        cands = _safe_field(frame, "candidates")
        if isinstance(cands, list):
            for cand in cands:
                content = _safe_field(cand, "content")
                parts = _safe_field(content, "parts")
                if not isinstance(parts, list):
                    continue
                for part in parts:
                    is_thought = _safe_field(part, "thought") is True
                    txt = _safe_field(part, "text")
                    if isinstance(txt, str) and txt != "redacted-by-litellm":
                        if is_thought:
                            thinking_chars += len(txt)
                        else:
                            output_chars += len(txt)
                    fc = _safe_field(part, "functionCall") or _safe_field(part, "function_call")
                    if fc is not None:
                        fn_name = _safe_field(fc, "name")
                        if isinstance(fn_name, str):
                            output_chars += len(fn_name)
                        fn_args = _safe_field(fc, "args")
                        if fn_args is not None:
                            output_chars += _val_char_len(fn_args)
                    ec = _safe_field(part, "executableCode") or _safe_field(part, "executable_code")
                    if ec is not None:
                        code = _safe_field(ec, "code")
                        if isinstance(code, str):
                            output_chars += len(code)

        # 2. OpenAI Chat Completions choices[].delta / choices[].message
        choices = _safe_field(frame, "choices")
        if isinstance(choices, list):
            for ch in choices:
                delta = _safe_field(ch, "delta") or _safe_field(ch, "message")
                if delta is None:
                    continue
                content = _safe_field(delta, "content")
                if isinstance(content, str) and content != "redacted-by-litellm":
                    output_chars += len(content)
                elif isinstance(content, list):
                    for blk in content:
                        btxt = _safe_field(blk, "text")
                        if isinstance(btxt, str):
                            output_chars += len(btxt)
                for rkey in ("reasoning_content", "reasoning", "thinking"):
                    rval = _safe_field(delta, rkey)
                    if isinstance(rval, str) and rval != "redacted-by-litellm":
                        thinking_chars += len(rval)
                tcs = _safe_field(delta, "tool_calls")
                if isinstance(tcs, list):
                    for tc in tcs:
                        fn = _safe_field(tc, "function")
                        if fn is not None:
                            fn_name = _safe_field(fn, "name")
                            if isinstance(fn_name, str):
                                output_chars += len(fn_name)
                            fn_args = _safe_field(fn, "arguments")
                            if fn_args is not None:
                                output_chars += _val_char_len(fn_args)
                legacy_fc = _safe_field(delta, "function_call")
                if legacy_fc is not None:
                    fn_name = _safe_field(legacy_fc, "name")
                    if isinstance(fn_name, str):
                        output_chars += len(fn_name)
                    fn_args = _safe_field(legacy_fc, "arguments")
                    if fn_args is not None:
                        output_chars += _val_char_len(fn_args)

        # 3. Anthropic streaming content_block_delta / content_block_start and non-stream content[]
        frame_type = str(_safe_field(frame, "type") or "").strip().lower()
        if frame_type == "content_block_delta":
            delta = _safe_field(frame, "delta")
            if delta is not None:
                delta_type = str(_safe_field(delta, "type") or "").strip().lower()
                think_txt = _safe_field(delta, "thinking")
                if isinstance(think_txt, str):
                    thinking_chars += len(think_txt)
                txt = _safe_field(delta, "text")
                if isinstance(txt, str):
                    if delta_type == "thinking_delta" and not think_txt:
                        thinking_chars += len(txt)
                    else:
                        output_chars += len(txt)
                pjson = _safe_field(delta, "partial_json")
                if isinstance(pjson, str):
                    output_chars += len(pjson)
        elif frame_type == "content_block_start":
            cb = _safe_field(frame, "content_block")
            if cb is not None:
                cb_type = str(_safe_field(cb, "type") or "").strip().lower()
                if cb_type == "thinking":
                    ttxt = _safe_field(cb, "thinking") or _safe_field(cb, "text")
                    if isinstance(ttxt, str):
                        thinking_chars += len(ttxt)
                elif cb_type == "tool_use":
                    tname = _safe_field(cb, "name")
                    if isinstance(tname, str):
                        output_chars += len(tname)
                    tinp = _safe_field(cb, "input")
                    if isinstance(tinp, dict) and tinp:
                        output_chars += _val_char_len(tinp)
                else:
                    txt = _safe_field(cb, "text")
                    if isinstance(txt, str):
                        output_chars += len(txt)

        content_blocks = _safe_field(frame, "content")
        if isinstance(content_blocks, list):
            for blk in content_blocks:
                blk_type = str(_safe_field(blk, "type") or "").strip().lower()
                if blk_type == "thinking":
                    ttxt = _safe_field(blk, "thinking") or _safe_field(blk, "text")
                    if isinstance(ttxt, str) and ttxt != "redacted-by-litellm":
                        thinking_chars += len(ttxt)
                elif blk_type == "tool_use":
                    tname = _safe_field(blk, "name")
                    if isinstance(tname, str):
                        output_chars += len(tname)
                    tinp = _safe_field(blk, "input")
                    if tinp is not None:
                        output_chars += _val_char_len(tinp)
                else:
                    txt = _safe_field(blk, "text")
                    if isinstance(txt, str) and txt != "redacted-by-litellm":
                        output_chars += len(txt)

        # 4. OpenAI Responses API streaming delta frames and non-stream output[]
        if frame_type in (
            "response.output_text.delta",
            "response.refusal.delta",
            "response.function_call_arguments.delta",
            "response.mcp_call_arguments.delta",
            "response.custom_tool_call_input.delta",
        ):
            r_delta = _safe_field(frame, "delta")
            if isinstance(r_delta, str) and r_delta != "redacted-by-litellm":
                output_chars += len(r_delta)
        elif frame_type in (
            "response.reasoning_summary_text.delta",
            "response.reasoning_text.delta",
        ):
            r_delta = _safe_field(frame, "delta")
            if isinstance(r_delta, str) and r_delta != "redacted-by-litellm":
                thinking_chars += len(r_delta)

        output_items = _safe_field(frame, "output")
        if isinstance(output_items, list):
            for item in output_items:
                item_type = str(_safe_field(item, "type") or "").strip().lower()
                if item_type in ("function_call", "mcp_call"):
                    tname = _safe_field(item, "name")
                    if isinstance(tname, str):
                        output_chars += len(tname)
                    targs = _safe_field(item, "arguments")
                    if targs is None:
                        targs = _safe_field(item, "input")
                    if targs is not None:
                        output_chars += _val_char_len(targs)
                elif item_type == "reasoning":
                    summary = _safe_field(item, "summary")
                    if isinstance(summary, list):
                        for blk in summary:
                            stxt = _safe_field(blk, "text")
                            if isinstance(stxt, str) and stxt != "redacted-by-litellm":
                                thinking_chars += len(stxt)
                else:
                    icontent = _safe_field(item, "content")
                    if isinstance(icontent, list):
                        for blk in icontent:
                            for tkey in ("text", "refusal"):
                                btxt = _safe_field(blk, tkey)
                                if isinstance(btxt, str) and btxt != "redacted-by-litellm":
                                    output_chars += len(btxt)

        return output_chars, thinking_chars

    async def async_post_call_streaming_iterator_hook(
        self,
        user_api_key_dict: Any,
        response: Any,
        request_data: Dict[str, Any],
        **kwargs: Any,
    ) -> AsyncGenerator[Any, None]:
        """Track TTFT, decode UTF-8 safely, scan SSE frames, and settle partially on any mid-stream abort."""
        completed_normally = False
        caught_exc: Optional[BaseException] = None
        req_data = request_data if isinstance(request_data, dict) else {}
        ctx = self._resolve_trusted_ctx(req_data)
        utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        sse_buffer = ""
        saw_bytes = False
        streamed_output_chars = 0
        streamed_thinking_chars = 0
        stream_error: Optional[Tuple[int, str, str]] = None
        genai_stream_tools: List[Dict[str, Any]] = []
        openai_stream_tools: Dict[int, Dict[str, Any]] = {}

        def _record_stream_error_frame(frame: Any) -> None:
            nonlocal stream_error
            if stream_error is not None:
                return
            extracted = _extract_stream_error(frame)
            if extracted is not None:
                stream_error = extracted
                if ctx is not None:
                    ctx["_stream_error"] = extracted
                    ctx["_error_code"] = extracted[1]

        def _record_frame_chars(frame: Any) -> None:
            nonlocal streamed_output_chars, streamed_thinking_chars
            out_c, think_c = self._count_frame_chars_breakdown(frame)
            if out_c > 0:
                streamed_output_chars += out_c
            if think_c > 0:
                streamed_thinking_chars += think_c
            if ctx is not None:
                ctx["streamed_output_chars"] = streamed_output_chars
                ctx["streamed_thinking_chars"] = streamed_thinking_chars

        def _flush_sse_event(raw_ev: str) -> None:
            data_lines = [
                ln[5:].lstrip(" ") for ln in raw_ev.splitlines() if ln.startswith("data:")
            ]
            if not data_lines:
                return
            payload_str = "\n".join(data_lines).strip()
            if not payload_str or payload_str == "[DONE]":
                return
            try:
                parsed = json.loads(payload_str)
            except json.JSONDecodeError:
                return
            _record_stream_error_frame(parsed)
            _record_frame_chars(parsed)
            _merge_stream_usage(req_data, parsed, ctx=ctx)
            _record_web_search_queries(ctx, parsed)
            _scan_sse_payload_for_tools(parsed, genai_stream_tools, openai_stream_tools, req_data)

        async def _emit_stream_terminal_row(
            target_ctx: Dict[str, Any],
            *,
            http_status: int,
            error_code: str,
            message: str,
            tokens: Tuple[int, int, int, int],
            cost_micro: int,
            cache_creation_tokens: int = 0,
            web_search_queries: int = 0,
        ) -> None:
            if not _claim_finops_emit(target_ctx):
                return
            if isinstance(target_ctx, _RequestState):
                self._pop_trusted_ctx(target_ctx)
            latency_ms = max(
                int(time.time() * 1000) - int(target_ctx.get("started_at_ms") or 0), 0
            )
            ma_ms = self._extract_model_armor_ms(request_data, ctx=target_ctx)
            dc_declared_count = int(target_ctx.get("declared_tool_count") or 0)
            dc_schema_tokens = int(target_ctx.get("tool_schema_est_tokens") or 0)
            dc_tool_results = list(target_ctx.get("request_tool_results") or [])
            dc_served_model = str(
                target_ctx.get("served_model")
                or target_ctx.get("requested_model")
                or ""
            )
            dc_client_surface = str(target_ctx.get("client_surface") or "antigravity")
            dc_auth_method = str(target_ctx.get("auth_method") or "virtual_key")
            try:
                await asyncio.shield(
                    self._emit_policy_rejection_telemetry(
                        request_id=str(target_ctx.get("request_id") or ""),
                        trace_id=str(target_ctx.get("trace_id") or ""),
                        span_id=str(target_ctx.get("span_id") or ""),
                        hierarchy=target_ctx["hierarchy"],
                        requested_model=str(target_ctx.get("requested_model") or ""),
                        served_model=dc_served_model,
                        triggered_scope=str(target_ctx.get("triggered_scope") or ""),
                        http_status=http_status,
                        error_code=error_code,
                        client_surface=dc_client_surface,
                        auth_method=dc_auth_method,
                        latency_ms=latency_ms,
                        budget_check_ms=target_ctx.get("budget_check_ms"),
                        model_armor_ms=ma_ms,
                        budget_action=str(target_ctx.get("budget_action") or "ALLOW"),
                        message=message,
                        tokens=tokens,
                        cost_usd=cost_micro / MICRO_USD,
                        declared_tool_count=dc_declared_count or None,
                        tool_schema_est_tokens=dc_schema_tokens or None,
                        repo_slug=target_ctx.get("repo_slug"),
                        project_tag=target_ctx.get("project_tag"),
                        workflow_type=target_ctx.get("workflow_type"),
                        conversation_id=target_ctx.get("conversation_id"),
                        effort=target_ctx.get("effort"),
                        cache_creation_tokens=cache_creation_tokens,
                        web_search_queries=web_search_queries,
                    )
                )
            except BaseException:
                pass
            if http_status == 499 and dc_tool_results and self._has_tool_sink():
                try:
                    self._enqueue_telemetry(
                        lambda: self._emit_tool_usage_rows(
                            request_id=str(target_ctx.get("request_id") or ""),
                            trace_id=str(target_ctx.get("trace_id") or ""),
                            hierarchy=target_ctx["hierarchy"],
                            served_model=dc_served_model,
                            client_surface=dc_client_surface,
                            auth_method=dc_auth_method,
                            cost_usd=cost_micro / MICRO_USD,
                            declared_tool_count=dc_declared_count,
                            tool_schema_est_tokens=dc_schema_tokens,
                            proposed_tools=[],
                            tool_results=dc_tool_results,
                            repo_slug=target_ctx.get("repo_slug"),
                            project_tag=target_ctx.get("project_tag"),
                            workflow_type=target_ctx.get("workflow_type"),
                            conversation_id=target_ctx.get("conversation_id"),
                            client_version=target_ctx.get("client_version"),
                            programming_language=target_ctx.get("programming_language"),
                            declared_mcp_servers=target_ctx.get("declared_mcp_servers")
                            or _lookup_metadata_key(req_data, "_agy_declared_mcp_servers"),
                        ),
                        label="BigQuery gateway_wire tool telemetry insert on 499 disconnect",
                        client=self._bq_client or "local_relay",
                    )
                except BaseException:
                    pass

        try:
            async for chunk in response:
                if ctx is not None and ctx.get("ttft_ms") is None:
                    ctx["ttft_ms"] = max(
                        int(time.time() * 1000) - int(ctx.get("started_at_ms") or 0), 0
                    )
                if isinstance(chunk, (bytes, bytearray)):
                    saw_bytes = True
                    sse_buffer += utf8_decoder.decode(bytes(chunk), final=False)
                    parts = _SSE_EVENT_SPLIT_RE.split(sse_buffer)
                    sse_buffer = parts.pop()
                    for ev in parts:
                        if ev.strip():
                            _flush_sse_event(ev)
                elif isinstance(chunk, str):
                    sse_buffer += chunk
                    parts = _SSE_EVENT_SPLIT_RE.split(sse_buffer)
                    sse_buffer = parts.pop()
                    for ev in parts:
                        if ev.strip():
                            _flush_sse_event(ev)
                else:
                    _record_stream_error_frame(chunk)
                    _record_frame_chars(chunk)
                    _merge_stream_usage(req_data, chunk, ctx=ctx)
                    _record_web_search_queries(ctx, chunk)
                    _scan_sse_payload_for_tools(chunk, genai_stream_tools, openai_stream_tools, req_data)
                yield chunk
            if saw_bytes:
                tail = utf8_decoder.decode(b"", final=True)
                if tail:
                    sse_buffer += tail
            if sse_buffer.strip():
                _flush_sse_event(sse_buffer)
            merged_stream_tools = [
                {k: v for k, v in item.items() if not k.startswith("_")}
                for item in genai_stream_tools
            ]
            for idx in sorted(openai_stream_tools.keys()):
                item = openai_stream_tools[idx]
                if item.get("tool_name"):
                    merged_stream_tools.append(
                        {k: v for k, v in item.items() if not k.startswith("_")}
                    )
            if merged_stream_tools:
                internal_stream_tools = _InternalToolCallsList(merged_stream_tools)
                if ctx is not None:
                    ctx["_stream_tool_calls"] = internal_stream_tools
                _sync_metadata_key(req_data, "_agy_stream_tool_calls", internal_stream_tools)
            if ctx is not None:
                ctx["streamed_output_chars"] = streamed_output_chars
                ctx["streamed_thinking_chars"] = streamed_thinking_chars
                ctx["_stream_completed"] = True
            completed_normally = True
        except BaseException as exc:
            caught_exc = exc
            raise
        finally:
            if completed_normally:
                ctx_now = self._resolve_trusted_ctx(request_data) or ctx
                eff_stream_err = stream_error or (
                    ctx_now.get("_stream_error") if ctx_now is not None else None
                )
                if ctx_now is not None and eff_stream_err is not None:
                    served_model = str(
                        ctx_now.get("served_model")
                        or ctx_now.get("requested_model")
                        or "unknown"
                    )
                    stream_usage = _resolve_trusted_stream_usage(req_data, ctx=ctx_now)
                    usage_info = self._extract_usage_details(
                        None,
                        stream_usage=stream_usage,
                        wire_protocol=ctx_now.get("request_wire_protocol")
                        or ctx_now.get("wire_protocol"),
                    )
                    err_cost_micro, err_tokens, err_tpm_tokens = (
                        self._compute_stream_error_settlement(
                            served_model=served_model,
                            streamed_output_chars=streamed_output_chars,
                            streamed_thinking_chars=streamed_thinking_chars,
                            usage_info=usage_info,
                        )
                    )
                    ctx_now["_stream_error"] = eff_stream_err
                    ctx_now["_error_code"] = str(eff_stream_err[1])
                    ctx_now["_partial_settled_cost_micro"] = err_cost_micro
                    ctx_now["_partial_settled_tokens"] = err_tokens
                    if not ctx_now.get("_settled"):
                        try:
                            ctx_now["_actual_tokens_for_tpm"] = err_tpm_tokens
                            await asyncio.shield(
                                self._settle_once(ctx_now, actual_micro_usd=err_cost_micro)
                            )
                        except BaseException:
                            pass
                    if not ctx_now.get("_finops_emitted"):
                        await _emit_stream_terminal_row(
                            ctx_now,
                            http_status=int(eff_stream_err[0]),
                            error_code=str(eff_stream_err[1]),
                            message="Upstream error frame received inside stream",
                            tokens=err_tokens,
                            cost_micro=err_cost_micro,
                        )
                elif ctx_now is not None and not ctx_now.get("_settled"):
                    self._schedule_stream_settle_watchdog(ctx_now, req_data)
            else:
                ctx_now = self._resolve_trusted_ctx(request_data) or ctx
                if ctx_now is not None and ctx_now:
                    is_client_disconnect = caught_exc is None or isinstance(
                        caught_exc, (GeneratorExit, asyncio.CancelledError)
                    )
                    if saw_bytes:
                        tail_dc = utf8_decoder.decode(b"", final=True)
                        if tail_dc:
                            sse_buffer += tail_dc
                    if sse_buffer.strip():
                        _flush_sse_event(sse_buffer)
                    ctx_now["streamed_output_chars"] = streamed_output_chars
                    ctx_now["streamed_thinking_chars"] = streamed_thinking_chars

                    eff_stream_err = stream_error or ctx_now.get("_stream_error")
                    partial_cost_micro = 0
                    partial_tokens: Tuple[int, int, int, int] = (0, 0, 0, 0)
                    partial_total_tokens_for_tpm = 0
                    partial_cache_create_t = 0

                    served_model = str(
                        ctx_now.get("served_model")
                        or ctx_now.get("requested_model")
                        or "unknown"
                    )
                    stream_usage = _resolve_trusted_stream_usage(req_data, ctx=ctx_now)
                    usage_info = self._extract_usage_details(
                        None,
                        stream_usage=stream_usage,
                        wire_protocol=ctx_now.get("request_wire_protocol")
                        or ctx_now.get("wire_protocol"),
                    )
                    in_t = usage_info["input_tokens"]
                    out_t = usage_info["output_tokens"]
                    cache_t = usage_info["cached_tokens"]
                    think_t = usage_info["thinking_tokens"]
                    cache_create_t = usage_info["cache_creation_tokens"]
                    cache_create_1h_t = int(usage_info.get("cache_creation_1h_tokens") or 0)
                    usage_fmt = usage_info["usage_format"]
                    has_usage = bool(in_t or out_t or cache_t or think_t or cache_create_t)
                    has_streamed_work = (
                        has_usage
                        or streamed_output_chars > 0
                        or streamed_thinking_chars > 0
                    )

                    if eff_stream_err is not None or not is_client_disconnect:
                        # Upstream mid-stream error (SSE error frame or raised exception):
                        # refund the prompt hold and charge strictly for delivered output/thinking
                        # tokens ($0 when nothing was sent yet).
                        partial_cost_micro, partial_tokens, partial_total_tokens_for_tpm = (
                            self._compute_stream_error_settlement(
                                served_model=served_model,
                                streamed_output_chars=streamed_output_chars,
                                streamed_thinking_chars=streamed_thinking_chars,
                                usage_info=usage_info if has_usage else None,
                            )
                        )
                        if eff_stream_err is not None:
                            ctx_now["_stream_error"] = eff_stream_err
                            ctx_now["_error_code"] = str(eff_stream_err[1])
                        elif caught_exc is not None:
                            exc_status, exc_code = _extract_failure_status_and_code(caught_exc)
                            ctx_now["_stream_error"] = (
                                exc_status,
                                exc_code,
                                str(caught_exc or "")[:300],
                            )
                            ctx_now["_error_code"] = exc_code
                    elif has_streamed_work or is_client_disconnect:
                        if not has_usage:
                            in_t = int(ctx_now.get("prompt_est_input_tokens") or 0)
                            if in_t > 0:
                                try:
                                    cached_share = await asyncio.shield(
                                        self._lookup_cached_share_best_effort(
                                            ctx_now, served_model
                                        )
                                    )
                                except BaseException:
                                    cached_share = 0.0
                                cache_t = int(round(in_t * cached_share))
                            out_t = (
                                (streamed_output_chars + 3) // 4
                                if streamed_output_chars > 0
                                else 0
                            )
                            think_t = (
                                (streamed_thinking_chars + 3) // 4
                                if streamed_thinking_chars > 0
                                else 0
                            )
                            usage_fmt = "genai"
                            ctx_now["_usage_estimated"] = True
                        if in_t or out_t or cache_t or think_t or cache_create_t:
                            pricing_ovr = self._lookup_cached_model_pricing(served_model)
                            partial_cost_micro = self._compute_cost_micro_usd(
                                served_model,
                                in_t,
                                out_t,
                                cache_t,
                                think_t,
                                pricing_override=pricing_ovr,
                                usage_format=usage_fmt,
                                cache_creation_tokens=cache_create_t,
                                cache_creation_1h_tokens=cache_create_1h_t if has_usage else 0,
                            )
                            partial_cache_create_t = (
                                self._effective_cache_creation_tokens(
                                    served_model,
                                    in_t,
                                    cache_t,
                                    cache_create_t,
                                    usage_format=usage_fmt,
                                    pricing_override=pricing_ovr,
                                )
                                if has_usage
                                else 0
                            )
                            partial_tokens = (
                                in_t,
                                cache_t,
                                _exclusive_output_tokens(out_t, think_t, usage_fmt),
                                think_t,
                            )
                            partial_total_tokens_for_tpm = _total_tokens_for_tpm(
                                in_t, out_t, cache_t, think_t, cache_create_t, usage_fmt
                            )
                    if (eff_stream_err is not None or not is_client_disconnect) and partial_cost_micro > 0:
                        ctx_now["_partial_settled_cost_micro"] = partial_cost_micro
                        ctx_now["_partial_settled_tokens"] = partial_tokens
                    if not ctx_now.get("_settled"):
                        try:
                            ctx_now["_actual_tokens_for_tpm"] = partial_total_tokens_for_tpm
                            await asyncio.shield(
                                self._settle_once(
                                    ctx_now,
                                    actual_micro_usd=partial_cost_micro,
                                )
                            )
                        except BaseException:
                            pass
                    if eff_stream_err is not None and not ctx_now.get("_finops_emitted"):
                        await _emit_stream_terminal_row(
                            ctx_now,
                            http_status=int(eff_stream_err[0]),
                            error_code=str(eff_stream_err[1]),
                            message="Upstream error frame received inside stream",
                            tokens=partial_tokens,
                            cost_micro=partial_cost_micro,
                        )
                    elif is_client_disconnect and eff_stream_err is None and not ctx_now.get("_finops_emitted"):
                        await _emit_stream_terminal_row(
                            ctx_now,
                            http_status=499,
                            error_code="CLIENT_DISCONNECTED",
                            message="Client disconnected mid-stream",
                            tokens=partial_tokens,
                            cost_micro=partial_cost_micro,
                            cache_creation_tokens=partial_cache_create_t,
                        )
                    elif not is_client_disconnect and not ctx_now.get("_finops_emitted"):
                        # Keep ctx open so async_post_call_failure_hook emits the failure row,
                        # and schedule the watchdog as a fallback if LiteLLM skips that hook.
                        self._schedule_stream_settle_watchdog(ctx_now, req_data)

    async def async_post_call_response_headers_hook(
        self,
        data: Dict[str, Any],
        user_api_key_dict: Any,
        response: Any,
        request_headers: Optional[Dict[str, str]] = None,
        **kwargs: Any,
    ) -> Dict[str, str]:
        ctx = self._resolve_trusted_ctx(data)
        if not ctx:
            return {}
        if response is not None and response != "redacted-by-litellm":
            actual_served, _ = await self._resolve_actual_served_model(
                response, str(ctx.get("served_model", ""))
            )
            if actual_served and actual_served != ctx.get("served_model"):
                ctx["served_model"] = actual_served
        headers: Dict[str, str] = {
            "X-AGY-Requested-Model": str(ctx.get("requested_model", "")),
            "X-AGY-Served-Model": str(ctx.get("served_model", "")),
            "X-AGY-Request-Id": str(ctx.get("request_id", "")),
            "X-AGY-Trace-Id": str(ctx.get("trace_id", "")),
        }
        action_raw = str(ctx.get("budget_action") or "").upper()
        if action_raw == "DOWNGRADE":
            headers["X-AGY-Budget-Action"] = "downgraded"
            headers["X-AGY-Triggered-Scope"] = str(ctx.get("triggered_scope", ""))
        elif action_raw == "BLOCK":
            headers["X-AGY-Budget-Action"] = "blocked"
            headers["X-AGY-Triggered-Scope"] = str(ctx.get("triggered_scope", ""))
        else:
            headers["X-AGY-Budget-Action"] = "allowed"
        shadow_decision = ctx.get("shadow_decision")
        if shadow_decision:
            headers["X-AGY-Shadow-Decision"] = str(shadow_decision)
            if ctx.get("triggered_scope"):
                headers["X-AGY-Triggered-Scope"] = str(ctx.get("triggered_scope", ""))
        if ctx.get("model_deprecated"):
            headers["Deprecation"] = "true"
            if ctx.get("replacement_model_id"):
                headers["X-AGY-Replacement-Model"] = str(ctx["replacement_model_id"]).strip()
            if ctx.get("deprecation_notice"):
                clean_notice = re.sub(r"[\r\n]+", " ", str(ctx["deprecation_notice"])).strip()
                if clean_notice:
                    headers["X-AGY-Deprecation-Notice"] = clean_notice[:256]
        self._append_user_budget_headers(headers, ctx)
        return headers

    async def async_post_call_failure_hook(
        self,
        request_data: Dict[str, Any],
        original_exception: Exception,
        user_api_key_dict: Any,
        traceback_str: Optional[str] = None,
        **kwargs: Any,
    ) -> Optional[HTTPException]:
        """Called once when a request has failed for good, after every retry and fallback."""
        ctx = self._resolve_trusted_ctx(request_data, pop_on_final=True)
        if ctx is not None:
            await self._finish_failed_request(ctx, request_data, original_exception)
        return None

    @staticmethod
    def _lookup_litellm_model_cost(norm_model: str) -> Optional[Tuple[float, float, float]]:
        """Look up per-1M token (input, output, cached_input) pricing from `litellm.model_cost`."""
        if not norm_model:
            return None
        try:
            litellm_mod = sys.modules.get("litellm")
            if litellm_mod is None:
                import litellm as litellm_mod  # type: ignore[import-not-found,no-redef]
            cost_map = getattr(litellm_mod, "model_cost", None)
        except Exception:
            cost_map = None
        if not isinstance(cost_map, Mapping) or not cost_map:
            return None
        for key in (
            f"vertex_ai/{norm_model}",
            f"vertex_ai/global/{norm_model}",
            norm_model,
        ):
            entry = cost_map.get(key)
            if not isinstance(entry, Mapping):
                continue
            in_tok = entry.get("input_cost_per_token")
            out_tok = entry.get("output_cost_per_token")
            if isinstance(in_tok, (int, float)) and isinstance(out_tok, (int, float)):
                in_1m = round(float(in_tok) * 1_000_000.0, 6)
                out_1m = round(float(out_tok) * 1_000_000.0, 6)
                raw_cache = entry.get("cache_read_input_token_cost")
                if raw_cache is None:
                    raw_cache = entry.get("input_cost_per_cached_token")
                cache_1m = (
                    round(float(raw_cache) * 1_000_000.0, 6)
                    if isinstance(raw_cache, (int, float))
                    else round(in_1m * 0.1, 6)
                )
                return in_1m, out_1m, cache_1m
        return None

    @staticmethod
    def _effective_cache_creation_tokens(
        model_id: str,
        input_tokens: int,
        cached_tokens: int,
        cache_creation_tokens: int,
        *,
        usage_format: str = "genai",
        pricing_override: Optional[Mapping[str, Any]] = None,
        now_ts: Optional[float] = None,
    ) -> int:
        """Return cache-creation tokens billed for `model_id` (including Gemini 4 active write schedule)."""
        safe_in = max(0, int(input_tokens or 0))
        safe_cached = max(0, int(cached_tokens or 0))
        safe_cc = max(0, int(cache_creation_tokens or 0))
        fmt = str(usage_format or "genai").strip().lower()
        if _calls_claude({"model": model_id}):
            return safe_cc
        write_rate = _resolve_cache_write_rate(model_id, pricing_override, now_ts=now_ts)
        if write_rate is None:
            return safe_cc if fmt in ("anthropic", "openai") else 0
        if safe_cc > 0:
            return safe_cc
        if fmt == "anthropic":
            context_total = safe_in + safe_cached
            billable_in = safe_in
        else:
            bounded_cached = min(safe_in, safe_cached)
            context_total = safe_in
            billable_in = max(safe_in - bounded_cached, 0)
        return billable_in if context_total >= MIN_CACHED_PROMPT_TOKENS else 0

    @classmethod
    def _compute_cost_micro_usd(
        cls,
        model_id: str,
        input_tokens: int,
        output_tokens: int,
        cached_tokens: int,
        thinking_tokens: int,
        pricing_override: Optional[Dict[str, Any]] = None,
        *,
        usage_format: str = "genai",
        cache_creation_tokens: int = 0,
        cache_creation_1h_tokens: int = 0,
        now_ts: Optional[float] = None,
    ) -> int:
        norm_model = _normalize_model_id(model_id)
        has_override = isinstance(pricing_override, dict) and bool(pricing_override)
        static_rates = FALLBACK_PRICING_PER_1M.get(norm_model)
        if static_rates is not None:
            default_in, default_out, default_cache = static_rates
        else:
            litellm_rates = cls._lookup_litellm_model_cost(norm_model)
            if litellm_rates is not None:
                default_in, default_out, default_cache = litellm_rates
            else:
                default_in = _safe_float(os.getenv("FALLBACK_INPUT_USD_PER_1M"), 2.00)
                default_out = _safe_float(os.getenv("FALLBACK_OUTPUT_USD_PER_1M"), 10.00)
                default_cache = _safe_float(
                    os.getenv("FALLBACK_CACHED_INPUT_USD_PER_1M"), 0.20
                )
                if not has_override and norm_model:
                    logger.warning(
                        "Model '%s' not found in Redis or litellm.model_cost; using fallback pricing "
                        "(in=$%.2f/1M, out=$%.2f/1M, cached=$%.2f/1M)",
                        norm_model,
                        default_in,
                        default_out,
                        default_cache,
                    )

        default_lc_thresh, default_lc_mult = FALLBACK_LONG_CONTEXT_RULES.get(
            norm_model, (1_000_000, 1.0)
        )

        if has_override:
            assert isinstance(pricing_override, dict)
            in_rate = _safe_float(pricing_override.get("input_usd_per_1m"), default_in)
            out_rate = _safe_float(pricing_override.get("output_usd_per_1m"), default_out)
            cache_rate = _safe_float(
                pricing_override.get("cached_input_usd_per_1m"), default_cache
            )
            think_rate = _safe_float(
                pricing_override.get("thinking_output_usd_per_1m"), out_rate
            )
            if think_rate <= 0:
                think_rate = out_rate
            cache_create_rate = _safe_float(
                pricing_override.get("cache_creation_input_usd_per_1m"), in_rate * 1.25
            )
            lc_thresh = _safe_int_default(
                pricing_override.get("long_context_threshold"), default_lc_thresh
            )
            lc_mult = _safe_float(
                pricing_override.get("long_context_multiplier"), default_lc_mult
            )
            raw_lc_out = pricing_override.get("long_context_output_multiplier")
            lc_out_mult = (
                _safe_float(raw_lc_out, lc_mult)
                if raw_lc_out is not None and str(raw_lc_out).strip() != ""
                else lc_mult
            )
        else:
            in_rate, out_rate, cache_rate = default_in, default_out, default_cache
            think_rate = out_rate
            cache_create_rate = in_rate * 1.25
            lc_thresh, lc_mult = default_lc_thresh, default_lc_mult
            lc_out_mult = lc_mult

        safe_in = max(0, int(input_tokens or 0))
        safe_out = max(0, int(output_tokens or 0))
        safe_think = max(0, int(thinking_tokens or 0))
        safe_cache_create = max(0, int(cache_creation_tokens or 0))
        safe_cache_create_1h = max(0, int(cache_creation_1h_tokens or 0))
        fmt = str(usage_format or "genai").strip().lower()

        if fmt == "anthropic":
            # Anthropic `input_tokens` excludes `cache_read_input_tokens` and `cache_creation_input_tokens`
            billable_input = safe_in
            safe_cached = max(0, int(cached_tokens or 0))
            non_thinking_out = safe_out
            safe_cache_create = max(safe_cache_create, safe_cache_create_1h)
            context_input_total = safe_in + safe_cached + safe_cache_create
        elif fmt == "openai":
            # OpenAI `prompt_tokens` includes `cached_tokens` (and LiteLLM-translated Anthropic
            # responses may also carry `cache_creation_input_tokens`); `completion_tokens` includes `reasoning_tokens`.
            safe_cached = min(safe_in, max(0, int(cached_tokens or 0)))
            safe_cache_create = max(safe_cache_create, safe_cache_create_1h)
            billable_input = max(safe_in - safe_cached - safe_cache_create, 0)
            non_thinking_out = max(safe_out - safe_think, 0)
            context_input_total = max(safe_in, billable_input + safe_cached + safe_cache_create)
        else:
            # Google GenAI `promptTokenCount` includes `cachedContentTokenCount`; `candidatesTokenCount` excludes `thoughtsTokenCount`
            safe_cached = min(safe_in, max(0, int(cached_tokens or 0)))
            billable_input = max(safe_in - safe_cached - safe_cache_create, 0)
            non_thinking_out = safe_out
            context_input_total = max(safe_in, billable_input + safe_cached + safe_cache_create)
            safe_cache_create_1h = 0

        if not _calls_claude({"model": model_id}):
            write_rate = _resolve_cache_write_rate(model_id, pricing_override, now_ts=now_ts)
            if write_rate is not None:
                if context_input_total >= MIN_CACHED_PROMPT_TOKENS and safe_cache_create == 0:
                    safe_cache_create, billable_input = billable_input, 0
                cache_create_rate = write_rate
            elif fmt not in ("anthropic", "openai"):
                billable_input = max(safe_in - safe_cached, 0)
                safe_cache_create = 0

        safe_1h = min(safe_cache_create, safe_cache_create_1h) if fmt in ("anthropic", "openai") else 0
        safe_5m = max(0, safe_cache_create - safe_1h)
        in_long_context = lc_thresh > 0 and context_input_total > lc_thresh
        input_multiplier = lc_mult if (in_long_context and lc_mult > 1.0) else 1.0
        output_multiplier = lc_out_mult if (in_long_context and lc_out_mult > 1.0) else 1.0
        cost_micro = (
            (billable_input * in_rate * input_multiplier)
            + (safe_cached * cache_rate * input_multiplier)
            + (safe_5m * cache_create_rate * input_multiplier)
            + (safe_1h * (in_rate * 2.0) * input_multiplier)
            + (non_thinking_out * out_rate * output_multiplier)
            + (safe_think * think_rate * output_multiplier)
        )
        return int(round(cost_micro))

    async def _settle_redis(
        self,
        ctx: Dict[str, Any],
        actual_micro_usd: int,
        *,
        actual_tokens: int = 0,
    ) -> None:
        h = ctx["hierarchy"]
        now_utc = dt.datetime.fromisoformat(ctx["now_iso"])
        org_tz = _resolve_org_tz(ctx.get("org_tz"))
        billing_cycle_start_day = _parse_billing_cycle_start_day(
            ctx.get("billing_cycle_start_day")
        )
        reserve_keys, _, _ = self._build_scope_keys(
            h,
            now_utc,
            org_tz,
            billing_cycle_start_day,
            skip_user_scopes=bool(ctx.get("skip_user_scopes")),
        )
        # SETTLE takes (spend, inflight) per scope, without the policy key.
        keys = [k for i, k in enumerate(reserve_keys) if i % 3 != 2]
        inflight_key_ttl = max(60, int(self._reservation_ttl_sec)) + 300
        settle_argv: List[str] = [
            "SETTLE",
            str(ctx.get("reserved_micro_usd", 0)),
            str(actual_micro_usd),
            "172800",   # 48h TTL for user_daily
            "3888000",  # 45d TTL for user_monthly
            "3888000",  # 45d TTL for team_monthly
            "3888000",  # 45d TTL for bu_monthly
            "3888000",  # 45d TTL for org_monthly
            str(ctx.get("request_id", "")),
            str(inflight_key_ttl),
        ]
        reserved_tokens = int(ctx.get("est_tokens") or 0)
        effective_actual_tokens = int(actual_tokens or ctx.get("_actual_tokens_for_tpm") or 0)
        tpm_delta = max(0, effective_actual_tokens - reserved_tokens)
        tpm_minute_bucket = str(ctx.get("tpm_minute_bucket") or "").strip()
        if tpm_delta > 0 and tpm_minute_bucket:
            settle_argv.extend([str(tpm_delta), tpm_minute_bucket])
        # Settlement bypasses the 5s pre-call circuit-breaker pause so finished calls can
        # still book spend and release concurrency slots as soon as Redis recovers.
        await self._eval_lua(keys, settle_argv, bypass_circuit=True)

    def _schedule_settlement_retry(
        self,
        ctx: Dict[str, Any],
        actual_micro_usd: int,
        *,
        actual_tokens: int = 0,
    ) -> bool:
        """Schedule a bounded background retry task (~60s backoff) after transient settlement failure."""
        delays = tuple(max(0.0, float(d)) for d in self._settle_bg_retry_delays_sec)
        if not delays or self._settle_bg_retry_max_pending <= 0:
            return False
        req_id = str(ctx.get("request_id") or "")
        if len(self._pending_settle_retries) >= self._settle_bg_retry_max_pending:
            self._settle_bg_retries_dropped += 1
            logger.error(
                "Pending background settlement retries reached cap (%d); dropping retry for request %s "
                "(actual_micro_usd=%d, dropped=%d)",
                self._settle_bg_retry_max_pending,
                req_id,
                actual_micro_usd,
                self._settle_bg_retries_dropped,
            )
            return False

        snapshot = dict(ctx)
        if isinstance(ctx.get("hierarchy"), dict):
            snapshot["hierarchy"] = dict(ctx["hierarchy"])

        async def _retry_loop() -> None:
            for idx, delay in enumerate(delays, start=1):
                if delay > 0:
                    await asyncio.sleep(delay * random.uniform(0.8, 1.2))
                try:
                    await self._settle_redis(
                        snapshot, actual_micro_usd, actual_tokens=actual_tokens
                    )
                    logger.info(
                        "Background Redis settlement succeeded on retry %d/%d for request %s",
                        idx,
                        len(delays),
                        req_id,
                    )
                    return
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    if idx >= len(delays) or not self._is_redis_connection_error(exc):
                        logger.error(
                            "Background Redis settlement abandoned on retry %d/%d for request %s "
                            "(actual_micro_usd=%d): %s",
                            idx,
                            len(delays),
                            req_id,
                            actual_micro_usd,
                            exc,
                        )
                        return
                    logger.warning(
                        "Background Redis settlement retry %d/%d failed for request %s (%s); "
                        "will retry",
                        idx,
                        len(delays),
                        req_id,
                        exc,
                    )

        try:
            task = asyncio.create_task(_retry_loop())
        except RuntimeError:
            return False
        self._pending_settle_retries.add(task)
        self._bg_tasks.add(task)

        def _cleanup(done_task: asyncio.Task[Any]) -> None:
            self._pending_settle_retries.discard(done_task)
            self._bg_tasks.discard(done_task)

        task.add_done_callback(_cleanup)
        return True

    async def _settle_once(
        self,
        ctx: Dict[str, Any],
        actual_micro_usd: int,
        *,
        actual_tokens: int = 0,
    ) -> bool:
        """Idempotently settle a request reservation at most once, with fast + bounded background retry."""
        if ctx.get("_settled"):
            return False
        ctx["_settled"] = True
        self._cancel_stream_settle_watchdog(ctx)
        if ctx.get("fail_open"):
            return False
        max_retries = 2
        for attempt in range(max_retries + 1):
            try:
                await self._settle_redis(
                    ctx, actual_micro_usd, actual_tokens=actual_tokens
                )
                return True
            except Exception as exc:
                if attempt < max_retries:
                    base = max(0.0, float(self._settle_retry_base_delay_sec))
                    delay = base * (attempt + 1) + random.uniform(0.0, base)
                    logger.warning(
                        "Redis budget settlement attempt %d/%d failed for request %s (%s); retrying in %.3fs",
                        attempt + 1,
                        max_retries + 1,
                        ctx.get("request_id"),
                        exc,
                        delay,
                    )
                    if delay > 0:
                        await asyncio.sleep(delay)
                    continue
                if self._is_redis_connection_error(exc):
                    scheduled = self._schedule_settlement_retry(
                        ctx, actual_micro_usd, actual_tokens=actual_tokens
                    )
                    logger.warning(
                        "Redis budget settlement failed after %d fast attempts for request %s "
                        "(%s); background_retry_scheduled=%s",
                        max_retries + 1,
                        ctx.get("request_id"),
                        exc,
                        scheduled,
                    )
                else:
                    logger.exception(
                        "Redis budget settlement failed after %d attempts for request %s: %s",
                        max_retries + 1,
                        ctx.get("request_id"),
                        exc,
                    )
                return False
        return False

    def _build_finops_row(
        self,
        *,
        request_id: str,
        trace_id: str,
        hierarchy: Dict[str, str],
        requested_model: str,
        served_model: str,
        budget_action: str,
        triggered_scope: str,
        tokens: Tuple[int, int, int, int],
        cost_usd: float,
        latency_ms: int,
        http_status: int,
        client_surface: str = "antigravity",
        auth_method: Optional[str] = None,
        error_code: Optional[str] = None,
        ttft_ms: Optional[int] = None,
        budget_check_ms: Optional[int] = None,
        model_armor_ms: Optional[int] = None,
        tool_call_count: Optional[int] = None,
        tool_names: Optional[List[str]] = None,
        declared_tool_count: Optional[int] = None,
        tool_schema_est_tokens: Optional[int] = None,
        repo_slug: Optional[str] = None,
        project_tag: Optional[str] = None,
        workflow_type: Optional[str] = None,
        conversation_id: Optional[str] = None,
        effort: Optional[str] = None,
        cache_creation_tokens: int = 0,
        web_search_queries: int = 0,
    ) -> Optional[Tuple[bool, Dict[str, Any]]]:
        has_bq = bool(self._bq_client and self._bq_finops_table)
        use_local_relay = (not self._bq_finops_table) and bool(
            (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip()
        )
        if not has_bq and not use_local_relay:
            return None
        in_tok, cache_tok, out_tok, think_tok = tokens
        clean_tool_names = [str(n)[:128] for n in (tool_names or []) if str(n).strip()][:50]
        row = {
            "event_ts": dt.datetime.now(dt.timezone.utc).isoformat(),
            "request_id": request_id,
            "trace_id": trace_id,
            "org_id": hierarchy["org_id"],
            "bu_id": hierarchy["bu_id"],
            "team_id": hierarchy["team_id"],
            "user_id": hierarchy["user_id"],
            "user_email": hierarchy["user_email"],
            "client_surface": client_surface or "antigravity",
            "auth_method": auth_method,
            "repo_slug": repo_slug,
            "project_tag": project_tag,
            "workflow_type": workflow_type,
            "conversation_id": conversation_id,
            "requested_model": requested_model,
            "served_model": served_model,
            "budget_action": budget_action,
            "triggered_scope": triggered_scope,
            "input_tokens": in_tok,
            "cached_input_tokens": cache_tok,
            "cache_creation_tokens": max(0, int(cache_creation_tokens or 0)),
            "output_tokens": out_tok,
            "thinking_tokens": think_tok,
            "web_search_queries": max(0, int(web_search_queries or 0)),
            "estimated_usd": round(cost_usd, 6),
            "latency_ms": latency_ms,
            "ttft_ms": ttft_ms,
            "budget_check_ms": budget_check_ms,
            "model_armor_ms": model_armor_ms,
            "http_status": http_status,
            "error_code": error_code,
            "tool_call_count": tool_call_count if tool_call_count is not None else len(clean_tool_names),
            "tool_names_json": json.dumps(clean_tool_names) if clean_tool_names else None,
            "declared_tool_count": declared_tool_count,
            "tool_schema_est_tokens": tool_schema_est_tokens,
            "effort": effort,
        }
        return has_bq, row

    def _emit_finops_row(self, **kwargs: Any) -> None:
        built = self._build_finops_row(**kwargs)
        if built is None:
            return
        has_bq, row = built
        if has_bq:
            self._insert_finops_row(row)
        else:
            self._relay_local_telemetry_rows(finops_events=[row])

    def _enqueue_finops_row(
        self,
        *,
        label: str,
        has_cost: bool = False,
        **row_kwargs: Any,
    ) -> None:
        """Build a FinOps row and enqueue it so timeouts/errors/evictions are recorded for backfill."""
        built = self._build_finops_row(**row_kwargs)
        if built is None:
            return
        has_bq, row = built
        if not has_bq:
            self._enqueue_telemetry(
                lambda: self._relay_local_telemetry_rows(finops_events=[row]),
                label=label,
                client="local_relay",
                has_cost=has_cost,
            )
            return
        use_async_queue = self._should_use_async_telemetry_queue(self._bq_client)
        if use_async_queue:
            drop_state: Dict[str, Any] = {"recorded": False}
            self._enqueue_telemetry(
                lambda: self._insert_finops_row(
                    row, drop_state=drop_state, schedule_redis=False
                ),
                label=label,
                client=self._bq_client,
                has_cost=has_cost,
                drop_info=(row, drop_state),
            )
        else:
            self._enqueue_telemetry(
                lambda: self._insert_finops_row(row, schedule_redis=True),
                label=label,
                client=self._bq_client,
                has_cost=has_cost,
            )

    async def _write_finops_row_async(
        self,
        *,
        label: str,
        log_exception: bool = False,
        **row_kwargs: Any,
    ) -> None:
        """Write one FinOps row on the isolated BQ executor with a 10s deadline and drop tracking."""
        built = self._build_finops_row(**row_kwargs)
        if built is None:
            return
        has_bq, row = built
        if not has_bq:
            try:
                await self._run_in_bq_executor(
                    lambda: self._relay_local_telemetry_rows(finops_events=[row])
                )
            except Exception as exc:
                if log_exception:
                    logger.exception("%s: %s", label, exc)
                else:
                    logger.warning("%s: %s", label, exc)
            return

        drop_state: Dict[str, Any] = {"recorded": False}
        try:
            await self._run_in_bq_executor(
                lambda: self._insert_finops_row(
                    row, drop_state=drop_state, schedule_redis=False
                )
            )
        except asyncio.TimeoutError as exc:
            err_msg = (
                str(exc)
                or f"BigQuery insert timed out after {self._bq_write_timeout_sec:.1f}s"
            )
            self._record_bq_usage_row_dropped(
                row, err_msg, drop_state=drop_state, schedule_redis=False
            )
            if log_exception:
                logger.error("%s timed out: %s", label, err_msg)
            else:
                logger.warning("%s timed out: %s", label, err_msg)
        except Exception as exc:
            self._record_bq_usage_row_dropped(
                row, exc, drop_state=drop_state, schedule_redis=False
            )
            if log_exception:
                logger.exception("%s: %s", label, exc)
            else:
                logger.warning("%s: %s", label, exc)
        if self._was_drop_recorded(drop_state):
            await self._increment_bq_dropped_rows_counter(row.get("event_ts"))

    def _insert_finops_row(
        self,
        row: Dict[str, Any],
        *,
        drop_state: Optional[Dict[str, Any]] = None,
        schedule_redis: bool = True,
    ) -> bool:
        """Insert one usage row, without `effort` while the table has no such column.

        BigQuery refuses the whole row for one unknown field, which would lose the usage.
        Returns True when accepted by BigQuery, False when refused with row errors.
        """
        now_mono = time.monotonic()
        target_row = dict(row)
        if now_mono < self._bq_effort_missing_until:
            target_row.pop("effort", None)
        if now_mono < getattr(self, "_bq_r1_cols_missing_until", 0.0):
            for col in _R1_FINOPS_OPTIONAL_FIELDS:
                target_row.pop(col, None)
        try:
            errors = _bq_insert_rows_json(
                self._bq_client,
                self._bq_finops_table,
                [target_row],
                timeout_sec=self._bq_write_timeout_sec,
            )
            for _ in range(2):
                if not errors:
                    break
                err_text = str(errors)
                changed = False
                if "effort" in target_row and _NO_EFFORT_COLUMN_RE.search(err_text):
                    self._bq_effort_missing_until = time.monotonic() + BQ_EFFORT_RECHECK_SEC
                    if not self._bq_effort_missing_logged:
                        self._bq_effort_missing_logged = True
                        logger.warning(
                            "The usage table has no `effort` column; writing usage without it. "
                            "Run the deploy script to add the column."
                        )
                    target_row.pop("effort", None)
                    changed = True
                if any(c in target_row for c in _R1_FINOPS_OPTIONAL_FIELDS) and _NO_R1_FINOPS_COLUMN_RE.search(err_text):
                    self._bq_r1_cols_missing_until = time.monotonic() + BQ_EFFORT_RECHECK_SEC
                    if not getattr(self, "_bq_r1_cols_missing_logged", False):
                        self._bq_r1_cols_missing_logged = True
                        logger.warning(
                            "The usage table lacks `cache_creation_tokens`/`web_search_queries` "
                            "columns; writing usage without them. Run the deploy script to add them."
                        )
                    for col in _R1_FINOPS_OPTIONAL_FIELDS:
                        target_row.pop(col, None)
                    changed = True
                if not changed:
                    break
                errors = _bq_insert_rows_json(
                    self._bq_client,
                    self._bq_finops_table,
                    [target_row],
                    timeout_sec=self._bq_write_timeout_sec,
                )
        except Exception as exc:
            self._record_bq_usage_row_dropped(
                target_row, exc, drop_state=drop_state, schedule_redis=schedule_redis
            )
            raise
        if errors:
            logger.warning("BigQuery FinOps insert errors: %s", errors)
            self._record_bq_usage_row_dropped(
                target_row,
                f"BigQuery insert_rows_json errors: {errors}",
                drop_state=drop_state,
                schedule_redis=schedule_redis,
            )
            return False
        return True

    def _emit_tool_usage_rows(
        self,
        *,
        request_id: str,
        trace_id: str,
        hierarchy: Dict[str, str],
        served_model: str,
        client_surface: str,
        auth_method: str,
        cost_usd: float,
        declared_tool_count: int,
        tool_schema_est_tokens: int,
        proposed_tools: List[Dict[str, Any]],
        tool_results: List[Dict[str, Any]],
        repo_slug: Optional[str] = None,
        project_tag: Optional[str] = None,
        workflow_type: Optional[str] = None,
        conversation_id: Optional[str] = None,
        client_version: Optional[str] = None,
        programming_language: Optional[str] = None,
        declared_mcp_servers: Optional[Mapping[str, str]] = None,
    ) -> None:
        """Stream metadata-only Layer 1 (`gateway_wire`) tool rows into Plane A BigQuery (or local relay)."""
        table = self._bq_tool_usage_table
        has_bq = bool(self._bq_client and table)
        use_local_relay = (not table) and bool(
            (os.getenv("CONTROL_PLANE_INTERNAL_URL") or "").strip()
        )
        if not has_bq and not use_local_relay:
            return
        if not proposed_tools and not tool_results:
            return

        now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
        rows: List[Dict[str, Any]] = []
        per_tool_usd = round(cost_usd / len(proposed_tools), 6) if proposed_tools else 0.0

        for idx, tc in enumerate(proposed_tools):
            t_cat, t_mcp = _resolve_declared_mcp_server(
                str(tc.get("tool_name") or ""),
                str(tc.get("tool_category") or "other"),
                tc.get("mcp_server"),
                declared_mcp_servers,
            )
            rows.append({
                "event_ts": now_iso,
                "event_id": f"{request_id}-prop-{idx}",
                "telemetry_source": "gateway_wire",
                "event_kind": "tool_execution",
                "request_id": request_id,
                "trace_id": trace_id,
                "conversation_id": conversation_id,
                "repo_slug": repo_slug,
                "project_tag": project_tag,
                "workflow_type": workflow_type,
                "trajectory_id": None,
                "execution_id": None,
                "tool_call_id": tc.get("tool_call_id"),
                "org_id": hierarchy["org_id"],
                "bu_id": hierarchy["bu_id"],
                "team_id": hierarchy["team_id"],
                "user_id": hierarchy["user_id"],
                "user_email": hierarchy["user_email"],
                "client_surface": client_surface or "antigravity",
                "client_version": client_version,
                "auth_method": auth_method,
                "served_model": served_model,
                "tool_name": tc["tool_name"],
                "tool_category": t_cat,
                "mcp_server": t_mcp,
                "step_type": None,
                "status": "PROPOSED",
                "error_code": None,
                "duration_ms": None,
                "arg_bytes": int(tc.get("arg_bytes") or 0),
                "result_bytes": None,
                "result_est_tokens": None,
                "declared_tool_count": declared_tool_count or None,
                "tool_schema_est_tokens": tool_schema_est_tokens if idx == 0 and tool_schema_est_tokens > 0 else None,
                "attributed_usd": per_tool_usd,
                "generator_invocations": None,
                "programming_language": programming_language,
                "termination_reason": None,
            })

        for idx, tr in enumerate(tool_results):
            r_cat, r_mcp = _resolve_declared_mcp_server(
                str(tr.get("tool_name") or ""),
                str(tr.get("tool_category") or "other"),
                tr.get("mcp_server"),
                declared_mcp_servers,
            )
            rows.append({
                "event_ts": now_iso,
                "event_id": f"{request_id}-res-{idx}",
                "telemetry_source": "gateway_wire",
                "event_kind": "tool_execution",
                "request_id": request_id,
                "trace_id": trace_id,
                "conversation_id": conversation_id,
                "repo_slug": repo_slug,
                "project_tag": project_tag,
                "workflow_type": workflow_type,
                "trajectory_id": None,
                "execution_id": None,
                "tool_call_id": tr.get("tool_call_id"),
                "org_id": hierarchy["org_id"],
                "bu_id": hierarchy["bu_id"],
                "team_id": hierarchy["team_id"],
                "user_id": hierarchy["user_id"],
                "user_email": hierarchy["user_email"],
                "client_surface": client_surface or "antigravity",
                "client_version": client_version,
                "auth_method": auth_method,
                "served_model": served_model,
                "tool_name": tr["tool_name"],
                "tool_category": r_cat,
                "mcp_server": r_mcp,
                "step_type": None,
                "status": "ERROR" if tr.get("is_error") else "DONE",
                "error_code": "TOOL_RESULT_ERROR" if tr.get("is_error") else None,
                "duration_ms": None,
                "arg_bytes": None,
                "result_bytes": int(tr.get("result_bytes") or 0),
                "result_est_tokens": int(tr.get("result_est_tokens") or 0),
                "declared_tool_count": declared_tool_count or None,
                "tool_schema_est_tokens": None,
                "attributed_usd": None,
                "generator_invocations": None,
                "programming_language": programming_language,
                "termination_reason": None,
            })

        if has_bq:
            errors = _bq_insert_rows_json(
                self._bq_client, table, rows, timeout_sec=self._bq_write_timeout_sec
            )
            if errors:
                logger.warning("BigQuery gateway_wire tool_usage_events insert errors: %s", errors[:3])
        else:
            self._relay_local_telemetry_rows(tool_usage_events=rows)

    def _emit_soc_audit_row(
        self,
        *,
        request_id: str,
        trace_id: str,
        hierarchy: Dict[str, str],
        served_model: str,
        model_armor_verdict: str,
        redacted_prompt: Any,
        redacted_response: str,
        client_ip_hash: Optional[str] = None,
        detected_findings: Optional[List[str]] = None,
        is_test: bool = False,
        is_eval: bool = False,
        test_actor_email: Optional[str] = None,
    ) -> None:
        """Persist ONLY Model Armor SDP-sanitized payloads to CMEK SOC BigQuery dataset."""
        if not self._bq_client or not self._bq_soc_table:
            return
        findings_clean = [str(f) for f in (detected_findings or []) if str(f).strip()]
        is_test_bool = bool(is_test)
        row = {
            "event_ts": dt.datetime.now(dt.timezone.utc).isoformat(),
            "request_id": request_id,
            "trace_id": trace_id,
            "user_email": hierarchy["user_email"],
            "bu_id": hierarchy["bu_id"],
            "team_id": hierarchy["team_id"],
            "served_model": served_model,
            "model_armor_verdict": model_armor_verdict,
            "detected_findings": json.dumps(findings_clean) if findings_clean else None,
            "redacted_prompt_json": json.dumps(redacted_prompt, default=str)[:65536],
            "redacted_response_text": str(redacted_response)[:65536],
            "client_ip_hash": client_ip_hash,
            "is_test": is_test_bool,
            "is_eval": bool(is_eval),
            "test_actor_email": (
                _sanitize_audit_actor_email(test_actor_email) if is_test_bool else None
            ),
        }
        self._insert_soc_audit_row(row)

    def _insert_soc_audit_row(self, row: Dict[str, Any]) -> None:
        """Insert one SOC audit row, omitting test/eval marker fields while the table lacks them.

        BigQuery refuses the whole row for one unknown field, which would lose the audit event.
        """
        without_markers = {k: v for k, v in row.items() if k not in _SOC_AUDIT_MARKER_FIELDS}
        if time.monotonic() < self._bq_soc_markers_missing_until:
            row = without_markers
        errors = _bq_insert_rows_json(
            self._bq_client,
            self._bq_soc_table,
            [row],
            timeout_sec=self._bq_write_timeout_sec,
        )
        if (
            errors
            and any(field in row for field in _SOC_AUDIT_MARKER_FIELDS)
            and _NO_SOC_MARKER_COLUMN_RE.search(str(errors))
        ):
            self._bq_soc_markers_missing_until = time.monotonic() + BQ_EFFORT_RECHECK_SEC
            if not self._bq_soc_markers_missing_logged:
                self._bq_soc_markers_missing_logged = True
                logger.warning(
                    "The prompt audit table lacks `is_test`/`is_eval`/`test_actor_email` columns; "
                    "writing audit rows without them. Run the deploy script to add the columns."
                )
            errors = _bq_insert_rows_json(
                self._bq_client,
                self._bq_soc_table,
                [without_markers],
                timeout_sec=self._bq_write_timeout_sec,
            )
        if errors:
            logger.warning("BigQuery SOC audit insert errors: %s", errors)

    @staticmethod
    def _safe_field(obj: Any, key: str, default: Any = None) -> Any:
        return _safe_field(obj, key, default)

    @classmethod
    def _extract_usage_details(
        cls,
        response_obj: Any,
        stream_usage: Any = None,
        wire_protocol: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Extract token counts plus detected wire usage shape (`openai` | `anthropic` | `genai`)."""
        def _extract_cache_tiers(usage_obj: Any, details_obj: Any = None) -> Tuple[int, int]:
            candidates = (
                _safe_field(usage_obj, "cache_creation"),
                _safe_field(usage_obj, "cache_creation_token_details"),
                _safe_field(details_obj, "cache_creation") if details_obj is not None else None,
                _safe_field(details_obj, "cache_creation_token_details") if details_obj is not None else None,
            )
            e5m = 0
            e1h = 0
            for cc_obj in candidates:
                if cc_obj is None:
                    continue
                if e5m == 0:
                    e5m = _safe_int(_safe_field(cc_obj, "ephemeral_5m_input_tokens"))
                if e1h == 0:
                    e1h = _safe_int(_safe_field(cc_obj, "ephemeral_1h_input_tokens"))
            if e1h == 0:
                e1h = _safe_int(_safe_field(usage_obj, "cache_creation_1h_input_tokens"))
            if e5m == 0 and details_obj is not None:
                e5m = _safe_int(_safe_field(details_obj, "ephemeral_5m_input_tokens"))
            if e1h == 0 and details_obj is not None:
                e1h = _safe_int(_safe_field(details_obj, "ephemeral_1h_input_tokens"))
                if e1h == 0:
                    e1h = _safe_int(_safe_field(details_obj, "cache_creation_1h_input_tokens"))
            return max(0, e5m), max(0, e1h)

        # 1. OpenAI or Anthropic-shaped usage object (on response_obj or captured stream_usage)
        for usage in (_safe_field(response_obj, "usage"), stream_usage):
            if usage is None:
                continue
            is_responses_proto = str(wire_protocol or "").strip().lower() == "openai_responses"
            has_openai = (
                _safe_field(usage, "prompt_tokens") is not None
                or _safe_field(usage, "completion_tokens") is not None
                or _safe_field(usage, "prompt_tokens_details") is not None
                or _safe_field(usage, "completion_tokens_details") is not None
                or _safe_field(usage, "input_tokens_details") is not None
                or _safe_field(usage, "output_tokens_details") is not None
                or (
                    is_responses_proto
                    and (
                        _safe_field(usage, "input_tokens") is not None
                        or _safe_field(usage, "output_tokens") is not None
                    )
                )
            )
            has_anthropic = (
                _safe_field(usage, "input_tokens") is not None
                or _safe_field(usage, "output_tokens") is not None
                or _safe_field(usage, "cache_creation_input_tokens") is not None
                or _safe_field(usage, "cache_read_input_tokens") is not None
                or _safe_field(usage, "cache_creation") is not None
            )
            if not has_openai and not has_anthropic:
                continue
            if has_openai:
                in_tok = _safe_int(
                    _safe_field(usage, "prompt_tokens")
                    if _safe_field(usage, "prompt_tokens") is not None
                    else _safe_field(usage, "input_tokens")
                )
                out_tok = _safe_int(
                    _safe_field(usage, "completion_tokens")
                    if _safe_field(usage, "completion_tokens") is not None
                    else _safe_field(usage, "output_tokens")
                )
                prompt_details = (
                    _safe_field(usage, "prompt_tokens_details")
                    or _safe_field(usage, "input_tokens_details")
                )
                cache_tok = _safe_int(
                    _safe_field(prompt_details, "cached_tokens")
                    if _safe_field(prompt_details, "cached_tokens") is not None
                    else _safe_field(usage, "cache_read_input_tokens")
                )
                comp_details = (
                    _safe_field(usage, "completion_tokens_details")
                    or _safe_field(usage, "output_tokens_details")
                )
                think_tok = _safe_int(
                    _safe_field(comp_details, "reasoning_tokens")
                    if _safe_field(comp_details, "reasoning_tokens") is not None
                    else _safe_field(usage, "thinking_tokens")
                )
                raw_cc = _safe_int(
                    _safe_field(usage, "cache_creation_input_tokens")
                    if _safe_field(usage, "cache_creation_input_tokens") is not None
                    else _safe_field(prompt_details, "cache_creation_tokens")
                )
                eph_5m, eph_1h = _extract_cache_tiers(usage, prompt_details)
                cache_create_tok = max(raw_cc, eph_5m + eph_1h)
                if in_tok or out_tok or cache_tok or think_tok or cache_create_tok:
                    return {
                        "input_tokens": in_tok,
                        "output_tokens": out_tok,
                        "cached_tokens": cache_tok,
                        "thinking_tokens": think_tok,
                        "cache_creation_tokens": cache_create_tok,
                        "cache_creation_1h_tokens": eph_1h,
                        "usage_format": "openai",
                    }
            else:
                in_tok = _safe_int(_safe_field(usage, "input_tokens"))
                out_tok = _safe_int(_safe_field(usage, "output_tokens"))
                cache_tok = _safe_int(_safe_field(usage, "cache_read_input_tokens"))
                raw_cc = _safe_int(_safe_field(usage, "cache_creation_input_tokens"))
                eph_5m, eph_1h = _extract_cache_tiers(usage)
                cache_create_tok = max(raw_cc, eph_5m + eph_1h)
                think_tok = _safe_int(_safe_field(usage, "thinking_tokens"))
                if in_tok or out_tok or cache_tok or think_tok or cache_create_tok:
                    return {
                        "input_tokens": in_tok,
                        "output_tokens": out_tok,
                        "cached_tokens": cache_tok,
                        "thinking_tokens": think_tok,
                        "cache_creation_tokens": cache_create_tok,
                        "cache_creation_1h_tokens": eph_1h,
                        "usage_format": "anthropic",
                    }

        # 2. Native Google GenAI usageMetadata (camelCase) or usage_metadata (snake_case),
        #    falling back to stream usage captured during SSE iteration.
        for um in (
            _safe_field(response_obj, "usageMetadata"),
            _safe_field(response_obj, "usage_metadata"),
            stream_usage,
        ):
            if um is None:
                continue
            in_tok = _safe_int(
                _safe_field(um, "promptTokenCount")
                if _safe_field(um, "promptTokenCount") is not None
                else _safe_field(um, "prompt_token_count")
            )
            out_tok = _safe_int(
                _safe_field(um, "candidatesTokenCount")
                if _safe_field(um, "candidatesTokenCount") is not None
                else _safe_field(um, "candidates_token_count")
            )
            cache_tok = _safe_int(
                _safe_field(um, "cachedContentTokenCount")
                if _safe_field(um, "cachedContentTokenCount") is not None
                else _safe_field(um, "cached_content_token_count")
            )
            think_tok = _safe_int(
                _safe_field(um, "thoughtsTokenCount")
                if _safe_field(um, "thoughtsTokenCount") is not None
                else _safe_field(um, "thoughts_token_count")
            )
            cache_create_tok = _safe_int(
                _safe_field(um, "cachedContentCreationTokenCount")
                if _safe_field(um, "cachedContentCreationTokenCount") is not None
                else _safe_field(um, "cached_content_creation_token_count")
            )
            if in_tok or out_tok or cache_tok or think_tok or cache_create_tok:
                return {
                    "input_tokens": in_tok,
                    "output_tokens": out_tok,
                    "cached_tokens": cache_tok,
                    "thinking_tokens": think_tok,
                    "cache_creation_tokens": cache_create_tok,
                    "cache_creation_1h_tokens": 0,
                    "usage_format": "genai",
                }

        return {
            "input_tokens": 0,
            "output_tokens": 0,
            "cached_tokens": 0,
            "thinking_tokens": 0,
            "cache_creation_tokens": 0,
            "cache_creation_1h_tokens": 0,
            "usage_format": "genai",
        }

    @classmethod
    def _extract_usage_tokens(
        cls,
        response_obj: Any,
        stream_usage: Any = None,
        wire_protocol: Optional[str] = None,
    ) -> Tuple[int, int, int, int]:
        """Extract (input, output, cached, thinking) tokens from OpenAI, Anthropic, or native GenAI shapes."""
        details = cls._extract_usage_details(
            response_obj, stream_usage=stream_usage, wire_protocol=wire_protocol
        )
        return (
            details["input_tokens"],
            details["output_tokens"],
            details["cached_tokens"],
            details["thinking_tokens"],
        )

    @staticmethod
    def _extract_response_text(response_obj: Any) -> str:
        """Extract text from OpenAI choices or native GenAI candidates."""
        if response_obj is None or response_obj == "redacted-by-litellm":
            return ""
        choices = _safe_field(response_obj, "choices")
        if isinstance(choices, list) and choices:
            first_msg = _safe_field(choices[0], "message")
            content = _safe_field(first_msg, "content", "")
            if isinstance(content, str) and content != "redacted-by-litellm":
                return content

        candidates = _safe_field(response_obj, "candidates")
        if isinstance(candidates, list):
            parts_out: List[str] = []
            for cand in candidates:
                content = _safe_field(cand, "content")
                parts = _safe_field(content, "parts")
                if not isinstance(parts, list):
                    continue
                for part in parts:
                    text = _safe_field(part, "text")
                    if isinstance(text, str) and text and text != "redacted-by-litellm":
                        parts_out.append(text)
            return "".join(parts_out)

        content_blocks = _safe_field(response_obj, "content")
        if isinstance(content_blocks, list):
            anth_parts: List[str] = []
            for blk in content_blocks:
                text = _safe_field(blk, "text")
                if isinstance(text, str) and text and text != "redacted-by-litellm":
                    anth_parts.append(text)
            if anth_parts:
                return "".join(anth_parts)

        out_text = _safe_field(response_obj, "output_text")
        if isinstance(out_text, str) and out_text and out_text != "redacted-by-litellm":
            return out_text

        output_items = _safe_field(response_obj, "output")
        if isinstance(output_items, list):
            resp_parts: List[str] = []
            for item in output_items:
                item_content = _safe_field(item, "content")
                if not isinstance(item_content, list):
                    continue
                for blk in item_content:
                    text = _safe_field(blk, "text")
                    if isinstance(text, str) and text and text != "redacted-by-litellm":
                        resp_parts.append(text)
            if resp_parts:
                return "".join(resp_parts)
        return ""

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time) -> None:
        kwargs = kwargs if isinstance(kwargs, dict) else {}
        if _is_count_tokens_request(kwargs, str(kwargs.get("call_type") or "")):
            self._resolve_trusted_ctx(kwargs, pop_on_final=True)
            return
        ctx = self._resolve_trusted_ctx(kwargs, pop_on_final=True)
        if not ctx:
            return

        stream_usage = _resolve_trusted_stream_usage(kwargs, ctx=ctx)
        stream_tool_calls = ctx.get("_stream_tool_calls") or _lookup_metadata_key(
            kwargs, "_agy_stream_tool_calls"
        )
        sync_usage = _resolve_trusted_sync_usage(kwargs, ctx=ctx)
        sync_tool_calls = ctx.get("_sync_tool_calls") or _lookup_metadata_key(
            kwargs, "_agy_sync_tool_calls"
        )
        usage_wire_proto = (
            ctx.get("request_wire_protocol")
            or self._infer_request_wire_protocol(
                kwargs, str(kwargs.get("call_type") or ""), None
            )
            or ctx.get("wire_protocol")
        )
        usage_details = self._extract_usage_details(
            response_obj, stream_usage=stream_usage, wire_protocol=usage_wire_proto
        )
        if (
            not (
                usage_details["input_tokens"]
                or usage_details["output_tokens"]
                or usage_details["cached_tokens"]
                or usage_details["thinking_tokens"]
                or usage_details["cache_creation_tokens"]
            )
            and sync_usage is not None
        ):
            if "usage_format" in sync_usage and "input_tokens" in sync_usage:
                sync_fmt = str(sync_usage.get("usage_format") or "genai")
                if (
                    str(usage_wire_proto or "").strip().lower() == "openai_responses"
                    and sync_fmt == "anthropic"
                ):
                    sync_fmt = "openai"
                usage_details = {
                    "input_tokens": _safe_int(sync_usage.get("input_tokens")),
                    "output_tokens": _safe_int(sync_usage.get("output_tokens")),
                    "cached_tokens": _safe_int(sync_usage.get("cached_tokens")),
                    "thinking_tokens": _safe_int(sync_usage.get("thinking_tokens")),
                    "cache_creation_tokens": _safe_int(sync_usage.get("cache_creation_tokens")),
                    "cache_creation_1h_tokens": _safe_int(sync_usage.get("cache_creation_1h_tokens")),
                    "usage_format": sync_fmt,
                }
            else:
                usage_details = self._extract_usage_details(
                    None, stream_usage=sync_usage, wire_protocol=usage_wire_proto
                )
        _record_web_search_queries(ctx, response_obj)
        web_search_queries = self._get_ctx_web_search_query_count(ctx)
        in_tok = usage_details["input_tokens"]
        out_tok = usage_details["output_tokens"]
        cache_tok = usage_details["cached_tokens"]
        think_tok = usage_details["thinking_tokens"]
        cache_create_tok = usage_details["cache_creation_tokens"]
        cache_create_1h_tok = int(usage_details.get("cache_creation_1h_tokens") or 0)
        usage_format = usage_details["usage_format"]
        proposed_tools = _extract_response_tool_calls(
            response_obj, stream_tool_calls=stream_tool_calls
        )
        if not proposed_tools and isinstance(sync_tool_calls, list) and sync_tool_calls:
            proposed_tools = _extract_response_tool_calls(None, stream_tool_calls=sync_tool_calls)
        request_tool_results = list(ctx.get("request_tool_results") or [])
        declared_tool_count = int(ctx.get("declared_tool_count") or 0)
        tool_schema_est_tokens = int(ctx.get("tool_schema_est_tokens") or 0)
        declared_mcp_servers = ctx.get("declared_mcp_servers") or _lookup_metadata_key(
            kwargs, "_agy_declared_mcp_servers"
        )
        client_version = ctx.get("client_version") or _extract_client_version(kwargs)
        programming_language = ctx.get("programming_language") or _extract_programming_language(kwargs)
        proposed_tool_names = [t["tool_name"] for t in proposed_tools]

        served_model, model_cfg = await self._resolve_actual_served_model(
            response_obj, ctx["served_model"], kwargs
        )
        ctx["served_model"] = served_model
        fell_back = _safe_int(_lookup_metadata_key(kwargs, "attempted_fallbacks")) > 0
        cfg_egress, cfg_proto = self._extract_model_routing_metadata(model_cfg)
        egress_boundary = cfg_egress or ctx.get("egress_boundary")
        wire_protocol = cfg_proto or ctx.get("wire_protocol")
        cost_micro = self._compute_cost_micro_usd(
            served_model,
            in_tok,
            out_tok,
            cache_tok,
            think_tok,
            pricing_override=model_cfg,
            usage_format=usage_format,
            cache_creation_tokens=cache_create_tok,
            cache_creation_1h_tokens=cache_create_1h_tok,
        )

        # Conservative non-zero cost floor when HTTP 200 yields 0 upstream tokens
        # (e.g., OpenAI stream without usage chunk or provider omitting usage):
        # never settle to $0.00 when output/thinking chars were emitted or stream completed,
        # unless an upstream mid-stream error frame was already observed.
        had_real_usage = bool(in_tok or out_tok or cache_tok or think_tok or cache_create_tok)
        stream_err = ctx.get("_stream_error")
        finops_http_status = int(stream_err[0]) if stream_err is not None else 200
        finops_error_code: Optional[str] = str(stream_err[1]) if stream_err is not None else None
        if stream_err is not None:
            resp_out_c, resp_think_c = self._count_frame_chars_breakdown(response_obj)
            total_out_chars = max(
                int(ctx.get("streamed_output_chars") or 0),
                int(ctx.get("response_output_chars") or 0),
                resp_out_c,
            )
            total_think_chars = max(
                int(ctx.get("streamed_thinking_chars") or 0),
                resp_think_c,
            )
            cost_micro, err_toks, actual_total_tokens_for_tpm = (
                self._compute_stream_error_settlement(
                    served_model=served_model,
                    streamed_output_chars=total_out_chars,
                    streamed_thinking_chars=total_think_chars,
                    usage_info=usage_details if had_real_usage else None,
                )
            )
            in_tok, cache_tok, out_tok, think_tok = err_toks
            cache_create_tok = 0
            usage_format = "genai"
            reported_out_tok = out_tok
        elif not had_real_usage:
            resp_out_c, resp_think_c = self._count_frame_chars_breakdown(response_obj)
            total_out_chars = max(
                int(ctx.get("streamed_output_chars") or 0),
                int(ctx.get("response_output_chars") or 0),
                resp_out_c,
            )
            total_think_chars = max(
                int(ctx.get("streamed_thinking_chars") or 0),
                resp_think_c,
            )
            stream_finished_without_usage = bool(ctx.get("_stream_completed"))
            if total_out_chars > 0 or total_think_chars > 0 or stream_finished_without_usage:
                est_in = int(ctx.get("prompt_est_input_tokens") or 0)
                est_out = (total_out_chars + 3) // 4 if total_out_chars > 0 else 0
                est_think = (total_think_chars + 3) // 4 if total_think_chars > 0 else 0
                char_est_cost = self._compute_cost_micro_usd(
                    served_model,
                    est_in,
                    est_out,
                    0,
                    est_think,
                    pricing_override=model_cfg,
                    usage_format="genai",
                )
                reserved_micro = int(ctx.get("reserved_micro_usd") or 0)
                cost_micro = max(char_est_cost, reserved_micro)
                in_tok, out_tok, think_tok = est_in, est_out, est_think
                usage_format = "genai"

        effective_cache_create_tok = 0
        if stream_err is None:
            reported_out_tok = _exclusive_output_tokens(out_tok, think_tok, usage_format)
            actual_total_tokens_for_tpm = _total_tokens_for_tpm(
                in_tok, out_tok, cache_tok, think_tok, cache_create_tok, usage_format
            )
            if had_real_usage:
                effective_cache_create_tok = self._effective_cache_creation_tokens(
                    served_model,
                    in_tok,
                    cache_tok,
                    cache_create_tok,
                    usage_format=usage_format,
                    pricing_override=model_cfg,
                )
            if web_search_queries > 0:
                cost_micro += await self._bill_web_search_queries_micro_usd(
                    ctx, web_search_queries
                )

        # Sink 1: Redis budget settlement (isolated from BigQuery sinks)
        ctx["_actual_tokens_for_tpm"] = actual_total_tokens_for_tpm
        await self._settle_once(ctx, cost_micro)

        # Record observed prompt cache share for stopped/blocked calls in the same chat/model
        if had_real_usage and stream_err is None:
            await self._store_cached_share_best_effort(
                ctx,
                served_model,
                input_tokens=in_tok,
                cached_tokens=cache_tok,
                usage_format=usage_format,
                cache_creation_tokens=cache_create_tok,
            )

        if not _claim_finops_emit(ctx):
            return

        # Sink 1b: Real-time hourly runaway burst detection & deduplicated alert dispatch
        if cost_micro > 0 and not ctx.get("fail_open") and not ctx.get("skip_user_scopes"):
            try:
                await self._check_and_dispatch_hourly_runaway_alert(
                    hierarchy=ctx["hierarchy"],
                    actual_micro_usd=cost_micro,
                    served_model=served_model,
                )
            except Exception as exc:
                logger.warning("Non-fatal hourly runaway burst check failed: %s", exc)

        latency_ms = max(int(time.time() * 1000) - int(ctx["started_at_ms"]), 0)
        trace_id = (
            _normalize_trace_id(ctx.get("trace_id"))
            or _normalize_trace_id(_lookup_metadata_key(kwargs, "trace_id"))
            or _extract_trace_context(kwargs)[0]
        )
        span_id = str(ctx.get("span_id") or "")
        auth_method = str(ctx.get("auth_method") or "virtual_key")
        repo_slug = ctx.get("repo_slug")
        project_tag = ctx.get("project_tag")
        workflow_type = ctx.get("workflow_type")
        conversation_id = ctx.get("conversation_id")
        shadow_decision = ctx.get("shadow_decision")
        budget_check_ms = ctx.get("budget_check_ms")
        ttft_ms = ctx.get("ttft_ms")
        model_armor_ms = self._extract_model_armor_ms(kwargs, ctx=ctx)
        client_ip_hash = ctx.get("client_ip_hash") or _extract_client_ip_hash(kwargs)

        # Sink 2: Plane A — Metadata-only FinOps record
        await self._write_finops_row_async(
            label="BigQuery FinOps audit insert failed",
            log_exception=True,
            request_id=ctx["request_id"],
            trace_id=trace_id,
            hierarchy=ctx["hierarchy"],
            requested_model=ctx["requested_model"],
            served_model=served_model,
            budget_action=ctx["budget_action"],
            triggered_scope=ctx["triggered_scope"],
            tokens=(in_tok, cache_tok, reported_out_tok, think_tok),
            cost_usd=cost_micro / MICRO_USD,
            latency_ms=latency_ms,
            http_status=finops_http_status,
            client_surface=str(ctx.get("client_surface") or "antigravity"),
            auth_method=auth_method,
            error_code=finops_error_code,
            ttft_ms=ttft_ms,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
            tool_call_count=len(proposed_tools),
            tool_names=proposed_tool_names,
            declared_tool_count=declared_tool_count or None,
            tool_schema_est_tokens=tool_schema_est_tokens or None,
            repo_slug=repo_slug,
            project_tag=project_tag,
            workflow_type=workflow_type,
            conversation_id=conversation_id,
            effort=ctx.get("effort"),
            cache_creation_tokens=effective_cache_create_tok,
            web_search_queries=web_search_queries if stream_err is None else 0,
        )

        # Sink 2b: Plane A — Layer 1 (`gateway_wire`) metadata-only tool usage rows
        if proposed_tools or request_tool_results:
            try:
                await self._run_in_bq_executor(
                    lambda: self._emit_tool_usage_rows(
                        request_id=ctx["request_id"],
                        trace_id=trace_id,
                        hierarchy=ctx["hierarchy"],
                        served_model=served_model,
                        client_surface=str(ctx.get("client_surface") or "antigravity"),
                        auth_method=auth_method,
                        cost_usd=cost_micro / MICRO_USD,
                        declared_tool_count=declared_tool_count,
                        tool_schema_est_tokens=tool_schema_est_tokens,
                        proposed_tools=proposed_tools,
                        tool_results=request_tool_results,
                        repo_slug=repo_slug,
                        project_tag=project_tag,
                        workflow_type=workflow_type,
                        conversation_id=conversation_id,
                        client_version=client_version,
                        programming_language=programming_language,
                        declared_mcp_servers=declared_mcp_servers,
                    ),
                )
            except Exception as exc:
                logger.warning("BigQuery gateway_wire tool telemetry insert failed: %s", exc)

        # Sink 3: Plane B — SDP-sanitized SOC Prompt Audit record (NEVER store unredacted raw prompts/responses)
        ma_state = _resolve_trusted_ma_state(kwargs, ctx=ctx)
        detected_findings: List[str] = []
        if ma_state is not None:
            verdict = str(ma_state.get("verdict") or "SKIPPED")
            has_explicit_resp_verdict = "response_verdict" in ma_state
            resp_verdict = str(ma_state.get("response_verdict") or "").strip().upper()
            detected_findings = [str(f) for f in (ma_state.get("matched_filters") or []) if str(f).strip()]
            sanitized_messages = ma_state.get("sanitized_prompt") or []
            if (has_explicit_resp_verdict and resp_verdict == "SKIPPED") or verdict == "SKIPPED":
                sanitized_text = "[MODEL_ARMOR_RESPONSE_SKIPPED — raw response not logged]"
            else:
                sanitized_text = str(ma_state.get("sanitized_response") or "")
                if not sanitized_text:
                    sanitized_text = "[MODEL_ARMOR_EMPTY_RESPONSE]"
        else:
            guardrail_info = _lookup_metadata_key(kwargs, "applied_guardrails") or []
            has_known_sdp_guardrail = isinstance(guardrail_info, list) and any(
                any(tok in str(g).lower() for tok in _KNOWN_SDP_GUARDRAIL_TOKENS)
                for g in guardrail_info
            )
            if has_known_sdp_guardrail:
                verdict = "MASKED"
                raw_prompt = kwargs.get("messages") or kwargs.get("contents") or []
                sanitized_messages = [] if raw_prompt == "redacted-by-litellm" else raw_prompt
                sanitized_text = self._extract_response_text(response_obj)
            else:
                verdict = "SKIPPED"
                sanitized_messages = ["[MODEL_ARMOR_DISABLED — raw prompt not logged]"]
                sanitized_text = "[MODEL_ARMOR_DISABLED — raw response not logged]"

        _log_structured(
            "INFO",
            "Gateway inference completed",
            trace_id=trace_id,
            span_id=span_id,
            request_id=ctx["request_id"],
            user_email=ctx["hierarchy"]["user_email"],
            bu_id=ctx["hierarchy"]["bu_id"],
            team_id=ctx["hierarchy"]["team_id"],
            auth_method=auth_method,
            repo_slug=repo_slug,
            project_tag=project_tag,
            workflow_type=workflow_type,
            conversation_id=conversation_id,
            requested_model=ctx["requested_model"],
            served_model=served_model,
            fallback_used=fell_back or None,
            egress_boundary=egress_boundary,
            wire_protocol=wire_protocol,
            budget_action=ctx["budget_action"],
            shadow_decision=shadow_decision,
            triggered_scope=ctx["triggered_scope"],
            input_tokens=in_tok,
            cached_input_tokens=cache_tok,
            output_tokens=reported_out_tok,
            thinking_tokens=think_tok,
            estimated_usd=round(cost_micro / MICRO_USD, 6),
            latency_ms=latency_ms,
            ttft_ms=ttft_ms,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
            model_armor_verdict=verdict,
            detected_findings=detected_findings or None,
            tool_call_count=len(proposed_tools),
            tool_names=proposed_tool_names or None,
            declared_tool_count=declared_tool_count or None,
            tool_schema_est_tokens=tool_schema_est_tokens or None,
            http_status=finops_http_status,
            error_code=finops_error_code,
        )

        audit_is_test = bool(ctx.get("audit_is_test"))
        audit_is_eval = bool(ctx.get("audit_is_eval"))
        audit_test_actor_email = ctx.get("audit_test_actor_email")

        try:
            await self._run_in_bq_executor(
                lambda: self._emit_soc_audit_row(
                    request_id=ctx["request_id"],
                    trace_id=trace_id,
                    hierarchy=ctx["hierarchy"],
                    served_model=served_model,
                    model_armor_verdict=verdict,
                    redacted_prompt=sanitized_messages,
                    redacted_response=sanitized_text,
                    client_ip_hash=client_ip_hash,
                    detected_findings=detected_findings,
                    is_test=audit_is_test,
                    is_eval=audit_is_eval,
                    test_actor_email=audit_test_actor_email,
                ),
            )
        except Exception as exc:
            logger.exception("BigQuery SOC audit insert failed: %s", exc)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time) -> None:
        kwargs = kwargs if isinstance(kwargs, dict) else {}
        ctx = self._resolve_trusted_ctx(kwargs, pop_on_final=False)
        if not ctx:
            return
        if self._may_still_be_answered(ctx, kwargs):
            return
        self._pop_trusted_ctx(ctx)
        exc = kwargs.get("exception") or kwargs.get("original_exception")
        await self._finish_failed_request(ctx, kwargs, exc, response_obj)

    async def _finish_failed_request(
        self,
        ctx: Dict[str, Any],
        kwargs: Dict[str, Any],
        exc: Any,
        response_obj: Any = None,
    ) -> None:
        """Release the reservation and record the failure. Runs once per request."""
        if isinstance(ctx, _RequestState):
            self._pop_trusted_ctx(ctx)
        self._cancel_stream_settle_watchdog(ctx)

        http_status, error_code = _extract_failure_status_and_code(exc, response_obj)
        if isinstance(exc, asyncio.CancelledError) and http_status == 500 and error_code == "UPSTREAM_ERROR":
            http_status, error_code = 499, "CLIENT_DISCONNECTED"
        stream_err = ctx.get("_stream_error")
        if stream_err is not None and (exc is None or (http_status == 500 and error_code == "UPSTREAM_ERROR")):
            http_status, error_code = int(stream_err[0]), str(stream_err[1])
        ttft_ms = ctx.get("ttft_ms")
        partial_cost_micro = int(ctx.get("_partial_settled_cost_micro") or 0)
        partial_tokens = ctx.get("_partial_settled_tokens") or (0, 0, 0, 0)
        prompt_est = int(ctx.get("prompt_est_input_tokens") or 0)
        is_local_rejection = bool(ctx.get("_local_rejection")) or http_status in (
            400,
            401,
            402,
            403,
            426,
            429,
        )
        is_client_cancel = (
            isinstance(exc, asyncio.CancelledError)
            or http_status == 499
            or error_code in ("CLIENT_DISCONNECTED", "CLIENT_CANCELLED")
            or bool(ctx.get("_client_cancelled"))
        )
        settle_micro = 0
        if (
            is_client_cancel
            and bool(ctx.get("_forwarded_upstream"))
            and not bool(ctx.get("fail_open"))
            and not is_local_rejection
            and stream_err is None
            and not ctx.get("_settled")
            and ttft_ms is None
            and partial_cost_micro == 0
            and prompt_est > 0
        ):
            served_model = str(ctx.get("served_model") or ctx.get("requested_model") or "")
            served_model_cfg = self._lookup_cached_model_pricing(served_model) if served_model else None
            shape_data: Dict[str, Any] = {}
            if ctx.get("_prompt_is_contents"):
                shape_data["contents"] = []
            if ctx.get("_has_cache_points"):
                shape_data["cache_control_injection_points"] = True
            req_cached_share = float(ctx.get("cached_share") or 0.0)
            prompt_cost_micro = self._estimate_price_micro_usd(
                shape_data,
                served_model,
                served_model_cfg,
                prompt_est,
                0,
                0,
                cached_share=req_cached_share,
            )
            raw_reserved = None
            for rkey in ("reserved_micro_usd", "reservation_micro_usd", "reserved_micro"):
                if ctx.get(rkey) is not None:
                    raw_reserved = ctx.get(rkey)
                    break
            reserved_micro = int(raw_reserved) if raw_reserved is not None else prompt_cost_micro
            settle_micro = max(0, min(prompt_cost_micro, reserved_micro))
            if settle_micro > 0:
                partial_cost_micro = settle_micro
                ctx["_partial_settled_cost_micro"] = settle_micro
                cached_est = int(prompt_est * min(1.0, max(0.0, req_cached_share)))
                partial_tokens = (prompt_est, cached_est, 0, 0)
                ctx["_partial_settled_tokens"] = partial_tokens

        await self._settle_once(ctx, actual_micro_usd=settle_micro)

        if not _claim_finops_emit(ctx):
            return

        latency_ms = max(int(time.time() * 1000) - int(ctx.get("started_at_ms") or 0), 0)
        trace_id = (
            _normalize_trace_id(ctx.get("trace_id"))
            or _normalize_trace_id(_lookup_metadata_key(kwargs, "trace_id"))
            or _extract_trace_context(kwargs)[0]
        )
        span_id = str(ctx.get("span_id") or "")
        auth_method = str(ctx.get("auth_method") or "virtual_key")
        budget_check_ms = ctx.get("budget_check_ms")
        model_armor_ms = self._extract_model_armor_ms(kwargs, ctx=ctx)
        fallback_models = ctx.get("fallback_models") or None
        message = "Gateway upstream request failed"
        if fallback_models and ttft_ms is not None:
            message = "Stream broke after it had started, so no fallback model could take over"

        _log_structured(
            "ERROR" if http_status >= 500 else "WARNING",
            message,
            trace_id=trace_id,
            span_id=span_id,
            request_id=ctx["request_id"],
            user_email=ctx["hierarchy"]["user_email"],
            bu_id=ctx["hierarchy"]["bu_id"],
            team_id=ctx["hierarchy"]["team_id"],
            auth_method=auth_method,
            repo_slug=ctx.get("repo_slug"),
            project_tag=ctx.get("project_tag"),
            workflow_type=ctx.get("workflow_type"),
            conversation_id=ctx.get("conversation_id"),
            requested_model=ctx["requested_model"],
            served_model=ctx["served_model"],
            egress_boundary=ctx.get("egress_boundary"),
            wire_protocol=ctx.get("wire_protocol"),
            budget_action=ctx["budget_action"],
            shadow_decision=ctx.get("shadow_decision"),
            triggered_scope=ctx["triggered_scope"],
            latency_ms=latency_ms,
            ttft_ms=ttft_ms,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
            http_status=http_status,
            error_code=error_code,
            estimated_usd=round(partial_cost_micro / MICRO_USD, 6) if partial_cost_micro else None,
        )

        if not self._has_finops_sink():
            return
        await self._write_finops_row_async(
            label="Non-fatal BigQuery FinOps insert error on failure path",
            log_exception=False,
            request_id=ctx["request_id"],
            trace_id=trace_id,
            hierarchy=ctx["hierarchy"],
            requested_model=ctx["requested_model"],
            served_model=ctx["served_model"],
            budget_action=ctx["budget_action"],
            triggered_scope=ctx["triggered_scope"],
            tokens=partial_tokens,
            cost_usd=partial_cost_micro / MICRO_USD,
            latency_ms=latency_ms,
            http_status=http_status,
            client_surface=str(ctx.get("client_surface") or "antigravity"),
            auth_method=auth_method,
            error_code=error_code,
            ttft_ms=ttft_ms,
            budget_check_ms=budget_check_ms,
            model_armor_ms=model_armor_ms,
            repo_slug=ctx.get("repo_slug"),
            project_tag=ctx.get("project_tag"),
            workflow_type=ctx.get("workflow_type"),
            conversation_id=ctx.get("conversation_id"),
            effort=ctx.get("effort"),
        )


# Warn loudly at startup if CLIENT_IP_HASH_SALT is default in production
_warn_if_default_ip_salt()

# Export singleton instances referenced by gateway/config.yaml.
# Share singletons across LiteLLM's per-entry `exec_module` loads via `_PROCESS_SHARED_STATE`
# so all 3 YAML callback entries (`antigravity_compat`, `hierarchical_budget`, `native_model_armor`)
# share identical instances, caches, Redis pools, and live `_RequestState` context registries
# without initializing duplicate BigQuery/PubSub clients on repeated module loads.
if "singleton_antigravity_compat" not in _PROCESS_SHARED_STATE:
    _PROCESS_SHARED_STATE["singleton_antigravity_compat"] = AntigravityCompatCallback()
if "singleton_native_model_armor" not in _PROCESS_SHARED_STATE:
    _PROCESS_SHARED_STATE["singleton_native_model_armor"] = NativeGenAIModelArmorCallback()
if "singleton_hierarchical_budget" not in _PROCESS_SHARED_STATE:
    _PROCESS_SHARED_STATE["singleton_hierarchical_budget"] = HierarchicalBudgetCallback()
antigravity_compat = _PROCESS_SHARED_STATE["singleton_antigravity_compat"]
native_model_armor = _PROCESS_SHARED_STATE["singleton_native_model_armor"]
hierarchical_budget = _PROCESS_SHARED_STATE["singleton_hierarchical_budget"]

# Mount authenticated Antigravity OTLP endpoints (`/agy-otel/v1/logs`, `/agy-otel/v1/traces`)
# onto LiteLLM Proxy's FastAPI app when running inside the gateway server.
if _otel_ingest is not None:
    try:
        _otel_ingest.try_register_routes()
    except Exception as _reg_exc:  # pragma: no cover
        logger.warning("Deferred Antigravity OTLP route registration skipped: %s", _reg_exc)
