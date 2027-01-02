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
# 0. Terraform-Managed Runtime Secrets (OTel Sidecar Config & Redis AUTH)
# ------------------------------------------------------------------------------
# Traces-only OpenTelemetry Collector config so `roles/cloudtrace.agent` alone
# suffices without granting Cloud Monitoring metric-writer permissions.
locals {
  # Route 15-minute IdP sync through a Cloud Run v2 Job (invoked via Cloud Scheduler
  # oauth_token against run.googleapis.com) in multi_device mode (gcp_identity IAP,
  # oidc_sso, and local_pilot/self_serve cookie auth) or whenever Control Plane IAP is enabled.
  use_idp_sync_job                       = var.access_mode == "multi_device" || var.enable_control_plane_iap
  use_finops_digest_job                  = var.enable_weekly_finops_digest && local.use_idp_sync_job
  mount_oidc_client_secret               = var.auth_mode == "oidc_sso" || trimspace(var.oidc_client_id) != ""
  effective_secret_replication_locations = var.secret_replication_locations != null ? var.secret_replication_locations : [var.region]
  effective_oidc_service_account_roles   = trimspace(var.oidc_service_account_roles) != "" ? trimspace(var.oidc_service_account_roles) : "${var.idp_sync_sa_email}=directory_sync"

  has_pg_ca_cert   = trimspace(var.cloud_sql_server_ca_cert) != ""
  node_pg_ssl_mode = local.has_pg_ca_cert ? "verify-ca" : "require"

  has_external_mtls_edge_secret_id = trimspace(var.mtls_edge_secret_id) != ""
  create_mtls_edge_secret          = var.enable_gateway_mtls && !local.has_external_mtls_edge_secret_id
  has_broker_signing_keys_json     = trimspace(var.broker_signing_keys_json_secret_id) != ""
  has_alert_push_token_secret      = trimspace(var.alert_push_token_secret_id) != ""
  has_partner_hmac_secrets_json    = trimspace(var.partner_hmac_secrets_json_secret_id) != ""

  # Deterministic Cloud Run v2 HTTPS URL for Control Plane so Gateway's `/agy-broker/*`
  # IAP relay can call Control Plane without introducing a Terraform resource cycle
  # (Control Plane already references `litellm_gateway.uri`).
  control_plane_internal_url = var.project_number != "" ? "https://${var.control_plane_service_name}-${var.project_number}.${var.region}.run.app" : var.control_plane_public_url
  control_plane_iam_audience = (var.enable_control_plane_iap || (var.access_mode != "multi_device" && var.argolis_require_invoker_iam)) ? local.control_plane_internal_url : ""

  effective_broker_signing_key_secret_id = var.broker_signing_key_secret_id != "" ? var.broker_signing_key_secret_id : lookup(var.control_plane_secret_ids, "agy-broker-signing-key", "")
  effective_citizen_id_pepper_secret_id  = var.citizen_id_pepper_secret_id != "" ? var.citizen_id_pepper_secret_id : lookup(var.control_plane_secret_ids, "agy-citizen-id-pepper", "")
  effective_mfa_encryption_key_secret_id = var.mfa_encryption_key_secret_id != "" ? var.mfa_encryption_key_secret_id : lookup(var.control_plane_secret_ids, "agy-mfa-encryption-key", "")
  has_broker_relay_secret                = trimspace(var.broker_relay_secret_id) != ""

  # Full name of the evaluation runner job. Empty means that evaluations cannot be started.
  eval_runner_job_path = var.eval_runner_image != "" ? "projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.eval_runner[0].name}" : ""

  # True when Cloud Run enforces IAM invoker checks directly on the Gateway service.
  gateway_requires_invoker_iam = !(var.access_mode == "multi_device" || var.enable_gateway_mtls || var.enable_external_alb) && var.argolis_require_invoker_iam

  # Match Control Plane and gateway/custom_auth.py 1-based TRUSTED_PROXY_HOPS semantics
  # (1 = direct Cloud Run GFE, 2 = Cloud Run behind an additional internal or external ALB).
  gateway_behind_alb               = var.access_mode == "internal_vpc" || var.enable_gateway_mtls || var.enable_external_alb
  control_plane_behind_alb         = var.access_mode == "internal_vpc" || var.enable_external_alb
  gateway_trusted_proxy_hops       = local.gateway_behind_alb ? max(var.trusted_proxy_hops, 2) : var.trusted_proxy_hops
  control_plane_trusted_proxy_hops = local.control_plane_behind_alb ? max(var.trusted_proxy_hops, 2) : var.trusted_proxy_hops

  # Email settings, shared by the Control Plane and the hourly checks.
  # ALERT_EMAIL_WEBHOOK_URL is mounted from Secret Manager (never a plaintext env var, OPS-16).
  email_env = {
    SMTP_HOST = var.smtp_host
    SMTP_PORT = var.smtp_host != "" ? tostring(var.smtp_port) : ""
    SMTP_USER = var.smtp_user
    SMTP_FROM = var.smtp_from
  }
  email_secret_env = {
    for name, secret_id in {
      SMTP_PASS                 = var.smtp_password_secret_id
      ALERT_EMAIL_WEBHOOK_URL   = var.alert_email_webhook_url_secret_id
      ALERT_EMAIL_WEBHOOK_TOKEN = var.alert_email_webhook_token_secret_id
    } : name => secret_id if trimspace(secret_id) != ""
  }

  # Plan-time-known IAP principals (humans, groups, domains).
  # Note: idp_sync_sa_email is bound in a dedicated `count` resource below so fresh
  # customer deployments never hit "Invalid for_each argument" when the SA is newly created.
  iap_human_members = toset(distinct(compact(concat(
    var.iap_access_members,
    var.admin_user_email != "" ? ["user:${var.admin_user_email}"] : [],
  ))))

  cors_allowed_origins = distinct(compact(concat(
    [
      var.control_plane_public_url,
      var.gateway_public_url,
    ],
    var.access_mode == "multi_device" && var.project_number != "" ? [
      "https://${var.control_plane_service_name}-${var.project_number}.${var.region}.run.app",
      "https://${var.gateway_service_name}-${var.project_number}.${var.region}.run.app",
    ] : [],
    var.enable_test_vm ? [
      "http://localhost:8787",
      "http://127.0.0.1:8787",
    ] : [],
  )))

  otel_collector_config_yaml = <<-EOT
    extensions:
      health_check:
        endpoint: 0.0.0.0:13133
    receivers:
      otlp:
        protocols:
          http:
            endpoint: 127.0.0.1:4318
    processors:
      memory_limiter:
        check_interval: 1s
        limit_percentage: 75
        spike_limit_percentage: 20
      batch:
        send_batch_size: 200
        timeout: 5s
    exporters:
      googlecloud: {}
    service:
      telemetry:
        metrics:
          level: none
      extensions:
        - health_check
      pipelines:
        traces:
          receivers:
            - otlp
          processors:
            - memory_limiter
            - batch
          exporters:
            - googlecloud
  EOT
}

resource "google_secret_manager_secret" "otel_config" {
  project   = var.project_id
  secret_id = "agy-otel-config-${var.environment}"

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

# Non-secret OpenTelemetry Collector YAML (contains no credentials).
resource "google_secret_manager_secret_version" "otel_config" {
  secret      = google_secret_manager_secret.otel_config.id
  secret_data = local.otel_collector_config_yaml
}

resource "google_secret_manager_secret_iam_member" "otel_config_gateway_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.otel_config.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.gateway_sa_email}"
}

# Store Memorystore Redis AUTH password in Secret Manager using write-only
# `secret_data_wo` so this version resource never persists plaintext in state
# (note: `google_redis_instance.auth_string` remains on the Redis resource in
# provider 8.x, so remote CMEK GCS state is still required for ha_prod).
resource "google_secret_manager_secret" "redis_auth" {
  project   = var.project_id
  secret_id = "agy-redis-auth-${var.environment}"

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

resource "google_secret_manager_secret_version" "redis_auth" {
  secret                 = google_secret_manager_secret.redis_auth.id
  secret_data_wo         = var.redis_auth_string
  secret_data_wo_version = tostring(var.redis_auth_wo_version)

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_secret_manager_secret_iam_member" "redis_auth_gateway_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.redis_auth.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.gateway_sa_email}"
}

resource "google_secret_manager_secret_iam_member" "redis_auth_control_plane_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.redis_auth.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.control_plane_sa_email}"
}

