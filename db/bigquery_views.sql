-- BigQuery Split-Plane Observability & FinOps Reconciliation DDL
-- Replace <PROJECT_ID> and <BILLING_EXPORT_TABLE> before execution.

-- ==============================================================================
-- PLANE A: FinOps & Chargeback Table (METADATA ONLY — ZERO PROMPTS OR CODE)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS `<PROJECT_ID>.ag_finops.inference_usage_events` (
  event_ts             TIMESTAMP NOT NULL,
  request_id           STRING NOT NULL,
  trace_id             STRING,
  org_id               STRING NOT NULL,
  bu_id                STRING NOT NULL,
  team_id              STRING NOT NULL,
  user_id              STRING NOT NULL,
  user_email           STRING NOT NULL,
  client_surface       STRING, -- parsed from User-Agent (hub, cli, vscode, acp)
  requested_model      STRING NOT NULL,
  served_model         STRING NOT NULL,
  budget_action        STRING NOT NULL, -- ALLOW, DOWNGRADE, BLOCK
  triggered_scope      STRING,          -- user_daily, user_monthly, team, bu, org
  input_tokens         INT64,
  cached_input_tokens  INT64,
  output_tokens        INT64,
  thinking_tokens      INT64,
  estimated_usd        NUMERIC,
  latency_ms           INT64,
  http_status          INT64,
  auth_method          STRING, -- mtls_cert, phase1_portal, phase2_loopback, ops_probe, eval_runner, virtual_key
  error_code           STRING, -- BUDGET_EXHAUSTED, MODEL_ARMOR_BLOCKED, MODEL_NOT_ALLOWED_FOR_SCOPE, UPSTREAM_ERROR, etc.
  ttft_ms              INT64,  -- measured time-to-first-token (streaming)
  budget_check_ms      INT64,  -- measured Redis Lua budget check latency
  model_armor_ms       INT64,  -- measured Google Cloud Model Armor sanitization latency
  tool_call_count      INT64,  -- number of tool calls proposed by model on this turn
  tool_names_json      STRING, -- JSON array of proposed tool names (metadata only)
  declared_tool_count  INT64,  -- total tools advertised in request
  tool_schema_est_tokens INT64, -- estimated prompt tokens consumed by tool/MCP schemas
  repo_slug            STRING, -- optional git repository slug (e.g. org/repo) for cost attribution
  project_tag          STRING, -- optional cost-center / project tag for attribution
  workflow_type        STRING, -- interactive_ide, ci_agent, background_subagent, api
  conversation_id      STRING, -- optional agent conversation / session ID for session-level cost rollup
  effort               STRING, -- thinking effort sent to the model: minimal, low, medium, high, xhigh, max
  cache_creation_tokens INT64, -- prompt tokens written to the prompt cache (Anthropic or priced Gemini 4 cache writes)
  web_search_queries   INT64   -- number of Google Search grounding queries billed on this request
)
PARTITION BY DATE(event_ts)
CLUSTER BY org_id, bu_id, team_id, served_model;

