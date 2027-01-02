# Checks Platform-Auth-First defaults, bootstrap_skip_wizard, allow_bootstrap_recovery,
# per-source IdP client secret IAM bindings (idp_client_secret_ids), and Cloud Run IAP opt-in.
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
  region                   = "us-central1"
  environment              = "pilot"
  pg_password              = "mock-ephemeral-pg-password"
  alert_notification_email = "ops@example.com"
  gateway_image            = "us-central1-docker.pkg.dev/example-project/agy/gateway:1"
  control_plane_image      = "us-central1-docker.pkg.dev/example-project/agy/control-plane:1"
}

run "root_defaults_to_platform_auth_first" {
  command = plan

  assert {
    condition     = var.access_mode == "multi_device"
    error_message = "Default access_mode must be 'multi_device'."
  }
  assert {
    condition     = var.auth_mode == "local_pilot"
    error_message = "Default auth_mode must be 'local_pilot' (Platform Auth First)."
  }
  assert {
    condition     = var.idp_provider == "standalone_local"
    error_message = "Default idp_provider must be 'standalone_local'."
  }
  assert {
    condition     = var.enable_control_plane_iap == false && output.control_plane_iap_enabled == false
    error_message = "Cloud Run IAP must default to false (opt-in only)."
  }
  assert {
    condition     = var.oidc_issuer_url == "" && var.oidc_client_id == ""
    error_message = "OIDC issuer URL and client ID must default to empty strings on Day 0."
  }
  assert {
    condition     = var.bootstrap_skip_wizard == false && var.allow_bootstrap_recovery == false
    error_message = "bootstrap_skip_wizard and allow_bootstrap_recovery must default to false."
  }
}

run "cloud_run_platform_auth_defaults_and_omits_oidc_secret" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    project_number             = "123456789012"
    alert_push_sa_email        = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"
    vpc_name                   = "agy-gateway-vpc-pilot"
    subnet_name                = "agy-subnet-pilot"
    gateway_service_name       = "agy-litellm-gateway-pilot"
    control_plane_service_name = "agy-control-plane-pilot"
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
    gateway_public_url       = "https://gateway.example.com"
    control_plane_public_url = "https://portal.example.com"
  }

  assert {
    condition = (
      google_cloud_run_v2_service.control_plane.iap_enabled == false &&
      google_cloud_run_v2_service.control_plane.invoker_iam_disabled == true &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["AUTH_MODE"] == "local_pilot" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["IDP_PROVIDER"] == "standalone_local" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["TRUST_IAP_HEADERS"] == "false" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["BOOTSTRAP_SKIP_WIZARD"] == "false" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["ALLOW_BOOTSTRAP_RECOVERY"] == "false"
    )
    error_message = "Cloud Run Control Plane must default to Platform Auth First with IAP disabled and recovery/skip flags false."
  }

  assert {
    condition     = !contains([for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name], "OIDC_CLIENT_SECRET")
    error_message = "OIDC_CLIENT_SECRET must not be mounted when OIDC is unconfigured on Day 0."
  }
}

run "cloud_run_wires_skip_wizard_break_glass_and_oidc_secret" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    project_number             = "123456789012"
    alert_push_sa_email        = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"
    auth_mode                  = "oidc_sso"
    idp_provider               = "entra_id"
    oidc_issuer_url            = "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0"
    oidc_client_id             = "entra-app-client-id"
    bootstrap_skip_wizard      = true
    allow_bootstrap_recovery   = true
    enable_bootstrap_reset_job = true
    vpc_name                   = "agy-gateway-vpc-pilot"
    subnet_name                = "agy-subnet-pilot"
    gateway_service_name       = "agy-litellm-gateway-pilot"
    control_plane_service_name = "agy-control-plane-pilot"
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
    gateway_public_url       = "https://gateway.example.com"
    control_plane_public_url = "https://portal.example.com"
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["BOOTSTRAP_SKIP_WIZARD"] == "true" &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["ALLOW_BOOTSTRAP_RECOVERY"] == "true" &&
      { for e in google_cloud_run_v2_job.bootstrap_reset[0].template[0].template[0].containers[0].env : e.name => e.value }["BOOTSTRAP_SKIP_WIZARD"] == "true"
    )
    error_message = "BOOTSTRAP_SKIP_WIZARD and ALLOW_BOOTSTRAP_RECOVERY must propagate to Control Plane (and BOOTSTRAP_SKIP_WIZARD to bootstrap_reset)."
  }

  assert {
    condition = (
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => try(e.value_source[0].secret_key_ref[0].secret, "") }["OIDC_CLIENT_SECRET"] == "agy-oidc-client-secret-pilot"
    )
    error_message = "OIDC_CLIENT_SECRET must mount agy-oidc-client-secret when auth_mode is oidc_sso or oidc_client_id is set."
  }
}

