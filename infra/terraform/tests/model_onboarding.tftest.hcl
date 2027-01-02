# Checks model onboarding IAM, Model Garden MaaS enabler custom role, external secret prefix enforcement, and Gateway Cloud NAT egress.
# Every provider is mocked, so this runs offline with no GCP project: terraform test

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
  deployment_profile       = "pilot"
  pg_password              = "mock-ephemeral-pg-password"
  alert_notification_email = "ops@example.com"
  alert_push_sa_email      = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"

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
  gateway_sa_email           = "agy-gateway-sa-pilot@example-project.iam.gserviceaccount.com"
  control_plane_sa_email     = "agy-control-plane-sa-pilot@example-project.iam.gserviceaccount.com"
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

run "security_grants_least_privilege_discovery_and_external_secret_iam" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    external_provider_secret_ids = [
      "agy-ext-openai-prod",
      "agy-ext-anthropic-prod",
    ]
  }

  assert {
    condition = (
      google_project_iam_member.control_plane_iam["roles/aiplatform.viewer"].role == "roles/aiplatform.viewer" &&
      !contains(keys(google_project_iam_member.control_plane_iam), "roles/aiplatform.user")
    )
    error_message = "control_plane_sa must hold read-only roles/aiplatform.viewer and never inference roles/aiplatform.user."
  }

  assert {
    condition = (
      google_secret_manager_secret_iam_member.gateway_external_provider_secret_access["agy-ext-openai-prod"].role == "roles/secretmanager.secretAccessor" &&
      google_secret_manager_secret_iam_member.gateway_external_provider_secret_access["agy-ext-anthropic-prod"].role == "roles/secretmanager.secretAccessor"
    )
    error_message = "gateway_sa must receive per-secret roles/secretmanager.secretAccessor on external_provider_secret_ids."
  }

  assert {
    condition = (
      google_secret_manager_secret_iam_member.control_plane_external_provider_secret_viewer["agy-ext-openai-prod"].role == "roles/secretmanager.viewer" &&
      google_secret_manager_secret_iam_member.control_plane_external_provider_secret_viewer["agy-ext-anthropic-prod"].role == "roles/secretmanager.viewer" &&
      !contains(keys(google_secret_manager_secret_iam_member.control_plane_secret_access), "agy-ext-openai-prod")
    )
    error_message = "control_plane_sa must receive metadata-only roles/secretmanager.viewer (never secretAccessor) on external_provider_secret_ids."
  }
}

run "security_rejects_non_ext_secret_prefix" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    external_provider_secret_ids = ["agy-pg-password-pilot"]
  }
  expect_failures = [var.external_provider_secret_ids]
}

run "root_wires_external_provider_secret_ids_into_security_module" {
  command = plan
  variables {
    external_provider_secret_ids = ["agy-ext-openai-prod"]
  }

  assert {
    condition     = module.security.external_provider_secret_ids == tolist(["agy-ext-openai-prod"])
    error_message = "Root external_provider_secret_ids must flow into module.security for both gateway_sa and control_plane_sa."
  }
}

run "root_rejects_non_ext_secret_prefix" {
  command = plan
  variables {
    external_provider_secret_ids = ["agy-litellm-master-key-pilot"]
  }
  expect_failures = [var.external_provider_secret_ids]
}

run "gateway_uses_all_traffic_egress_in_multi_device_mode" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    access_mode = "multi_device"
  }

  assert {
    condition = (
      google_cloud_run_v2_service.litellm_gateway.template[0].vpc_access[0].egress == "ALL_TRAFFIC" &&
      google_cloud_run_v2_service.control_plane.template[0].vpc_access[0].egress == "ALL_TRAFFIC"
    )
    error_message = "LiteLLM Gateway and Control Plane must both use ALL_TRAFFIC egress so probes and live traffic share Cloud NAT IP parity."
  }
}

run "gateway_uses_all_traffic_egress_in_internal_vpc_mode" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    access_mode              = "internal_vpc"
    enable_control_plane_iap = false
  }

  assert {
    condition     = google_cloud_run_v2_service.litellm_gateway.template[0].vpc_access[0].egress == "ALL_TRAFFIC"
    error_message = "LiteLLM Gateway must use ALL_TRAFFIC egress in internal_vpc mode."
  }
}

