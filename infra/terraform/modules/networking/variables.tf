variable "project_id" {
  description = "Google Cloud project ID hosting the private VPC and Internal HTTPS ALB."
  type        = string
}

variable "region" {
  description = "GCP region for the private subnet, proxy-only subnet, and regional Internal HTTPS ALB."
  type        = string
}

variable "environment" {
  description = "Deployment environment suffix (e.g., pilot, prod)."
  type        = string
}

variable "vpc_cidr" {
  description = "Primary IPv4 CIDR block for the private Cloud Run VPC egress subnet."
  type        = string
}

variable "proxy_only_subnet_cidr" {
  description = "IPv4 CIDR block reserved for the regional Internal HTTPS Application Load Balancer Envoy proxies (/23 or larger recommended)."
  type        = string
  default     = "10.42.240.0/23"
}

variable "enable_internal_alb" {
  description = "When true, provisions the Regional Internal HTTPS ALB (proxy-only subnet, serverless NEGs, backend services, URL map, TLS certs, forwarding rule, and Private Cloud DNS). When false (multi_device mode), keeps only the private VPC, subnet, Cloud NAT, IAP SSH firewall, and PSA peering for Cloud SQL & Redis."
  type        = bool
  default     = true
}

variable "gateway_service_name" {
  description = "Deterministic Cloud Run service name for the LiteLLM OSS Gateway serverless NEG."
  type        = string
}

variable "control_plane_service_name" {
  description = "Deterministic Cloud Run service name for the Control Plane & Admin UI serverless NEG."
  type        = string
}

variable "internal_alb_ssl_certificate_id" {
  description = "Optional self-link of a regional Compute Engine SSL certificate for the Internal HTTPS ALB. Leave empty on Day 1 to provision NEGs & URL map first, then attach your corp PKI cert (or set create_self_signed_internal_cert = true)."
  type        = string
  default     = ""
}

variable "create_self_signed_internal_cert" {
  description = "When true and internal_alb_ssl_certificate_id is empty, provisions an internal Root CA, a Regional SSL certificate for internal hostnames, and a Private Cloud DNS zone for internal_dns_domain."
  type        = bool
  default     = false
}

variable "internal_dns_domain" {
  description = "Private DNS zone domain used for internal_vpc default hostnames (agy-gateway.<domain>, ai-portal.<domain>) and optional Private Cloud DNS zone."
  type        = string
  default     = "corp.internal"
}

variable "gateway_public_url" {
  description = "Private corporate HTTPS URL for the Antigravity Gateway (hostname extracted for host-based Internal ALB routing)."
  type        = string
  default     = "https://agy-gateway.corp.internal"
}

variable "control_plane_public_url" {
  description = "Private corporate HTTPS URL for the Control Plane & Admin UI (hostname extracted for host-based Internal ALB routing)."
  type        = string
  default     = "https://ai-portal.corp.internal"
}

variable "enable_gateway_mtls" {
  description = "Enable mTLS client certificate verification at the Gateway Load Balancer via Certificate Manager TrustConfig and ServerTlsPolicy (REJECT_INVALID)."
  type        = bool
  default     = false
}

variable "mtls_alb_scheme" {
  description = "mTLS Load Balancer topology: 'external' (Global External HTTPS ALB) or 'internal' (Regional Internal HTTPS ALB)."
  type        = string
  default     = "external"
}

variable "mtls_trust_anchor_pem" {
  description = "PEM-encoded corporate Root CA trust anchor used by Certificate Manager TrustConfig to verify workstation client certificates."
  type        = string
  default     = ""
  sensitive   = true
}

variable "mtls_gateway_domain" {
  description = "Public HTTPS domain name for the External mTLS Gateway ALB (e.g., agy-gateway.company.com)."
  type        = string
  default     = ""
}

variable "mtls_server_ssl_certificate_id" {
  description = "Optional existing global SSL certificate self-link for the External mTLS Gateway ALB."
  type        = string
  default     = ""
}

