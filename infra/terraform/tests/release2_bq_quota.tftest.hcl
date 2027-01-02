# Verifies Release 2 BigQuery observability guardrails:
# - prompt_audit_events includes nullable is_test, is_eval, and test_actor_email columns
# - google_service_usage_consumer_quota_override caps daily query usage (default 10 TiB/day)
# - bq_daily_scanned_bytes_high alerts at 80% of the daily quota (or custom threshold)
# Runs offline with mocked providers: terraform test -filter=tests/release2_bq_quota.tftest.hcl

mock_provider "google" {}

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
  alert_notification_email = "ops@example.com"
  gateway_sa_email         = "agy-gateway-sa-pilot@example-project.iam.gserviceaccount.com"
  control_plane_sa_email   = "agy-control-plane-sa-pilot@example-project.iam.gserviceaccount.com"
  soc_audit_cmek_key_id    = "projects/example-project/locations/us-central1/keyRings/agy/cryptoKeys/agy"
  alert_push_base_url      = "https://example-abc123-uc.a.run.app"
  alert_push_sa_email      = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"
  maintenance_job_name     = "agy-maintenance-job-pilot"
}

run "observability_adds_soc_test_columns_and_default_daily_bq_quota" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_bq_daily_quota = true
  }

  assert {
    condition = alltrue([
      for col in ["is_test", "is_eval", "test_actor_email"] : contains(
        [for f in jsondecode(google_bigquery_table.prompt_audit_events.schema) : f.name if f.mode == "NULLABLE"],
        col,
      )
    ])
    error_message = "prompt_audit_events must expose nullable is_test, is_eval, and test_actor_email columns."
  }

  assert {
    condition = (
      { for f in jsondecode(google_bigquery_table.prompt_audit_events.schema) : f.name => f.type }["is_test"] == "BOOL" &&
      { for f in jsondecode(google_bigquery_table.prompt_audit_events.schema) : f.name => f.type }["is_eval"] == "BOOL" &&
      { for f in jsondecode(google_bigquery_table.prompt_audit_events.schema) : f.name => f.type }["test_actor_email"] == "STRING"
    )
    error_message = "is_test and is_eval must be BOOL and test_actor_email must be STRING."
  }

  assert {
    condition = (
      length(google_service_usage_consumer_quota_override.bq_daily_query_quota) == 1 &&
      google_service_usage_consumer_quota_override.bq_daily_query_quota[0].service == "bigquery.googleapis.com" &&
      google_service_usage_consumer_quota_override.bq_daily_query_quota[0].metric == "bigquery.googleapis.com%2Fquota%2Fquery%2Fusage" &&
      google_service_usage_consumer_quota_override.bq_daily_query_quota[0].limit == "%2Fd%2Fproject" &&
      google_service_usage_consumer_quota_override.bq_daily_query_quota[0].override_value == "10485760" &&
      google_service_usage_consumer_quota_override.bq_daily_query_quota[0].force == true
    )
    error_message = "Daily BigQuery quota override must default to 10485760 MiB (10 TiB/day) with force=true."
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.bq_daily_scanned_bytes_high) == 1 &&
      strcontains(google_monitoring_alert_policy.bq_daily_scanned_bytes_high[0].conditions[0].condition_threshold[0].filter, "bigquery.googleapis.com/query/scanned_bytes_billed") &&
      google_monitoring_alert_policy.bq_daily_scanned_bytes_high[0].conditions[0].condition_threshold[0].threshold_value == 8388608 * 1048576 &&
      google_monitoring_alert_policy.bq_daily_scanned_bytes_high[0].conditions[0].condition_threshold[0].aggregations[0].alignment_period == "86400s"
    )
    error_message = "Daily BigQuery scanned bytes alert must default to 80% of 10 TiB over 86400s."
  }
}

run "observability_respects_quota_opt_out_and_custom_alert_threshold" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    bq_daily_scanned_alert_mib = 5242880
    enable_monitoring_alerts   = true
  }

  assert {
    condition     = length(google_service_usage_consumer_quota_override.bq_daily_query_quota) == 0
    error_message = "bq_daily_query_quota must be omitted by default (opt-in)."
  }

  assert {
    condition     = google_monitoring_alert_policy.bq_daily_scanned_bytes_high[0].conditions[0].condition_threshold[0].threshold_value == 5242880 * 1048576
    error_message = "Custom bq_daily_scanned_alert_mib must override the alert threshold."
  }
}

run "observability_omits_bq_scanned_alert_when_monitoring_disabled" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    enable_monitoring_alerts = false
  }

  assert {
    condition     = length(google_monitoring_alert_policy.bq_daily_scanned_bytes_high) == 0
    error_message = "bq_daily_scanned_bytes_high must be omitted when enable_monitoring_alerts is false."
  }
}
