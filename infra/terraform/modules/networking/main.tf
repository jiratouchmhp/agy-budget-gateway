terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0.0"
    }
    tls = {
      source  = "hashicorp/tls"
      version = ">= 4.0.0"
    }
  }
}

# ------------------------------------------------------------------------------
# Private VPC, Subnets & Private Service Access (Cloud SQL / Memorystore Redis)
# ------------------------------------------------------------------------------
resource "google_compute_network" "agy_vpc" {
  project                 = var.project_id
  name                    = "agy-gateway-vpc-${var.environment}"
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "agy_subnet" {
  project                  = var.project_id
  name                     = "agy-gateway-subnet-${var.environment}"
  ip_cidr_range            = var.vpc_cidr
  region                   = var.region
  network                  = google_compute_network.agy_vpc.id
  private_ip_google_access = true
}

# Required by Regional Internal HTTPS Application Load Balancers (INTERNAL_MANAGED)
moved {
  from = google_compute_subnetwork.proxy_only_subnet
  to   = google_compute_subnetwork.proxy_only_subnet[0]
}

resource "google_compute_subnetwork" "proxy_only_subnet" {
  count         = var.enable_internal_alb ? 1 : 0
  project       = var.project_id
  name          = "agy-alb-proxy-only-${var.environment}"
  ip_cidr_range = var.proxy_only_subnet_cidr
  region        = var.region
  network       = google_compute_network.agy_vpc.id
  purpose       = "REGIONAL_MANAGED_PROXY"
  role          = "ACTIVE"
}

resource "google_compute_global_address" "private_service_range" {
  project       = var.project_id
  name          = "agy-psa-range-${var.environment}"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.agy_vpc.id
}

resource "google_service_networking_connection" "private_vpc_connection" {
  network                 = google_compute_network.agy_vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_service_range.name]
}

# ------------------------------------------------------------------------------
# Cloud Router, Cloud NAT & IAP SSH Firewall (Zero Public IPs on Private VMs)
# ------------------------------------------------------------------------------
resource "google_compute_router" "agy_router" {
  project = var.project_id
  name    = "agy-nat-router-${var.environment}"
  region  = var.region
  network = google_compute_network.agy_vpc.id
}

resource "google_compute_router_nat" "agy_nat" {
  project                            = var.project_id
  name                               = "agy-cloud-nat-${var.environment}"
  router                             = google_compute_router.agy_router.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"

  log_config {
    enable = true
    filter = "ERRORS_ONLY"
  }
}

resource "google_compute_firewall" "allow_iap_ssh" {
  project       = var.project_id
  name          = "agy-allow-iap-ssh-${var.environment}"
  network       = google_compute_network.agy_vpc.id
  direction     = "INGRESS"
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["agy-iap-ssh"]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# ------------------------------------------------------------------------------
# Internal HTTPS Application Load Balancer (Serverless NEGs + URL Map)
# ------------------------------------------------------------------------------
# Routes Antigravity inference traffic (/v1beta/*, /v1beta1/*, /v1beta:*, /v1/*)
# to LiteLLM OSS Gateway and Control Plane API / Admin UI (/api/*, /) to the
# Control Plane service.
moved {
  from = google_compute_region_network_endpoint_group.gateway_neg
  to   = google_compute_region_network_endpoint_group.gateway_neg[0]
}

resource "google_compute_region_network_endpoint_group" "gateway_neg" {
  count                 = var.enable_internal_alb ? 1 : 0
  project               = var.project_id
  name                  = "agy-gateway-neg-${var.environment}"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = var.gateway_service_name
  }
}

moved {
  from = google_compute_region_network_endpoint_group.control_plane_neg
  to   = google_compute_region_network_endpoint_group.control_plane_neg[0]
}

resource "google_compute_region_network_endpoint_group" "control_plane_neg" {
  count                 = var.enable_internal_alb ? 1 : 0
  project               = var.project_id
  name                  = "agy-control-plane-neg-${var.environment}"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = var.control_plane_service_name
  }
}

