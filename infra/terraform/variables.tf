# ------------------------------------------------------------------------------
# Core Project & Environment
# ------------------------------------------------------------------------------
variable "project_id" {
  description = "Target Google Cloud project ID hosting the Antigravity Enterprise Gateway and Control Plane."
  type        = string
}

variable "region" {
  description = "Primary GCP region (must support Cloud Run, Model Armor, Memorystore, Cloud SQL, and Cloud Scheduler)."
  type        = string
  default     = "us-central1"
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, prod)."
  type        = string
  default     = "prod"
}

variable "deployment_profile" {
  description = "Deployment sizing profile ('ha_prod' default or 'pilot'). Controls safe defaults for cloud_run_deletion_protection, enable_model_garden_management, gateway_otel_traces_sampler, and stateful self-signed CA prohibition."
  type        = string
  default     = "ha_prod"

  validation {
    condition     = contains(["pilot", "ha_prod"], var.deployment_profile)
    error_message = "deployment_profile must be either 'pilot' or 'ha_prod'."
  }
}

variable "access_mode" {
  description = "Deployment access profile: 'multi_device' (default: public HTTPS Cloud Run Gateway with invoker_iam_disabled = true + Cloud Run Control Plane with optional opt-in IAP; zero VM/ALB) or 'internal_vpc' (INGRESS_TRAFFIC_INTERNAL_ONLY + Regional Internal HTTPS ALB + Private Cloud DNS)."
  type        = string
  default     = "multi_device"

  validation {
    condition     = contains(["multi_device", "internal_vpc"], var.access_mode)
    error_message = "access_mode must be either 'multi_device' or 'internal_vpc'."
  }
}

variable "enable_internal_alb" {
  description = "Optional override to provision the Regional Internal HTTPS ALB, proxy-only subnet, internal SSL certificate, and Private Cloud DNS. Defaults to true when access_mode is 'internal_vpc' and false when 'multi_device'."
  type        = bool
  default     = null
  nullable    = true
}

variable "enable_control_plane_iap" {
  description = "Opt-in toggle to enable Cloud Run built-in Identity-Aware Proxy (IAP) on the Control Plane Admin Console for Google-Workspace-native deployments (defaults to false for Platform-Auth-First onboarding; set true with auth_mode = 'gcp_identity' and iap_access_members to enable IAP)."
  type        = bool
  default     = false
  nullable    = true
}

variable "auth_mode" {
  description = "Control Plane authentication mode: 'local_pilot' (default Platform-Auth-First DB-managed 3-stage lifecycle: Day-0 local auth with forced password rotation -> Hybrid OIDC/SAML -> IdP-Only; 'self_serve' accepted as backwards-compatible alias), 'oidc_sso' (Day-0 OIDC Authorization Code + PKCE SSO for Entra ID / Okta / Google OAuth), or 'gcp_identity' (Google Cloud Identity / Workspace SSO with opt-in Cloud Run IAP)."
  type        = string
  default     = "local_pilot"

  validation {
    condition     = contains(["gcp_identity", "oidc_sso", "local_pilot", "self_serve"], var.auth_mode)
    error_message = "auth_mode must be 'gcp_identity', 'oidc_sso', 'local_pilot', or 'self_serve'."
  }
}

variable "bootstrap_skip_wizard" {
  description = "When true, passes BOOTSTRAP_SKIP_WIZARD=true so Day-0 bootstrap marks onboarding complete immediately and admins land directly in the Admin Console."
  type        = bool
  default     = false
}

variable "allow_bootstrap_recovery" {
  description = "SRE break-glass emergency flag passed as ALLOW_BOOTSTRAP_RECOVERY. Keep false during normal operations; set true temporarily during an IdP outage to reveal /login?breakglass=1 for active org_admin break-glass accounts (requires TOTP MFA if enrolled and emits a high-severity audit alert)."
  type        = bool
  default     = false
}

variable "gcp_directory_customer_id" {
  description = "Google Workspace / Cloud Identity directory customer ID (e.g., C0xxxxxxx) for live Cloud Identity Groups API sync."
  type        = string
  default     = ""
}

variable "seed_mode" {
  description = "Initial database seeding mode: 'bootstrap' (production default: zero mock spend/users, loads starter-bootstrap config), 'demo' (synthetic evaluation data), or 'none'."
  type        = string
  default     = "bootstrap"

  validation {
    condition     = contains(["bootstrap", "demo", "none"], var.seed_mode)
    error_message = "seed_mode must be 'bootstrap', 'demo', or 'none'."
  }
}

variable "bootstrap_config_file" {
  description = "Path to declarative Day-1 starter bootstrap JSON file (relative to infra/terraform or absolute). Ignored if bootstrap_config_json is set or empty."
  type        = string
  default     = "../../config/starter-bootstrap.json"
}

variable "bootstrap_config_json" {
  description = "Optional raw JSON string override for the Day-1 starter bootstrap configuration (takes precedence over bootstrap_config_file when non-empty)."
  type        = string
  default     = ""
}

variable "enable_console_soc_audit_viewer" {
  description = "When true, grants control_plane_sa BigQuery READER access on ag_audit_prompts and Cloud KMS cryptoKeyDecrypter on the SOC CMEK key so org_admin/bu_admin users can inspect live Model Armor redacted SOC logs in the Admin Console. Set false for strict air-gapped SOC deployments."
  type        = bool
  default     = true
}

variable "bq_billing_export_table" {
  description = "Optional BigQuery Standard Cloud Billing Export table FQN (project.dataset.gcp_billing_export_v1_...) for real Cloud Billing reconciliation in the Overview dashboard."
  type        = string
  default     = ""

  validation {
    condition     = trimspace(var.bq_billing_export_table) == "" || can(regex("^[A-Za-z0-9_.:-]+\\.[A-Za-z0-9_]+\\.[A-Za-z0-9_$-]+$", trimspace(var.bq_billing_export_table)))
    error_message = "bq_billing_export_table must be empty or a valid BigQuery table FQN (<project>.<dataset>.<table>)."
  }
}

variable "bq_agy_vertex_direct_table" {
  description = "Optional Source 3A (Consumption PAYG): Vertex AI Request-Response BigQuery logging table FQN (project.dataset.table) for direct Cloud Identity / BYOID WIF Antigravity usage. Gateway SA callers are excluded automatically."
  type        = string
  default     = ""
}

variable "bq_agy_vertex_audit_table" {
  description = "Optional Source 3B (Consumption PAYG): Vertex AI Data Access Cloud Audit Log BigQuery sink FQN (aiplatform.googleapis.com) for direct Cloud Identity / WIF principal attribution when Request-Response logging is not enabled."
  type        = string
  default     = ""
}

