"""LiteLLM OSS custom callbacks for Google Antigravity Enterprise Gateway.

Provides two production hooks:
1. AntigravityCompatCallback:
   - Preserves User-Agent and X-Goog-Api-Client headers upstream to Agent Platform
     so usage credits the customer's Gemini Enterprise agreement.
   - Normalizes Go protojson quirks emitted by Antigravity over the native `genai`
     wire protocol so 3P Model Garden partner models (Claude, OpenAI, Grok) succeed.
2. HierarchicalBudgetCallback:
   - Executes atomic 5-scope Redis Lua budget checks
     (user_daily -> user_monthly -> team_monthly -> bu_monthly -> org_monthly).
   - Enforces progressive policy: 70%/85% Pub/Sub alerts, 90% auto-downgrade to
     Gemini Flash, and 100% fail-closed HTTP 429 with Top-Up Portal guidance.
   - Emits split-plane BigQuery records (metadata-only FinOps vs. SDP-redacted SOC).
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import logging
import os
import pathlib
import tempfile
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException
from litellm.integrations.custom_logger import CustomLogger

try:
    import redis.asyncio as aioredis
except ImportError:  # pragma: no cover - optional for syntax checks outside container
    aioredis = None

try:
    from google.cloud import bigquery, pubsub_v1
except ImportError:  # pragma: no cover
    bigquery = None
    pubsub_v1 = None

logger = logging.getLogger("agy.gateway.callbacks")

MICRO_USD = 1_000_000

DEFAULT_DOWNGRADE_MAP: Dict[str, str] = {
    "claude-opus-5-5": "gemini-3.8-flash",
    "claude-sonnet-5-5": "gemini-3.8-flash",
    "gemini-4-argon": "gemini-3.8-flash",
    "gemini-3.1-pro-preview": "gemini-3.8-flash",
    "gemini-2.5-pro": "gemini-2.5-flash",
    "gpt-6-2-astra": "gemini-3.8-flash",
}

THINKING_LEVEL_TO_BUDGET: Dict[str, int] = {
    "HIGH": 16384,
    "MEDIUM": 8192,
    "LOW": 2048,
    "MINIMAL": 1024,
}

# Fallback USD per 1M tokens when pricing cache entry is missing (override via Cloud SQL sync)
FALLBACK_PRICING_PER_1M: Dict[str, Tuple[float, float, float]] = {
    # model_id: (input_usd, output_usd, cached_input_usd)
    "gemini-2.5-flash": (0.30, 2.50, 0.03),
    "gemini-2.5-pro": (1.25, 10.00, 0.125),
    "gemini-3.1-flash-lite": (0.10, 0.40, 0.01),
    "gemini-3.8-flash": (0.30, 2.50, 0.03),
    "gemini-3.1-pro-preview": (2.00, 12.00, 0.20),
    "gemini-4-argon": (4.00, 20.00, 0.20),
    "claude-sonnet-5-5": (3.00, 15.00, 0.30),
    "claude-opus-5-5": (15.00, 75.00, 1.50),
    "gpt-6-2-astra": (10.00, 30.00, 1.00),
}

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
        ):
            if incoming_headers.get(hdr_lower):
                extra_headers[hdr_canonical] = incoming_headers[hdr_lower]
        if extra_headers:
            data["extra_headers"] = extra_headers

        # 2. Join multi-part systemInstruction so workspace rules are never truncated
        sys_inst = data.get("systemInstruction") or data.get("system_instruction")
        if isinstance(sys_inst, dict) and isinstance(sys_inst.get("parts"), list):
            joined = "\n".join(
                p.get("text", "") for p in sys_inst["parts"] if isinstance(p, dict) and p.get("text")
            )
            if joined:
                sys_inst["parts"] = [{"text": joined}]

        # 3. Normalize tool schemas for strict 3P providers (Anthropic/OpenAI on Model Garden)
        model_name = str(data.get("model", "")).lower()
        is_third_party = not model_name.startswith("gemini") and "gemini" not in model_name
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

            # 5. Synthesize deterministic tool_call IDs when missing from protojson messages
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

        return data


class HierarchicalBudgetCallback(CustomLogger):
    """Atomic 5-scope USD budget enforcement, graceful Flash downgrade & split-plane logging."""

    def __init__(self) -> None:
        super().__init__()
        self._redis = None
        self._lua_sha: Optional[str] = None
        self._temp_ca_path: Optional[str] = None
        self._lua_source = (pathlib.Path(__file__).parent / "redis_budget.lua").read_text(
            encoding="utf-8"
        )
        self._fail_open = os.getenv("BUDGET_FAIL_OPEN", "false").lower() == "true"
        self._portal_url = os.getenv("CONTROL_PLANE_PORTAL_URL", "https://ai-portal.corp.internal")
        self._alerts_topic = os.getenv("BUDGET_ALERTS_TOPIC", "")
        self._bq_finops_table = os.getenv("BQ_FINOPS_TABLE", "")
        self._bq_soc_table = os.getenv("BQ_SOC_AUDIT_TABLE", "")
        self._pubsub_client = pubsub_v1.PublisherClient() if (pubsub_v1 and self._alerts_topic) else None
        self._bq_client = bigquery.Client() if (bigquery and (self._bq_finops_table or self._bq_soc_table)) else None
        self._est_reservation_micro_usd = int(os.getenv("BUDGET_EST_RESERVATION_MICRO_USD", "250000")) # $0.25 default

    def _resolve_redis_ca_cert_path(self) -> Optional[str]:
        """Resolve Redis TLS CA cert file path from REDIS_CA_CERT_PATH or inline REDIS_CA_CERT."""
        ca_path = (os.getenv("REDIS_CA_CERT_PATH") or "").strip()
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

    async def _get_redis(self):
        if self._redis is None:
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
            self._redis = aioredis.Redis(**redis_kwargs)
            self._lua_sha = await self._redis.script_load(self._lua_source)
        return self._redis

    @staticmethod
    def _extract_hierarchy(user_api_key_dict: Any) -> Dict[str, str]:
        meta = getattr(user_api_key_dict, "metadata", None) or {}
        if isinstance(user_api_key_dict, dict):
            meta = user_api_key_dict.get("metadata") or {}
        return {
            "org_id": str(meta.get("org_id", "org-default")),
            "bu_id": str(meta.get("bu_id", "bu-unassigned")),
            "team_id": str(meta.get("team_id", getattr(user_api_key_dict, "team_id", "team-unassigned") or "team-unassigned")),
            "user_id": str(meta.get("user_id", getattr(user_api_key_dict, "user_id", "anonymous") or "anonymous")),
            "user_email": str(meta.get("user_email", "unknown@corp.internal")),
        }

    @staticmethod
    def _build_scope_keys(h: Dict[str, str], now_utc: dt.datetime) -> Tuple[List[str], List[str], List[str]]:
        day = now_utc.strftime("%Y-%m-%d")
        month = now_utc.strftime("%Y-%m")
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

    def _publish_alerts_async(self, hierarchy: Dict[str, str], alerts_csv: str, model: str) -> None:
        if not alerts_csv or not self._pubsub_client or not self._alerts_topic:
            return
        for item in alerts_csv.split(","):
            if ":" not in item:
                continue
            scope_label, pct_str = item.split(":", 1)
            payload = {
                "event_type": "BUDGET_THRESHOLD_CROSSED",
                "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
                "scope": scope_label,
                "threshold_pct": int(pct_str),
                "hierarchy": hierarchy,
                "requested_model": model,
                "topup_url": f"{self._portal_url}/topup",
            }
            self._pubsub_client.publish(
                self._alerts_topic,
                json.dumps(payload).encode("utf-8"),
            )

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: Dict[str, Any],
        call_type: str,
    ) -> Dict[str, Any]:
        hierarchy = self._extract_hierarchy(user_api_key_dict)
        now_utc = dt.datetime.now(dt.timezone.utc)
        requested_model = str(data.get("model", "gemini-3.8-flash"))
        keys, labels, tags = self._build_scope_keys(hierarchy, now_utc)
        request_id = str(uuid.uuid4())

        try:
            r = await self._get_redis()
            result = await r.evalsha(
                self._lua_sha,
                len(keys),
                *keys,
                "CHECK_AND_RESERVE",
                str(self._est_reservation_micro_usd),
                str(int(time.time())),
                "agy:alerted",
                *labels,
                *tags,
            )
            action, triggered_scope, highest_pct, alerts_csv = (
                str(result[0]),
                str(result[1]),
                int(result[2]),
                str(result[3]),
            )
        except Exception as exc:
            logger.exception("Redis hierarchical budget check failed: %s", exc)
            if not self._fail_open:
                raise HTTPException(
                    status_code=503,
                    detail="Enterprise AI budget service temporarily unavailable (fail-closed).",
                ) from exc
            return data

        # Fire deduplicated Pub/Sub notifications (70%, 85%, 90%, 100%)
        self._publish_alerts_async(hierarchy, alerts_csv, requested_model)

        if action == "BLOCK":
            self._emit_finops_row(
                request_id=request_id,
                trace_id="",
                hierarchy=hierarchy,
                requested_model=requested_model,
                served_model=requested_model,
                budget_action="BLOCK",
                triggered_scope=triggered_scope,
                tokens=(0, 0, 0, 0),
                cost_usd=0.0,
                latency_ms=0,
                http_status=429,
            )
            raise HTTPException(
                status_code=429,
                detail=(
                    f"Enterprise AI budget exhausted at scope '{triggered_scope}' "
                    f"({highest_pct}% used). Request a temporary top-up at "
                    f"{self._portal_url}/topup"
                ),
            )

        served_model = requested_model
        if action == "DOWNGRADE" and requested_model in DEFAULT_DOWNGRADE_MAP:
            served_model = DEFAULT_DOWNGRADE_MAP[requested_model]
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
        md = data.get("metadata")
        if not isinstance(md, dict):
            md = {}
            data["metadata"] = md
        md["_agy_ctx"] = {
            "request_id": request_id,
            "hierarchy": hierarchy,
            "requested_model": requested_model,
            "served_model": served_model,
            "budget_action": action,
            "triggered_scope": triggered_scope,
            "reserved_micro_usd": self._est_reservation_micro_usd,
            "started_at_ms": int(time.time() * 1000),
            "now_iso": now_utc.isoformat(),
        }
        return data

    async def async_post_call_response_headers_hook(
        self,
        data: Dict[str, Any],
        user_api_key_dict: Any,
        response: Any,
    ) -> Dict[str, str]:
        md = data.get("metadata") if isinstance(data, dict) else None
        ctx = md.get("_agy_ctx") if isinstance(md, dict) else None
        if not isinstance(ctx, dict):
            ctx = {}
        headers: Dict[str, str] = {}
        if ctx.get("budget_action") == "DOWNGRADE":
            headers["X-AGY-Budget-Action"] = "downgraded"
            headers["X-AGY-Served-Model"] = str(ctx.get("served_model", ""))
            headers["X-AGY-Triggered-Scope"] = str(ctx.get("triggered_scope", ""))
        return headers

    @staticmethod
    def _compute_cost_micro_usd(
        model_id: str,
        input_tokens: int,
        output_tokens: int,
        cached_tokens: int,
        thinking_tokens: int,
    ) -> int:
        in_rate, out_rate, cache_rate = FALLBACK_PRICING_PER_1M.get(model_id, (2.00, 10.00, 0.20))
        billable_input = max(input_tokens - cached_tokens, 0)
        # Apply >200K long-context multiplier for Gemini Pro/Argon models if applicable
        multiplier = 2.0 if (input_tokens > 200_000 and ("pro" in model_id or "argon" in model_id)) else 1.0
        usd = (
            (billable_input * in_rate * multiplier)
            + (cached_tokens * cache_rate)
            + ((output_tokens + thinking_tokens) * out_rate * multiplier)
        ) / 1_000_000.0
        return int(round(usd * MICRO_USD))

    async def _settle_redis(self, ctx: Dict[str, Any], actual_micro_usd: int) -> None:
        h = ctx["hierarchy"]
        now_utc = dt.datetime.fromisoformat(ctx["now_iso"])
        day = now_utc.strftime("%Y-%m-%d")
        month = now_utc.strftime("%Y-%m")
        pairs = [
            (f"agy:spend:user_daily:{h['user_id']}:{day}", f"agy:inflight:user_daily:{h['user_id']}:{day}"),
            (f"agy:spend:user_monthly:{h['user_id']}:{month}", f"agy:inflight:user_monthly:{h['user_id']}:{month}"),
            (f"agy:spend:team_monthly:{h['team_id']}:{month}", f"agy:inflight:team_monthly:{h['team_id']}:{month}"),
            (f"agy:spend:bu_monthly:{h['bu_id']}:{month}", f"agy:inflight:bu_monthly:{h['bu_id']}:{month}"),
            (f"agy:spend:org_monthly:{h['org_id']}:{month}", f"agy:inflight:org_monthly:{h['org_id']}:{month}"),
        ]
        keys = [k for pair in pairs for k in pair]
        r = await self._get_redis()
        await r.evalsha(
            self._lua_sha,
            len(keys),
            *keys,
            "SETTLE",
            str(ctx.get("reserved_micro_usd", 0)),
            str(actual_micro_usd),
            "172800",   # 48h TTL for user_daily
            "3888000",  # 45d TTL for user_monthly
            "3888000",  # 45d TTL for team_monthly
            "3888000",  # 45d TTL for bu_monthly
            "3888000",  # 45d TTL for org_monthly
        )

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
            "client_surface": "antigravity",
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
        if obj is None:
            return default
        if isinstance(obj, dict):
            return obj.get(key, default)
        return getattr(obj, key, default)

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time) -> None:
        kwargs = kwargs if isinstance(kwargs, dict) else {}
        litellm_params = kwargs.get("litellm_params")
        if not isinstance(litellm_params, dict):
            litellm_params = {}
        md = litellm_params.get("metadata")
        if not isinstance(md, dict):
            md = {}
        ctx = md.get("_agy_ctx")
        if not isinstance(ctx, dict) or not ctx:
            return

        usage = self._safe_field(response_obj, "usage")
        in_tok = int(self._safe_field(usage, "prompt_tokens", 0) or 0)
        out_tok = int(self._safe_field(usage, "completion_tokens", 0) or 0)
        prompt_details = self._safe_field(usage, "prompt_tokens_details")
        cache_tok = int(self._safe_field(prompt_details, "cached_tokens", 0) or 0)
        comp_details = self._safe_field(usage, "completion_tokens_details")
        think_tok = int(self._safe_field(comp_details, "reasoning_tokens", 0) or 0)

        served_model = ctx["served_model"]
        cost_micro = self._compute_cost_micro_usd(served_model, in_tok, out_tok, cache_tok, think_tok)
        await self._settle_redis(ctx, cost_micro)

        latency_ms = max(int(time.time() * 1000) - int(ctx["started_at_ms"]), 0)
        trace_id = str(md.get("trace_id") or "")
        loop = asyncio.get_running_loop()

        # Plane A: Metadata-only FinOps record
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
            ),
        )

        # Plane B: Redacted SOC Prompt Audit record (written AFTER Model Armor pre/post masking)
        guardrail_info = md.get("applied_guardrails") or []
        verdict = "MASKED" if guardrail_info else "PASS"
        sanitized_messages = kwargs.get("messages") or kwargs.get("contents") or []
        sanitized_text = ""
        choices = self._safe_field(response_obj, "choices")
        if choices:
            first_msg = self._safe_field(choices[0], "message")
            sanitized_text = self._safe_field(first_msg, "content", "") or ""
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

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time) -> None:
        kwargs = kwargs if isinstance(kwargs, dict) else {}
        litellm_params = kwargs.get("litellm_params")
        if not isinstance(litellm_params, dict):
            return
        md = litellm_params.get("metadata")
        if not isinstance(md, dict):
            return
        ctx = md.get("_agy_ctx")
        if not isinstance(ctx, dict) or not ctx:
            return
        # Always release inflight reservation on upstream error
        await self._settle_redis(ctx, actual_micro_usd=0)


# Export singleton instances referenced by gateway/config.yaml
antigravity_compat = AntigravityCompatCallback()
hierarchical_budget = HierarchicalBudgetCallback()