moved {
  from = google_compute_region_backend_service.gateway_backend
  to   = google_compute_region_backend_service.gateway_backend[0]
}

resource "google_compute_region_backend_service" "gateway_backend" {
  count                 = var.enable_internal_alb ? 1 : 0
  project               = var.project_id
  name                  = "agy-gateway-backend-${var.environment}"
  region                = var.region
  load_balancing_scheme = "INTERNAL_MANAGED"
  protocol              = "HTTP"

  backend {
    group = google_compute_region_network_endpoint_group.gateway_neg[0].id
  }
}

moved {
  from = google_compute_region_backend_service.control_plane_backend
  to   = google_compute_region_backend_service.control_plane_backend[0]
}

resource "google_compute_region_backend_service" "control_plane_backend" {
  count                 = var.enable_internal_alb ? 1 : 0
  project               = var.project_id
  name                  = "agy-control-plane-backend-${var.environment}"
  region                = var.region
  load_balancing_scheme = "INTERNAL_MANAGED"
  protocol              = "HTTP"

  backend {
    group = google_compute_region_network_endpoint_group.control_plane_neg[0].id
  }
}

locals {
  internal_dns_domain           = trimsuffix(trimspace(var.internal_dns_domain), ".")
  gateway_hostname              = split(":", split("/", replace(replace(var.gateway_public_url, "https://", ""), "http://", ""))[0])[0]
  control_plane_hostname        = split(":", split("/", replace(replace(var.control_plane_public_url, "https://", ""), "http://", ""))[0])[0]
  distinct_hostnames            = local.gateway_hostname != local.control_plane_hostname
  gateway_dns_record_name       = endswith(local.gateway_hostname, ".${local.internal_dns_domain}") ? "${local.gateway_hostname}." : "agy-gateway.${local.internal_dns_domain}."
  control_plane_dns_record_name = endswith(local.control_plane_hostname, ".${local.internal_dns_domain}") ? "${local.control_plane_hostname}." : "ai-portal.${local.internal_dns_domain}."
}

moved {
  from = google_compute_region_url_map.internal_alb
  to   = google_compute_region_url_map.internal_alb[0]
}