-- ==============================================================================
-- PLANE A (TOOLS): Dual-Layer Tool & Agentic Usage Table (METADATA ONLY)
-- Combines Layer 1 (gateway_wire) and Layer 2 (client_otlp) coalesced by tool_call_id
-- ==============================================================================
CREATE TABLE IF NOT EXISTS `<PROJECT_ID>.ag_finops.tool_usage_events` (
  event_ts               TIMESTAMP NOT NULL,
  event_id               STRING NOT NULL,
  telemetry_source       STRING NOT NULL, -- gateway_wire, client_otlp
  event_kind             STRING NOT NULL, -- tool_execution, agent_turn, hook_execution, command_usage
  request_id             STRING,
  trace_id               STRING,
  conversation_id        STRING,
  trajectory_id          STRING,
  execution_id           STRING,
  tool_call_id           STRING,
  org_id                 STRING NOT NULL,
  bu_id                  STRING NOT NULL,
  team_id                STRING NOT NULL,
  user_id                STRING NOT NULL,
  user_email             STRING NOT NULL,
  client_surface         STRING,
  client_version         STRING,
  auth_method            STRING,
  served_model           STRING,
  tool_name              STRING,
  tool_category          STRING,
  mcp_server             STRING,
  step_type              STRING,
  status                 STRING NOT NULL, -- DONE, ERROR, CANCELED, DENIED, PROPOSED
  error_code             STRING,
  duration_ms            INT64,
  arg_bytes              INT64,
  result_bytes           INT64,
  result_est_tokens      INT64,
  declared_tool_count    INT64,
  tool_schema_est_tokens INT64,
  attributed_usd         NUMERIC,
  generator_invocations  INT64,
  programming_language   STRING,
  termination_reason     STRING,
  repo_slug              STRING,
  project_tag            STRING,
  workflow_type          STRING
)
PARTITION BY DATE(event_ts)
CLUSTER BY org_id, bu_id, team_id, tool_name;

-- ==============================================================================
-- PLANE B: SOC Prompt & Response Audit Table (CMEK Dataset, SDP-Redacted Only)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS `<PROJECT_ID>.ag_audit_prompts.prompt_audit_events` (
  event_ts               TIMESTAMP NOT NULL,
  request_id             STRING NOT NULL,
  trace_id               STRING,
  user_email             STRING NOT NULL,
  bu_id                  STRING NOT NULL,
  team_id                STRING NOT NULL,
  served_model           STRING NOT NULL,
  model_armor_verdict    STRING, -- PASS, MASKED, BLOCKED
  redacted_prompt_json   STRING, -- Written ONLY after Model Armor SDP sanitization
  redacted_response_text STRING, -- Written ONLY after Model Armor SDP sanitization
  client_ip_hash         STRING,
  detected_findings      STRING, -- JSON array of Model Armor matched filter/infoType names
  is_test                BOOL,   -- True when recorded from a policy simulator or verification test request
  is_eval                BOOL,   -- True when recorded from an automated evaluation runner
  test_actor_email       STRING  -- Administrator email that triggered a simulated test request
)
PARTITION BY DATE(event_ts)
CLUSTER BY bu_id, user_email, model_armor_verdict
OPTIONS (
  partition_expiration_days = 90
);

-- ==============================================================================
-- FinOps Rollup View (Feeds Looker Studio Hierarchy Dashboard)
-- ==============================================================================
CREATE OR REPLACE VIEW `<PROJECT_ID>.ag_finops.v_finops_hierarchy_monthly` AS
SELECT
  FORMAT_TIMESTAMP('%Y-%m', event_ts, 'UTC') AS billing_month,
  org_id,
  bu_id,
  team_id,
  user_email,
  served_model,
  COUNT(*) AS total_requests,
  COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_requests,
  COUNTIF(budget_action = 'BLOCK') AS blocked_requests,
  SUM(COALESCE(input_tokens, 0)) AS sum_input_tokens,
  SUM(COALESCE(cached_input_tokens, 0)) AS sum_cached_input_tokens,
  SUM(COALESCE(output_tokens, 0)) AS sum_output_tokens,
  SUM(COALESCE(thinking_tokens, 0)) AS sum_thinking_tokens,
  ROUND(SUM(COALESCE(estimated_usd, 0)), 4) AS estimated_usd
FROM `<PROJECT_ID>.ag_finops.inference_usage_events`
GROUP BY 1, 2, 3, 4, 5, 6;

