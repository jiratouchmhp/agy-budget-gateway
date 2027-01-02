variable "project_id" {
  description = "Google Cloud project ID for service accounts, IAM, KMS CMEK, and Secret Manager."
  type        = string
}

variable "region" {
  description = "GCP region for the Cloud KMS keyring and SOC prompt-audit CMEK key."
  type        = string
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, prod)."
  type        = string
}

variable "enable_test_vm" {
  description = "When true, provisions a dedicated least-privilege service account for the private Antigravity CLI test VM."
  type        = bool
  default     = false
}

variable "admin_user_email" {
  description = "Optional admin user email granted roles/iam.serviceAccountTokenCreator on idp_sync_sa for programmatic IAP verification."
  type        = string
  default     = ""
}

variable "enable_console_soc_audit_viewer" {
  description = "When true, grants control_plane_sa roles/cloudkms.cryptoKeyDecrypter on the SOC prompt-audit CMEK key so admins can view redacted SOC logs in the Console."
  type        = bool
  default     = true
}

variable "enable_model_garden_management" {
  description = "When true (default), creates the least-privilege custom IAM role agyModelGardenEnabler_<env> (7 exact Vertex AI & Service Usage permissions) bound exclusively to control_plane_sa for 1-click Model Garden MaaS enablement."
  type        = bool
  default     = true
}

variable "external_provider_secret_ids" {
  description = "Optional list of customer-managed Secret Manager secret IDs (strictly prefixed with 'agy-ext-') granted least-privilege roles/secretmanager.secretAccessor to gateway_sa and metadata-only roles/secretmanager.viewer to control_plane_sa."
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

variable "idp_client_secret_ids" {
  description = "Optional list of customer-managed Secret Manager secret IDs (strictly prefixed with 'agy-idp-' or 'agy-oidc-') granted least-privilege roles/secretmanager.secretAccessor to control_plane_sa for per-source IdP client secrets (e.g., Entra ID, Okta, ThaID)."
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

variable "enable_eval_runner" {
  description = "Create the service account of the evaluation runner job. It gets no roles."
  type        = bool
  default     = false
}

variable "secret_replication_locations" {
  description = "GCP regions for user-managed Secret Manager replication (defaults to [var.region] for data residency). Pass [] to opt into legacy global automatic replication."
  type        = list(string)
  default     = null
  nullable    = true
}

variable "secret_cmek_key_id" {
  description = "Optional Cloud KMS CryptoKey resource ID for Secret Manager CMEK encryption at rest (use with a single-region secret_replication_locations entry; leave empty for Google-managed encryption)."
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

variable "custom_control_plane_secret_ids" {
  description = "Optional list of custom-override Secret Manager secret IDs (strictly prefixed with 'agy-') granted roles/secretmanager.secretAccessor to control_plane_sa."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for secret_id in var.custom_control_plane_secret_ids :
      can(regex("^agy-[A-Za-z0-9_-]+$", secret_id))
    ])
    error_message = "Every entry in custom_control_plane_secret_ids must start with 'agy-' and contain only letters, digits, underscores, or hyphens."
  }
}
