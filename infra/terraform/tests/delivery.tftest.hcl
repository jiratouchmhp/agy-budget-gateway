# Checks how budget alerts, alert emails, SCIM and the hourly checks are wired together.
# Every provider is a stand-in, so this needs no Google Cloud project: terraform test

mock_provider "google" {
  mock_resource "google_cloud_run_v2_service" {
    defaults = {
      uri = "https://example-abc123-uc.a.run.app"
    }
  }
}
mock_provider "google-beta" {}
mock_provider "tls" {}

variables {
  project_id               = "example-project"
  project_number           = "123456789012"
  region                   = "us-central1"
  environment              = "pilot"
  alert_notification_email = "ops@example.com"
  alert_push_sa_email      = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"

  # modules/observability
  gateway_sa_email       = "agy-gateway-sa-pilot@example-project.iam.gserviceaccount.com"
  control_plane_sa_email = "agy-control-plane-sa-pilot@example-project.iam.gserviceaccount.com"
  soc_audit_cmek_key_id  = "projects/example-project/locations/us-central1/keyRings/agy/cryptoKeys/agy"
  alert_push_base_url    = "https://example-abc123-uc.a.run.app"
  maintenance_job_name   = "agy-maintenance-job-pilot"

  # modules/cloud_run
  access_mode                = "multi_device"
  auth_mode                  = "gcp_identity"
  seed_mode                  = "bootstrap"
  enable_control_plane_iap   = true
  vpc_name                   = "agy-gateway-vpc-pilot"
  subnet_name                = "agy-subnet-pilot"
  gateway_service_name       = "agy-litellm-gateway-pilot"
  control_plane_service_name = "agy-control-plane-pilot"
  gateway_image              = "us-central1-docker.pkg.dev/example-project/agy/gateway:1"
  control_plane_image        = "us-central1-docker.pkg.dev/example-project/agy/control-plane:1"
  idp_sync_sa_email          = "agy-idp-sync-sa-pilot@example-project.iam.gserviceaccount.com"
  gateway_secret_ids = {
    "agy-litellm-master-key"  = "agy-litellm-master-key-pilot"
    "agy-litellm-salt-key"    = "agy-litellm-salt-key-pilot"
    "agy-pg-password"         = "agy-pg-password-pilot"
    "agy-client-ip-hash-salt" = "agy-client-ip-hash-salt-pilot"
  }
  control_plane_secret_ids = {
    "agy-litellm-master-key"       = "agy-litellm-master-key-pilot"
    "agy-pg-password"              = "agy-pg-password-pilot"
    "agy-oidc-client-secret"       = "agy-oidc-client-secret-pilot"
    "agy-session-secret"           = "agy-session-secret-pilot"
    "agy-bootstrap-admin-password" = "agy-bootstrap-admin-password-pilot"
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
  soc_audit_table_fqn      = "example-project.ag_audit_prompts.prompt_audit_events"
  idp_provider             = "entra_id"
  oidc_issuer_url          = "https://login.example.com"
  oidc_client_id           = "example-client-id"
  gateway_public_url       = "https://gateway.example.com"
  control_plane_public_url = "https://portal.example.com"
}

run "alerts_are_pushed_to_the_gateway" {
  command = plan
  override_resource {
    target          = google_pubsub_topic.budget_alerts_dlq
    override_during = plan
    values = {
      id = "projects/example-project/topics/agy-budget-alerts-dlq-prod"
    }
  }
  module {
    source = "./modules/observability"
  }

  assert {
    condition     = google_pubsub_subscription.budget_alerts_sub.push_config[0].push_endpoint == "https://example-abc123-uc.a.run.app/agy-broker/internal/alerts"
    error_message = "Budget alerts must be delivered to the Gateway's alert address."
  }
  assert {
    condition = (
      google_pubsub_subscription.budget_alerts_sub.push_config[0].oidc_token[0].service_account_email == var.alert_push_sa_email &&
      google_pubsub_subscription.budget_alerts_sub.push_config[0].oidc_token[0].audience == var.alert_push_base_url
    )
    error_message = "Every delivery needs an identity token of the alert account, made out to the Gateway address."
  }
  assert {
    condition = (
      google_pubsub_subscription.budget_alerts_sub.dead_letter_policy[0].max_delivery_attempts == 5 &&
      google_pubsub_subscription.budget_alerts_dlq_sub.topic == google_pubsub_topic.budget_alerts_dlq.id
    )
    error_message = "Undelivered alerts must end up where an operator can read them."
  }
  assert {
    condition = (
      google_pubsub_subscription.budget_alerts_sub.expiration_policy[0].ttl == "" &&
      google_pubsub_subscription.budget_alerts_dlq_sub.expiration_policy[0].ttl == ""
    )
    error_message = "A quiet month must not delete the subscriptions."
  }
}

run "deliveries_never_append_query_string_token" {
  command = plan
  module {
    source = "./modules/observability"
  }

  assert {
    condition = (
      endswith(google_pubsub_subscription.budget_alerts_sub.push_config[0].push_endpoint, "/agy-broker/internal/alerts") &&
      !strcontains(google_pubsub_subscription.budget_alerts_sub.push_config[0].push_endpoint, "token=") &&
      length(google_pubsub_subscription.budget_alerts_sub.push_config[0].oidc_token) == 1
    )
    error_message = "Pub/Sub push_endpoint must use OIDC / header relay auth and never pass a token in the query string (OPS-16)."
  }
}

run "control_plane_expects_what_pubsub_sends" {
  module {
    source = "./modules/cloud_run"
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["PUBSUB_PUSH_AUDIENCE"] == output.alert_push_base_url &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["PUBSUB_PUSH_SERVICE_ACCOUNT_EMAIL"] == var.alert_push_sa_email
    )
    error_message = "The Control Plane must expect the address and account that the subscription uses."
  }
  assert {
    condition     = google_cloud_run_v2_service_iam_member.gateway_alert_push_invoker.member == "serviceAccount:${var.alert_push_sa_email}"
    error_message = "Pub/Sub must be allowed to call the Gateway."
  }
  assert {
    condition     = !contains([for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name], "PUBSUB_PUSH_TOKEN")
    error_message = "No extra token is mounted unless alert_push_token_secret_id is explicitly configured."
  }
  assert {
    condition = alltrue([
      for service in [google_cloud_run_v2_service.control_plane, google_cloud_run_v2_service.litellm_gateway] :
      { for e in service.template[0].containers[0].env : e.name => e.value }["SCIM_RELAY_ENABLED"] == "false"
    ])
    error_message = "SCIM through the Gateway must be off until someone turns it on."
  }
}