-- ==============================================================================
-- Daily Cloud Billing Usage Export Reconciliation View
-- Flags same-day billing lag as PENDING_BILLING_EXPORT and checks rate variance
-- ==============================================================================
CREATE OR REPLACE VIEW `<PROJECT_ID>.ag_finops.v_reconciliation_daily` AS
WITH gateway_daily AS (
  SELECT
    DATE(event_ts, 'UTC') AS usage_date,
    ROUND(SUM(COALESCE(estimated_usd, 0)), 4) AS gateway_estimated_usd
  FROM `<PROJECT_ID>.ag_finops.inference_usage_events`
  -- Include billed 400/503 (e.g. Model Armor response blocks) and 499 (client disconnects) alongside 2xx (GW-26).
  WHERE http_status BETWEEN 200 AND 299
     OR COALESCE(estimated_usd, 0) > 0
  GROUP BY 1
),
billing_daily AS (
  SELECT
    DATE(usage_start_time, 'UTC') AS usage_date,
    ROUND(SUM(cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)), 4) AS gcp_billed_net_usd
  FROM `<BILLING_EXPORT_TABLE>`
  WHERE project.id = '<PROJECT_ID>'
    AND service.description LIKE '%Vertex AI%'
  GROUP BY 1
)
SELECT
  g.usage_date,
  g.gateway_estimated_usd,
  b.gcp_billed_net_usd,
  CASE
    WHEN b.gcp_billed_net_usd IS NULL AND g.usage_date >= DATE_SUB(CURRENT_DATE('UTC'), INTERVAL 1 DAY)
      THEN 'PENDING_BILLING_EXPORT'
    WHEN b.gcp_billed_net_usd IS NULL
      THEN 'MISSING_BILLING_DATA'
    WHEN ABS(SAFE_DIVIDE(g.gateway_estimated_usd - b.gcp_billed_net_usd, NULLIF(b.gcp_billed_net_usd, 0))) > 0.02
      THEN 'RATE_DRIFT_REVIEW'
    ELSE 'RECONCILED'
  END AS reconciliation_status
FROM gateway_daily g
LEFT JOIN billing_daily b USING (usage_date);

-- ==============================================================================
-- FinOps Foundation FOCUS 1.2 Normalized Daily View (Looker Studio / BI Ready)
-- ==============================================================================
CREATE OR REPLACE VIEW `<PROJECT_ID>.ag_finops.v_finops_focus_daily` AS
SELECT
  FORMAT_TIMESTAMP('%Y-%m-01T00:00:00Z', event_ts, 'UTC') AS BillingPeriodStart,
  FORMAT_TIMESTAMP('%Y-%m-%dT00:00:00Z', TIMESTAMP_TRUNC(event_ts, DAY, 'UTC'), 'UTC') AS ChargePeriodStart,
  'Usage' AS ChargeCategory,
  'Usage-Based' AS ChargeFrequency,
  org_id AS BillingAccountId,
  bu_id AS SubAccountId,
  -- Derive ProviderName from served_model prefix/family (mirrors Control Plane FOCUS 1.2 mapping, GW-26).
  -- Note: Vertex AI MaaS partner slugs without a `vertex_ai/` prefix map to their model family provider.
  -- Authoritative deployment-backend attribution lives in the Control Plane catalog export.
  CASE
    WHEN LOWER(served_model) LIKE 'vertex_ai/%' OR LOWER(served_model) LIKE 'google/%' OR LOWER(served_model) LIKE 'gemini%' THEN 'Google Cloud'
    WHEN LOWER(served_model) LIKE 'azure/%' THEN 'Azure OpenAI'
    WHEN LOWER(served_model) LIKE 'bedrock/%' OR LOWER(served_model) LIKE 'aws/%' THEN 'AWS'
    WHEN LOWER(served_model) LIKE 'anthropic/%' OR LOWER(served_model) LIKE '%claude%' THEN 'Anthropic'
    WHEN LOWER(served_model) LIKE 'openai/%' OR REGEXP_CONTAINS(LOWER(served_model), r'(^|[/-])(gpt|o[134]|codex)') THEN 'OpenAI'
    WHEN LOWER(served_model) LIKE 'xai/%' OR LOWER(served_model) LIKE '%grok%' THEN 'xAI'
    WHEN LOWER(served_model) LIKE 'deepseek/%' OR LOWER(served_model) LIKE '%deepseek%' THEN 'DeepSeek'
    WHEN LOWER(served_model) LIKE 'mistral/%' OR LOWER(served_model) LIKE '%mistral%' THEN 'Mistral AI'
    WHEN LOWER(served_model) LIKE 'groq/%' THEN 'Groq'
    WHEN LOWER(served_model) LIKE 'together%' THEN 'Together AI'
    WHEN LOWER(served_model) LIKE 'openrouter/%' THEN 'OpenRouter'
    WHEN LOWER(served_model) LIKE '%qwen%' THEN 'Alibaba Cloud'
    WHEN LOWER(served_model) LIKE '%llama%' THEN 'Meta'
    ELSE 'Google Cloud'
  END AS ProviderName,
  'AI and Machine Learning' AS ServiceCategory,
  'Vertex AI / Antigravity PAYG' AS ServiceName,
  served_model AS SkuId,
  team_id,
  user_email,
  COALESCE(client_surface, 'antigravity') AS client_surface,
  COALESCE(NULLIF(auth_method, ''), 'virtual_key') AS auth_method,
  repo_slug,
  project_tag,
  workflow_type,
  COUNT(*) AS request_count,
  SUM(GREATEST(COALESCE(input_tokens, 0) - COALESCE(cached_input_tokens, 0), 0)) AS uncached_input_tokens,
  SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
  SUM(COALESCE(output_tokens, 0)) AS output_tokens,
  SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
  SUM(COALESCE(cache_creation_tokens, 0)) AS cache_creation_tokens,
  SUM(COALESCE(web_search_queries, 0)) AS web_search_queries,
  ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS EffectiveCost,
  'USD' AS BillingCurrency
