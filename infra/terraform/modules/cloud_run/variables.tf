variable "project_id" {
  description = "Google Cloud project ID hosting Cloud Run services and Cloud Scheduler."
  type        = string
}

variable "project_number" {
  description = "Numeric Google Cloud project number used for deterministic Cloud Run v2 URLs and the IAP service agent identity."
  type        = string
  default     = ""
}

variable "region" {
  description = "GCP region for Cloud Run services and Cloud Scheduler."
  type        = string
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, prod)."
  type        = string
}

variable "access_mode" {
  description = "Deployment access profile ('multi_device' default or 'internal_vpc')."
  type        = string
  default     = "multi_device"

  validation {
    condition     = contains(["multi_device", "internal_vpc"], var.access_mode)
    error_message = "access_mode must be either 'multi_device' or 'internal_vpc'."
  }
}

variable "auth_mode" {
  description = "Control Plane authentication mode ('local_pilot' default Platform-Auth-First / legacy 'self_serve', 'oidc_sso' for Day-0 OIDC Auth Code + PKCE SSO, or 'gcp_identity' for opt-in Cloud Run IAP SSO)."
  type        = string
  default     = "local_pilot"

  validation {
    condition     = contains(["gcp_identity", "oidc_sso", "local_pilot", "self_serve"], var.auth_mode)
    error_message = "auth_mode must be 'gcp_identity', 'oidc_sso', 'local_pilot', or 'self_serve'."
  }
}

variable "bootstrap_skip_wizard" {
  description = "When true, passes BOOTSTRAP_SKIP_WIZARD=true so Day-0 bootstrap marks onboarding complete immediately."
  type        = bool
  default     = false
}

variable "allow_bootstrap_recovery" {
  description = "SRE break-glass emergency flag passed as ALLOW_BOOTSTRAP_RECOVERY (default false; temporarily set true during an IdP outage to reveal /login?breakglass=1 for active org_admin break-glass accounts)."
  type        = bool
  default     = false
}

variable "gcp_directory_customer_id" {
  description = "Google Workspace / Cloud Identity directory customer ID (e.g., C0xxxxxxx) for live Cloud Identity Groups API sync."
  type        = string
  default     = ""
}

variable "seed_mode" {
  description = "Initial Control Plane database seed mode ('bootstrap', 'demo', or 'none')."
  type        = string
  default     = "bootstrap"

  validation {
    condition     = contains(["bootstrap", "demo", "none"], var.seed_mode)
    error_message = "seed_mode must be 'bootstrap', 'demo', or 'none'."
  }
}

variable "bootstrap_config_json" {
  description = "Declarative Day-1 starter bootstrap JSON passed to Control Plane and bootstrap reset job."
  type        = string
  default     = ""
}

variable "enable_console_soc_audit_viewer" {
  description = "When true, passes BQ_SOC_AUDIT_TABLE to Control Plane so org_admin/bu_admin users can view Model Armor redacted SOC logs in the Console."
  type        = bool
  default     = true
}

variable "enable_model_garden_management" {
  description = "When true (default), passes ENABLE_MODEL_GARDEN_MANAGEMENT=true to Control Plane so org_admin users can trigger 1-click Vertex AI Model Garden MaaS enablement."
  type        = bool
  default     = true
}

variable "model_garden_maas_only" {
  description = "When true (default), passes MODEL_GARDEN_MAAS_ONLY=true to Control Plane to streamline /models to Active Catalog + Live Vertex AI Model Garden MaaS Browser + Test."
  type        = bool
  default     = true
}

variable "bq_billing_export_table" {
  description = "Optional BigQuery Standard Cloud Billing Export table FQN for real Cloud Billing reconciliation."
  type        = string
  default     = ""
}

variable "bq_agy_vertex_direct_table" {
  description = "Optional Source 3A (Consumption PAYG): Vertex AI Request-Response BigQuery logging table FQN for direct Cloud Identity / WIF Antigravity usage."
  type        = string
  default     = ""
}

variable "bq_agy_vertex_audit_table" {
  description = "Optional Source 3B (Consumption PAYG): Vertex AI Data Access Cloud Audit Log BigQuery sink FQN (aiplatform.googleapis.com)."
  type        = string
  default     = ""
}

