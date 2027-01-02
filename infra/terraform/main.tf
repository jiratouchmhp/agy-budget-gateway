terraform {
  required_version = ">= 1.11.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 7.20.0, < 9.0.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 7.20.0, < 9.0.0"
    }
    tls = {
      source  = "hashicorp/tls"
      version = ">= 4.0.0, < 5.0.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
}

data "google_project" "current" {
  project_id = var.project_id
}

locals {
  gateway_service_name       = "agy-litellm-gateway-${var.environment}"
  control_plane_service_name = "agy-control-plane-${var.environment}"

  effective_enable_internal_alb            = var.enable_internal_alb != null ? var.enable_internal_alb : (var.access_mode == "internal_vpc" || (var.enable_gateway_mtls && var.mtls_alb_scheme == "internal"))
  effective_enable_cp_iap                  = coalesce(var.enable_control_plane_iap, false)
  enable_idp_sync_job                      = var.access_mode == "multi_device" || local.effective_enable_cp_iap
  effective_allow_phase1_keys              = var.allow_phase1_static_keys != null ? var.allow_phase1_static_keys : !var.enable_gateway_mtls
  effective_enable_model_garden_management = coalesce(var.enable_model_garden_management, var.deployment_profile != "ha_prod")
  effective_cloud_run_deletion_protection  = coalesce(var.cloud_run_deletion_protection, var.deployment_profile == "ha_prod")
  effective_otel_traces_sampler            = var.gateway_otel_traces_sampler != null ? (trimspace(var.gateway_otel_traces_sampler) != "" ? trimspace(var.gateway_otel_traces_sampler) : (var.deployment_profile == "ha_prod" ? "parentbased_traceidratio" : "always_on")) : (var.deployment_profile == "ha_prod" ? "parentbased_traceidratio" : "always_on")
  effective_otel_traces_sampler_arg        = var.gateway_otel_traces_sampler_arg != null ? (trimspace(var.gateway_otel_traces_sampler_arg) != "" ? trimspace(var.gateway_otel_traces_sampler_arg) : (local.effective_otel_traces_sampler == "parentbased_traceidratio" ? "0.1" : "")) : (local.effective_otel_traces_sampler == "parentbased_traceidratio" ? "0.1" : "")

  mtls_trust_anchor_resolved_path = var.mtls_trust_anchor_pem_file == "" ? "" : (
    startswith(var.mtls_trust_anchor_pem_file, "/") ? var.mtls_trust_anchor_pem_file : "${path.module}/${var.mtls_trust_anchor_pem_file}"
  )
  mtls_trust_anchor_pem = local.mtls_trust_anchor_resolved_path != "" ? file(local.mtls_trust_anchor_resolved_path) : ""

  bootstrap_config_resolved_path = var.bootstrap_config_file == "" ? "" : (
    startswith(var.bootstrap_config_file, "/") ? var.bootstrap_config_file : "${path.module}/${var.bootstrap_config_file}"
  )
  effective_bootstrap_config_json = trimspace(var.bootstrap_config_json) != "" ? trimspace(var.bootstrap_config_json) : (
    local.bootstrap_config_resolved_path == "" ? "" : (
      fileexists(local.bootstrap_config_resolved_path) ? jsonencode(jsondecode(file(local.bootstrap_config_resolved_path))) : (
        var.bootstrap_config_file == "../../config/starter-bootstrap.json" ? "" : jsonencode(jsondecode(file(local.bootstrap_config_resolved_path)))
      )
    )
  )

  internal_dns_domain    = trimsuffix(trimspace(var.internal_dns_domain), ".")
  effective_test_vm_zone = coalesce(trimspace(var.test_vm_zone), "${var.region}-b")

  default_gateway_url = (var.enable_gateway_mtls && var.mtls_alb_scheme == "external" && var.mtls_gateway_domain != "") ? "https://${var.mtls_gateway_domain}" : ((var.enable_external_alb && var.external_gateway_domain != "") ? "https://${var.external_gateway_domain}" : (var.access_mode == "multi_device" ? "https://${local.gateway_service_name}-${data.google_project.current.number}.${var.region}.run.app" : "https://agy-gateway.${local.internal_dns_domain}"))
  default_cp_url      = (var.enable_external_alb && var.external_control_plane_domain != "") ? "https://${var.external_control_plane_domain}" : (var.access_mode == "multi_device" ? "https://${local.control_plane_service_name}-${data.google_project.current.number}.${var.region}.run.app" : "https://ai-portal.${local.internal_dns_domain}")

  # The evaluation runner has no VPC access and sends no Google identity, so it can only reach
  # the Gateway's run.app URI when Gateway ingress is open (not internal_vpc, mTLS, or ALB-only).
  eval_runner_wanted = trimspace(var.eval_runner_image) != ""
  enable_eval_runner = local.eval_runner_wanted && var.access_mode == "multi_device" && !var.enable_gateway_mtls && !var.enable_external_alb

  effective_gateway_public_url       = var.gateway_public_url != "" ? var.gateway_public_url : local.default_gateway_url
  effective_control_plane_public_url = var.control_plane_public_url != "" ? var.control_plane_public_url : local.default_cp_url

  # Worst-case Cloud SQL connection demand (OPS-18):
  #   Serving pools: (gateway_max_instances * litellm_workers * 5 + control_plane_max_instances * 20)
  #                  multiplied by rolling-deploy surge headroom (default 1.25x)
  #   Job pools:     active Control Plane Cloud Run jobs * 20 + optional Prisma migrate job * 5
  #   Reserved:      3 (PostgreSQL superuser_reserved_connections)
  gateway_db_pool_limit      = 5
  control_plane_db_pool_size = 20
  pg_reserved_connections    = 3
  active_cp_job_count = (
    1 +
    (local.enable_idp_sync_job ? 1 : 0) +
    (var.enable_weekly_finops_digest && local.enable_idp_sync_job ? 1 : 0) +
    (var.enable_bootstrap_reset_job ? 1 : 0)
  )
  steady_state_serving_connections = (
    var.gateway_max_instances * var.litellm_workers * local.gateway_db_pool_limit +
    var.control_plane_max_instances * local.control_plane_db_pool_size
  )
  job_sql_connections = (
    local.active_cp_job_count * local.control_plane_db_pool_size +
    (var.enable_litellm_prisma_migrate_job ? local.gateway_db_pool_limit : 0)
  )
  required_sql_connections = (
    ceil(local.steady_state_serving_connections * var.cloud_sql_rolling_surge_factor) +
    local.job_sql_connections +
    local.pg_reserved_connections
  )
}