variable "self_serve_allowed_domains" {
  description = "Optional list of email domains permitted to self-register when auth_mode is 'local_pilot' or 'self_serve' (e.g., [\"corp.com\", \"partner.org\"]). Empty allows any domain."
  type        = list(string)
  default     = []
}

variable "self_serve_require_invite_code" {
  description = "When true in 'local_pilot' or 'self_serve' auth_mode, mounts Secret Manager secret agy-self-serve-invite-code-<env> as SELF_SERVE_INVITE_CODE on the Control Plane to gate self-registration."
  type        = bool
  default     = false
}

variable "iap_access_members" {
  description = "IAM principals granted roles/iap.httpsResourceAccessor on the Cloud Run Control Plane when IAP is enabled (e.g., [\"user:admin@corp.com\", \"domain:corp.com\"]). Never include 'allUsers' or 'allAuthenticatedUsers'."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for m in var.iap_access_members : !contains(["allUsers", "allAuthenticatedUsers"], trimspace(m))
    ])
    error_message = "iap_access_members must never include 'allUsers' or 'allAuthenticatedUsers'."
  }
}

# ------------------------------------------------------------------------------
# Networking & Internal HTTPS ALB
# ------------------------------------------------------------------------------
variable "vpc_cidr" {
  description = "Primary IPv4 CIDR block for the private gateway subnet."
  type        = string
  default     = "10.42.0.0/20"
}

variable "proxy_only_subnet_cidr" {
  description = "IPv4 CIDR block reserved for the Regional Internal HTTPS ALB Envoy proxy-only subnet (/23 or larger)."
  type        = string
  default     = "10.42.240.0/23"
}

variable "internal_alb_ssl_certificate_id" {
  description = "Optional self-link of a regional Compute Engine SSL certificate for the Internal HTTPS ALB. Leave blank on Day 1, then attach your corp PKI cert (or set create_self_signed_internal_cert = true)."
  type        = string
  default     = ""
}

variable "create_self_signed_internal_cert" {
  description = "When true and internal_alb_ssl_certificate_id is empty, creates an internal Root CA, Regional SSL certificate, and Private Cloud DNS zone for internal_dns_domain."
  type        = bool
  default     = false
}

variable "internal_dns_domain" {
  description = "Private DNS zone domain used for internal_vpc default hostnames (agy-gateway.<domain>, ai-portal.<domain>) and optional Private Cloud DNS zone when create_self_signed_internal_cert = true."
  type        = string
  default     = "corp.internal"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", trimsuffix(trimspace(var.internal_dns_domain), ".")))
    error_message = "internal_dns_domain must be a valid DNS domain name (e.g., 'corp.internal' or 'ai.company.internal')."
  }
}

# ------------------------------------------------------------------------------
# Data Layer Sizing
# ------------------------------------------------------------------------------
variable "pg_tier" {
  description = "Cloud SQL PostgreSQL 16 machine tier."
  type        = string
  default     = "db-custom-4-15360"
}

variable "pg_availability_type" {
  description = "Cloud SQL PostgreSQL availability type ('REGIONAL' for prod HA or 'ZONAL' for cost-optimized pilots)."
  type        = string
  default     = "REGIONAL"

  validation {
    condition     = contains(["REGIONAL", "ZONAL"], var.pg_availability_type)
    error_message = "pg_availability_type must be either 'REGIONAL' or 'ZONAL'."
  }
}

variable "pg_user" {
  description = "PostgreSQL application database username provisioned in Cloud SQL and passed to Cloud Run services."
  type        = string
  default     = "agy"
}

variable "manage_pg_user_password" {
  description = "When true (default), writes pg_password to google_sql_user.agy_app via write-only password_wo / password_wo_version. Set false during destroy or when rotating strictly out-of-band / via Cloud SQL IAM auth."
  type        = bool
  default     = true
}

variable "pg_password" {
  description = "Ephemeral PostgreSQL password for pg_user, supplied at runtime via TF_VAR_pg_password (deploy.sh reads it from Secret Manager agy-pg-password-<env> into memory). Never written to Terraform state or plan files."
  type        = string
  default     = null
  nullable    = true
  sensitive   = true
  ephemeral   = true

  validation {
    condition     = !var.manage_pg_user_password || (var.pg_password != null ? length(trimspace(var.pg_password)) > 0 : false)
    error_message = "pg_password must be supplied (e.g. via TF_VAR_pg_password from Secret Manager) when manage_pg_user_password is true."
  }
}

variable "pg_password_wo_version" {
  description = "Monotonic integer version paired with password_wo on google_sql_user.agy_app. Increment when rotating the PostgreSQL password via Terraform."
  type        = number
  default     = 1

  validation {
    condition     = var.pg_password_wo_version >= 1 && floor(var.pg_password_wo_version) == var.pg_password_wo_version
    error_message = "pg_password_wo_version must be a whole number >= 1."
  }
}

variable "pg_deletion_protection" {
  description = "Protect the Cloud SQL PostgreSQL instance from accidental deletion (set false only for temporary pilots)."
  type        = bool
  default     = true
}

variable "redis_tier" {
  description = "Memorystore for Redis service tier ('STANDARD_HA' for prod HA or 'BASIC' for cost-optimized pilots)."
  type        = string
  default     = "STANDARD_HA"

  validation {
    condition     = contains(["STANDARD_HA", "BASIC"], var.redis_tier)
    error_message = "redis_tier must be either 'STANDARD_HA' or 'BASIC'."
  }
}

variable "redis_memory_size_gb" {
  description = "Memorystore for Redis 7.2 capacity in GiB."
  type        = number
  default     = 4
}

variable "sql_backup_retained_count" {
  description = "Number of automated Cloud SQL PostgreSQL backups to retain."
  type        = number
  default     = 14

  validation {
    condition     = var.sql_backup_retained_count >= 1 && var.sql_backup_retained_count <= 365
    error_message = "sql_backup_retained_count must be between 1 and 365."
  }
}

variable "sql_transaction_log_retention_days" {
  description = "Number of days of Cloud SQL PostgreSQL transaction logs retained for Point-in-Time Recovery (1-7 days on Enterprise edition)."
  type        = number
  default     = 7

  validation {
    condition     = var.sql_transaction_log_retention_days >= 1 && var.sql_transaction_log_retention_days <= 7
    error_message = "sql_transaction_log_retention_days must be between 1 and 7 for Cloud SQL Enterprise edition."
  }
}

variable "sql_enable_query_insights" {
  description = "Enable Cloud SQL Query Insights for SQL latency diagnostics and observability."
  type        = bool
  default     = true
}

