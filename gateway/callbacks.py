"""LiteLLM OSS custom callbacks for Google Antigravity Enterprise Gateway.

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
import datetime as dt
import ipaddress
import json
import logging
import os
import pathlib
import re
import tempfile
import time
import uuid
try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]
from typing import Any, AsyncGenerator, Dict, List, Optional, Set, Tuple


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
from urllib.parse import urlparse

from fastapi import HTTPException
from litellm.integrations.custom_logger import CustomLogger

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

logger = logging.getLogger("agy.gateway.callbacks")

MICRO_USD = 1_000_000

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
    "openai/",
    "anthropic/",
    "xai/",
)

EFFORT_SUFFIXES: Tuple[str, ...] = (
    "-xhigh",
    "-low",
    "-medium",
    "-high",
    "-thinking",
)

_GENAI_URL_MODEL_RE = re.compile(r"/models/([^/:?]+)(?::[a-zA-Z0-9_]+)?(?:\?|$)")
_SSE_EVENT_SPLIT_RE = re.compile(r"\r?\n\r?\n")
_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")

THINKING_LEVEL_TO_BUDGET: Dict[str, int] = {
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

# Fallback long-context rules: (threshold_input_tokens, multiplier)
FALLBACK_LONG_CONTEXT_RULES: Dict[str, Tuple[int, float]] = {
    "gemini-4-hydrogen": (1_000_000, 1.0),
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


def _extract_requested_model(data: Dict[str, Any], default: str = "gemini-4-hydrogen") -> str:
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
    """Store key on data['metadata'] and mirror onto data['litellm_metadata'] when present."""
    md = _ensure_metadata_dict(data)
    md[key] = value
    litellm_md = data.get("litellm_metadata")
    if isinstance(litellm_md, dict):
        litellm_md[key] = value
    return md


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


def _extract_client_surface(data: Any) -> str:
    """Derive a clean FinOps client_surface label from X-AGY-Client-Surface or User-Agent."""
    headers: Dict[str, Any] = {}
    if isinstance(data, dict):
        proxy_req = data.get("proxy_server_request")
        if isinstance(proxy_req, dict) and isinstance(proxy_req.get("headers"), dict):
            headers.update(proxy_req["headers"])
        for md_key in ("metadata", "litellm_metadata"):
            md = data.get(md_key)
            if isinstance(md, dict) and isinstance(md.get("headers"), dict):
                headers.update(md["headers"])
        extra_headers = data.get("extra_headers")
        if isinstance(extra_headers, dict):
            headers.update(extra_headers)

    lower_headers = {str(k).lower(): str(v) for k, v in headers.items() if v is not None}
    explicit = lower_headers.get("x-agy-client-surface", "").strip().lower()
    if explicit:
        return re.sub(r"[^a-z0-9._-]", "-", explicit)[:48]

    ua = lower_headers.get("user-agent", "").strip().lower()
    if not ua:
        return "antigravity"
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


def _safe_field(obj: Any, key: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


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


class AntigravityCompatCallback(CustomLogger):
    """Preserves Antigravity billing headers and normalizes protojson payloads."""

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        # 1. Preserve Antigravity Enterprise Gateway attribution headers upstream
        proxy_req = data.get("proxy_server_request") or {}
        incoming_headers = {
            k.lower(): v for k, v in (proxy_req.get("headers") or {}).items()
        }
        extra_headers = dict(data.get("extra_headers") or {})
        for hdr_lower, hdr_canonical in (
            ("user-agent", "User-Agent"),
            ("x-goog-api-client", "X-Goog-Api-Client"),
            ("x-goog-ext-525006001-bin", "X-Goog-Ext-525006001-bin"),
        ):
            if incoming_headers.get(hdr_lower):
                extra_headers[hdr_canonical] = incoming_headers[hdr_lower]
        if extra_headers:
            data["extra_headers"] = extra_headers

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
                    level = str(thinking_cfg.pop("thinkingLevel")).upper()
                    thinking_cfg["thinkingBudget"] = THINKING_LEVEL_TO_BUDGET.get(level, 4096)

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

        return data


class NativeGenAIModelArmorCallback(CustomLogger):
    """Direct regional Google Cloud Model Armor enforcement for native Google GenAI.

    LiteLLM v1.113+ built-in `model_armor` skips native GenAI `contents` on pre_call
    and classifies raw Gemini SSE streams as OPAQUE_SSE (failing closed with HTTP 500).
    This callback calls regional Model Armor REST endpoints directly on GenAI prompts,
    non-streaming GenerateContentResponse payloads, and parsed Gemini SSE frames.
    """

    def __init__(self) -> None:
        super().__init__()
        self._project_id = os.getenv("GCP_PROJECT_ID", "").strip()
        self._location = (
            os.getenv("MODEL_ARMOR_LOCATION") or os.getenv("GCP_REGION") or "asia-southeast1"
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
        self._creds: Any = None
        self._creds_lock = asyncio.Lock()
        self._http_client: Any = None
        self._http_lock = asyncio.Lock()
        self._redis: Any = None
        self._ops_cache: Optional[Tuple[float, Dict[str, str]]] = None
        self._config_cache_ttl_sec: float = DEFAULT_CONFIG_CACHE_TTL_SEC

    async def _get_live_ops_settings(self) -> Dict[str, str]:
        """Read live `agy:ops:settings` hash from Redis (15s TTL cache)."""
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
                    except Exception as exc:
                        logger.warning("Failed to read agy:ops:settings from Redis: %s", exc)
                        ops = self._ops_cache[1] if self._ops_cache is not None else {}
        else:
            budget_cb = globals().get("hierarchical_budget")
            if budget_cb is not None and (
                getattr(budget_cb, "_redis", None) is not None
                or bool(os.getenv("REDIS_HOST", "").strip())
            ):
                ops = await budget_cb._get_ops_settings()
        return ops

    async def _get_model_armor_mode(self) -> str:
        """Read live `model_armor_mode` from Redis `agy:ops:settings` (15s TTL cache)."""
        ops = await self._get_live_ops_settings()
        mode = str(ops.get("model_armor_mode", "enforce_mask")).strip().lower()
        if mode in ("disabled", "observe_only", "enforce_mask"):
            return mode
        return "enforce_mask"

    async def _get_effective_template_id(self) -> str:
        """Read live `model_armor_template_id` from Redis `agy:ops:settings`, falling back to env var."""
        ops = await self._get_live_ops_settings()
        live_tpl = str(ops.get("model_armor_template_id", "") or "").strip()
        return live_tpl or self._template_id

    def _is_configured(self, template_override: Optional[str] = None) -> bool:
        tpl = (template_override if template_override is not None else self._template_id).strip()
        return bool(self._enabled and self._project_id and tpl)

    def _endpoint_url(self, method: str, template_override: Optional[str] = None) -> str:
        loc = self._location or "asia-southeast1"
        tpl = (template_override if template_override is not None else self._template_id).strip()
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

    async def _get_access_token(self) -> str:
        async with self._creds_lock:
            if self._creds is None:
                if google is None:
                    raise RuntimeError("google-auth package is not installed")
                loop = asyncio.get_running_loop()
                creds, _ = await loop.run_in_executor(
                    None,
                    lambda: google.auth.default(
                        scopes=["https://www.googleapis.com/auth/cloud-platform"]
                    ),
                )
                self._creds = creds
            if not getattr(self._creds, "valid", False) or getattr(self._creds, "expired", True):
                if GoogleAuthRequest is None:
                    raise RuntimeError("google.auth.transport.requests is not available")
                loop = asyncio.get_running_loop()
                await loop.run_in_executor(None, lambda: self._creds.refresh(GoogleAuthRequest()))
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

    async def _call_model_armor(self, method: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        token = await self._get_access_token()
        client = await self._get_http_client()
        template_id = await self._get_effective_template_id()
        resp = await client.post(
            self._endpoint_url(method, template_id),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            json=payload,
        )
        resp.raise_for_status()
        body = resp.json()
        if not isinstance(body, dict):
            raise RuntimeError("Unexpected non-JSON-object response from Model Armor")
        return body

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

    @classmethod
    def _evaluate_sanitization_result(
        cls,
        api_resp: Dict[str, Any],
        original_text: str,
    ) -> Tuple[str, str, List[str]]:
        """Interpret Model Armor sanitizationResult into (verdict, text, matched_filters).

        Verdicts:
          - "BLOCKED": non-SDP violation (PI/jailbreak, RAI, CSAM, malicious URI) or
                       SDP match without a de-identified text replacement.
          - "MASKED":  SDP deidentifyResult matched and produced replacement text, with
                       zero non-SDP filter violations.
          - "PASS":    No filters matched.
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
        sdp_masked = False
        sanitized_text = original_text
        sdp_info_types: List[str] = []

        for filter_name, filter_val in filter_results.items():
            if filter_name == "sdp":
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
                if cls._has_match_found(filter_val):
                    blocked_filters.append(str(filter_name))

        if blocked_filters:
            return "BLOCKED", "", blocked_filters
        if sdp_masked:
            return "MASKED", sanitized_text, sdp_info_types or ["sdp"]
        if overall_match == "MATCH_FOUND":
            return "BLOCKED", "", ["model_armor_match"]
        return "PASS", original_text, []

    async def _sanitize_text(self, method: str, text: str) -> Tuple[str, str, List[str]]:
        if not text:
            return "PASS", text, []
        body_key = "userPromptData" if method == "sanitizeUserPrompt" else "modelResponseData"
        try:
            api_resp = await self._call_model_armor(method, {body_key: {"text": text}})
            return self._evaluate_sanitization_result(api_resp, text)
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("Native GenAI Model Armor %s failed: %s", method, exc)
            if self._fail_on_error:
                raise HTTPException(
                    status_code=503,
                    detail="Enterprise Model Armor guardrail temporarily unavailable (fail-closed).",
                ) from exc
            return "PASS", text, []

    @staticmethod
    def _ensure_ma_state(data: Dict[str, Any]) -> Dict[str, Any]:
        existing = _lookup_metadata_key(data, "_agy_model_armor")
        if isinstance(existing, dict):
            return existing
        state: Dict[str, Any] = {
            "verdict": "PASS",
            "prompt_verdict": "PASS",
            "response_verdict": "PASS",
            "sanitized_prompt": [],
            "sanitized_response": "",
            "sanitized_response_chunks": [],
            "matched_filters": [],
        }
        _sync_metadata_key(data, "_agy_model_armor", state)
        return state

    @staticmethod
    def _merge_verdict(current: str, incoming: str) -> str:
        rank = {"PASS": 0, "MASKED": 1, "BLOCKED": 2}
        return incoming if rank.get(incoming, 0) > rank.get(current, 0) else current

    async def _emit_blocked_audit(
        self,
        *,
        user_api_key_dict: Any,
        data: Dict[str, Any],
        stage: str,
        matched_filters: List[str],
        sanitized_prompt: List[Dict[str, str]],
    ) -> None:
        """Persist Plane A (400 metadata) and Plane B (SOC BLOCKED) rows when Model Armor blocks a call."""
        budget_cb = globals().get("hierarchical_budget")
        if budget_cb is None or getattr(budget_cb, "_bq_client", None) is None:
            return
        ctx = _lookup_metadata_key(data, "_agy_ctx")
        if isinstance(ctx, dict) and ctx.get("hierarchy"):
            hierarchy = ctx["hierarchy"]
            request_id = str(ctx.get("request_id") or uuid.uuid4())
            trace_id = str(ctx.get("trace_id") or f"tr-{uuid.uuid4().hex[:16]}")
            requested_model = str(ctx.get("requested_model") or _extract_requested_model(data, default="gemini-4-hydrogen"))
            served_model = str(ctx.get("served_model") or requested_model)
            started_ms = int(ctx.get("started_at_ms") or int(time.time() * 1000))
            latency_ms = max(int(time.time() * 1000) - started_ms, 0)
            # Release inflight reservation if Model Armor blocked after budget reserve (e.g. response stage)
            try:
                await budget_cb._settle_once(ctx, actual_micro_usd=0)
            except Exception as exc:
                logger.warning("Failed to release budget reservation after Model Armor block: %s", exc)
        else:
            hierarchy = HierarchicalBudgetCallback._extract_hierarchy(user_api_key_dict)
            request_id = str(uuid.uuid4())
            trace_id = str(_lookup_metadata_key(data, "trace_id") or f"tr-{uuid.uuid4().hex[:16]}")
            requested_model = _extract_requested_model(data, default="gemini-4-hydrogen")
            served_model = requested_model
            latency_ms = 0

        filter_label = ",".join(matched_filters) if matched_filters else "policy"
        redacted_prompt = sanitized_prompt or [
            {"role": "user", "text": f"[BLOCKED_BY_MODEL_ARMOR:{filter_label}]"}
        ]
        redacted_response = f"[BLOCKED_BY_MODEL_ARMOR:{stage}:{filter_label}]"
        client_surface = (
            str(ctx.get("client_surface") or "")
            if isinstance(ctx, dict) and ctx
            else _extract_client_surface(data)
        ) or "antigravity"
        loop = asyncio.get_running_loop()
        try:
            await loop.run_in_executor(
                None,
                lambda: budget_cb._emit_finops_row(
                    request_id=request_id,
                    trace_id=trace_id,
                    hierarchy=hierarchy,
                    requested_model=requested_model,
                    served_model=served_model,
                    budget_action="ALLOW",
                    triggered_scope=f"model_armor_{stage}",
                    tokens=(0, 0, 0, 0),
                    cost_usd=0.0,
                    latency_ms=latency_ms,
                    http_status=400,
                    client_surface=client_surface,
                ),
            )
        except Exception as exc:
            logger.warning("Non-fatal BigQuery FinOps insert error on Model Armor BLOCK: %s", exc)
        try:
            await loop.run_in_executor(
                None,
                lambda: budget_cb._emit_soc_audit_row(
                    request_id=request_id,
                    trace_id=trace_id,
                    hierarchy=hierarchy,
                    served_model=served_model,
                    model_armor_verdict="BLOCKED",
                    redacted_prompt=redacted_prompt,
                    redacted_response=redacted_response,
                ),
            )
        except Exception as exc:
            logger.warning("Non-fatal BigQuery SOC audit insert error on Model Armor BLOCK: %s", exc)

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        if not self._is_native_genai_request(data, call_type):
            return data
        effective_tpl = await self._get_effective_template_id()
        if not self._is_configured(effective_tpl):
            return data

        mode = await self._get_model_armor_mode()
        if mode == "disabled":
            return data
        observe_only = mode == "observe_only"

        ma_state = self._ensure_ma_state(data)
        targets: List[Tuple[str, Dict[str, Any]]] = []

        sys_inst = data.get("systemInstruction") or data.get("system_instruction")
        if isinstance(sys_inst, dict) and isinstance(sys_inst.get("parts"), list):
            for part in sys_inst["parts"]:
                if isinstance(part, dict) and isinstance(part.get("text"), str) and part["text"]:
                    targets.append(("system", part))

        contents = data.get("contents")
        if isinstance(contents, list):
            for turn in contents:
                if not isinstance(turn, dict):
                    continue
                role = str(turn.get("role") or "user")
                for part in turn.get("parts") or []:
                    if isinstance(part, dict) and isinstance(part.get("text"), str) and part["text"]:
                        targets.append((role, part))

        sanitized_prompt: List[Dict[str, str]] = []
        for role, part in targets:
            verdict, sanitized_text, filters = await self._sanitize_text(
                "sanitizeUserPrompt", part["text"]
            )
            if filters:
                for flt in filters:
                    if flt not in ma_state["matched_filters"]:
                        ma_state["matched_filters"].append(flt)
            if verdict == "BLOCKED":
                ma_state["verdict"] = "BLOCKED"
                ma_state["prompt_verdict"] = "BLOCKED"
                if not observe_only:
                    sanitized_prompt.append(
                        {"role": role, "text": f"[BLOCKED_BY_MODEL_ARMOR:{','.join(filters) or 'policy'}]"}
                    )
                    ma_state["sanitized_prompt"] = sanitized_prompt
                    await self._emit_blocked_audit(
                        user_api_key_dict=user_api_key_dict,
                        data=data,
                        stage="prompt",
                        matched_filters=list(ma_state["matched_filters"]),
                        sanitized_prompt=sanitized_prompt,
                    )
                    raise HTTPException(
                        status_code=400,
                        detail="Request blocked by Enterprise Model Armor policy.",
                    )
                sanitized_prompt.append({"role": role, "text": "[OBSERVED_POLICY_VIOLATION]"})
                continue
            if verdict == "MASKED":
                ma_state["prompt_verdict"] = self._merge_verdict(
                    ma_state["prompt_verdict"], "MASKED"
                )
                ma_state["verdict"] = self._merge_verdict(ma_state["verdict"], "MASKED")
                if not observe_only:
                    part["text"] = sanitized_text
                sanitized_prompt.append({"role": role, "text": sanitized_text})
                continue
            sanitized_prompt.append({"role": role, "text": part["text"]})

        ma_state["sanitized_prompt"] = sanitized_prompt
        return data

    async def _sanitize_genai_candidates(
        self,
        response_obj: Any,
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
    ) -> Tuple[bool, List[str]]:
        """Sanitize candidates[*].content.parts[*].text in-place. Returns (mutated, texts)."""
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
                if not isinstance(text, str) or not text:
                    continue
                verdict, sanitized_text, filters = await self._sanitize_text(
                    "sanitizeModelResponse", text
                )
                if filters:
                    for flt in filters:
                        if flt not in ma_state["matched_filters"]:
                            ma_state["matched_filters"].append(flt)
                if verdict == "BLOCKED":
                    ma_state["verdict"] = "BLOCKED"
                    ma_state["response_verdict"] = "BLOCKED"
                    if not observe_only:
                        raise HTTPException(
                            status_code=400,
                            detail="Response blocked by Enterprise Model Armor policy.",
                        )
                    sanitized_texts.append("[OBSERVED_POLICY_VIOLATION]")
                    continue
                if verdict == "MASKED":
                    if not observe_only:
                        if isinstance(part, dict):
                            part["text"] = sanitized_text
                        else:
                            setattr(part, "text", sanitized_text)
                        mutated = True
                    ma_state["response_verdict"] = self._merge_verdict(
                        ma_state["response_verdict"], "MASKED"
                    )
                    ma_state["verdict"] = self._merge_verdict(ma_state["verdict"], "MASKED")
                    sanitized_texts.append(sanitized_text)
                else:
                    sanitized_texts.append(text)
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
        if _safe_field(response, "candidates") is None:
            return response

        mode = await self._get_model_armor_mode()
        if mode == "disabled":
            return response

        ma_state = self._ensure_ma_state(data if isinstance(data, dict) else {})
        try:
            _, texts = await self._sanitize_genai_candidates(
                response, ma_state, observe_only=(mode == "observe_only")
            )
        except HTTPException as exc:
            if exc.status_code == 400 and ma_state.get("response_verdict") == "BLOCKED":
                await self._emit_blocked_audit(
                    user_api_key_dict=user_api_key_dict,
                    data=data if isinstance(data, dict) else {},
                    stage="response",
                    matched_filters=list(ma_state.get("matched_filters") or []),
                    sanitized_prompt=list(ma_state.get("sanitized_prompt") or []),
                )
            raise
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
        ma_state = _lookup_metadata_key(data, "_agy_model_armor")
        if not isinstance(ma_state, dict):
            return {}
        headers: Dict[str, str] = {
            "X-AGY-Model-Armor-Verdict": str(ma_state.get("verdict") or "PASS"),
        }
        findings = ma_state.get("matched_filters") or []
        if isinstance(findings, list) and findings:
            headers["X-AGY-Model-Armor-Findings"] = ",".join(str(f) for f in findings)
        return headers

    async def _process_sse_event(
        self,
        raw_event: str,
        request_data: Dict[str, Any],
        ma_state: Dict[str, Any],
        *,
        observe_only: bool = False,
    ) -> str:
        """Parse one complete SSE event, sanitize Gemini JSON candidates, and re-serialize."""
        lines = raw_event.splitlines()
        data_lines: List[str] = []
        other_lines: List[str] = []
        for line in lines:
            if line.startswith("data:"):
                data_lines.append(line[5:].lstrip(" "))
            else:
                other_lines.append(line)

        if not data_lines:
            return raw_event

        payload_str = "\n".join(data_lines).strip()
        if not payload_str or payload_str == "[DONE]":
            return raw_event

        try:
            frame = json.loads(payload_str)
        except json.JSONDecodeError:
            return raw_event

        if not isinstance(frame, dict):
            return raw_event

        # Capture stream usageMetadata so async_log_success_event always has exact token counts
        usage_meta = frame.get("usageMetadata") or frame.get("usage_metadata")
        if isinstance(usage_meta, dict):
            _sync_metadata_key(request_data, "_agy_stream_usage", usage_meta)

        if isinstance(frame.get("candidates"), list):
            mutated, texts = await self._sanitize_genai_candidates(
                frame, ma_state, observe_only=observe_only
            )
            if texts:
                ma_state["sanitized_response_chunks"].extend(texts)
                ma_state["sanitized_response"] = "".join(ma_state["sanitized_response_chunks"])
            if mutated:
                rebuilt_lines = list(other_lines)
                rebuilt_lines.append(f"data: {json.dumps(frame, ensure_ascii=False)}")
                return "\n".join(rebuilt_lines)

        return raw_event

    async def async_post_call_streaming_iterator_hook(
        self,
        user_api_key_dict: Any,
        response: Any,
        request_data: Dict[str, Any],
        **kwargs: Any,
    ) -> AsyncGenerator[Any, None]:
        effective_tpl = await self._get_effective_template_id()
        if not self._is_configured(effective_tpl) or not self._is_native_genai_request(request_data):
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
        buffer = ""
        emit_bytes: Optional[bool] = None

        try:
            async for chunk in response:
                if isinstance(chunk, (bytes, bytearray)):
                    emit_bytes = True
                    buffer += chunk.decode("utf-8", errors="replace")
                elif isinstance(chunk, str):
                    if emit_bytes is None:
                        emit_bytes = False
                    buffer += chunk
                else:
                    # Non-SSE structured chunk (dict or GenerateContentResponse / ModelResponseStream)
                    usage_meta = _safe_field(chunk, "usageMetadata") or _safe_field(
                        chunk, "usage_metadata"
                    )
                    if usage_meta is not None:
                        _sync_metadata_key(req_data, "_agy_stream_usage", usage_meta)
                    if _safe_field(chunk, "candidates") is not None:
                        _, texts = await self._sanitize_genai_candidates(
                            chunk, ma_state, observe_only=observe_only
                        )
                        if texts:
                            ma_state["sanitized_response_chunks"].extend(texts)
                            ma_state["sanitized_response"] = "".join(
                                ma_state["sanitized_response_chunks"]
                            )
                    yield chunk
                    continue

                # Flush every complete SSE event delimited by a blank line
                parts = _SSE_EVENT_SPLIT_RE.split(buffer)
                buffer = parts.pop()
                for event_body in parts:
                    if not event_body.strip():
                        continue
                    processed = await self._process_sse_event(
                        event_body, req_data, ma_state, observe_only=observe_only
                    )
                    out_frame = f"{processed}\n\n"
                    yield out_frame.encode("utf-8") if emit_bytes else out_frame

            # Flush trailing partial event at EOF if present
            if buffer.strip():
                processed = await self._process_sse_event(
                    buffer, req_data, ma_state, observe_only=observe_only
                )
                out_frame = f"{processed}\n\n"
                yield out_frame.encode("utf-8") if emit_bytes else out_frame
        finally:
            if ma_state.get("sanitized_response_chunks"):
                ma_state["sanitized_response"] = "".join(ma_state["sanitized_response_chunks"])