variable "self_serve_allowed_domains" {
  description = "Optional list of email domains permitted to self-register in 'local_pilot' or 'self_serve' auth_mode."
  type        = list(string)
  default     = []
}

variable "self_serve_require_invite_code" {
  description = "When true, mounts Secret Manager secret agy-self-serve-invite-code-<env> as SELF_SERVE_INVITE_CODE on the Control Plane."
  type        = bool
  default     = false
}

variable "enable_control_plane_iap" {
  description = "When true, enables Cloud Run built-in Identity-Aware Proxy (IAP) on the Control Plane service and grants roles/iap.httpsResourceAccessor to authorized principals."
  type        = bool
  default     = false
}

variable "iap_access_members" {
  description = "IAM principals granted roles/iap.httpsResourceAccessor on the Cloud Run Control Plane when IAP is enabled (never includes allUsers or allAuthenticatedUsers)."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for m in var.iap_access_members : !contains(["allUsers", "allAuthenticatedUsers"], trimspace(m))
    ])
    error_message = "iap_access_members must never include 'allUsers' or 'allAuthenticatedUsers'."
  }
}

variable "vpc_name" {
  description = "Private VPC network name for Cloud Run Direct VPC Egress."
  type        = string
}

variable "subnet_name" {
  description = "Private subnet name for Cloud Run Direct VPC Egress."
  type        = string
}

variable "gateway_service_name" {
  description = "Cloud Run service name for LiteLLM OSS Gateway (must match modules/networking serverless NEG)."
  type        = string
}

variable "control_plane_service_name" {
  description = "Cloud Run service name for Control Plane & Admin UI (must match modules/networking serverless NEG)."
  type        = string
}

variable "gateway_image" {
  description = "Artifact Registry image URI for the pinned LiteLLM OSS Gateway container (>= v1.111.0, nonroot)."
  type        = string
}

variable "control_plane_image" {
  description = "Artifact Registry image URI for the Control Plane API + compiled React Admin UI container."
  type        = string
}

variable "gateway_sa_email" {
  description = "Service account email running the LiteLLM OSS Gateway."
  type        = string
}

variable "control_plane_sa_email" {
  description = "Service account email running the Control Plane & Token Broker."
  type        = string
}

variable "idp_sync_sa_email" {
  description = "Service account email used by Cloud Scheduler to mint OIDC tokens for /api/v1/identity/sync."
  type        = string
}

variable "gateway_secret_ids" {
  description = "Map of Gateway secret names to Secret Manager secret IDs chained through gateway_sa secretAccessor IAM grants."
  type        = map(string)
}

variable "control_plane_secret_ids" {
  description = "Map of Control Plane secret names to Secret Manager secret IDs chained through control_plane_sa secretAccessor IAM grants."
  type        = map(string)
}

variable "broker_signing_key_secret_id" {
  description = "Canonical Secret Manager secret resource ID (or agy-* short name) for the ES256 P-256 broker signing key mounted as BROKER_SIGNING_PRIVATE_KEY_PEM on Control Plane."
  type        = string
  default     = ""

  validation {
    condition     = var.broker_signing_key_secret_id == "" || can(regex("^(projects/[^/]+/secrets/)?agy-[A-Za-z0-9_-]+$", var.broker_signing_key_secret_id))
    error_message = "broker_signing_key_secret_id must be empty or reference a secret prefixed with 'agy-'."
  }
}

variable "citizen_id_pepper_secret_id" {
  description = "Canonical Secret Manager secret resource ID (or agy-* short name) for the HMAC-SHA256 citizen national ID pepper mounted as CITIZEN_ID_PEPPER on Control Plane."
  type        = string
  default     = ""

  validation {
    condition     = var.citizen_id_pepper_secret_id == "" || can(regex("^(projects/[^/]+/secrets/)?agy-[A-Za-z0-9_-]+$", var.citizen_id_pepper_secret_id))
    error_message = "citizen_id_pepper_secret_id must be empty or reference a secret prefixed with 'agy-'."
  }
}

