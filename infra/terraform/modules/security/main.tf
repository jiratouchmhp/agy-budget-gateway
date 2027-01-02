terraform {
  required_version = ">= 1.11.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 7.20.0, < 9.0.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 7.20.0, < 9.0.0"
    }
  }
}

# ------------------------------------------------------------------------------
# Dedicated Least-Privilege Service Accounts
# ------------------------------------------------------------------------------
data "google_bigquery_default_service_account" "bq_sa" {
  project = var.project_id
}

resource "google_service_account" "gateway_sa" {
  project      = var.project_id
  account_id   = "agy-gateway-sa-${var.environment}"
  display_name = "Antigravity LiteLLM Enterprise Gateway SA"
}

resource "google_service_account" "control_plane_sa" {
  project      = var.project_id
  account_id   = "agy-control-plane-sa-${var.environment}"
  display_name = "Antigravity Budget Control Plane & Token Broker SA"
}

resource "google_service_account" "idp_sync_sa" {
  project      = var.project_id
  account_id   = "agy-idp-sync-sa-${var.environment}"
  display_name = "Antigravity Cloud Scheduler IdP Directory Sync SA"
}

# Pub/Sub signs in to the Gateway as this account when it delivers budget alerts. It can do nothing else.
resource "google_service_account" "alert_push_sa" {
  project      = var.project_id
  account_id   = "agy-alerts-sa-${var.environment}"
  display_name = "Antigravity Pub/Sub Budget Alert Delivery SA"
}

# The evaluation runner works on code written by a model, so its account gets no roles at all.
resource "google_service_account" "eval_runner_sa" {
  count        = var.enable_eval_runner ? 1 : 0
  project      = var.project_id
  account_id   = "agy-eval-runner-${var.environment}"
  display_name = "Antigravity Evaluation Runner SA (no roles)"
}

resource "google_service_account" "test_vm_sa" {
  count        = var.enable_test_vm ? 1 : 0
  project      = var.project_id
  account_id   = "agy-test-vm-sa-${var.environment}"
  display_name = "Antigravity Private CLI Test VM SA"
}

locals {
  gateway_project_roles = [
    "roles/aiplatform.user",   # Upstream Model Garden (1P Gemini + 3P Claude/OpenAI) inference
    "roles/modelarmor.user",   # Inline Model Armor prompt/response sanitization & SDP redaction
    "roles/cloudsql.client",   # Private Cloud SQL PostgreSQL connectivity
    "roles/cloudtrace.agent",  # Export OTLP traces to Cloud Trace via sidecar
    "roles/logging.logWriter", # Structured Cloud Logging
    # NOTE: BigQuery write access is scoped strictly to dataset-level WRITER grants on
    # ag_finops and ag_audit_prompts in modules/observability (never project-wide dataEditor).
    # Pub/Sub publish access is scoped strictly to the budget_alerts topic in modules/observability.
  ]

  control_plane_project_roles = [
    "roles/aiplatform.viewer",               # Read-only Model Garden & Dedicated Endpoint discovery (zero inference permissions)
    "roles/serviceusage.serviceUsageViewer", # Read enabled *.cloudpartnerservices.goog partner services in 1 batch call for live MaaS status
    "roles/cloudsql.client",                 # Private Cloud SQL PostgreSQL connectivity
    "roles/logging.logWriter",               # Structured Cloud Logging
    "roles/bigquery.jobUser",                # Execute FinOps reconciliation queries (dataset-level READER granted in observability)
    "roles/cloudtrace.user",                 # Read live Gateway OpenTelemetry spans in Trace Waterfall Drawer & System Health
    "roles/modelarmor.viewer",               # Read the Model Armor template for System Health (never prompts, never changes)
  ]

  idp_sync_project_roles = [
    "roles/logging.logWriter", # Scheduler invocation audit logs (Cloud Run invoker bound in cloud_run module)
  ]

  test_vm_project_roles = [
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
  ]

  secret_names = [
    "agy-litellm-master-key",
    "agy-litellm-salt-key",
    "agy-pg-password",
    "agy-oidc-client-secret",
    "agy-session-secret",
    "agy-bootstrap-admin-password",
    "agy-self-serve-invite-code",
    "agy-broker-signing-key",
    "agy-citizen-id-pepper",
    "agy-client-ip-hash-salt",
    "agy-mfa-encryption-key",
  ]

  gateway_secret_names = [
    "agy-litellm-master-key",
    "agy-litellm-salt-key",
    "agy-pg-password",
    "agy-client-ip-hash-salt",
  ]

  control_plane_secret_names = [
    "agy-litellm-master-key",
    "agy-pg-password",
    "agy-oidc-client-secret",
    "agy-session-secret",
    "agy-bootstrap-admin-password",
    "agy-self-serve-invite-code",
    "agy-broker-signing-key",
    "agy-citizen-id-pepper",
    "agy-mfa-encryption-key",
  ]
}

