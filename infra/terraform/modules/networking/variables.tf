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
  description = "When true and internal_alb_ssl_certificate_id is empty, provisions an internal Root CA, a Regional SSL certificate for agy-gateway.corp.internal & ai-portal.corp.internal, and a Private Cloud DNS zone (corp.internal)."
  type        = bool
  default     = false
}
