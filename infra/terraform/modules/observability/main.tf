terraform {
  required_version = ">= 1.11.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 7.20.0, < 9.0.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 7.20.0, < 9.0.0"
    }
  }
}

# ------------------------------------------------------------------------------
# Split-Plane BigQuery Datasets (FinOps Metadata vs. CMEK SOC Prompt Audit)
# ------------------------------------------------------------------------------
# Plane A: Metadata-Only FinOps & Hierarchical Chargeback (ZERO prompts or code)
resource "google_bigquery_dataset" "ag_finops" {
  project       = var.project_id
  dataset_id    = var.bq_finops_dataset_id
  friendly_name = "AI Enterprise Gateway & Hierarchical Cost Attribution (Metadata Only)"
  location      = var.region

  dynamic "default_encryption_configuration" {
    for_each = var.finops_cmek_key_id != "" ? [1] : []
    content {
      kms_key_name = var.finops_cmek_key_id
    }
  }

  access {
    role          = "OWNER"
    special_group = "projectOwners"
  }

  access {
    role          = "WRITER"
    user_by_email = var.gateway_sa_email
  }

  access {
    role          = "READER"
    user_by_email = var.control_plane_sa_email
  }

  dynamic "access" {
    for_each = var.finops_viewer_group_email != "" ? [var.finops_viewer_group_email] : []
    content {
      role           = "READER"
      group_by_email = access.value
    }
  }

  dynamic "access" {
    for_each = var.admin_user_email != "" ? [var.admin_user_email] : []
    content {
      role          = "READER"
      user_by_email = access.value
    }
  }
}

resource "google_bigquery_table" "inference_usage_events" {
  project                  = var.project_id
  dataset_id               = google_bigquery_dataset.ag_finops.dataset_id
  table_id                 = "inference_usage_events"
  friendly_name            = "AI Enterprise Gateway Inference Usage Events (Metadata Only)"
  deletion_protection      = var.bq_deletion_protection
  require_partition_filter = var.bq_require_partition_filter

  dynamic "encryption_configuration" {
    for_each = var.finops_cmek_key_id != "" ? [1] : []
    content {
      kms_key_name = var.finops_cmek_key_id
    }
  }

  time_partitioning {
    type          = "DAY"
    field         = "event_ts"
    expiration_ms = var.bq_finops_retention_days > 0 ? var.bq_finops_retention_days * 86400000 : null
  }

  clustering = ["org_id", "bu_id", "team_id", "served_model"]

  schema = jsonencode([
    { name = "event_ts", type = "TIMESTAMP", mode = "REQUIRED" },
    { name = "request_id", type = "STRING", mode = "REQUIRED" },
    { name = "trace_id", type = "STRING", mode = "NULLABLE" },
    { name = "org_id", type = "STRING", mode = "REQUIRED" },
    { name = "bu_id", type = "STRING", mode = "REQUIRED" },
    { name = "team_id", type = "STRING", mode = "REQUIRED" },
    { name = "user_id", type = "STRING", mode = "REQUIRED" },
    { name = "user_email", type = "STRING", mode = "REQUIRED" },
    { name = "client_surface", type = "STRING", mode = "NULLABLE", description = "Parsed from User-Agent (hub, cli, vscode, acp)" },
    { name = "auth_method", type = "STRING", mode = "NULLABLE", description = "Workstation auth mechanism (mtls_cert, phase1_portal, phase2_loopback, virtual_key)" },
    { name = "requested_model", type = "STRING", mode = "REQUIRED" },
    { name = "served_model", type = "STRING", mode = "REQUIRED" },
    { name = "budget_action", type = "STRING", mode = "REQUIRED", description = "ALLOW, DOWNGRADE, BLOCK" },
    { name = "triggered_scope", type = "STRING", mode = "NULLABLE", description = "user_daily, user_monthly, team, bu, org, model_allowlist, auth_policy" },
    { name = "input_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "cached_input_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "output_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "thinking_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "estimated_usd", type = "NUMERIC", mode = "NULLABLE" },
    { name = "latency_ms", type = "INTEGER", mode = "NULLABLE" },
    { name = "ttft_ms", type = "INTEGER", mode = "NULLABLE", description = "Measured time-to-first-token (ms) for streaming responses" },
    { name = "budget_check_ms", type = "INTEGER", mode = "NULLABLE", description = "Measured Redis Lua budget & allowlist evaluation time (ms)" },
    { name = "model_armor_ms", type = "INTEGER", mode = "NULLABLE", description = "Measured Model Armor prompt + response sanitization time (ms)" },
    { name = "http_status", type = "INTEGER", mode = "NULLABLE" },
    { name = "error_code", type = "STRING", mode = "NULLABLE", description = "Canonical error or policy denial code (e.g. BUDGET_EXCEEDED, MODEL_NOT_ALLOWED_FOR_SCOPE, UPSTREAM_ERROR)" },
    { name = "tool_call_count", type = "INTEGER", mode = "NULLABLE", description = "Number of tool calls proposed by the model on this turn" },
    { name = "tool_names_json", type = "STRING", mode = "NULLABLE", description = "JSON array of tool names proposed on this turn (metadata only)" },
    { name = "declared_tool_count", type = "INTEGER", mode = "NULLABLE", description = "Total tool declarations advertised on the request" },
    { name = "tool_schema_est_tokens", type = "INTEGER", mode = "NULLABLE", description = "Estimated input tokens consumed by tool and MCP schema definitions" },
    { name = "repo_slug", type = "STRING", mode = "NULLABLE", description = "Git repository the call was made for, such as org/repo" },
    { name = "project_tag", type = "STRING", mode = "NULLABLE", description = "Project or cost tag sent by the client" },
    { name = "workflow_type", type = "STRING", mode = "NULLABLE", description = "interactive_ide, ci_agent, background_subagent or api" },
    { name = "conversation_id", type = "STRING", mode = "NULLABLE", description = "Agent conversation the call belongs to" },
    { name = "effort", type = "STRING", mode = "NULLABLE", description = "Thinking effort sent to the model: minimal, low, medium, high, xhigh or max. Empty when the request named none" },
    { name = "cache_creation_tokens", type = "INTEGER", mode = "NULLABLE", description = "Prompt tokens written to the prompt cache (Anthropic cache writes or priced Gemini 4 cache writes)" },
    { name = "web_search_queries", type = "INTEGER", mode = "NULLABLE", description = "Number of Google Search grounding queries billed on this request" },
  ])
}