variable "sql_disk_autoresize_limit_gb" {
  description = "Maximum Cloud SQL storage auto-resize cap in GiB (0 disables the cap; default 250 GiB prevents runaway disk costs)."
  type        = number
  default     = 250

  validation {
    condition     = var.sql_disk_autoresize_limit_gb >= 0
    error_message = "sql_disk_autoresize_limit_gb must be greater than or equal to 0."
  }
}

variable "cloud_sql_max_connections" {
  description = "Explicit PostgreSQL max_connections database flag applied to Cloud SQL (and the optional DR replica). Defaults to 600 for ha_prod to cover serving pools * rolling surge headroom + active Cloud Run jobs + reserved connections (deploy.sh sets 450 for pilot). Changing this flag restarts Cloud SQL briefly."
  type        = number
  default     = 600

  validation {
    condition     = var.cloud_sql_max_connections >= 14 && var.cloud_sql_max_connections <= 262142 && floor(var.cloud_sql_max_connections) == var.cloud_sql_max_connections
    error_message = "cloud_sql_max_connections must be a whole number between 14 and 262142."
  }
}

variable "cloud_sql_rolling_surge_factor" {
  description = "Rolling-deploy surge multiplier applied to steady-state Gateway + Control Plane pools in the cloud_sql_connection_budget precondition (default 1.25 = 25% headroom)."
  type        = number
  default     = 1.25

  validation {
    condition     = var.cloud_sql_rolling_surge_factor >= 1.0 && var.cloud_sql_rolling_surge_factor <= 2.5
    error_message = "cloud_sql_rolling_surge_factor must be between 1.0 and 2.5."
  }
}

variable "sql_encryption_key_name" {
  description = "Optional Cloud KMS CryptoKey resource ID for Cloud SQL CMEK encryption at rest (leave empty for Google-managed encryption)."
  type        = string
  default     = ""
}

variable "enable_sql_dr_replica" {
  description = "When true and sql_dr_replica_region is non-empty, provisions a cross-region Cloud SQL PostgreSQL DR read/failover replica."
  type        = bool
  default     = false
}

variable "sql_dr_replica_region" {
  description = "Optional secondary GCP region for the cross-region Cloud SQL PostgreSQL DR replica (e.g., us-east1)."
  type        = string
  default     = ""
}

variable "redis_enable_rdb_persistence" {
  description = "When true, enables Memorystore for Redis RDB snapshots every 12 hours (defaults to false for zero disruption on existing BASIC instances; recommended true for STANDARD_HA production)."
  type        = bool
  default     = false
}

variable "redis_customer_managed_key" {
  description = "Optional Cloud KMS CryptoKey resource ID for Memorystore for Redis CMEK encryption at rest (leave empty for Google-managed encryption)."
  type        = string
  default     = ""
}

# ------------------------------------------------------------------------------
# Container Images & Public Internal Hostnames
# ------------------------------------------------------------------------------
variable "gateway_image" {
  description = "Artifact Registry image URI for the pinned LiteLLM OSS Gateway container (>= v1.111.0, nonroot)."
  type        = string
}

variable "control_plane_image" {
  description = "Artifact Registry image URI for the unified Control Plane API + compiled React Admin UI container."
  type        = string
}

variable "eval_runner_image" {
  description = "Artifact Registry image URI of the evaluation runner (built from eval-runner/). Leave empty to deploy without it; model evaluations then cannot be started. Needs access_mode = 'multi_device' without enable_gateway_mtls."
  type        = string
  default     = ""
}

variable "gateway_public_url" {
  description = "HTTPS URL for the Antigravity Gateway (used in generated MDM snippets and Developer Portal). Leave empty to auto-resolve the deterministic Cloud Run v2 HTTPS URL in 'multi_device' mode or 'https://agy-gateway.corp.internal' in 'internal_vpc' mode."
  type        = string
  default     = ""
}

variable "control_plane_public_url" {
  description = "HTTPS URL for the Admin Console & Top-Up Portal (linked in HTTP 429 budget errors). Leave empty to auto-resolve the deterministic Cloud Run v2 HTTPS URL in 'multi_device' mode or 'https://ai-portal.<internal_dns_domain>' in 'internal_vpc' mode."
  type        = string
  default     = ""
}

variable "client_release_base_url" {
  description = "Optional HTTPS base URL for externally hosted agy-connect installer & VSIX releases (mounted as CLIENT_RELEASE_BASE_URL on Control Plane)."
  type        = string
  default     = ""

  validation {
    condition     = var.client_release_base_url == "" || startswith(var.client_release_base_url, "https://")
    error_message = "client_release_base_url must be empty or start with 'https://'."
  }
}

variable "client_extension_publisher_id" {
  description = "Optional IDE extension publisher ID mounted as CLIENT_EXTENSION_PUBLISHER_ID on Control Plane (e.g., 'acme-ai.agy-connect'). Leave empty to retain default backward-compatible publisher ID."
  type        = string
  default     = ""

  validation {
    condition     = var.client_extension_publisher_id == "" || can(regex("^[A-Za-z0-9][A-Za-z0-9-]{0,39}\\.[A-Za-z0-9][A-Za-z0-9-]{0,63}$", var.client_extension_publisher_id))
    error_message = "client_extension_publisher_id must be empty or match '<publisher>.<extension>' (e.g., 'acme-ai.agy-connect')."
  }
}

variable "trusted_proxy_hops" {
  description = "Number of trusted reverse-proxy hops appending to X-Forwarded-For on the Control Plane (default 1 for Cloud Run GFE; set 2 behind an additional HTTPS ALB)."
  type        = number
  default     = 1

  validation {
    condition     = var.trusted_proxy_hops >= 1 && var.trusted_proxy_hops <= 10
    error_message = "trusted_proxy_hops must be between 1 and 10."
  }
}

# ------------------------------------------------------------------------------
# Cloud Run Scaling, Resources & Gateway Workers
# ------------------------------------------------------------------------------
variable "gateway_min_instances" {
  description = "Minimum warm Cloud Run instance count for the LiteLLM Enterprise Gateway. Defaults to 2 for ha_prod redundancy (deploy.sh and terraform.tfvars.example set 1 for pilot; each extra warm 4 vCPU / 8 GiB Gateway instance adds roughly 220 to 300 USD/month)."
  type        = number
  default     = 2

  validation {
    condition     = var.gateway_min_instances >= 0
    error_message = "gateway_min_instances must be greater than or equal to 0."
  }
}

variable "gateway_max_instances" {
  description = "Maximum Cloud Run instance count for the LiteLLM Enterprise Gateway."
  type        = number
  default     = 20

  validation {
    condition     = var.gateway_max_instances >= 1
    error_message = "gateway_max_instances must be at least 1."
  }
}

variable "gateway_max_concurrency" {
  description = "Maximum concurrent requests per Cloud Run Gateway instance."
  type        = number
  default     = 80

  validation {
    condition     = var.gateway_max_concurrency >= 1 && var.gateway_max_concurrency <= 1000
    error_message = "gateway_max_concurrency must be between 1 and 1000."
  }
}