variable "mfa_encryption_key_secret_id" {
  description = "Canonical Secret Manager secret resource ID (or agy-* short name) for the dedicated AES-256-GCM TOTP MFA encryption key mounted as MFA_ENCRYPTION_KEY on Control Plane and scheduled jobs."
  type        = string
  default     = ""

  validation {
    condition     = var.mfa_encryption_key_secret_id == "" || can(regex("^(projects/[^/]+/secrets/)?agy-[A-Za-z0-9_-]+$", var.mfa_encryption_key_secret_id))
    error_message = "mfa_encryption_key_secret_id must be empty or reference a secret prefixed with 'agy-'."
  }
}

variable "broker_relay_secret_id" {
  description = "Optional existing Secret Manager secret ID (strictly prefixed with 'agy-') mounted as AGY_BROKER_RELAY_SECRET on both Gateway and Control Plane."
  type        = string
  default     = ""

  validation {
    condition     = var.broker_relay_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.broker_relay_secret_id))
    error_message = "broker_relay_secret_id must be empty or start with 'agy-'."
  }
}

variable "broker_signing_keys_json_secret_id" {
  description = "Optional existing Secret Manager secret ID (strictly prefixed with 'agy-') mounted as BROKER_SIGNING_KEYS_JSON for zero-downtime dual-key JWKS rotation."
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
  description = "Optional existing Secret Manager secret ID (strictly prefixed with 'agy-') mounted as PUBSUB_PUSH_TOKEN on Control Plane for header-based internal alert ingestion (never passed in query strings)."
  type        = string
  default     = ""

  validation {
    condition     = var.alert_push_token_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.alert_push_token_secret_id))
    error_message = "alert_push_token_secret_id must be empty or start with 'agy-'."
  }
}

variable "mtls_edge_secret_id" {
  description = "Optional existing out-of-band Secret Manager secret ID (strictly prefixed with 'agy-') mounted as MTLS_EDGE_SECRET on Gateway instead of creating a Terraform-managed secret version."
  type        = string
  default     = ""

  validation {
    condition     = var.mtls_edge_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.mtls_edge_secret_id))
    error_message = "mtls_edge_secret_id must be empty or start with 'agy-'."
  }
}

variable "client_release_base_url" {
  description = "Optional HTTPS base URL for externally hosted agy-connect installer & VSIX releases (mounted as CLIENT_RELEASE_BASE_URL on Control Plane)."
  type        = string
  default     = ""
}