# Shared ALB -> Gateway edge secret for anti-spoofing mTLS header verification.
# Set `mtls_edge_secret_id` to reuse an out-of-band Secret Manager secret instead.
resource "google_secret_manager_secret" "mtls_edge_secret" {
  count     = local.create_mtls_edge_secret ? 1 : 0
  project   = var.project_id
  secret_id = "agy-mtls-edge-secret-${var.environment}"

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

resource "google_secret_manager_secret_version" "mtls_edge_secret" {
  count                  = local.create_mtls_edge_secret ? 1 : 0
  secret                 = google_secret_manager_secret.mtls_edge_secret[0].id
  secret_data_wo         = var.mtls_edge_secret
  secret_data_wo_version = tostring(var.mtls_edge_secret_wo_version)

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_secret_manager_secret_iam_member" "mtls_edge_secret_gateway_accessor" {
  count     = var.enable_gateway_mtls ? 1 : 0
  project   = var.project_id
  secret_id = local.has_external_mtls_edge_secret_id ? trimspace(var.mtls_edge_secret_id) : google_secret_manager_secret.mtls_edge_secret[0].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.gateway_sa_email}"
}

# Optional out-of-band header-based alert push token (never sent in URL query strings, OPS-16).
resource "google_secret_manager_secret_iam_member" "alert_push_token_secret_control_plane_accessor" {
  count     = local.has_alert_push_token_secret ? 1 : 0
  project   = var.project_id
  secret_id = trimspace(var.alert_push_token_secret_id)
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.control_plane_sa_email}"
}

# Optional dual-key JWKS rotation secret (BROKER_SIGNING_KEYS_JSON).
resource "google_secret_manager_secret_iam_member" "broker_signing_keys_json_control_plane_accessor" {
  count     = local.has_broker_signing_keys_json ? 1 : 0
  project   = var.project_id
  secret_id = trimspace(var.broker_signing_keys_json_secret_id)
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.control_plane_sa_email}"
}

# Optional partner HMAC federation secrets map (PARTNER_HMAC_SECRETS_JSON).
resource "google_secret_manager_secret_iam_member" "partner_hmac_secrets_json_control_plane_accessor" {
  count     = local.has_partner_hmac_secrets_json ? 1 : 0
  project   = var.project_id
  secret_id = trimspace(var.partner_hmac_secrets_json_secret_id)
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.control_plane_sa_email}"
}

# The operator creates these secrets. Terraform only lets the Control Plane read them.
resource "google_secret_manager_secret_iam_member" "email_secrets_control_plane_accessor" {
  for_each  = local.email_secret_env
  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.control_plane_sa_email}"
}

# Optional operator-managed shared secret authenticating Gateway -> Control Plane `/agy-broker/*` relays.
resource "google_secret_manager_secret_iam_member" "broker_relay_secret_gateway_accessor" {
  count     = local.has_broker_relay_secret ? 1 : 0
  project   = var.project_id
  secret_id = trimspace(var.broker_relay_secret_id)
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.gateway_sa_email}"
}

resource "google_secret_manager_secret_iam_member" "broker_relay_secret_control_plane_accessor" {
  count     = local.has_broker_relay_secret ? 1 : 0
  project   = var.project_id
  secret_id = trimspace(var.broker_relay_secret_id)
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${var.control_plane_sa_email}"
}

# ------------------------------------------------------------------------------
# 1. LiteLLM OSS Gateway (Data Plane — 3600s SSE Timeout, OTel Sidecar)
# ------------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "litellm_gateway" {
  project             = var.project_id
  name                = var.gateway_service_name
  location            = var.region
  deletion_protection = var.cloud_run_deletion_protection

  # In 'multi_device' mode, INGRESS_TRAFFIC_ALL lets macOS/Windows/Linux laptops
  # connect directly over Google-trusted HTTPS with DPoP-bound broker tokens
  # (invoker_iam_disabled = true, zero allUsers IAM bindings).
  # In 'internal_vpc' mode, INGRESS_TRAFFIC_INTERNAL_ONLY restricts traffic strictly
  # to the Regional Internal HTTPS ALB (INTERNAL_MANAGED) and private VPC egress.
  # When enable_gateway_mtls or enable_external_alb is true, INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER
  # blocks direct `*.run.app` calls so every external caller traverses the ALB / Cloud Armor WAF.
  ingress              = (var.enable_gateway_mtls || var.enable_external_alb) ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : (var.access_mode == "multi_device" ? "INGRESS_TRAFFIC_ALL" : "INGRESS_TRAFFIC_INTERNAL_ONLY")
  invoker_iam_disabled = !local.gateway_requires_invoker_iam
  custom_audiences     = compact([var.gateway_public_url])

  template {
    service_account                  = var.gateway_sa_email
    timeout                          = "3600s" # Mandatory 60-minute timeout for long Antigravity agentic SSE streams
    max_instance_request_concurrency = var.gateway_max_concurrency

    scaling {
      min_instance_count = var.gateway_min_instances # Eliminates cold starts during interactive IDE coding
      max_instance_count = var.gateway_max_instances
    }

    # ALL_TRAFFIC routes external model provider calls through Cloud NAT (matching
    # Control Plane egress) so pre-flight probes and live Gateway traffic share the
    # same deterministic outbound IP for upstream allowlists, while GCP APIs and
    # internal services remain on Private Google Access.
    vpc_access {
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.subnet_name
      }
      egress = "ALL_TRAFFIC"
    }

    volumes {
      name = "otel-config"
      secret {
        secret = google_secret_manager_secret.otel_config.secret_id
        items {
          version = "latest"
          path    = "config.yaml"
        }
      }
    }

    containers {
      name       = "litellm-gateway"
      image      = var.gateway_image
      depends_on = ["otel-collector"]

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = var.gateway_cpu
          memory = var.gateway_memory
        }
        cpu_idle = false
      }

      # Startup probe hits /healthz (verifies Redis + Prisma DB readiness before serving traffic)
      # with a generous window for cold Cloud SQL schema pre-flight + multi-worker boot.
      startup_probe {
        http_get {
          path = "/healthz"
          port = 8080
        }
        initial_delay_seconds = 15
        period_seconds        = 10
        timeout_seconds       = 5
        failure_threshold     = 24
      }

      # Liveness probe stays on /health/liveliness so transient upstream Redis/DB blips
      # never trigger cascading container restart storms.
      liveness_probe {
        http_get {
          path = "/health/liveliness"
          port = 8080
        }
        period_seconds    = 30
        timeout_seconds   = 5
        failure_threshold = 3
      }

      env {
        name  = "LITELLM_WORKERS"
        value = tostring(var.litellm_workers)
      }
      env {
        name  = "DISABLE_SCHEMA_UPDATE"
        value = var.enable_litellm_prisma_migrate_job ? "true" : "false"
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
        name  = "VERTEX_DEFAULT_LOCATION"
        value = var.vertex_default_location
      }
      env {
        name  = "STRICT_DATA_RESIDENCY"
        value = var.strict_data_residency ? "true" : "false"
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
      # NOTE (OPS-18): gateway/entrypoint.sh builds DATABASE_URL from PGSSLMODE without yet writing
      # PG_CA_CERT to a sslrootcert file; keep gateway_pg_ssl_mode = "require" until entrypoint.sh
      # materializes PG_CA_CERT to avoid breaking LiteLLM/Prisma startup.
      env {
        name  = "PGSSLMODE"
        value = var.gateway_pg_ssl_mode
      }
      dynamic "env" {
        for_each = local.has_pg_ca_cert ? [1] : []
        content {
          name  = "PG_CA_CERT"
          value = var.cloud_sql_server_ca_cert
        }
      }
      env {
        name = "PGPASSWORD"
        value_source {
          secret_key_ref {
            secret  = var.gateway_secret_ids["agy-pg-password"]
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
        name = "REDIS_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.redis_auth.secret_id
            version = "latest"
          }
        }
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
        name  = "REDIS_SSL_CA_CERTS"
        value = "/tmp/redis-ca.pem"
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
        name  = "BQ_TOOL_USAGE_TABLE"
        value = var.tool_usage_table_fqn
      }
      env {
        name  = "BQ_SOC_AUDIT_TABLE"
        value = var.soc_audit_table_fqn
      }
      env {
        name  = "GATEWAY_PUBLIC_HOST"
        value = var.gateway_public_url
      }
      env {
        name  = "CONTROL_PLANE_PORTAL_URL"
        value = var.control_plane_public_url
      }
      env {
        name  = "CONTROL_PLANE_INTERNAL_URL"
        value = local.control_plane_internal_url
      }
      env {
        name  = "CONTROL_PLANE_IAM_AUDIENCE"
        value = local.control_plane_iam_audience
      }
      env {
        name  = "CONTROL_PLANE_IAP_SIGNED_JWT"
        value = var.enable_control_plane_iap ? "true" : "false"
      }
      env {
        name  = "SCIM_RELAY_ENABLED"
        value = var.enable_scim_relay ? "true" : "false"
      }
      dynamic "env" {
        for_each = local.has_broker_relay_secret ? [1] : []
        content {
          name = "AGY_BROKER_RELAY_SECRET"
          value_source {
            secret_key_ref {
              secret  = trimspace(var.broker_relay_secret_id)
              version = "latest"
            }
          }
        }
      }
      env {
        name  = "BUDGET_FAIL_OPEN"
        value = "false"
      }
      env {
        name  = "DISABLE_ADMIN_UI"
        value = "true"
      }
      env {
        name = "CLIENT_IP_HASH_SALT"
        value_source {
          secret_key_ref {
            secret  = var.gateway_secret_ids["agy-client-ip-hash-salt"]
            version = "latest"
          }
        }
      }
      env {
        name  = "MTLS_TRUST_PROXY_HEADERS"
        value = var.enable_gateway_mtls ? "true" : "false"
      }
      env {
        name  = "TRUSTED_PROXY_HOPS"
        value = tostring(local.gateway_trusted_proxy_hops)
      }
      dynamic "env" {
        for_each = trimspace(var.trusted_proxy_cidrs) != "" ? [1] : []
        content {
          name  = "TRUSTED_PROXY_CIDRS"
          value = trimspace(var.trusted_proxy_cidrs)
        }
      }
      dynamic "env" {
        for_each = var.enable_gateway_mtls ? [1] : []
        content {
          name = "MTLS_EDGE_SECRET"
          value_source {
            secret_key_ref {
              secret  = local.has_external_mtls_edge_secret_id ? trimspace(var.mtls_edge_secret_id) : google_secret_manager_secret.mtls_edge_secret[0].secret_id
              version = "latest"
            }
          }
        }
      }
      env {
        name = "LITELLM_MASTER_KEY"
        value_source {
          secret_key_ref {
            secret  = var.gateway_secret_ids["agy-litellm-master-key"]
            version = "latest"
          }
        }
      }
      env {
        name = "LITELLM_SALT_KEY"
        value_source {
          secret_key_ref {
            secret  = var.gateway_secret_ids["agy-litellm-salt-key"]
            version = "latest"
          }
        }
      }
      env {
        name  = "OTEL_EXPORTER"
        value = "otlp_http"
      }
      env {
        name  = "OTEL_EXPORTER_OTLP_ENDPOINT"
        value = "http://127.0.0.1:4318"
      }
      env {
        name  = "OTEL_EXPORTER_OTLP_PROTOCOL"
        value = "http/protobuf"
      }
      env {
        name  = "OTEL_SERVICE_NAME"
        value = var.gateway_service_name
      }
      env {
        name  = "OTEL_TRACES_SAMPLER"
        value = var.gateway_otel_traces_sampler
      }
      dynamic "env" {
        for_each = trimspace(var.gateway_otel_traces_sampler_arg) != "" ? [1] : []
        content {
          name  = "OTEL_TRACES_SAMPLER_ARG"
          value = trimspace(var.gateway_otel_traces_sampler_arg)
        }
      }
    }

    # OpenTelemetry Collector sidecar -> Google Cloud Trace (prompt bodies excluded)
    containers {
      name  = "otel-collector"
      image = "us-docker.pkg.dev/cloud-ops-agents-artifacts/google-cloud-opentelemetry-collector/otelcol-google:0.166.0@sha256:0636f9e9b777de1ac52107ee3d527ba01ac58667b609638cccaa80d7e9c916f8"
      args  = ["--config=/etc/otelcol-google/config.yaml"]

      volume_mounts {
        name       = "otel-config"
        mount_path = "/etc/otelcol-google"
      }

      startup_probe {
        http_get {
          path = "/"
          port = 13133
        }
        initial_delay_seconds = 2
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 12
      }

      liveness_probe {
        http_get {
          path = "/"
          port = 13133
        }
        period_seconds    = 30
        timeout_seconds   = 5
        failure_threshold = 3
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = false
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.otel_config,
    google_secret_manager_secret_iam_member.otel_config_gateway_accessor,
    google_secret_manager_secret_version.redis_auth,
    google_secret_manager_secret_iam_member.redis_auth_gateway_accessor,
    google_secret_manager_secret_version.mtls_edge_secret,
    google_secret_manager_secret_iam_member.mtls_edge_secret_gateway_accessor,
    google_secret_manager_secret_iam_member.broker_relay_secret_gateway_accessor,
  ]
}

