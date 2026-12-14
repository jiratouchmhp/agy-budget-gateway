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