variable "client_extension_publisher_id" {
  description = "Optional IDE extension publisher ID mounted as CLIENT_EXTENSION_PUBLISHER_ID on Control Plane (leave empty to retain default backward-compatible publisher ID)."
  type        = string
  default     = ""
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

variable "gateway_min_instances" {
  description = "Minimum Cloud Run instance count for the LiteLLM Enterprise Gateway."
  type        = number
  default     = 1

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
  description = "Minimum Cloud Run instance count for the Control Plane API & Admin Console."
  type        = number
  default     = 1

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

variable "cloud_sql_private_ip" {
  description = "Private IPv4 address of the Cloud SQL PostgreSQL 16 instance."
  type        = string
}

variable "litellm_db_name" {
  description = "PostgreSQL database name for LiteLLM OSS."
  type        = string
}

variable "control_plane_db_name" {
  description = "PostgreSQL database name for the Control Plane."
  type        = string
}

variable "pg_user" {
  description = "PostgreSQL database username shared with Cloud SQL."
  type        = string
  default     = "agy"
}

variable "redis_host" {
  description = "Private Memorystore Redis 7.2 IPv4 address."
  type        = string
}

variable "redis_port" {
  description = "Memorystore Redis 7.2 TCP port."
  type        = number
}

variable "redis_auth_string" {
  description = "Memorystore Redis 7.2 AUTH password."
  type        = string
  sensitive   = true
}

variable "redis_server_ca_cert" {
  description = "PEM-encoded Memorystore Redis server CA certificate for TLS verification."
  type        = string
  default     = ""
}

variable "model_armor_template_id" {
  description = "Google Cloud Model Armor template ID with Advanced SDP de-identification enabled."
  type        = string
}

variable "model_armor_location" {
  description = "Optional GCP location for the Model Armor endpoint/template (falls back to var.region when empty)."
  type        = string
  default     = ""
}

variable "budget_alerts_topic_id" {
  description = "Pub/Sub topic ID receiving hierarchical budget threshold events."
  type        = string
}

variable "finops_table_fqn" {
  description = "Fully-qualified BigQuery table for FinOps metadata events."
  type        = string
}

variable "tool_usage_table_fqn" {
  description = "Fully-qualified BigQuery table for metadata-only Antigravity tool & agent usage events."
  type        = string
  default     = ""
}

variable "soc_audit_table_fqn" {
  description = "Fully-qualified BigQuery table for CMEK-encrypted redacted SOC prompt audit events."
  type        = string
}

variable "prompt_audit_retention_days" {
  description = "Deployed Plane B BigQuery SOC prompt audit retention window in days (passed to Control Plane as PROMPT_AUDIT_RETENTION_DAYS)."
  type        = number
  default     = 90
}

variable "idp_provider" {
  description = "Initial enterprise IdP adapter ('standalone_local' default, 'entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', or legacy 'self_serve')."
  type        = string
  default     = "standalone_local"

  validation {
    condition     = contains(["entra_id", "gcp_cloud_identity", "generic_oidc", "saml_sso", "standalone_local", "self_serve"], var.idp_provider)
    error_message = "idp_provider must be 'entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', or 'self_serve'."
  }
}

variable "gateway_otel_traces_sampler" {
  description = "OpenTelemetry sampler configured on LiteLLM Gateway (always_on ensures 100% capture of governance traces including 429 BLOCK and 90% DOWNGRADE)."
  type        = string
  default     = "always_on"
}

variable "oidc_issuer_url" {
  description = "Optional Day-0 OIDC issuer URL for Entra ID, Google Cloud Identity, or Generic OIDC (Okta / Ping / Keycloak / Auth0)."
  type        = string
  default     = ""
}

variable "oidc_client_id" {
  description = "Optional Day-0 OIDC application client ID."
  type        = string
  default     = ""
}

variable "oidc_enforce" {
  description = "When true, passes OIDC_ENFORCE=true to the Control Plane to require cryptographic OIDC verification in production (set false only for local dev or pilot E2E testing)."
  type        = bool
  default     = true
}

variable "oidc_service_account_roles" {
  description = "Optional comma-separated per-service-account role mapping passed as OIDC_SERVICE_ACCOUNT_ROLES (e.g., 'sa@proj.iam.gserviceaccount.com=directory_sync')."
  type        = string
  default     = ""
}

variable "enable_bootstrap_reset_job" {
  description = "When true, provisions the on-demand destructive Cloud Run v2 Job (agy-bootstrap-reset-job-<env>). Defaults to false."
  type        = bool
  default     = false
}

variable "gateway_public_url" {
  description = "Corporate internal HTTPS URL of the Antigravity Gateway (used in generated MDM snippets)."
  type        = string
}

variable "control_plane_public_url" {
  description = "Corporate internal HTTPS URL of the Admin Console & Top-Up Portal (linked in HTTP 429 errors)."
  type        = string
}

variable "argolis_require_invoker_iam" {
  description = "When true (default), keeps Cloud Run IAM invoker enforcement ON (invoker_iam_disabled = false) in internal_vpc mode using X-Serverless-Authorization without org-policy exceptions. When false, sets invoker_iam_disabled = true (requires VPN/VPC-SC or IAP)."
  type        = bool
  default     = true
}

variable "enable_test_vm" {
  description = "Whether the optional private CLI test VM is enabled (keeps test VM IAM binding count known at plan time)."
  type        = bool
  default     = false
}

variable "test_vm_sa_email" {
  description = "Optional service account email of the private CLI test VM granted roles/run.invoker on both Cloud Run services."
  type        = string
  default     = ""
}

variable "admin_user_email" {
  description = "Optional admin user email granted roles/run.invoker on both Cloud Run services."
  type        = string
  default     = ""
}

variable "enable_gateway_mtls" {
  description = "When true, locks Cloud Run Gateway ingress to INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER, mounts MTLS_EDGE_SECRET from Secret Manager, and sets MTLS_TRUST_PROXY_HEADERS=true."
  type        = bool
  default     = false
}

variable "mtls_edge_secret" {
  description = "Shared ALB edge secret stored in Secret Manager and mounted into LiteLLM Gateway as MTLS_EDGE_SECRET when enable_gateway_mtls = true."
  type        = string
  default     = ""
  sensitive   = true
}

variable "allow_phase1_static_keys" {
  description = "Initial default for ALLOW_PHASE1_STATIC_KEYS on the Control Plane (false when enable_gateway_mtls = true)."
  type        = bool
  default     = true
}

variable "enable_weekly_finops_digest" {
  description = "When true, provisions a Cloud Scheduler job posting POST /api/v1/analytics/digest/send weekly."
  type        = bool
  default     = false
}

variable "weekly_finops_digest_schedule" {
  description = "Cron schedule for the weekly Executive FinOps Digest."
  type        = string
  default     = "0 8 * * 1"
}

variable "alert_push_sa_email" {
  description = "Service account Pub/Sub signs in with when it delivers budget alerts to the Gateway (from modules/security)."
  type        = string
}

variable "smtp_host" {
  description = "Mail server that sends alert emails. Empty turns SMTP off."
  type        = string
  default     = ""
}

variable "smtp_port" {
  description = "Port of the mail server."
  type        = number
  default     = 587
}

variable "smtp_user" {
  description = "User name for the mail server. Empty for a server without a sign-in."
  type        = string
  default     = ""
}

variable "smtp_from" {
  description = "Address that alert emails come from."
  type        = string
  default     = ""
}

variable "smtp_password_secret_id" {
  description = "Existing Secret Manager secret (strictly prefixed with 'agy-') that holds the mail server password."
  type        = string
  default     = ""

  validation {
    condition     = var.smtp_password_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.smtp_password_secret_id))
    error_message = "smtp_password_secret_id must be empty or start with 'agy-'."
  }
}

