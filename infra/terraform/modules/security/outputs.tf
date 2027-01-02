output "gateway_sa_email" {
  description = "Email of the least-privilege LiteLLM OSS Gateway service account (exported after project & secret IAM grants complete)."
  value       = google_service_account.gateway_sa.email
  depends_on = [
    google_project_iam_member.gateway_iam,
    google_secret_manager_secret_iam_member.gateway_secret_access,
    google_secret_manager_secret_iam_member.gateway_external_provider_secret_access,
  ]
}

output "control_plane_sa_email" {
  description = "Email of the least-privilege Control Plane & Token Broker service account (exported after project, custom role, secret & optional KMS IAM grants complete)."
  value       = google_service_account.control_plane_sa.email
  depends_on = [
    google_project_iam_member.control_plane_iam,
    google_project_iam_member.control_plane_model_garden_enabler,
    google_secret_manager_secret_iam_member.control_plane_secret_access,
    google_secret_manager_secret_iam_member.control_plane_external_provider_secret_viewer,
    google_secret_manager_secret_iam_member.control_plane_idp_client_secret_access,
    google_secret_manager_secret_iam_member.control_plane_custom_override_secret_access,
    google_kms_crypto_key_iam_member.control_plane_soc_cmek_decrypter,
  ]
}

output "model_garden_enabler_role_name" {
  description = "Full project custom IAM role name for least-privilege Vertex AI Model Garden MaaS enablement (empty when enable_model_garden_management is false)."
  value       = var.enable_model_garden_management ? google_project_iam_custom_role.model_garden_enabler[0].name : ""
  depends_on = [
    google_project_iam_member.control_plane_model_garden_enabler,
  ]
}

output "idp_sync_sa_email" {
  description = "Email of the dedicated Cloud Scheduler IdP directory sync service account (exported after scheduler tokenCreator grant completes)."
  value       = google_service_account.idp_sync_sa.email
  depends_on = [
    google_project_iam_member.idp_sync_iam,
    google_service_account_iam_member.cloudscheduler_idp_sync_token_creator,
  ]
}

output "alert_push_sa_email" {
  description = "Email of the service account Pub/Sub uses to deliver budget alerts to the Gateway."
  value       = google_service_account.alert_push_sa.email
}

output "eval_runner_sa_email" {
  description = "Email of the evaluation runner service account, which has no roles (empty when the runner is not deployed)."
  value       = try(google_service_account.eval_runner_sa[0].email, "")
}

output "soc_audit_cmek_key_id" {
  description = "Cloud KMS crypto key ID exported after the BigQuery encryption SA IAM grant completes."
  value       = google_kms_crypto_key_iam_member.bq_cmek_encrypter.crypto_key_id
}

output "secret_ids" {
  description = "Map of logical secret names to provisioned Secret Manager secret IDs (exported after SA secretAccessor IAM grants complete)."
  value = {
    for name, secret in google_secret_manager_secret.secrets : name => secret.secret_id
  }
  depends_on = [
    google_secret_manager_secret_iam_member.gateway_secret_access,
    google_secret_manager_secret_iam_member.control_plane_secret_access,
  ]
}

output "gateway_secret_ids" {
  description = "Map of Gateway secret names to canonical Secret Manager secret resource IDs (exported after gateway_sa secretAccessor bindings complete)."
  value = {
    for name in local.gateway_secret_names : name => "projects/${var.project_id}/secrets/${google_secret_manager_secret.secrets[name].secret_id}"
  }
  depends_on = [
    google_secret_manager_secret_iam_member.gateway_secret_access,
  ]
}

output "control_plane_secret_ids" {
  description = "Map of Control Plane secret names to canonical Secret Manager secret resource IDs (exported after control_plane_sa secretAccessor bindings complete)."
  value = {
    for name in local.control_plane_secret_names : name => "projects/${var.project_id}/secrets/${google_secret_manager_secret.secrets[name].secret_id}"
  }
  depends_on = [
    google_secret_manager_secret_iam_member.control_plane_secret_access,
  ]
}

output "broker_signing_key_secret_id" {
  description = "Canonical Secret Manager secret resource ID for the Zero-Key-Exposure ES256 P-256 broker signing key (exported after control_plane_sa secretAccessor binding completes)."
  value       = "projects/${var.project_id}/secrets/${google_secret_manager_secret.secrets["agy-broker-signing-key"].secret_id}"
  depends_on = [
    google_secret_manager_secret_iam_member.control_plane_secret_access,
  ]
}

output "citizen_id_pepper_secret_id" {
  description = "Canonical Secret Manager secret resource ID for the HMAC-SHA256 citizen national ID pepper (exported after control_plane_sa secretAccessor binding completes)."
  value       = "projects/${var.project_id}/secrets/${google_secret_manager_secret.secrets["agy-citizen-id-pepper"].secret_id}"
  depends_on = [
    google_secret_manager_secret_iam_member.control_plane_secret_access,
  ]
}

output "mfa_encryption_key_secret_id" {
  description = "Canonical Secret Manager secret resource ID for the dedicated AES-256-GCM TOTP MFA encryption key (exported after control_plane_sa secretAccessor binding completes)."
  value       = "projects/${var.project_id}/secrets/${google_secret_manager_secret.secrets["agy-mfa-encryption-key"].secret_id}"
  depends_on = [
    google_secret_manager_secret_iam_member.control_plane_secret_access,
  ]
}

output "client_ip_hash_salt_secret_id" {
  description = "Canonical Secret Manager secret resource ID for the LiteLLM Gateway SOC client IP HMAC-SHA256 hash salt (exported after gateway_sa secretAccessor binding completes)."
  value       = "projects/${var.project_id}/secrets/${google_secret_manager_secret.secrets["agy-client-ip-hash-salt"].secret_id}"
  depends_on = [
    google_secret_manager_secret_iam_member.gateway_secret_access,
  ]
}

output "test_vm_sa_email" {
  description = "Email of the optional private Antigravity CLI test VM service account (empty when enable_test_vm is false)."
  value       = var.enable_test_vm ? google_service_account.test_vm_sa[0].email : ""
}

output "external_provider_secret_ids" {
  description = "Sorted list of customer-managed external provider Secret Manager secret IDs (`agy-ext-*`) bound to gateway_sa (secretAccessor) and control_plane_sa (viewer)."
  value       = sort(keys(google_secret_manager_secret_iam_member.gateway_external_provider_secret_access))
  depends_on = [
    google_secret_manager_secret_iam_member.gateway_external_provider_secret_access,
    google_secret_manager_secret_iam_member.control_plane_external_provider_secret_viewer,
  ]
}

output "idp_client_secret_ids" {
  description = "Sorted list of customer-managed per-source IdP client Secret Manager secret IDs (`agy-idp-*` or `agy-oidc-*`) bound to control_plane_sa (secretAccessor)."
  value       = sort(keys(google_secret_manager_secret_iam_member.control_plane_idp_client_secret_access))
  depends_on = [
    google_secret_manager_secret_iam_member.control_plane_idp_client_secret_access,
  ]
}
