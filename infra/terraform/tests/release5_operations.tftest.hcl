# Verifies Release 5 operations Terraform changes:
# - #85 (op3): Gateway & Control Plane 5xx ratio (> 2%) AND count (>= 10) in 5m,
#   Gateway HTTP 429 "no available instance" log-based metric + alert (>= 10 in 5m),
#   missing scheduled job runs (IdP sync 1h, maintenance 3h) via condition_absent,
#   and Cloud SQL disk alert documentation naming LiteLLM_SpendLogs
# - #84 (op2): BigQuery dropped usage row log-based alert (bq_usage_row_dropped)
# - #90 (pg3): Model Armor blocked-request log-based alert capped at 1/hour (3600s)
# - #86 (op6/db5): HA prod min_instances defaults (2 Gateway, 2 Control Plane),
#   explicit Cloud SQL max_connections flag on primary + DR replica, and
#   precondition blocking undersized cloud_sql_max_connections
# Runs offline with mocked providers: terraform test -filter=tests/release5_operations.tftest.hcl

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
  mock_data "google_secret_manager_secret_version" {
    defaults = {
      secret_data = "mock-secret-value"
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
  mock_resource "google_monitoring_notification_channel" {
    defaults = {
      id = "projects/example-project/notificationChannels/123456789"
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
  project_id               = "example-project"
  region                   = "us-central1"
  environment              = "prod"
  pg_password              = "mock-ephemeral-pg-password"
  alert_notification_email = "ops@example.com"
  gateway_image            = "us-central1-docker.pkg.dev/example-project/agy/gateway:1"
  control_plane_image      = "us-central1-docker.pkg.dev/example-project/agy/control-plane:1"
  gateway_sa_email         = "agy-gateway-sa-prod@example-project.iam.gserviceaccount.com"
  control_plane_sa_email   = "agy-control-plane-sa-prod@example-project.iam.gserviceaccount.com"
  soc_audit_cmek_key_id    = "projects/example-project/locations/us-central1/keyRings/agy/cryptoKeys/agy"
  alert_push_base_url      = "https://example-abc123-uc.a.run.app"
  alert_push_sa_email      = "agy-alerts-sa-prod@example-project.iam.gserviceaccount.com"
  maintenance_job_name     = "agy-maintenance-job-prod"
  psa_network_id           = "projects/example-project/global/networks/agy-vpc-prod"
  pg_password_secret_id    = "agy-pg-password-prod"
}

run "observability_configures_release5_alarms_when_enabled" {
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
      google_monitoring_alert_policy.gateway_5xx_spike[0].combiner == "AND" &&
      length(google_monitoring_alert_policy.gateway_5xx_spike[0].conditions) == 2 &&
      google_monitoring_alert_policy.gateway_5xx_spike[0].conditions[0].condition_threshold[0].threshold_value == 0.02 &&
      google_monitoring_alert_policy.gateway_5xx_spike[0].conditions[0].condition_threshold[0].comparison == "COMPARISON_GT" &&
      strcontains(google_monitoring_alert_policy.gateway_5xx_spike[0].conditions[0].condition_threshold[0].denominator_filter, "run.googleapis.com/request_count") &&
      google_monitoring_alert_policy.gateway_5xx_spike[0].conditions[0].condition_threshold[0].denominator_aggregations[0].alignment_period == "300s" &&
      google_monitoring_alert_policy.gateway_5xx_spike[0].conditions[1].condition_threshold[0].threshold_value == 9 &&
      google_monitoring_alert_policy.gateway_5xx_spike[0].conditions[1].condition_threshold[0].comparison == "COMPARISON_GT" &&
      google_monitoring_alert_policy.gateway_5xx_spike[0].conditions[1].condition_threshold[0].aggregations[0].alignment_period == "300s"
    )
    error_message = "gateway_5xx_spike must require BOTH ratio > 0.02 AND count >= 10 (> 9) in 5m."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.control_plane_5xx_spike[0].combiner == "AND" &&
      length(google_monitoring_alert_policy.control_plane_5xx_spike[0].conditions) == 2 &&
      google_monitoring_alert_policy.control_plane_5xx_spike[0].conditions[0].condition_threshold[0].threshold_value == 0.02 &&
      strcontains(google_monitoring_alert_policy.control_plane_5xx_spike[0].conditions[0].condition_threshold[0].denominator_filter, "agy-control-plane-prod") &&
      google_monitoring_alert_policy.control_plane_5xx_spike[0].conditions[1].condition_threshold[0].threshold_value == 9
    )
    error_message = "control_plane_5xx_spike must require BOTH ratio > 0.02 AND count >= 10 (> 9) in 5m."
  }

  assert {
    condition = (
      length(google_logging_metric.gateway_overload_429) == 1 &&
      google_logging_metric.gateway_overload_429[0].name == "agy_gateway_overload_429_prod" &&
      strcontains(google_logging_metric.gateway_overload_429[0].filter, "httpRequest.status = 429") &&
      strcontains(google_logging_metric.gateway_overload_429[0].filter, "no available instance") &&
      length(google_monitoring_alert_policy.gateway_overload_429) == 1 &&
      strcontains(google_monitoring_alert_policy.gateway_overload_429[0].conditions[0].condition_threshold[0].filter, "logging.googleapis.com/user/agy_gateway_overload_429_prod") &&
      google_monitoring_alert_policy.gateway_overload_429[0].conditions[0].condition_threshold[0].threshold_value == 9 &&
      google_monitoring_alert_policy.gateway_overload_429[0].conditions[0].condition_threshold[0].aggregations[0].alignment_period == "300s" &&
      length(google_monitoring_alert_policy.gateway_overload_429[0].notification_channels) == 1
    )
    error_message = "gateway_overload_429 must track Cloud Run 429 no-available-instance aborts and alert at >= 10 (> 9) in 5m."
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.gateway_bq_usage_row_dropped) == 1 &&
      google_monitoring_alert_policy.gateway_bq_usage_row_dropped[0].combiner == "OR" &&
      strcontains(google_monitoring_alert_policy.gateway_bq_usage_row_dropped[0].conditions[0].condition_matched_log[0].filter, "jsonPayload.event=\"bq_usage_row_dropped\"") &&
      strcontains(google_monitoring_alert_policy.gateway_bq_usage_row_dropped[0].conditions[0].condition_matched_log[0].filter, "agy-litellm-gateway-prod") &&
      google_monitoring_alert_policy.gateway_bq_usage_row_dropped[0].alert_strategy[0].notification_rate_limit[0].period == "300s" &&
      length(google_monitoring_alert_policy.gateway_bq_usage_row_dropped[0].notification_channels) == 1
    )
    error_message = "gateway_bq_usage_row_dropped must alert on jsonPayload.event=\"bq_usage_row_dropped\" using existing notification channels."
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.gateway_model_armor_blocked) == 1 &&
      google_monitoring_alert_policy.gateway_model_armor_blocked[0].combiner == "OR" &&
      strcontains(google_monitoring_alert_policy.gateway_model_armor_blocked[0].conditions[0].condition_matched_log[0].filter, "jsonPayload.component=\"agy-litellm-gateway\" AND jsonPayload.model_armor_verdict=\"BLOCKED\"") &&
      google_monitoring_alert_policy.gateway_model_armor_blocked[0].alert_strategy[0].notification_rate_limit[0].period == "3600s" &&
      length(google_monitoring_alert_policy.gateway_model_armor_blocked[0].notification_channels) == 1
    )
    error_message = "gateway_model_armor_blocked must filter blocked Model Armor gateway logs and rate-limit notifications to 3600s."
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.idp_sync_job_failure) == 1 &&
      length(google_monitoring_alert_policy.idp_sync_job_missing) == 1 &&
      google_monitoring_alert_policy.idp_sync_job_missing[0].conditions[0].condition_absent[0].duration == "3600s" &&
      strcontains(google_monitoring_alert_policy.idp_sync_job_missing[0].conditions[0].condition_absent[0].filter, "agy-idp-directory-sync-job-prod") &&
      strcontains(google_monitoring_alert_policy.idp_sync_job_missing[0].conditions[0].condition_absent[0].filter, "metric.labels.result = \"succeeded\"") &&
      length(google_monitoring_alert_policy.maintenance_job_missing) == 1 &&
      google_monitoring_alert_policy.maintenance_job_missing[0].conditions[0].condition_absent[0].duration == "10800s" &&
      strcontains(google_monitoring_alert_policy.maintenance_job_missing[0].conditions[0].condition_absent[0].filter, "agy-maintenance-job-prod") &&
      strcontains(google_monitoring_alert_policy.maintenance_job_missing[0].conditions[0].condition_absent[0].filter, "metric.labels.result = \"succeeded\"")
    )
    error_message = "Missing scheduled job alerts must use condition_absent for IdP sync (3600s) and maintenance (10800s) succeeded executions."
  }

  assert {
    condition     = strcontains(google_monitoring_alert_policy.cloud_sql_disk_high[0].documentation[0].content, "LiteLLM_SpendLogs")
    error_message = "cloud_sql_disk_high documentation must mention LiteLLM_SpendLogs."
  }
}