resource "google_bigquery_table" "tool_usage_events" {
  project                  = var.project_id
  dataset_id               = google_bigquery_dataset.ag_finops.dataset_id
  table_id                 = "tool_usage_events"
  friendly_name            = "AI Enterprise Gateway Tool & Agentic Usage Events (Metadata Only: Layer 1 Wire + Layer 2 Client OTLP)"
  deletion_protection      = var.bq_deletion_protection
  require_partition_filter = var.bq_require_partition_filter

  dynamic "encryption_configuration" {
    for_each = var.finops_cmek_key_id != "" ? [1] : []
    content {
      kms_key_name = var.finops_cmek_key_id
    }
  }

  time_partitioning {
    type          = "DAY"
    field         = "event_ts"
    expiration_ms = var.bq_finops_retention_days > 0 ? var.bq_finops_retention_days * 86400000 : null
  }

  clustering = ["org_id", "bu_id", "team_id", "tool_name"]

  schema = jsonencode([
    { name = "event_ts", type = "TIMESTAMP", mode = "REQUIRED" },
    { name = "event_id", type = "STRING", mode = "REQUIRED" },
    { name = "telemetry_source", type = "STRING", mode = "REQUIRED", description = "gateway_wire or client_otlp" },
    { name = "event_kind", type = "STRING", mode = "REQUIRED", description = "tool_execution, agent_turn, hook_execution, command_usage" },
    { name = "request_id", type = "STRING", mode = "NULLABLE" },
    { name = "trace_id", type = "STRING", mode = "NULLABLE" },
    { name = "conversation_id", type = "STRING", mode = "NULLABLE" },
    { name = "trajectory_id", type = "STRING", mode = "NULLABLE" },
    { name = "execution_id", type = "STRING", mode = "NULLABLE" },
    { name = "tool_call_id", type = "STRING", mode = "NULLABLE", description = "Canonical deduplication key linking gateway_wire and client_otlp" },
    { name = "org_id", type = "STRING", mode = "REQUIRED" },
    { name = "bu_id", type = "STRING", mode = "REQUIRED" },
    { name = "team_id", type = "STRING", mode = "REQUIRED" },
    { name = "user_id", type = "STRING", mode = "REQUIRED" },
    { name = "user_email", type = "STRING", mode = "REQUIRED" },
    { name = "client_surface", type = "STRING", mode = "NULLABLE" },
    { name = "client_version", type = "STRING", mode = "NULLABLE" },
    { name = "auth_method", type = "STRING", mode = "NULLABLE" },
    { name = "served_model", type = "STRING", mode = "NULLABLE" },
    { name = "tool_name", type = "STRING", mode = "NULLABLE" },
    { name = "tool_category", type = "STRING", mode = "NULLABLE", description = "filesystem, terminal, code_search, web_browser, mcp, subagent, planning, hook, command, other" },
    { name = "mcp_server", type = "STRING", mode = "NULLABLE" },
    { name = "step_type", type = "STRING", mode = "NULLABLE" },
    { name = "status", type = "STRING", mode = "REQUIRED", description = "DONE, ERROR, CANCELED, DENIED, PROPOSED" },
    { name = "error_code", type = "STRING", mode = "NULLABLE" },
    { name = "duration_ms", type = "INTEGER", mode = "NULLABLE" },
    { name = "arg_bytes", type = "INTEGER", mode = "NULLABLE" },
    { name = "result_bytes", type = "INTEGER", mode = "NULLABLE" },
    { name = "result_est_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "declared_tool_count", type = "INTEGER", mode = "NULLABLE" },
    { name = "tool_schema_est_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "attributed_usd", type = "NUMERIC", mode = "NULLABLE" },
    { name = "generator_invocations", type = "INTEGER", mode = "NULLABLE" },
    { name = "programming_language", type = "STRING", mode = "NULLABLE" },
    { name = "termination_reason", type = "STRING", mode = "NULLABLE" },
    { name = "repo_slug", type = "STRING", mode = "NULLABLE", description = "Git repository the call was made for, such as org/repo" },
    { name = "project_tag", type = "STRING", mode = "NULLABLE", description = "Project or cost tag sent by the client" },
    { name = "workflow_type", type = "STRING", mode = "NULLABLE", description = "interactive_ide, ci_agent, background_subagent or api" },
  ])
}

# ------------------------------------------------------------------------------
# Plane A Canonical BigQuery Views (Synced with db/bigquery_views.sql)
# ------------------------------------------------------------------------------
resource "google_bigquery_table" "v_finops_hierarchy_monthly" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_finops.dataset_id
  table_id            = "v_finops_hierarchy_monthly"
  friendly_name       = "AI Enterprise Gateway Monthly Hierarchy Rollup View"
  deletion_protection = false

  view {
    use_legacy_sql = false
    query          = <<-SQL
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
      FROM `${var.project_id}.${google_bigquery_dataset.ag_finops.dataset_id}.${google_bigquery_table.inference_usage_events.table_id}`
      GROUP BY 1, 2, 3, 4, 5, 6
    SQL
  }
}

resource "google_bigquery_table" "v_reconciliation_daily" {
  count               = trimspace(var.bq_billing_export_table) != "" ? 1 : 0
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_finops.dataset_id
  table_id            = "v_reconciliation_daily"
  friendly_name       = "Antigravity Daily Cloud Billing Export Reconciliation View"
  deletion_protection = false

  view {
    use_legacy_sql = false
    query          = <<-SQL
      WITH gateway_daily AS (
        SELECT
          DATE(event_ts, 'UTC') AS usage_date,
          ROUND(SUM(COALESCE(estimated_usd, 0)), 4) AS gateway_estimated_usd
        FROM `${var.project_id}.${google_bigquery_dataset.ag_finops.dataset_id}.${google_bigquery_table.inference_usage_events.table_id}`
        -- Include billed 400/503 (e.g. Model Armor response blocks) and 499 (client disconnects) alongside 2xx (GW-26).
        WHERE http_status BETWEEN 200 AND 299
           OR COALESCE(estimated_usd, 0) > 0
        GROUP BY 1
      ),
      billing_daily AS (
        SELECT
          DATE(usage_start_time, 'UTC') AS usage_date,
          ROUND(SUM(cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)), 4) AS gcp_billed_net_usd
        FROM `${trimspace(var.bq_billing_export_table)}`
        WHERE project.id = '${var.project_id}'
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
      LEFT JOIN billing_daily b USING (usage_date)
    SQL
  }
}

resource "google_bigquery_table" "v_finops_focus_daily" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_finops.dataset_id
  table_id            = "v_finops_focus_daily"
  friendly_name       = "AI Enterprise Gateway FOCUS 1.2 Normalized Daily View"
  deletion_protection = false

  view {
    use_legacy_sql = false
    query          = <<-SQL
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
      FROM `${var.project_id}.${google_bigquery_dataset.ag_finops.dataset_id}.${google_bigquery_table.inference_usage_events.table_id}`
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17
    SQL
  }
}

resource "google_bigquery_table" "v_finops_attribution_daily" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_finops.dataset_id
  table_id            = "v_finops_attribution_daily"
  friendly_name       = "Antigravity Repo, Project, Workflow & Session Attribution Rollup View"
  deletion_protection = false

  view {
    use_legacy_sql = false
    query          = <<-SQL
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
      FROM `${var.project_id}.${google_bigquery_dataset.ag_finops.dataset_id}.${google_bigquery_table.inference_usage_events.table_id}`
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
    SQL
  }
}

resource "google_bigquery_table" "v_tool_usage_unified" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_finops.dataset_id
  table_id            = "v_tool_usage_unified"
  friendly_name       = "Antigravity Unified Tool Usage View (Coalesces Layer 1 gateway_wire + Layer 2 client_otlp)"
  deletion_protection = false

  view {
    use_legacy_sql = false
    query          = <<-SQL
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
      FROM `${var.project_id}.${google_bigquery_dataset.ag_finops.dataset_id}.${google_bigquery_table.tool_usage_events.table_id}`
      GROUP BY 1
    SQL
  }
}

# Plane B: CMEK-Encrypted, Model Armor SDP-Redacted Prompt Audit (Strict SOC IAM Only)
resource "google_bigquery_dataset" "ag_audit_prompts" {
  project       = var.project_id
  dataset_id    = var.bq_soc_audit_dataset_id
  friendly_name = "AI Enterprise Gateway Redacted Prompt & Response Audit (SOC Only)"
  location      = var.region
  # Use partition-level expiration so BigQuery drops expired partitions rather than the entire table.
  default_partition_expiration_ms = var.prompt_audit_retention_days * 86400 * 1000

  default_encryption_configuration {
    kms_key_name = var.soc_audit_cmek_key_id
  }

  access {
    role          = "OWNER"
    special_group = "projectOwners"
  }

  access {
    role          = "WRITER"
    user_by_email = var.gateway_sa_email
  }

  dynamic "access" {
    for_each = var.enable_console_soc_audit_viewer ? [1] : []
    content {
      role          = "READER"
      user_by_email = var.control_plane_sa_email
    }
  }

  dynamic "access" {
    for_each = var.soc_audit_group_email != "" ? [var.soc_audit_group_email] : []
    content {
      role           = "READER"
      group_by_email = access.value
    }
  }

  dynamic "access" {
    for_each = var.admin_user_email != "" ? [var.admin_user_email] : []
    content {
      role          = "READER"
      user_by_email = access.value
    }
  }
}