variable "alert_email_webhook_url_secret_id" {
  description = "Existing Secret Manager secret (strictly prefixed with 'agy-') holding the HTTPS alert email webhook URL, mounted as ALERT_EMAIL_WEBHOOK_URL on Control Plane and maintenance job."
  type        = string
  default     = ""

  validation {
    condition     = var.alert_email_webhook_url_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.alert_email_webhook_url_secret_id))
    error_message = "alert_email_webhook_url_secret_id must be empty or start with 'agy-'."
  }
}

variable "alert_email_webhook_token_secret_id" {
  description = "Existing Secret Manager secret (strictly prefixed with 'agy-') that holds the bearer token for alert_email_webhook_url_secret_id."
  type        = string
  default     = ""

  validation {
    condition     = var.alert_email_webhook_token_secret_id == "" || can(regex("^agy-[A-Za-z0-9_-]+$", var.alert_email_webhook_token_secret_id))
    error_message = "alert_email_webhook_token_secret_id must be empty or start with 'agy-'."
  }
}

variable "enable_scim_relay" {
  description = "When true, the Gateway passes /scim/v2 calls from an outside identity provider on to the Control Plane."
  type        = bool
  default     = false
}

variable "eval_runner_image" {
  description = "Image of the evaluation runner job. Empty means no job."
  type        = string
  default     = ""
}

variable "eval_runner_sa_email" {
  description = "Service account of the evaluation runner job. It must have no roles."
  type        = string
  default     = ""
}

variable "cloud_run_deletion_protection" {
  description = "Protect litellm_gateway and control_plane Cloud Run v2 services from accidental deletion (defaults to true in ha_prod, false in pilot)."
  type        = bool
  default     = true
}

variable "enable_external_alb" {
  description = "When true, locks Gateway and Control Plane ingress to INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER and sets TRUSTED_PROXY_HOPS >= 2."
  type        = bool
  default     = false
}

variable "secret_replication_locations" {
  description = "GCP regions for user-managed Secret Manager replication on runtime secrets (defaults to [var.region]; pass [] for legacy automatic replication)."
  type        = list(string)
  default     = null
  nullable    = true
}