variable "enable_cloud_armor_waf" {
  description = "When true, creates google_compute_security_policy.gateway_waf (Adaptive Protection, optional IP allowlist, OWASP SQLi/XSS excluding LLM inference JSON bodies, and per-IP rate limiting) and attaches it to external Gateway and Control Plane backend services. Defaults to enable_external_alb when null."
  type        = bool
  default     = null
  nullable    = true
}

variable "cloud_armor_broker_rpm_limit" {
  description = "Per-IP requests-per-minute (RPM) throttle limit on broker, auth, and SCIM endpoints (inference and OTLP routes use 5x this limit)."
  type        = number
  default     = 120
}

variable "cloud_armor_enable_adaptive_protection" {
  description = "Enable Cloud Armor Adaptive Protection (Layer 7 DDoS defense) on the WAF security policy."
  type        = bool
  default     = true
}

variable "cloud_armor_allowed_ip_ranges" {
  description = "Optional list of up to 5 CIDR ranges permitted through Cloud Armor WAF (when non-empty, all other source IPs receive HTTP 403 at priority 100 before rate-limit rules). Cloud Armor caps custom CEL expressions at 5 subexpressions; use Cloud Armor Address Groups for more than 5 CIDRs."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.cloud_armor_allowed_ip_ranges) <= 5 && alltrue([for cidr in var.cloud_armor_allowed_ip_ranges : can(cidrhost(cidr, 0))])
    error_message = "cloud_armor_allowed_ip_ranges must contain at most 5 valid IPv4/IPv6 CIDR blocks (Cloud Armor CEL subexpression limit; use Address Groups for larger lists)."
  }
}

variable "lb_log_sample_rate" {
  description = "HTTP(S) Load Balancer backend service access-log sample rate (0.0 to 1.0; default 1.0 logs all requests)."
  type        = number
  default     = 1.0

  validation {
    condition     = var.lb_log_sample_rate >= 0.0 && var.lb_log_sample_rate <= 1.0
    error_message = "lb_log_sample_rate must be between 0.0 and 1.0."
  }
}

variable "enable_external_alb" {
  description = "When true, provisions a standalone Global External HTTPS ALB covering both Gateway (unless fronted by the external mTLS ALB) and Control Plane with Cloud Armor WAF."
  type        = bool
  default     = false
}

variable "external_gateway_domain" {
  description = "Public HTTPS domain for the Gateway on the standalone External HTTPS ALB (e.g., agy-gateway.company.com)."
  type        = string
  default     = ""
}

variable "external_control_plane_domain" {
  description = "Public HTTPS domain for the Control Plane on the standalone External HTTPS ALB (e.g., ai-portal.company.com)."
  type        = string
  default     = ""
}

variable "external_alb_ssl_certificate_ids" {
  description = "Optional list of existing global SSL certificate self-links for the standalone External HTTPS ALB. When empty, a Google-managed SSL certificate is provisioned for external_gateway_domain / external_control_plane_domain."
  type        = list(string)
  default     = []
}

variable "deployment_profile" {
  description = "Deployment sizing profile ('pilot' or 'ha_prod'). Disallows stateful self-signed internal CA generation in 'ha_prod'."
  type        = string
  default     = "ha_prod"
}

variable "allow_stateful_self_signed_ca" {
  description = "Explicit pilot/lab opt-in allowing create_self_signed_internal_cert to generate tls_private_key resources in Terraform state. Never use in ha_prod; supply internal_alb_ssl_certificate_id instead."
  type        = bool
  default     = false
}

variable "internal_alb_cert_wo_version" {
  description = "Version tracker paired with private_key_wo on google_compute_region_ssl_certificate.self_signed_internal."
  type        = number
  default     = 1
}

variable "mtls_edge_secret" {
  description = "Optional externally supplied shared edge secret (e.g. via TF_VAR_mtls_edge_secret) injected as X-AGY-LB-Edge-Secret when enable_gateway_mtls = true, avoiding tls_private_key generation in state."
  type        = string
  default     = ""
  sensitive   = true
}

variable "allow_stateful_mtls_edge_secret" {
  description = "Legacy pilot/lab opt-in allowing Terraform to generate tls_private_key.mtls_edge_secret_seed in state when mtls_edge_secret is empty."
  type        = bool
  default     = false
}
