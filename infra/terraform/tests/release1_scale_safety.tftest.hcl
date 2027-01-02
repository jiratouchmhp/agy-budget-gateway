# Verifies Release 1 scale-safety Terraform changes:
# - IdP directory sync Cloud Run Job timeout raised to 600s
# - Gateway TRUSTED_PROXY_HOPS (1 direct Cloud Run, 2 behind internal_vpc or mTLS ALB, or override)
# - Model Armor quota/refusal log-based Cloud Monitoring alert policy
# Runs offline with mocked providers: terraform test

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
  mock_resource "google_cloud_run_v2_service" {
    defaults = {
      uri = "https://example-abc123-uc.a.run.app"
    }
  }
  mock_resource "google_monitoring_notification_channel" {
    defaults = {
      id = "projects/example-project/notificationChannels/123456789"
    }
  }
}

mock_provider "google-beta" {
  mock_resource "google_project_service_identity" {
    defaults = {
      email = "service-123456789012@gcp-sa-cloudscheduler.iam.gserviceaccount.com"
    }
  }
}

mock_provider "tls" {}

variables {
  project_id                 = "example-project"
  project_number             = "123456789012"
  region                     = "us-central1"
  environment                = "pilot"
  pg_password                = "mock-ephemeral-pg-password"
  alert_notification_email   = "ops@example.com"
  alert_push_sa_email        = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"
  gateway_sa_email           = "agy-gateway-sa-pilot@example-project.iam.gserviceaccount.com"
  control_plane_sa_email     = "agy-control-plane-sa-pilot@example-project.iam.gserviceaccount.com"
  soc_audit_cmek_key_id      = "projects/example-project/locations/us-central1/keyRings/agy/cryptoKeys/agy"
  alert_push_base_url        = "https://example-abc123-uc.a.run.app"
  maintenance_job_name       = "agy-maintenance-job-pilot"
  access_mode                = "multi_device"
  auth_mode                  = "local_pilot"
  seed_mode                  = "bootstrap"
  vpc_name                   = "agy-gateway-vpc-pilot"
  subnet_name                = "agy-subnet-pilot"
  gateway_service_name       = "agy-litellm-gateway-pilot"
  control_plane_service_name = "agy-control-plane-pilot"
  gateway_image              = "us-central1-docker.pkg.dev/example-project/agy/gateway:1"
  control_plane_image        = "us-central1-docker.pkg.dev/example-project/agy/control-plane:1"
  idp_sync_sa_email          = "agy-idp-sync-sa-pilot@example-project.iam.gserviceaccount.com"
  gateway_secret_ids = {
    "agy-litellm-master-key"  = "projects/example-project/secrets/agy-litellm-master-key-pilot"
    "agy-litellm-salt-key"    = "projects/example-project/secrets/agy-litellm-salt-key-pilot"
    "agy-pg-password"         = "projects/example-project/secrets/agy-pg-password-pilot"
    "agy-client-ip-hash-salt" = "projects/example-project/secrets/agy-client-ip-hash-salt-pilot"
  }
  control_plane_secret_ids = {
    "agy-litellm-master-key"       = "projects/example-project/secrets/agy-litellm-master-key-pilot"
    "agy-pg-password"              = "projects/example-project/secrets/agy-pg-password-pilot"
    "agy-oidc-client-secret"       = "projects/example-project/secrets/agy-oidc-client-secret-pilot"
    "agy-session-secret"           = "projects/example-project/secrets/agy-session-secret-pilot"
    "agy-bootstrap-admin-password" = "projects/example-project/secrets/agy-bootstrap-admin-password-pilot"
    "agy-broker-signing-key"       = "projects/example-project/secrets/agy-broker-signing-key-pilot"
    "agy-citizen-id-pepper"        = "projects/example-project/secrets/agy-citizen-id-pepper-pilot"
    "agy-mfa-encryption-key"       = "projects/example-project/secrets/agy-mfa-encryption-key-pilot"
  }
  cloud_sql_private_ip     = "10.0.0.2"
  litellm_db_name          = "litellm"
  control_plane_db_name    = "agy_control_plane"
  pg_user                  = "agy"
  redis_host               = "10.0.0.3"
  redis_port               = 6378
  redis_auth_string        = "example"
  redis_server_ca_cert     = "example"
  model_armor_template_id  = "agy-enterprise-sdp-template"
  budget_alerts_topic_id   = "projects/example-project/topics/agy-budget-alerts-pilot"
  finops_table_fqn         = "example-project.ag_finops.inference_usage_events"
  tool_usage_table_fqn     = "example-project.ag_finops.tool_usage_events"
  soc_audit_table_fqn      = "example-project.ag_audit_prompts.prompt_audit_events"
  gateway_public_url       = "https://gateway.example.com"
  control_plane_public_url = "https://portal.example.com"
}

