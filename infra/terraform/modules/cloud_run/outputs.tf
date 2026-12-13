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
