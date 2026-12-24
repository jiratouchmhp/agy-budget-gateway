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
  description = "When true, creates google_compute_security_policy.gateway_waf (OWASP SQLi/XSS + per-IP rate limiting) and attaches it to the External mTLS Gateway backend service."
  type        = bool
  default     = false
}

variable "cloud_armor_broker_rpm_limit" {
  description = "Per-IP requests-per-minute (RPM) throttle limit on /agy-broker/device/* and /agy-broker/token endpoints."
  type        = number
  default     = 120
}