variable "gateway_cpu" {
  description = "CPU limit allocated to the LiteLLM Gateway container."
  type        = string
  default     = "4"
}

variable "gateway_memory" {
  description = "Memory limit allocated to the LiteLLM Gateway container."
  type        = string
  default     = "8Gi"
}

variable "litellm_workers" {
  description = "Number of Uvicorn/LiteLLM worker processes spawned inside each Gateway container (passed as LITELLM_WORKERS)."
  type        = number
  default     = 2

  validation {
    condition     = var.litellm_workers >= 1 && var.litellm_workers <= 16
    error_message = "litellm_workers must be between 1 and 16."
  }
}

variable "control_plane_min_instances" {
  description = "Minimum warm Cloud Run instance count for the Control Plane API & Admin Console. Defaults to 2 for ha_prod redundancy (deploy.sh and terraform.tfvars.example set 1 for pilot)."
  type        = number
  default     = 2

  validation {
    condition     = var.control_plane_min_instances >= 0
    error_message = "control_plane_min_instances must be greater than or equal to 0."
  }
}

variable "control_plane_max_instances" {
  description = "Maximum Cloud Run instance count for the Control Plane API & Admin Console."
  type        = number
  default     = 5

  validation {
    condition     = var.control_plane_max_instances >= 1
    error_message = "control_plane_max_instances must be at least 1."
  }
}

variable "control_plane_cpu" {
  description = "CPU limit allocated to the Control Plane container."
  type        = string
  default     = "2"
}

variable "control_plane_memory" {
  description = "Memory limit allocated to the Control Plane container."
  type        = string
  default     = "2Gi"
}

# ------------------------------------------------------------------------------
# Guardrails, Split-Plane Observability & Identity
# ------------------------------------------------------------------------------
variable "model_armor_template_id" {
  description = "ID of the Google Cloud Model Armor template with Advanced SDP de-identification enabled."
  type        = string
  default     = "agy-enterprise-sdp-template"
}

variable "model_armor_location" {
  description = "Optional GCP region for Model Armor endpoint/template (falls back to var.region when empty)."
  type        = string
  default     = ""
}

variable "argolis_require_invoker_iam" {
  description = "When true (default), keeps Cloud Run IAM invoker enforcement ON in internal_vpc mode and uses X-Serverless-Authorization without requiring public invoker org-policy exceptions. When false, sets invoker_iam_disabled = true (requires private VPN/VPC-SC or IAP)."
  type        = bool
  default     = true
}

variable "admin_user_email" {
  description = "Optional admin user email (e.g., admin@corp.com) granted roles/run.invoker and BigQuery dataset READER roles."
  type        = string
  default     = ""
}

variable "soc_audit_group_email" {
  description = "Optional IAM group email (e.g., secops-audit@corp.com) granted exclusive read access to the CMEK prompt audit dataset."
  type        = string
  default     = ""
}

variable "finops_viewer_group_email" {
  description = "Optional IAM group email (e.g., finops-viewers@corp.com) granted read access to the metadata-only FinOps dataset."
  type        = string
  default     = ""
}

variable "prompt_audit_retention_days" {
  description = "Retention period in days for Model Armor SDP-redacted prompt/response audit records in BigQuery."
  type        = number
  default     = 90
}

variable "bq_deletion_protection" {
  description = "Protect BigQuery data tables (inference_usage_events, tool_usage_events, prompt_audit_events) from accidental deletion (enabled automatically when sizing = 'ha_prod' in deploy.sh)."
  type        = bool
  default     = false
}

variable "bq_finops_retention_days" {
  description = "Optional partition expiration in days for Plane A FinOps tables (inference_usage_events and tool_usage_events). Default 0 keeps partitions indefinitely."
  type        = number
  default     = 0

  validation {
    condition     = var.bq_finops_retention_days >= 0
    error_message = "bq_finops_retention_days must be greater than or equal to 0."
  }
}

variable "enable_bq_daily_quota" {
  description = "When true, sets a project-level BigQuery on-demand daily query scan quota override (QueryUsagePerDay) capped at bq_daily_query_quota_mib. Opt-in (false by default) so existing deployments or shared GCP projects are not affected unexpectedly; import any existing override before enabling."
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
  description = "Cloud Monitoring alert threshold in milliseconds for Gateway Cloud Run p99 request latency (reflects full SSE stream lifetime, not TTFB; defaults to 60000 ms for long agentic streams)."
  type        = number
  default     = 60000

  validation {
    condition     = var.gateway_p99_latency_threshold_ms >= 1000
    error_message = "gateway_p99_latency_threshold_ms must be at least 1000 ms."
  }
}

variable "idp_provider" {
  description = "Initial enterprise IdP adapter ('standalone_local' default for Day-0 Platform Auth First, 'entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', or legacy 'self_serve'). Additional OIDC and SAML 2.0 providers can be added post-deploy in the Admin Console."
  type        = string
  default     = "standalone_local"

  validation {
    condition     = contains(["entra_id", "gcp_cloud_identity", "generic_oidc", "saml_sso", "standalone_local", "self_serve"], var.idp_provider)
    error_message = "idp_provider must be 'entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', or 'self_serve'."
  }
}

variable "oidc_issuer_url" {
  description = "Optional Day-0 OIDC Issuer URL (e.g., https://login.microsoftonline.com/<TENANT_ID>/v2.0, https://accounts.google.com, or https://<ORG>.okta.com/oauth2/default). Leave empty on Day 0 when using Platform Auth First or configuring IdPs in the UI."
  type        = string
  default     = ""
}

variable "oidc_client_id" {
  description = "Optional Day-0 OIDC Application Client ID. Leave empty on Day 0 when using Platform Auth First or configuring IdPs in the UI."
  type        = string
  default     = ""
}

variable "idp_client_secret_ids" {
  description = "Optional list of customer-managed Secret Manager secret IDs (strictly prefixed with 'agy-idp-' or 'agy-oidc-') holding per-source IdP client secrets (e.g., Entra ID, Okta, ThaID). Grants control_plane_sa per-secret roles/secretmanager.secretAccessor so IdP secrets can be added or rotated post-deploy with least privilege."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for secret_id in var.idp_client_secret_ids :
      can(regex("^agy-(idp|oidc)-[A-Za-z0-9_-]+$", secret_id))
    ])
    error_message = "Every entry in idp_client_secret_ids must start with 'agy-idp-' or 'agy-oidc-' and contain only letters, digits, underscores, or hyphens."
  }
}

