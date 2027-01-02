output "vpc_id" {
  description = "Full resource ID of the private Antigravity VPC."
  value       = google_compute_network.agy_vpc.id
}

output "vpc_name" {
  description = "Name of the private Antigravity VPC (used by Cloud Run direct VPC egress)."
  value       = google_compute_network.agy_vpc.name
}

output "subnet_id" {
  description = "Full resource ID of the private gateway subnet."
  value       = google_compute_subnetwork.agy_subnet.id
}

output "subnet_name" {
  description = "Name of the private gateway subnet (used by Cloud Run direct VPC egress)."
  value       = google_compute_subnetwork.agy_subnet.name
}

output "psa_network_id" {
  description = "VPC network ID exported after Private Service Access peering completes (pass to Cloud SQL & Redis)."
  value       = google_service_networking_connection.private_vpc_connection.network
}

output "gateway_neg_id" {
  description = "Serverless NEG ID targeting the LiteLLM OSS Gateway Cloud Run service (empty when enable_internal_alb is false)."
  value       = try(google_compute_region_network_endpoint_group.gateway_neg[0].id, "")
}

output "control_plane_neg_id" {
  description = "Serverless NEG ID targeting the Control Plane & Admin UI Cloud Run service (empty when enable_internal_alb is false)."
  value       = try(google_compute_region_network_endpoint_group.control_plane_neg[0].id, "")
}

output "internal_alb_url_map_id" {
  description = "Regional Internal HTTPS ALB URL map ID routing /v1beta/*, /v1beta1/*, /v1beta:*, /v1/*, /api/*, and / (empty when enable_internal_alb is false)."
  value       = try(google_compute_region_url_map.internal_alb[0].id, "")
}

output "internal_alb_ip" {
  description = "Private IPv4 address of the Internal HTTPS ALB forwarding rule (populated when enable_internal_alb is true and an SSL cert is configured; empty otherwise)."
  value       = try(google_compute_address.internal_alb_ip[0].address, "")
}

output "internal_ca_cert_pem" {
  description = "PEM-encoded self-signed Internal Root CA certificate (populated when enable_internal_alb and create_self_signed_internal_cert are true and internal_alb_ssl_certificate_id is empty)."
  value       = try(tls_self_signed_cert.internal_ca[0].cert_pem, "")
}

output "mtls_edge_secret" {
  description = "Shared secret injected by the mTLS Load Balancer in X-AGY-LB-Edge-Secret and verified by gateway/custom_auth.py."
  value       = local.mtls_edge_secret
  sensitive   = true
}

output "mtls_external_gateway_ip" {
  description = "Global static IPv4 address of the External mTLS HTTPS ALB (empty unless enable_gateway_mtls = true and mtls_alb_scheme = 'external')."
  value       = try(google_compute_global_address.mtls_external_gateway_ip[0].address, "")
}

output "external_alb_ip" {
  description = "Global static IPv4 address of the standalone External HTTPS ALB covering Gateway and Control Plane (empty when enable_external_alb is false)."
  value       = try(google_compute_global_address.external_alb_ip[0].address, "")
}

output "internal_alb_control_plane_ip" {
  description = "Dedicated private IPv4 address of the non-mTLS Control Plane Internal HTTPS ALB forwarding rule when internal mTLS is enabled (empty otherwise)."
  value       = try(google_compute_address.internal_alb_control_plane_ip[0].address, "")
}

output "cloud_armor_security_policy_id" {
  description = "Cloud Armor WAF security policy ID attached to external backend services (empty when WAF is disabled)."
  value       = try(google_compute_security_policy.gateway_waf[0].id, "")
}