resource "google_bigquery_table" "prompt_audit_events" {
  project                  = var.project_id
  dataset_id               = google_bigquery_dataset.ag_audit_prompts.dataset_id
  table_id                 = "prompt_audit_events"
  friendly_name            = "AI Enterprise Gateway Redacted Prompt & Response Audit Events (SOC Only)"
  deletion_protection      = var.bq_deletion_protection
  require_partition_filter = var.bq_require_partition_filter

  encryption_configuration {
    kms_key_name = var.soc_audit_cmek_key_id
  }

  time_partitioning {
    type          = "DAY"
    field         = "event_ts"
    expiration_ms = var.prompt_audit_retention_days * 86400000
  }

  clustering = ["bu_id", "user_email", "model_armor_verdict"]

  schema = jsonencode([
    { name = "event_ts", type = "TIMESTAMP", mode = "REQUIRED" },
    { name = "request_id", type = "STRING", mode = "REQUIRED" },
    { name = "trace_id", type = "STRING", mode = "NULLABLE" },
    { name = "user_email", type = "STRING", mode = "REQUIRED" },
    { name = "bu_id", type = "STRING", mode = "REQUIRED" },
    { name = "team_id", type = "STRING", mode = "REQUIRED" },
    { name = "served_model", type = "STRING", mode = "REQUIRED" },
    { name = "model_armor_verdict", type = "STRING", mode = "NULLABLE", description = "PASS, MASKED, BLOCKED" },
    { name = "detected_findings", type = "STRING", mode = "NULLABLE", description = "JSON array of Model Armor matched filter / DLP InfoType names" },
    { name = "redacted_prompt_json", type = "STRING", mode = "NULLABLE", description = "Written ONLY after Model Armor SDP sanitization" },
    { name = "redacted_response_text", type = "STRING", mode = "NULLABLE", description = "Written ONLY after Model Armor SDP sanitization" },
    { name = "client_ip_hash", type = "STRING", mode = "NULLABLE" },
    { name = "is_test", type = "BOOL", mode = "NULLABLE", description = "True when recorded from a policy simulator or verification test request" },
    { name = "is_eval", type = "BOOL", mode = "NULLABLE", description = "True when recorded from an automated evaluation runner" },
    { name = "test_actor_email", type = "STRING", mode = "NULLABLE", description = "Administrator email that triggered a simulated test request" },
  ])
}

# Caps project-level on-demand BigQuery bytes scanned per day (default 10 TiB/day vs. 200 TiB/day GCP default).
# Uses google-beta because google_service_usage_consumer_quota_override is a beta resource in the provider.
resource "google_service_usage_consumer_quota_override" "bq_daily_query_quota" {
  provider       = google-beta
  count          = var.enable_bq_daily_quota ? 1 : 0
  project        = var.project_id
  service        = "bigquery.googleapis.com"
  metric         = urlencode("bigquery.googleapis.com/quota/query/usage")
  limit          = urlencode("/d/project")
  override_value = tostring(var.bq_daily_query_quota_mib)
  force          = true
}

# ------------------------------------------------------------------------------
# Pub/Sub Budget Alerting Topic & Dead-Letter Queue (70% / 85% / 90% / 100%)
# ------------------------------------------------------------------------------
resource "google_project_service_identity" "pubsub_sa" {
  provider = google-beta
  project  = var.project_id
  service  = "pubsub.googleapis.com"
}

locals {
  effective_pubsub_regions = var.pubsub_allowed_persistence_regions != null ? var.pubsub_allowed_persistence_regions : [var.region]
}

resource "google_kms_crypto_key_iam_member" "pubsub_cmek_encrypter" {
  count         = var.pubsub_cmek_key_id != "" ? 1 : 0
  crypto_key_id = var.pubsub_cmek_key_id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${google_project_service_identity.pubsub_sa.email}"
}

resource "google_pubsub_topic" "budget_alerts" {
  project      = var.project_id
  name         = "agy-budget-alerts-${var.environment}"
  kms_key_name = var.pubsub_cmek_key_id != "" ? var.pubsub_cmek_key_id : null

  message_storage_policy {
    allowed_persistence_regions = local.effective_pubsub_regions
  }

  depends_on = [google_kms_crypto_key_iam_member.pubsub_cmek_encrypter]
}

resource "google_pubsub_topic_iam_member" "gateway_budget_alerts_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.budget_alerts.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${var.gateway_sa_email}"
}

resource "google_pubsub_topic" "budget_alerts_dlq" {
  project      = var.project_id
  name         = "agy-budget-alerts-dlq-${var.environment}"
  kms_key_name = var.pubsub_cmek_key_id != "" ? var.pubsub_cmek_key_id : null

  message_storage_policy {
    allowed_persistence_regions = local.effective_pubsub_regions
  }

  depends_on = [google_kms_crypto_key_iam_member.pubsub_cmek_encrypter]
}

# Pub/Sub attaches an identity token for this account to every delivery.
resource "google_service_account_iam_member" "alert_push_token_creator" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${var.alert_push_sa_email}"
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_project_service_identity.pubsub_sa.email}"
}

# Delivers every budget alert to the Gateway, which passes it on to the Control Plane. Pub/Sub cannot
# call the Control Plane itself, because it cannot sign in to Google IAP.
resource "google_pubsub_subscription" "budget_alerts_sub" {
  project                    = var.project_id
  name                       = "agy-budget-alerts-sub-${var.environment}"
  topic                      = google_pubsub_topic.budget_alerts.id
  ack_deadline_seconds       = 30
  message_retention_duration = "604800s" # 7 days

  # NOTE (OPS-16): Never embed shared secrets in the push_endpoint query string (?token=).
  # Pub/Sub authenticates with an OIDC token for alert_push_sa_email; when Cloud Run invoker IAM
  # strips the outer JWT signature before forwarding to the Gateway, configure broker_relay_secret_id
  # so the Gateway relays alerts with `X-AGY-Relay-Secret`.
  push_config {
    push_endpoint = "${var.alert_push_base_url}/agy-broker/internal/alerts"

    oidc_token {
      service_account_email = var.alert_push_sa_email
      audience              = var.alert_push_base_url
    }
  }

  # Without this, Google deletes the subscription after 31 days without an alert.
  expiration_policy {
    ttl = ""
  }

  # Five attempts spread over about 15 minutes, so a restart of the Control Plane loses nothing.
  retry_policy {
    minimum_backoff = "60s"
    maximum_backoff = "600s"
  }

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.budget_alerts_dlq.id
    max_delivery_attempts = 5
  }

  depends_on = [google_service_account_iam_member.alert_push_token_creator]
}

# Keeps alerts that could not be delivered, so an operator can read them and publish them again.
resource "google_pubsub_subscription" "budget_alerts_dlq_sub" {
  project                    = var.project_id
  name                       = "agy-budget-alerts-dlq-sub-${var.environment}"
  topic                      = google_pubsub_topic.budget_alerts_dlq.id
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s" # 7 days

  expiration_policy {
    ttl = ""
  }
}

