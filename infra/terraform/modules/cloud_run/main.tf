# ------------------------------------------------------------------------------
# 1. LiteLLM OSS Gateway (Data Plane — 3600s SSE Timeout, OTel Sidecar)
# ------------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "litellm_gateway" {
  project  = var.project_id
  name     = var.gateway_service_name
  location = var.region

  # Keep INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER so the gateway is NEVER reachable
  # from the public internet — only via the corporate private Internal HTTPS ALB.
  ingress = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"

  # When argolis_require_invoker_iam is true, Cloud Run IAM invoker stays enforced
  # and callers pass a Google OIDC identity token in `X-Serverless-Authorization`
  # while keeping `Authorization: Bearer <litellm-virtual-key>` intact (zero S0 overrides).
  # When false (customer prod behind VPN/VPC-SC), `invoker_iam_disabled = true` avoids
  # ever adding a public unauthenticated IAM policy binding.
  invoker_iam_disabled = !var.argolis_require_invoker_iam
  custom_audiences     = [var.gateway_public_url]

  template {
    service_account = var.gateway_sa_email
    timeout         = "3600s" # Mandatory 60-minute timeout for long Antigravity agentic SSE streams

    scaling {
      min_instance_count = 1 # Eliminates cold starts during interactive IDE coding
      max_instance_count = 20
    }

    vpc_access {
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.subnet_name
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      name  = "litellm-gateway"
      image = var.gateway_image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "4"
          memory = "8Gi"
        }
        cpu_idle = false
      }

      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }
      env {
        name  = "GCP_REGION"
        value = var.region
      }
      env {
        name  = "MODEL_ARMOR_TEMPLATE_ID"
        value = var.model_armor_template_id
      }
      env {
        name  = "MODEL_ARMOR_LOCATION"
        value = var.model_armor_location != "" ? var.model_armor_location : var.region
      }
      env {
        name  = "PGHOST"
        value = var.cloud_sql_private_ip
      }
      env {
        name  = "PGPORT"
        value = "5432"
      }
      env {
        name  = "PGDATABASE"
        value = var.litellm_db_name
      }
      env {
        name  = "PGUSER"
        value = var.pg_user
      }
      env {
        name  = "PGSSLMODE"
        value = "require"
      }
      env {
        name = "PGPASSWORD"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["agy-pg-password"]
            version = "latest"
          }
        }
      }
      env {
        name  = "REDIS_HOST"
        value = var.redis_host
      }
      env {
        name  = "REDIS_PORT"
        value = tostring(var.redis_port)
      }
      env {
        name  = "REDIS_PASSWORD"
        value = var.redis_auth_string
      }
      env {
        name  = "REDIS_SSL"
        value = "true"
      }
      env {
        name  = "REDIS_CA_CERT"
        value = var.redis_server_ca_cert
      }
      env {
        name  = "BUDGET_ALERTS_TOPIC"
        value = var.budget_alerts_topic_id
      }
      env {
        name  = "BQ_FINOPS_TABLE"
        value = var.finops_table_fqn
      }
      env {
        name  = "BQ_SOC_AUDIT_TABLE"
        value = var.soc_audit_table_fqn
      }
      env {
        name  = "CONTROL_PLANE_PORTAL_URL"
        value = var.control_plane_public_url
      }
      env {
        name  = "BUDGET_FAIL_OPEN"
        value = "false"
      }
      env {
        name = "LITELLM_MASTER_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["agy-litellm-master-key"]
            version = "latest"
          }
        }
      }
      env {
        name = "LITELLM_SALT_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["agy-litellm-salt-key"]
            version = "latest"
          }
        }
      }
      env {
        name  = "OTEL_EXPORTER_OTLP_ENDPOINT"
        value = "http://127.0.0.1:4318"
      }
    }

    # OpenTelemetry Collector sidecar -> Google Cloud Trace (prompt bodies excluded)
    containers {
      name  = "otel-collector"
      image = "us-docker.pkg.dev/cloud-ops-agents-artifacts/google-cloud-opentelemetry-collector/otelcol-google:latest"

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }
    }
  }
}

# Explicit least-privilege Cloud Run invoker bindings for the LiteLLM Gateway.
resource "google_cloud_run_v2_service_iam_member" "gateway_control_plane_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.litellm_gateway.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.control_plane_sa_email}"
}

resource "google_cloud_run_v2_service_iam_member" "gateway_test_vm_invoker" {
  count    = var.enable_test_vm ? 1 : (var.test_vm_sa_email != "" ? 1 : 0)
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.litellm_gateway.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.test_vm_sa_email}"
}

resource "google_cloud_run_v2_service_iam_member" "gateway_admin_invoker" {
  count    = var.admin_user_email != "" ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.litellm_gateway.name
  role     = "roles/run.invoker"
  member   = "user:${var.admin_user_email}"
}

