# ------------------------------------------------------------------------------
# Cloud SQL PostgreSQL 16 (Private IP Only, SSL Enforced, PITR)
# ------------------------------------------------------------------------------
resource "google_sql_database_instance" "agy_pg" {
  project             = var.project_id
  name                = "agy-budget-pg-${var.environment}"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = var.deletion_protection

  settings {
    edition           = "ENTERPRISE"
    tier              = var.pg_tier
    availability_type = var.pg_availability_type

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = var.psa_network_id
      enable_private_path_for_google_cloud_services = true
      ssl_mode                                      = "ENCRYPTED_ONLY"
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
    }
  }
}

resource "google_sql_database" "litellm_db" {
  project  = var.project_id
  name     = "litellm"
  instance = google_sql_database_instance.agy_pg.name
}

resource "google_sql_database" "control_plane_db" {
  project  = var.project_id
  name     = "agy_control_plane"
  instance = google_sql_database_instance.agy_pg.name
}

# NOTE (Terraform state hygiene):
# In production, store Terraform state in a CMEK-encrypted remote GCS backend.
# Once standardized on Terraform >= 1.11 and google provider >= 6.23, migrate
# `data.google_secret_manager_secret_version.pg_password` + `password` to an
# `ephemeral "google_secret_manager_secret_version"` with `password_wo` /
# `password_wo_version` so DB passwords never persist in terraform.tfstate.
data "google_secret_manager_secret_version" "pg_password" {
  project = var.project_id
  secret  = var.pg_password_secret_id
}

resource "google_sql_user" "agy_app" {
  project  = var.project_id
  name     = var.pg_user
  instance = google_sql_database_instance.agy_pg.name
  password = data.google_secret_manager_secret_version.pg_password.secret_data
}

# ------------------------------------------------------------------------------
# Memorystore for Redis 7.2 (TLS + AUTH, Private Service Access)
# ------------------------------------------------------------------------------
# Powers sub-2ms atomic 5-scope micro-USD budget Lua checks (user_daily,
# user_monthly, team_monthly, bu_monthly, org_monthly).
resource "google_redis_instance" "agy_budget_redis" {
  project                 = var.project_id
  name                    = "agy-budget-redis-${var.environment}"
  tier                    = var.redis_tier
  memory_size_gb          = var.redis_memory_size_gb
  region                  = var.region
  authorized_network      = var.psa_network_id
  connect_mode            = "PRIVATE_SERVICE_ACCESS"
  redis_version           = "REDIS_7_2"
  auth_enabled            = true
  transit_encryption_mode = "SERVER_AUTHENTICATION"
}