resource "google_pubsub_topic_iam_member" "dlq_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.budget_alerts_dlq.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${google_project_service_identity.pubsub_sa.email}"
}

resource "google_pubsub_subscription_iam_member" "dlq_subscriber" {
  project      = var.project_id
  subscription = google_pubsub_subscription.budget_alerts_sub.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_project_service_identity.pubsub_sa.email}"
}

# ------------------------------------------------------------------------------
# Cloud Monitoring SRE Alert Policies (Gateway/CP 5xx ratio+count, 429 overload, BQ drops, Model Armor quota/blocks, p99, BQ scan, Redis, Cloud SQL, DLQ, IdP Sync & Scheduled Checks)
# ------------------------------------------------------------------------------
locals {
  effective_alert_email        = trimspace(var.alert_notification_email != "" ? var.alert_notification_email : var.admin_user_email)
  effective_alert_webhook      = trimspace(var.alert_webhook_channel_url)
  has_alert_webhook            = nonsensitive(local.effective_alert_webhook != "")
  has_monitoring_channel       = local.effective_alert_email != "" || local.has_alert_webhook || length(var.alert_notification_channel_ids) > 0
  effective_gateway_svc        = var.gateway_service_name != "" ? var.gateway_service_name : "agy-litellm-gateway-${var.environment}"
  effective_cp_svc             = var.control_plane_service_name != "" ? var.control_plane_service_name : "agy-control-plane-${var.environment}"
  effective_idp_sync_job       = var.idp_sync_job_name != "" ? var.idp_sync_job_name : "agy-idp-directory-sync-job-${var.environment}"
  effective_redis_instance     = var.redis_instance_name != "" ? var.redis_instance_name : "agy-budget-redis-${var.environment}"
  effective_sql_instance       = var.cloud_sql_instance_name != "" ? var.cloud_sql_instance_name : "agy-budget-pg-${var.environment}"
  effective_sql_dr_instance    = var.cloud_sql_dr_instance_name != "" ? var.cloud_sql_dr_instance_name : "agy-budget-pg-dr-${var.environment}"
  effective_bq_daily_alert_mib = var.bq_daily_scanned_alert_mib > 0 ? var.bq_daily_scanned_alert_mib : max(1024, floor(var.bq_daily_query_quota_mib * 0.8))
  monitoring_channels = concat(
    var.enable_monitoring_alerts && local.effective_alert_email != "" ? [google_monitoring_notification_channel.ops_email[0].id] : [],
    var.enable_monitoring_alerts && local.has_alert_webhook ? [google_monitoring_notification_channel.webhook[0].id] : [],
    var.enable_monitoring_alerts ? var.alert_notification_channel_ids : [],
  )
}

# Hard-fail plan/apply when monitoring alerts are enabled without any destination channel (OPS-15).
resource "terraform_data" "monitoring_notification_channels" {
  lifecycle {
    precondition {
      condition     = !var.enable_monitoring_alerts || local.has_monitoring_channel
      error_message = "enable_monitoring_alerts is true, but no notification channel is configured. Set alert_notification_email, admin_user_email, alert_webhook_channel_url, or alert_notification_channel_ids (or set enable_monitoring_alerts = false)."
    }
  }
}

resource "google_monitoring_notification_channel" "ops_email" {
  count        = var.enable_monitoring_alerts && local.effective_alert_email != "" ? 1 : 0
  project      = var.project_id
  display_name = "AI Enterprise Gateway Platform Ops (${var.environment})"
  type         = "email"
  labels = {
    email_address = local.effective_alert_email
  }
}

# NOTE (OPS-04): Do not embed bearer tokens or query-string secrets inside alert_webhook_channel_url.
# Supply auth tokens via ephemeral alert_webhook_auth_token (auth_token_wo) or reference a pre-created
# channel via alert_notification_channel_ids.
resource "google_monitoring_notification_channel" "webhook" {
  count        = var.enable_monitoring_alerts && local.has_alert_webhook ? 1 : 0
  project      = var.project_id
  display_name = "AI Enterprise Gateway Platform Ops Webhook (${var.environment})"
  type         = "webhook_tokenauth"
  labels = {
    url = local.effective_alert_webhook
  }

  dynamic "sensitive_labels" {
    for_each = var.alert_webhook_use_auth_token ? [1] : []
    content {
      auth_token_wo         = var.alert_webhook_auth_token
      auth_token_wo_version = tostring(var.alert_webhook_auth_token_wo_version)
    }
  }
}

resource "google_monitoring_alert_policy" "gateway_5xx_spike" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway HTTP 5xx / Fail-Closed Spike (${var.environment})"
  combiner     = "AND"
  enabled      = true

  conditions {
    display_name = "Gateway 5xx ratio > 2% in 5m"
    condition_threshold {
      filter             = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      denominator_filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/request_count\""
      duration           = "0s"
      comparison         = "COMPARISON_GT"
      threshold_value    = 0.02
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      denominator_aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "Gateway 5xx count >= 10 in 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 9
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "LiteLLM Enterprise Gateway (`${local.effective_gateway_svc}`) returned more than 2% HTTP 5xx responses and at least 10 HTTP 5xx responses within 5 minutes. Inspect **System health**, Redis Memorystore connectivity (`BUDGET_FAIL_OPEN=false`), Model Armor availability, and Cloud Logging filtered by `severity>=ERROR`."
  }
}

resource "google_logging_metric" "gateway_overload_429" {
  count       = var.enable_monitoring_alerts ? 1 : 0
  project     = var.project_id
  name        = "agy_gateway_overload_429_${var.environment}"
  description = "Counts Cloud Run HTTP 429 responses on ${local.effective_gateway_svc} aborted because no instance was available (excludes normal user budget-cap 429 responses)."
  filter      = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND logName = \"projects/${var.project_id}/logs/run.googleapis.com%2Frequests\" AND httpRequest.status = 429 AND textPayload : \"no available instance\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_monitoring_alert_policy" "gateway_overload_429" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway HTTP 429 Overload / No Available Instance (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway Cloud Run no-available-instance 429 count >= 10 in 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.gateway_overload_429[0].name}\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 9
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Run aborted at least 10 requests to `${local.effective_gateway_svc}` with HTTP 429 (`no available instance`) within 5 minutes. Normal user budget-cap 429 responses are excluded from this alert. Raise `gateway_max_instances`, `gateway_min_instances`, or `gateway_max_concurrency` in `environments/${var.environment}/overrides.tfvars`, and raise `cloud_sql_max_connections` if the higher ceiling exceeds the Cloud SQL connection limit."
  }

  depends_on = [google_logging_metric.gateway_overload_429]
}

resource "google_monitoring_alert_policy" "gateway_bq_usage_row_dropped" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway BigQuery Usage Row Dropped (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway dropped a BigQuery usage row"
    condition_matched_log {
      filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND jsonPayload.event=\"bq_usage_row_dropped\""
    }
  }

  alert_strategy {
    auto_close = "1800s"
    notification_rate_limit {
      period = "300s"
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "LiteLLM Enterprise Gateway (`${local.effective_gateway_svc}`) dropped one or more BigQuery usage rows (`jsonPayload.event=\"bq_usage_row_dropped\"`). Redis budgets were still charged, so reports will drift until repaired. Inspect Cloud Logging for BigQuery schema or IAM errors, fix the write failure, and backfill missing rows from those `bq_usage_row_dropped` logs with `infra/scripts/backfill_usage_from_logs.py` (see `docs/operations.md`)."
  }
}

