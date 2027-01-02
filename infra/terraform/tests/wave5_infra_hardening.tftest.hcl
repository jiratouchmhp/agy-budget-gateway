# Verifies Wave 5 infrastructure hardening (OPS-03, OPS-04, OPS-06, OPS-07,
# OPS-12..OPS-16, OPS-18..OPS-20, OPS-22, OPS-29):
# - Profile-aware defaults (deletion_protection, enable_model_garden_management,
#   gateway_otel_traces_sampler / arg, stateful PKI guard)
# - Least-privilege OIDC_SERVICE_ACCOUNT_ROLES default (directory_sync) & ^agy- secret validations
# - Secret Manager user-managed replication (default [region]) & optional CMEK, KMS prevent_destroy
# - Standalone optional External ALB + Cloud Armor WAF (Adaptive Protection, IP allowlist,
#   inference-body exclusion for sqli/xss, expanded rate limits, backend log_config)
# - Internal mTLS header_action scoping (gateway-only) & separate Control Plane proxy
# - BigQuery partition filter, dataset ID parameterization, CMEK, Pub/Sub CMEK & persistence policy
# - Monitoring notification-channel precondition, SLOs, burn-rate alert, dashboard, new alerts
# - Secret Manager mounts for ALERT_EMAIL_WEBHOOK_URL, MFA_ENCRYPTION_KEY on jobs,
#   dist/finopsDigestJob.js + SKIP_SCHEMA_INIT=true, otel-collector pin + cpu_idle=false,
#   PG_CA_CERT + verify-ca, Prisma migrate job + DISABLE_SCHEMA_UPDATE=true, new env vars
# - Data DR CMEK / backup_location and test_vm installer SHA-256 gating
# Runs offline with mocked providers: terraform test -filter=tests/wave5_infra_hardening.tftest.hcl

mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
  mock_data "google_bigquery_default_service_account" {
    defaults = {
      email = "bq-123456789012@bigquery-encryption.iam.gserviceaccount.com"
    }
  }
  mock_resource "google_service_account" {
    defaults = {
      name  = "projects/example-project/serviceAccounts/mock-sa@example-project.iam.gserviceaccount.com"
      email = "mock-sa@example-project.iam.gserviceaccount.com"
    }
  }
  mock_resource "google_project_iam_custom_role" {
    defaults = {
      name = "projects/example-project/roles/agyModelGardenEnabler_prod"
    }
  }
  mock_resource "google_kms_key_ring" {
    defaults = {
      id = "projects/example-project/locations/us-central1/keyRings/agy-governance-kr-prod"
    }
  }
  mock_resource "google_kms_crypto_key" {
    defaults = {
      id = "projects/example-project/locations/us-central1/keyRings/agy-governance-kr-prod/cryptoKeys/agy-soc-prompt-audit-key"
    }
  }
  mock_resource "google_cloud_run_v2_service" {
    defaults = {
      uri = "https://example-abc123-uc.a.run.app"
    }
  }
  mock_resource "google_compute_address" {
    defaults = {
      address = "10.42.0.10"
    }
  }
  mock_resource "google_compute_region_backend_service" {
    defaults = {
      id = "projects/example-project/regions/us-central1/backendServices/mock-backend"
    }
  }
  mock_resource "google_compute_backend_service" {
    defaults = {
      id = "projects/example-project/global/backendServices/mock-global-backend"
    }
  }
  mock_resource "google_compute_security_policy" {
    defaults = {
      id = "projects/example-project/global/securityPolicies/agy-gateway-waf-prod"
    }
  }
  mock_resource "google_monitoring_notification_channel" {
    defaults = {
      id = "projects/example-project/notificationChannels/123456789"
    }
  }
  mock_resource "google_monitoring_custom_service" {
    defaults = {
      service_id = "agy-mock-service"
    }
  }
  mock_resource "google_monitoring_slo" {
    defaults = {
      name = "projects/example-project/services/agy-mock-service/serviceLevelObjectives/availability"
    }
  }
  mock_resource "google_network_security_server_tls_policy" {
    defaults = {
      id = "projects/example-project/locations/us-central1/serverTlsPolicies/agy-mtls-internal-prod"
    }
  }
}