run "observability_omits_release5_alarms_when_disabled" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_monitoring_alerts = false
  }

  assert {
    condition = (
      length(google_logging_metric.gateway_overload_429) == 0 &&
      length(google_monitoring_alert_policy.gateway_overload_429) == 0 &&
      length(google_monitoring_alert_policy.gateway_bq_usage_row_dropped) == 0 &&
      length(google_monitoring_alert_policy.gateway_model_armor_blocked) == 0 &&
      length(google_monitoring_alert_policy.idp_sync_job_failure) == 0 &&
      length(google_monitoring_alert_policy.idp_sync_job_missing) == 0 &&
      length(google_monitoring_alert_policy.maintenance_job_missing) == 0
    )
    error_message = "All Release 5 monitoring alerts and log-based metrics must be omitted when enable_monitoring_alerts is false."
  }
}

run "data_sets_max_connections_flag_on_primary_and_dr_replica" {
  command = plan
  module {
    source = "./modules/data"
  }
  variables {
    cloud_sql_max_connections = 600
    enable_sql_dr_replica     = true
    sql_dr_replica_region     = "us-east1"
  }

  assert {
    condition = (
      { for f in google_sql_database_instance.agy_pg.settings[0].database_flags : f.name => f.value }["max_connections"] == "600" &&
      { for f in google_sql_database_instance.control_plane_dr_replica[0].settings[0].database_flags : f.name => f.value }["max_connections"] == "600"
    )
    error_message = "Both primary Cloud SQL and DR replica must set database_flags max_connections to cloud_sql_max_connections."
  }
}

