# Checks how the evaluation runner job is locked down and connected.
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
  region                   = "us-central1"
  environment              = "pilot"
  pg_password              = "mock-ephemeral-pg-password"
  alert_notification_email = "ops@example.com"

  gateway_image       = "us-central1-docker.pkg.dev/example-project/agy/gateway:1"
  control_plane_image = "us-central1-docker.pkg.dev/example-project/agy/control-plane:1"

  # modules/cloud_run
  project_number             = "123456789012"
  access_mode                = "multi_device"
  auth_mode                  = "local_pilot"
  seed_mode                  = "bootstrap"
  vpc_name                   = "agy-gateway-vpc-pilot"
  subnet_name                = "agy-subnet-pilot"
  gateway_service_name       = "agy-litellm-gateway-pilot"
  control_plane_service_name = "agy-control-plane-pilot"
  gateway_sa_email           = "agy-gateway-sa-pilot@example-project.iam.gserviceaccount.com"
  control_plane_sa_email     = "agy-control-plane-sa-pilot@example-project.iam.gserviceaccount.com"
  idp_sync_sa_email          = "agy-idp-sync-sa-pilot@example-project.iam.gserviceaccount.com"
  alert_push_sa_email        = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"
  eval_runner_sa_email       = "agy-eval-runner-pilot@example-project.iam.gserviceaccount.com"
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
  gateway_public_url       = "https://gateway.example.com"
  control_plane_public_url = "https://portal.example.com"
}

run "no_image_means_no_runner" {
  module {
    source = "./modules/cloud_run"
  }

  assert {
    condition     = length(google_cloud_run_v2_job.eval_runner) == 0 && length(google_cloud_run_v2_job_iam_member.eval_runner_control_plane_executor) == 0
    error_message = "Without an image there must be no runner job and no grant for it."
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.value if e.name == "EVAL_RUNNER_JOB"]) == ""
    error_message = "Without a runner, EVAL_RUNNER_JOB must be empty."
  }
}

run "runner_is_locked_down" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    eval_runner_image = "us-central1-docker.pkg.dev/example-project/agy/eval-runner:1"
  }

  assert {
    condition     = google_cloud_run_v2_job.eval_runner[0].template[0].template[0].service_account == var.eval_runner_sa_email
    error_message = "The runner must use its own service account."
  }
  assert {
    condition     = length(google_cloud_run_v2_job.eval_runner[0].template[0].template[0].vpc_access) == 0
    error_message = "The runner must not be able to reach the VPC."
  }
  assert {
    condition = (
      join(",", [for e in google_cloud_run_v2_job.eval_runner[0].template[0].template[0].containers[0].env : e.name]) == "EVAL_GATEWAY_URL" &&
      one([for e in google_cloud_run_v2_job.eval_runner[0].template[0].template[0].containers[0].env : e.value]) == "https://example-abc123-uc.a.run.app" &&
      length(google_cloud_run_v2_job.eval_runner[0].template[0].template[0].volumes) == 0
    )
    error_message = "The runner gets the Gateway address and nothing else: no secrets and no volumes."
  }
  assert {
    condition = (
      google_cloud_run_v2_job.eval_runner[0].template[0].parallelism == 6 &&
      google_cloud_run_v2_job.eval_runner[0].template[0].template[0].max_retries == 0 &&
      google_cloud_run_v2_job.eval_runner[0].template[0].template[0].timeout == "10800s" &&
      google_cloud_run_v2_job.eval_runner[0].template[0].template[0].execution_environment == "EXECUTION_ENVIRONMENT_GEN2"
    )
    error_message = "The runner needs six tasks at a time, no retries, three hours and the second generation environment."
  }
  assert {
    condition = (
      google_cloud_run_v2_job_iam_member.eval_runner_control_plane_executor[0].role == "roles/run.jobsExecutorWithOverrides" &&
      google_cloud_run_v2_job_iam_member.eval_runner_control_plane_executor[0].name == "agy-eval-runner-pilot" &&
      google_cloud_run_v2_job_iam_member.eval_runner_control_plane_executor[0].member == "serviceAccount:${var.control_plane_sa_email}"
    )
    error_message = "Only the Control Plane may start the runner, and only this job."
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.value if e.name == "EVAL_RUNNER_JOB"]) == "projects/example-project/locations/us-central1/jobs/agy-eval-runner-pilot"
    error_message = "The Control Plane needs the full name of the runner job."
  }
}

run "runner_never_uses_the_default_account" {
  command = plan
  module {
    source = "./modules/cloud_run"
  }
  variables {
    eval_runner_image    = "us-central1-docker.pkg.dev/example-project/agy/eval-runner:1"
    eval_runner_sa_email = ""
  }
  expect_failures = [google_cloud_run_v2_job.eval_runner]
}

run "private_gateway_leaves_the_runner_out" {
  command = plan
  variables {
    access_mode       = "internal_vpc"
    eval_runner_image = "us-central1-docker.pkg.dev/example-project/agy/eval-runner:1"
  }
  expect_failures = [check.eval_runner_reaches_gateway]

  assert {
    condition     = output.eval_runner_job_name == ""
    error_message = "A private Gateway must leave the runner out."
  }
}

run "open_gateway_gets_the_runner" {
  command = plan
  variables {
    eval_runner_image = "us-central1-docker.pkg.dev/example-project/agy/eval-runner:1"
  }

  assert {
    condition     = output.eval_runner_job_name == "agy-eval-runner-pilot"
    error_message = "With an image and an open Gateway the runner must be deployed."
  }
}