resource "google_compute_region_url_map" "internal_alb" {
  count           = var.enable_internal_alb ? 1 : 0
  project         = var.project_id
  name            = "agy-internal-alb-${var.environment}"
  region          = var.region
  default_service = google_compute_region_backend_service.control_plane_backend[0].id

  dynamic "header_action" {
    for_each = local.enable_internal_mtls ? [1] : []
    content {
      dynamic "request_headers_to_add" {
        for_each = local.mtls_header_entries
        content {
          header_name  = request_headers_to_add.key
          header_value = request_headers_to_add.value
          replace      = true
        }
      }
    }
  }

  dynamic "host_rule" {
    for_each = local.distinct_hostnames ? [1] : []
    content {
      hosts        = [local.gateway_hostname]
      path_matcher = "gateway-routes"
    }
  }

  dynamic "host_rule" {
    for_each = local.distinct_hostnames ? [1] : []
    content {
      hosts        = [local.control_plane_hostname]
      path_matcher = "control-plane-routes"
    }
  }

  host_rule {
    hosts        = ["*"]
    path_matcher = "agy-routes"
  }

  dynamic "path_matcher" {
    for_each = local.distinct_hostnames ? [1] : []
    content {
      name            = "gateway-routes"
      default_service = google_compute_region_backend_service.gateway_backend[0].id

      # Native Google GenAI, OpenAI-compatible, model discovery (/models), chat, key & health routes -> LiteLLM Gateway
      route_rules {
        priority = 10
        service  = google_compute_region_backend_service.gateway_backend[0].id

        match_rules {
          prefix_match = "/v1beta/"
        }
        match_rules {
          prefix_match = "/v1beta1/"
        }
        match_rules {
          prefix_match = "/v1beta:"
        }
        match_rules {
          prefix_match = "/v1/"
        }
        match_rules {
          prefix_match = "/models"
        }
        match_rules {
          prefix_match = "/chat/"
        }
        match_rules {
          prefix_match = "/key/"
        }
        match_rules {
          prefix_match = "/v1internal:"
        }
        match_rules {
          prefix_match = "/agy-otel/"
        }
        match_rules {
          prefix_match = "/agy-broker/"
        }
        match_rules {
          prefix_match = "/scim/"
        }
        match_rules {
          prefix_match = "/health/"
        }
      }
    }
  }

  dynamic "path_matcher" {
    for_each = local.distinct_hostnames ? [1] : []
    content {
      name            = "control-plane-routes"
      default_service = google_compute_region_backend_service.control_plane_backend[0].id

      route_rules {
        priority = 10
        service  = google_compute_region_backend_service.control_plane_backend[0].id

        match_rules {
          prefix_match = "/api/"
        }
        match_rules {
          prefix_match = "/healthz"
        }
        match_rules {
          prefix_match = "/"
        }
      }
    }
  }

  path_matcher {
    name            = "agy-routes"
    default_service = google_compute_region_backend_service.control_plane_backend[0].id

    # Fallback host matcher covering all Gateway inference/key/model endpoints -> LiteLLM Gateway.
    # Uses route_rules (prefix_match) because GCP path_rule only permits `*` after `/`,
    # which would reject `/v1beta:*` custom-method paths on Regional Internal ALBs.
    route_rules {
      priority = 10
      service  = google_compute_region_backend_service.gateway_backend[0].id

      match_rules {
        prefix_match = "/v1beta/"
      }
      match_rules {
        prefix_match = "/v1beta1/"
      }
      match_rules {
        prefix_match = "/v1beta:"
      }
      match_rules {
        prefix_match = "/v1/"
      }
      match_rules {
        prefix_match = "/models"
      }
      match_rules {
        prefix_match = "/chat/"
      }
      match_rules {
        prefix_match = "/key/"
      }
      match_rules {
        prefix_match = "/v1internal:"
      }
      match_rules {
        prefix_match = "/agy-otel/"
      }
      match_rules {
        prefix_match = "/agy-broker/"
      }
      match_rules {
        prefix_match = "/scim/"
      }
      match_rules {
        prefix_match = "/health/"
      }
    }

    # Control Plane REST API (/api/*), /healthz & compiled React Admin UI (/) -> Control Plane
    route_rules {
      priority = 20
      service  = google_compute_region_backend_service.control_plane_backend[0].id

      match_rules {
        prefix_match = "/api/"
      }
      match_rules {
        prefix_match = "/healthz"
      }
      match_rules {
        prefix_match = "/"
      }
    }
  }
}

# ------------------------------------------------------------------------------
# Optional Self-Signed Internal Root CA & Regional SSL Certificate (Pilot / Lab)
# ------------------------------------------------------------------------------
locals {
  create_self_signed_cert      = var.enable_internal_alb && var.create_self_signed_internal_cert && var.internal_alb_ssl_certificate_id == ""
  has_internal_alb_ssl_cert    = var.enable_internal_alb && (var.internal_alb_ssl_certificate_id != "" || local.create_self_signed_cert)
  effective_ssl_certificate_id = var.internal_alb_ssl_certificate_id != "" ? var.internal_alb_ssl_certificate_id : try(google_compute_region_ssl_certificate.self_signed_internal[0].id, "")
}

resource "tls_private_key" "internal_ca" {
  count     = local.create_self_signed_cert ? 1 : 0
  algorithm = "RSA"
  rsa_bits  = 2048
}

resource "tls_self_signed_cert" "internal_ca" {
  count                 = local.create_self_signed_cert ? 1 : 0
  private_key_pem       = tls_private_key.internal_ca[0].private_key_pem
  is_ca_certificate     = true
  validity_period_hours = 8760
  set_subject_key_id    = true

  subject {
    common_name  = "Antigravity Internal Root CA"
    organization = "Antigravity Enterprise Governance"
  }

  allowed_uses = [
    "cert_signing",
    "crl_signing",
    "digital_signature",
    "key_encipherment",
  ]
}