class HierarchicalBudgetCallback(CustomLogger):
    """Atomic 5-scope USD budget enforcement, graceful Flash downgrade & split-plane logging."""

    def __init__(self) -> None:
        super().__init__()
        self._redis: Any = None
        self._lua_sha: Optional[str] = None
        self._redis_lock = asyncio.Lock()
        self._temp_ca_path: Optional[str] = None
        self._lua_source = (pathlib.Path(__file__).parent / "redis_budget.lua").read_text(
            encoding="utf-8"
        )
        self._fail_open = os.getenv("BUDGET_FAIL_OPEN", "false").lower() == "true"
        self._portal_url = os.getenv("CONTROL_PLANE_PORTAL_URL", "https://ai-portal.corp.internal")
        self._alerts_topic = os.getenv("BUDGET_ALERTS_TOPIC", "")
        self._bq_finops_table = os.getenv("BQ_FINOPS_TABLE", "")
        self._bq_soc_table = os.getenv("BQ_SOC_AUDIT_TABLE", "")
        self._pubsub_client = (
            pubsub_v1.PublisherClient() if (pubsub_v1 and self._alerts_topic) else None
        )
        self._bq_client = (
            bigquery.Client() if (bigquery and (self._bq_finops_table or self._bq_soc_table)) else None
        )
        self._est_reservation_micro_usd = int(
            os.getenv("BUDGET_EST_RESERVATION_MICRO_USD", "250000")
        )  # $0.25 default
        self._reservation_ttl_sec = int(
            os.getenv("BUDGET_RESERVATION_TTL_SEC", "3600")
        )  # Align with 60m streaming timeout
        self._config_cache_ttl_sec: float = DEFAULT_CONFIG_CACHE_TTL_SEC
        self._model_cache: Dict[str, Tuple[float, Optional[Dict[str, str]]]] = {}
        self._ops_cache: Optional[Tuple[float, Dict[str, str]]] = None
        self._bg_tasks: Set[asyncio.Task[Any]] = set()
        self._webhook_client: Any = None
        self._webhook_lock = asyncio.Lock()

    async def _get_model_config(self, model_id: str) -> Optional[Dict[str, str]]:
        """Read live model config hash `agy:model:<model_id>` with 15s TTL in-memory cache."""
        norm_model = _normalize_model_id(model_id)
        if not norm_model:
            return None
        now_mono = time.monotonic()
        cached = self._model_cache.get(norm_model)
        if cached is not None and now_mono < cached[0]:
            return cached[1]
        try:
            r = await self._get_redis()
            hgetall_fn = getattr(r, "hgetall", None)
            if not callable(hgetall_fn):
                return None
            raw = await hgetall_fn(f"agy:model:{norm_model}")
            data: Optional[Dict[str, str]] = (
                {str(k): str(v) for k, v in raw.items()}
                if isinstance(raw, dict) and len(raw) > 0
                else None
            )
            self._model_cache[norm_model] = (now_mono + self._config_cache_ttl_sec, data)
            return data
        except Exception as exc:
            logger.debug("Optional Redis model config read failed for %s: %s", norm_model, exc)
            return cached[1] if cached is not None else None

    async def _get_ops_settings(self) -> Dict[str, str]:
        """Read live Ops guardrail settings hash `agy:ops:settings` with 15s TTL cache."""
        now_mono = time.monotonic()
        if self._ops_cache is not None and now_mono < self._ops_cache[0]:
            return self._ops_cache[1]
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

    async def _post_webhook(self, provider: str, url: str, alert_obj: Dict[str, Any]) -> None:
        """Non-blocking HTTPS webhook delivery for Slack/Teams budget alerts."""
        if not _is_safe_webhook_url(url):
            logger.warning("Blocked unsafe %s webhook URL by SSRF guard", provider)
            return
        client = await self._get_webhook_client()
        if client is None:
            return
        summary = (
            f"[AGY Budget {alert_obj['actionTaken']}] Scope {alert_obj['scopeName']} crossed "
            f"{alert_obj['thresholdPct']}% ({alert_obj['actualPct']}% used) on "
            f"{alert_obj['requestedModel']} ({alert_obj.get('userEmail') or 'unknown'})"
        )
        if provider == "teams":
            body: Dict[str, Any] = {
                "@type": "MessageCard",
                "@context": "https://schema.org/extensions",
                "summary": summary,
                "title": f"Antigravity AI Budget Alert ({alert_obj['thresholdPct']}%)",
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
        except Exception as exc:
            logger.warning("Non-fatal %s webhook delivery failure: %s", provider, exc)

    def _schedule_webhook_dispatch(self, provider: str, url: str, alert_obj: Dict[str, Any]) -> None:
        if not _is_safe_webhook_url(url):
            logger.warning("Skipping unsafe %s webhook URL (SSRF guard)", provider)
            return
        try:
            task = asyncio.create_task(self._post_webhook(provider, url, alert_obj))
            self._bg_tasks.add(task)
            task.add_done_callback(self._bg_tasks.discard)
        except RuntimeError:
            pass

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
    ) -> None:
        if not alerts_csv:
            return

        day = now_utc.strftime("%Y-%m-%d")
        month = now_utc.strftime("%Y-%m")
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

        slack_url = str(ops_cfg.get("slack_webhook_url") or "").strip()
        teams_url = str(ops_cfg.get("teams_webhook_url") or "").strip()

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
            action_taken = (
                "BLOCK"
                if threshold_pct >= 100
                else "DOWNGRADE"
                if threshold_pct >= 90
                else "NOTIFY"
            )

            settled_micro = 0
            inflight_micro = 0
            effective_limit_micro = 0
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
                        pol = await hgetall_fn(policy_key)
                        if isinstance(pol, dict) and pol:
                            lim_m = _safe_int(pol.get("limit_micro_usd"))
                            top_m = _safe_int(pol.get("topup_micro_usd"))
                            exp_ep = _safe_int(pol.get("topup_expires_epoch"))
                            if exp_ep > 0 and int(time.time()) > exp_ep:
                                top_m = 0
                            effective_limit_micro = lim_m + top_m
                except Exception:
                    pass

            # Projected spend matches the exact numerator evaluated by redis_budget.lua:
            # - Admitted calls already added est_reservation into `inflight_key`
            # - BLOCKed calls did not reserve, so add est_reservation to match Lua's projected total
            est_addon = self._est_reservation_micro_usd if action == "BLOCK" else 0
            projected_micro = settled_micro + inflight_micro + est_addon
            spend_usd = round(projected_micro / MICRO_USD, 4)
            effective_limit_usd = round(effective_limit_micro / MICRO_USD, 4)
            if len(parts) < 3 and effective_limit_micro > 0 and projected_micro > 0:
                scope_pct = int((projected_micro * 100) // effective_limit_micro)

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
                "acknowledged": False,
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

            if slack_url:
                self._schedule_webhook_dispatch("slack", slack_url, alert_obj)
            if teams_url:
                self._schedule_webhook_dispatch("teams", teams_url, alert_obj)

    async def _resolve_live_downgrade_target(
        self,
        *,
        requested_model: str,
        triggered_scope: str,
        hierarchy: Dict[str, str],
        model_cfg: Optional[Dict[str, str]],
    ) -> Optional[str]:
        """Resolve 90% downgrade target honoring policy map override, live Redis model config, and fallback map."""
        # 1. Check triggered scope policy hash for an explicit downgrade_map_json override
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
                            candidate = _normalize_model_id(parsed_map[requested_model])
                            default_target = DEFAULT_DOWNGRADE_MAP.get(requested_model)
                            if candidate and candidate != requested_model and candidate != default_target:
                                return candidate
            except Exception:
                pass

        # 2. Honor live `downgrade_target_model_id` from Redis `agy:model:<model_id>`
        if isinstance(model_cfg, dict) and "downgrade_target_model_id" in model_cfg:
            raw_target = str(model_cfg.get("downgrade_target_model_id") or "").strip()
            if not raw_target:
                return None
            target = _normalize_model_id(raw_target)
            if target and target != requested_model:
                target_cfg = await self._get_model_config(target)
                if target_cfg and str(target_cfg.get("enabled", "true")).strip().lower() == "false":
                    return None
                return target
            return None

        # 3. Fallback static downgrade map
        fallback = DEFAULT_DOWNGRADE_MAP.get(requested_model)
        if fallback and fallback != requested_model:
            return fallback
        return None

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

    async def _eval_lua(self, keys: List[str], args: List[str]) -> Any:
        """Execute Lua script via evalsha, reloading and retrying once on NOSCRIPT."""
        r = await self._get_redis()
        sha = self._lua_sha
        try:
            return await r.evalsha(sha, len(keys), *keys, *args)
        except Exception as exc:
            if not self._is_noscript_error(exc):
                raise
            logger.warning("Redis NOSCRIPT detected; reloading budget Lua script and retrying.")
            async with self._redis_lock:
                if self._lua_sha == sha or not self._lua_sha:
                    self._lua_sha = str(await r.script_load(self._lua_source))
                reloaded_sha = self._lua_sha
            return await r.evalsha(reloaded_sha, len(keys), *keys, *args)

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
    def _build_scope_keys(
        h: Dict[str, str],
        now_utc: dt.datetime,
        org_tz: Optional[dt.tzinfo] = None,
    ) -> Tuple[List[str], List[str], List[str]]:
        local_dt = now_utc.astimezone(org_tz) if org_tz is not None else now_utc
        day = local_dt.strftime("%Y-%m-%d")
        month = local_dt.strftime("%Y-%m")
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
            keys.extend([
                f"agy:spend:{label}:{tag}",
                f"agy:inflight:{label}:{tag}",
                f"agy:policy:{policy_suffix}",
            ])
            labels.append(label)
            tags.append(tag)
        return keys, labels, tags

    def _portal_topup_url(self) -> str:
        return f"{self._portal_url.rstrip('/')}/?mode=portal&action=topup"

    def _publish_alerts_async(
        self,
        hierarchy: Dict[str, str],
        alerts_csv: str,
        model: str,
    ) -> None:
        if not alerts_csv or not self._pubsub_client or not self._alerts_topic:
            return
        for item in alerts_csv.split(","):
            if ":" not in item:
                continue
            parts = [p.strip() for p in item.split(":")]
            scope_label = parts[0]
            pct_str = parts[1] if len(parts) >= 2 else "0"
            payload = {
                "event_type": "BUDGET_THRESHOLD_CROSSED",
                "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
                "scope": scope_label,
                "threshold_pct": int(pct_str),
                "hierarchy": hierarchy,
                "requested_model": model,
                "topup_url": self._portal_topup_url(),
            }
            try:
                self._pubsub_client.publish(
                    self._alerts_topic,
                    json.dumps(payload).encode("utf-8"),
                )
            except Exception as exc:
                logger.warning("Failed to publish budget threshold alert to Pub/Sub: %s", exc)

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        hierarchy = self._extract_hierarchy(user_api_key_dict)
        now_utc = dt.datetime.now(dt.timezone.utc)
        requested_model = _extract_requested_model(data, default="gemini-4-hydrogen")

        # Live Redis model enablement check (fail-closed HTTP 403 when disabled by enterprise policy)
        model_cfg = await self._get_model_config(requested_model)
        if model_cfg is not None and str(model_cfg.get("enabled", "true")).strip().lower() == "false":
            raise HTTPException(
                status_code=403,
                detail=f"Model '{requested_model}' is disabled by enterprise policy",
            )

        # Live Redis Ops guardrail settings (15s TTL cached)
        ops_cfg = await self._get_ops_settings()
        # Real-time Phase 1 ("Testing / POC Only") kill-switch: blocks static Phase 1 keys
        # immediately while leaving mTLS workstation certs, Phase 2 loopback keys, and ops probes untouched.
        allow_phase1_static_keys = (
            str(ops_cfg.get("allow_phase1_static_keys", "true")).strip().lower() != "false"
        )
        if self._extract_auth_phase(user_api_key_dict) == "phase1_portal" and not allow_phase1_static_keys:
            raise HTTPException(
                status_code=403,
                detail=(
                    "Phase 1 static API keys (Testing / POC Only) are disabled by organization policy. "
                    "Use corporate mTLS workstation certificates managed by IT."
                ),
            )
        if "fail_closed_on_redis_error" in ops_cfg:
            fail_closed = str(ops_cfg["fail_closed_on_redis_error"]).strip().lower() != "false"
        else:
            fail_closed = not self._fail_open
        auto_downgrade_enabled = (
            str(ops_cfg.get("auto_downgrade_enabled", "true")).strip().lower() != "false"
        )

        org_tz_name = str(ops_cfg.get("default_reset_timezone", "UTC") or "UTC").strip()
        org_tz = _resolve_org_tz(org_tz_name)
        keys, labels, tags = self._build_scope_keys(hierarchy, now_utc, org_tz)
        request_id = str(uuid.uuid4())

        try:
            result = await self._eval_lua(
                keys,
                [
                    "CHECK_AND_RESERVE",
                    str(self._est_reservation_micro_usd),
                    str(int(time.time())),
                    "agy:alerted",
                    *labels,
                    *tags,
                    request_id,
                    str(self._reservation_ttl_sec),
                ],
            )
            action, triggered_scope, highest_pct, alerts_csv = (
                str(result[0]),
                str(result[1]),
                int(result[2]),
                str(result[3]),
            )
        except Exception as exc:
            logger.exception("Redis hierarchical budget check failed: %s", exc)
            if fail_closed:
                raise HTTPException(
                    status_code=503,
                    detail="Enterprise AI budget service temporarily unavailable (fail-closed).",
                ) from exc
            return data

        # Fire deduplicated Pub/Sub notifications, push to Redis `agy:alerts:recent` & dispatch webhooks
        self._publish_alerts_async(hierarchy, alerts_csv, requested_model)
        if alerts_csv:
            await self._record_alerts_and_dispatch_webhooks(
                hierarchy=hierarchy,
                alerts_csv=alerts_csv,
                highest_pct=highest_pct,
                requested_model=requested_model,
                ops_cfg=ops_cfg,
                now_utc=now_utc,
                action=action,
            )

        trace_id = str(_lookup_metadata_key(data, "trace_id") or f"tr-{uuid.uuid4().hex[:16]}")
        client_surface = _extract_client_surface(data)

        if action == "BLOCK":
            loop = asyncio.get_running_loop()
            try:
                await loop.run_in_executor(
                    None,
                    lambda: self._emit_finops_row(
                        request_id=request_id,
                        trace_id=trace_id,
                        hierarchy=hierarchy,
                        requested_model=requested_model,
                        served_model=requested_model,
                        budget_action="BLOCK",
                        triggered_scope=triggered_scope,
                        tokens=(0, 0, 0, 0),
                        cost_usd=0.0,
                        latency_ms=0,
                        http_status=429,
                        client_surface=client_surface,
                    ),
                )
            except Exception as exc:
                logger.warning("Non-fatal BigQuery FinOps insert error on BLOCK path: %s", exc)

            raise HTTPException(
                status_code=429,
                detail=(
                    f"Enterprise AI budget exhausted at scope '{triggered_scope}' "
                    f"({highest_pct}% used). Request a temporary top-up at "
                    f"{self._portal_topup_url()}"
                ),
            )

        served_model = requested_model
        effective_action = action
        if action == "DOWNGRADE":
            if not auto_downgrade_enabled:
                effective_action = "ALLOW"
                logger.info(
                    "Auto-downgrade disabled via agy:ops:settings; allowing %s for %s (%s=%d%%)",
                    requested_model,
                    hierarchy["user_email"],
                    triggered_scope,
                    highest_pct,
                )
            else:
                downgrade_target = await self._resolve_live_downgrade_target(
                    requested_model=requested_model,
                    triggered_scope=triggered_scope,
                    hierarchy=hierarchy,
                    model_cfg=model_cfg,
                )
                if downgrade_target:
                    served_model = downgrade_target
                    data["model"] = served_model
                    logger.info(
                        "Downgraded request %s for %s (%s=%d%%): %s -> %s",
                        request_id,
                        hierarchy["user_email"],
                        triggered_scope,
                        highest_pct,
                        requested_model,
                        served_model,
                    )

        # Attach tracking state in metadata for post-call settlement & headers
        ctx = {
            "request_id": request_id,
            "trace_id": trace_id,
            "hierarchy": hierarchy,
            "requested_model": requested_model,
            "served_model": served_model,
            "budget_action": effective_action,
            "triggered_scope": triggered_scope,
            "client_surface": client_surface,
            "reserved_micro_usd": self._est_reservation_micro_usd,
            "started_at_ms": int(time.time() * 1000),
            "now_iso": now_utc.isoformat(),
            "org_tz": org_tz_name,
            "_settled": False,
        }
        _sync_metadata_key(data, "_agy_ctx", ctx)
        return data

    async def async_post_call_streaming_iterator_hook(
        self,
        user_api_key_dict: Any,
        response: Any,
        request_data: Dict[str, Any],
        **kwargs: Any,
    ) -> AsyncGenerator[Any, None]:
        """Release Redis inflight budget reservation immediately if a client cancels/disconnects mid-SSE stream."""
        completed_normally = False
        try:
            async for chunk in response:
                yield chunk
            completed_normally = True
        finally:
            if not completed_normally:
                ctx = _lookup_metadata_key(request_data, "_agy_ctx")
                if isinstance(ctx, dict) and ctx and not ctx.get("_settled"):
                    try:
                        await asyncio.shield(self._settle_once(ctx, actual_micro_usd=0))
                    except Exception:
                        pass

    async def async_post_call_response_headers_hook(
        self,
        data: Dict[str, Any],
        user_api_key_dict: Any,
        response: Any,
        request_headers: Optional[Dict[str, str]] = None,
        **kwargs: Any,
    ) -> Dict[str, str]:
        ctx = _lookup_metadata_key(data, "_agy_ctx")
        if not isinstance(ctx, dict) or not ctx:
            return {}
        headers: Dict[str, str] = {
            "X-AGY-Requested-Model": str(ctx.get("requested_model", "")),
            "X-AGY-Served-Model": str(ctx.get("served_model", "")),
            "X-AGY-Request-Id": str(ctx.get("request_id", "")),
            "X-AGY-Trace-Id": str(ctx.get("trace_id", "")),
        }
        if ctx.get("budget_action") == "DOWNGRADE":
            headers["X-AGY-Budget-Action"] = "downgraded"
            headers["X-AGY-Triggered-Scope"] = str(ctx.get("triggered_scope", ""))
        else:
            headers["X-AGY-Budget-Action"] = "allowed"
        return headers

    async def async_post_call_failure_hook(
        self,
        request_data: Dict[str, Any],
        original_exception: Exception,
        user_api_key_dict: Any,
        traceback_str: Optional[str] = None,
        **kwargs: Any,
    ) -> Optional[HTTPException]:
        ctx = _lookup_metadata_key(request_data, "_agy_ctx")
        if isinstance(ctx, dict) and ctx:
            await self._settle_once(ctx, actual_micro_usd=0)
        return None

    @staticmethod
    def _compute_cost_micro_usd(
        model_id: str,
        input_tokens: int,
        output_tokens: int,
        cached_tokens: int,
        thinking_tokens: int,
        pricing_override: Optional[Dict[str, Any]] = None,
    ) -> int:
        norm_model = _normalize_model_id(model_id)
        default_in, default_out, default_cache = FALLBACK_PRICING_PER_1M.get(
            norm_model, (2.00, 10.00, 0.20)
        )
        default_lc_thresh, default_lc_mult = FALLBACK_LONG_CONTEXT_RULES.get(
            norm_model, (1_000_000, 1.0)
        )

        if isinstance(pricing_override, dict) and pricing_override:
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
            lc_thresh = _safe_int_default(
                pricing_override.get("long_context_threshold"), default_lc_thresh
            )
            lc_mult = _safe_float(
                pricing_override.get("long_context_multiplier"), default_lc_mult
            )
        else:
            in_rate, out_rate, cache_rate = default_in, default_out, default_cache
            think_rate = out_rate
            lc_thresh, lc_mult = default_lc_thresh, default_lc_mult

        safe_in = max(0, int(input_tokens or 0))
        safe_out = max(0, int(output_tokens or 0))
        safe_cached = min(safe_in, max(0, int(cached_tokens or 0)))
        safe_think = max(0, int(thinking_tokens or 0))
        billable_input = max(safe_in - safe_cached, 0)

        multiplier = (
            lc_mult if (lc_thresh > 0 and safe_in > lc_thresh and lc_mult > 1.0) else 1.0
        )
        cost_micro = (
            (billable_input * in_rate * multiplier)
            + (safe_cached * cache_rate)
            + (safe_out * out_rate * multiplier)
            + (safe_think * think_rate * multiplier)
        )
        return int(round(cost_micro))

    async def _settle_redis(self, ctx: Dict[str, Any], actual_micro_usd: int) -> None:
        h = ctx["hierarchy"]
        now_utc = dt.datetime.fromisoformat(ctx["now_iso"])
        org_tz = _resolve_org_tz(ctx.get("org_tz"))
        local_dt = now_utc.astimezone(org_tz)
        day = local_dt.strftime("%Y-%m-%d")
        month = local_dt.strftime("%Y-%m")
        pairs = [
            (
                f"agy:spend:user_daily:{h['user_id']}:{day}",
                f"agy:inflight:user_daily:{h['user_id']}:{day}",
            ),
            (
                f"agy:spend:user_monthly:{h['user_id']}:{month}",
                f"agy:inflight:user_monthly:{h['user_id']}:{month}",
            ),
            (
                f"agy:spend:team_monthly:{h['team_id']}:{month}",
                f"agy:inflight:team_monthly:{h['team_id']}:{month}",
            ),
            (
                f"agy:spend:bu_monthly:{h['bu_id']}:{month}",
                f"agy:inflight:bu_monthly:{h['bu_id']}:{month}",
            ),
            (
                f"agy:spend:org_monthly:{h['org_id']}:{month}",
                f"agy:inflight:org_monthly:{h['org_id']}:{month}",
            ),
        ]
        keys = [k for pair in pairs for k in pair]
        await self._eval_lua(
            keys,
            [
                "SETTLE",
                str(ctx.get("reserved_micro_usd", 0)),
                str(actual_micro_usd),
                "172800",   # 48h TTL for user_daily
                "3888000",  # 45d TTL for user_monthly
                "3888000",  # 45d TTL for team_monthly
                "3888000",  # 45d TTL for bu_monthly
                "3888000",  # 45d TTL for org_monthly
                str(ctx.get("request_id", "")),
            ],
        )

    async def _settle_once(self, ctx: Dict[str, Any], actual_micro_usd: int) -> bool:
        """Idempotently settle a request reservation at most once."""
        if ctx.get("_settled"):
            return False
        ctx["_settled"] = True
        try:
            await self._settle_redis(ctx, actual_micro_usd)
            return True
        except Exception as exc:
            logger.exception(
                "Redis budget settlement failed for request %s: %s",
                ctx.get("request_id"),
                exc,
            )
            return False

    def _emit_finops_row(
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
    ) -> None:
        if not self._bq_client or not self._bq_finops_table:
            return
        in_tok, cache_tok, out_tok, think_tok = tokens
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
            "requested_model": requested_model,
            "served_model": served_model,
            "budget_action": budget_action,
            "triggered_scope": triggered_scope,
            "input_tokens": in_tok,
            "cached_input_tokens": cache_tok,
            "output_tokens": out_tok,
            "thinking_tokens": think_tok,
            "estimated_usd": round(cost_usd, 6),
            "latency_ms": latency_ms,
            "http_status": http_status,
        }
        errors = self._bq_client.insert_rows_json(self._bq_finops_table, [row])
        if errors:
            logger.warning("BigQuery FinOps insert errors: %s", errors)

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
    ) -> None:
        """Persist ONLY Model Armor SDP-sanitized payloads to CMEK SOC BigQuery dataset."""
        if not self._bq_client or not self._bq_soc_table:
            return
        row = {
            "event_ts": dt.datetime.now(dt.timezone.utc).isoformat(),
            "request_id": request_id,
            "trace_id": trace_id,
            "user_email": hierarchy["user_email"],
            "bu_id": hierarchy["bu_id"],
            "team_id": hierarchy["team_id"],
            "served_model": served_model,
            "model_armor_verdict": model_armor_verdict,
            "redacted_prompt_json": json.dumps(redacted_prompt, default=str)[:65536],
            "redacted_response_text": str(redacted_response)[:65536],
        }
        errors = self._bq_client.insert_rows_json(self._bq_soc_table, [row])
        if errors:
            logger.warning("BigQuery SOC audit insert errors: %s", errors)

    @staticmethod
    def _safe_field(obj: Any, key: str, default: Any = None) -> Any:
        return _safe_field(obj, key, default)

    @classmethod
    def _extract_usage_tokens(
        cls,
        response_obj: Any,
        stream_usage: Any = None,
    ) -> Tuple[int, int, int, int]:
        """Extract (input, output, cached, thinking) tokens from OpenAI or native GenAI shapes."""
        # 1. OpenAI-shaped usage object
        usage = _safe_field(response_obj, "usage")
        if usage is not None:
            in_tok = _safe_int(_safe_field(usage, "prompt_tokens"))
            out_tok = _safe_int(_safe_field(usage, "completion_tokens"))
            prompt_details = _safe_field(usage, "prompt_tokens_details")
            cache_tok = _safe_int(_safe_field(prompt_details, "cached_tokens"))
            comp_details = _safe_field(usage, "completion_tokens_details")
            think_tok = _safe_int(_safe_field(comp_details, "reasoning_tokens"))
            if in_tok or out_tok or cache_tok or think_tok:
                return in_tok, out_tok, cache_tok, think_tok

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
            if in_tok or out_tok or cache_tok or think_tok:
                return in_tok, out_tok, cache_tok, think_tok

        return 0, 0, 0, 0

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
        return ""

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time) -> None:
        kwargs = kwargs if isinstance(kwargs, dict) else {}
        ctx = _lookup_metadata_key(kwargs, "_agy_ctx")
        if not isinstance(ctx, dict) or not ctx:
            return

        stream_usage = _lookup_metadata_key(kwargs, "_agy_stream_usage")
        in_tok, out_tok, cache_tok, think_tok = self._extract_usage_tokens(
            response_obj, stream_usage=stream_usage
        )

        served_model = ctx["served_model"]
        model_cfg = await self._get_model_config(served_model)
        cost_micro = self._compute_cost_micro_usd(
            served_model,
            in_tok,
            out_tok,
            cache_tok,
            think_tok,
            pricing_override=model_cfg,
        )

        # Sink 1: Redis budget settlement (isolated from BigQuery sinks)
        await self._settle_once(ctx, cost_micro)

        latency_ms = max(int(time.time() * 1000) - int(ctx["started_at_ms"]), 0)
        trace_id = str(_lookup_metadata_key(kwargs, "trace_id") or ctx.get("trace_id") or "")
        loop = asyncio.get_running_loop()

        # Sink 2: Plane A — Metadata-only FinOps record
        try:
            await loop.run_in_executor(
                None,
                lambda: self._emit_finops_row(
                    request_id=ctx["request_id"],
                    trace_id=trace_id,
                    hierarchy=ctx["hierarchy"],
                    requested_model=ctx["requested_model"],
                    served_model=served_model,
                    budget_action=ctx["budget_action"],
                    triggered_scope=ctx["triggered_scope"],
                    tokens=(in_tok, cache_tok, out_tok, think_tok),
                    cost_usd=cost_micro / MICRO_USD,
                    latency_ms=latency_ms,
                    http_status=200,
                    client_surface=str(ctx.get("client_surface") or "antigravity"),
                ),
            )
        except Exception as exc:
            logger.exception("BigQuery FinOps audit insert failed: %s", exc)

        # Sink 3: Plane B — SDP-sanitized SOC Prompt Audit record (NEVER store unredacted raw prompts)
        ma_state = _lookup_metadata_key(kwargs, "_agy_model_armor")
        if isinstance(ma_state, dict):
            verdict = str(ma_state.get("verdict") or "PASS")
            sanitized_messages = ma_state.get("sanitized_prompt") or []
            sanitized_text = str(ma_state.get("sanitized_response") or "")
            if not sanitized_text:
                sanitized_text = self._extract_response_text(response_obj)
        else:
            guardrail_info = _lookup_metadata_key(kwargs, "applied_guardrails") or []
            if guardrail_info:
                verdict = "MASKED"
                raw_prompt = kwargs.get("messages") or kwargs.get("contents") or []
                sanitized_messages = [] if raw_prompt == "redacted-by-litellm" else raw_prompt
                sanitized_text = self._extract_response_text(response_obj)
            else:
                verdict = "PASS"
                sanitized_messages = ["[MODEL_ARMOR_DISABLED — raw prompt not logged]"]
                sanitized_text = "[MODEL_ARMOR_DISABLED — raw response not logged]"

        try:
            await loop.run_in_executor(
                None,
                lambda: self._emit_soc_audit_row(
                    request_id=ctx["request_id"],
                    trace_id=trace_id,
                    hierarchy=ctx["hierarchy"],
                    served_model=served_model,
                    model_armor_verdict=verdict,
                    redacted_prompt=sanitized_messages,
                    redacted_response=sanitized_text,
                ),
            )
        except Exception as exc:
            logger.exception("BigQuery SOC audit insert failed: %s", exc)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time) -> None:
        kwargs = kwargs if isinstance(kwargs, dict) else {}
        ctx = _lookup_metadata_key(kwargs, "_agy_ctx")
        if not isinstance(ctx, dict) or not ctx:
            return
        # Always release inflight reservation on upstream error (idempotent)
        await self._settle_once(ctx, actual_micro_usd=0)


# Export singleton instances referenced by gateway/config.yaml
antigravity_compat = AntigravityCompatCallback()
native_model_armor = NativeGenAIModelArmorCallback()
hierarchical_budget = HierarchicalBudgetCallback()