check "eval_runner_reaches_gateway" {
  assert {
    condition     = !local.eval_runner_wanted || local.enable_eval_runner
    error_message = "eval_runner_image is set, but the evaluation runner was left out. It needs access_mode = \"multi_device\", enable_gateway_mtls = false, and enable_external_alb = false, because it cannot reach a private/ALB-restricted Gateway."
  }
}

# Hard-fail plan/apply when the Cloud SQL max_connections flag is smaller than the
# worst-case connection demand across Gateway, Control Plane (with rolling surge),
# active Cloud Run Jobs, and PostgreSQL superuser_reserved_connections.
resource "terraform_data" "cloud_sql_connection_budget" {
  lifecycle {
    precondition {
      condition     = var.cloud_sql_max_connections >= local.required_sql_connections
      error_message = "cloud_sql_max_connections (${var.cloud_sql_max_connections}) is lower than the ${local.required_sql_connections} database connections required by ceil(${local.steady_state_serving_connections} serving * ${var.cloud_sql_rolling_surge_factor} surge) + ${local.job_sql_connections} job pools (${local.active_cp_job_count} CP jobs) + ${local.pg_reserved_connections} reserved. Raise cloud_sql_max_connections or lower max instances / workers before applying."
    }
  }
}

# 1. Private VPC, Subnet, Cloud NAT, IAP Firewall, PSA Peering & Optional Internal HTTPS ALB
module "networking" {
  source = "./modules/networking"