mock_provider "google-beta" {
  mock_resource "google_project_service_identity" {
    defaults = {
      email = "service-123456789012@gcp-sa-pubsub.iam.gserviceaccount.com"
    }
  }
}

mock_provider "tls" {}

variables {
  project_id                 = "example-project"
  project_number             = "123456789012"
  region                     = "us-central1"
  environment                = "prod"
  pg_password                = "mock-ephemeral-pg-password"
  alert_notification_email   = "ops@example.com"
  alert_push_sa_email        = "agy-alerts-sa-prod@example-project.iam.gserviceaccount.com"
  gateway_sa_email           = "agy-gateway-sa-prod@example-project.iam.gserviceaccount.com"
  control_plane_sa_email     = "agy-control-plane-sa-prod@example-project.iam.gserviceaccount.com"
  idp_sync_sa_email          = "agy-idp-sync-sa-prod@example-project.iam.gserviceaccount.com"
  soc_audit_cmek_key_id      = "projects/example-project/locations/us-central1/keyRings/agy/cryptoKeys/agy"
  alert_push_base_url        = "https://example-abc123-uc.a.run.app"
  maintenance_job_name       = "agy-maintenance-job-prod"
  psa_network_id             = "projects/example-project/global/networks/agy-vpc-prod"
  vpc_cidr                   = "10.42.0.0/20"
  vpc_name                   = "agy-gateway-vpc-prod"
  subnet_name                = "agy-subnet-prod"
  gateway_service_name       = "agy-litellm-gateway-prod"
  control_plane_service_name = "agy-control-plane-prod"
  gateway_image              = "us-central1-docker.pkg.dev/example-project/agy/gateway:1"
  control_plane_image        = "us-central1-docker.pkg.dev/example-project/agy/control-plane:1"
  gateway_secret_ids = {
    "agy-litellm-master-key"  = "projects/example-project/secrets/agy-litellm-master-key-prod"
    "agy-litellm-salt-key"    = "projects/example-project/secrets/agy-litellm-salt-key-prod"
    "agy-pg-password"         = "projects/example-project/secrets/agy-pg-password-prod"
    "agy-client-ip-hash-salt" = "projects/example-project/secrets/agy-client-ip-hash-salt-prod"
  }
  control_plane_secret_ids = {
    "agy-litellm-master-key"       = "projects/example-project/secrets/agy-litellm-master-key-prod"
    "agy-pg-password"              = "projects/example-project/secrets/agy-pg-password-prod"
    "agy-oidc-client-secret"       = "projects/example-project/secrets/agy-oidc-client-secret-prod"
    "agy-session-secret"           = "projects/example-project/secrets/agy-session-secret-prod"
    "agy-bootstrap-admin-password" = "projects/example-project/secrets/agy-bootstrap-admin-password-prod"
    "agy-broker-signing-key"       = "projects/example-project/secrets/agy-broker-signing-key-prod"
    "agy-citizen-id-pepper"        = "projects/example-project/secrets/agy-citizen-id-pepper-prod"
    "agy-mfa-encryption-key"       = "projects/example-project/secrets/agy-mfa-encryption-key-prod"
  }
  cloud_sql_private_ip     = "10.0.0.2"
  litellm_db_name          = "litellm"
  control_plane_db_name    = "agy_control_plane"
  pg_user                  = "agy"
  redis_host               = "10.0.0.3"
  redis_port               = 6378
  redis_auth_string        = "example"
  redis_server_ca_cert     = "example"
  model_armor_template_id  = "agy-enterprise-sdp-template-prod"
  budget_alerts_topic_id   = "projects/example-project/topics/agy-budget-alerts-prod"
  finops_table_fqn         = "example-project.ag_finops.inference_usage_events"
  tool_usage_table_fqn     = "example-project.ag_finops.tool_usage_events"
  soc_audit_table_fqn      = "example-project.ag_audit_prompts.prompt_audit_events"
  gateway_public_url       = "https://gateway.example.com"
  control_plane_public_url = "https://portal.example.com"
}

