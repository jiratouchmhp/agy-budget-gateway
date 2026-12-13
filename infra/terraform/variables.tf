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
  description = "When true and internal_alb_ssl_certificate_id is empty, creates an internal Root CA, Regional SSL certificate, and Private Cloud DNS zone (corp.internal)."
  type        = bool
  default     = false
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
  description = "Cloud SQL PostgreSQL availability type ('REGIONAL' for prod HA or 'ZONAL' for cost-optimized pilots/Argolis)."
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

variable "pg_deletion_protection" {
  description = "Protect the Cloud SQL PostgreSQL instance from accidental deletion (set false only for temporary pilots)."
  type        = bool
  default     = true
}

variable "redis_tier" {
  description = "Memorystore for Redis service tier ('STANDARD_HA' for prod HA or 'BASIC' for cost-optimized pilots/Argolis)."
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

variable "gateway_public_url" {
  description = "Private corporate HTTPS URL for the Antigravity Gateway (used in generated MDM snippets)."
  type        = string
  default     = "https://agy-gateway.corp.internal"
}

variable "control_plane_public_url" {
  description = "Private corporate HTTPS URL for the Admin Console & Top-Up Portal (linked in HTTP 429 budget errors)."
  type        = string
  default     = "https://ai-portal.corp.internal"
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
  description = "When true, keeps Cloud Run IAM invoker enforcement ON and uses X-Serverless-Authorization with zero Argolis S0 org policy overrides. When false, sets invoker_iam_disabled = true (no public IAM bindings)."
  type        = bool
  default     = false
}

variable "admin_user_email" {
  description = "Optional admin user email (e.g., admin@jiratouch.altostrat.com) granted roles/run.invoker and BigQuery dataset READER roles."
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

variable "idp_provider" {
  description = "Primary enterprise IdP adapter ('entra_id' or 'gcp_cloud_identity')."
  type        = string
  default     = "entra_id"

  validation {
    condition     = contains(["entra_id", "gcp_cloud_identity"], var.idp_provider)
    error_message = "idp_provider must be either 'entra_id' or 'gcp_cloud_identity'."
  }
}

variable "oidc_issuer_url" {
  description = "OIDC Issuer URL (e.g., https://login.microsoftonline.com/<TENANT_ID>/v2.0 or https://accounts.google.com)."
  type        = string
}

variable "oidc_client_id" {
  description = "OIDC Application Client ID."
  type        = string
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
  description = "Compute Engine zone for the optional private Antigravity CLI test VM."
  type        = string
  default     = "asia-southeast1-b"
}

variable "test_vm_machine_type" {
  description = "Compute Engine machine type for the optional private Antigravity CLI test VM."
  type        = string
  default     = "e2-standard-2"
}
