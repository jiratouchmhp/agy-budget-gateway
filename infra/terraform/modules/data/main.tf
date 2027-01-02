# ------------------------------------------------------------------------------
# Cloud SQL PostgreSQL 16 (Private IP Only, SSL Enforced, PITR, Query Insights)
# ------------------------------------------------------------------------------
resource "google_sql_database_instance" "agy_pg" {
  project             = var.project_id
  name                = "agy-budget-pg-${var.environment}"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = var.deletion_protection
  encryption_key_name = var.sql_encryption_key_name != "" ? var.sql_encryption_key_name : null

  settings {
    edition               = "ENTERPRISE"
    tier                  = var.pg_tier
    availability_type     = var.pg_availability_type
    disk_autoresize       = true
    disk_autoresize_limit = var.sql_disk_autoresize_limit_gb

    database_flags {
      name  = "max_connections"
      value = tostring(var.cloud_sql_max_connections)
    }

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = var.psa_network_id
      enable_private_path_for_google_cloud_services = true
      ssl_mode                                      = "ENCRYPTED_ONLY"
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = var.sql_transaction_log_retention_days

      backup_retention_settings {
        retained_backups = var.sql_backup_retained_count
        retention_unit   = "COUNT"
      }
    }

    maintenance_window {
      day          = 7 # Sunday (1 = Monday .. 7 = Sunday)
      hour         = 3 # 03:00 UTC
      update_track = "stable"
    }

    insights_config {
      query_insights_enabled  = var.sql_enable_query_insights
      query_string_length     = 1024
      record_application_tags = var.sql_enable_query_insights
      record_client_address   = var.sql_enable_query_insights
    }
  }
}

# ------------------------------------------------------------------------------
# Optional Cross-Region Cloud SQL DR Read/Failover Replica
# ------------------------------------------------------------------------------
# Promotable out-of-region PostgreSQL 16 replica over Private Service Access.
# Automated backup_configuration is intentionally omitted (Cloud SQL disallows
# automated backups on read replicas) and maintenance is staggered 1h after the
# primary instance. Regional CMEK keys are bound to a single region, so DR
# replicas use Google-managed encryption unless configured with a DR-region key.
resource "google_sql_database_instance" "control_plane_dr_replica" {
  count                = var.enable_sql_dr_replica && var.sql_dr_replica_region != "" ? 1 : 0
  project              = var.project_id
  name                 = "agy-budget-pg-dr-${var.environment}"
  database_version     = "POSTGRES_16"
  region               = var.sql_dr_replica_region
  master_instance_name = google_sql_database_instance.agy_pg.name
  deletion_protection  = var.deletion_protection

  settings {
    edition               = "ENTERPRISE"
    tier                  = var.pg_tier
    availability_type     = "ZONAL"
    disk_autoresize       = true
    disk_autoresize_limit = var.sql_disk_autoresize_limit_gb

    # PostgreSQL hot standby requires replica max_connections >= primary max_connections.
    database_flags {
      name  = "max_connections"
      value = tostring(var.cloud_sql_max_connections)
    }

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = var.psa_network_id
      enable_private_path_for_google_cloud_services = true
      ssl_mode                                      = "ENCRYPTED_ONLY"
    }

    maintenance_window {
      day          = 7 # Sunday (staggered 1h after primary)
      hour         = 4 # 04:00 UTC
      update_track = "stable"
    }

    insights_config {
      query_insights_enabled  = var.sql_enable_query_insights
      query_string_length     = 1024
      record_application_tags = var.sql_enable_query_insights
      record_client_address   = var.sql_enable_query_insights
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

# NOTE (Terraform state hygiene & credential rotation):
# In production, store Terraform state in a CMEK-encrypted remote GCS backend.
# Application DB password rotation is managed out-of-band via Secret Manager
# rotation workflows or Cloud SQL IAM authentication (protected by
# `lifecycle.ignore_changes = [password]` on `google_sql_user.agy_app`).
# CI currently pins Terraform 1.10.5 (pre-ephemeral/password_wo); once upgraded
# to Terraform >= 1.11 and google provider >= 6.23, migrate to an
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

  # Rotate passwords via Secret Manager / Cloud SQL IAM out-of-band so Terraform
  # applies never overwrite rotated credentials or introduce secret drift.
  lifecycle {
    ignore_changes = [password]
  }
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
  customer_managed_key    = var.redis_customer_managed_key != "" ? var.redis_customer_managed_key : null

  # Fail writes loudly instead of silently evicting budget, revocation, or replay-protection keys.
  redis_configs = {
    "maxmemory-policy" = "noeviction"
  }

  dynamic "persistence_config" {
    for_each = var.redis_enable_rdb_persistence ? [1] : []
    content {
      persistence_mode    = "RDB"
      rdb_snapshot_period = "TWELVE_HOURS"
    }
  }

  maintenance_policy {
    weekly_maintenance_window {
      day = "SUNDAY"
      start_time {
        hours   = 4
        minutes = 0
        seconds = 0
        nanos   = 0
      }
    }
  }
}
