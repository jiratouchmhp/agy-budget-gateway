output "access_mode" {
  description = "Active deployment access mode ('multi_device' or 'internal_vpc')."
  value       = var.access_mode
}

output "auth_mode" {
  description = "Active Control Plane authentication mode ('gcp_identity', 'oidc_sso', 'local_pilot', or legacy 'self_serve')."
  value       = var.auth_mode
}

output "gcp_directory_customer_id" {
  description = "Configured Google Workspace / Cloud Identity directory customer ID (e.g., C0xxxxxxx) for live Cloud Identity Groups API sync."
  value       = var.gcp_directory_customer_id
}

output "seed_mode" {
  description = "Active database seeding mode ('bootstrap', 'demo', or 'none')."
  value       = var.seed_mode
}

output "admin_console_url" {
  description = "Effective HTTPS URL for the Admin Console & Developer Portal (deterministic Cloud Run v2 HTTPS URL in multi_device mode, or corporate/custom URL)."
  value       = local.effective_control_plane_public_url
}

output "gateway_endpoint_url" {
  description = "Effective HTTPS URL for the LiteLLM Enterprise Gateway (deterministic Cloud Run v2 HTTPS URL in multi_device mode, or corporate/custom URL)."
  value       = local.effective_gateway_public_url
}

output "control_plane_iap_enabled" {
  description = "Whether Cloud Run built-in Identity-Aware Proxy (IAP) is enabled on the Control Plane Admin Console."
  value       = local.effective_enable_cp_iap
}

output "vpc_id" {
  description = "Private VPC network ID hosting the Antigravity Enterprise Gateway stack."
  value       = module.networking.vpc_id
}

output "vpc_name" {
  description = "Private VPC network name hosting the Antigravity Enterprise Gateway stack."
  value       = module.networking.vpc_name
}

output "internal_alb_url_map_id" {
  description = "Regional Internal HTTPS ALB URL map ID routing /v1beta/*, /v1beta1/*, /v1beta:*, /v1/*, /api/*, and / (empty when enable_internal_alb is false)."
  value       = module.networking.internal_alb_url_map_id
}

output "internal_alb_ip" {
  description = "Private IPv4 address of the Internal HTTPS ALB (populated when enable_internal_alb is true and an SSL cert is configured; empty otherwise)."
  value       = module.networking.internal_alb_ip
}

output "internal_ca_cert_pem" {
  description = "PEM-encoded self-signed Internal Root CA certificate (populated when enable_internal_alb and create_self_signed_internal_cert are true and internal_alb_ssl_certificate_id is empty)."
  value       = module.networking.internal_ca_cert_pem
}

output "gateway_service_uri" {
  description = "Cloud Run URI for the LiteLLM OSS Gateway."
  value       = module.cloud_run.gateway_service_uri
}

output "control_plane_service_uri" {
  description = "Cloud Run URI for the Control Plane API, Admin UI, and Phase 2 Token Broker."
  value       = module.cloud_run.control_plane_service_uri
}

output "idp_sync_scheduler_job_id" {
  description = "15-minute Cloud Scheduler job ID reconciling Entra ID / Cloud Identity offboarding."
  value       = module.cloud_run.idp_sync_scheduler_job_id
}

output "idp_sync_job_name" {
  description = "Cloud Run v2 Job name executing 15-minute IdP directory sync in multi_device or IAP mode (empty otherwise)."
  value       = module.cloud_run.idp_sync_job_name
}

output "maintenance_job_name" {
  description = "Cloud Run job that checks for unusual spend, removes old prompt records, and closes finished top-ups every hour."
  value       = module.cloud_run.maintenance_job_name
}

output "eval_runner_job_name" {
  description = "Cloud Run job that runs model evaluations (empty when it is not deployed)."
  value       = module.cloud_run.eval_runner_job_name
}

output "bootstrap_reset_job_name" {
  description = "Cloud Run v2 Job name for cleanly purging demo data and re-bootstrapping starter configuration."
  value       = module.cloud_run.bootstrap_reset_job_name
}

output "gateway_service_account_email" {
  description = "Service account authenticating upstream Model Garden calls."
  value       = module.security.gateway_sa_email
}

output "control_plane_service_account_email" {
  description = "Service account running the Control Plane and Token Broker."
  value       = module.security.control_plane_sa_email
}