variable "oidc_enforce" {
  description = "When true (default), sets OIDC_ENFORCE=true on the Control Plane for strict cryptographic OIDC verification in production (set false only for local dev or pilot E2E testing)."
  type        = bool
  default     = true
}

variable "oidc_service_account_roles" {
  description = "Optional comma-separated per-service-account role mapping passed as OIDC_SERVICE_ACCOUNT_ROLES (e.g., 'agy-idp-sync-sa-prod@proj.iam.gserviceaccount.com=directory_sync' or 'agy-digest-sa-prod@proj.iam.gserviceaccount.com=finops_digest'). Supported roles: 'directory_sync' (POST /api/v1/identity/sync), 'finops_digest' (POST /api/v1/analytics/digest/send), or 'org_admin'. When enable_weekly_finops_digest = true in internal_vpc HTTP mode, assign 'finops_digest' (or 'org_admin') rather than 'directory_sync' alone so hardened OIDC_SERVICE_ACCOUNT_ROLES never returns HTTP 403; in multi_device/IAP mode, Cloud Scheduler triggers the dedicated weekly_finops_digest Cloud Run v2 Job via oauth_token."
  type        = string
  default     = ""
}

variable "enable_bootstrap_reset_job" {
  description = "When true, provisions the destructive on-demand Cloud Run v2 Job (agy-bootstrap-reset-job-<env>) for wiping and re-bootstrapping pilot/staging Control Plane databases. Defaults to false for production safety."
  type        = bool
  default     = false
}

# ------------------------------------------------------------------------------
# Optional Private IAP-Accessible Antigravity CLI Test VM
# ------------------------------------------------------------------------------
variable "enable_test_vm" {
  description = "When true, provisions a private no-public-IP IAP-accessible Debian 12 test VM pre-installed with the agy CLI and loopback helper systemd service."
  type        = bool
  default     = false
}

variable "test_vm_zone" {
  description = "Optional Compute Engine zone for the private Antigravity CLI test VM (defaults to '<var.region>-b' when empty)."
  type        = string
  default     = ""
}

variable "test_vm_machine_type" {
  description = "Compute Engine machine type for the optional private Antigravity CLI test VM."
  type        = string
  default     = "e2-standard-2"
}

# ------------------------------------------------------------------------------
# Enterprise Workstation mTLS Certificate Auth & Phase 1 Testing Policy
# ------------------------------------------------------------------------------
variable "enable_gateway_mtls" {
  description = "When true, fronts the LiteLLM Gateway with a GCP HTTPS Load Balancer enforcing corporate workstation mTLS client certificates (Certificate Manager TrustConfig + ServerTlsPolicy REJECT_INVALID), locks Cloud Run Gateway ingress to INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER, and enables MTLS_TRUST_PROXY_HEADERS with a shared Secret Manager edge secret."
  type        = bool
  default     = false
}

variable "mtls_alb_scheme" {
  description = "Load Balancer topology when enable_gateway_mtls is true: 'external' (Global External HTTPS ALB so hybrid/remote laptops authenticate with corporate mTLS certs from anywhere) or 'internal' (attaches mTLS ServerTlsPolicy to the Regional Internal HTTPS ALB over corporate VPN/Interconnect)."
  type        = string
  default     = "external"

  validation {
    condition     = contains(["external", "internal"], var.mtls_alb_scheme)
    error_message = "mtls_alb_scheme must be either 'external' or 'internal'."
  }
}

variable "mtls_trust_anchor_pem_file" {
  description = "Path to corporate Root CA PEM certificate bundle (relative to infra/terraform or absolute) used by GCP Certificate Manager TrustConfig to verify workstation client certificates when enable_gateway_mtls = true. When empty and create_self_signed_internal_cert = true, falls back to the generated internal Root CA."
  type        = string
  default     = ""
}

variable "mtls_gateway_domain" {
  description = "Custom HTTPS hostname for the mTLS Gateway Load Balancer (e.g., agy-gateway.company.com). Required when enable_gateway_mtls = true and mtls_alb_scheme = 'external' unless mtls_server_ssl_certificate_id is provided."
  type        = string
  default     = ""
}

variable "mtls_server_ssl_certificate_id" {
  description = "Optional existing global Compute Engine SSL certificate self-link for the External mTLS HTTPS ALB. Leave empty to auto-provision a Google-managed SSL certificate for mtls_gateway_domain."
  type        = string
  default     = ""
}

variable "allow_phase1_static_keys" {
  description = "Initial default for Phase 1 self-serve static virtual keys (Testing / POC Only). Defaults to false when enable_gateway_mtls = true (production hardened) and true otherwise."
  type        = bool
  default     = null
  nullable    = true
}

variable "enable_monitoring_alerts" {
  description = "When true (default), creates Cloud Monitoring SRE alert policies for Gateway and Control Plane 5xx error ratio/count, Gateway 429 overload, dropped BigQuery usage rows, Model Armor quota and blocked requests, latency, BigQuery daily scan volume, Redis memory, Cloud SQL CPU/disk, Pub/Sub DLQ backlog, and IdP Directory Sync / hourly checks failures or missed runs."
  type        = bool
  default     = true
}

variable "alert_notification_email" {
  description = "Optional email recipient for Cloud Monitoring SRE alert policies (defaults to admin_user_email when empty)."
  type        = string
  default     = ""
}

variable "alert_webhook_channel_url" {
  description = "Optional HTTPS webhook URL (e.g., Slack, PagerDuty, or incident router) for Cloud Monitoring SRE alert notifications."
  type        = string
  default     = ""
  sensitive   = true
}

# ------------------------------------------------------------------------------
# Alert Emails & SCIM
# ------------------------------------------------------------------------------
variable "smtp_host" {
  description = "Mail server that sends budget and spend alerts by email (e.g., smtp.example.com). Leave empty to use alert_email_webhook_url_secret_id, or to send no email."
  type        = string
  default     = ""
}

variable "smtp_port" {
  description = "Port of the mail server: 587 (starts plain and switches to TLS) or 465 (TLS from the start). Port 25 only works for a server in your own network, because Google Cloud blocks it to the internet."
  type        = number
  default     = 587

  validation {
    condition     = var.smtp_port >= 1 && var.smtp_port <= 65535
    error_message = "smtp_port must be between 1 and 65535."
  }
}

variable "smtp_user" {
  description = "User name for the mail server. Leave empty for a relay that needs no sign-in."
  type        = string
  default     = ""
}

variable "smtp_from" {
  description = "Address that alert emails come from (e.g., ai-budget@example.com). Required with smtp_host. Most providers only accept an address they have verified."
  type        = string
  default     = ""
}