run "root_ha_prod_defaults_hardened" {
  command = plan

  assert {
    condition = (
      var.deployment_profile == "ha_prod" &&
      local.effective_cloud_run_deletion_protection == true &&
      local.effective_enable_model_garden_management == false &&
      local.effective_otel_traces_sampler == "parentbased_traceidratio" &&
      local.effective_otel_traces_sampler_arg == "0.1" &&
      module.security.model_garden_enabler_role_name == ""
    )
    error_message = "ha_prod must enable cloud_run_deletion_protection, disable enable_model_garden_management, and sample OTel traces with parentbased_traceidratio=0.1."
  }
}

run "root_pilot_defaults_relaxed_and_handles_empty_sampler_arg" {
  command = plan
  variables {
    environment                     = "pilot"
    deployment_profile              = "pilot"
    gateway_otel_traces_sampler     = "always_on"
    gateway_otel_traces_sampler_arg = ""
  }

  assert {
    condition = (
      local.effective_cloud_run_deletion_protection == false &&
      local.effective_enable_model_garden_management == true &&
      local.effective_otel_traces_sampler == "always_on" &&
      local.effective_otel_traces_sampler_arg == ""
    )
    error_message = "pilot must disable cloud_run_deletion_protection, enable enable_model_garden_management, and accept empty sampler arg for always_on."
  }
}

run "security_secret_replication_defaults_to_region_with_optional_cmek_and_auto_opt_in" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    region                          = "asia-southeast1"
    secret_cmek_key_id              = "projects/example-project/locations/asia-southeast1/keyRings/kr/cryptoKeys/sec"
    custom_control_plane_secret_ids = ["agy-custom-broker-key-prod"]
  }

  assert {
    condition = (
      length(google_secret_manager_secret.secrets["agy-session-secret"].replication[0].auto) == 0 &&
      [for r in google_secret_manager_secret.secrets["agy-session-secret"].replication[0].user_managed[0].replicas : r.location] == ["asia-southeast1"] &&
      google_secret_manager_secret.secrets["agy-session-secret"].replication[0].user_managed[0].replicas[0].customer_managed_encryption[0].kms_key_name == "projects/example-project/locations/asia-southeast1/keyRings/kr/cryptoKeys/sec" &&
      google_secret_manager_secret_iam_member.control_plane_custom_override_secret_access["agy-custom-broker-key-prod"].role == "roles/secretmanager.secretAccessor"
    )
    error_message = "Secrets must default to user_managed replication in [var.region] with optional CMEK, and custom_control_plane_secret_ids must grant secretAccessor."
  }
}

run "security_secret_replication_empty_list_opts_into_auto" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    secret_replication_locations = []
  }

  assert {
    condition = (
      length(google_secret_manager_secret.secrets["agy-session-secret"].replication[0].auto) == 1 &&
      length(google_secret_manager_secret.secrets["agy-session-secret"].replication[0].user_managed) == 0
    )
    error_message = "Empty secret_replication_locations must opt into legacy automatic replication."
  }
}

run "rejects_non_agy_prefix_on_secret_id_variables" {
  command = plan
  variables {
    smtp_password_secret_id            = "other-smtp-secret"
    alert_email_webhook_url_secret_id  = "other-webhook-secret"
    broker_relay_secret_id             = "other-relay-secret"
    broker_signing_key_secret_id       = "other-signing-key"
    broker_signing_keys_json_secret_id = "other-signing-keys-json"
    alert_push_token_secret_id         = "other-push-token"
    mtls_edge_secret_id                = "other-edge-secret"
  }
  expect_failures = [
    var.smtp_password_secret_id,
    var.alert_email_webhook_url_secret_id,
    var.broker_relay_secret_id,
    var.broker_signing_key_secret_id,
    var.broker_signing_keys_json_secret_id,
    var.alert_push_token_secret_id,
    var.mtls_edge_secret_id,
  ]
}