  project_id                             = var.project_id
  region                                 = var.region
  environment                            = var.environment
  vpc_cidr                               = var.vpc_cidr
  proxy_only_subnet_cidr                 = var.proxy_only_subnet_cidr
  enable_internal_alb                    = local.effective_enable_internal_alb
  gateway_service_name                   = local.gateway_service_name
  control_plane_service_name             = local.control_plane_service_name
  gateway_public_url                     = local.effective_gateway_public_url
  control_plane_public_url               = local.effective_control_plane_public_url
  internal_alb_ssl_certificate_id        = var.internal_alb_ssl_certificate_id
  create_self_signed_internal_cert       = var.create_self_signed_internal_cert
  internal_dns_domain                    = local.internal_dns_domain
  enable_gateway_mtls                    = var.enable_gateway_mtls
  mtls_alb_scheme                        = var.mtls_alb_scheme
  mtls_trust_anchor_pem                  = local.mtls_trust_anchor_pem
  mtls_gateway_domain                    = var.mtls_gateway_domain
  mtls_server_ssl_certificate_id         = var.mtls_server_ssl_certificate_id
  enable_cloud_armor_waf                 = var.enable_cloud_armor_waf
  cloud_armor_broker_rpm_limit           = var.cloud_armor_broker_rpm_limit
  cloud_armor_enable_adaptive_protection = var.cloud_armor_enable_adaptive_protection
  cloud_armor_allowed_ip_ranges          = var.cloud_armor_allowed_ip_ranges
  lb_log_sample_rate                     = var.lb_log_sample_rate
  enable_external_alb                    = var.enable_external_alb
  external_gateway_domain                = var.external_gateway_domain
  external_control_plane_domain          = var.external_control_plane_domain
  external_alb_ssl_certificate_ids       = var.external_alb_ssl_certificate_ids
  deployment_profile                     = var.deployment_profile
  allow_stateful_self_signed_ca          = var.allow_stateful_self_signed_ca
  internal_alb_cert_wo_version           = var.internal_alb_cert_wo_version
  mtls_edge_secret                       = var.mtls_edge_secret
  allow_stateful_mtls_edge_secret        = var.allow_stateful_mtls_edge_secret
}

# 2. Least-Privilege Service Accounts, IAM, Cloud KMS CMEK & Secret Manager Shells
module "security" {
  source = "./modules/security"

  project_id                      = var.project_id
  region                          = var.region
  environment                     = var.environment
  enable_test_vm                  = var.enable_test_vm
  admin_user_email                = var.admin_user_email
  enable_console_soc_audit_viewer = var.enable_console_soc_audit_viewer
  enable_model_garden_management  = local.effective_enable_model_garden_management
  external_provider_secret_ids    = var.external_provider_secret_ids
  idp_client_secret_ids           = var.idp_client_secret_ids
  custom_control_plane_secret_ids = compact([
    trimspace(var.broker_signing_key_secret_id),
    trimspace(var.citizen_id_pepper_secret_id),
    trimspace(var.mfa_encryption_key_secret_id),
  ])
  secret_replication_locations = var.secret_replication_locations
  secret_cmek_key_id           = var.secret_cmek_key_id
  kms_protection_level         = var.kms_protection_level
  enable_eval_runner           = local.enable_eval_runner
}

# 3. Cloud SQL PostgreSQL 16 & Memorystore Redis 7.2
module "data" {
  source = "./modules/data"

  project_id                         = var.project_id
  region                             = var.region
  environment                        = var.environment
  psa_network_id                     = module.networking.psa_network_id
  pg_tier                            = var.pg_tier
  pg_availability_type               = var.pg_availability_type
  pg_user                            = var.pg_user
  pg_password_secret_id              = lookup(module.security.secret_ids, "agy-pg-password", "agy-pg-password-${var.environment}")
  manage_pg_user_password            = var.manage_pg_user_password
  pg_password                        = var.pg_password
  pg_password_wo_version             = var.pg_password_wo_version
  deletion_protection                = var.pg_deletion_protection
  redis_tier                         = var.redis_tier
  redis_memory_size_gb               = var.redis_memory_size_gb
  sql_backup_retained_count          = var.sql_backup_retained_count
  sql_backup_location                = var.sql_backup_location
  sql_backup_start_time              = var.sql_backup_start_time
  sql_transaction_log_retention_days = var.sql_transaction_log_retention_days
  sql_enable_query_insights          = var.sql_enable_query_insights
  sql_disk_autoresize_limit_gb       = var.sql_disk_autoresize_limit_gb
  cloud_sql_max_connections          = var.cloud_sql_max_connections
  sql_encryption_key_name            = var.sql_encryption_key_name
  sql_dr_encryption_key_name         = var.sql_dr_encryption_key_name
  enable_sql_dr_replica              = var.enable_sql_dr_replica
  sql_dr_replica_region              = var.sql_dr_replica_region
  redis_enable_rdb_persistence       = var.redis_enable_rdb_persistence
  redis_customer_managed_key         = var.redis_customer_managed_key
}