# Explicit least-privilege Cloud Run invoker bindings for the LiteLLM Gateway.
resource "google_cloud_run_v2_service_iam_member" "gateway_control_plane_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.litellm_gateway.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.control_plane_sa_email}"
}

# Lets Pub/Sub deliver budget alerts to the Gateway when Cloud Run checks callers itself.
resource "google_cloud_run_v2_service_iam_member" "gateway_alert_push_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.litellm_gateway.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.alert_push_sa_email}"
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

# Optional Pre-Rollout LiteLLM Prisma Schema Migration Job (OPS-18)
# When enabled, sets DISABLE_SCHEMA_UPDATE=true on serving litellm_gateway instances so concurrent
# cold starts never race Prisma schema updates. Run once before shifting traffic on upgrades.
resource "google_cloud_run_v2_job" "litellm_prisma_migrate" {
  count               = var.enable_litellm_prisma_migrate_job ? 1 : 0
  project             = var.project_id
  name                = "agy-litellm-prisma-migrate-job-${var.environment}"
  location            = var.region
  deletion_protection = false

  template {
    task_count = 1

    template {
      service_account = var.gateway_sa_email
      timeout         = "600s"
      max_retries     = 0

      vpc_access {
        network_interfaces {
          network    = var.vpc_name
          subnetwork = var.subnet_name
        }
        egress = "ALL_TRAFFIC"
      }

      containers {
        image   = var.gateway_image
        command = ["/bin/bash", "-euo", "pipefail", "-c"]
        args = [
          <<-EOT
            export DATABASE_URL="$(python3 -c 'import os, urllib.parse; u=urllib.parse.quote(os.environ.get("PGUSER") or "agy", safe=""); p=urllib.parse.quote(os.environ.get("PGPASSWORD",""), safe=""); h=os.environ["PGHOST"]; port=os.environ.get("PGPORT") or "5432"; db=urllib.parse.quote(os.environ.get("PGDATABASE") or "litellm", safe=""); sm=urllib.parse.quote(os.environ.get("PGSSLMODE") or "require", safe=""); auth=f"{u}:{p}" if p else u; print(f"postgresql://{auth}@{h}:{port}/{db}?sslmode={sm}")')"
            unset PGPASSWORD
            exec env DISABLE_SCHEMA_UPDATE=false litellm --config /app/config.yaml --skip_server_startup
          EOT
        ]

        resources {
          limits = {
            cpu    = "2"
            memory = "2Gi"
          }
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
          name  = "VERTEX_DEFAULT_LOCATION"
          value = var.vertex_default_location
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
          value = var.gateway_pg_ssl_mode
        }
        dynamic "env" {
          for_each = local.has_pg_ca_cert ? [1] : []
          content {
            name  = "PG_CA_CERT"
            value = var.cloud_sql_server_ca_cert
          }
        }
        env {
          name = "PGPASSWORD"
          value_source {
            secret_key_ref {
              secret  = var.gateway_secret_ids["agy-pg-password"]
              version = "latest"
            }
          }
        }
        env {
          name = "LITELLM_MASTER_KEY"
          value_source {
            secret_key_ref {
              secret  = var.gateway_secret_ids["agy-litellm-master-key"]
              version = "latest"
            }
          }
        }
        env {
          name = "LITELLM_SALT_KEY"
          value_source {
            secret_key_ref {
              secret  = var.gateway_secret_ids["agy-litellm-salt-key"]
              version = "latest"
            }
          }
        }
      }
    }
  }
}

# ------------------------------------------------------------------------------
# 2. Control Plane API + Compiled React Admin UI & Developer Portal
# ------------------------------------------------------------------------------
# Ensure Google's IAP service agent exists before enabling Cloud Run IAP or granting
# roles/run.invoker to it on fresh customer projects.
resource "google_project_service_identity" "iap_sa" {
  count    = var.enable_control_plane_iap ? 1 : 0
  provider = google-beta
  project  = var.project_id
  service  = "iap.googleapis.com"
}