run "cloud_run_wave5_defaults_and_wiring" {
  command = plan
  module {
    source = "./modules/cloud_run"
  }
  variables {
    cloud_run_deletion_protection      = true
    enable_weekly_finops_digest        = true
    enable_bootstrap_reset_job         = true
    enable_litellm_prisma_migrate_job  = true
    enable_control_plane_iap           = true
    cloud_sql_server_ca_cert           = "mock-ca-cert-pem"
    vertex_default_location            = "europe-west4"
    strict_data_residency              = true
    gateway_otel_traces_sampler        = "parentbased_traceidratio"
    gateway_otel_traces_sampler_arg    = "0.1"
    broker_signing_keys_json_secret_id = "agy-broker-signing-keys-prod"
    bq_max_bytes_billed_usage          = 1073741824
    bq_max_bytes_billed_audit          = 536870912
    iap_jwt_audience                   = "/projects/123456789012/global/backendServices/999"
    allow_insecure_dev_open_in_prod    = true
    trusted_proxy_cidrs                = "10.42.0.0/20"
  }

  assert {
    condition = (
      google_cloud_run_v2_service.litellm_gateway.deletion_protection == true &&
      google_cloud_run_v2_service.control_plane.deletion_protection == true
    )
    error_message = "cloud_run_deletion_protection must apply to both litellm_gateway and control_plane."
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["OIDC_SERVICE_ACCOUNT_ROLES"] == "${var.idp_sync_sa_email}=directory_sync" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["OIDC_SERVICE_ACCOUNT_ROLES"] == "${var.idp_sync_sa_email}=directory_sync"
    )
    error_message = "OIDC_SERVICE_ACCOUNT_ROLES must default to idp_sync_sa=directory_sync (not org_admin)."
  }

  assert {
    condition = (
      one([for c in google_cloud_run_v2_service.litellm_gateway.template[0].containers : c.image if c.name == "otel-collector"]) == "us-docker.pkg.dev/cloud-ops-agents-artifacts/google-cloud-opentelemetry-collector/otelcol-google:0.166.0@sha256:0636f9e9b777de1ac52107ee3d527ba01ac58667b609638cccaa80d7e9c916f8" &&
      one([for c in google_cloud_run_v2_service.litellm_gateway.template[0].containers : c.resources[0].cpu_idle if c.name == "otel-collector"]) == false
    )
    error_message = "otel-collector sidecar must use the verified digest pin with cpu_idle = false."
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_job.maintenance.template[0].template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["MFA_ENCRYPTION_KEY"] == "projects/example-project/secrets/agy-mfa-encryption-key-prod" &&
      { for e in google_cloud_run_v2_job.weekly_finops_digest[0].template[0].template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["MFA_ENCRYPTION_KEY"] == "projects/example-project/secrets/agy-mfa-encryption-key-prod" &&
      google_cloud_run_v2_job.weekly_finops_digest[0].template[0].template[0].containers[0].command == tolist(["node", "apps/api/dist/finopsDigestJob.js"]) &&
      { for e in google_cloud_run_v2_job.weekly_finops_digest[0].template[0].template[0].containers[0].env : e.name => e.value }["SKIP_SCHEMA_INIT"] == "true"
    )
    error_message = "MFA_ENCRYPTION_KEY must be mounted on maintenance and weekly_finops_digest, and weekly_finops_digest must run apps/api/dist/finopsDigestJob.js with SKIP_SCHEMA_INIT=true."
  }

  assert {
    condition = (
      length(google_cloud_run_v2_job.litellm_prisma_migrate) == 1 &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["DISABLE_SCHEMA_UPDATE"] == "true" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["VERTEX_DEFAULT_LOCATION"] == "europe-west4" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["STRICT_DATA_RESIDENCY"] == "true" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["OTEL_TRACES_SAMPLER_ARG"] == "0.1" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_CIDRS"] == "10.42.0.0/20" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["PGSSLMODE"] == "require" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["PGSSLMODE"] == "verify-ca" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["PG_CA_CERT"] == "mock-ca-cert-pem" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["BROKER_SIGNING_KEYS_JSON"] == "agy-broker-signing-keys-prod" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["BQ_MAX_BYTES_BILLED_USAGE"] == "1073741824" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["BQ_MAX_BYTES_BILLED_AUDIT"] == "536870912" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["IAP_JWT_AUDIENCE"] == "/projects/123456789012/global/backendServices/999" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["ALLOW_INSECURE_DEV_OPEN_IN_PROD"] == "true"
    )
    error_message = "Wave 5 Cloud Run env vars, Prisma migrate job, and PG_CA_CERT/PGSSLMODE wiring must match expectations."
  }
}