# 4. Split-Plane BigQuery Datasets & Tables (FinOps Metadata vs. CMEK SOC Audit) & Pub/Sub Alerts
module "observability" {
  source = "./modules/observability"

  project_id                           = var.project_id
  region                               = var.region
  environment                          = var.environment
  gateway_sa_email                     = module.security.gateway_sa_email
  control_plane_sa_email               = module.security.control_plane_sa_email
  finops_viewer_group_email            = var.finops_viewer_group_email
  soc_audit_group_email                = var.soc_audit_group_email
  admin_user_email                     = var.admin_user_email
  soc_audit_cmek_key_id                = module.security.soc_audit_cmek_key_id
  finops_cmek_key_id                   = var.finops_cmek_key_id
  pubsub_cmek_key_id                   = var.pubsub_cmek_key_id
  pubsub_allowed_persistence_regions   = var.pubsub_allowed_persistence_regions
  bq_finops_dataset_id                 = var.bq_finops_dataset_id
  bq_soc_audit_dataset_id              = var.bq_soc_audit_dataset_id
  bq_require_partition_filter          = var.bq_require_partition_filter
  prompt_audit_retention_days          = var.prompt_audit_retention_days
  bq_deletion_protection               = var.bq_deletion_protection
  bq_finops_retention_days             = var.bq_finops_retention_days
  bq_billing_export_table              = var.bq_billing_export_table
  enable_bq_daily_quota                = var.enable_bq_daily_quota
  bq_daily_query_quota_mib             = var.bq_daily_query_quota_mib
  bq_daily_scanned_alert_mib           = var.bq_daily_scanned_alert_mib
  gateway_p99_latency_threshold_ms     = var.gateway_p99_latency_threshold_ms
  enable_console_soc_audit_viewer      = var.enable_console_soc_audit_viewer
  enable_monitoring_alerts             = var.enable_monitoring_alerts
  enable_monitoring_slos               = var.enable_monitoring_slos
  alert_notification_email             = var.alert_notification_email
  alert_notification_channel_ids       = var.alert_notification_channel_ids
  alert_webhook_channel_url            = var.alert_webhook_channel_url
  alert_webhook_use_auth_token         = var.alert_webhook_use_auth_token
  alert_webhook_auth_token             = var.alert_webhook_auth_token
  alert_webhook_auth_token_wo_version  = var.alert_webhook_auth_token_wo_version
  gateway_service_name                 = local.gateway_service_name
  control_plane_service_name           = local.control_plane_service_name
  idp_sync_job_name                    = "agy-idp-directory-sync-job-${var.environment}"
  enable_idp_sync_job                  = local.enable_idp_sync_job
  enable_weekly_finops_digest          = var.enable_weekly_finops_digest
  maintenance_job_name                 = module.cloud_run.maintenance_job_name
  cloud_sql_max_connections            = var.cloud_sql_max_connections
  enable_sql_dr_replica                = var.enable_sql_dr_replica && var.sql_dr_replica_region != ""
  sql_dr_replica_lag_threshold_sec     = var.sql_dr_replica_lag_threshold_sec
  redis_connected_clients_threshold    = var.redis_connected_clients_threshold
  gateway_max_instances                = var.gateway_max_instances
  control_plane_max_instances          = var.control_plane_max_instances
  model_armor_p95_latency_threshold_ms = var.model_armor_p95_latency_threshold_ms

  # Not a cycle: the Cloud Run services use the topic, and only the subscription uses the Gateway address.
  # For the same reason, never add a module-level depends_on between observability and cloud_run.
  alert_push_base_url = module.cloud_run.alert_push_base_url
  alert_push_sa_email = module.security.alert_push_sa_email
}

# 5. Cloud Run Services (LiteLLM Gateway + OTel Sidecar, Control Plane) & IdP Sync / Hourly Checks / Bootstrap Reset Jobs
module "cloud_run" {
  source = "./modules/cloud_run"

