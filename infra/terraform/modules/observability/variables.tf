variable "project_id" {
  description = "Google Cloud project ID hosting BigQuery split-plane datasets and Pub/Sub budget alert topics."
  type        = string
}

variable "region" {
  description = "GCP region / BigQuery location matching the Cloud KMS CMEK key region."
  type        = string
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, prod)."
  type        = string
}

variable "gateway_sa_email" {
  description = "LiteLLM Gateway service account email granted WRITER access to both split-plane datasets."
  type        = string
}

variable "control_plane_sa_email" {
  description = "Control Plane service account email granted READER access to ag_finops and (when enable_console_soc_audit_viewer is true) ag_audit_prompts."
  type        = string
}

variable "finops_viewer_group_email" {
  description = "Optional IAM group email granted read access to the metadata-only FinOps dataset (zero prompt content)."
  type        = string
  default     = ""
}

variable "soc_audit_group_email" {
  description = "Optional IAM group email granted exclusive read access to the CMEK-encrypted SOC prompt audit dataset."
  type        = string
  default     = ""
}

variable "admin_user_email" {
  description = "Optional admin user email granted READER access to BigQuery datasets (useful in single-admin pilots without IAM groups)."
  type        = string
  default     = ""
}

variable "soc_audit_cmek_key_id" {
  description = "Cloud KMS crypto key ID encrypting the SOC prompt audit dataset (from modules/security)."
  type        = string
}

variable "prompt_audit_retention_days" {
  description = "Default partition expiration in days for Model Armor SDP-redacted SOC prompt audit records."
  type        = number
  default     = 90
}

variable "bq_deletion_protection" {
  description = "Protect BigQuery data tables (inference_usage_events, tool_usage_events, prompt_audit_events) from accidental deletion (recommended true for ha_prod)."
  type        = bool
  default     = false
}

variable "bq_finops_retention_days" {
  description = "Optional partition expiration in days for Plane A FinOps tables (inference_usage_events and tool_usage_events). Set 0 (default) for unlimited retention."
  type        = number
  default     = 0

  validation {
    condition     = var.bq_finops_retention_days >= 0
    error_message = "bq_finops_retention_days must be greater than or equal to 0."
  }
}

variable "bq_billing_export_table" {
  description = "Optional BigQuery Standard Cloud Billing Export table FQN (project.dataset.gcp_billing_export_v1_...). When non-empty, provisions the v_reconciliation_daily view."
  type        = string
  default     = ""

  validation {
    condition     = trimspace(var.bq_billing_export_table) == "" || can(regex("^[A-Za-z0-9_.:-]+\\.[A-Za-z0-9_]+\\.[A-Za-z0-9_$-]+$", trimspace(var.bq_billing_export_table)))
    error_message = "bq_billing_export_table must be empty or a valid BigQuery table FQN (<project>.<dataset>.<table>)."
  }
}

variable "bq_finops_dataset_id" {
  description = "BigQuery dataset ID for Plane A metadata-only FinOps tables and views (defaults to 'ag_finops' for backward compatibility)."
  type        = string
  default     = "ag_finops"

  validation {
    condition     = length(var.bq_finops_dataset_id) <= 1024 && can(regex("^[A-Za-z0-9_]+$", var.bq_finops_dataset_id))
    error_message = "bq_finops_dataset_id must contain only letters, digits, and underscores (1-1024 chars)."
  }
}

variable "bq_soc_audit_dataset_id" {
  description = "BigQuery dataset ID for Plane B CMEK-encrypted SOC prompt audit records (defaults to 'ag_audit_prompts' for backward compatibility)."
  type        = string
  default     = "ag_audit_prompts"

  validation {
    condition     = length(var.bq_soc_audit_dataset_id) <= 1024 && can(regex("^[A-Za-z0-9_]+$", var.bq_soc_audit_dataset_id))
    error_message = "bq_soc_audit_dataset_id must contain only letters, digits, and underscores (1-1024 chars)."
  }
}

variable "bq_require_partition_filter" {
  description = "When true, sets require_partition_filter = true on inference_usage_events, tool_usage_events, and prompt_audit_events so queries must filter on event_ts. Defaults to false because the 5 published FinOps/tool views transform or aggregate event_ts without an inner WHERE predicate; enable only when callers query base tables directly with event_ts filters."
  type        = bool
  default     = false
}

variable "finops_cmek_key_id" {
  description = "Optional Cloud KMS CryptoKey resource ID for CMEK encryption on the Plane A FinOps BigQuery dataset and tables."
  type        = string
  default     = ""
}

