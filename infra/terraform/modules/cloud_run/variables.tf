variable "project_id" {
  description = "Google Cloud project ID hosting Cloud Run services and Cloud Scheduler."
  type        = string
}

variable "region" {
  description = "GCP region for Cloud Run services and Cloud Scheduler."
  type        = string
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, prod)."
  type        = string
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

variable "secret_ids" {
  description = "Map of logical secret names to Secret Manager secret IDs (from modules/security)."
  type        = map(string)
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

variable "soc_audit_table_fqn" {
  description = "Fully-qualified BigQuery table for CMEK-encrypted redacted SOC prompt audit events."
  type        = string
}

variable "idp_provider" {
  description = "Active enterprise IdP adapter ('entra_id' or 'gcp_cloud_identity')."
  type        = string
}

variable "oidc_issuer_url" {
  description = "OIDC issuer URL for Entra ID or Google Cloud Identity."
  type        = string
}

variable "oidc_client_id" {
  description = "OIDC application client ID."
  type        = string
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
  description = "When true, keeps Cloud Run IAM invoker enforcement ON (invoker_iam_disabled = false) using X-Serverless-Authorization with zero Argolis S0 org policy overrides. When false, sets invoker_iam_disabled = true (no public IAM bindings)."
  type        = bool
  default     = false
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
