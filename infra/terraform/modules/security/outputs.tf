output "gateway_sa_email" {
  description = "Email of the least-privilege LiteLLM OSS Gateway service account."
  value       = google_service_account.gateway_sa.email
}

output "control_plane_sa_email" {
  description = "Email of the least-privilege Control Plane & Token Broker service account."
  value       = google_service_account.control_plane_sa.email
}

output "idp_sync_sa_email" {
  description = "Email of the dedicated Cloud Scheduler IdP directory sync service account."
  value       = google_service_account.idp_sync_sa.email
}

output "soc_audit_cmek_key_id" {
  description = "Cloud KMS crypto key ID exported after the BigQuery encryption SA IAM grant completes."
  value       = google_kms_crypto_key_iam_member.bq_cmek_encrypter.crypto_key_id
}

output "secret_ids" {
  description = "Map of logical secret names to provisioned Secret Manager secret IDs."
  value = {
    for name, secret in google_secret_manager_secret.secrets : name => secret.secret_id
  }
}

output "test_vm_sa_email" {
  description = "Email of the optional private Antigravity CLI test VM service account (empty when enable_test_vm is false)."
  value       = var.enable_test_vm ? google_service_account.test_vm_sa[0].email : ""
}