# ------------------------------------------------------------------------------
# 2. Control Plane API + Compiled React Admin UI & Developer Portal
# ------------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "control_plane" {
  project              = var.project_id
  name                 = var.control_plane_service_name
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  invoker_iam_disabled = !var.argolis_require_invoker_iam
  custom_audiences     = [var.control_plane_public_url]

  template {
    service_account = var.control_plane_sa_email
    timeout         = "300s"

    scaling {
      min_instance_count = 1
      max_instance_count = 5
    }

    vpc_access {
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.subnet_name
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      name  = "control-plane"
      image = var.control_plane_image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "2"
          memory = "2Gi"
        }
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "HOST"
        value = "0.0.0.0"
      }
      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }
      env {
        name  = "GCP_REGION"
        value = var.region
      }
      env {
        name  = "IDP_PROVIDER"
        value = var.idp_provider
      }
      env {
        name  = "OIDC_ISSUER_URL"
        value = var.oidc_issuer_url
      }
      env {
        name  = "OIDC_CLIENT_ID"
        value = var.oidc_client_id
      }
      env {
        name = "OIDC_CLIENT_SECRET"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["agy-oidc-client-secret"]
            version = "latest"
          }
        }
      }
      env {
        name  = "LITELLM_INTERNAL_URL"
        value = google_cloud_run_v2_service.litellm_gateway.uri
      }
      env {
        name  = "LITELLM_IAM_AUDIENCE"
        value = var.argolis_require_invoker_iam ? google_cloud_run_v2_service.litellm_gateway.uri : ""
      }
      env {
        name = "LITELLM_MASTER_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["agy-litellm-master-key"]
            version = "latest"
          }
        }
      }
      env {
        name  = "PGHOST"
        value = var.cloud_sql_private_ip
      }
      env {
        name  = "PGPORT"
        value = "5432"
      }
      env {
        name  = "PGDATABASE"
        value = var.control_plane_db_name
      }
      env {
        name  = "PGUSER"
        value = var.pg_user
      }
      env {
        name  = "PGSSLMODE"
        value = "require"
      }
      env {
        name = "PGPASSWORD"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["agy-pg-password"]
            version = "latest"
          }
        }
      }
      env {
        name  = "REDIS_HOST"
        value = var.redis_host
      }
      env {
        name  = "REDIS_PORT"
        value = tostring(var.redis_port)
      }
      env {
        name  = "REDIS_PASSWORD"
        value = var.redis_auth_string
      }
      env {
        name  = "REDIS_SSL"
        value = "true"
      }
      env {
        name  = "REDIS_CA_CERT"
        value = var.redis_server_ca_cert
      }
      env {
        name  = "BUDGET_ALERTS_TOPIC"
        value = var.budget_alerts_topic_id
      }
      env {
        name  = "BQ_FINOPS_TABLE"
        value = var.finops_table_fqn
      }
      env {
        name  = "GATEWAY_PUBLIC_HOST"
        value = var.gateway_public_url
      }
      env {
        name  = "CONTROL_PLANE_HOST"
        value = var.control_plane_public_url
      }
    }
  }
}

# Explicit least-privilege Cloud Run invoker bindings for the Control Plane.
resource "google_cloud_run_v2_service_iam_member" "control_plane_idp_sync_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.idp_sync_sa_email}"
}

resource "google_cloud_run_v2_service_iam_member" "control_plane_test_vm_invoker" {
  count    = var.enable_test_vm ? 1 : (var.test_vm_sa_email != "" ? 1 : 0)
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.test_vm_sa_email}"
}

resource "google_cloud_run_v2_service_iam_member" "control_plane_admin_invoker" {
  count    = var.admin_user_email != "" ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "user:${var.admin_user_email}"
}

# ------------------------------------------------------------------------------
# 3. Cloud Scheduler — Automated 15-Minute Entra ID / Cloud Identity Offboarding
# ------------------------------------------------------------------------------
# Calls POST /api/v1/identity/sync with an OIDC token signed by `idp_sync_sa`.
# NOTE: In strict VPC-SC perimeters where Cloud Scheduler cannot invoke *.run.app
# directly, route this job through a Cloud Run Job or private Internal ALB endpoint.
resource "google_cloud_scheduler_job" "idp_directory_sync" {
  project          = var.project_id
  region           = var.region
  name             = "agy-idp-directory-sync-${var.environment}"
  description      = "Syncs Entra ID / Google Cloud Identity groups and immediately revokes virtual keys for offboarded users."
  schedule         = "*/15 * * * *"
  time_zone        = "Etc/UTC"
  attempt_deadline = "180s"

  retry_config {
    retry_count = 3
  }

  http_target {
    http_method = "POST"
    uri         = "${google_cloud_run_v2_service.control_plane.uri}/api/v1/identity/sync"
    headers = {
      "Content-Type" = "application/json"
    }
    body = base64encode(jsonencode({
      source   = "cloud_scheduler"
      provider = var.idp_provider
    }))

    oidc_token {
      service_account_email = var.idp_sync_sa_email
      audience              = google_cloud_run_v2_service.control_plane.uri
    }
  }

  depends_on = [google_cloud_run_v2_service_iam_member.control_plane_idp_sync_invoker]
}
