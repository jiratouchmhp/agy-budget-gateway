# Verifies Wave 5 audit parity: maintenance & bootstrap_reset job env vars,
# dedicated MFA_ENCRYPTION_KEY secret, CLIENT_RELEASE_BASE_URL, internal_vpc ALB
# /agy-broker/* + /scim/* + /health/* routing, internal_dns_domain, BigQuery views
# & governance, streaming-safe p99 latency alert, test_vm_zone derivation,
# Cloud Run scaling/workers, startup readiness probe, and dead Pub/Sub cleanup.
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
      name = "projects/example-project/roles/agyModelGardenEnabler_pilot"
    }
  }
  mock_resource "google_kms_key_ring" {
    defaults = {
      id = "projects/example-project/locations/us-central1/keyRings/agy-governance-kr-pilot"
    }
  }
  mock_resource "google_kms_crypto_key" {
    defaults = {
      id = "projects/example-project/locations/us-central1/keyRings/agy-governance-kr-pilot/cryptoKeys/agy-soc-prompt-audit-key"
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
  project_id               = "example-project"
  project_number           = "123456789012"
  region                   = "us-central1"
  environment              = "pilot"
  pg_password              = "mock-ephemeral-pg-password"
  alert_notification_email = "ops@example.com"
  alert_push_sa_email      = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"

  # modules/observability
  gateway_sa_email       = "agy-gateway-sa-pilot@example-project.iam.gserviceaccount.com"
  control_plane_sa_email = "agy-control-plane-sa-pilot@example-project.iam.gserviceaccount.com"
  soc_audit_cmek_key_id  = "projects/example-project/locations/us-central1/keyRings/agy/cryptoKeys/agy"
  alert_push_base_url    = "https://example-abc123-uc.a.run.app"
  maintenance_job_name   = "agy-maintenance-job-pilot"

  # modules/cloud_run & modules/networking
  vpc_cidr                   = "10.42.0.0/20"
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

run "maintenance_and_bootstrap_reset_jobs_have_full_env_parity" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    enable_bootstrap_reset_job     = true
    enable_gateway_mtls            = false
    allow_phase1_static_keys       = false
    model_garden_maas_only         = true
    enable_model_garden_management = true
    prompt_audit_retention_days    = 30
    oidc_service_account_roles     = "agy-idp-sync-sa-pilot@example-project.iam.gserviceaccount.com=directory_sync"
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_job.maintenance.template[0].template[0].containers[0].env : e.name => e.value }["LITELLM_INTERNAL_URL"] == google_cloud_run_v2_service.litellm_gateway.uri &&
      { for e in google_cloud_run_v2_job.maintenance.template[0].template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["LITELLM_MASTER_KEY"] == "projects/example-project/secrets/agy-litellm-master-key-pilot" &&
      { for e in google_cloud_run_v2_job.maintenance.template[0].template[0].containers[0].env : e.name => e.value }["BQ_SOC_AUDIT_TABLE"] == "example-project.ag_audit_prompts.prompt_audit_events" &&
      { for e in google_cloud_run_v2_job.maintenance.template[0].template[0].containers[0].env : e.name => e.value }["BQ_TOOL_USAGE_TABLE"] == "example-project.ag_finops.tool_usage_events" &&
      contains([for e in google_cloud_run_v2_job.maintenance.template[0].template[0].containers[0].env : e.name], "LITELLM_IAM_AUDIENCE")
    )
    error_message = "maintenance job must include LITELLM_INTERNAL_URL, LITELLM_IAM_AUDIENCE, LITELLM_MASTER_KEY, BQ_SOC_AUDIT_TABLE, and BQ_TOOL_USAGE_TABLE."
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["CITIZEN_ID_PEPPER"] == "projects/example-project/secrets/agy-citizen-id-pepper-pilot" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["MFA_ENCRYPTION_KEY"] == "projects/example-project/secrets/agy-mfa-encryption-key-pilot" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["ALLOW_PHASE1_STATIC_KEYS"] == "false" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["MTLS_ENABLED"] == "false" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["MODEL_GARDEN_MAAS_ONLY"] == "true" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["ENABLE_MODEL_GARDEN_MANAGEMENT"] == "true" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["PROMPT_AUDIT_RETENTION_DAYS"] == "30" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["OIDC_SERVICE_ACCOUNT_ROLES"] == "agy-idp-sync-sa-pilot@example-project.iam.gserviceaccount.com=directory_sync" &&
      !contains([for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name], "BUDGET_ALERTS_TOPIC")
    )
    error_message = "bootstrap_reset job must wire CITIZEN_ID_PEPPER, MFA_ENCRYPTION_KEY, posture/Model Garden env vars, PROMPT_AUDIT_RETENTION_DAYS, OIDC_SERVICE_ACCOUNT_ROLES, and omit dead BUDGET_ALERTS_TOPIC."
  }
}