variable "smtp_password_secret_id" {
  description = "Name of an existing Secret Manager secret (strictly prefixed with 'agy-') that holds the password for smtp_user. Terraform lets the Control Plane read it. The password itself never enters Terraform."
  type        = string
  default     = ""

  validation {
    condition     = var.smtp_password_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.smtp_password_secret_id))
    error_message = "smtp_password_secret_id must be empty or start with 'agy-'."
  }
}

variable "alert_email_webhook_url_secret_id" {
  description = "Name of an existing Secret Manager secret (strictly prefixed with 'agy-') holding the HTTPS alert email webhook URL, mounted as ALERT_EMAIL_WEBHOOK_URL on Control Plane and maintenance job (never passed as a plaintext env var)."
  type        = string
  default     = ""

  validation {
    condition     = var.alert_email_webhook_url_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.alert_email_webhook_url_secret_id))
    error_message = "alert_email_webhook_url_secret_id must be empty or start with 'agy-'."
  }
}

variable "alert_email_webhook_token_secret_id" {
  description = "Name of an existing Secret Manager secret (strictly prefixed with 'agy-') that holds the bearer token for alert_email_webhook_url_secret_id. Leave empty when the service needs none."
  type        = string
  default     = ""

  validation {
    condition     = var.alert_email_webhook_token_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.alert_email_webhook_token_secret_id))
    error_message = "alert_email_webhook_token_secret_id must be empty or start with 'agy-'."
  }
}

variable "enable_scim_relay" {
  description = "When true, the Gateway passes /scim/v2 calls on to the Control Plane, so an identity provider such as Entra ID or Okta can create and disable people although Google IAP protects the Control Plane. Every call still needs the SCIM token of an identity source."
  type        = bool
  default     = false
}

variable "enable_cloud_armor_waf" {
  description = "When true, provisions a Google Cloud Armor WAF security policy (Adaptive Protection, optional IP allowlist, OWASP sqli-v33-stable & xss-v33-stable excluding LLM inference JSON bodies, plus per-IP rate limiting) and attaches it to external Gateway and Control Plane backend services. Defaults to enable_external_alb when null."
  type        = bool
  default     = null
  nullable    = true
}

variable "cloud_armor_broker_rpm_limit" {
  description = "Per-IP requests-per-minute (RPM) throttle threshold enforced by Cloud Armor on /agy-broker/device/*, /agy-broker/token, /api/v1/auth/*, and /scim/* (inference and OTLP routes use 5x this limit)."
  type        = number
  default     = 120

  validation {
    condition     = var.cloud_armor_broker_rpm_limit >= 10 && var.cloud_armor_broker_rpm_limit <= 100000
    error_message = "cloud_armor_broker_rpm_limit must be between 10 and 100000."
  }
}

variable "gateway_otel_traces_sampler" {
  description = "OpenTelemetry traces sampler on LiteLLM Gateway. When null, defaults to 'parentbased_traceidratio' in ha_prod (with arg '0.1') and 'always_on' in pilot."
  type        = string
  default     = null
  nullable    = true
}

variable "gateway_otel_traces_sampler_arg" {
  description = "Optional OpenTelemetry traces sampler argument (OTEL_TRACES_SAMPLER_ARG). When null, defaults to '0.1' when gateway_otel_traces_sampler resolves to 'parentbased_traceidratio', otherwise ''."
  type        = string
  default     = null
  nullable    = true
}

variable "enable_weekly_finops_digest" {
  description = "When true, provisions a Cloud Scheduler job delivering the weekly Executive FinOps Digest to configured Slack/Teams webhooks. In multi_device or Cloud Run IAP mode, triggers a dedicated Cloud Run v2 Job (agy-weekly-finops-digest-job-<env>) via oauth_token; in internal_vpc non-IAP mode, posts POST /api/v1/analytics/digest/send via OIDC (requires 'finops_digest' or 'org_admin' SA role when oidc_service_account_roles is hardened)."
  type        = bool
  default     = false
}

variable "weekly_finops_digest_schedule" {
  description = "Cron schedule for the optional weekly Executive FinOps Digest (default: Mondays at 08:00 UTC)."
  type        = string
  default     = "0 8 * * 1"
}

# ------------------------------------------------------------------------------
# Zero-Key-Exposure ES256 Token Broker & Citizen Deduplication Secrets
# ------------------------------------------------------------------------------
variable "broker_signing_key_secret_id" {
  description = "Optional custom Secret Manager secret ID (strictly prefixed with 'agy-') override for BROKER_SIGNING_PRIVATE_KEY_PEM (leave empty to use agy-broker-signing-key-<environment>)."
  type        = string
  default     = ""

  validation {
    condition     = var.broker_signing_key_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.broker_signing_key_secret_id))
    error_message = "broker_signing_key_secret_id must be empty or start with 'agy-'."
  }
}

variable "citizen_id_pepper_secret_id" {
  description = "Optional custom Secret Manager secret ID (strictly prefixed with 'agy-') override for CITIZEN_ID_PEPPER (leave empty to use agy-citizen-id-pepper-<environment>)."
  type        = string
  default     = ""

  validation {
    condition     = var.citizen_id_pepper_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.citizen_id_pepper_secret_id))
    error_message = "citizen_id_pepper_secret_id must be empty or start with 'agy-'."
  }
}

variable "mfa_encryption_key_secret_id" {
  description = "Optional custom Secret Manager secret ID (strictly prefixed with 'agy-') override for MFA_ENCRYPTION_KEY (leave empty to use agy-mfa-encryption-key-<environment>)."
  type        = string
  default     = ""

  validation {
    condition     = var.mfa_encryption_key_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.mfa_encryption_key_secret_id))
    error_message = "mfa_encryption_key_secret_id must be empty or start with 'agy-'."
  }
}

variable "broker_relay_secret_id" {
  description = "Optional existing Secret Manager secret ID (strictly prefixed with 'agy-') mounted as AGY_BROKER_RELAY_SECRET on Gateway and Control Plane."
  type        = string
  default     = ""

  validation {
    condition     = var.broker_relay_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.broker_relay_secret_id))
    error_message = "broker_relay_secret_id must be empty or start with 'agy-'."
  }
}

# ------------------------------------------------------------------------------
# Vertex AI Model Garden MaaS Discovery, 1-Click Enablement & Catalog Mode
# ------------------------------------------------------------------------------
variable "enable_model_garden_management" {
  description = "When true, creates the least-privilege custom IAM role agyModelGardenEnabler_<env> bound to control_plane_sa for 1-click Model Garden MaaS enablement. When null, defaults to false in ha_prod and true in pilot."
  type        = bool
  default     = null
  nullable    = true
}

variable "model_garden_maas_only" {
  description = "When true (default), sets MODEL_GARDEN_MAAS_ONLY=true on the Control Plane to streamline /models to Active Catalog + Live Vertex AI Model Garden MaaS Browser + Test, hiding Provider keys and external key / dedicated endpoint wizard steps while keeping backend APIs non-breaking. Set false to expose external provider keys and Vertex Dedicated Endpoints."
  type        = bool
  default     = true
}