  project_id                          = var.project_id
  project_number                      = data.google_project.current.number
  region                              = var.region
  environment                         = var.environment
  access_mode                         = var.access_mode
  auth_mode                           = var.auth_mode
  seed_mode                           = var.seed_mode
  bootstrap_config_json               = local.effective_bootstrap_config_json
  bootstrap_skip_wizard               = var.bootstrap_skip_wizard
  allow_bootstrap_recovery            = var.allow_bootstrap_recovery
  enable_control_plane_iap            = local.effective_enable_cp_iap
  enable_console_soc_audit_viewer     = var.enable_console_soc_audit_viewer
  enable_model_garden_management      = local.effective_enable_model_garden_management
  model_garden_maas_only              = var.model_garden_maas_only
  bq_billing_export_table             = var.bq_billing_export_table
  bq_agy_vertex_direct_table          = var.bq_agy_vertex_direct_table
  bq_agy_vertex_audit_table           = var.bq_agy_vertex_audit_table
  self_serve_allowed_domains          = var.self_serve_allowed_domains
  self_serve_require_invite_code      = var.self_serve_require_invite_code
  iap_access_members                  = var.iap_access_members
  vpc_name                            = module.networking.vpc_name
  subnet_name                         = module.networking.subnet_name
  gateway_service_name                = local.gateway_service_name
  control_plane_service_name          = local.control_plane_service_name
  gateway_image                       = var.gateway_image
  control_plane_image                 = var.control_plane_image
  eval_runner_image                   = local.enable_eval_runner ? trimspace(var.eval_runner_image) : ""
  eval_runner_sa_email                = module.security.eval_runner_sa_email
  gateway_sa_email                    = module.security.gateway_sa_email
  control_plane_sa_email              = module.security.control_plane_sa_email
  idp_sync_sa_email                   = module.security.idp_sync_sa_email
  gateway_secret_ids                  = module.security.gateway_secret_ids
  control_plane_secret_ids            = module.security.control_plane_secret_ids
  broker_signing_key_secret_id        = var.broker_signing_key_secret_id != "" ? var.broker_signing_key_secret_id : module.security.broker_signing_key_secret_id
  citizen_id_pepper_secret_id         = var.citizen_id_pepper_secret_id != "" ? var.citizen_id_pepper_secret_id : module.security.citizen_id_pepper_secret_id
  mfa_encryption_key_secret_id        = var.mfa_encryption_key_secret_id != "" ? var.mfa_encryption_key_secret_id : module.security.mfa_encryption_key_secret_id
  broker_relay_secret_id              = var.broker_relay_secret_id
  broker_signing_keys_json_secret_id  = var.broker_signing_keys_json_secret_id
  partner_hmac_secrets_json_secret_id = var.partner_hmac_secrets_json_secret_id
  alert_push_token_secret_id          = var.alert_push_token_secret_id
  mtls_edge_secret_id                 = var.mtls_edge_secret_id
  secret_replication_locations        = var.secret_replication_locations
  secret_cmek_key_id                  = var.secret_cmek_key_id
  redis_auth_wo_version               = var.redis_auth_wo_version
  mtls_edge_secret_wo_version         = var.mtls_edge_secret_wo_version
  cloud_run_deletion_protection       = local.effective_cloud_run_deletion_protection
  enable_external_alb                 = var.enable_external_alb
  vertex_default_location             = var.vertex_default_location
  strict_data_residency               = var.strict_data_residency
  cloud_sql_server_ca_cert            = module.data.cloud_sql_server_ca_cert
  gateway_pg_ssl_mode                 = var.gateway_pg_ssl_mode
  enable_litellm_prisma_migrate_job   = var.enable_litellm_prisma_migrate_job
  control_plane_max_concurrency       = var.control_plane_max_concurrency
  control_plane_cpu_idle              = var.control_plane_cpu_idle
  bq_max_bytes_billed_usage           = var.bq_max_bytes_billed_usage
  bq_max_bytes_billed_audit           = var.bq_max_bytes_billed_audit
  iap_jwt_audience                    = var.iap_jwt_audience
  allow_insecure_dev_open_in_prod     = var.allow_insecure_dev_open_in_prod
  trusted_proxy_cidrs                 = var.trusted_proxy_cidrs
  recaptcha_project_id                = var.recaptcha_project_id
  recaptcha_enterprise_site_key       = var.recaptcha_enterprise_site_key
  agy_connect_version                 = var.agy_connect_version
  client_release_base_url             = var.client_release_base_url
  client_extension_publisher_id       = var.client_extension_publisher_id
  trusted_proxy_hops                  = var.trusted_proxy_hops
  gateway_min_instances               = var.gateway_min_instances
  gateway_max_instances               = var.gateway_max_instances
  gateway_max_concurrency             = var.gateway_max_concurrency
  gateway_cpu                         = var.gateway_cpu
  gateway_memory                      = var.gateway_memory
  litellm_workers                     = var.litellm_workers
  control_plane_min_instances         = var.control_plane_min_instances
  control_plane_max_instances         = var.control_plane_max_instances
  control_plane_cpu                   = var.control_plane_cpu
  control_plane_memory                = var.control_plane_memory
  cloud_sql_private_ip                = module.data.cloud_sql_private_ip
  litellm_db_name                     = module.data.litellm_db_name
  control_plane_db_name               = module.data.control_plane_db_name
  pg_user                             = module.data.pg_user_name
  redis_host                          = module.data.redis_host
  redis_port                          = module.data.redis_port
  redis_auth_string                   = module.data.redis_auth_string
  redis_server_ca_cert                = module.data.redis_server_ca_cert
  model_armor_template_id             = var.model_armor_template_id
  model_armor_location                = var.model_armor_location
  budget_alerts_topic_id              = module.observability.budget_alerts_topic_id
  finops_table_fqn                    = module.observability.finops_table_fqn
  tool_usage_table_fqn                = module.observability.tool_usage_table_fqn
  soc_audit_table_fqn                 = module.observability.soc_audit_table_fqn
  prompt_audit_retention_days         = var.prompt_audit_retention_days
  idp_provider                        = var.idp_provider
  gcp_directory_customer_id           = var.gcp_directory_customer_id
  oidc_issuer_url                     = var.oidc_issuer_url
  oidc_client_id                      = var.oidc_client_id
  oidc_enforce                        = var.oidc_enforce
  oidc_service_account_roles          = var.oidc_service_account_roles
  enable_bootstrap_reset_job          = var.enable_bootstrap_reset_job
  gateway_public_url                  = local.effective_gateway_public_url
  control_plane_public_url            = local.effective_control_plane_public_url
  argolis_require_invoker_iam         = var.argolis_require_invoker_iam
  enable_test_vm                      = var.enable_test_vm
  test_vm_sa_email                    = module.security.test_vm_sa_email
  admin_user_email                    = var.admin_user_email
  enable_gateway_mtls                 = var.enable_gateway_mtls
  mtls_edge_secret                    = module.networking.mtls_edge_secret
  allow_phase1_static_keys            = local.effective_allow_phase1_keys
  gateway_otel_traces_sampler         = local.effective_otel_traces_sampler
  gateway_otel_traces_sampler_arg     = local.effective_otel_traces_sampler_arg
  enable_weekly_finops_digest         = var.enable_weekly_finops_digest
  weekly_finops_digest_schedule       = var.weekly_finops_digest_schedule

