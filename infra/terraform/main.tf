terraform {
  required_version = ">= 1.7.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 6.0.0"
    }
    tls = {
      source  = "hashicorp/tls"
      version = ">= 4.0.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
}

locals {
  gateway_service_name       = "agy-litellm-gateway-${var.environment}"
  control_plane_service_name = "agy-control-plane-${var.environment}"
}

# 1. Private VPC, Subnet, Cloud NAT, IAP Firewall, PSA Peering & Internal HTTPS ALB
module "networking" {
  source = "./modules/networking"

  project_id                       = var.project_id
  region                           = var.region
  environment                      = var.environment
  vpc_cidr                         = var.vpc_cidr
  proxy_only_subnet_cidr           = var.proxy_only_subnet_cidr
  gateway_service_name             = local.gateway_service_name
  control_plane_service_name       = local.control_plane_service_name
  internal_alb_ssl_certificate_id  = var.internal_alb_ssl_certificate_id
  create_self_signed_internal_cert = var.create_self_signed_internal_cert
}

# 2. Least-Privilege Service Accounts, IAM, Cloud KMS CMEK & Secret Manager Shells
module "security" {
  source = "./modules/security"

  project_id     = var.project_id
  region         = var.region
  environment    = var.environment
  enable_test_vm = var.enable_test_vm
}

# 3. Cloud SQL PostgreSQL 16 & Memorystore Redis 7.2
module "data" {
  source = "./modules/data"

  project_id            = var.project_id
  region                = var.region
  environment           = var.environment
  psa_network_id        = module.networking.psa_network_id
  pg_tier               = var.pg_tier
  pg_availability_type  = var.pg_availability_type
  pg_user               = var.pg_user
  pg_password_secret_id = module.security.secret_ids["agy-pg-password"]
  deletion_protection   = var.pg_deletion_protection
  redis_tier            = var.redis_tier
  redis_memory_size_gb  = var.redis_memory_size_gb
}

# 4. Split-Plane BigQuery Datasets & Tables (FinOps Metadata vs. CMEK SOC Audit) & Pub/Sub Alerts
module "observability" {
  source = "./modules/observability"

  project_id                  = var.project_id
  region                      = var.region
  environment                 = var.environment
  gateway_sa_email            = module.security.gateway_sa_email
  control_plane_sa_email      = module.security.control_plane_sa_email
  finops_viewer_group_email   = var.finops_viewer_group_email
  soc_audit_group_email       = var.soc_audit_group_email
  admin_user_email            = var.admin_user_email
  soc_audit_cmek_key_id       = module.security.soc_audit_cmek_key_id
  prompt_audit_retention_days = var.prompt_audit_retention_days
}

# 5. Cloud Run Services (LiteLLM Gateway + OTel Sidecar, Control Plane) & IdP Sync Scheduler
module "cloud_run" {
  source = "./modules/cloud_run"

  project_id                  = var.project_id
  region                      = var.region
  environment                 = var.environment
  vpc_name                    = module.networking.vpc_name
  subnet_name                 = module.networking.subnet_name
  gateway_service_name        = local.gateway_service_name
  control_plane_service_name  = local.control_plane_service_name
  gateway_image               = var.gateway_image
  control_plane_image         = var.control_plane_image
  gateway_sa_email            = module.security.gateway_sa_email
  control_plane_sa_email      = module.security.control_plane_sa_email
  idp_sync_sa_email           = module.security.idp_sync_sa_email
  secret_ids                  = module.security.secret_ids
  cloud_sql_private_ip        = module.data.cloud_sql_private_ip
  litellm_db_name             = module.data.litellm_db_name
  control_plane_db_name       = module.data.control_plane_db_name
  pg_user                     = module.data.pg_user_name
  redis_host                  = module.data.redis_host
  redis_port                  = module.data.redis_port
  redis_auth_string           = module.data.redis_auth_string
  redis_server_ca_cert        = module.data.redis_server_ca_cert
  model_armor_template_id     = var.model_armor_template_id
  model_armor_location        = var.model_armor_location
  budget_alerts_topic_id      = module.observability.budget_alerts_topic_id
  finops_table_fqn            = module.observability.finops_table_fqn
  soc_audit_table_fqn         = module.observability.soc_audit_table_fqn
  idp_provider                = var.idp_provider
  oidc_issuer_url             = var.oidc_issuer_url
  oidc_client_id              = var.oidc_client_id
  gateway_public_url          = var.gateway_public_url
  control_plane_public_url    = var.control_plane_public_url
  argolis_require_invoker_iam = var.argolis_require_invoker_iam
  enable_test_vm              = var.enable_test_vm
  test_vm_sa_email            = module.security.test_vm_sa_email
  admin_user_email            = var.admin_user_email
}

# 6. Optional Private IAP-Accessible Antigravity CLI Test VM (Zero Public IP)
module "test_vm" {
  count  = var.enable_test_vm ? 1 : 0
  source = "./modules/test_vm"

  project_id                = var.project_id
  zone                      = var.test_vm_zone
  environment               = var.environment
  machine_type              = var.test_vm_machine_type
  vpc_id                    = module.networking.vpc_id
  subnet_id                 = module.networking.subnet_id
  service_account_email     = module.security.test_vm_sa_email
  internal_ca_cert_pem      = module.networking.internal_ca_cert_pem
  gateway_public_url        = var.gateway_public_url
  control_plane_public_url  = var.control_plane_public_url
  gateway_service_uri       = module.cloud_run.gateway_service_uri
  control_plane_service_uri = module.cloud_run.control_plane_service_uri

  depends_on = [
    module.networking,
    module.security,
    module.cloud_run,
  ]
}
