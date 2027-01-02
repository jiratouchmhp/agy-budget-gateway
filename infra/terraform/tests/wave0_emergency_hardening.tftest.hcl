# Verifies Wave 0 emergency hardening Terraform changes:
# - OPS-01 / LIVE-01: ag_audit_prompts uses default_partition_expiration_ms (never default_table_expiration_ms)
# - OPS-02: Memorystore Redis enforces maxmemory-policy = noeviction
# - OPS-02: Cloud Monitoring alert redis_evicted_keys is provisioned when enable_monitoring_alerts is true
# Runs offline with mocked providers: terraform test -filter=tests/wave0_emergency_hardening.tftest.hcl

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
  environment              = "pilot"
  pg_password              = "mock-ephemeral-pg-password"
  alert_notification_email = "ops@example.com"
  gateway_sa_email         = "agy-gateway-sa-pilot@example-project.iam.gserviceaccount.com"
  control_plane_sa_email   = "agy-control-plane-sa-pilot@example-project.iam.gserviceaccount.com"
  soc_audit_cmek_key_id    = "projects/example-project/locations/us-central1/keyRings/agy/cryptoKeys/agy"
  alert_push_base_url      = "https://example-abc123-uc.a.run.app"
  alert_push_sa_email      = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"
  maintenance_job_name     = "agy-maintenance-job-pilot"
  psa_network_id           = "projects/example-project/global/networks/agy-vpc-pilot"
  pg_password_secret_id    = "agy-pg-password-pilot"
}

run "observability_uses_partition_expiration_and_provisions_redis_eviction_alert" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    prompt_audit_retention_days = 90
    enable_monitoring_alerts    = true
    alert_notification_email    = "ops@example.com"
  }

  assert {
    condition = (
      google_bigquery_dataset.ag_audit_prompts.default_table_expiration_ms == null &&
      google_bigquery_dataset.ag_audit_prompts.default_partition_expiration_ms == var.prompt_audit_retention_days * 86400 * 1000
    )
    error_message = "ag_audit_prompts must leave default_table_expiration_ms unset (null) and set default_partition_expiration_ms to prompt_audit_retention_days * 86400 * 1000."
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.redis_evicted_keys) == 1 &&
      google_monitoring_alert_policy.redis_evicted_keys[0].combiner == "OR" &&
      google_monitoring_alert_policy.redis_evicted_keys[0].enabled == true &&
      strcontains(google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].filter, "resource.type = \"redis_instance\"") &&
      strcontains(google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].filter, "resource.labels.instance_id = \"projects/example-project/locations/us-central1/instances/agy-budget-redis-pilot\"") &&
      strcontains(google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].filter, "metric.type = \"redis.googleapis.com/stats/evicted_keys\"") &&
      google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].duration == "0s" &&
      google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].comparison == "COMPARISON_GT" &&
      google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].threshold_value == 0 &&
      google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].aggregations[0].alignment_period == "60s" &&
      google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].aggregations[0].per_series_aligner == "ALIGN_RATE" &&
      google_monitoring_alert_policy.redis_evicted_keys[0].conditions[0].condition_threshold[0].aggregations[0].cross_series_reducer == "REDUCE_SUM" &&
      length(google_monitoring_alert_policy.redis_evicted_keys[0].notification_channels) == 1
    )
    error_message = "redis_evicted_keys alert policy must be created with the expected Redis evicted_keys rate filter, > 0 threshold, and notification channel when enable_monitoring_alerts is true."
  }
}

run "observability_omits_redis_eviction_alert_when_disabled" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_monitoring_alerts = false
  }

  assert {
    condition     = length(google_monitoring_alert_policy.redis_evicted_keys) == 0
    error_message = "redis_evicted_keys must be omitted when enable_monitoring_alerts is false."
  }
}

run "data_enforces_redis_noeviction_policy" {
  command = plan
  module {
    source = "./modules/data"
  }

  assert {
    condition     = google_redis_instance.agy_budget_redis.redis_configs["maxmemory-policy"] == "noeviction"
    error_message = "agy_budget_redis must set redis_configs[\"maxmemory-policy\"] = \"noeviction\"."
  }
}