run "data_rejects_out_of_range_max_connections" {
  command = plan
  module {
    source = "./modules/data"
  }
  variables {
    cloud_sql_max_connections = 10
  }
  expect_failures = [var.cloud_sql_max_connections]
}

run "root_defaults_ha_prod_min_instances_and_accepts_default_connection_budget" {
  command = plan

  assert {
    condition = (
      var.gateway_min_instances == 2 &&
      var.control_plane_min_instances == 2 &&
      var.cloud_sql_max_connections == 600
    )
    error_message = "Root ha_prod defaults must set 2 warm Gateway instances, 2 warm Control Plane instances, and 600 cloud_sql_max_connections."
  }
}

run "root_rejects_undersized_cloud_sql_max_connections_for_scaled_services" {
  command = plan
  variables {
    gateway_max_instances       = 60
    litellm_workers             = 2
    control_plane_max_instances = 5
    cloud_sql_max_connections   = 600
  }
  expect_failures = [terraform_data.cloud_sql_connection_budget]
}

run "root_rejects_one_below_exact_connection_floor" {
  command = plan
  variables {
    gateway_max_instances       = 20
    litellm_workers             = 2
    control_plane_max_instances = 5
    cloud_sql_max_connections   = 417
  }
  expect_failures = [terraform_data.cloud_sql_connection_budget]
}

run "root_accepts_exact_connection_floor" {
  command = plan
  variables {
    gateway_max_instances       = 20
    litellm_workers             = 2
    control_plane_max_instances = 5
    cloud_sql_max_connections   = 418
  }

  assert {
    condition     = var.cloud_sql_max_connections == 418
    error_message = "Exact 418-connection floor (ceil(300 * 1.25) + 40 jobs + 3 reserved) must pass."
  }
}

run "root_accepts_pilot_preset_connection_budget" {
  command = plan
  variables {
    environment                 = "pilot"
    deployment_profile          = "pilot"
    pg_tier                     = "db-custom-2-7680"
    pg_availability_type        = "ZONAL"
    gateway_min_instances       = 1
    control_plane_min_instances = 1
    gateway_max_instances       = 20
    litellm_workers             = 2
    control_plane_max_instances = 5
    cloud_sql_max_connections   = 450
  }

  assert {
    condition     = var.cloud_sql_max_connections == 450
    error_message = "Pilot preset (450 max_connections) must satisfy the 418-connection surge + job pool floor."
  }
}

run "observability_omits_idp_sync_alerts_when_job_disabled" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_monitoring_alerts = true
    enable_idp_sync_job      = false
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.idp_sync_job_failure) == 0 &&
      length(google_monitoring_alert_policy.idp_sync_job_missing) == 0 &&
      length(google_monitoring_alert_policy.idp_sync_scheduler_failure) == 1 &&
      length(google_monitoring_alert_policy.idp_sync_scheduler_missing) == 1 &&
      length(google_monitoring_alert_policy.maintenance_job_missing) == 1
    )
    error_message = "When enable_idp_sync_job is false, IdP sync job alerts must be omitted while Cloud Scheduler IdP sync and maintenance alerts remain enabled."
  }
}

run "root_internal_vpc_without_iap_disables_idp_sync_job_alerts" {
  command = plan
  variables {
    access_mode              = "internal_vpc"
    enable_control_plane_iap = false
    enable_monitoring_alerts = true
  }

  assert {
    condition = (
      !local.enable_idp_sync_job &&
      module.cloud_run.idp_sync_job_name == ""
    )
    error_message = "internal_vpc without IAP must disable the IdP sync Cloud Run job and its alerts."
  }
}

run "root_internal_vpc_with_null_iap_disables_idp_sync_job_alerts" {
  command = plan
  variables {
    access_mode              = "internal_vpc"
    enable_control_plane_iap = null
    enable_monitoring_alerts = true
  }

  assert {
    condition = (
      !local.enable_idp_sync_job &&
      module.cloud_run.idp_sync_job_name == ""
    )
    error_message = "internal_vpc with null enable_control_plane_iap must treat IAP as disabled and omit the IdP sync job and its alerts."
  }
}

run "root_internal_vpc_with_iap_enables_idp_sync_job_alerts" {
  command = plan
  variables {
    access_mode              = "internal_vpc"
    enable_control_plane_iap = true
    enable_monitoring_alerts = true
  }

  assert {
    condition = (
      local.enable_idp_sync_job &&
      module.cloud_run.idp_sync_job_name == "agy-idp-directory-sync-job-prod"
    )
    error_message = "internal_vpc with IAP enabled must deploy the IdP sync job and enable its alerts."
  }
}