variable "secret_cmek_key_id" {
  description = "Optional Cloud KMS CryptoKey resource ID for runtime Secret Manager CMEK encryption at rest."
  type        = string
  default     = ""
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

variable "vertex_default_location" {
  description = "Optional default Vertex AI location wired to VERTEX_DEFAULT_LOCATION on litellm_gateway (e.g. 'us-central1', 'europe-west4', or 'global'). Empty delegates to gateway/entrypoint.sh."
  type        = string
  default     = ""
}

variable "strict_data_residency" {
  description = "When true, passes STRICT_DATA_RESIDENCY=true to litellm_gateway so unset VERTEX_DEFAULT_LOCATION stays regional."
  type        = bool
  default     = false
}

variable "cloud_sql_server_ca_cert" {
  description = "PEM-encoded Cloud SQL server CA certificate wired to PG_CA_CERT (and PGSSLMODE=verify-ca on Node.js workloads)."
  type        = string
  default     = ""
}

variable "gateway_pg_ssl_mode" {
  description = "PGSSLMODE for LiteLLM Gateway and Prisma migration job (defaults to 'require' until gateway/entrypoint.sh materializes PG_CA_CERT to sslrootcert)."
  type        = string
  default     = "require"

  validation {
    condition     = contains(["require", "verify-ca", "verify-full"], var.gateway_pg_ssl_mode)
    error_message = "gateway_pg_ssl_mode must be 'require', 'verify-ca', or 'verify-full'."
  }
}

variable "enable_litellm_prisma_migrate_job" {
  description = "When true, provisions agy-litellm-prisma-migrate-job-<env> and sets DISABLE_SCHEMA_UPDATE=true on serving litellm_gateway instances."
  type        = bool
  default     = false
}

variable "gateway_otel_traces_sampler_arg" {
  description = "Optional OpenTelemetry sampler argument wired to OTEL_TRACES_SAMPLER_ARG (e.g. '0.1' for parentbased_traceidratio)."
  type        = string
  default     = ""
}

variable "control_plane_max_concurrency" {
  description = "Maximum concurrent requests per Cloud Run Control Plane instance."
  type        = number
  default     = 80

  validation {
    condition     = var.control_plane_max_concurrency >= 1 && var.control_plane_max_concurrency <= 1000
    error_message = "control_plane_max_concurrency must be between 1 and 1000."
  }
}

variable "control_plane_cpu_idle" {
  description = "Whether Cloud Run throttles Control Plane CPU between requests (default true; background maintenance and IdP sync run in dedicated jobs)."
  type        = bool
  default     = true
}

variable "bq_max_bytes_billed_usage" {
  description = "Optional per-query BigQuery bytes-billed cap wired to BQ_MAX_BYTES_BILLED_USAGE."
  type        = number
  default     = null
  nullable    = true

  validation {
    condition     = var.bq_max_bytes_billed_usage == null ? true : (var.bq_max_bytes_billed_usage >= 1048576 && floor(var.bq_max_bytes_billed_usage) == var.bq_max_bytes_billed_usage)
    error_message = "bq_max_bytes_billed_usage must be null or a whole number >= 1048576 (1 MiB)."
  }
}

variable "bq_max_bytes_billed_audit" {
  description = "Optional per-query BigQuery bytes-billed cap wired to BQ_MAX_BYTES_BILLED_AUDIT."
  type        = number
  default     = null
  nullable    = true

  validation {
    condition     = var.bq_max_bytes_billed_audit == null ? true : (var.bq_max_bytes_billed_audit >= 1048576 && floor(var.bq_max_bytes_billed_audit) == var.bq_max_bytes_billed_audit)
    error_message = "bq_max_bytes_billed_audit must be null or a whole number >= 1048576 (1 MiB)."
  }
}

variable "iap_jwt_audience" {
  description = "Optional comma-separated allowed aud values wired to IAP_JWT_AUDIENCE on Control Plane for strict X-Goog-IAP-JWT-Assertion verification."
  type        = string
  default     = ""
}

variable "allow_insecure_dev_open_in_prod" {
  description = "Explicit opt-in flag wired to ALLOW_INSECURE_DEV_OPEN_IN_PROD (only allowed together with enable_control_plane_iap = true for isolated demos)."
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