FROM `<PROJECT_ID>.ag_finops.inference_usage_events`
GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17;

-- ==============================================================================
-- Repo / Project / Workflow / Session Attribution Rollup View
-- ==============================================================================
CREATE OR REPLACE VIEW `<PROJECT_ID>.ag_finops.v_finops_attribution_daily` AS
SELECT
  DATE(event_ts, 'UTC') AS usage_date,
  org_id,
  bu_id,
  team_id,
  user_email,
  served_model,
  COALESCE(NULLIF(repo_slug, ''), 'unattributed') AS repo_slug,
  COALESCE(NULLIF(project_tag, ''), 'unattributed') AS project_tag,
  COALESCE(NULLIF(workflow_type, ''), 'interactive_ide') AS workflow_type,
  COUNT(*) AS request_count,
  COUNT(DISTINCT NULLIF(conversation_id, '')) AS conversation_count,
  SUM(COALESCE(input_tokens, 0)) AS sum_input_tokens,
  SUM(COALESCE(cached_input_tokens, 0)) AS sum_cached_input_tokens,
  SUM(COALESCE(output_tokens, 0)) AS sum_output_tokens,
  SUM(COALESCE(thinking_tokens, 0)) AS sum_thinking_tokens,
  ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS estimated_usd
FROM `<PROJECT_ID>.ag_finops.inference_usage_events`
GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9;

