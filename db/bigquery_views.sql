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
  auth_method          STRING, -- mtls_cert, phase1_portal, phase2_loopback, ops_probe, virtual_key
  error_code           STRING, -- BUDGET_EXHAUSTED, MODEL_ARMOR_BLOCKED, MODEL_NOT_ALLOWED_FOR_SCOPE, UPSTREAM_ERROR, etc.
  ttft_ms              INT64,  -- measured time-to-first-token (streaming)
  budget_check_ms      INT64,  -- measured Redis Lua budget check latency
  model_armor_ms       INT64   -- measured Google Cloud Model Armor sanitization latency
)
PARTITION BY DATE(event_ts)
CLUSTER BY org_id, bu_id, team_id, served_model;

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
  detected_findings      STRING  -- JSON array of Model Armor matched filter/infoType names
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
  WHERE http_status BETWEEN 200 AND 299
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
  'Google Cloud' AS ProviderName,
  'AI and Machine Learning' AS ServiceCategory,
  'Vertex AI / Antigravity PAYG' AS ServiceName,
  served_model AS SkuId,
  team_id,
  user_email,
  COALESCE(client_surface, 'antigravity') AS client_surface,
  COALESCE(NULLIF(auth_method, ''), 'virtual_key') AS auth_method,
  COUNT(*) AS request_count,
  SUM(GREATEST(COALESCE(input_tokens, 0) - COALESCE(cached_input_tokens, 0), 0)) AS uncached_input_tokens,
  SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
  SUM(COALESCE(output_tokens, 0)) AS output_tokens,
  SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
  ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS EffectiveCost,
  'USD' AS BillingCurrency
FROM `<PROJECT_ID>.ag_finops.inference_usage_events`
GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14;

-- ==============================================================================
-- Example Row-Level Security (RLS) Policy for BU Managers on FinOps Table
-- ==============================================================================
-- CREATE OR REPLACE ROW ACCESS POLICY rls_bu_engineering
-- ON `<PROJECT_ID>.ag_finops.inference_usage_events`
-- GRANT TO ('group:bu-engineering-managers@corp.com')
-- FILTER USING (bu_id = 'bu-engineering');