resource "tls_private_key" "internal_alb" {
  count     = local.create_self_signed_cert ? 1 : 0
  algorithm = "RSA"
  rsa_bits  = 2048
}

resource "tls_cert_request" "internal_alb" {
  count           = local.create_self_signed_cert ? 1 : 0
  private_key_pem = tls_private_key.internal_alb[0].private_key_pem
  dns_names       = distinct([local.gateway_hostname, local.control_plane_hostname])

  subject {
    common_name  = local.gateway_hostname
    organization = "Antigravity Enterprise Governance"
  }
}

resource "tls_locally_signed_cert" "internal_alb" {
  count                 = local.create_self_signed_cert ? 1 : 0
  cert_request_pem      = tls_cert_request.internal_alb[0].cert_request_pem
  ca_private_key_pem    = tls_private_key.internal_ca[0].private_key_pem
  ca_cert_pem           = tls_self_signed_cert.internal_ca[0].cert_pem
  validity_period_hours = 8760
  set_subject_key_id    = true

  allowed_uses = [
    "key_encipherment",
    "digital_signature",
    "server_auth",
  ]
}

resource "google_compute_region_ssl_certificate" "self_signed_internal" {
  count       = local.create_self_signed_cert ? 1 : 0
  project     = var.project_id
  name_prefix = "agy-internal-tls-${var.environment}-"
  region      = var.region
  private_key = tls_private_key.internal_alb[0].private_key_pem
  certificate = "${tls_locally_signed_cert.internal_alb[0].cert_pem}${tls_self_signed_cert.internal_ca[0].cert_pem}"

  lifecycle {
    create_before_destroy = true
  }
}

# ------------------------------------------------------------------------------
# Internal TLS Front-End (Attach Customer Corp PKI Cert or Self-Signed Internal CA)
# ------------------------------------------------------------------------------
# How to activate HTTPS on your corporate VPN / Cloud Interconnect:
#   1. Upload your internal PKI certificate (SANs: agy-gateway.corp.internal, ai-portal.corp.internal):
#        gcloud compute ssl-certificates create agy-internal-tls-prod \
#          --certificate=corp-gateway.crt --private-key=corp-gateway.key \
#          --region=<REGION> --project=<PROJECT_ID>
#   2. Set `internal_alb_ssl_certificate_id` in terraform.tfvars to the returned self-link and re-run `terraform apply`.
#      (Or set `create_self_signed_internal_cert = true` in pilot/lab deployments to auto-provision CA + cert + Private DNS.)
#   3. Create Private Cloud DNS A-records for `agy-gateway.corp.internal` and `ai-portal.corp.internal`
#      pointing to the `internal_alb_ip` output below, and distribute your corp Root CA PEM via MDM (`caCertPath`).
resource "google_compute_address" "internal_alb_ip" {
  count        = local.has_internal_alb_ssl_cert ? 1 : 0
  project      = var.project_id
  name         = "agy-internal-alb-ip-${var.environment}"
  region       = var.region
  subnetwork   = google_compute_subnetwork.agy_subnet.id
  address_type = "INTERNAL"
  purpose      = "GCE_ENDPOINT"
}

resource "google_compute_region_ssl_policy" "internal_alb" {
  count           = local.has_internal_alb_ssl_cert ? 1 : 0
  project         = var.project_id
  name            = "agy-internal-ssl-policy-${var.environment}"
  region          = var.region
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
}

resource "google_compute_region_target_https_proxy" "internal_alb" {
  count             = local.has_internal_alb_ssl_cert ? 1 : 0
  project           = var.project_id
  name              = "agy-internal-https-proxy-${var.environment}"
  region            = var.region
  url_map           = google_compute_region_url_map.internal_alb[0].id
  ssl_certificates  = [local.effective_ssl_certificate_id]
  ssl_policy        = google_compute_region_ssl_policy.internal_alb[0].id
  server_tls_policy = local.enable_internal_mtls ? google_network_security_server_tls_policy.mtls_internal[0].id : null
}