# ------------------------------------------------------------------------------
# External Model Provider Secrets (Customer-Managed, Strictly `agy-ext-*`)
# ------------------------------------------------------------------------------
variable "external_provider_secret_ids" {
  description = "Optional list of customer-managed Secret Manager secret IDs (strictly prefixed with 'agy-ext-') for external model providers. Grants gateway_sa per-secret roles/secretmanager.secretAccessor for inference/probe payload reads and control_plane_sa per-secret roles/secretmanager.viewer for metadata-only checks."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for secret_id in var.external_provider_secret_ids :
      can(regex("^agy-ext-[A-Za-z0-9_-]+$", secret_id))
    ])
    error_message = "Every entry in external_provider_secret_ids must start with 'agy-ext-' and contain only letters, digits, underscores, or hyphens."
  }
}

# ------------------------------------------------------------------------------
# Wave 5 Hardening: Residency, CMEK, External ALB, Deletion Protection & Runtime
# ------------------------------------------------------------------------------
variable "cloud_run_deletion_protection" {
  description = "Protect litellm_gateway and control_plane Cloud Run v2 services from accidental deletion. When null, defaults to true in ha_prod and false in pilot."
  type        = bool
  default     = null
  nullable    = true
}

variable "secret_replication_locations" {
  description = "GCP regions for user-managed Secret Manager replication (defaults to [var.region] for data residency). Pass [] to opt into legacy global automatic replication."
  type        = list(string)
  default     = null
  nullable    = true
}

variable "secret_cmek_key_id" {
  description = "Optional Cloud KMS CryptoKey resource ID for Secret Manager CMEK encryption at rest."
  type        = string
  default     = ""
}

variable "kms_protection_level" {
  description = "Cloud KMS protection level for the SOC prompt audit CMEK key ('SOFTWARE' or 'HSM')."
  type        = string
  default     = "SOFTWARE"

  validation {
    condition     = contains(["SOFTWARE", "HSM"], var.kms_protection_level)
    error_message = "kms_protection_level must be 'SOFTWARE' or 'HSM'."
  }
}

variable "vertex_default_location" {
  description = "Optional default Vertex AI location wired to VERTEX_DEFAULT_LOCATION on litellm_gateway (e.g. 'us-central1', 'europe-west4', or 'global')."
  type        = string
  default     = ""
}

variable "strict_data_residency" {
  description = "When true, passes STRICT_DATA_RESIDENCY=true to litellm_gateway so unset VERTEX_DEFAULT_LOCATION stays pinned to var.region."
  type        = bool
  default     = false
}

variable "sql_dr_encryption_key_name" {
  description = "Optional Cloud KMS CryptoKey resource ID (in sql_dr_replica_region) for Cloud SQL DR replica CMEK encryption at rest."
  type        = string
  default     = ""
}

variable "sql_backup_location" {
  description = "Optional GCP region or multi-region for automated Cloud SQL backups (e.g. 'us', 'eu', or 'asia-southeast1')."
  type        = string
  default     = ""
}

variable "sql_backup_start_time" {
  description = "UTC start time (HH:MM) for automated daily Cloud SQL backups (default '02:00')."
  type        = string
  default     = "02:00"
}

variable "finops_cmek_key_id" {
  description = "Optional Cloud KMS CryptoKey resource ID for CMEK encryption on the Plane A FinOps BigQuery dataset and tables."
  type        = string
  default     = ""
}

variable "pubsub_cmek_key_id" {
  description = "Optional Cloud KMS CryptoKey resource ID for CMEK encryption on Pub/Sub budget alert topics."
  type        = string
  default     = ""
}

variable "pubsub_allowed_persistence_regions" {
  description = "GCP regions allowed in Pub/Sub message_storage_policy (defaults to [var.region])."
  type        = list(string)
  default     = null
  nullable    = true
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
  description = "When true, sets require_partition_filter = true on inference_usage_events, tool_usage_events, and prompt_audit_events. Defaults to false because the 5 published BigQuery FinOps/tool views transform or aggregate event_ts without an inner partition predicate; opting in requires querying the base tables directly with an event_ts filter (the Control Plane API already queries base tables with partition pruning)."
  type        = bool
  default     = false
}

variable "enable_external_alb" {
  description = "When true, provisions a standalone Global External HTTPS ALB covering both Gateway (unless fronted by external mTLS ALB) and Control Plane with Cloud Armor WAF."
  type        = bool
  default     = false
}

variable "external_gateway_domain" {
  description = "Public HTTPS domain for the Gateway on the standalone External HTTPS ALB."
  type        = string
  default     = ""
}

variable "external_control_plane_domain" {
  description = "Public HTTPS domain for the Control Plane on the standalone External HTTPS ALB."
  type        = string
  default     = ""
}

variable "external_alb_ssl_certificate_ids" {
  description = "Optional existing global SSL certificate self-links for the standalone External HTTPS ALB."
  type        = list(string)
  default     = []
}

variable "cloud_armor_enable_adaptive_protection" {
  description = "Enable Cloud Armor Adaptive Protection (Layer 7 DDoS defense) on the WAF security policy."
  type        = bool
  default     = true
}

variable "cloud_armor_allowed_ip_ranges" {
  description = "Optional list of up to 5 CIDR ranges permitted through Cloud Armor WAF (all other IPs receive HTTP 403). Use Cloud Armor Address Groups when allowing more than 5 CIDRs."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.cloud_armor_allowed_ip_ranges) <= 5 && alltrue([for cidr in var.cloud_armor_allowed_ip_ranges : can(cidrhost(cidr, 0))])
    error_message = "cloud_armor_allowed_ip_ranges must contain at most 5 valid IPv4/IPv6 CIDR blocks (Cloud Armor CEL subexpression limit; use Address Groups for larger lists)."
  }
}

variable "lb_log_sample_rate" {
  description = "HTTP(S) Load Balancer backend service access-log sample rate (0.0 to 1.0; default 1.0)."
  type        = number
  default     = 1.0

  validation {
    condition     = var.lb_log_sample_rate >= 0.0 && var.lb_log_sample_rate <= 1.0
    error_message = "lb_log_sample_rate must be between 0.0 and 1.0."
  }
}

variable "allow_stateful_self_signed_ca" {
  description = "Pilot/lab opt-in allowing create_self_signed_internal_cert to generate tls_private_key resources in Terraform state. Disallowed in ha_prod."
  type        = bool
  default     = false
}

variable "internal_alb_cert_wo_version" {
  description = "Version tracker paired with private_key_wo on google_compute_region_ssl_certificate.self_signed_internal."
  type        = number
  default     = 1
}