variable "pubsub_cmek_key_id" {
  description = "Optional Cloud KMS CryptoKey resource ID for CMEK encryption on the Pub/Sub budget_alerts and budget_alerts_dlq topics."
  type        = string
  default     = ""
}

variable "pubsub_allowed_persistence_regions" {
  description = "GCP regions allowed in Pub/Sub message_storage_policy (defaults to [var.region] for data residency)."
  type        = list(string)
  default     = null
  nullable    = true
}

variable "enable_bq_daily_quota" {
  description = "When true, sets a project-level BigQuery on-demand daily query scan quota override (QueryUsagePerDay) capped at bq_daily_query_quota_mib. Defaults to false (opt-in) so existing deployments or shared GCP projects are not affected unexpectedly; import any existing override and ensure a billing/quota project is configured before enabling."
  type        = bool
  default     = false
}

variable "bq_daily_query_quota_mib" {
  description = "Project-level daily BigQuery on-demand query scan quota in MiB when enable_bq_daily_quota is true (default 10485760 MiB = 10 TiB/day; Google Cloud default is 200 TiB/day)."
  type        = number
  default     = 10485760

  validation {
    condition     = var.bq_daily_query_quota_mib >= 1024 && floor(var.bq_daily_query_quota_mib) == var.bq_daily_query_quota_mib
    error_message = "bq_daily_query_quota_mib must be a whole number of at least 1024 MiB (1 GiB/day)."
  }
}

variable "bq_daily_scanned_alert_mib" {
  description = "Optional 24-hour Cloud Monitoring alert threshold in MiB for bigquery.googleapis.com/query/scanned_bytes_billed (0 defaults to 80% of bq_daily_query_quota_mib)."
  type        = number
  default     = 0

  validation {
    condition     = var.bq_daily_scanned_alert_mib >= 0 && floor(var.bq_daily_scanned_alert_mib) == var.bq_daily_scanned_alert_mib
    error_message = "bq_daily_scanned_alert_mib must be a non-negative whole number."
  }
}

variable "gateway_p99_latency_threshold_ms" {
  description = "Cloud Monitoring alert threshold in milliseconds for Gateway Cloud Run p99 request latency (covers full SSE streaming request duration, not TTFB; defaults to 60000 ms to avoid false-paging long agentic streams)."
  type        = number
  default     = 60000

  validation {
    condition     = var.gateway_p99_latency_threshold_ms >= 1000
    error_message = "gateway_p99_latency_threshold_ms must be at least 1000 ms."
  }
}

variable "enable_console_soc_audit_viewer" {
  description = "When true, grants control_plane_sa BigQuery READER access on ag_audit_prompts so org_admin/bu_admin users can view live Model Armor redacted SOC logs in the Console."
  type        = bool
  default     = true
}

variable "enable_monitoring_alerts" {
  description = "When true, creates production Cloud Monitoring SRE alert policies (and the Gateway 429 overload log-based metric) for Gateway and Control Plane 5xx ratio/count, Gateway 429 overload, dropped BigQuery usage rows, Model Armor quota and blocked requests, latency, BigQuery daily scan volume, Redis memory, Cloud SQL CPU/disk, Pub/Sub DLQ backlog, and IdP Sync / scheduled checks failures or missed runs."
  type        = bool
  default     = true
}

variable "alert_notification_email" {
  description = "Optional email recipient for Cloud Monitoring SRE alert notifications (defaults to admin_user_email when empty)."
  type        = string
  default     = ""
}

variable "gateway_service_name" {
  description = "Cloud Run Gateway service name monitored by Gateway 5xx alert policy."
  type        = string
  default     = ""
}

variable "control_plane_service_name" {
  description = "Cloud Run Control Plane service name monitored by Control Plane 5xx alert policy."
  type        = string
  default     = ""
}

variable "idp_sync_job_name" {
  description = "Cloud Run IdP directory sync job name monitored by IdP Sync Job failure alert policy."
  type        = string
  default     = ""
}

variable "enable_idp_sync_job" {
  description = "When true (together with enable_monitoring_alerts), creates Cloud Monitoring alert policies for IdP directory sync job failures and missed runs. Should match whether the IdP directory sync Cloud Run job is deployed."
  type        = bool
  default     = true
}

variable "alert_webhook_channel_url" {
  description = "Optional HTTPS webhook URL for Cloud Monitoring SRE alert notifications."
  type        = string
  default     = ""
  sensitive   = true
}

