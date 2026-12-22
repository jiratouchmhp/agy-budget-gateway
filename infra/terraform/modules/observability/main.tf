terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 6.0.0"
    }
  }
}

# ------------------------------------------------------------------------------
# Split-Plane BigQuery Datasets (FinOps Metadata vs. CMEK SOC Prompt Audit)
# ------------------------------------------------------------------------------
# Plane A: Metadata-Only FinOps & Hierarchical Chargeback (ZERO prompts or code)
resource "google_bigquery_dataset" "ag_finops" {
  project       = var.project_id
  dataset_id    = "ag_finops"
  friendly_name = "Antigravity FinOps & Hierarchical Cost Attribution (Metadata Only)"
  location      = var.region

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
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_finops.dataset_id
  table_id            = "inference_usage_events"
  friendly_name       = "Antigravity FinOps Inference Usage Events (Metadata Only)"
  deletion_protection = false

  time_partitioning {
    type  = "DAY"
    field = "event_ts"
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
  ])
}

resource "google_bigquery_table" "tool_usage_events" {
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_finops.dataset_id
  table_id            = "tool_usage_events"
  friendly_name       = "Antigravity Tool & Agentic Usage Events (Metadata Only — Layer 1 Wire + Layer 2 Client OTLP)"
  deletion_protection = false

  time_partitioning {
    type  = "DAY"
    field = "event_ts"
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

# Plane B: CMEK-Encrypted, Model Armor SDP-Redacted Prompt Audit (Strict SOC IAM Only)
resource "google_bigquery_dataset" "ag_audit_prompts" {
  project                     = var.project_id
  dataset_id                  = "ag_audit_prompts"
  friendly_name               = "Antigravity Redacted Prompt & Response Audit (SOC Only)"
  location                    = var.region
  default_table_expiration_ms = var.prompt_audit_retention_days * 86400 * 1000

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
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.ag_audit_prompts.dataset_id
  table_id            = "prompt_audit_events"
  friendly_name       = "Antigravity Redacted Prompt & Response Audit Events (SOC Only)"
  deletion_protection = false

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
  ])
}

# ------------------------------------------------------------------------------
# Pub/Sub Budget Alerting Topic & Dead-Letter Queue (70% / 85% / 90% / 100%)
# ------------------------------------------------------------------------------
resource "google_project_service_identity" "pubsub_sa" {
  provider = google-beta
  project  = var.project_id
  service  = "pubsub.googleapis.com"
}

resource "google_pubsub_topic" "budget_alerts" {
  project = var.project_id
  name    = "agy-budget-alerts-${var.environment}"
}

resource "google_pubsub_topic_iam_member" "gateway_budget_alerts_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.budget_alerts.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${var.gateway_sa_email}"
}

resource "google_pubsub_topic_iam_member" "control_plane_budget_alerts_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.budget_alerts.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${var.control_plane_sa_email}"
}

resource "google_pubsub_topic" "budget_alerts_dlq" {
  project = var.project_id
  name    = "agy-budget-alerts-dlq-${var.environment}"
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

  push_config {
    push_endpoint = "${var.alert_push_base_url}/agy-broker/internal/alerts${nonsensitive(var.alert_push_token != "") ? "?token=${var.alert_push_token}" : ""}"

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
# Cloud Monitoring SRE Alert Policies (Gateway 5xx/p99, Control Plane 5xx, Redis, Cloud SQL, DLQ, IdP Sync, Scheduled Checks)
# ------------------------------------------------------------------------------
locals {
  effective_alert_email    = trimspace(var.alert_notification_email != "" ? var.alert_notification_email : var.admin_user_email)
  effective_alert_webhook  = trimspace(var.alert_webhook_channel_url)
  effective_gateway_svc    = var.gateway_service_name != "" ? var.gateway_service_name : "agy-litellm-gateway-${var.environment}"
  effective_cp_svc         = var.control_plane_service_name != "" ? var.control_plane_service_name : "agy-control-plane-${var.environment}"
  effective_idp_sync_job   = var.idp_sync_job_name != "" ? var.idp_sync_job_name : "agy-idp-directory-sync-job-${var.environment}"
  effective_redis_instance = var.redis_instance_name != "" ? var.redis_instance_name : "agy-budget-redis-${var.environment}"
  effective_sql_instance   = var.cloud_sql_instance_name != "" ? var.cloud_sql_instance_name : "agy-budget-pg-${var.environment}"
  monitoring_channels = concat(
    var.enable_monitoring_alerts && local.effective_alert_email != "" ? [google_monitoring_notification_channel.ops_email[0].id] : [],
    var.enable_monitoring_alerts && local.effective_alert_webhook != "" ? [google_monitoring_notification_channel.webhook[0].id] : [],
  )
}

resource "google_monitoring_notification_channel" "ops_email" {
  count        = var.enable_monitoring_alerts && local.effective_alert_email != "" ? 1 : 0
  project      = var.project_id
  display_name = "Antigravity Platform Ops (${var.environment})"
  type         = "email"
  labels = {
    email_address = local.effective_alert_email
  }
}

resource "google_monitoring_notification_channel" "webhook" {
  count        = var.enable_monitoring_alerts && local.effective_alert_webhook != "" ? 1 : 0
  project      = var.project_id
  display_name = "Antigravity Platform Ops Webhook (${var.environment})"
  type         = "webhook_tokenauth"
  labels = {
    url = local.effective_alert_webhook
  }
}

resource "google_monitoring_alert_policy" "gateway_5xx_spike" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway HTTP 5xx / Fail-Closed Spike (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway 5xx count > 3 in 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 3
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
    content   = "LiteLLM Enterprise Gateway (`${local.effective_gateway_svc}`) returned more than 3 HTTP 5xx responses within 5 minutes. Inspect **Gateway → System Health**, Redis Memorystore connectivity (`BUDGET_FAIL_OPEN=false`), and Cloud Logging filtered by `severity>=ERROR`."
  }
}

resource "google_monitoring_alert_policy" "control_plane_5xx_spike" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Control Plane HTTP 5xx Spike (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Control Plane 5xx count > 3 in 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_cp_svc}\" AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 3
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
    content   = "Antigravity Control Plane (`${local.effective_cp_svc}`) returned more than 3 HTTP 5xx responses within 5 minutes. Check Cloud SQL PostgreSQL connectivity, Redis TLS auth, and Control Plane structured Cloud Logs."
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
  count        = var.enable_monitoring_alerts ? 1 : 0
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
    content   = "Cloud SQL PostgreSQL instance (`${local.effective_sql_instance}`) exceeded 85% disk utilization for 5 minutes. Verify storage auto-increase, WAL retention, and audit log table growth."
  }
}

resource "google_monitoring_alert_policy" "gateway_p99_latency_high" {
  count        = var.enable_monitoring_alerts ? 1 : 0
  project      = var.project_id
  display_name = "AGY Gateway Cloud Run p99 Latency High (${var.environment})"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "Gateway request p99 latency > 15s for 5m"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.effective_gateway_svc}\" AND metric.type = \"run.googleapis.com/request_latencies\""
      duration        = "300s"
      comparison      = "COMPARISON_GT"
      threshold_value = 15000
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
    content   = "LiteLLM Enterprise Gateway (`${local.effective_gateway_svc}`) Cloud Run p99 request latency exceeded 15,000 ms for 5 minutes. Check upstream Vertex AI / model provider latency, Model Armor inspection latency, and Redis round-trip times in Cloud Trace."
  }
}