resource "google_project_iam_member" "gateway_iam" {
  for_each = toset(local.gateway_project_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.gateway_sa.email}"
}

resource "google_project_iam_member" "control_plane_iam" {
  for_each = toset(local.control_plane_project_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.control_plane_sa.email}"
}

# Opt-in least-privilege custom IAM role allowing Control Plane org_admin users
# to enable Vertex AI Model Garden MaaS models (EULA acceptance, partner Service
# Usage activation, and setPublisherModelConfig data-sharing consent) without
# granting broad roles/aiplatform.admin, roles/editor, or roles/owner.
resource "google_project_iam_custom_role" "model_garden_enabler" {
  count       = var.enable_model_garden_management ? 1 : 0
  project     = var.project_id
  role_id     = "agyModelGardenEnabler_${replace(var.environment, "-", "_")}"
  title       = "Antigravity Model Garden MaaS Enabler (${var.environment})"
  description = "Least-privilege role allowing the Antigravity Control Plane to accept Model Garden EULAs, enable partner MaaS services, and update publisher model data-sharing config."
  permissions = [
    "aiplatform.endpoints.get",
    "aiplatform.endpoints.create",
    "aiplatform.endpoints.fetchPublisherModelConfig",
    "aiplatform.endpoints.setPublisherModelConfig",
    "serviceusage.services.get",
    "serviceusage.services.list",
    "serviceusage.services.enable",
  ]
}

resource "google_project_iam_member" "control_plane_model_garden_enabler" {
  count   = var.enable_model_garden_management ? 1 : 0
  project = var.project_id
  role    = google_project_iam_custom_role.model_garden_enabler[0].name
  member  = "serviceAccount:${google_service_account.control_plane_sa.email}"
}

resource "google_project_iam_member" "idp_sync_iam" {
  for_each = toset(local.idp_sync_project_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.idp_sync_sa.email}"
}

# Ensure Cloud Scheduler's service agent can mint OIDC tokens as `idp_sync_sa`
# even on fresh GCP projects where default service-agent bindings do not yet exist.
resource "google_project_service_identity" "cloudscheduler_sa" {
  provider = google-beta
  project  = var.project_id
  service  = "cloudscheduler.googleapis.com"
}

resource "google_service_account_iam_member" "cloudscheduler_idp_sync_token_creator" {
  service_account_id = google_service_account.idp_sync_sa.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_project_service_identity.cloudscheduler_sa.email}"
}

resource "google_service_account_iam_member" "admin_idp_sync_token_creator" {
  count              = var.admin_user_email != "" ? 1 : 0
  service_account_id = google_service_account.idp_sync_sa.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "user:${var.admin_user_email}"
}

resource "google_project_iam_member" "test_vm_iam" {
  for_each = var.enable_test_vm ? toset(local.test_vm_project_roles) : toset([])
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.test_vm_sa[0].email}"
}