resource "google_monitoring_alert_policy" "gateway_model_armor_blocked" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Model Armor Blocked Request (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Model Armor blocked a prompt or response"
    condition_matched_log {
      filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND jsonPayload.component=\"agy-litellm-gateway\" AND jsonPayload.model_armor_verdict=\"BLOCKED\""
    }
  }

  alert_strategy {
    auto_close = "3600s"
    notification_rate_limit {
      period = "3600s"
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Model Armor blocked one or more prompts or responses on `${local.effective_gateway_svc}` (`jsonPayload.component=\"agy-litellm-gateway\" AND jsonPayload.model_armor_verdict=\"BLOCKED\"`). Raw prompt text is never written to this log entry. Notifications are capped at one per hour. Review the urgent item in the Admin Console **Inbox** or forward these entries to your SIEM (see `docs/siem-forwarding.md`)."
  }
}

resource "google_monitoring_alert_policy" "gateway_model_armor_quota" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Model Armor Quota / Refusal Spike (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway Model Armor rate-limited or quota exhausted"
    condition_matched_log {
      filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND (jsonPayload.error_code=\"MODEL_ARMOR_RATE_LIMITED\" OR jsonPayload.event=\"model_armor_quota_exceeded\")"
    }
  }

  alert_strategy {
    auto_close = "1800s"
    notification_rate_limit {
      period = "300s"
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "LiteLLM Enterprise Gateway (`${local.effective_gateway_svc}`) logged a Model Armor rate-limit or quota exhaustion event (`MODEL_ARMOR_RATE_LIMITED` or `model_armor_quota_exceeded`). Google Cloud's default Model Armor limit is 1,200 checks per minute per project; when exhausted with fail-closed checks enabled, requests fail with HTTP 503. Inspect Cloud Logging for `${local.effective_gateway_svc}` and open a Google Cloud Customer Care support case to raise the Model Armor `RequestsPerMinute` quota (see `docs/infrastructure.md#model-armor-quota-and-sizing`)."
  }
}

resource "google_monitoring_alert_policy" "control_plane_5xx_spike" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Control Plane HTTP 5xx Spike (${var.environment})"
  combiner     = "AND"
  enabled      = true

  conditions {
    display_name = "Control Plane 5xx ratio > 2% in 5m"
    condition_threshold {
      filter             = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_cp_svc}\" AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      denominator_filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_cp_svc}\" AND metric.type = \"run.googleapis.com/request_count\""
      duration           = "0s"
      comparison         = "COMPARISON_GT"
      threshold_value    = 0.02
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      denominator_aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "Control Plane 5xx count >= 10 in 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_cp_svc}\" AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 9
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Antigravity Control Plane (`${local.effective_cp_svc}`) returned more than 2% HTTP 5xx responses and at least 10 HTTP 5xx responses within 5 minutes. Check Cloud SQL PostgreSQL connectivity, Redis TLS auth, and Control Plane structured Cloud Logs."
  }
}

resource "google_monitoring_alert_policy" "budget_alerts_dlq" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Budget Alerts Pub/Sub DLQ Backlog (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Messages routed to budget alerts DLQ > 0 in 5m"
    condition_threshold {
      filter          = "resource.type = \"pubsub_topic\" AND resource.labels.topic_id = \"${google_pubsub_topic.budget_alerts_dlq.name}\" AND metric.type = \"pubsub.googleapis.com/topic/send_message_operation_count\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "A budget alert could not be delivered after 5 attempts, so nobody was emailed about it. Read it with `gcloud pubsub subscriptions pull ${google_pubsub_subscription.budget_alerts_dlq_sub.name} --limit=10`, then look for `Alert delivery rejected` in the logs of `${local.effective_cp_svc}` and for errors on `/agy-broker/internal/alerts` in the logs of `${local.effective_gateway_svc}`."
  }
}

resource "google_monitoring_alert_policy" "idp_sync_job_failure" {
  count        = var.enable_monitoring_alerts && var.enable_idp_sync_job ? 1 : 0
  project      = var.project_id
  display_name = "AGY IdP Directory Sync Job Failure (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "IdP Directory Sync Job failed executions > 0 in 15m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_job\" AND resource.labels.job_name = \"${local.effective_idp_sync_job}\" AND metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"failed\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "900s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Scheduled IdP directory sync job (`${local.effective_idp_sync_job}`) failed. Offboarded users may not be automatically revoked until resolved. Check Cloud Run Job execution logs and Cloud Identity / Entra credentials."
  }
}

resource "google_monitoring_alert_policy" "idp_sync_job_missing" {
  count        = var.enable_monitoring_alerts && var.enable_idp_sync_job ? 1 : 0
  project      = var.project_id
  display_name = "AGY IdP Directory Sync Job Missing (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "No successful IdP directory sync run for 1h"
    condition_absent {
      filter   = "resource.type = \"cloud_run_job\" AND resource.labels.job_name = \"${local.effective_idp_sync_job}\" AND metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"succeeded\""
      duration = "3600s"
      aggregations {
        alignment_period     = "900s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "No successful execution of `${local.effective_idp_sync_job}` was recorded for 1 hour (scheduled every 15 minutes). Offboarded users may not be revoked while sync is stalled. Check Cloud Scheduler `agy-idp-directory-sync-${var.environment}` and **System health**. Note: Cloud Monitoring metric-absence alerts start tracking after the first completed run of the job."
  }
}

resource "google_monitoring_alert_policy" "maintenance_job_failure" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Scheduled Checks Job Failure (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Scheduled checks job failed executions > 0 in 15m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_job\" AND resource.labels.job_name = \"${var.maintenance_job_name}\" AND metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"failed\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "900s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "The hourly checks (`${var.maintenance_job_name}`) did not finish. Unusual spend may go unnoticed, or old prompt records may stay longer than allowed. Search the job's logs for `maintenance_task_failed` to see which check failed and why."
  }
}

resource "google_monitoring_alert_policy" "maintenance_job_missing" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Scheduled Checks Job Missing (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "No successful hourly checks run for 3h"
    condition_absent {
      filter   = "resource.type = \"cloud_run_job\" AND resource.labels.job_name = \"${var.maintenance_job_name}\" AND metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"succeeded\""
      duration = "10800s"
      aggregations {
        alignment_period     = "3600s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "No successful execution of `${var.maintenance_job_name}` was recorded for 3 hours (scheduled hourly at :05 UTC). Unusual spend may go unnoticed, and old prompt records may stay past retention. Check Cloud Scheduler `agy-maintenance-${var.environment}` and **System health**. Note: Cloud Monitoring metric-absence alerts start tracking after the first completed run of the job."
  }
}

resource "google_monitoring_alert_policy" "redis_memory_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Memorystore Redis Memory Utilization > 80% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Redis memory usage ratio > 80% for 5m"
    condition_threshold {
      filter          = "resource.type = \"redis_instance\" AND resource.labels.instance_id = \"projects/${var.project_id}/locations/${var.region}/instances/${local.effective_redis_instance}\" AND metric.type = \"redis.googleapis.com/stats/memory/usage_ratio\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.80
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Memorystore Redis instance (`${local.effective_redis_instance}`) exceeded 80% memory utilization for 5 minutes. Redis backs atomic 5-scope budget Lua reservations (`BUDGET_FAIL_OPEN=false`); scale `redis_memory_size_gb` or audit key TTLs before eviction/OOM occurs."
  }
}