variable "redis_instance_name" {
  description = "Optional Memorystore Redis instance name override (defaults to agy-budget-redis-<environment>)."
  type        = string
  default     = ""
}

variable "cloud_sql_instance_name" {
  description = "Optional Cloud SQL PostgreSQL instance name override (defaults to agy-budget-pg-<environment>)."
  type        = string
  default     = ""
}

variable "alert_push_base_url" {
  description = "Cloud Run address of the Gateway that Pub/Sub delivers budget alerts to. Must be the run.app address: Pub/Sub cannot reach a service with internal ingress through a custom domain."
  type        = string
}

variable "alert_push_sa_email" {
  description = "Service account Pub/Sub signs in with when it delivers budget alerts (from modules/security)."
  type        = string
}

variable "maintenance_job_name" {
  description = "Cloud Run job that runs the hourly checks, watched by the job failure alert policy (from modules/cloud_run)."
  type        = string
}

variable "alert_notification_channel_ids" {
  description = "Optional list of existing Cloud Monitoring notification channel IDs (e.g. projects/<proj>/notificationChannels/<id>) to attach alongside or instead of inline email/webhook channels."
  type        = list(string)
  default     = []
}

variable "alert_webhook_use_auth_token" {
  description = "When true together with alert_webhook_channel_url, attaches ephemeral alert_webhook_auth_token via write-only sensitive_labels.auth_token_wo."
  type        = bool
  default     = false
}

variable "alert_webhook_auth_token" {
  description = "Optional ephemeral bearer/auth token for the Cloud Monitoring webhook notification channel (never written to state)."
  type        = string
  default     = null
  nullable    = true
  sensitive   = true
  ephemeral   = true
}

variable "alert_webhook_auth_token_wo_version" {
  description = "Version tracker paired with sensitive_labels.auth_token_wo on the webhook notification channel."
  type        = number
  default     = 1
}

variable "cloud_sql_max_connections" {
  description = "Configured PostgreSQL max_connections used to compute the 80% connection saturation alert threshold."
  type        = number
  default     = 600
}

variable "enable_sql_dr_replica" {
  description = "When true, enables the Cloud SQL DR replica lag alert policy."
  type        = bool
  default     = false
}

variable "cloud_sql_dr_instance_name" {
  description = "Optional Cloud SQL DR replica instance name override (defaults to agy-budget-pg-dr-<environment>)."
  type        = string
  default     = ""
}

variable "sql_dr_replica_lag_threshold_sec" {
  description = "Alert threshold in seconds for Cloud SQL DR replica lag (default 300s)."
  type        = number
  default     = 300
}

variable "redis_connected_clients_threshold" {
  description = "Alert threshold for Memorystore Redis connected clients (default 5000)."
  type        = number
  default     = 5000
}

variable "gateway_max_instances" {
  description = "Configured Gateway max_instance_count used to compute the 85% saturation alert threshold."
  type        = number
  default     = 20
}

variable "control_plane_max_instances" {
  description = "Configured Control Plane max_instance_count used to compute the 85% saturation alert threshold."
  type        = number
  default     = 5
}

variable "model_armor_p95_latency_threshold_ms" {
  description = "Alert threshold in milliseconds for inline Model Armor p95 sanitization latency (default 5000ms)."
  type        = number
  default     = 5000
}

variable "enable_weekly_finops_digest" {
  description = "When true, enables the weekly FinOps digest failure alert policy."
  type        = bool
  default     = false
}

variable "enable_monitoring_slos" {
  description = "When true (together with enable_monitoring_alerts), provisions Cloud Monitoring custom services, availability/latency SLOs, and multi-window burn-rate alerts."
  type        = bool
  default     = true
}

variable "gateway_availability_slo_goal" {
  description = "28-day rolling availability SLO goal (fraction of non-5xx requests) for the Gateway."
  type        = number
  default     = 0.999
}

variable "gateway_latency_slo_goal" {
  description = "28-day rolling latency SLO goal for the Gateway."
  type        = number
  default     = 0.95
}

variable "gateway_latency_slo_threshold_ms" {
  description = "Latency cut threshold in milliseconds for the Gateway latency SLO."
  type        = number
  default     = 30000
}

variable "control_plane_availability_slo_goal" {
  description = "28-day rolling availability SLO goal (fraction of non-5xx requests) for the Control Plane."
  type        = number
  default     = 0.999
}
