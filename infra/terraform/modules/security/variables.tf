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