run "security_provisions_mfa_encryption_key_strictly_for_control_plane" {
  command = plan
  module {
    source = "./modules/security"
  }

  assert {
    condition = (
      google_secret_manager_secret.secrets["agy-mfa-encryption-key"].secret_id == "agy-mfa-encryption-key-pilot" &&
      google_secret_manager_secret_iam_member.control_plane_secret_access["agy-mfa-encryption-key"].role == "roles/secretmanager.secretAccessor" &&
      !contains(keys(google_secret_manager_secret_iam_member.gateway_secret_access), "agy-mfa-encryption-key") &&
      output.mfa_encryption_key_secret_id == "projects/example-project/secrets/agy-mfa-encryption-key-pilot"
    )
    error_message = "agy-mfa-encryption-key-<env> must be provisioned and granted roles/secretmanager.secretAccessor strictly to control_plane_sa (never gateway_sa)."
  }
}

run "cloud_run_wires_mfa_key_client_release_url_probes_scaling_and_drops_dead_pubsub_env" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    client_release_base_url       = "https://releases.example.com/agy-connect/v1.1.0"
    client_extension_publisher_id = "acme-ai.agy-connect"
    trusted_proxy_hops            = 2
    broker_relay_secret_id        = "agy-broker-relay-secret-pilot"
    gateway_min_instances         = 2
    gateway_max_instances         = 40
    gateway_max_concurrency       = 120
    gateway_cpu                   = "8"
    gateway_memory                = "16Gi"
    litellm_workers               = 4
    control_plane_min_instances   = 2
    control_plane_max_instances   = 10
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["MFA_ENCRYPTION_KEY"] == "projects/example-project/secrets/agy-mfa-encryption-key-pilot" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["CLIENT_RELEASE_BASE_URL"] == "https://releases.example.com/agy-connect/v1.1.0" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["CLIENT_EXTENSION_PUBLISHER_ID"] == "acme-ai.agy-connect" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["TRUSTED_PROXY_HOPS"] == "2" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["AGY_BROKER_RELAY_SECRET"] == "agy-broker-relay-secret-pilot" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["AGY_BROKER_RELAY_SECRET"] == "agy-broker-relay-secret-pilot"
    )
    error_message = "Control Plane and Gateway must mount MFA_ENCRYPTION_KEY, CLIENT_RELEASE_BASE_URL, CLIENT_EXTENSION_PUBLISHER_ID, TRUSTED_PROXY_HOPS, and optional AGY_BROKER_RELAY_SECRET."
  }

  assert {
    condition = (
      contains([for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name], "BUDGET_ALERTS_TOPIC") &&
      !contains([for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name], "BUDGET_ALERTS_TOPIC")
    )
    error_message = "BUDGET_ALERTS_TOPIC must remain on litellm_gateway and be removed from control_plane."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.litellm_gateway.template[0].max_instance_request_concurrency == 120 &&
      google_cloud_run_v2_service.litellm_gateway.template[0].scaling[0].min_instance_count == 2 &&
      google_cloud_run_v2_service.litellm_gateway.template[0].scaling[0].max_instance_count == 40 &&
      google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].resources[0].limits["cpu"] == "8" &&
      google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].resources[0].limits["memory"] == "16Gi" &&
      { for e in google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].env : e.name => e.value }["LITELLM_WORKERS"] == "4" &&
      google_cloud_run_v2_service.control_plane.template[0].scaling[0].min_instance_count == 2 &&
      google_cloud_run_v2_service.control_plane.template[0].scaling[0].max_instance_count == 10
    )
    error_message = "Cloud Run Gateway & Control Plane scaling, resources, max concurrency, and LITELLM_WORKERS must be parameterized."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].startup_probe[0].http_get[0].path == "/healthz" &&
      google_cloud_run_v2_service.litellm_gateway.template[0].containers[0].liveness_probe[0].http_get[0].path == "/health/liveliness"
    )
    error_message = "Gateway startup_probe must verify readiness at /healthz while liveness_probe remains on /health/liveliness."
  }
}

run "internal_vpc_alb_routes_broker_scim_health_and_custom_dns_domain" {
  module {
    source = "./modules/networking"
  }
  variables {
    deployment_profile               = "pilot"
    enable_internal_alb              = true
    create_self_signed_internal_cert = true
    allow_stateful_self_signed_ca    = true
    internal_dns_domain              = "ai.acme.internal"
    gateway_public_url               = "https://agy-gateway.ai.acme.internal"
    control_plane_public_url         = "https://ai-portal.ai.acme.internal"
  }

  assert {
    condition = alltrue([
      for pm_name in ["gateway-routes", "agy-routes"] : alltrue([
        for expected_prefix in ["/agy-broker/", "/scim/", "/health/"] : contains(
          flatten([
            for pm in google_compute_region_url_map.internal_alb[0].path_matcher : [
              for rr in pm.route_rules : [
                for mr in rr.match_rules : mr.prefix_match
              ] if rr.priority == 10 && rr.service == google_compute_region_backend_service.gateway_backend[0].id
            ] if pm.name == pm_name
          ]),
          expected_prefix
        )
      ])
    ])
    error_message = "Both gateway-routes and fallback agy-routes on internal_vpc ALB must route /agy-broker/, /scim/, and /health/ to gateway_backend."
  }

  assert {
    condition = (
      google_dns_managed_zone.corp_internal[0].dns_name == "ai.acme.internal." &&
      google_dns_record_set.gateway_a[0].name == "agy-gateway.ai.acme.internal." &&
      google_dns_record_set.control_plane_a[0].name == "ai-portal.ai.acme.internal."
    )
    error_message = "internal_dns_domain must parameterize the Private Cloud DNS zone and A-records."
  }
}