variable "mtls_edge_secret" {
  description = "Optional externally supplied shared edge secret (e.g. via TF_VAR_mtls_edge_secret) injected as X-AGY-LB-Edge-Secret when enable_gateway_mtls = true."
  type        = string
  default     = ""
  sensitive   = true
}

variable "mtls_edge_secret_id" {
  description = "Optional existing out-of-band Secret Manager secret ID (strictly prefixed with 'agy-') mounted as MTLS_EDGE_SECRET on Gateway."
  type        = string
  default     = ""

  validation {
    condition     = var.mtls_edge_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.mtls_edge_secret_id))
    error_message = "mtls_edge_secret_id must be empty or start with 'agy-'."
  }
}

variable "allow_stateful_mtls_edge_secret" {
  description = "Legacy pilot/lab opt-in allowing Terraform to generate tls_private_key.mtls_edge_secret_seed in state when mtls_edge_secret is empty."
  type        = bool
  default     = false
}

variable "redis_auth_wo_version" {
  description = "Version tracker paired with secret_data_wo on google_secret_manager_secret_version.redis_auth."
  type        = number
  default     = 1
}

variable "mtls_edge_secret_wo_version" {
  description = "Version tracker paired with secret_data_wo on google_secret_manager_secret_version.mtls_edge_secret."
  type        = number
  default     = 1
}

variable "broker_signing_keys_json_secret_id" {
  description = "Optional existing Secret Manager secret ID (strictly prefixed with 'agy-') mounted as BROKER_SIGNING_KEYS_JSON for dual-key JWKS rotation."
  type        = string
  default     = ""

  validation {
    condition     = var.broker_signing_keys_json_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.broker_signing_keys_json_secret_id))
    error_message = "broker_signing_keys_json_secret_id must be empty or start with 'agy-'."
  }
}

variable "partner_hmac_secrets_json_secret_id" {
  description = "Optional existing Secret Manager secret ID (strictly prefixed with 'agy-') mounted as PARTNER_HMAC_SECRETS_JSON on Control Plane."
  type        = string
  default     = ""

  validation {
    condition     = var.partner_hmac_secrets_json_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.partner_hmac_secrets_json_secret_id))
    error_message = "partner_hmac_secrets_json_secret_id must be empty or start with 'agy-'."
  }
}

variable "alert_push_token_secret_id" {
  description = "Optional existing Secret Manager secret ID (strictly prefixed with 'agy-') mounted as PUBSUB_PUSH_TOKEN for header-based alert ingestion (never passed in query strings)."
  type        = string
  default     = ""

  validation {
    condition     = var.alert_push_token_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.alert_push_token_secret_id))
    error_message = "alert_push_token_secret_id must be empty or start with 'agy-'."
  }
}

variable "gateway_pg_ssl_mode" {
  description = "PGSSLMODE for LiteLLM Gateway and optional Prisma migration job (default 'require' until gateway/entrypoint.sh writes PG_CA_CERT to sslrootcert)."
  type        = string
  default     = "require"

  validation {
    condition     = contains(["require", "verify-ca", "verify-full"], var.gateway_pg_ssl_mode)
    error_message = "gateway_pg_ssl_mode must be 'require', 'verify-ca', or 'verify-full'."
  }
}

variable "enable_litellm_prisma_migrate_job" {
  description = "When true, provisions a pre-rollout LiteLLM Prisma migration Cloud Run job and sets DISABLE_SCHEMA_UPDATE=true on serving litellm_gateway instances."
  type        = bool
  default     = false
}

variable "control_plane_max_concurrency" {
  description = "Maximum concurrent requests per Cloud Run Control Plane instance."
  type        = number
  default     = 80
}

variable "control_plane_cpu_idle" {
  description = "Whether Cloud Run throttles Control Plane CPU between requests."
  type        = bool
  default     = true
}

variable "bq_max_bytes_billed_usage" {
  description = "Optional per-query BigQuery bytes-billed cap wired to BQ_MAX_BYTES_BILLED_USAGE."
  type        = number
  default     = null
  nullable    = true
}

variable "bq_max_bytes_billed_audit" {
  description = "Optional per-query BigQuery bytes-billed cap wired to BQ_MAX_BYTES_BILLED_AUDIT."
  type        = number
  default     = null
  nullable    = true
}

variable "iap_jwt_audience" {
  description = "Optional comma-separated allowed aud values wired to IAP_JWT_AUDIENCE on Control Plane."
  type        = string
  default     = ""
}

variable "allow_insecure_dev_open_in_prod" {
  description = "Explicit opt-in flag wired to ALLOW_INSECURE_DEV_OPEN_IN_PROD (only allowed together with enable_control_plane_iap = true)."
  type        = bool
  default     = false
}

variable "trusted_proxy_cidrs" {
  description = "Optional comma-separated CIDR ranges wired to TRUSTED_PROXY_CIDRS on Gateway and Control Plane."
  type        = string
  default     = ""
}

variable "recaptcha_project_id" {
  description = "Optional GCP project ID wired to RECAPTCHA_PROJECT_ID on Control Plane."
  type        = string
  default     = ""
}

variable "recaptcha_enterprise_site_key" {
  description = "Optional reCAPTCHA Enterprise site key wired to RECAPTCHA_ENTERPRISE_SITE_KEY on Control Plane."
  type        = string
  default     = ""
}

variable "agy_connect_version" {
  description = "Optional override for AGY_CONNECT_VERSION advertised by Control Plane setup manifest."
  type        = string
  default     = ""
}

variable "alert_notification_channel_ids" {
  description = "Optional list of existing Cloud Monitoring notification channel IDs attached to SRE alert policies."
  type        = list(string)
  default     = []
}

variable "alert_webhook_use_auth_token" {
  description = "When true together with alert_webhook_channel_url, attaches ephemeral alert_webhook_auth_token via write-only sensitive_labels.auth_token_wo."
  type        = bool
  default     = false
}

variable "alert_webhook_auth_token" {
  description = "Optional ephemeral bearer/auth token for the Cloud Monitoring webhook notification channel."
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

variable "enable_monitoring_slos" {
  description = "When true (together with enable_monitoring_alerts), provisions Cloud Monitoring SLOs and multi-window burn-rate alerts."
  type        = bool
  default     = true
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

variable "model_armor_p95_latency_threshold_ms" {
  description = "Alert threshold in milliseconds for inline Model Armor p95 sanitization latency (default 5000ms)."
  type        = number
  default     = 5000
}

variable "test_vm_agy_installer_sha256" {
  description = "Optional lowercase 64-char SHA-256 digest verifying the agy CLI installer script before executing on the optional test VM."
  type        = string
  default     = ""
}