run "cloud_run_rejects_dev_open_in_prod_without_iap" {
  command = plan
  module {
    source = "./modules/cloud_run"
  }
  variables {
    enable_control_plane_iap        = false
    allow_insecure_dev_open_in_prod = true
  }
  expect_failures = [google_cloud_run_v2_service.control_plane]
}

run "networking_external_alb_and_cloud_armor_waf" {
  module {
    source = "./modules/networking"
  }
  variables {
    enable_external_alb                    = true
    external_gateway_domain                = "gw.example.com"
    external_control_plane_domain          = "portal.example.com"
    cloud_armor_enable_adaptive_protection = true
    cloud_armor_allowed_ip_ranges          = ["198.51.100.0/24"]
    lb_log_sample_rate                     = 0.5
  }

  assert {
    condition = (
      length(google_compute_url_map.external_alb) == 1 &&
      length(google_compute_security_policy.gateway_waf) == 1 &&
      google_compute_backend_service.external_gateway_backend[0].security_policy == google_compute_security_policy.gateway_waf[0].id &&
      google_compute_backend_service.external_control_plane_backend[0].security_policy == google_compute_security_policy.gateway_waf[0].id &&
      google_compute_backend_service.external_gateway_backend[0].log_config[0].enable == true &&
      google_compute_backend_service.external_gateway_backend[0].log_config[0].sample_rate == 0.5 &&
      google_compute_backend_service.external_control_plane_backend[0].log_config[0].enable == true &&
      google_compute_security_policy.gateway_waf[0].adaptive_protection_config[0].layer_7_ddos_defense_config[0].enable == true &&
      contains([for r in google_compute_security_policy.gateway_waf[0].rule : r.priority], 100) &&
      contains([for r in google_compute_security_policy.gateway_waf[0].rule : r.priority], 1020) &&
      contains([for r in google_compute_security_policy.gateway_waf[0].rule : r.priority], 1030) &&
      alltrue([for p in [2000, 2010, 2015, 2020, 2025, 2030, 2040] : contains([for r in google_compute_security_policy.gateway_waf[0].rule : r.priority], p)])
    )
    error_message = "External ALB must attach Cloud Armor WAF (with Adaptive Protection, IP allowlist, inference-body exclusions, and all rate-limit rules) and log_config to both Gateway and Control Plane."
  }

  assert {
    condition = alltrue([
      for r in google_compute_security_policy.gateway_waf[0].rule :
      r.preconfigured_waf_config[0].exclusion[0].request_body[0].operator == "EQUALS_ANY"
      if contains([1020, 1030], r.priority)
    ])
    error_message = "WAF rules 1020 and 1030 must exclude request_body from sqli/xss inspection on inference routes."
  }
}

