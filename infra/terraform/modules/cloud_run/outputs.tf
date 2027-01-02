output "gateway_service_uri" {
  description = "Internal Cloud Run URI for the LiteLLM OSS Gateway."
  value       = google_cloud_run_v2_service.litellm_gateway.uri
}

output "control_plane_service_uri" {
  description = "Internal Cloud Run URI for the Control Plane API & compiled React Admin UI."
  value       = google_cloud_run_v2_service.control_plane.uri
}

output "idp_sync_scheduler_job_id" {
  description = "Resource ID of the 15-minute Cloud Scheduler IdP offboarding sync job."
  value       = google_cloud_scheduler_job.idp_directory_sync.id
}

output "idp_sync_job_name" {
  description = "Cloud Run v2 Job name executing 15-minute IdP directory sync in multi_device or IAP mode (empty otherwise)."
  value       = try(google_cloud_run_v2_job.idp_directory_sync[0].name, "")
}

output "bootstrap_reset_job_name" {
  description = "Cloud Run v2 Job name for cleanly purging demo rows and re-bootstrapping starter configuration (empty when enable_bootstrap_reset_job is false)."
  value       = try(google_cloud_run_v2_job.bootstrap_reset[0].name, "")
}

output "control_plane_sa_email" {
  description = "Control Plane service account email (used for Google Admin Console Cloud Identity Groups Reader assignment)."
  value       = var.control_plane_sa_email
}

output "maintenance_job_name" {
  description = "Cloud Run job that checks for unusual spend, removes old prompt records, and closes finished top-ups every hour."
  value       = google_cloud_run_v2_job.maintenance.name
}

output "eval_runner_job_name" {
  description = "Cloud Run job that runs model evaluations (empty when it is not deployed)."
  value       = try(google_cloud_run_v2_job.eval_runner[0].name, "")
}

output "litellm_prisma_migrate_job_name" {
  description = "Optional pre-rollout LiteLLM Prisma schema migration Cloud Run job name (empty when enable_litellm_prisma_migrate_job is false)."
  value       = try(google_cloud_run_v2_job.litellm_prisma_migrate[0].name, "")
}

output "alert_push_base_url" {
  description = "Cloud Run address of the Gateway for budget alert deliveries (exported once the Gateway and the Control Plane are ready to take them)."
  value       = google_cloud_run_v2_service.litellm_gateway.uri
  depends_on = [
    google_cloud_run_v2_service.control_plane,
    google_cloud_run_v2_service_iam_member.gateway_alert_push_invoker,
  ]
}