run "cloud_run_direct_defaults_sync_timeout_and_proxy_hops" {
  module {
    source = "./modules/cloud_run"
  }

  assert {
    condition     = google_cloud_run_v2_job.idp_directory_sync[0].template[0].template[0].timeout == "600s"
    error_message = "idp_directory_sync Cloud Run Job timeout must be 600s."
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_HOPS"] == "1" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_HOPS"] == "1"
    )
    error_message = "Direct Cloud Run must pass TRUSTED_PROXY_HOPS=1 to both Gateway and Control Plane."
  }
}

run "cloud_run_gateway_mtls_alb_sets_two_proxy_hops" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    enable_gateway_mtls = true
    mtls_edge_secret    = "example-edge-secret"
  }

  assert {
    condition     = { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_HOPS"] == "2"
    error_message = "Gateway behind mTLS ALB must pass TRUSTED_PROXY_HOPS=2."
  }
}

run "cloud_run_internal_vpc_alb_sets_two_proxy_hops" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    access_mode              = "internal_vpc"
    enable_control_plane_iap = true
  }

  assert {
    condition = (
      google_cloud_run_v2_job.idp_directory_sync[0].template[0].template[0].timeout == "600s" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_HOPS"] == "2"
    )
    error_message = "Gateway behind internal_vpc ALB must pass TRUSTED_PROXY_HOPS=2 and keep 600s sync timeout when IAP enables the job."
  }
}

run "cloud_run_multi_device_custom_trusted_proxy_hops_respects_override" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    trusted_proxy_hops = 3
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_HOPS"] == "3" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_HOPS"] == "3"
    )
    error_message = "Explicit trusted_proxy_hops=3 must map to 3 on both Gateway and Control Plane."
  }
}

run "observability_provisions_model_armor_quota_alert_when_enabled" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_monitoring_alerts = true
    alert_notification_email = "ops@example.com"
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.gateway_model_armor_quota) == 1 &&
      google_monitoring_alert_policy.gateway_model_armor_quota[0].display_name == "AGY Gateway Model Armor Quota / Refusal Spike (pilot)" &&
      google_monitoring_alert_policy.gateway_model_armor_quota[0].combiner == "OR" &&
      strcontains(google_monitoring_alert_policy.gateway_model_armor_quota[0].conditions[0].condition_matched_log[0].filter, "resource.labels.service_name = \"agy-litellm-gateway-pilot\"") &&
      strcontains(google_monitoring_alert_policy.gateway_model_armor_quota[0].conditions[0].condition_matched_log[0].filter, "jsonPayload.error_code=\"MODEL_ARMOR_RATE_LIMITED\"") &&
      strcontains(google_monitoring_alert_policy.gateway_model_armor_quota[0].conditions[0].condition_matched_log[0].filter, "jsonPayload.event=\"model_armor_quota_exceeded\"") &&
      google_monitoring_alert_policy.gateway_model_armor_quota[0].alert_strategy[0].notification_rate_limit[0].period == "300s" &&
      length(google_monitoring_alert_policy.gateway_model_armor_quota[0].notification_channels) == 1
    )
    error_message = "gateway_model_armor_quota must be created with the expected Gateway log filter, 300s rate limit, and notification channel when alerts are enabled."
  }
}

run "observability_omits_model_armor_quota_alert_when_disabled" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_monitoring_alerts = false
  }

  assert {
    condition     = length(google_monitoring_alert_policy.gateway_model_armor_quota) == 0
    error_message = "gateway_model_armor_quota must be omitted when enable_monitoring_alerts is false."
  }
}