# ------------------------------------------------------------------------------
# Cloud KMS (CMEK with 90-Day Rotation for SOC Prompt Audit BigQuery Dataset)
# ------------------------------------------------------------------------------
resource "google_kms_key_ring" "agy_keyring" {
  project  = var.project_id
  name     = "agy-governance-kr-${var.environment}"
  location = var.region

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "soc_audit_cmek" {
  name                       = "agy-soc-prompt-audit-key"
  key_ring                   = google_kms_key_ring.agy_keyring.id
  rotation_period            = "7776000s" # 90 days
  destroy_scheduled_duration = "2592000s" # 30 days protection window

  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = var.kms_protection_level
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key_iam_member" "bq_cmek_encrypter" {
  crypto_key_id = google_kms_crypto_key.soc_audit_cmek.id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${data.google_bigquery_default_service_account.bq_sa.email}"
}

resource "google_kms_crypto_key_iam_member" "control_plane_soc_cmek_decrypter" {
  count         = var.enable_console_soc_audit_viewer ? 1 : 0
  crypto_key_id = google_kms_crypto_key.soc_audit_cmek.id
  role          = "roles/cloudkms.cryptoKeyDecrypter"
  member        = "serviceAccount:${google_service_account.control_plane_sa.email}"
}

# ------------------------------------------------------------------------------
# Secret Manager Secret Shells & Per-Secret Least-Privilege Access
# ------------------------------------------------------------------------------
# Populate secret versions via `infra/scripts/bootstrap_gcp.sh` (or your secrets vault)
# so plaintext credentials never enter Terraform state.
locals {
  effective_secret_replication_locations = var.secret_replication_locations != null ? var.secret_replication_locations : [var.region]
}

resource "google_secret_manager_secret" "secrets" {
  for_each  = toset(local.secret_names)
  project   = var.project_id
  secret_id = "${each.value}-${var.environment}"

  replication {
    dynamic "auto" {
      for_each = length(local.effective_secret_replication_locations) == 0 ? [1] : []
      content {
        dynamic "customer_managed_encryption" {
          for_each = var.secret_cmek_key_id != "" ? [1] : []
          content {
            kms_key_name = var.secret_cmek_key_id
          }
        }
      }
    }

    dynamic "user_managed" {
      for_each = length(local.effective_secret_replication_locations) > 0 ? [1] : []
      content {
        dynamic "replicas" {
          for_each = local.effective_secret_replication_locations
          content {
            location = replicas.value
            dynamic "customer_managed_encryption" {
              for_each = var.secret_cmek_key_id != "" ? [1] : []
              content {
                kms_key_name = var.secret_cmek_key_id
              }
            }
          }
        }
      }
    }
  }
}

resource "google_secret_manager_secret_iam_member" "gateway_secret_access" {
  for_each  = toset(local.gateway_secret_names)
  project   = var.project_id
  secret_id = google_secret_manager_secret.secrets[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gateway_sa.email}"
}

resource "google_secret_manager_secret_iam_member" "control_plane_secret_access" {
  for_each  = toset(local.control_plane_secret_names)
  project   = var.project_id
  secret_id = google_secret_manager_secret.secrets[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.control_plane_sa.email}"
}

# Opt-in least-privilege Secret Manager access for customer-managed external provider keys
# (`agy-ext-*` prefix only — NEVER grant project-wide Secret Manager access to gateway_sa).
resource "google_secret_manager_secret_iam_member" "gateway_external_provider_secret_access" {
  for_each  = toset(var.external_provider_secret_ids)
  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gateway_sa.email}"
}

# Metadata-only Secret Manager visibility for Control Plane credential readiness checks
# (secret payload reads via roles/secretmanager.secretAccessor remain strictly on gateway_sa).
resource "google_secret_manager_secret_iam_member" "control_plane_external_provider_secret_viewer" {
  for_each  = toset(var.external_provider_secret_ids)
  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:${google_service_account.control_plane_sa.email}"
}

# Opt-in least-privilege Secret Manager access for customer-managed per-source IdP client secrets
# (`agy-idp-*` or `agy-oidc-*` prefix only — strictly bound to control_plane_sa, never gateway_sa).
resource "google_secret_manager_secret_iam_member" "control_plane_idp_client_secret_access" {
  for_each  = toset(var.idp_client_secret_ids)
  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.control_plane_sa.email}"
}

# Least-privilege Secret Manager access for custom Control Plane secret ID overrides
# (`broker_signing_key_secret_id`, `citizen_id_pepper_secret_id`, `mfa_encryption_key_secret_id`).
resource "google_secret_manager_secret_iam_member" "control_plane_custom_override_secret_access" {
  for_each  = toset(var.custom_control_plane_secret_ids)
  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.control_plane_sa.email}"
}

# NOTE (VPC Service Controls):
# In production, enroll this project into your organization's VPC-SC perimeter
# restricting `aiplatform.googleapis.com`, `modelarmor.googleapis.com`,
# `bigquery.googleapis.com`, `secretmanager.googleapis.com`, and `sqladmin.googleapis.com`.