output "control_plane_sa_email" {
  description = "Control Plane service account email (used for Google Admin Console Cloud Identity Groups Reader assignment)."
  value       = module.security.control_plane_sa_email
}

output "idp_sync_service_account_email" {
  description = "Service account used by Cloud Scheduler OIDC tokens to invoke /api/v1/identity/sync."
  value       = module.security.idp_sync_sa_email
}

output "cloud_sql_connection_name" {
  description = "Cloud SQL PostgreSQL 16 connection name."
  value       = module.data.cloud_sql_connection_name
}

output "cloud_sql_private_ip" {
  description = "Private IP of the Cloud SQL PostgreSQL 16 instance."
  value       = module.data.cloud_sql_private_ip
}

output "redis_host" {
  description = "Private Memorystore Redis 7.2 IP for atomic hierarchical budget counters."
  value       = module.data.redis_host
}

output "bigquery_finops_dataset" {
  description = "Metadata-only FinOps & chargeback BigQuery dataset."
  value       = module.observability.finops_dataset_id
}

output "bigquery_soc_audit_dataset" {
  description = "CMEK-encrypted, Model Armor-redacted prompt audit BigQuery dataset (SOC IAM only)."
  value       = module.observability.soc_audit_dataset_id
}

output "budget_alerts_topic" {
  description = "Pub/Sub topic receiving 70%/85%/90%/100% hierarchical budget threshold events."
  value       = module.observability.budget_alerts_topic_id
}

output "budget_alerts_dlq_subscription" {
  description = "Subscription holding budget alerts that could not be delivered."
  value       = module.observability.budget_alerts_dlq_subscription_name
}

output "budget_alerts_dlq_topic" {
  description = "Dead-letter Pub/Sub topic for failed budget alert deliveries."
  value       = module.observability.budget_alerts_dlq_topic_id
}

output "test_vm_name" {
  description = "Name of the optional private IAP-accessible Antigravity CLI test VM (empty when enable_test_vm is false)."
  value       = try(module.test_vm[0].vm_name, "")
}

output "test_vm_zone" {
  description = "Compute Engine zone of the optional private Antigravity CLI test VM (empty when enable_test_vm is false)."
  value       = try(module.test_vm[0].vm_zone, "")
}

output "test_vm_sa_email" {
  description = "Service account email attached to the optional private Antigravity CLI test VM (empty when enable_test_vm is false)."
  value       = module.security.test_vm_sa_email
}

output "gateway_mtls_enabled" {
  description = "Whether corporate workstation mTLS client certificate authentication is enforced at the Gateway Load Balancer."
  value       = var.enable_gateway_mtls
}

output "mtls_external_gateway_ip" {
  description = "Global static IPv4 address of the External mTLS HTTPS ALB (point your DNS A-record for mtls_gateway_domain here when enable_gateway_mtls = true and mtls_alb_scheme = 'external')."
  value       = module.networking.mtls_external_gateway_ip
}

output "external_alb_ip" {
  description = "Global static IPv4 address of the standalone External HTTPS ALB covering Gateway and Control Plane (empty when enable_external_alb is false)."
  value       = module.networking.external_alb_ip
}

output "internal_alb_control_plane_ip" {
  description = "Dedicated private IPv4 address of the non-mTLS Control Plane Internal HTTPS ALB forwarding rule when internal mTLS is enabled (empty otherwise)."
  value       = module.networking.internal_alb_control_plane_ip
}

output "cloud_armor_security_policy_id" {
  description = "Cloud Armor WAF security policy ID attached to external backend services (empty when WAF is disabled)."
  value       = module.networking.cloud_armor_security_policy_id
}

output "litellm_prisma_migrate_job_name" {
  description = "Optional pre-rollout LiteLLM Prisma schema migration Cloud Run job name (empty when enable_litellm_prisma_migrate_job is false)."
  value       = module.cloud_run.litellm_prisma_migrate_job_name
}

output "monitoring_dashboard_id" {
  description = "Cloud Monitoring SRE overview dashboard ID (empty when enable_monitoring_alerts is false)."
  value       = module.observability.monitoring_dashboard_id
}

output "gateway_availability_slo_name" {
  description = "Resource name of the Gateway availability SLO (empty when alerts or SLOs are disabled)."
  value       = module.observability.gateway_availability_slo_name
}