resource "google_monitoring_alert_policy" "redis_evicted_keys" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Memorystore Redis Evicted Keys > 0 (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Redis evicted keys rate > 0"
    condition_threshold {
      filter          = "resource.type = \"redis_instance\" AND resource.labels.instance_id = \"projects/${var.project_id}/locations/${var.region}/instances/${local.effective_redis_instance}\" AND metric.type = \"redis.googleapis.com/stats/evicted_keys\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_RATE"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Memorystore Redis instance (`${local.effective_redis_instance}`) evicted one or more keys. Because Redis holds active budget counters, device revocations, and replay-protection keys, `maxmemory-policy` is set to `noeviction`; any eviction indicates configuration drift or severe memory pressure. Inspect `redis_configs` (`maxmemory-policy`), scale `redis_memory_size_gb`, and review key TTLs immediately."
  }
}

resource "google_monitoring_alert_policy" "cloud_sql_cpu_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Cloud SQL CPU Utilization > 80% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Cloud SQL CPU utilization > 80% for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloudsql_database\" AND resource.labels.database_id = \"${var.project_id}:${local.effective_sql_instance}\" AND metric.type = \"cloudsql.googleapis.com/database/cpu/utilization\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.80
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud SQL PostgreSQL instance (`${local.effective_sql_instance}`) exceeded 80% CPU utilization for 5 minutes. Inspect active queries, connection pool saturation, or scale `pg_tier`."
  }
}

resource "google_monitoring_alert_policy" "cloud_sql_disk_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Cloud SQL Disk Utilization > 85% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Cloud SQL disk utilization > 85% for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloudsql_database\" AND resource.labels.database_id = \"${var.project_id}:${local.effective_sql_instance}\" AND metric.type = \"cloudsql.googleapis.com/database/disk/utilization\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud SQL PostgreSQL instance (`${local.effective_sql_instance}`) exceeded 85% disk utilization for 5 minutes. Verify storage auto-increase (`sql_disk_autoresize_limit_gb`), WAL retention, Control Plane audit log growth, and LiteLLM's `LiteLLM_SpendLogs` table in the `litellm` database (see `LiteLLM_SpendLogs` retention and one-time cleanup in `docs/operations.md`)."
  }
}

resource "google_monitoring_alert_policy" "gateway_p99_latency_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Cloud Run p99 Latency High (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway request p99 duration > ${var.gateway_p99_latency_threshold_ms}ms for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/request_latencies\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = var.gateway_p99_latency_threshold_ms
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_PERCENTILE_99"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "LiteLLM Enterprise Gateway (`${local.effective_gateway_svc}`) Cloud Run p99 request duration exceeded ${var.gateway_p99_latency_threshold_ms} ms for 5 minutes. Note: `run.googleapis.com/request_latencies` measures total HTTP/SSE stream lifetime (including multi-turn agentic token streaming), not time-to-first-token (TTFB). Inspect `ttft_ms`, `budget_check_ms`, and `model_armor_ms` in `ag_finops.inference_usage_events` and Cloud Trace to distinguish slow upstream responses from long healthy streams."
  }
}

resource "google_monitoring_alert_policy" "bq_daily_scanned_bytes_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY BigQuery Daily Scanned Bytes High (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "BigQuery billed scanned bytes > ${local.effective_bq_daily_alert_mib} MiB in 24h"
    condition_threshold {
      filter          = "resource.type = \"bigquery_project\" AND metric.type = \"bigquery.googleapis.com/query/scanned_bytes_billed\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = local.effective_bq_daily_alert_mib * 1048576
      aggregations {
        alignment_period     = "86400s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "BigQuery on-demand billed bytes exceeded ${local.effective_bq_daily_alert_mib} MiB over 24 hours in project `${var.project_id}` (daily project quota cap: ${var.bq_daily_query_quota_mib} MiB when enabled). Group `INFORMATION_SCHEMA.JOBS_BY_PROJECT` by `labels.surface` where `labels.app = 'agy-finops'` to identify which console route is driving scan volume."
  }
}

# ------------------------------------------------------------------------------
# Additional SRE Alerts (Cloud SQL connections/memory/lag, Redis clients, Cloud Run
# CPU/memory/instance saturation, Model Armor 5xx/latency, internal_vpc IdP sync,
# and weekly FinOps digest — OPS-15)
# ------------------------------------------------------------------------------
resource "google_monitoring_alert_policy" "cloud_sql_connections_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Cloud SQL Connections > 80% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Cloud SQL active connections > ${max(1, floor(var.cloud_sql_max_connections * 0.80))} for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloudsql_database\" AND resource.labels.database_id = \"${var.project_id}:${local.effective_sql_instance}\" AND metric.type = \"cloudsql.googleapis.com/database/postgresql/num_backends\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = max(1, floor(var.cloud_sql_max_connections * 0.80))
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud SQL PostgreSQL instance (`${local.effective_sql_instance}`) exceeded 80% of configured `cloud_sql_max_connections` (${var.cloud_sql_max_connections}) for 5 minutes. Inspect `pg_stat_activity`, rolling-deploy surge overlap, and scheduled job pools."
  }
}

resource "google_monitoring_alert_policy" "cloud_sql_memory_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Cloud SQL Memory Utilization > 85% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Cloud SQL memory utilization > 85% for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloudsql_database\" AND resource.labels.database_id = \"${var.project_id}:${local.effective_sql_instance}\" AND metric.type = \"cloudsql.googleapis.com/database/memory/utilization\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud SQL PostgreSQL instance (`${local.effective_sql_instance}`) exceeded 85% memory utilization for 5 minutes. Review active backend count, work_mem usage, and `pg_tier` sizing."
  }
}

resource "google_monitoring_alert_policy" "cloud_sql_dr_replica_lag_high" {
  count        = var.enable_monitoring_alerts && var.enable_sql_dr_replica ? 1 : 0
  project      = var.project_id
  display_name = "AGY Cloud SQL DR Replica Lag High (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Cloud SQL DR replica lag > ${var.sql_dr_replica_lag_threshold_sec}s for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloudsql_database\" AND resource.labels.database_id = \"${var.project_id}:${local.effective_sql_dr_instance}\" AND metric.type = \"cloudsql.googleapis.com/database/replication/replica_lag\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = var.sql_dr_replica_lag_threshold_sec
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud SQL cross-region DR replica (`${local.effective_sql_dr_instance}`) replication lag exceeded ${var.sql_dr_replica_lag_threshold_sec} seconds for 5 minutes. Check primary write volume, long-running replica queries, and network health."
  }
}

resource "google_monitoring_alert_policy" "redis_clients_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Memorystore Redis Connected Clients High (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Redis connected clients > ${var.redis_connected_clients_threshold} for 5m"
    condition_threshold {
      filter          = "resource.type = \"redis_instance\" AND resource.labels.instance_id = \"projects/${var.project_id}/locations/${var.region}/instances/${local.effective_redis_instance}\" AND metric.type = \"redis.googleapis.com/clients/connected\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = var.redis_connected_clients_threshold
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Memorystore Redis instance (`${local.effective_redis_instance}`) exceeded ${var.redis_connected_clients_threshold} connected clients for 5 minutes. Check for connection leaks or raise `redis_memory_size_gb` (which scales the Memorystore client limit)."
  }
}

resource "google_monitoring_alert_policy" "gateway_cpu_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway CPU Utilization > 85% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway p95 CPU utilization > 85% for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/container/cpu/utilizations\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Run Gateway (`${local.effective_gateway_svc}`) p95 CPU utilization exceeded 85% for 5 minutes. Lower `gateway_max_concurrency` or raise `gateway_cpu` / `gateway_max_instances`."
  }
}

resource "google_monitoring_alert_policy" "gateway_memory_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Memory Utilization > 85% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway p95 memory utilization > 85% for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/container/memory/utilizations\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Run Gateway (`${local.effective_gateway_svc}`) p95 memory utilization exceeded 85% for 5 minutes (risk of OOM kill on LiteLLM or otel-collector sidecar). Raise `gateway_memory` or adjust `gateway_otel_traces_sampler_arg` / `litellm_workers`."
  }
}