run "model_garden_enabler_default_creates_exact_7_permission_custom_role" {
  command = plan
  module {
    source = "./modules/security"
  }

  assert {
    condition = (
      google_project_iam_member.control_plane_iam["roles/aiplatform.viewer"].role == "roles/aiplatform.viewer" &&
      google_project_iam_member.control_plane_iam["roles/serviceusage.serviceUsageViewer"].role == "roles/serviceusage.serviceUsageViewer" &&
      !contains(keys(google_project_iam_member.control_plane_iam), "roles/aiplatform.user")
    )
    error_message = "control_plane_sa must always hold read-only roles/aiplatform.viewer and roles/serviceusage.serviceUsageViewer without inference roles/aiplatform.user."
  }

  assert {
    condition = (
      length(google_project_iam_custom_role.model_garden_enabler) == 1 &&
      google_project_iam_custom_role.model_garden_enabler[0].role_id == "agyModelGardenEnabler_pilot" &&
      google_project_iam_custom_role.model_garden_enabler[0].title == "Antigravity Model Garden MaaS Enabler (pilot)"
    )
    error_message = "Default enable_model_garden_management = true must create custom IAM role agyModelGardenEnabler_<env>."
  }

  assert {
    condition = (
      length(google_project_iam_custom_role.model_garden_enabler[0].permissions) == 7 &&
      toset(google_project_iam_custom_role.model_garden_enabler[0].permissions) == toset([
        "aiplatform.endpoints.get",
        "aiplatform.endpoints.create",
        "aiplatform.endpoints.fetchPublisherModelConfig",
        "aiplatform.endpoints.setPublisherModelConfig",
        "serviceusage.services.get",
        "serviceusage.services.list",
        "serviceusage.services.enable",
      ])
    )
    error_message = "agyModelGardenEnabler_<env> must contain only the 7 exact least-privilege Vertex AI Model Garden & Service Usage permissions."
  }

  assert {
    condition = (
      length(google_project_iam_member.control_plane_model_garden_enabler) == 1 &&
      google_project_iam_member.control_plane_model_garden_enabler[0].project == "example-project" &&
      google_service_account.control_plane_sa.account_id == "agy-control-plane-sa-pilot" &&
      !anytrue([for r in keys(google_project_iam_member.gateway_iam) : strcontains(r, "agyModelGardenEnabler")])
    )
    error_message = "agyModelGardenEnabler_<env> must be bound strictly to control_plane_sa and never gateway_sa."
  }
}

run "model_garden_enabler_sanitizes_hyphenated_environment_name" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    environment = "prod-us"
  }

  assert {
    condition = (
      google_project_iam_custom_role.model_garden_enabler[0].role_id == "agyModelGardenEnabler_prod_us" &&
      google_project_iam_custom_role.model_garden_enabler[0].title == "Antigravity Model Garden MaaS Enabler (prod-us)"
    )
    error_message = "Hyphens in environment must be replaced with underscores in custom IAM role_id while preserving title readability."
  }
}

run "model_garden_enabler_opt_out_skips_custom_role_and_retains_viewers" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    enable_model_garden_management = false
  }

  assert {
    condition = (
      length(google_project_iam_custom_role.model_garden_enabler) == 0 &&
      length(google_project_iam_member.control_plane_model_garden_enabler) == 0 &&
      output.model_garden_enabler_role_name == ""
    )
    error_message = "Setting enable_model_garden_management = false must skip creating and binding the custom Model Garden enabler role."
  }

  assert {
    condition = (
      google_project_iam_member.control_plane_iam["roles/aiplatform.viewer"].role == "roles/aiplatform.viewer" &&
      google_project_iam_member.control_plane_iam["roles/serviceusage.serviceUsageViewer"].role == "roles/serviceusage.serviceUsageViewer"
    )
    error_message = "Opting out of Model Garden management must still retain read-only roles/aiplatform.viewer and roles/serviceusage.serviceUsageViewer."
  }
}

run "cloud_run_defaults_model_garden_maas_env_vars" {
  module {
    source = "./modules/cloud_run"
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["MODEL_GARDEN_MAAS_ONLY"] == "true" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["ENABLE_MODEL_GARDEN_MANAGEMENT"] == "true"
    )
    error_message = "Control Plane Cloud Run service must default to MODEL_GARDEN_MAAS_ONLY=true and ENABLE_MODEL_GARDEN_MANAGEMENT=true."
  }
}

run "cloud_run_supports_model_garden_opt_out_env_vars" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    model_garden_maas_only         = false
    enable_model_garden_management = false
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["MODEL_GARDEN_MAAS_ONLY"] == "false" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["ENABLE_MODEL_GARDEN_MANAGEMENT"] == "false"
    )
    error_message = "Control Plane Cloud Run service must propagate model_garden_maas_only = false and enable_model_garden_management = false."
  }
}

run "root_wires_model_garden_defaults_and_opt_out" {
  command = plan

  assert {
    condition     = local.effective_enable_model_garden_management == true && var.model_garden_maas_only == true
    error_message = "Root module must default enable_model_garden_management to true in pilot profile and model_garden_maas_only to true."
  }
}

run "root_defaults_model_garden_management_off_in_ha_prod" {
  command = plan
  variables {
    deployment_profile = "ha_prod"
  }

  assert {
    condition     = local.effective_enable_model_garden_management == false && module.security.model_garden_enabler_role_name == ""
    error_message = "Root module must default enable_model_garden_management to false in ha_prod profile (OPS-07)."
  }
}

run "root_wires_model_garden_management_opt_out_into_security_module" {
  command = plan
  variables {
    enable_model_garden_management = false
    model_garden_maas_only         = false
  }

  assert {
    condition     = module.security.model_garden_enabler_role_name == ""
    error_message = "Setting root enable_model_garden_management = false must suppress the custom enabler role in module.security."
  }
}
