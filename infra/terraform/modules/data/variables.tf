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
  description = "Cloud SQL PostgreSQL availability type ('REGIONAL' for prod HA or 'ZONAL' for cost-optimized pilots)."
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
  description = "Memorystore for Redis service tier ('STANDARD_HA' for prod HA or 'BASIC' for cost-optimized pilots)."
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
  description = "Explicit PostgreSQL max_connections database flag applied to the primary Cloud SQL instance and optional DR replica (defaults to 600 for ha_prod). Changing this flag briefly restarts the instance."
  type        = number
  default     = 600

  validation {
    condition     = var.cloud_sql_max_connections >= 14 && var.cloud_sql_max_connections <= 262142 && floor(var.cloud_sql_max_connections) == var.cloud_sql_max_connections
    error_message = "cloud_sql_max_connections must be a whole number between 14 and 262142."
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