resource "google_monitoring_alert_policy" "gateway_instance_saturation" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Instance Count Near Max (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway active instances > ${max(1, floor(var.gateway_max_instances * 0.85))} for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/container/instance_count\" AND metric.labels.state = \"active\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = max(1, floor(var.gateway_max_instances * 0.85))
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MAX"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Run Gateway (`${local.effective_gateway_svc}`) active instances exceeded 85% of `gateway_max_instances` (${var.gateway_max_instances}) for 5 minutes. Raise `gateway_max_instances` and `cloud_sql_max_connections` together if traffic growth is sustained."
  }
}

resource "google_monitoring_alert_policy" "control_plane_cpu_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Control Plane CPU Utilization > 85% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Control Plane p95 CPU utilization > 85% for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_cp_svc}\" AND metric.type = \"run.googleapis.com/container/cpu/utilizations\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Run Control Plane (`${local.effective_cp_svc}`) p95 CPU utilization exceeded 85% for 5 minutes. Raise `control_plane_cpu` or `control_plane_max_instances`."
  }
}

resource "google_monitoring_alert_policy" "control_plane_memory_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Control Plane Memory Utilization > 85% (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Control Plane p95 memory utilization > 85% for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_cp_svc}\" AND metric.type = \"run.googleapis.com/container/memory/utilizations\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Run Control Plane (`${local.effective_cp_svc}`) p95 memory utilization exceeded 85% for 5 minutes. Check Node.js heap usage and raise `control_plane_memory`."
  }
}

resource "google_monitoring_alert_policy" "control_plane_instance_saturation" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Control Plane Instance Count Near Max (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Control Plane active instances > ${max(1, floor(var.control_plane_max_instances * 0.85))} for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_cp_svc}\" AND metric.type = \"run.googleapis.com/container/instance_count\" AND metric.labels.state = \"active\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = max(1, floor(var.control_plane_max_instances * 0.85))
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MAX"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Run Control Plane (`${local.effective_cp_svc}`) active instances exceeded 85% of `control_plane_max_instances` (${var.control_plane_max_instances}) for 5 minutes."
  }
}

resource "google_monitoring_alert_policy" "gateway_model_armor_unavailable" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Model Armor Unavailable / 5xx (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Model Armor unavailable (fail-closed 503) logged"
    condition_matched_log {
      filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND jsonPayload.error_code=\"MODEL_ARMOR_UNAVAILABLE\""
    }
  }

  alert_strategy {
    auto_close = "1800s"
    notification_rate_limit {
      period = "300s"
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Gateway (`${local.effective_gateway_svc}`) recorded `MODEL_ARMOR_UNAVAILABLE` (distinct from 429 quota exhaustion). Inspect Model Armor regional endpoint status, template IAM (`roles/modelarmor.user` and `roles/dlp.user`), and Gateway error logs."
  }
}

resource "google_logging_metric" "gateway_model_armor_latency" {
  count           = var.enable_monitoring_alerts ? 1 : 0
  project         = var.project_id
  name            = "agy_gateway_model_armor_ms_${var.environment}"
  description     = "Distribution of inline Model Armor sanitization latency (ms) reported by ${local.effective_gateway_svc}."
  filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND jsonPayload.model_armor_ms > 0"
  value_extractor = "EXTRACT(jsonPayload.model_armor_ms)"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "DISTRIBUTION"
    unit        = "ms"
  }

  bucket_options {
    exponential_buckets {
      num_finite_buckets = 32
      growth_factor      = 1.4
      scale              = 10
    }
  }
}

resource "google_monitoring_alert_policy" "gateway_model_armor_latency_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Model Armor p95 Latency High (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Model Armor p95 latency > ${var.model_armor_p95_latency_threshold_ms}ms for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.gateway_model_armor_latency[0].name}\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = var.model_armor_p95_latency_threshold_ms
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Inline Model Armor p95 sanitization latency on `${local.effective_gateway_svc}` exceeded ${var.model_armor_p95_latency_threshold_ms} ms for 5 minutes."
  }

  depends_on = [google_logging_metric.gateway_model_armor_latency]
}

resource "google_monitoring_alert_policy" "idp_sync_scheduler_failure" {
  count        = var.enable_monitoring_alerts && !var.enable_idp_sync_job ? 1 : 0
  project      = var.project_id
  display_name = "AGY IdP Directory Sync Scheduler Failure (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "IdP sync HTTP scheduler non-2xx attempts > 0 in 15m"
    condition_threshold {
      filter          = "resource.type = \"cloud_scheduler_job\" AND resource.labels.job_id = \"agy-idp-directory-sync-${var.environment}\" AND metric.type = \"cloudscheduler.googleapis.com/job/attempt_count\" AND metric.labels.response_class != \"2xx\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "900s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Cloud Scheduler HTTP IdP sync job (`agy-idp-directory-sync-${var.environment}`, internal_vpc non-IAP mode) returned a non-2xx response. Verify Control Plane reachability and `OIDC_SERVICE_ACCOUNT_ROLES`."
  }
}

resource "google_monitoring_alert_policy" "idp_sync_scheduler_missing" {
  count        = var.enable_monitoring_alerts && !var.enable_idp_sync_job ? 1 : 0
  project      = var.project_id
  display_name = "AGY IdP Directory Sync Scheduler Missing (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "No successful IdP sync HTTP scheduler attempt for 1h"
    condition_absent {
      filter   = "resource.type = \"cloud_scheduler_job\" AND resource.labels.job_id = \"agy-idp-directory-sync-${var.environment}\" AND metric.type = \"cloudscheduler.googleapis.com/job/attempt_count\" AND metric.labels.response_class = \"2xx\""
      duration = "3600s"
      aggregations {
        alignment_period     = "900s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "No successful 2xx attempt from Cloud Scheduler `agy-idp-directory-sync-${var.environment}` (internal_vpc non-IAP mode) for 1 hour."
  }
}

resource "google_monitoring_alert_policy" "weekly_finops_digest_failure" {
  count        = var.enable_monitoring_alerts && var.enable_weekly_finops_digest ? 1 : 0
  project      = var.project_id
  display_name = "AGY Weekly FinOps Digest Failure (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Weekly FinOps digest failed execution > 0"
    condition_threshold {
      filter          = var.enable_idp_sync_job ? "resource.type = \"cloud_run_job\" AND resource.labels.job_name = \"agy-weekly-finops-digest-job-${var.environment}\" AND metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"failed\"" : "resource.type = \"cloud_scheduler_job\" AND resource.labels.job_id = \"agy-weekly-finops-digest-${var.environment}\" AND metric.type = \"cloudscheduler.googleapis.com/job/attempt_count\" AND metric.labels.response_class != \"2xx\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "1800s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "The weekly Executive FinOps Digest failed to execute or deliver. Inspect Cloud Run Job `agy-weekly-finops-digest-job-${var.environment}` (or Cloud Scheduler `agy-weekly-finops-digest-${var.environment}` in internal_vpc HTTP mode), webhook configuration, and `MFA_ENCRYPTION_KEY` access."
  }
}

# ------------------------------------------------------------------------------
# Cloud Monitoring Service Level Objectives (SLOs) & Fast-Burn Alert (OPS-15)
# ------------------------------------------------------------------------------
resource "google_monitoring_custom_service" "gateway" {
  count        = var.enable_monitoring_alerts && var.enable_monitoring_slos ? 1 : 0
  project      = var.project_id
  service_id   = "agy-gateway-${var.environment}"
  display_name = "AI Enterprise Gateway (${var.environment})"
}

resource "google_monitoring_custom_service" "control_plane" {
  count        = var.enable_monitoring_alerts && var.enable_monitoring_slos ? 1 : 0
  project      = var.project_id
  service_id   = "agy-control-plane-${var.environment}"
  display_name = "AI Enterprise Gateway Control Plane (${var.environment})"
}

resource "google_monitoring_slo" "gateway_availability" {
  count               = var.enable_monitoring_alerts && var.enable_monitoring_slos ? 1 : 0
  project             = var.project_id
  service             = google_monitoring_custom_service.gateway[0].service_id
  slo_id              = "agy-gateway-availability-${var.environment}"
  display_name        = "Gateway Availability (Non-5xx)"
  goal                = var.gateway_availability_slo_goal
  rolling_period_days = 28

  request_based_sli {
    good_total_ratio {
      bad_service_filter   = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_gateway_svc}\" AND metric.type=\"run.googleapis.com/request_count\" AND metric.labels.response_code_class=\"5xx\""
      total_service_filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_gateway_svc}\" AND metric.type=\"run.googleapis.com/request_count\""
    }
  }
}