run "cloud_run_supports_iap_opt_in" {
  module {
    source = "./modules/cloud_run"
  }
  variables {
    project_number             = "123456789012"
    alert_push_sa_email        = "agy-alerts-sa-pilot@example-project.iam.gserviceaccount.com"
    access_mode                = "multi_device"
    auth_mode                  = "gcp_identity"
    idp_provider               = "gcp_cloud_identity"
    enable_control_plane_iap   = true
    iap_access_members         = ["domain:example.com"]
    admin_user_email           = "admin@example.com"
    vpc_name                   = "agy-gateway-vpc-pilot"
    subnet_name                = "agy-subnet-pilot"
    gateway_service_name       = "agy-litellm-gateway-pilot"
    control_plane_service_name = "agy-control-plane-pilot"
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
    gateway_public_url       = "https://gateway.example.com"
    control_plane_public_url = "https://portal.example.com"
  }

  assert {
    condition = (
      google_cloud_run_v2_service.control_plane.iap_enabled == true &&
      google_cloud_run_v2_service.control_plane.invoker_iam_disabled == false &&
      { for e in google_cloud_run_v2_service.control_plane.template[0].containers[0].env : e.name => e.value }["TRUST_IAP_HEADERS"] == "true" &&
      google_iap_web_cloud_run_service_iam_member.control_plane_iap_accessors["domain:example.com"].role == "roles/iap.httpsResourceAccessor" &&
      google_iap_web_cloud_run_service_iam_member.control_plane_iap_accessors["user:admin@example.com"].role == "roles/iap.httpsResourceAccessor"
    )
    error_message = "Opting in to enable_control_plane_iap = true must enable IAP, TRUST_IAP_HEADERS, and human IAP accessor IAM bindings."
  }
}

run "security_grants_least_privilege_idp_client_secret_access" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    idp_client_secret_ids = [
      "agy-idp-entra-prod",
      "agy-oidc-okta-prod",
    ]
  }

  assert {
    condition = (
      google_secret_manager_secret_iam_member.control_plane_idp_client_secret_access["agy-idp-entra-prod"].role == "roles/secretmanager.secretAccessor" &&
      google_secret_manager_secret_iam_member.control_plane_idp_client_secret_access["agy-oidc-okta-prod"].role == "roles/secretmanager.secretAccessor" &&
      !contains(keys(google_secret_manager_secret_iam_member.gateway_secret_access), "agy-idp-entra-prod") &&
      !contains(keys(google_secret_manager_secret_iam_member.gateway_external_provider_secret_access), "agy-idp-entra-prod")
    )
    error_message = "idp_client_secret_ids must grant roles/secretmanager.secretAccessor strictly to control_plane_sa and never gateway_sa."
  }
}

run "security_rejects_non_idp_secret_prefix" {
  command = plan
  module {
    source = "./modules/security"
  }
  variables {
    idp_client_secret_ids = ["agy-pg-password-pilot"]
  }
  expect_failures = [var.idp_client_secret_ids]
}

run "root_wires_idp_client_secret_ids_into_security_module" {
  command = plan
  variables {
    idp_client_secret_ids = ["agy-idp-entra-prod", "agy-oidc-thaid-prod"]
  }

  assert {
    condition     = module.security.idp_client_secret_ids == tolist(["agy-idp-entra-prod", "agy-oidc-thaid-prod"])
    error_message = "Root idp_client_secret_ids must flow into module.security for control_plane_sa."
  }
}

run "root_rejects_non_idp_secret_prefix" {
  command = plan
  variables {
    idp_client_secret_ids = ["agy-ext-openai-prod"]
  }
  expect_failures = [var.idp_client_secret_ids]
}