  # Alert emails and SCIM
  alert_push_sa_email                 = module.security.alert_push_sa_email
  smtp_host                           = var.smtp_host
  smtp_port                           = var.smtp_port
  smtp_user                           = var.smtp_user
  smtp_from                           = var.smtp_from
  smtp_password_secret_id             = var.smtp_password_secret_id
  alert_email_webhook_url_secret_id   = var.alert_email_webhook_url_secret_id
  alert_email_webhook_token_secret_id = var.alert_email_webhook_token_secret_id
  enable_scim_relay                   = var.enable_scim_relay
}

# 6. Optional Private IAP-Accessible Antigravity CLI Test VM (Zero Public IP)
module "test_vm" {
  count  = var.enable_test_vm ? 1 : 0
  source = "./modules/test_vm"

  project_id                = var.project_id
  zone                      = local.effective_test_vm_zone
  environment               = var.environment
  machine_type              = var.test_vm_machine_type
  vpc_id                    = module.networking.vpc_id
  subnet_id                 = module.networking.subnet_id
  service_account_email     = module.security.test_vm_sa_email
  internal_ca_cert_pem      = module.networking.internal_ca_cert_pem
  gateway_public_url        = local.effective_gateway_public_url
  control_plane_public_url  = local.effective_control_plane_public_url
  gateway_service_uri       = module.cloud_run.gateway_service_uri
  control_plane_service_uri = module.cloud_run.control_plane_service_uri
  agy_installer_sha256      = var.test_vm_agy_installer_sha256

  depends_on = [
    module.networking,
    module.security,
    module.cloud_run,
  ]
}