resource "google_compute_forwarding_rule" "internal_alb" {
  count                 = local.has_internal_alb_ssl_cert ? 1 : 0
  project               = var.project_id
  name                  = "agy-internal-https-fr-${var.environment}"
  region                = var.region
  load_balancing_scheme = "INTERNAL_MANAGED"
  ip_protocol           = "TCP"
  port_range            = "443"
  network               = google_compute_network.agy_vpc.id
  subnetwork            = google_compute_subnetwork.agy_subnet.id
  ip_address            = google_compute_address.internal_alb_ip[0].address
  target                = google_compute_region_target_https_proxy.internal_alb[0].id
  depends_on            = [google_compute_subnetwork.proxy_only_subnet]
}

# ------------------------------------------------------------------------------
# Private Cloud DNS Zone (`var.internal_dns_domain`) for Self-Contained VPC Resolution
# ------------------------------------------------------------------------------
resource "google_dns_managed_zone" "corp_internal" {
  count       = local.has_internal_alb_ssl_cert && var.create_self_signed_internal_cert ? 1 : 0
  project     = var.project_id
  name        = "agy-corp-internal-${var.environment}"
  dns_name    = "${local.internal_dns_domain}."
  description = "Private Cloud DNS zone resolving Antigravity internal hostnames to the Regional Internal HTTPS ALB."
  visibility  = "private"

  private_visibility_config {
    networks {
      network_url = google_compute_network.agy_vpc.id
    }
  }
}

resource "google_dns_record_set" "gateway_a" {
  count        = local.has_internal_alb_ssl_cert && var.create_self_signed_internal_cert ? 1 : 0
  project      = var.project_id
  managed_zone = google_dns_managed_zone.corp_internal[0].name
  name         = local.gateway_dns_record_name
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_address.internal_alb_ip[0].address]
}

resource "google_dns_record_set" "control_plane_a" {
  count        = local.has_internal_alb_ssl_cert && var.create_self_signed_internal_cert ? 1 : 0
  project      = var.project_id
  managed_zone = google_dns_managed_zone.corp_internal[0].name
  name         = local.control_plane_dns_record_name
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_address.internal_alb_ip[0].address]
}

# ------------------------------------------------------------------------------
# Enterprise Workstation mTLS Load Balancer (External or Internal ALB)
# ------------------------------------------------------------------------------
# Generates a high-entropy shared edge secret injected by the ALB and validated
# in constant time by `gateway/custom_auth.py` so spoofed `X-Client-Cert-*`
# headers are always rejected even inside the VPC.
resource "tls_private_key" "mtls_edge_secret_seed" {
  count     = var.enable_gateway_mtls ? 1 : 0
  algorithm = "ECDSA"
}

locals {
  enable_external_mtls = var.enable_gateway_mtls && var.mtls_alb_scheme == "external"
  enable_internal_mtls = var.enable_gateway_mtls && var.mtls_alb_scheme == "internal" && var.enable_internal_alb

  effective_mtls_trust_anchor_pem = var.mtls_trust_anchor_pem != "" ? var.mtls_trust_anchor_pem : try(tls_self_signed_cert.internal_ca[0].cert_pem, "")
  mtls_edge_secret                = var.enable_gateway_mtls ? sha256(tls_private_key.mtls_edge_secret_seed[0].private_key_pem) : ""

  mtls_header_entries = var.enable_gateway_mtls ? {
    "X-Client-Cert-Present"            = "{client_cert_present}"
    "X-Client-Cert-Chain-Verified"     = "{client_cert_chain_verified}"
    "X-Client-Cert-Leaf"               = "{client_cert_leaf}"
    "X-Client-Cert-Subject-DN"         = "{client_cert_subject_dn}"
    "X-Client-Cert-URI-SANs"           = "{client_cert_uri_sans}"
    "X-Client-Cert-SHA256-Fingerprint" = "{client_cert_sha256_fingerprint}"
    "X-AGY-LB-Edge-Secret"             = local.mtls_edge_secret
  } : {}

  # GCP HTTPS Load Balancer automatically replaces any client-supplied header of the same name.
  mtls_custom_request_headers = [
    for k, v in local.mtls_header_entries : "${k}:${v}"
  ]

  create_managed_external_mtls_cert = local.enable_external_mtls && var.mtls_server_ssl_certificate_id == "" && var.mtls_gateway_domain != ""
  effective_external_mtls_ssl_cert  = var.mtls_server_ssl_certificate_id != "" ? var.mtls_server_ssl_certificate_id : try(google_compute_managed_ssl_certificate.mtls_external_gateway[0].id, "")
}

