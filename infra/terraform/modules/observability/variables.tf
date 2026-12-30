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
  description = "Default table and partition expiration in days for Model Armor SDP-redacted SOC prompt audit records."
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
  description = "Optional BigQuery Standard Cloud Billing Export table FQN (project.dataset.gcp_billing_export_v1_...). When non-empty, provisions the ag_finops.v_reconciliation_daily view."
  type        = string
  default     = ""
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

variable "alert_push_token" {
  description = "Extra token added to the delivery address when Cloud Run checks the caller itself (from modules/cloud_run). Empty otherwise."
  type        = string
  default     = ""
  sensitive   = true
}

variable "maintenance_job_name" {
  description = "Cloud Run job that runs the hourly checks, watched by the job failure alert policy (from modules/cloud_run)."
  type        = string
}