run "networking_internal_mtls_scopes_header_action_and_separates_cp_proxy" {
  module {
    source = "./modules/networking"
  }
  variables {
    deployment_profile              = "ha_prod"
    enable_internal_alb             = true
    enable_gateway_mtls             = true
    mtls_alb_scheme                 = "internal"
    mtls_trust_anchor_pem           = "mock-trust-anchor-cert"
    mtls_edge_secret                = "0123456789abcdef0123456789abcdef"
    internal_alb_ssl_certificate_id = "projects/example-project/regions/us-central1/sslCertificates/corp-cert"
    gateway_public_url              = "https://gw.corp.internal"
    control_plane_public_url        = "https://cp.corp.internal"
    internal_dns_domain             = "corp.internal"
  }

  assert {
    condition = (
      length(google_compute_region_url_map.internal_alb[0].header_action) == 0 &&
      length(google_compute_region_target_https_proxy.internal_alb_control_plane) == 1 &&
      google_compute_region_target_https_proxy.internal_alb_control_plane[0].server_tls_policy == null &&
      google_compute_region_target_https_proxy.internal_alb[0].server_tls_policy != null
    )
    error_message = "Internal mTLS must omit header_action from root internal_alb URL map and isolate Control Plane onto its own non-mTLS Target HTTPS Proxy."
  }
}

run "networking_rejects_self_signed_ca_in_ha_prod_and_missing_mtls_edge_secret" {
  command = plan
  module {
    source = "./modules/networking"
  }
  variables {
    deployment_profile               = "ha_prod"
    enable_internal_alb              = true
    create_self_signed_internal_cert = true
    allow_stateful_self_signed_ca    = false
    enable_gateway_mtls              = true
    mtls_edge_secret                 = ""
    allow_stateful_mtls_edge_secret  = false
  }
  expect_failures = [terraform_data.stateful_pki_guard]
}

run "observability_rejects_empty_notification_channels" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_monitoring_alerts       = true
    alert_notification_email       = ""
    admin_user_email               = ""
    alert_webhook_channel_url      = ""
    alert_notification_channel_ids = []
  }
  expect_failures = [terraform_data.monitoring_notification_channels]
}

run "observability_residency_cmek_slos_dashboard_and_new_alerts" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    region                      = "europe-west4"
    bq_finops_dataset_id        = "custom_finops_prod"
    bq_soc_audit_dataset_id     = "custom_audit_prod"
    bq_require_partition_filter = true
    finops_cmek_key_id          = "projects/example-project/locations/europe-west4/keyRings/kr/cryptoKeys/bq"
    pubsub_cmek_key_id          = "projects/example-project/locations/europe-west4/keyRings/kr/cryptoKeys/ps"
    enable_sql_dr_replica       = true
    enable_weekly_finops_digest = true
    enable_monitoring_alerts    = true
    enable_monitoring_slos      = true
  }

  assert {
    condition = (
      google_bigquery_dataset.ag_finops.dataset_id == "custom_finops_prod" &&
      google_bigquery_dataset.ag_audit_prompts.dataset_id == "custom_audit_prod" &&
      google_bigquery_dataset.ag_finops.default_encryption_configuration[0].kms_key_name == "projects/example-project/locations/europe-west4/keyRings/kr/cryptoKeys/bq" &&
      google_bigquery_table.inference_usage_events.require_partition_filter == true &&
      google_bigquery_table.tool_usage_events.require_partition_filter == true &&
      google_bigquery_table.prompt_audit_events.require_partition_filter == true &&
      google_pubsub_topic.budget_alerts.kms_key_name == "projects/example-project/locations/europe-west4/keyRings/kr/cryptoKeys/ps" &&
      google_pubsub_topic.budget_alerts.message_storage_policy[0].allowed_persistence_regions == toset(["europe-west4"])
    )
    error_message = "BigQuery dataset IDs, require_partition_filter=true, CMEK, and Pub/Sub CMEK + message_storage_policy must be configured."
  }

  assert {
    condition = (
      length(google_monitoring_slo.gateway_availability) == 1 &&
      length(google_monitoring_slo.gateway_latency) == 1 &&
      length(google_monitoring_slo.control_plane_availability) == 1 &&
      length(google_monitoring_alert_policy.gateway_slo_burn_rate_high) == 1 &&
      length(google_monitoring_dashboard.platform_overview) == 1 &&
      length(google_monitoring_alert_policy.cloud_sql_connections_high) == 1 &&
      length(google_monitoring_alert_policy.cloud_sql_memory_high) == 1 &&
      length(google_monitoring_alert_policy.cloud_sql_dr_replica_lag_high) == 1 &&
      length(google_monitoring_alert_policy.redis_clients_high) == 1 &&
      length(google_monitoring_alert_policy.gateway_cpu_high) == 1 &&
      length(google_monitoring_alert_policy.gateway_memory_high) == 1 &&
      length(google_monitoring_alert_policy.gateway_instance_saturation) == 1 &&
      length(google_monitoring_alert_policy.control_plane_cpu_high) == 1 &&
      length(google_monitoring_alert_policy.control_plane_memory_high) == 1 &&
      length(google_monitoring_alert_policy.control_plane_instance_saturation) == 1 &&
      length(google_monitoring_alert_policy.gateway_model_armor_unavailable) == 1 &&
      length(google_monitoring_alert_policy.gateway_model_armor_latency_high) == 1 &&
      length(google_monitoring_alert_policy.weekly_finops_digest_failure) == 1
    )
    error_message = "Wave 5 SLOs, burn-rate alert, dashboard, and resource/Model Armor/digest alerts must be provisioned."
  }
}