# --- Option A: Global External HTTPS ALB with Strict mTLS (Hybrid / Remote Laptops) ---
resource "google_certificate_manager_trust_config" "mtls_external" {
  count       = local.enable_external_mtls ? 1 : 0
  project     = var.project_id
  name        = "agy-mtls-trust-${var.environment}"
  location    = "global"
  description = "Corporate PKI TrustConfig validating Antigravity workstation mTLS client certificates."

  trust_stores {
    trust_anchors {
      pem_certificate = local.effective_mtls_trust_anchor_pem
    }
  }
}

resource "google_network_security_server_tls_policy" "mtls_external" {
  count       = local.enable_external_mtls ? 1 : 0
  project     = var.project_id
  name        = "agy-mtls-server-tls-${var.environment}"
  location    = "global"
  description = "Enforces strict mTLS (REJECT_INVALID) for the Antigravity External Gateway ALB."
  allow_open  = false

  mtls_policy {
    client_validation_mode         = "REJECT_INVALID"
    client_validation_trust_config = "projects/${var.project_id}/locations/global/trustConfigs/${google_certificate_manager_trust_config.mtls_external[0].name}"
  }
}

resource "google_compute_region_network_endpoint_group" "mtls_external_gateway_neg" {
  count                 = local.enable_external_mtls ? 1 : 0
  project               = var.project_id
  name                  = "agy-mtls-gw-neg-${var.environment}"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = var.gateway_service_name
  }
}

# ------------------------------------------------------------------------------
# Optional Google Cloud Armor WAF & Per-IP Rate Limiting (Production External ALB)
# ------------------------------------------------------------------------------
resource "google_compute_security_policy" "gateway_waf" {
  count       = var.enable_cloud_armor_waf ? 1 : 0
  project     = var.project_id
  name        = "agy-gateway-waf-${var.environment}"
  description = "Cloud Armor WAF for Antigravity Gateway: OWASP SQLi/XSS rules and per-IP rate limiting on broker and inference paths."
  type        = "CLOUD_ARMOR"

  rule {
    action      = "deny(403)"
    priority    = 1000
    description = "Block SQL injection attacks (OWASP CRS sqli-v33-stable)"
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('sqli-v33-stable', {'sensitivity': 1})"
      }
    }
  }

  rule {
    action      = "deny(403)"
    priority    = 1010
    description = "Block XSS attacks (OWASP CRS xss-v33-stable)"
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('xss-v33-stable', {'sensitivity': 1})"
      }
    }
  }

  rule {
    action      = "throttle"
    priority    = 2000
    description = "Per-IP rate limit on device enrollment routes (/agy-broker/device/*)"
    match {
      expr {
        expression = "request.path.startsWith('/agy-broker/device/')"
      }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = var.cloud_armor_broker_rpm_limit
        interval_sec = 60
      }
    }
  }

  rule {
    action      = "throttle"
    priority    = 2010
    description = "Per-IP rate limit on broker token refresh endpoint (/agy-broker/token)"
    match {
      expr {
        expression = "request.path == '/agy-broker/token' || request.path.startsWith('/agy-broker/token/')"
      }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = var.cloud_armor_broker_rpm_limit
        interval_sec = 60
      }
    }
  }

  rule {
    action      = "throttle"
    priority    = 2020
    description = "Per-IP burst rate limit on inference routes (/v1beta/*)"
    match {
      expr {
        expression = "request.path.startsWith('/v1beta/')"
      }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = var.cloud_armor_broker_rpm_limit * 5
        interval_sec = 60
      }
    }
  }

  rule {
    action      = "allow"
    priority    = 2147483647
    description = "Default allow rule"
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
  }
}

