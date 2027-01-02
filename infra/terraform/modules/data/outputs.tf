output "cloud_sql_instance_name" {
  description = "Cloud SQL PostgreSQL 16 instance name."
  value       = google_sql_database_instance.agy_pg.name
}

output "cloud_sql_connection_name" {
  description = "Cloud SQL connection name (project:region:instance)."
  value       = google_sql_database_instance.agy_pg.connection_name
}

output "cloud_sql_private_ip" {
  description = "Private IPv4 address of the Cloud SQL PostgreSQL 16 instance."
  value       = google_sql_database_instance.agy_pg.private_ip_address
}

output "cloud_sql_server_ca_cert" {
  description = "PEM-encoded server CA certificate for TLS verification (verify-ca) against Cloud SQL PostgreSQL 16."
  value       = try(google_sql_database_instance.agy_pg.server_ca_cert[0].cert, "")
}

output "dr_replica_private_ip" {
  description = "Private IPv4 address of the optional cross-region Cloud SQL PostgreSQL DR replica (empty when enable_sql_dr_replica is false or sql_dr_replica_region is unset)."
  value       = try(google_sql_database_instance.control_plane_dr_replica[0].private_ip_address, "")
}

output "litellm_db_name" {
  description = "PostgreSQL database name reserved for LiteLLM OSS virtual keys and spend state."
  value       = google_sql_database.litellm_db.name
}

output "control_plane_db_name" {
  description = "PostgreSQL database name reserved for the hierarchical budget & IdP Control Plane."
  value       = google_sql_database.control_plane_db.name
}

output "pg_user_name" {
  description = "Provisioned Cloud SQL PostgreSQL application username (exported after google_sql_user completes)."
  value       = google_sql_user.agy_app.name
}

output "redis_host" {
  description = "Private IPv4 address of the Memorystore Redis 7.2 instance."
  value       = google_redis_instance.agy_budget_redis.host
}

output "redis_port" {
  description = "TCP port of the Memorystore Redis 7.2 instance."
  value       = google_redis_instance.agy_budget_redis.port
}

output "redis_auth_string" {
  description = "Generated AUTH password for the Memorystore Redis 7.2 instance."
  value       = google_redis_instance.agy_budget_redis.auth_string
  sensitive   = true
}

output "redis_server_ca_cert" {
  description = "PEM-encoded server CA certificate for TLS verification against Memorystore Redis 7.2."
  value       = try(google_redis_instance.agy_budget_redis.server_ca_certs[0].cert, "")
}