resource "google_monitoring_slo" "gateway_latency" {
  count               = var.enable_monitoring_alerts && var.enable_monitoring_slos ? 1 : 0
  project             = var.project_id
  service             = google_monitoring_custom_service.gateway[0].service_id
  slo_id              = "agy-gateway-latency-${var.environment}"
  display_name        = "Gateway Request Duration (<= ${var.gateway_latency_slo_threshold_ms}ms)"
  goal                = var.gateway_latency_slo_goal
  rolling_period_days = 28

  request_based_sli {
    distribution_cut {
      distribution_filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_gateway_svc}\" AND metric.type=\"run.googleapis.com/request_latencies\""
      range {
        max = var.gateway_latency_slo_threshold_ms
      }
    }
  }
}

resource "google_monitoring_slo" "control_plane_availability" {
  count               = var.enable_monitoring_alerts && var.enable_monitoring_slos ? 1 : 0
  project             = var.project_id
  service             = google_monitoring_custom_service.control_plane[0].service_id
  slo_id              = "agy-control-plane-availability-${var.environment}"
  display_name        = "Control Plane Availability (Non-5xx)"
  goal                = var.control_plane_availability_slo_goal
  rolling_period_days = 28

  request_based_sli {
    good_total_ratio {
      bad_service_filter   = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_cp_svc}\" AND metric.type=\"run.googleapis.com/request_count\" AND metric.labels.response_code_class=\"5xx\""
      total_service_filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_cp_svc}\" AND metric.type=\"run.googleapis.com/request_count\""
    }
  }
}

resource "google_monitoring_alert_policy" "gateway_slo_burn_rate_high" {
  count        = var.enable_monitoring_alerts && var.enable_monitoring_slos ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Availability SLO Fast Burn Rate (${var.environment})"
  combiner     = "AND"
  enabled      = true

  conditions {
    display_name = "1h error budget burn rate > 14.4x"
    condition_threshold {
      filter          = "select_slo_burn_rate(\"${google_monitoring_slo.gateway_availability[0].name}\", \"3600s\")"
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 14.4
      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "5m error budget burn rate > 14.4x"
    condition_threshold {
      filter          = "select_slo_burn_rate(\"${google_monitoring_slo.gateway_availability[0].name}\", \"300s\")"
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 14.4
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels

  documentation {
    mime_type = "text/markdown"
    content   = "Gateway availability SLO (`${google_monitoring_slo.gateway_availability[0].slo_id}`) is burning 28-day error budget at > 14.4x across both 1h and 5m windows (~2% budget consumed per hour)."
  }
}

# ------------------------------------------------------------------------------
# Cloud Monitoring Dashboard-as-Code (OPS-15)
# ------------------------------------------------------------------------------
resource "google_monitoring_dashboard" "platform_overview" {
  count   = var.enable_monitoring_alerts ? 1 : 0
  project = var.project_id
  dashboard_json = jsonencode({
    displayName = "AI Enterprise Gateway — SRE Overview (${var.environment})"
    mosaicLayout = {
      columns = 12
      tiles = [
        {
          xPos   = 0
          yPos   = 0
          width  = 6
          height = 4
          widget = {
            title = "Gateway Request Rate by Status Class"
            xyChart = {
              dataSets = [{
                plotType = "LINE"
                timeSeriesQuery = {
                  timeSeriesFilter = {
                    filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_gateway_svc}\" AND metric.type=\"run.googleapis.com/request_count\""
                    aggregation = {
                      alignmentPeriod    = "60s"
                      perSeriesAligner   = "ALIGN_RATE"
                      crossSeriesReducer = "REDUCE_SUM"
                      groupByFields      = ["metric.label.response_code_class"]
                    }
                  }
                }
              }]
            }
          }
        },
        {
          xPos   = 6
          yPos   = 0
          width  = 6
          height = 4
          widget = {
            title = "Gateway Request Latency (p95 / p99 ms)"
            xyChart = {
              dataSets = [
                {
                  plotType       = "LINE"
                  legendTemplate = "p95"
                  timeSeriesQuery = {
                    timeSeriesFilter = {
                      filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_gateway_svc}\" AND metric.type=\"run.googleapis.com/request_latencies\""
                      aggregation = {
                        alignmentPeriod    = "60s"
                        perSeriesAligner   = "ALIGN_PERCENTILE_95"
                        crossSeriesReducer = "REDUCE_MAX"
                      }
                    }
                  }
                },
                {
                  plotType       = "LINE"
                  legendTemplate = "p99"
                  timeSeriesQuery = {
                    timeSeriesFilter = {
                      filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.effective_gateway_svc}\" AND metric.type=\"run.googleapis.com/request_latencies\""
                      aggregation = {
                        alignmentPeriod    = "60s"
                        perSeriesAligner   = "ALIGN_PERCENTILE_99"
                        crossSeriesReducer = "REDUCE_MAX"
                      }
                    }
                  }
                },
              ]
            }
          }
        },
        {
          xPos   = 0
          yPos   = 4
          width  = 6
          height = 4
          widget = {
            title = "Cloud SQL Connections & Utilization"
            xyChart = {
              dataSets = [{
                plotType = "LINE"
                timeSeriesQuery = {
                  timeSeriesFilter = {
                    filter = "resource.type=\"cloudsql_database\" AND resource.labels.database_id=\"${var.project_id}:${local.effective_sql_instance}\" AND metric.type=\"cloudsql.googleapis.com/database/postgresql/num_backends\""
                    aggregation = {
                      alignmentPeriod    = "60s"
                      perSeriesAligner   = "ALIGN_MEAN"
                      crossSeriesReducer = "REDUCE_SUM"
                    }
                  }
                }
              }]
            }
          }
        },
        {
          xPos   = 6
          yPos   = 4
          width  = 6
          height = 4
          widget = {
            title = "Memorystore Redis Memory Ratio"
            xyChart = {
              dataSets = [{
                plotType = "LINE"
                timeSeriesQuery = {
                  timeSeriesFilter = {
                    filter = "resource.type=\"redis_instance\" AND resource.labels.instance_id=\"projects/${var.project_id}/locations/${var.region}/instances/${local.effective_redis_instance}\" AND metric.type=\"redis.googleapis.com/stats/memory/usage_ratio\""
                    aggregation = {
                      alignmentPeriod    = "60s"
                      perSeriesAligner   = "ALIGN_MEAN"
                      crossSeriesReducer = "REDUCE_MAX"
                    }
                  }
                }
              }]
            }
          }
        },
      ]
    }
  })
}