resource "google_compute_backend_service" "mtls_external_gateway_backend" {
  count                  = local.enable_external_mtls ? 1 : 0
  project                = var.project_id
  name                   = "agy-mtls-gw-backend-${var.environment}"
  load_balancing_scheme  = "EXTERNAL_MANAGED"
  protocol               = "HTTP"
  timeout_sec            = 3600
  custom_request_headers = local.mtls_custom_request_headers
  security_policy        = var.enable_cloud_armor_waf ? google_compute_security_policy.gateway_waf[0].id : null

  backend {
    group = google_compute_region_network_endpoint_group.mtls_external_gateway_neg[0].id
  }
}

resource "google_compute_url_map" "mtls_external_gateway" {
  count           = local.enable_external_mtls ? 1 : 0
  project         = var.project_id
  name            = "agy-mtls-gw-urlmap-${var.environment}"
  default_service = google_compute_backend_service.mtls_external_gateway_backend[0].id
}

resource "google_compute_managed_ssl_certificate" "mtls_external_gateway" {
  count   = local.create_managed_external_mtls_cert ? 1 : 0
  project = var.project_id
  name    = "agy-mtls-gw-cert-${var.environment}"

  managed {
    domains = [var.mtls_gateway_domain]
  }
}

resource "google_compute_ssl_policy" "mtls_external_gateway" {
  count           = local.enable_external_mtls ? 1 : 0
  project         = var.project_id
  name            = "agy-mtls-gw-ssl-policy-${var.environment}"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
}

resource "google_compute_target_https_proxy" "mtls_external_gateway" {
  count             = local.enable_external_mtls && local.effective_external_mtls_ssl_cert != "" ? 1 : 0
  project           = var.project_id
  name              = "agy-mtls-gw-https-proxy-${var.environment}"
  url_map           = google_compute_url_map.mtls_external_gateway[0].id
  ssl_certificates  = [local.effective_external_mtls_ssl_cert]
  ssl_policy        = google_compute_ssl_policy.mtls_external_gateway[0].id
  server_tls_policy = google_network_security_server_tls_policy.mtls_external[0].id
}

resource "google_compute_global_address" "mtls_external_gateway_ip" {
  count   = local.enable_external_mtls ? 1 : 0
  project = var.project_id
  name    = "agy-mtls-gw-ip-${var.environment}"
}

resource "google_compute_global_forwarding_rule" "mtls_external_gateway" {
  count                 = local.enable_external_mtls && local.effective_external_mtls_ssl_cert != "" ? 1 : 0
  project               = var.project_id
  name                  = "agy-mtls-gw-https-fr-${var.environment}"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_protocol           = "TCP"
  port_range            = "443"
  ip_address            = google_compute_global_address.mtls_external_gateway_ip[0].id
  target                = google_compute_target_https_proxy.mtls_external_gateway[0].id
}

# --- Option B: Regional Internal HTTPS ALB with Strict mTLS (VPN / Cloud Interconnect) ---
resource "google_certificate_manager_trust_config" "mtls_internal" {
  count       = local.enable_internal_mtls ? 1 : 0
  project     = var.project_id
  name        = "agy-mtls-internal-trust-${var.environment}"
  location    = var.region
  description = "Corporate PKI TrustConfig validating Antigravity workstation mTLS client certificates on Internal ALB."

  trust_stores {
    trust_anchors {
      pem_certificate = local.effective_mtls_trust_anchor_pem
    }
  }
}

resource "google_network_security_server_tls_policy" "mtls_internal" {
  count       = local.enable_internal_mtls ? 1 : 0
  project     = var.project_id
  name        = "agy-mtls-internal-tls-${var.environment}"
  location    = var.region
  description = "Enforces strict mTLS (REJECT_INVALID) for the Antigravity Regional Internal HTTPS ALB."
  allow_open  = false

  mtls_policy {
    client_validation_mode         = "REJECT_INVALID"
    client_validation_trust_config = "projects/${var.project_id}/locations/${var.region}/trustConfigs/${google_certificate_manager_trust_config.mtls_internal[0].name}"
  }
}