resource "google_cloud_run_v2_service" "control_plane" {
  project              = var.project_id
  name                 = var.control_plane_service_name
  location             = var.region
  deletion_protection  = var.cloud_run_deletion_protection
  ingress              = var.enable_external_alb ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : (var.access_mode == "multi_device" ? "INGRESS_TRAFFIC_ALL" : "INGRESS_TRAFFIC_INTERNAL_ONLY")
  iap_enabled          = var.enable_control_plane_iap
  invoker_iam_disabled = var.enable_control_plane_iap ? false : ((var.access_mode == "multi_device" || var.enable_external_alb) ? true : !var.argolis_require_invoker_iam)
  custom_audiences     = distinct(compact([var.control_plane_public_url, local.control_plane_internal_url]))

  template {
    service_account                  = var.control_plane_sa_email
    timeout                          = "300s"
    max_instance_request_concurrency = var.control_plane_max_concurrency

    scaling {
      min_instance_count = var.control_plane_min_instances
      max_instance_count = var.control_plane_max_instances
    }

    # ALL_TRAFFIC ensures calls to LITELLM_INTERNAL_URL (*.a.run.app) traverse
    # agy_subnet via Private Google Access and satisfy litellm_gateway's internal
    # ingress restriction, while external OIDC endpoints egress via Cloud NAT.
    vpc_access {
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.subnet_name
      }
      egress = "ALL_TRAFFIC"
    }

    containers {
      name  = "control-plane"
      image = var.control_plane_image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = var.control_plane_cpu
          memory = var.control_plane_memory
        }
        cpu_idle = var.control_plane_cpu_idle
      }

      startup_probe {
        http_get {
          path = "/healthz"
          port = 8080
        }
        initial_delay_seconds = 5
        period_seconds        = 5
        timeout_seconds       = 5
        failure_threshold     = 18
      }

      liveness_probe {
        http_get {
          path = "/livez"
          port = 8080
        }
        period_seconds    = 30
        timeout_seconds   = 5
        failure_threshold = 3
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
        name  = "AUTH_MODE"
        value = var.auth_mode
      }
      env {
        name  = "SEED_MODE"
        value = var.seed_mode
      }
      env {
        name  = "BOOTSTRAP_CONFIG_JSON"
        value = var.bootstrap_config_json
      }
      env {
        name  = "BOOTSTRAP_ADMIN_EMAIL"
        value = var.admin_user_email
      }
      env {
        name  = "BOOTSTRAP_SKIP_WIZARD"
        value = var.bootstrap_skip_wizard ? "true" : "false"
      }
      env {
        name  = "ALLOW_BOOTSTRAP_RECOVERY"
        value = var.allow_bootstrap_recovery ? "true" : "false"
      }
      env {
        name  = "ENABLE_GATEWAY_SIMULATOR"
        value = "false"
      }
      env {
        name  = "MTLS_ENABLED"
        value = var.enable_gateway_mtls ? "true" : "false"
      }
      env {
        name  = "ALLOW_PHASE1_STATIC_KEYS"
        value = var.allow_phase1_static_keys ? "true" : "false"
      }
      env {
        name  = "MODEL_GARDEN_MAAS_ONLY"
        value = var.model_garden_maas_only ? "true" : "false"
      }
      env {
        name  = "ENABLE_MODEL_GARDEN_MANAGEMENT"
        value = var.enable_model_garden_management ? "true" : "false"
      }
      env {
        name  = "IDP_PROVIDER"
        value = var.idp_provider
      }
      env {
        name  = "GCP_DIRECTORY_CUSTOMER_ID"
        value = var.gcp_directory_customer_id
      }
      env {
        name  = "DISABLE_IN_PROCESS_IDP_SYNC"
        value = "true"
      }
      env {
        name  = "DISABLE_IN_PROCESS_MAINTENANCE"
        value = "true" # Cloud Scheduler starts agy-maintenance-job-<environment> every hour instead
      }
      env {
        name  = "OIDC_ENFORCE"
        value = var.oidc_enforce ? "true" : "false"
      }
      env {
        name  = "OIDC_ALLOWED_SERVICE_ACCOUNTS"
        value = var.idp_sync_sa_email
      }
      env {
        name  = "OIDC_SERVICE_ACCOUNT_ROLES"
        value = local.effective_oidc_service_account_roles
      }
      env {
        name  = "ALLOW_INSECURE_DEV_OPEN_IN_PROD"
        value = var.allow_insecure_dev_open_in_prod ? "true" : "false"
      }
      dynamic "env" {
        for_each = trimspace(var.iap_jwt_audience) != "" ? [1] : []
        content {
          name  = "IAP_JWT_AUDIENCE"
          value = trimspace(var.iap_jwt_audience)
        }
      }
      env {
        name  = "CORS_ALLOWED_ORIGINS"
        value = join(",", local.cors_allowed_origins)
      }
      env {
        name  = "TRUST_IAP_HEADERS"
        value = var.enable_control_plane_iap ? "true" : "false"
      }
      env {
        name  = "CONTROL_PLANE_INTERNAL_ONLY"
        value = var.access_mode == "multi_device" ? "false" : "true"
      }
      env {
        name  = "SCIM_RELAY_ENABLED"
        value = var.enable_scim_relay ? "true" : "false"
      }
      env {
        name  = "SYNC_PUBLIC_HOSTS_FROM_ENV"
        value = "true"
      }
      env {
        name  = "CORP_CA_CERT_PATH"
        value = var.access_mode == "multi_device" ? "" : "/etc/antigravity/corp-ca.pem"
      }
      env {
        name  = "OIDC_ISSUER_URL"
        value = var.oidc_issuer_url
      }
      env {
        name  = "OIDC_CLIENT_ID"
        value = var.oidc_client_id
      }
      dynamic "env" {
        for_each = local.mount_oidc_client_secret ? [1] : []
        content {
          name = "OIDC_CLIENT_SECRET"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-oidc-client-secret"]
              version = "latest"
            }
          }
        }
      }
      env {
        name  = "EVAL_RUNNER_JOB"
        value = local.eval_runner_job_path
      }
      env {
        name  = "LITELLM_INTERNAL_URL"
        value = google_cloud_run_v2_service.litellm_gateway.uri
      }
      env {
        name  = "LITELLM_IAM_AUDIENCE"
        value = local.gateway_requires_invoker_iam ? google_cloud_run_v2_service.litellm_gateway.uri : ""
      }
      env {
        name = "LITELLM_MASTER_KEY"
        value_source {
          secret_key_ref {
            secret  = var.control_plane_secret_ids["agy-litellm-master-key"]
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
        value = local.node_pg_ssl_mode
      }
      dynamic "env" {
        for_each = local.has_pg_ca_cert ? [1] : []
        content {
          name  = "PG_CA_CERT"
          value = var.cloud_sql_server_ca_cert
        }
      }
      env {
        name = "PGPASSWORD"
        value_source {
          secret_key_ref {
            secret  = var.control_plane_secret_ids["agy-pg-password"]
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
        name = "REDIS_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.redis_auth.secret_id
            version = "latest"
          }
        }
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
        name  = "BQ_FINOPS_TABLE"
        value = var.finops_table_fqn
      }
      env {
        name  = "BQ_TOOL_USAGE_TABLE"
        value = var.tool_usage_table_fqn
      }
      # Both must match what the budget alert subscription in modules/observability puts in its token
      env {
        name  = "PUBSUB_PUSH_AUDIENCE"
        value = google_cloud_run_v2_service.litellm_gateway.uri
      }
      env {
        name  = "PUBSUB_PUSH_SERVICE_ACCOUNT_EMAIL"
        value = var.alert_push_sa_email
      }
      dynamic "env" {
        for_each = local.has_alert_push_token_secret ? [1] : []
        content {
          name = "PUBSUB_PUSH_TOKEN"
          value_source {
            secret_key_ref {
              secret  = trimspace(var.alert_push_token_secret_id)
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.email_env
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.email_secret_env
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }
      env {
        name  = "BQ_SOC_AUDIT_TABLE"
        value = var.enable_console_soc_audit_viewer ? var.soc_audit_table_fqn : ""
      }
      env {
        name  = "PROMPT_AUDIT_RETENTION_DAYS"
        value = tostring(var.prompt_audit_retention_days)
      }
      env {
        name  = "BQ_BILLING_EXPORT_TABLE"
        value = var.bq_billing_export_table
      }
      env {
        name  = "BQ_AGY_VERTEX_DIRECT_TABLE"
        value = var.bq_agy_vertex_direct_table
      }
      env {
        name  = "BQ_AGY_VERTEX_AUDIT_TABLE"
        value = var.bq_agy_vertex_audit_table
      }
      dynamic "env" {
        for_each = var.bq_max_bytes_billed_usage != null ? [1] : []
        content {
          name  = "BQ_MAX_BYTES_BILLED_USAGE"
          value = tostring(var.bq_max_bytes_billed_usage)
        }
      }
      dynamic "env" {
        for_each = var.bq_max_bytes_billed_audit != null ? [1] : []
        content {
          name  = "BQ_MAX_BYTES_BILLED_AUDIT"
          value = tostring(var.bq_max_bytes_billed_audit)
        }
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
        name  = "GATEWAY_PUBLIC_HOST"
        value = var.gateway_public_url
      }
      env {
        name  = "CONTROL_PLANE_HOST"
        value = var.control_plane_public_url
      }
      env {
        name  = "CLIENT_RELEASE_BASE_URL"
        value = var.client_release_base_url
      }
      env {
        name  = "CLIENT_EXTENSION_PUBLISHER_ID"
        value = var.client_extension_publisher_id
      }
      dynamic "env" {
        for_each = trimspace(var.agy_connect_version) != "" ? [1] : []
        content {
          name  = "AGY_CONNECT_VERSION"
          value = trimspace(var.agy_connect_version)
        }
      }
      env {
        name  = "TRUSTED_PROXY_HOPS"
        value = tostring(local.control_plane_trusted_proxy_hops)
      }
      dynamic "env" {
        for_each = trimspace(var.trusted_proxy_cidrs) != "" ? [1] : []
        content {
          name  = "TRUSTED_PROXY_CIDRS"
          value = trimspace(var.trusted_proxy_cidrs)
        }
      }
      dynamic "env" {
        for_each = trimspace(var.recaptcha_project_id) != "" ? [1] : []
        content {
          name  = "RECAPTCHA_PROJECT_ID"
          value = trimspace(var.recaptcha_project_id)
        }
      }
      dynamic "env" {
        for_each = trimspace(var.recaptcha_enterprise_site_key) != "" ? [1] : []
        content {
          name  = "RECAPTCHA_ENTERPRISE_SITE_KEY"
          value = trimspace(var.recaptcha_enterprise_site_key)
        }
      }
      env {
        name  = "SELF_SERVE_ALLOWED_DOMAINS"
        value = join(",", var.self_serve_allowed_domains)
      }
      env {
        name = "SESSION_SECRET"
        value_source {
          secret_key_ref {
            secret  = var.control_plane_secret_ids["agy-session-secret"]
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = local.effective_mfa_encryption_key_secret_id != "" ? [1] : []
        content {
          name = "MFA_ENCRYPTION_KEY"
          value_source {
            secret_key_ref {
              secret  = local.effective_mfa_encryption_key_secret_id
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.has_broker_relay_secret ? [1] : []
        content {
          name = "AGY_BROKER_RELAY_SECRET"
          value_source {
            secret_key_ref {
              secret  = trimspace(var.broker_relay_secret_id)
              version = "latest"
            }
          }
        }
      }
      env {
        name = "BOOTSTRAP_ADMIN_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = var.control_plane_secret_ids["agy-bootstrap-admin-password"]
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = var.self_serve_require_invite_code ? [1] : []
        content {
          name = "SELF_SERVE_INVITE_CODE"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-self-serve-invite-code"]
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.effective_broker_signing_key_secret_id != "" ? [1] : []
        content {
          name = "BROKER_SIGNING_PRIVATE_KEY_PEM"
          value_source {
            secret_key_ref {
              secret  = local.effective_broker_signing_key_secret_id
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.has_broker_signing_keys_json ? [1] : []
        content {
          name = "BROKER_SIGNING_KEYS_JSON"
          value_source {
            secret_key_ref {
              secret  = trimspace(var.broker_signing_keys_json_secret_id)
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.has_partner_hmac_secrets_json ? [1] : []
        content {
          name = "PARTNER_HMAC_SECRETS_JSON"
          value_source {
            secret_key_ref {
              secret  = trimspace(var.partner_hmac_secrets_json_secret_id)
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.effective_citizen_id_pepper_secret_id != "" ? [1] : []
        content {
          name = "CITIZEN_ID_PEPPER"
          value_source {
            secret_key_ref {
              secret  = local.effective_citizen_id_pepper_secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.redis_auth,
    google_secret_manager_secret_iam_member.redis_auth_control_plane_accessor,
    google_secret_manager_secret_iam_member.alert_push_token_secret_control_plane_accessor,
    google_secret_manager_secret_iam_member.broker_signing_keys_json_control_plane_accessor,
    google_secret_manager_secret_iam_member.partner_hmac_secrets_json_control_plane_accessor,
    google_secret_manager_secret_iam_member.email_secrets_control_plane_accessor,
    google_secret_manager_secret_iam_member.broker_relay_secret_control_plane_accessor,
    google_project_service_identity.iap_sa,
  ]

  # Each of these would deploy without an error and then not work.
  lifecycle {
    precondition {
      condition     = var.smtp_host == "" || var.smtp_from != ""
      error_message = "smtp_host needs smtp_from, the address that alert emails come from."
    }
    precondition {
      condition     = (var.smtp_user == "") == (var.smtp_password_secret_id == "")
      error_message = "Set smtp_user and smtp_password_secret_id together, or leave both empty for a mail server without a sign-in."
    }
    precondition {
      condition     = !var.enable_scim_relay || !(var.enable_gateway_mtls || local.gateway_requires_invoker_iam)
      error_message = "enable_scim_relay needs a Gateway that your identity provider can call. Leave enable_gateway_mtls off, and use access_mode = \"multi_device\" or argolis_require_invoker_iam = false."
    }
    precondition {
      condition     = !var.allow_insecure_dev_open_in_prod || var.enable_control_plane_iap
      error_message = "allow_insecure_dev_open_in_prod requires enable_control_plane_iap = true (only for isolated IAP-fronted demo deployments)."
    }
  }
}

# Grant Google's IAP service agent roles/run.invoker on Control Plane when IAP is enabled.
resource "google_cloud_run_v2_service_iam_member" "control_plane_iap_invoker" {
  count    = var.enable_control_plane_iap ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.project_number != "" ? "service-${var.project_number}@gcp-sa-iap.iam.gserviceaccount.com" : google_project_service_identity.iap_sa[0].email}"

  depends_on = [google_project_service_identity.iap_sa]
}

# Grant roles/iap.httpsResourceAccessor to configured human/group/domain principals.
resource "google_iap_web_cloud_run_service_iam_member" "control_plane_iap_accessors" {
  for_each               = var.enable_control_plane_iap ? local.iap_human_members : toset([])
  project                = var.project_id
  location               = var.region
  cloud_run_service_name = google_cloud_run_v2_service.control_plane.name
  role                   = "roles/iap.httpsResourceAccessor"
  member                 = each.value
}

# Grant roles/iap.httpsResourceAccessor to Cloud Scheduler's IdP sync SA when IAP is enabled.
resource "google_iap_web_cloud_run_service_iam_member" "control_plane_iap_idp_sync_accessor" {
  count                  = var.enable_control_plane_iap ? 1 : 0
  project                = var.project_id
  location               = var.region
  cloud_run_service_name = google_cloud_run_v2_service.control_plane.name
  role                   = "roles/iap.httpsResourceAccessor"
  member                 = "serviceAccount:${var.idp_sync_sa_email}"
}

# Grant roles/iap.httpsResourceAccessor to the LiteLLM Gateway SA when IAP is enabled
# so allowlisted `/agy-broker/*` relay routes can authenticate across Cloud Run IAP.
resource "google_iap_web_cloud_run_service_iam_member" "control_plane_iap_gateway_accessor" {
  count                  = var.enable_control_plane_iap ? 1 : 0
  project                = var.project_id
  location               = var.region
  cloud_run_service_name = google_cloud_run_v2_service.control_plane.name
  role                   = "roles/iap.httpsResourceAccessor"
  member                 = "serviceAccount:${var.gateway_sa_email}"
}

# Explicit least-privilege Cloud Run invoker bindings for the Control Plane.
resource "google_cloud_run_v2_service_iam_member" "control_plane_idp_sync_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.idp_sync_sa_email}"
}

# Grant LiteLLM Gateway SA roles/run.invoker on Control Plane for allowlisted `/agy-broker/*` IAP relay.
resource "google_cloud_run_v2_service_iam_member" "control_plane_gateway_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.gateway_sa_email}"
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

resource "google_service_account_iam_member" "gateway_sa_self_token_creator" {
  count              = var.enable_control_plane_iap ? 1 : 0
  service_account_id = "projects/${var.project_id}/serviceAccounts/${var.gateway_sa_email}"
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${var.gateway_sa_email}"
}

# ------------------------------------------------------------------------------
# 3. Cloud Scheduler + Cloud Run Job — Automated 15-Minute IdP Offboarding Sync
# ------------------------------------------------------------------------------
# In `multi_device` mode (`gcp_identity` IAP, `oidc_sso`, and `local_pilot`/`self_serve`
# session auth) or whenever Cloud Run IAP is enabled, route Cloud Scheduler to a dedicated
# Cloud Run v2 Job via `oauth_token` against `run.googleapis.com`. This avoids
# IAP/session-auth conflicts on *.run.app while remaining 100% compatible with
# strict OIDC_ENFORCE=true and VPC Service Controls.
resource "google_cloud_run_v2_job" "idp_directory_sync" {
  count               = local.use_idp_sync_job ? 1 : 0
  project             = var.project_id
  name                = "agy-idp-directory-sync-job-${var.environment}"
  location            = var.region
  deletion_protection = false

  template {
    task_count = 1

    template {
      service_account = var.control_plane_sa_email
      timeout         = "600s"
      max_retries     = 1

      vpc_access {
        network_interfaces {
          network    = var.vpc_name
          subnetwork = var.subnet_name
        }
        egress = "ALL_TRAFFIC"
      }

      containers {
        image   = var.control_plane_image
        command = ["node", "apps/api/dist/idpSyncJob.js"]

        resources {
          limits = {
            cpu    = "1"
            memory = "1Gi"
          }
        }

        env {
          name  = "NODE_ENV"
          value = "production"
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
          name  = "GCP_DIRECTORY_CUSTOMER_ID"
          value = var.gcp_directory_customer_id
        }
        env {
          name  = "BOOTSTRAP_ADMIN_EMAIL"
          value = var.admin_user_email
        }
        env {
          name  = "OIDC_ISSUER_URL"
          value = var.oidc_issuer_url
        }
        env {
          name  = "OIDC_CLIENT_ID"
          value = var.oidc_client_id
        }
        dynamic "env" {
          for_each = local.mount_oidc_client_secret ? [1] : []
          content {
            name = "OIDC_CLIENT_SECRET"
            value_source {
              secret_key_ref {
                secret  = var.control_plane_secret_ids["agy-oidc-client-secret"]
                version = "latest"
              }
            }
          }
        }
        env {
          name  = "LITELLM_INTERNAL_URL"
          value = google_cloud_run_v2_service.litellm_gateway.uri
        }
        env {
          name  = "LITELLM_IAM_AUDIENCE"
          value = local.gateway_requires_invoker_iam ? google_cloud_run_v2_service.litellm_gateway.uri : ""
        }
        env {
          name = "LITELLM_MASTER_KEY"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-litellm-master-key"]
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
          value = local.node_pg_ssl_mode
        }
        dynamic "env" {
          for_each = local.has_pg_ca_cert ? [1] : []
          content {
            name  = "PG_CA_CERT"
            value = var.cloud_sql_server_ca_cert
          }
        }
        env {
          name = "PGPASSWORD"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-pg-password"]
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
          name = "REDIS_PASSWORD"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.redis_auth.secret_id
              version = "latest"
            }
          }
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
          name  = "BQ_FINOPS_TABLE"
          value = var.finops_table_fqn
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.redis_auth,
    google_secret_manager_secret_iam_member.redis_auth_control_plane_accessor,
    google_cloud_run_v2_service.control_plane,
  ]
}

resource "google_cloud_run_v2_job_iam_member" "idp_sync_job_invoker" {
  count    = local.use_idp_sync_job ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.idp_directory_sync[0].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.idp_sync_sa_email}"
}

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
    uri         = local.use_idp_sync_job ? "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.idp_directory_sync[0].name}:run" : "${google_cloud_run_v2_service.control_plane.uri}/api/v1/identity/sync"
    headers = {
      "Content-Type" = "application/json"
    }
    body = local.use_idp_sync_job ? base64encode("{}") : base64encode(jsonencode({
      source   = "cloud_scheduler"
      provider = var.idp_provider
    }))

    dynamic "oauth_token" {
      for_each = local.use_idp_sync_job ? [1] : []
      content {
        service_account_email = var.idp_sync_sa_email
        scope                 = "https://www.googleapis.com/auth/cloud-platform"
      }
    }

    dynamic "oidc_token" {
      for_each = local.use_idp_sync_job ? [] : [1]
      content {
        service_account_email = var.idp_sync_sa_email
        audience              = google_cloud_run_v2_service.control_plane.uri
      }
    }
  }

  depends_on = [
    google_cloud_run_v2_service_iam_member.control_plane_idp_sync_invoker,
    google_iap_web_cloud_run_service_iam_member.control_plane_iap_idp_sync_accessor,
    google_cloud_run_v2_job_iam_member.idp_sync_job_invoker,
  ]
}

# ------------------------------------------------------------------------------
# 4. On-Demand Cloud Run Job — Clean Bootstrap Reset (Purge Demo & Re-Bootstrap)
# ------------------------------------------------------------------------------
# Operators can cleanly purge legacy demo rows from `agy_control_plane` and
# re-apply the declarative starter bootstrap config anytime without touching
# the `litellm` database or any non-`agy-*` resources:
#   gcloud run jobs execute agy-bootstrap-reset-job-<env> --region=<region> --wait
resource "google_cloud_run_v2_job" "bootstrap_reset" {
  count               = var.enable_bootstrap_reset_job ? 1 : 0
  project             = var.project_id
  name                = "agy-bootstrap-reset-job-${var.environment}"
  location            = var.region
  deletion_protection = false

  template {
    task_count = 1

    template {
      service_account = var.control_plane_sa_email
      timeout         = "300s"
      max_retries     = 0

      vpc_access {
        network_interfaces {
          network    = var.vpc_name
          subnetwork = var.subnet_name
        }
        egress = "ALL_TRAFFIC"
      }

      containers {
        image   = var.control_plane_image
        command = ["node", "apps/api/dist/bootstrapResetJob.js"]

        resources {
          limits = {
            cpu    = "1"
            memory = "1Gi"
          }
        }

        env {
          name  = "NODE_ENV"
          value = "production"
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
          name  = "AUTH_MODE"
          value = var.auth_mode
        }
        env {
          name  = "SEED_MODE"
          value = var.seed_mode
        }
        env {
          name  = "BOOTSTRAP_CONFIG_JSON"
          value = var.bootstrap_config_json
        }
        env {
          name  = "BOOTSTRAP_ADMIN_EMAIL"
          value = var.admin_user_email
        }
        env {
          name  = "BOOTSTRAP_SKIP_WIZARD"
          value = var.bootstrap_skip_wizard ? "true" : "false"
        }
        env {
          name  = "ALLOW_BOOTSTRAP_RECOVERY"
          value = var.allow_bootstrap_recovery ? "true" : "false"
        }
        env {
          name  = "ENABLE_GATEWAY_SIMULATOR"
          value = "false"
        }
        env {
          name  = "MTLS_ENABLED"
          value = var.enable_gateway_mtls ? "true" : "false"
        }
        env {
          name  = "ALLOW_PHASE1_STATIC_KEYS"
          value = var.allow_phase1_static_keys ? "true" : "false"
        }
        env {
          name  = "MODEL_GARDEN_MAAS_ONLY"
          value = var.model_garden_maas_only ? "true" : "false"
        }
        env {
          name  = "ENABLE_MODEL_GARDEN_MANAGEMENT"
          value = var.enable_model_garden_management ? "true" : "false"
        }
        env {
          name  = "IDP_PROVIDER"
          value = var.idp_provider
        }
        env {
          name  = "GCP_DIRECTORY_CUSTOMER_ID"
          value = var.gcp_directory_customer_id
        }
        env {
          name  = "OIDC_ENFORCE"
          value = var.oidc_enforce ? "true" : "false"
        }
        env {
          name  = "OIDC_ALLOWED_SERVICE_ACCOUNTS"
          value = var.idp_sync_sa_email
        }
        env {
          name  = "OIDC_SERVICE_ACCOUNT_ROLES"
          value = local.effective_oidc_service_account_roles
        }
        env {
          name  = "CORS_ALLOWED_ORIGINS"
          value = join(",", local.cors_allowed_origins)
        }
        env {
          name  = "TRUST_IAP_HEADERS"
          value = var.enable_control_plane_iap ? "true" : "false"
        }
        env {
          name  = "SYNC_PUBLIC_HOSTS_FROM_ENV"
          value = "true"
        }
        env {
          name  = "CORP_CA_CERT_PATH"
          value = var.access_mode == "multi_device" ? "" : "/etc/antigravity/corp-ca.pem"
        }
        env {
          name  = "OIDC_ISSUER_URL"
          value = var.oidc_issuer_url
        }
        env {
          name  = "OIDC_CLIENT_ID"
          value = var.oidc_client_id
        }
        dynamic "env" {
          for_each = local.mount_oidc_client_secret ? [1] : []
          content {
            name = "OIDC_CLIENT_SECRET"
            value_source {
              secret_key_ref {
                secret  = var.control_plane_secret_ids["agy-oidc-client-secret"]
                version = "latest"
              }
            }
          }
        }
        env {
          name  = "LITELLM_INTERNAL_URL"
          value = google_cloud_run_v2_service.litellm_gateway.uri
        }
        env {
          name  = "LITELLM_IAM_AUDIENCE"
          value = local.gateway_requires_invoker_iam ? google_cloud_run_v2_service.litellm_gateway.uri : ""
        }
        env {
          name = "LITELLM_MASTER_KEY"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-litellm-master-key"]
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
          value = local.node_pg_ssl_mode
        }
        dynamic "env" {
          for_each = local.has_pg_ca_cert ? [1] : []
          content {
            name  = "PG_CA_CERT"
            value = var.cloud_sql_server_ca_cert
          }
        }
        env {
          name = "PGPASSWORD"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-pg-password"]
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
          name = "REDIS_PASSWORD"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.redis_auth.secret_id
              version = "latest"
            }
          }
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
          name  = "BQ_FINOPS_TABLE"
          value = var.finops_table_fqn
        }
        env {
          name  = "BQ_TOOL_USAGE_TABLE"
          value = var.tool_usage_table_fqn
        }
        env {
          name  = "BQ_SOC_AUDIT_TABLE"
          value = var.enable_console_soc_audit_viewer ? var.soc_audit_table_fqn : ""
        }
        dynamic "env" {
          for_each = var.bq_max_bytes_billed_usage != null ? [1] : []
          content {
            name  = "BQ_MAX_BYTES_BILLED_USAGE"
            value = tostring(var.bq_max_bytes_billed_usage)
          }
        }
        dynamic "env" {
          for_each = var.bq_max_bytes_billed_audit != null ? [1] : []
          content {
            name  = "BQ_MAX_BYTES_BILLED_AUDIT"
            value = tostring(var.bq_max_bytes_billed_audit)
          }
        }
        env {
          name  = "PROMPT_AUDIT_RETENTION_DAYS"
          value = tostring(var.prompt_audit_retention_days)
        }
        env {
          name  = "BQ_BILLING_EXPORT_TABLE"
          value = var.bq_billing_export_table
        }
        env {
          name  = "BQ_AGY_VERTEX_DIRECT_TABLE"
          value = var.bq_agy_vertex_direct_table
        }
        env {
          name  = "BQ_AGY_VERTEX_AUDIT_TABLE"
          value = var.bq_agy_vertex_audit_table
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
          name  = "GATEWAY_PUBLIC_HOST"
          value = var.gateway_public_url
        }
        env {
          name  = "CONTROL_PLANE_HOST"
          value = var.control_plane_public_url
        }
        env {
          name  = "SELF_SERVE_ALLOWED_DOMAINS"
          value = join(",", var.self_serve_allowed_domains)
        }
        env {
          name = "SESSION_SECRET"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-session-secret"]
              version = "latest"
            }
          }
        }
        env {
          name = "BOOTSTRAP_ADMIN_PASSWORD"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-bootstrap-admin-password"]
              version = "latest"
            }
          }
        }
        dynamic "env" {
          for_each = var.self_serve_require_invite_code ? [1] : []
          content {
            name = "SELF_SERVE_INVITE_CODE"
            value_source {
              secret_key_ref {
                secret  = var.control_plane_secret_ids["agy-self-serve-invite-code"]
                version = "latest"
              }
            }
          }
        }
        dynamic "env" {
          for_each = local.effective_broker_signing_key_secret_id != "" ? [1] : []
          content {
            name = "BROKER_SIGNING_PRIVATE_KEY_PEM"
            value_source {
              secret_key_ref {
                secret  = local.effective_broker_signing_key_secret_id
                version = "latest"
              }
            }
          }
        }
        dynamic "env" {
          for_each = local.effective_citizen_id_pepper_secret_id != "" ? [1] : []
          content {
            name = "CITIZEN_ID_PEPPER"
            value_source {
              secret_key_ref {
                secret  = local.effective_citizen_id_pepper_secret_id
                version = "latest"
              }
            }
          }
        }
        dynamic "env" {
          for_each = local.effective_mfa_encryption_key_secret_id != "" ? [1] : []
          content {
            name = "MFA_ENCRYPTION_KEY"
            value_source {
              secret_key_ref {
                secret  = local.effective_mfa_encryption_key_secret_id
                version = "latest"
              }
            }
          }
        }
        dynamic "env" {
          for_each = local.has_broker_signing_keys_json ? [1] : []
          content {
            name = "BROKER_SIGNING_KEYS_JSON"
            value_source {
              secret_key_ref {
                secret  = trimspace(var.broker_signing_keys_json_secret_id)
                version = "latest"
              }
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.redis_auth,
    google_secret_manager_secret_iam_member.redis_auth_control_plane_accessor,
    google_secret_manager_secret_iam_member.broker_signing_keys_json_control_plane_accessor,
  ]
}

resource "google_cloud_run_v2_job_iam_member" "bootstrap_reset_admin_invoker" {
  count    = var.enable_bootstrap_reset_job && var.admin_user_email != "" ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.bootstrap_reset[0].name
  role     = "roles/run.invoker"
  member   = "user:${var.admin_user_email}"
}

# ------------------------------------------------------------------------------
# 5. Optional Weekly Executive FinOps Digest (Cloud Run Job under IAP / Multi-Device)
# ------------------------------------------------------------------------------
# Mirrors `idp_directory_sync`: when Control Plane IAP or `multi_device` mode is active,
# Cloud Scheduler triggers this dedicated Cloud Run v2 Job via `oauth_token` against
# `run.googleapis.com`, avoiding IAP HTTP 401 and hardened `OIDC_SERVICE_ACCOUNT_ROLES`
# HTTP 403 (`directory_sync`-only SA). In `internal_vpc` non-IAP mode, Cloud Scheduler
# invokes `POST /api/v1/analytics/digest/send` directly via `oidc_token` (assign the
# scheduler SA role `finops_digest` or `org_admin` in `oidc_service_account_roles`).
resource "google_cloud_run_v2_job" "weekly_finops_digest" {
  count               = local.use_finops_digest_job ? 1 : 0
  project             = var.project_id
  name                = "agy-weekly-finops-digest-job-${var.environment}"
  location            = var.region
  deletion_protection = false

  template {
    task_count = 1

    template {
      service_account = var.control_plane_sa_email
      timeout         = "180s"
      max_retries     = 1

      vpc_access {
        network_interfaces {
          network    = var.vpc_name
          subnetwork = var.subnet_name
        }
        egress = "ALL_TRAFFIC"
      }

      containers {
        image   = var.control_plane_image
        command = ["node", "apps/api/dist/finopsDigestJob.js"]

        resources {
          limits = {
            cpu    = "1"
            memory = "1Gi"
          }
        }

        env {
          name  = "NODE_ENV"
          value = "production"
        }
        env {
          name  = "SKIP_SCHEMA_INIT"
          value = "true"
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
          name  = "DISABLE_IN_PROCESS_IDP_SYNC"
          value = "true"
        }
        env {
          name  = "DISABLE_IN_PROCESS_MAINTENANCE"
          value = "true"
        }
        env {
          name  = "SEED_MODE"
          value = "none"
        }
        env {
          name  = "SYNC_PUBLIC_HOSTS_FROM_ENV"
          value = "false"
        }
        env {
          name  = "GATEWAY_PUBLIC_HOST"
          value = var.gateway_public_url
        }
        env {
          name  = "CONTROL_PLANE_HOST"
          value = var.control_plane_public_url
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
          value = local.node_pg_ssl_mode
        }
        dynamic "env" {
          for_each = local.has_pg_ca_cert ? [1] : []
          content {
            name  = "PG_CA_CERT"
            value = var.cloud_sql_server_ca_cert
          }
        }
        env {
          name = "PGPASSWORD"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-pg-password"]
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
          name = "REDIS_PASSWORD"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.redis_auth.secret_id
              version = "latest"
            }
          }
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
          name  = "BQ_FINOPS_TABLE"
          value = var.finops_table_fqn
        }
        env {
          name  = "BQ_TOOL_USAGE_TABLE"
          value = var.tool_usage_table_fqn
        }
        env {
          name  = "BQ_BILLING_EXPORT_TABLE"
          value = var.bq_billing_export_table
        }
        env {
          name  = "BQ_AGY_VERTEX_DIRECT_TABLE"
          value = var.bq_agy_vertex_direct_table
        }
        env {
          name  = "BQ_AGY_VERTEX_AUDIT_TABLE"
          value = var.bq_agy_vertex_audit_table
        }
        dynamic "env" {
          for_each = var.bq_max_bytes_billed_usage != null ? [1] : []
          content {
            name  = "BQ_MAX_BYTES_BILLED_USAGE"
            value = tostring(var.bq_max_bytes_billed_usage)
          }
        }
        env {
          name = "SESSION_SECRET"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-session-secret"]
              version = "latest"
            }
          }
        }
        dynamic "env" {
          for_each = local.effective_broker_signing_key_secret_id != "" ? [1] : []
          content {
            name = "BROKER_SIGNING_PRIVATE_KEY_PEM"
            value_source {
              secret_key_ref {
                secret  = local.effective_broker_signing_key_secret_id
                version = "latest"
              }
            }
          }
        }
        dynamic "env" {
          for_each = local.effective_citizen_id_pepper_secret_id != "" ? [1] : []
          content {
            name = "CITIZEN_ID_PEPPER"
            value_source {
              secret_key_ref {
                secret  = local.effective_citizen_id_pepper_secret_id
                version = "latest"
              }
            }
          }
        }
        dynamic "env" {
          for_each = local.effective_mfa_encryption_key_secret_id != "" ? [1] : []
          content {
            name = "MFA_ENCRYPTION_KEY"
            value_source {
              secret_key_ref {
                secret  = local.effective_mfa_encryption_key_secret_id
                version = "latest"
              }
            }
          }
        }
        dynamic "env" {
          for_each = local.has_broker_signing_keys_json ? [1] : []
          content {
            name = "BROKER_SIGNING_KEYS_JSON"
            value_source {
              secret_key_ref {
                secret  = trimspace(var.broker_signing_keys_json_secret_id)
                version = "latest"
              }
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.redis_auth,
    google_secret_manager_secret_iam_member.redis_auth_control_plane_accessor,
    google_secret_manager_secret_iam_member.broker_signing_keys_json_control_plane_accessor,
  ]
}

resource "google_cloud_run_v2_job_iam_member" "weekly_finops_digest_job_invoker" {
  count    = local.use_finops_digest_job ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.weekly_finops_digest[0].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.idp_sync_sa_email}"
}

resource "google_cloud_scheduler_job" "weekly_finops_digest" {
  count            = var.enable_weekly_finops_digest ? 1 : 0
  project          = var.project_id
  region           = var.region
  name             = "agy-weekly-finops-digest-${var.environment}"
  description      = "Delivers weekly Executive FinOps Digest to configured Slack/Teams webhooks"
  schedule         = var.weekly_finops_digest_schedule
  time_zone        = "Etc/UTC"
  attempt_deadline = "180s"

  retry_config {
    retry_count = 3
  }

  http_target {
    http_method = "POST"
    uri         = local.use_finops_digest_job ? "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.weekly_finops_digest[0].name}:run" : "${google_cloud_run_v2_service.control_plane.uri}/api/v1/analytics/digest/send"
    headers = {
      "Content-Type" = "application/json"
    }
    body = local.use_finops_digest_job ? base64encode("{}") : base64encode(jsonencode({
      target = "all"
      range  = "7d"
    }))

    dynamic "oauth_token" {
      for_each = local.use_finops_digest_job ? [1] : []
      content {
        service_account_email = var.idp_sync_sa_email
        scope                 = "https://www.googleapis.com/auth/cloud-platform"
      }
    }

    dynamic "oidc_token" {
      for_each = local.use_finops_digest_job ? [] : [1]
      content {
        service_account_email = var.idp_sync_sa_email
        audience              = google_cloud_run_v2_service.control_plane.uri
      }
    }
  }

  depends_on = [
    google_cloud_run_v2_service_iam_member.control_plane_idp_sync_invoker,
    google_iap_web_cloud_run_service_iam_member.control_plane_iap_idp_sync_accessor,
    google_cloud_run_v2_job_iam_member.weekly_finops_digest_job_invoker,
  ]
}

# ------------------------------------------------------------------------------
# 6. Cloud Scheduler + Cloud Run Job — Hourly Checks (Unusual Spend, Prompt Retention, Finished Top-Ups)
# ------------------------------------------------------------------------------
# Runs in every access mode: Cloud Scheduler starts the job through run.googleapis.com, so neither IAP
# nor a private network stands in the way. The job ends with an error code when a check failed.
resource "google_cloud_run_v2_job" "maintenance" {
  project             = var.project_id
  name                = "agy-maintenance-job-${var.environment}"
  location            = var.region
  deletion_protection = false

  template {
    task_count = 1

    template {
      service_account = var.control_plane_sa_email
      timeout         = "600s"
      max_retries     = 1

      vpc_access {
        network_interfaces {
          network    = var.vpc_name
          subnetwork = var.subnet_name
        }
        egress = "ALL_TRAFFIC"
      }

      containers {
        image   = var.control_plane_image
        command = ["node", "apps/api/dist/maintenanceJob.js"]

        resources {
          limits = {
            cpu    = "1"
            memory = "1Gi"
          }
        }

        env {
          name  = "NODE_ENV"
          value = "production"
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
          name  = "GATEWAY_PUBLIC_HOST"
          value = var.gateway_public_url
        }
        env {
          name  = "CONTROL_PLANE_HOST"
          value = var.control_plane_public_url
        }
        env {
          name  = "LITELLM_INTERNAL_URL"
          value = google_cloud_run_v2_service.litellm_gateway.uri
        }
        env {
          name  = "LITELLM_IAM_AUDIENCE"
          value = local.gateway_requires_invoker_iam ? google_cloud_run_v2_service.litellm_gateway.uri : ""
        }
        env {
          name = "LITELLM_MASTER_KEY"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-litellm-master-key"]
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
          value = local.node_pg_ssl_mode
        }
        dynamic "env" {
          for_each = local.has_pg_ca_cert ? [1] : []
          content {
            name  = "PG_CA_CERT"
            value = var.cloud_sql_server_ca_cert
          }
        }
        env {
          name = "PGPASSWORD"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-pg-password"]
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
          name = "REDIS_PASSWORD"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.redis_auth.secret_id
              version = "latest"
            }
          }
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
          name  = "BQ_FINOPS_TABLE"
          value = var.finops_table_fqn
        }
        env {
          name  = "BQ_TOOL_USAGE_TABLE"
          value = var.tool_usage_table_fqn
        }
        env {
          name  = "BQ_SOC_AUDIT_TABLE"
          value = var.enable_console_soc_audit_viewer ? var.soc_audit_table_fqn : ""
        }
        dynamic "env" {
          for_each = var.bq_max_bytes_billed_usage != null ? [1] : []
          content {
            name  = "BQ_MAX_BYTES_BILLED_USAGE"
            value = tostring(var.bq_max_bytes_billed_usage)
          }
        }
        dynamic "env" {
          for_each = var.bq_max_bytes_billed_audit != null ? [1] : []
          content {
            name  = "BQ_MAX_BYTES_BILLED_AUDIT"
            value = tostring(var.bq_max_bytes_billed_audit)
          }
        }
        env {
          name  = "PROMPT_AUDIT_RETENTION_DAYS"
          value = tostring(var.prompt_audit_retention_days)
        }
        dynamic "env" {
          for_each = local.email_env
          content {
            name  = env.key
            value = env.value
          }
        }
        dynamic "env" {
          for_each = local.email_secret_env
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = env.value
                version = "latest"
              }
            }
          }
        }
        env {
          name = "SESSION_SECRET"
          value_source {
            secret_key_ref {
              secret  = var.control_plane_secret_ids["agy-session-secret"]
              version = "latest"
            }
          }
        }
        dynamic "env" {
          for_each = local.effective_mfa_encryption_key_secret_id != "" ? [1] : []
          content {
            name = "MFA_ENCRYPTION_KEY"
            value_source {
              secret_key_ref {
                secret  = local.effective_mfa_encryption_key_secret_id
                version = "latest"
              }
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.redis_auth,
    google_secret_manager_secret_iam_member.redis_auth_control_plane_accessor,
    google_secret_manager_secret_iam_member.email_secrets_control_plane_accessor,
    google_cloud_run_v2_service.control_plane,
  ]
}

resource "google_cloud_run_v2_job_iam_member" "maintenance_job_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.maintenance.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${var.idp_sync_sa_email}"
}

resource "google_cloud_scheduler_job" "maintenance" {
  project          = var.project_id
  region           = var.region
  name             = "agy-maintenance-${var.environment}"
  description      = "Starts the hourly checks: unusual spend, prompt records past retention, and finished top-ups."
  schedule         = "5 * * * *"
  time_zone        = "Etc/UTC"
  attempt_deadline = "180s"

  retry_config {
    retry_count = 3
  }

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.maintenance.name}:run"
    headers = {
      "Content-Type" = "application/json"
    }
    body = base64encode("{}")

    oauth_token {
      service_account_email = var.idp_sync_sa_email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }

  depends_on = [google_cloud_run_v2_job_iam_member.maintenance_job_invoker]
}

# ------------------------------------------------------------------------------
# 7. Evaluation Runner (Optional) — Runs `agy` on Test Tasks
# ------------------------------------------------------------------------------
# The Control Plane starts this job and passes EVAL_RUN_ID, EVAL_RUN_TOKEN and the number of tasks.
# The job handles code written by a model, so it gets no VPC access, no secrets and an account without
# roles. It only talks to the Gateway. The container starts as root to set up its sandbox (see
# eval-runner/README.md), which needs the second generation environment.
resource "google_cloud_run_v2_job" "eval_runner" {
  count               = var.eval_runner_image != "" ? 1 : 0
  project             = var.project_id
  name                = "agy-eval-runner-${var.environment}"
  location            = var.region
  deletion_protection = false

  template {
    task_count  = 6
    parallelism = 6

    template {
      service_account       = var.eval_runner_sa_email
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
      timeout               = "10800s"
      max_retries           = 0 # Unfinished attempts go back in the queue, so a stopped run can be resumed.

      containers {
        image = var.eval_runner_image

        resources {
          limits = {
            cpu    = "2"
            memory = "4Gi"
          }
        }

        env {
          name  = "EVAL_GATEWAY_URL"
          value = google_cloud_run_v2_service.litellm_gateway.uri
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = var.eval_runner_sa_email != ""
      error_message = "The evaluation runner needs its own service account. Without one, Cloud Run would use the default account, which can have wide access."
    }
  }
}

# Passing the run ID and token needs the role with overrides. It covers this job only.
resource "google_cloud_run_v2_job_iam_member" "eval_runner_control_plane_executor" {
  count    = var.eval_runner_image != "" ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.eval_runner[0].name
  role     = "roles/run.jobsExecutorWithOverrides"
  member   = "serviceAccount:${var.control_plane_sa_email}"
}
