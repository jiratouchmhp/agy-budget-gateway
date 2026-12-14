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
    { name = "requested_model", type = "STRING", mode = "REQUIRED" },
    { name = "served_model", type = "STRING", mode = "REQUIRED" },
    { name = "budget_action", type = "STRING", mode = "REQUIRED", description = "ALLOW, DOWNGRADE, BLOCK" },
    { name = "triggered_scope", type = "STRING", mode = "NULLABLE", description = "user_daily, user_monthly, team, bu, org" },
    { name = "input_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "cached_input_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "output_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "thinking_tokens", type = "INTEGER", mode = "NULLABLE" },
    { name = "estimated_usd", type = "NUMERIC", mode = "NULLABLE" },
    { name = "latency_ms", type = "INTEGER", mode = "NULLABLE" },
    { name = "http_status", type = "INTEGER", mode = "NULLABLE" },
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

resource "google_pubsub_subscription" "budget_alerts_sub" {
  project                    = var.project_id
  name                       = "agy-budget-alerts-sub-${var.environment}"
  topic                      = google_pubsub_topic.budget_alerts.id
  ack_deadline_seconds       = 30
  message_retention_duration = "604800s" # 7 days

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.budget_alerts_dlq.id
    max_delivery_attempts = 5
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
