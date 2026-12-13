variable "project_id" {
  description = "Google Cloud project ID hosting Cloud SQL PostgreSQL and Memorystore Redis."
  type        = string
}

variable "region" {
  description = "GCP region for the Regional HA Cloud SQL instance and Standard HA Memorystore Redis instance."
  type        = string
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, prod)."
  type        = string
}

variable "psa_network_id" {
  description = "VPC network ID exported after Private Service Access peering completes (from modules/networking)."
  type        = string
}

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
  description = "PostgreSQL application database username provisioned via google_sql_user."
  type        = string
  default     = "agy"
}

variable "pg_password_secret_id" {
  description = "Secret Manager secret ID storing the PostgreSQL password for var.pg_user (from modules/security)."
  type        = string
}

variable "deletion_protection" {
  description = "Enable deletion protection on the Cloud SQL PostgreSQL instance (set false only for ephemeral pilots)."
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
  description = "Memorystore for Redis 7.2 memory size in GiB."
  type        = number
  default     = 4
}