run "private_network_mounts_optional_out_of_band_push_token_secret" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    access_mode                 = "internal_vpc"
    enable_control_plane_iap    = false
    argolis_require_invoker_iam = true
    alert_push_token_secret_id  = "agy-alert-push-token-pilot"
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["PUBSUB_PUSH_TOKEN"] == "agy-alert-push-token-pilot" &&
      google_secret_manager_secret_iam_member.alert_push_token_secret_control_plane_accessor[0].secret_id == "agy-alert-push-token-pilot"
    )
    error_message = "When alert_push_token_secret_id is provided, Control Plane must mount PUBSUB_PUSH_TOKEN from Secret Manager with accessor IAM."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["CONTROL_PLANE_INTERNAL_ONLY"] == "true"
    error_message = "The console must not offer a SCIM address that nobody outside can reach."
  }
}

run "hourly_checks_run_as_a_job" {
  module {
    source = "./modules/cloud_run"
  }

  assert {
    condition = (
      google_cloud_run_v2_job.maintenance.template[0].template[0].containers[0].command[1] == "apps/api/dist/maintenanceJob.js" &&
      google_cloud_scheduler_job.maintenance.schedule == "5 * * * *" &&
      endswith(google_cloud_scheduler_job.maintenance.http_target[0].uri, "/jobs/agy-maintenance-job-pilot:run") &&
      google_cloud_run_v2_job_iam_member.maintenance_job_invoker.member == "serviceAccount:${var.idp_sync_sa_email}"
    )
    error_message = "Cloud Scheduler must start the hourly checks and be allowed to."
  }
  assert {
    condition     = { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["DISABLE_IN_PROCESS_MAINTENANCE"] == "true"
    error_message = "The server must leave the hourly checks to the job."
  }
}

run "email_settings_reach_the_server_and_the_job" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    smtp_host                         = "smtp.example.com"
    smtp_from                         = "ai-budget@example.com"
    smtp_user                         = "ai-budget@example.com"
    smtp_password_secret_id           = "agy-smtp-password-pilot"
    alert_email_webhook_url_secret_id = "agy-alert-webhook-url-pilot"
    enable_scim_relay                 = true
  }

  assert {
    condition = alltrue([
      for containers in [
        google_cloud_run_v2_service.control_plane.template[0].containers,
        google_cloud_run_v2_job.maintenance.template[0].template[0].containers,
      ] :
      { for e in containers[0].env : e.name => e.value }["SMTP_HOST"] == "smtp.example.com" &&
      { for e in containers[0].env : e.name => e.value }["SMTP_PORT"] == "587" &&
      { for e in containers[0].env : e.name => e.value }["SMTP_FROM"] == "ai-budget@example.com" &&
      { for e in containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["SMTP_PASS"] == "agy-smtp-password-pilot" &&
      { for e in containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["ALERT_EMAIL_WEBHOOK_URL"] == "agy-alert-webhook-url-pilot"
    ])
    error_message = "The server and the hourly checks both send email and need the same SMTP and Secret Manager webhook settings."
  }
  assert {
    condition = (
      google_secret_manager_secret_iam_member.email_secrets_control_plane_accessor["SMTP_PASS"].secret_id == "agy-smtp-password-pilot" &&
      google_secret_manager_secret_iam_member.email_secrets_control_plane_accessor["ALERT_EMAIL_WEBHOOK_URL"].secret_id == "agy-alert-webhook-url-pilot"
    )
    error_message = "The Control Plane must be allowed to read the mail password and webhook URL secret."
  }
  assert {
    condition = alltrue([
      for service in [google_cloud_run_v2_service.control_plane, google_cloud_run_v2_service.litellm_gateway] :
      { for e in service.template[0].containers[0].env : e.name => e.value }["SCIM_RELAY_ENABLED"] == "true"
    ])
    error_message = "The Gateway and the Control Plane must agree on SCIM."
  }
}

run "mail_server_without_a_sender_is_refused" {
  command = plan
  module {
    source = "./modules/cloud_run"
  }
  variables {
    smtp_host = "smtp.example.com"
  }
  expect_failures = [google_cloud_run_v2_service.control_plane]
}

run "mail_user_without_a_password_is_refused" {
  command = plan
  module {
    source = "./modules/cloud_run"
  }
  variables {
    smtp_host = "smtp.example.com"
    smtp_from = "ai-budget@example.com"
    smtp_user = "ai-budget@example.com"
  }
  expect_failures = [google_cloud_run_v2_service.control_plane]
}

run "scim_behind_client_certificates_is_refused" {
  command = plan
  module {
    source = "./modules/cloud_run"
  }
  variables {
    enable_gateway_mtls = true
    mtls_edge_secret    = "mock-edge-secret"
    enable_scim_relay   = true
  }
  expect_failures = [google_cloud_run_v2_service.control_plane]
}

run "scim_on_a_private_network_is_refused" {
  command = plan
  module {
    source = "./modules/cloud_run"
  }
  variables {
    access_mode              = "internal_vpc"
    enable_control_plane_iap = false
    enable_scim_relay        = true
  }
  expect_failures = [google_cloud_run_v2_service.control_plane]
}
