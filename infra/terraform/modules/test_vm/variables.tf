variable "project_id" {
  description = "Google Cloud project ID hosting the private Antigravity CLI test VM."
  type        = string
}

variable "zone" {
  description = "Compute Engine zone for the private Antigravity CLI test VM."
  type        = string
  default     = "asia-southeast1-b"
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, staging, prod)."
  type        = string
}

variable "machine_type" {
  description = "Compute Engine machine type for the private test VM."
  type        = string
  default     = "e2-standard-2"
}

variable "vpc_id" {
  description = "Private VPC network ID (from modules/networking)."
  type        = string
}

variable "subnet_id" {
  description = "Private subnet ID (from modules/networking)."
  type        = string
}

variable "service_account_email" {
  description = "Least-privilege service account email attached to the test VM (from modules/security)."
  type        = string
}

variable "internal_ca_cert_pem" {
  description = "PEM-encoded Internal Root CA certificate written to /etc/antigravity/corp-ca.pem."
  type        = string
  default     = ""
}

variable "gateway_public_url" {
  description = "Private corporate HTTPS URL for the Antigravity Gateway (AGY_REMOTE_GATEWAY_URL)."
  type        = string
}

variable "control_plane_public_url" {
  description = "Private corporate HTTPS URL for the Control Plane & Admin UI (AGY_CONTROL_PLANE_URL)."
  type        = string
}

variable "gateway_service_uri" {
  description = "Cloud Run URI of the LiteLLM Gateway used as AGY_CLOUD_RUN_INVOKER_AUDIENCE."
  type        = string
}

variable "control_plane_service_uri" {
  description = "Cloud Run URI of the Control Plane used as AGY_CONTROL_PLANE_INVOKER_AUDIENCE."
  type        = string
}

variable "agy_installer_sha256" {
  description = "Optional lowercase 64-char SHA-256 digest verifying the agy CLI installer script before executing as root on the test VM. Leave empty to skip unattended download."
  type        = string
  default     = ""

  validation {
    condition     = var.agy_installer_sha256 == "" || can(regex("^[a-f0-9]{64}$", var.agy_installer_sha256))
    error_message = "agy_installer_sha256 must be empty or a 64-character lowercase hexadecimal SHA-256 digest."
  }
}