run "observability_rejects_invalid_billing_export_table" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    bq_billing_export_table = "bad-table-name; DROP TABLE x"
  }
  expect_failures = [var.bq_billing_export_table]
}

run "data_wires_dr_cmek_and_backup_location" {
  command = plan
  module {
    source = "./modules/data"
  }
  variables {
    enable_sql_dr_replica      = true
    sql_dr_replica_region      = "europe-west1"
    sql_backup_location        = "eu"
    sql_dr_encryption_key_name = "projects/example-project/locations/europe-west1/keyRings/kr/cryptoKeys/sql-dr"
  }

  assert {
    condition = (
      google_sql_database_instance.agy_pg.settings[0].backup_configuration[0].location == "eu" &&
      google_sql_database_instance.control_plane_dr_replica[0].encryption_key_name == "projects/example-project/locations/europe-west1/keyRings/kr/cryptoKeys/sql-dr"
    )
    error_message = "Data module must wire sql_backup_location and sql_dr_encryption_key_name."
  }
}

run "test_vm_gates_installer_on_sha256_and_pins_pip" {
  command = plan
  module {
    source = "./modules/test_vm"
  }
  variables {
    zone                      = "us-central1-b"
    vpc_id                    = "projects/example-project/global/networks/agy-vpc-prod"
    subnet_id                 = "projects/example-project/regions/us-central1/subnetworks/agy-subnet-prod"
    service_account_email     = "agy-test-vm-sa-prod@example-project.iam.gserviceaccount.com"
    gateway_service_uri       = "https://example-abc123-uc.a.run.app"
    control_plane_service_uri = "https://cp-abc123-uc.a.run.app"
    agy_installer_sha256      = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  }

  assert {
    condition = (
      strcontains(google_compute_instance.agy_test_vm.metadata["startup-script"], "sha256sum") &&
      strcontains(google_compute_instance.agy_test_vm.metadata["startup-script"], "fastapi==0.115.6") &&
      strcontains(google_compute_instance.agy_test_vm.metadata["startup-script"], "uvicorn==0.34.0") &&
      strcontains(google_compute_instance.agy_test_vm.metadata["startup-script"], "httpx==0.28.1") &&
      !strcontains(google_compute_instance.agy_test_vm.metadata["startup-script"], "curl -fsSL https://antigravity.google/cli/install.sh | bash")
    )
    error_message = "test_vm startup-script must verify installer SHA-256 and pin fastapi/uvicorn/httpx versions."
  }
}