run "observability_provisions_bq_views_governance_and_streaming_latency_alert" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    bq_deletion_protection   = true
    bq_finops_retention_days = 365
    bq_billing_export_table  = "billing-proj.billing_ds.gcp_billing_export_v1_000000"
  }

  assert {
    condition = (
      google_bigquery_table.v_tool_usage_unified.table_id == "v_tool_usage_unified" &&
      google_bigquery_table.v_tool_usage_unified.view[0].use_legacy_sql == false &&
      strcontains(google_bigquery_table.v_tool_usage_unified.view[0].query, "tool_usage_events") &&
      google_bigquery_table.v_finops_hierarchy_monthly.table_id == "v_finops_hierarchy_monthly" &&
      google_bigquery_table.v_finops_focus_daily.table_id == "v_finops_focus_daily" &&
      google_bigquery_table.v_finops_attribution_daily.table_id == "v_finops_attribution_daily" &&
      length(google_bigquery_table.v_reconciliation_daily) == 1 &&
      google_bigquery_table.v_reconciliation_daily[0].table_id == "v_reconciliation_daily" &&
      output.tool_usage_unified_view_fqn == "example-project.ag_finops.v_tool_usage_unified"
    )
    error_message = "Observability module must provision v_tool_usage_unified and all canonical BigQuery views from db/bigquery_views.sql."
  }

  assert {
    condition = (
      google_bigquery_table.inference_usage_events.deletion_protection == true &&
      google_bigquery_table.tool_usage_events.deletion_protection == true &&
      google_bigquery_table.prompt_audit_events.deletion_protection == true &&
      google_bigquery_table.v_tool_usage_unified.deletion_protection == false &&
      google_bigquery_table.inference_usage_events.time_partitioning[0].expiration_ms == 365 * 86400000 &&
      google_bigquery_table.tool_usage_events.time_partitioning[0].expiration_ms == 365 * 86400000
    )
    error_message = "bq_deletion_protection and bq_finops_retention_days must configure Plane A/B BigQuery tables cleanly while views stay unprotected."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.gateway_p99_latency_high[0].conditions[0].condition_threshold[0].threshold_value == 60000 &&
      google_pubsub_topic_iam_member.gateway_budget_alerts_publisher.member == "serviceAccount:${var.gateway_sa_email}"
    )
    error_message = "gateway_p99_latency_high must default to 60000 ms (streaming-safe) and keep gateway_sa as Pub/Sub publisher."
  }
}

run "observability_skips_reconciliation_view_when_billing_table_empty" {
  command = plan
  module {
    source = "./modules/observability"
  }
  variables {
    bq_billing_export_table          = ""
    gateway_p99_latency_threshold_ms = 90000
  }

  assert {
    condition = (
      length(google_bigquery_table.v_reconciliation_daily) == 0 &&
      google_bigquery_table.inference_usage_events.deletion_protection == false &&
      google_monitoring_alert_policy.gateway_p99_latency_high[0].conditions[0].condition_threshold[0].threshold_value == 90000
    )
    error_message = "v_reconciliation_daily must be skipped when bq_billing_export_table is empty, and custom gateway_p99_latency_threshold_ms must apply."
  }
}

run "root_derives_test_vm_zone_from_region_and_wires_audit_parity" {
  command = plan
  variables {
    region                  = "europe-west4"
    enable_test_vm          = true
    test_vm_zone            = ""
    client_release_base_url = "https://releases.example.com/v1.1.0"
    litellm_workers         = 3
    gateway_max_concurrency = 100
  }

  assert {
    condition     = module.test_vm[0].vm_zone == "europe-west4-b"
    error_message = "When test_vm_zone is omitted/empty, root module must derive '<var.region>-b' (europe-west4-b)."
  }

  assert {
    condition     = module.security.mfa_encryption_key_secret_id == "projects/example-project/secrets/agy-mfa-encryption-key-pilot"
    error_message = "Root module must create agy-mfa-encryption-key-<env> in module.security."
  }

  assert {
    condition     = module.observability.tool_usage_unified_view_fqn == "example-project.ag_finops.v_tool_usage_unified"
    error_message = "Root module must provision ag_finops.v_tool_usage_unified via module.observability."
  }
}

run "root_rejects_non_https_client_release_base_url" {
  command = plan
  variables {
    client_release_base_url = "http://insecure.example.com/releases"
  }
  expect_failures = [var.client_release_base_url]
}