-- ==============================================================================
-- Unified Tool Usage View (Coalesces Layer 1 gateway_wire + Layer 2 client_otlp)
-- Zero double-counting when both layers observe the same tool_call_id
-- ==============================================================================
CREATE OR REPLACE VIEW `<PROJECT_ID>.ag_finops.v_tool_usage_unified` AS
SELECT
  CONCAT(org_id, ':', user_id, ':', SPLIT(COALESCE(NULLIF(tool_call_id, ''), event_id), '__thought__')[SAFE_OFFSET(0)]) AS dedup_key,
  MIN(event_ts) AS event_ts,
  ANY_VALUE(org_id) AS org_id,
  ANY_VALUE(bu_id) AS bu_id,
  ANY_VALUE(team_id) AS team_id,
  ANY_VALUE(user_id) AS user_id,
  ANY_VALUE(user_email) AS user_email,
  ANY_VALUE(event_kind) AS event_kind,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', tool_name, NULL)),
    ANY_VALUE(tool_name)
  ) AS tool_name,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', tool_category, NULL)),
    ANY_VALUE(tool_category)
  ) AS tool_category,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', mcp_server, NULL)),
    ANY_VALUE(mcp_server)
  ) AS mcp_server,
  IF(LOGICAL_OR(telemetry_source = 'client_otlp'), 'client_otlp', 'gateway_wire') AS primary_source,
  -- Priority ordering instead of alphabetical status aggregation (so PROPOSED never masks ERROR/DONE, GW-26).
  ARRAY_AGG(
    status IGNORE NULLS
    ORDER BY
      CASE UPPER(status)
        WHEN 'ERROR' THEN 1
        WHEN 'BLOCKED' THEN 2
        WHEN 'DENIED' THEN 3
        WHEN 'CANCELED' THEN 4
        WHEN 'DONE' THEN 5
        WHEN 'OK' THEN 5
        WHEN 'SUCCESS' THEN 5
        WHEN 'PROPOSED' THEN 6
        ELSE 7
      END,
      IF(telemetry_source = 'client_otlp', 0, 1),
      event_ts DESC
    LIMIT 1
  )[SAFE_OFFSET(0)] AS status,
  MAX(IF(telemetry_source = 'client_otlp', duration_ms, NULL)) AS duration_ms,
  MAX(arg_bytes) AS arg_bytes,
  MAX(result_bytes) AS result_bytes,
  MAX(result_est_tokens) AS result_est_tokens,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(declared_tool_count, 0), NULL)),
    MAX(declared_tool_count)
  ) AS declared_tool_count,
  MAX(tool_schema_est_tokens) AS tool_schema_est_tokens,
  MAX(attributed_usd) AS attributed_usd,
  COALESCE(MAX(served_model), ANY_VALUE(served_model)) AS served_model,
  COALESCE(MAX(client_surface), 'antigravity') AS client_surface,
  MAX(client_version) AS client_version,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(auth_method, ''), NULL)),
    MAX(NULLIF(auth_method, ''))
  ) AS auth_method,
  MAX(trace_id) AS trace_id,
  MAX(conversation_id) AS conversation_id,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(trajectory_id, ''), NULL)),
    MAX(NULLIF(trajectory_id, ''))
  ) AS trajectory_id,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(execution_id, ''), NULL)),
    MAX(NULLIF(execution_id, ''))
  ) AS execution_id,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(step_type, ''), NULL)),
    MAX(NULLIF(step_type, ''))
  ) AS step_type,
  MAX(generator_invocations) AS generator_invocations,
  MAX(error_code) AS error_code,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(programming_language, ''), NULL)),
    MAX(NULLIF(programming_language, ''))
  ) AS programming_language,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(termination_reason, ''), NULL)),
    MAX(NULLIF(termination_reason, ''))
  ) AS termination_reason,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(repo_slug, ''), NULL)),
    MAX(NULLIF(repo_slug, ''))
  ) AS repo_slug,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(project_tag, ''), NULL)),
    MAX(NULLIF(project_tag, ''))
  ) AS project_tag,
  COALESCE(
    MAX(IF(telemetry_source = 'client_otlp', NULLIF(workflow_type, ''), NULL)),
    MAX(NULLIF(workflow_type, ''))
  ) AS workflow_type
FROM `<PROJECT_ID>.ag_finops.tool_usage_events`
GROUP BY 1;

-- ==============================================================================
-- Example Row-Level Security (RLS) Policy for BU Managers on FinOps Table
-- ==============================================================================
-- CREATE OR REPLACE ROW ACCESS POLICY rls_bu_engineering
-- ON `<PROJECT_ID>.ag_finops.inference_usage_events`
-- GRANT TO ('group:bu-engineering-managers@corp.com')
-- FILTER USING (bu_id = 'bu-engineering');
