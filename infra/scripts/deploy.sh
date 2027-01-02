#!/usr/bin/env bash
# ==============================================================================
# AI Enterprise Gateway — Unified 1-Command GCP Deployer
# ==============================================================================
# Customer-friendly, idempotent 1-command deployer supporting any Google Cloud
# organization or standalone GCP project with zero local Docker:
#   - `multi_device` (default): Zero-VM Cloud Run Admin Console behind Google
#     Cloud Run built-in IAP + direct HTTPS LiteLLM Gateway with virtual keys
#     (zero `allUsers` IAM bindings, zero custom CA cert needed on laptops).
#   - `internal_vpc`: Strict private VPC deployment behind a Regional Internal
#     HTTPS ALB (`*.corp.internal`) and optional private IAP test VM.
#
# Usage:
#   bash infra/scripts/deploy.sh --config environments/pilot/deploy.env
#   bash infra/scripts/deploy.sh --project <PROJECT_ID> [OPTIONS]
#   bash infra/scripts/deploy.sh --create-project --region us-central1 --yes
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TF_DIR="${REPO_ROOT}/infra/terraform"

# Pre-scan for --config <PATH> so file defaults load FIRST and CLI flags always win.
CONFIG_FILE=""
_args=("$@")
for ((_i = 0; _i < ${#_args[@]}; _i++)); do
  case "${_args[_i]}" in
    --config)
      CONFIG_FILE="${_args[_i + 1]:?Missing value for --config}"
      _i=$((_i + 1))
      ;;
    --config=*)
      CONFIG_FILE="${_args[_i]#--config=}"
      ;;
  esac
done
unset _args _i

if [[ -n "${CONFIG_FILE}" ]]; then
  if [[ ! -f "${CONFIG_FILE}" && -f "${REPO_ROOT}/${CONFIG_FILE}" ]]; then
    CONFIG_FILE="${REPO_ROOT}/${CONFIG_FILE}"
  fi
  if [[ ! -f "${CONFIG_FILE}" ]]; then
    echo "ERROR: --config file not found: '${CONFIG_FILE}'" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  source "${CONFIG_FILE}"
fi

PROJECT_ID="${PROJECT_ID:-}"
CREATE_PROJECT="${CREATE_PROJECT:-false}"
REGION="${REGION:-us-central1}"
MODEL_ARMOR_LOCATION="${MODEL_ARMOR_LOCATION:-}"
ZONE="${ZONE:-}"
ENV_NAME="${ENV_NAME:-pilot}"
MODE="${MODE:-multi_device}"
INTERNAL_DNS_DOMAIN="${INTERNAL_DNS_DOMAIN:-corp.internal}"
AUTH_MODE="${AUTH_MODE:-local_pilot}"
ENABLE_CONTROL_PLANE_IAP="${ENABLE_CONTROL_PLANE_IAP:-}"
BOOTSTRAP_SKIP_WIZARD="${BOOTSTRAP_SKIP_WIZARD:-false}"
ALLOW_BOOTSTRAP_RECOVERY="${ALLOW_BOOTSTRAP_RECOVERY:-false}"
GCP_DIRECTORY_CUSTOMER_ID="${GCP_DIRECTORY_CUSTOMER_ID:-}"
SEED_MODE="${SEED_MODE:-bootstrap}"
BOOTSTRAP_CONFIG="${BOOTSTRAP_CONFIG:-}"
ALLOWED_DOMAINS="${ALLOWED_DOMAINS:-}"
SELF_SERVE_REQUIRE_INVITE_CODE="${SELF_SERVE_REQUIRE_INVITE_CODE:-false}"
BQ_BILLING_EXPORT_TABLE="${BQ_BILLING_EXPORT_TABLE:-}"
BQ_FINOPS_DATASET_ID="${BQ_FINOPS_DATASET_ID:-ag_finops}"
BQ_SOC_AUDIT_DATASET_ID="${BQ_SOC_AUDIT_DATASET_ID:-ag_audit_prompts}"
BQ_DELETION_PROTECTION="${BQ_DELETION_PROTECTION:-}"
BQ_FINOPS_RETENTION_DAYS="${BQ_FINOPS_RETENTION_DAYS:-}"
REDIS_ENABLE_RDB_PERSISTENCE="${REDIS_ENABLE_RDB_PERSISTENCE:-}"
ENABLE_CONSOLE_SOC_AUDIT_VIEWER="${ENABLE_CONSOLE_SOC_AUDIT_VIEWER:-true}"
ENABLE_MODEL_GARDEN_MANAGEMENT="${ENABLE_MODEL_GARDEN_MANAGEMENT:-}"
MODEL_GARDEN_MAAS_ONLY="${MODEL_GARDEN_MAAS_ONLY:-true}"
SIZING="${SIZING:-${DEPLOYMENT_PROFILE:-pilot}}"
CLOUD_RUN_DELETION_PROTECTION="${CLOUD_RUN_DELETION_PROTECTION:-}"
GATEWAY_OTEL_TRACES_SAMPLER="${GATEWAY_OTEL_TRACES_SAMPLER:-}"
GATEWAY_OTEL_TRACES_SAMPLER_ARG="${GATEWAY_OTEL_TRACES_SAMPLER_ARG:-}"
ENABLE_EXTERNAL_ALB="${ENABLE_EXTERNAL_ALB:-false}"
EXTERNAL_GATEWAY_DOMAIN="${EXTERNAL_GATEWAY_DOMAIN:-}"
EXTERNAL_CONTROL_PLANE_DOMAIN="${EXTERNAL_CONTROL_PLANE_DOMAIN:-}"
ENABLE_LITELLM_PRISMA_MIGRATE_JOB="${ENABLE_LITELLM_PRISMA_MIGRATE_JOB:-false}"
SECRET_REPLICATION_POLICY="${SECRET_REPLICATION_POLICY:-}"
SECRET_REPLICATION_LOCATIONS="${SECRET_REPLICATION_LOCATIONS:-}"
SECRET_CMEK_KEY_ID="${SECRET_CMEK_KEY_ID:-}"
VERTEX_DEFAULT_LOCATION="${VERTEX_DEFAULT_LOCATION:-}"
ENABLE_MONITORING_ALERTS="${ENABLE_MONITORING_ALERTS:-true}"
ALERT_NOTIFICATION_EMAIL="${ALERT_NOTIFICATION_EMAIL:-}"
IAP_MEMBERS="${IAP_MEMBERS:-}"
GATEWAY_URL="${GATEWAY_URL:-}"
PORTAL_URL="${PORTAL_URL:-}"
CLIENT_RELEASE_BASE_URL="${CLIENT_RELEASE_BASE_URL:-}"
CLIENT_EXTENSION_PUBLISHER_ID="${CLIENT_EXTENSION_PUBLISHER_ID:-}"
TRUSTED_PROXY_HOPS="${TRUSTED_PROXY_HOPS:-}"
GATEWAY_MAX_CONCURRENCY="${GATEWAY_MAX_CONCURRENCY:-}"
LITELLM_WORKERS="${LITELLM_WORKERS:-}"
PINNED_BROKER_HOSTS="${PINNED_BROKER_HOSTS:-}"
OIDC_ENFORCE="${OIDC_ENFORCE:-}"
ENABLE_TEST_VM="${ENABLE_TEST_VM:-false}"
ENABLE_BOOTSTRAP_RESET_JOB="${ENABLE_BOOTSTRAP_RESET_JOB:-false}"
OIDC_SERVICE_ACCOUNT_ROLES="${OIDC_SERVICE_ACCOUNT_ROLES:-}"
REQUIRE_PINNED_LITELLM_DIGEST="${REQUIRE_PINNED_LITELLM_DIGEST:-}"
ENABLE_EVAL_RUNNER="${ENABLE_EVAL_RUNNER:-true}"
EVAL_AGY_VERSION="${EVAL_AGY_VERSION:-}"
IMAGE_TAG="${IMAGE_TAG:-}"
SKIP_BUILD="${SKIP_BUILD:-false}"
AUTO_APPROVE="${AUTO_APPROVE:-false}"

# Optional environment overrides
AR_REPO="${AR_REPO:-agy-governance}"
MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID:-agy-enterprise-sdp-template-${ENV_NAME}}"
# Pin LITELLM_BASE_IMAGE to an immutable @sha256 digest in production (OPS-03 / INFRA-06):
#   crane digest --platform=linux/amd64 ghcr.io/berriai/litellm:main-stable
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE:-${LITELLM_IMAGE:-ghcr.io/berriai/litellm:main-stable@sha256:3da50b8ad7c69c7188b1da1bde3c42f0b60d87abdf4d931a374e916dfc041c31}}"
IDP_PROVIDER="${IDP_PROVIDER:-}"
OIDC_ISSUER_URL="${OIDC_ISSUER_URL:-}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-}"
IDP_CLIENT_SECRET_IDS="${IDP_CLIENT_SECRET_IDS:-}"
FINOPS_VIEWER_GROUP_EMAIL="${FINOPS_VIEWER_GROUP_EMAIL:-}"
SOC_AUDIT_GROUP_EMAIL="${SOC_AUDIT_GROUP_EMAIL:-}"
ADMIN_USER_EMAIL="${ADMIN_USER_EMAIL:-}"
INTERNAL_ALB_SSL_CERT_ID="${INTERNAL_ALB_SSL_CERT_ID:-}"
PROMPT_AUDIT_RETENTION_DAYS="${PROMPT_AUDIT_RETENTION_DAYS:-}"
# Alert emails and SCIM (see "Set up alert emails" and "Turn on SCIM" in docs/operations.md)
SMTP_HOST="${SMTP_HOST:-}"
SMTP_PORT="${SMTP_PORT:-587}"
SMTP_USER="${SMTP_USER:-}"
SMTP_FROM="${SMTP_FROM:-}"
SMTP_PASSWORD_SECRET_ID="${SMTP_PASSWORD_SECRET_ID:-}"
ALERT_EMAIL_WEBHOOK_URL="${ALERT_EMAIL_WEBHOOK_URL:-}"
ALERT_EMAIL_WEBHOOK_URL_SECRET_ID="${ALERT_EMAIL_WEBHOOK_URL_SECRET_ID:-}"
ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID="${ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID:-}"
ENABLE_SCIM_RELAY="${ENABLE_SCIM_RELAY:-false}"
ORG_ID="${ORG_ID:-}"
FOLDER_ID="${FOLDER_ID:-}"
BILLING_ACCOUNT_ID="${BILLING_ACCOUNT_ID:-}"

usage() {
  cat <<'EOF'
Usage: bash infra/scripts/deploy.sh [OPTIONS]

Required (one of):
  --config <PATH>                 Load defaults from a deploy.env file (generated by ./setup.sh;
                                  any additional CLI flags override values from the file).
  --project <PROJECT_ID>          Target existing GCP project ID (or desired ID with --create-project).
  --create-project                Auto-discover GCP organization & open billing account, then create/link project.

Deployment Options:
  --region <REGION>               Primary GCP region (default: us-central1).
  --model-armor-location <LOC>    Model Armor & Cloud DLP location (optional; auto-mapped to the
                                  nearest supported APAC regional endpoint if REGION lacks a REP).
  --zone <ZONE>                   Compute zone for optional test VM (default: <region>-b).
  --env <ENV_NAME>                Environment suffix (default: pilot).
  --mode <multi_device|internal_vpc>
                                  Deployment access mode (default: multi_device).
                                  - multi_device : Zero-VM Cloud Run Admin Console + direct HTTPS Gateway.
                                  - internal_vpc : Private VPC + Regional Internal HTTPS ALB (*.<internal-dns-domain>).
  --internal-dns-domain <DOMAIN>  Private Cloud DNS domain for internal_vpc mode (default: corp.internal).
  --auth-mode <local_pilot|oidc_sso|gcp_identity>
                                  Control Plane authentication mode (default: local_pilot — Platform Auth First).
                                  - local_pilot  : (Default) Zero IdP/IAP prereqs on Day 0; forced first-login password
                                                   rotation + TOTP 2FA; connect OIDC/SAML IdPs & switch to IdP-Only in UI
                                                   (backwards-compatible alias: self_serve).
                                  - oidc_sso     : Day-0 Enterprise OIDC Auth Code + PKCE SSO (Entra ID / Okta / Google OAuth).
                                  - gcp_identity : Google Cloud Identity / Workspace SSO (opt-in Cloud Run IAP).
  --enable-iap                    Opt in to Cloud Run built-in IAP on the Control Plane (default: false unless
                                  MODE=multi_device and AUTH_MODE=gcp_identity).
  --disable-iap                   Keep Cloud Run built-in IAP disabled.
  --skip-wizard                   Set BOOTSTRAP_SKIP_WIZARD=true to land directly in Admin Console on first login.
  --allow-bootstrap-recovery      SRE break-glass emergency flag (sets ALLOW_BOOTSTRAP_RECOVERY=true for /login?breakglass=1;
                                  keep false during normal operations).
  --idp-secret-ids "<csv>"        Optional comma-separated customer-managed Secret Manager secret IDs (`agy-idp-*` or
                                  `agy-oidc-*`) granted roles/secretmanager.secretAccessor on control_plane_sa.
  --gcp-customer-id <C0...>       Google Workspace / Cloud Identity directory customer ID for live Cloud
                                  Identity Groups API sync. Auto-detected via gcloud organizations list
                                  when --auth-mode gcp_identity and omitted.
  --seed-mode <bootstrap|demo|none>
                                  Initial database seed mode (default: bootstrap — $0 mock spend).
  --bootstrap-config <PATH>       Optional path to declarative starter-bootstrap JSON file
                                  (default: ../../config/starter-bootstrap.json; customer IdP starter
                                  templates live under config/templates/*.json).
  --allowed-domains "<csv>"       Optional comma-separated email domains permitted to self-register
                                  in local_pilot / self_serve auth mode (e.g. "corp.com,partner.org").
  --require-invite-code           Require Secret Manager secret agy-self-serve-invite-code-<env>
                                  during local_pilot / self_serve developer registration (default: false).
  --bq-billing-export-table <FQN> Optional BigQuery Cloud Billing export table FQN
                                  (project.dataset.gcp_billing_export_v1_...) for reconciliation.
  --sizing <pilot|ha_prod>        Data plane sizing profile (default: pilot).
                                  - pilot   : Zonal PG db-custom-2-7680 + Basic 1 GiB Redis.
                                  - ha_prod : Regional HA PG db-custom-4-15360 + Standard HA 4 GiB Redis.
  --iap-members "<csv>"           Comma-separated IAP principals granted roles/iap.httpsResourceAccessor
                                  (e.g. "user:admin@corp.com,domain:corp.com").
                                  Defaults to "user:<active_gcloud_user>" when mode is multi_device and empty.
  --gateway-url <URL>             Optional custom HTTPS Gateway URL (default: empty in multi_device so
                                  Terraform derives deterministic *.run.app URL).
  --portal-url <URL>              Optional custom HTTPS Admin Console URL (default: empty in multi_device
                                  so Terraform derives deterministic *.run.app URL).
  --client-release-base-url <URL> Optional HTTPS base URL for externally hosted agy-connect installers & VSIX
                                  (sets CLIENT_RELEASE_BASE_URL on Control Plane).
  --gateway-max-concurrency <N>   Optional max concurrent requests per Cloud Run Gateway instance (1-1000).
  --litellm-workers <N>           Optional number of LiteLLM Uvicorn workers per Gateway container (1-16).
  --pinned-broker-hosts "<csv>"   Optional comma-separated compile-time PinnedBrokerHosts allowlist baked into
                                  downloaded agy-connect binaries (auto-derived from gateway/portal hosts when omitted).
  --oidc-enforce <true|false>     Enforce cryptographic OIDC verification on Control Plane
                                  (default: true for gcp_identity & oidc_sso; false for local_pilot).
  --enable-model-garden-management <true|false>
                                  Create the least-privilege 7-permission custom IAM role on control_plane_sa
                                  for 1-click Vertex AI Model Garden MaaS enablement (default: true; set false
                                  for strictly read-only viewer discovery).
  --model-garden-maas-only <true|false>
                                  Streamline /models to Active Catalog + Live Model Garden MaaS Browser + Test
                                  (default: true; set false to also expose external provider keys and Dedicated Endpoints).
  --litellm-base-image <IMAGE>    LiteLLM Gateway base image (pin to @sha256:<digest> for ha_prod).
  --enable-bootstrap-reset-job    Opt-in to provision destructive agy-bootstrap-reset-job-<env>
                                  (default: false for production safety).
  --enable-test-vm                Opt-in to provision a private no-public-IP IAP test VM (default: false).
  --skip-eval-runner              Deploy without the evaluation runner. Model evaluations then cannot be started.
                                  Always left out with internal_vpc or enable_gateway_mtls, because the runner
                                  cannot reach a private Gateway.
  --skip-build                    Skip Cloud Build and reuse existing immutable @sha256 image digests in Artifact Registry.
  --yes, -y                       Skip interactive pause and run `terraform apply -auto-approve`.
  -h, --help                      Show this help message.

Environment Overrides:
  LITELLM_BASE_IMAGE (default: pinned ghcr.io/berriai/litellm:main-stable@sha256:...; @sha256: required in ha_prod)
  REQUIRE_PINNED_LITELLM_DIGEST (default: true in ha_prod, false in pilot)
  PINNED_BROKER_HOSTS (optional comma-separated broker/gateway host allowlist baked into agy-connect binaries),
  ENABLE_EVAL_RUNNER (default: true; false is the same as --skip-eval-runner),
  EVAL_AGY_VERSION (optional; stops the build when the evaluation runner would get another agy version),
  ENABLE_BOOTSTRAP_RESET_JOB (default: false), OIDC_SERVICE_ACCOUNT_ROLES, OIDC_CLIENT_SECRET_INITIAL,
  BOOTSTRAP_SKIP_WIZARD (default: false), ALLOW_BOOTSTRAP_RECOVERY (default: false),
  ENABLE_CONTROL_PLANE_IAP (default: false unless MODE=multi_device and AUTH_MODE=gcp_identity),
  IDP_CLIENT_SECRET_IDS (optional comma-separated agy-idp-*/agy-oidc-* Secret Manager IDs),
  TF_BACKEND_PREFIX (default: agy/<PROJECT_ID>/<ENV> when backend "gcs" is configured),
  AR_REPO, MODEL_ARMOR_TEMPLATE_ID, IDP_PROVIDER, GCP_DIRECTORY_CUSTOMER_ID,
  OIDC_ISSUER_URL, OIDC_CLIENT_ID,
  AUTH_MODE, SEED_MODE, BOOTSTRAP_CONFIG, ALLOWED_DOMAINS, SELF_SERVE_REQUIRE_INVITE_CODE,
  BQ_BILLING_EXPORT_TABLE, BQ_DELETION_PROTECTION, BQ_FINOPS_RETENTION_DAYS,
  REDIS_ENABLE_RDB_PERSISTENCE, ENABLE_CONSOLE_SOC_AUDIT_VIEWER,
  CLIENT_RELEASE_BASE_URL, CLIENT_EXTENSION_PUBLISHER_ID, TRUSTED_PROXY_HOPS,
  GATEWAY_MAX_CONCURRENCY, LITELLM_WORKERS, INTERNAL_DNS_DOMAIN,
  ENABLE_MODEL_GARDEN_MANAGEMENT (default: false in ha_prod, true in pilot), MODEL_GARDEN_MAAS_ONLY (default: true),
  SECRET_REPLICATION_LOCATIONS (optional comma-separated GCP regions; defaults to REGION),
  SECRET_CMEK_KEY_ID, VERTEX_DEFAULT_LOCATION, BQ_FINOPS_DATASET_ID, BQ_SOC_AUDIT_DATASET_ID,
  ENABLE_LITELLM_PRISMA_MIGRATE_JOB (default: false),
  ENABLE_EXTERNAL_ALB (default: false), EXTERNAL_GATEWAY_DOMAIN, EXTERNAL_CONTROL_PLANE_DOMAIN,
  FINOPS_VIEWER_GROUP_EMAIL, SOC_AUDIT_GROUP_EMAIL, ADMIN_USER_EMAIL,
  INTERNAL_ALB_SSL_CERT_ID, PROMPT_AUDIT_RETENTION_DAYS, ORG_ID, FOLDER_ID, BILLING_ACCOUNT_ID

Alert Emails and SCIM (steps in docs/operations.md):
  SMTP_HOST, SMTP_PORT (default: 587), SMTP_FROM
                                  Mail server that sends budget and spend alerts, and the sender address.
  SMTP_USER, SMTP_PASSWORD_SECRET_ID
                                  Sign-in for the mail server. The second one is the name of a Secret Manager
                                  secret that you create. Never put the password itself in deploy.env.
  ALERT_EMAIL_WEBHOOK_URL_SECRET_ID, ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID
                                  Secret Manager secret IDs (prefixed with 'agy-') for an HTTPS email webhook service,
                                  used instead of a mail server. Plaintext ALERT_EMAIL_WEBHOOK_URL is rejected.
  ENABLE_SCIM_RELAY (default: false)
                                  Set true to let Entra ID or Okta create and disable people through the Gateway.

Custom Terraform Overrides:
  Generated variables are written to environments/<env>/generated.auto.tfvars (never overwriting
  infra/terraform/terraform.tfvars). Place persistent custom overrides (mTLS, VPC CIDR, monitoring
  alerts, oidc_service_account_roles, etc.) in environments/<env>/overrides.tfvars and they will
  be loaded automatically on every deploy and destroy.

Examples:
  # 1. Platform Auth First pilot (default: zero IdP/IAP prereqs; connect IdP & switch to IdP-Only in UI)
  bash infra/scripts/deploy.sh \
    --project my-corp-agy-pilot \
    --region asia-southeast1 \
    --yes

  # 2. Opt-in Google Workspace Cloud Run IAP production HA deployment
  bash infra/scripts/deploy.sh \
    --project my-corp-agy-prod \
    --env prod \
    --region us-central1 \
    --mode multi_device \
    --auth-mode gcp_identity \
    --enable-iap \
    --sizing ha_prod \
    --iap-members "group:eng-developers@corp.com" \
    --oidc-enforce true

  # 3. Auto-create a brand-new project and deploy a multi-device pilot
  bash infra/scripts/deploy.sh --create-project --region asia-southeast1 --yes
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      # Already pre-sourced above so CLI overrides take precedence
      shift 2
      ;;
    --config=*)
      shift
      ;;
    --project|--project-id)
      PROJECT_ID="${2:?Missing value for --project}"
      shift 2
      ;;
    --create-project)
      CREATE_PROJECT="true"
      shift
      ;;
    --region)
      REGION="${2:?Missing value for --region}"
      shift 2
      ;;
    --model-armor-location)
      MODEL_ARMOR_LOCATION="${2:?Missing value for --model-armor-location}"
      shift 2
      ;;
    --zone)
      ZONE="${2:?Missing value for --zone}"
      shift 2
      ;;
    --env)
      ENV_NAME="${2:?Missing value for --env}"
      shift 2
      ;;
    --mode)
      MODE="${2:?Missing value for --mode}"
      shift 2
      ;;
    --internal-dns-domain)
      INTERNAL_DNS_DOMAIN="${2:?Missing value for --internal-dns-domain}"
      shift 2
      ;;
    --auth-mode)
      AUTH_MODE="${2:?Missing value for --auth-mode}"
      shift 2
      ;;
    --enable-iap)
      ENABLE_CONTROL_PLANE_IAP="true"
      shift
      ;;
    --disable-iap)
      ENABLE_CONTROL_PLANE_IAP="false"
      shift
      ;;
    --skip-wizard|--bootstrap-skip-wizard)
      BOOTSTRAP_SKIP_WIZARD="true"
      shift
      ;;
    --allow-bootstrap-recovery)
      ALLOW_BOOTSTRAP_RECOVERY="true"
      shift
      ;;
    --idp-secret-ids)
      IDP_CLIENT_SECRET_IDS="${2:?Missing value for --idp-secret-ids}"
      shift 2
      ;;
    --gcp-customer-id)
      GCP_DIRECTORY_CUSTOMER_ID="${2:?Missing value for --gcp-customer-id}"
      shift 2
      ;;
    --seed-mode)
      SEED_MODE="${2:?Missing value for --seed-mode}"
      shift 2
      ;;
    --bootstrap-config)
      BOOTSTRAP_CONFIG="${2:?Missing value for --bootstrap-config}"
      shift 2
      ;;
    --allowed-domains)
      ALLOWED_DOMAINS="${2:?Missing value for --allowed-domains}"
      shift 2
      ;;
    --require-invite-code)
      SELF_SERVE_REQUIRE_INVITE_CODE="true"
      shift
      ;;
    --bq-billing-export-table)
      BQ_BILLING_EXPORT_TABLE="${2:?Missing value for --bq-billing-export-table}"
      shift 2
      ;;
    --sizing)
      SIZING="${2:?Missing value for --sizing}"
      shift 2
      ;;
    --iap-members)
      IAP_MEMBERS="${2:?Missing value for --iap-members}"
      shift 2
      ;;
    --gateway-url)
      GATEWAY_URL="${2:?Missing value for --gateway-url}"
      shift 2
      ;;
    --portal-url)
      PORTAL_URL="${2:?Missing value for --portal-url}"
      shift 2
      ;;
    --client-release-base-url)
      CLIENT_RELEASE_BASE_URL="${2:?Missing value for --client-release-base-url}"
      shift 2
      ;;
    --gateway-max-concurrency)
      GATEWAY_MAX_CONCURRENCY="${2:?Missing value for --gateway-max-concurrency}"
      shift 2
      ;;
    --litellm-workers)
      LITELLM_WORKERS="${2:?Missing value for --litellm-workers}"
      shift 2
      ;;
    --pinned-broker-hosts)
      PINNED_BROKER_HOSTS="${2:?Missing value for --pinned-broker-hosts}"
      shift 2
      ;;
    --oidc-enforce)
      OIDC_ENFORCE="${2:?Missing value for --oidc-enforce}"
      shift 2
      ;;
    --enable-model-garden-management)
      ENABLE_MODEL_GARDEN_MANAGEMENT="${2:?Missing value for --enable-model-garden-management}"
      shift 2
      ;;
    --model-garden-maas-only)
      MODEL_GARDEN_MAAS_ONLY="${2:?Missing value for --model-garden-maas-only}"
      shift 2
      ;;
    --litellm-base-image)
      LITELLM_BASE_IMAGE="${2:?Missing value for --litellm-base-image}"
      shift 2
      ;;
    --enable-bootstrap-reset-job)
      ENABLE_BOOTSTRAP_RESET_JOB="true"
      shift
      ;;
    --enable-test-vm)
      ENABLE_TEST_VM="true"
      shift
      ;;
    --skip-eval-runner)
      ENABLE_EVAL_RUNNER="false"
      shift
      ;;
    --skip-build)
      SKIP_BUILD="true"
      shift
      ;;
    --yes|-y)
      AUTO_APPROVE="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# ------------------------------------------------------------------------------
# Validate CLI Flags & Derive Defaults
# ------------------------------------------------------------------------------
if [[ -z "${PROJECT_ID}" && "${CREATE_PROJECT}" != "true" ]]; then
  echo "ERROR: --project <PROJECT_ID> is required unless --create-project is specified." >&2
  usage >&2
  exit 1
fi

if [[ -z "${ZONE}" ]]; then
  ZONE="${REGION}-b"
fi

resolve_model_armor_location() {
  case "$1" in
    australia-southeast1)                    printf '%s' "australia-southeast2" ;;
    asia-southeast2|asia-east1|asia-east2)   printf '%s' "asia-southeast1" ;;
    asia-northeast2)                         printf '%s' "asia-northeast1" ;;
    *)                                       printf '%s' "$1" ;;
  esac
}
if [[ -z "${MODEL_ARMOR_LOCATION}" ]]; then
  MODEL_ARMOR_LOCATION="$(resolve_model_armor_location "${REGION}")"
fi

if [[ "${MODE}" != "multi_device" && "${MODE}" != "internal_vpc" ]]; then
  echo "ERROR: --mode must be 'multi_device' or 'internal_vpc' (got '${MODE}')." >&2
  exit 1
fi

if [[ "${AUTH_MODE}" != "gcp_identity" && "${AUTH_MODE}" != "oidc_sso" && "${AUTH_MODE}" != "local_pilot" && "${AUTH_MODE}" != "self_serve" ]]; then
  echo "ERROR: --auth-mode must be 'gcp_identity', 'oidc_sso', 'local_pilot', or 'self_serve' (got '${AUTH_MODE}')." >&2
  exit 1
fi

if [[ "${ENABLE_EVAL_RUNNER}" != "true" && "${ENABLE_EVAL_RUNNER}" != "false" ]]; then
  echo "ERROR: ENABLE_EVAL_RUNNER must be 'true' or 'false' (got '${ENABLE_EVAL_RUNNER}')." >&2
  exit 1
fi
if [[ -n "${EVAL_AGY_VERSION}" && ! "${EVAL_AGY_VERSION}" =~ ^[0-9A-Za-z.+-]+$ ]]; then
  echo "ERROR: EVAL_AGY_VERSION must be a version such as 1.6.4 (got '${EVAL_AGY_VERSION}')." >&2
  exit 1
fi
if [[ "${ENABLE_EVAL_RUNNER}" == "true" ]]; then
  if [[ "${MODE}" != "multi_device" ]] ||
    grep -Eqs '^[[:space:]]*enable_gateway_mtls[[:space:]]*=[[:space:]]*true' "${REPO_ROOT}/environments/${ENV_NAME}/overrides.tfvars"; then
    echo "  [INFO] Leaving out the evaluation runner: it cannot reach a private Gateway (internal_vpc or enable_gateway_mtls)."
    ENABLE_EVAL_RUNNER="false"
  fi
fi

if [[ -z "${IDP_PROVIDER}" ]]; then
  case "${AUTH_MODE}" in
    gcp_identity)
      IDP_PROVIDER="gcp_cloud_identity"
      ;;
    local_pilot|self_serve)
      IDP_PROVIDER="standalone_local"
      ;;
    oidc_sso)
      if [[ "${OIDC_ISSUER_URL}" == *"microsoftonline.com"* ]]; then
        IDP_PROVIDER="entra_id"
      elif [[ "${OIDC_ISSUER_URL}" == "https://accounts.google.com"* ]]; then
        IDP_PROVIDER="gcp_cloud_identity"
      else
        IDP_PROVIDER="generic_oidc"
      fi
      ;;
  esac
fi

if [[ "${SEED_MODE}" != "bootstrap" && "${SEED_MODE}" != "demo" && "${SEED_MODE}" != "none" ]]; then
  echo "ERROR: --seed-mode must be 'bootstrap', 'demo', or 'none' (got '${SEED_MODE}')." >&2
  exit 1
fi

if [[ -n "${BOOTSTRAP_CONFIG}" ]]; then
  if [[ ! -f "${BOOTSTRAP_CONFIG}" && -f "${REPO_ROOT}/${BOOTSTRAP_CONFIG}" ]]; then
    BOOTSTRAP_CONFIG="${REPO_ROOT}/${BOOTSTRAP_CONFIG}"
  fi
  [[ -f "${BOOTSTRAP_CONFIG}" ]] || { echo "ERROR: --bootstrap-config file not found: '${BOOTSTRAP_CONFIG}'" >&2; exit 1; }
  BOOTSTRAP_CONFIG_FILE="$(python3 -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "${BOOTSTRAP_CONFIG}")"
else
  BOOTSTRAP_CONFIG_FILE="../../config/starter-bootstrap.json"
fi

if [[ "${SIZING}" != "pilot" && "${SIZING}" != "ha_prod" ]]; then
  echo "ERROR: --sizing must be 'pilot' or 'ha_prod' (got '${SIZING}')." >&2
  exit 1
fi

if [[ -z "${OIDC_ENFORCE}" ]]; then
  # Default to true even for local_pilot so enabling Stage 2 Hybrid OIDC later enforces JWT verification (OPS-22).
  OIDC_ENFORCE="true"
elif [[ "${OIDC_ENFORCE}" == "false" && ( "${AUTH_MODE}" == "gcp_identity" || "${AUTH_MODE}" == "oidc_sso" ) ]]; then
  echo "  [WARN] --oidc-enforce false overrides default cryptographic JWT verification for ${AUTH_MODE}. Use only for temporary debugging." >&2
fi

if [[ "${OIDC_ENFORCE}" != "true" && "${OIDC_ENFORCE}" != "false" ]]; then
  echo "ERROR: --oidc-enforce must be 'true' or 'false' (got '${OIDC_ENFORCE}')." >&2
  exit 1
fi

if [[ ! "${ENV_NAME}" =~ ^[a-z][a-z0-9-]{0,14}$ ]]; then
  echo "ERROR: Invalid --env '${ENV_NAME}' (must be lowercase letters, digits, or hyphens, max 15 chars)." >&2
  exit 1
fi

if [[ ! "${SMTP_PORT}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: SMTP_PORT must be a number (got '${SMTP_PORT}')." >&2
  exit 1
fi

if [[ "${ENABLE_SCIM_RELAY}" != "true" && "${ENABLE_SCIM_RELAY}" != "false" ]]; then
  echo "ERROR: ENABLE_SCIM_RELAY must be 'true' or 'false' (got '${ENABLE_SCIM_RELAY}')." >&2
  exit 1
fi

if [[ "${ENABLE_BOOTSTRAP_RESET_JOB}" != "true" && "${ENABLE_BOOTSTRAP_RESET_JOB}" != "false" ]]; then
  echo "ERROR: ENABLE_BOOTSTRAP_RESET_JOB must be 'true' or 'false' (got '${ENABLE_BOOTSTRAP_RESET_JOB}')." >&2
  exit 1
fi

if [[ -n "${ALERT_EMAIL_WEBHOOK_URL}" ]]; then
  echo "ERROR: Plaintext ALERT_EMAIL_WEBHOOK_URL is no longer supported (OPS-16). Store the webhook URL in Secret Manager (prefixed with 'agy-') and set ALERT_EMAIL_WEBHOOK_URL_SECRET_ID instead." >&2
  exit 1
fi

if [[ "${ENABLE_MODEL_GARDEN_MANAGEMENT}" == "" ]]; then
  if [[ "${SIZING}" == "ha_prod" ]]; then
    ENABLE_MODEL_GARDEN_MANAGEMENT="false"
  else
    ENABLE_MODEL_GARDEN_MANAGEMENT="true"
  fi
fi

if [[ "${ENABLE_MODEL_GARDEN_MANAGEMENT}" != "true" && "${ENABLE_MODEL_GARDEN_MANAGEMENT}" != "false" ]]; then
  echo "ERROR: ENABLE_MODEL_GARDEN_MANAGEMENT must be 'true' or 'false' (got '${ENABLE_MODEL_GARDEN_MANAGEMENT}')." >&2
  exit 1
fi

if [[ "${MODEL_GARDEN_MAAS_ONLY}" != "true" && "${MODEL_GARDEN_MAAS_ONLY}" != "false" ]]; then
  echo "ERROR: MODEL_GARDEN_MAAS_ONLY must be 'true' or 'false' (got '${MODEL_GARDEN_MAAS_ONLY}')." >&2
  exit 1
fi

if [[ -n "${CLIENT_RELEASE_BASE_URL}" && "${CLIENT_RELEASE_BASE_URL}" != https://* ]]; then
  echo "ERROR: CLIENT_RELEASE_BASE_URL must start with 'https://' (got '${CLIENT_RELEASE_BASE_URL}')." >&2
  exit 1
fi

if [[ -n "${GATEWAY_MAX_CONCURRENCY}" ]] && ( [[ ! "${GATEWAY_MAX_CONCURRENCY}" =~ ^[0-9]+$ ]] || [[ "${GATEWAY_MAX_CONCURRENCY}" -lt 1 ]] || [[ "${GATEWAY_MAX_CONCURRENCY}" -gt 1000 ]] ); then
  echo "ERROR: GATEWAY_MAX_CONCURRENCY must be an integer between 1 and 1000 (got '${GATEWAY_MAX_CONCURRENCY}')." >&2
  exit 1
fi

if [[ -n "${LITELLM_WORKERS}" ]] && ( [[ ! "${LITELLM_WORKERS}" =~ ^[0-9]+$ ]] || [[ "${LITELLM_WORKERS}" -lt 1 ]] || [[ "${LITELLM_WORKERS}" -gt 16 ]] ); then
  echo "ERROR: LITELLM_WORKERS must be an integer between 1 and 16 (got '${LITELLM_WORKERS}')." >&2
  exit 1
fi

if [[ -n "${TRUSTED_PROXY_HOPS}" ]] && ( [[ ! "${TRUSTED_PROXY_HOPS}" =~ ^[0-9]+$ ]] || [[ "${TRUSTED_PROXY_HOPS}" -lt 1 ]] || [[ "${TRUSTED_PROXY_HOPS}" -gt 10 ]] ); then
  echo "ERROR: TRUSTED_PROXY_HOPS must be an integer between 1 and 10 (got '${TRUSTED_PROXY_HOPS}')." >&2
  exit 1
fi

if [[ -n "${BQ_FINOPS_RETENTION_DAYS}" && ! "${BQ_FINOPS_RETENTION_DAYS}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: BQ_FINOPS_RETENTION_DAYS must be a non-negative integer (got '${BQ_FINOPS_RETENTION_DAYS}')." >&2
  exit 1
fi

if [[ -z "${REQUIRE_PINNED_LITELLM_DIGEST}" ]]; then
  if [[ "${SIZING}" == "ha_prod" ]]; then
    REQUIRE_PINNED_LITELLM_DIGEST="true"
  else
    REQUIRE_PINNED_LITELLM_DIGEST="false"
  fi
fi

if [[ "${SKIP_BUILD}" != "true" ]]; then
  case "${LITELLM_BASE_IMAGE}" in
    *REPLACE_WITH*|*PINNED_SHA256*|*\<*|*\>*)
      cat >&2 <<'EOF'
ERROR: LITELLM_BASE_IMAGE contains an unedited placeholder digest.
Resolve an immutable linux/amd64 digest and set LITELLM_BASE_IMAGE in environments/<env>/deploy.env:
  crane digest --platform=linux/amd64 ghcr.io/berriai/litellm:main-stable
  # Example:
  # LITELLM_BASE_IMAGE="ghcr.io/berriai/litellm@sha256:<64-hex-digest>"
EOF
      exit 1
      ;;
  esac
  if [[ "${LITELLM_BASE_IMAGE}" != *"@sha256:"* ]]; then
    if [[ "${REQUIRE_PINNED_LITELLM_DIGEST}" == "true" || "${SIZING}" == "ha_prod" ]]; then
      echo "ERROR: ha_prod / REQUIRE_PINNED_LITELLM_DIGEST=true requires LITELLM_BASE_IMAGE to include an immutable @sha256: digest (got '${LITELLM_BASE_IMAGE}')." >&2
      exit 1
    fi
  fi
fi

if [[ -z "${PROJECT_ID}" ]]; then
  PROJECT_ID="agy-budget-${ENV_NAME}-$(date +%m%d%H%M)"
  PROJECT_ID="${PROJECT_ID:0:30}"
  PROJECT_ID="${PROJECT_ID%-}"
fi

if [[ ! "${PROJECT_ID}" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
  echo "ERROR: Invalid GCP PROJECT_ID '${PROJECT_ID}' (must be 6-30 lowercase letters, digits, or hyphens)." >&2
  exit 1
fi

if [[ "${SIZING}" == "ha_prod" ]]; then
  PG_AVAILABILITY_TYPE="REGIONAL"
  PG_TIER="db-custom-4-15360"
  PG_DELETION_PROTECTION="true"
  CLOUD_RUN_DELETION_PROTECTION="${CLOUD_RUN_DELETION_PROTECTION:-true}"
  CLOUD_SQL_MAX_CONNECTIONS="${CLOUD_SQL_MAX_CONNECTIONS:-600}"
  REDIS_TIER="STANDARD_HA"
  REDIS_MEMORY_SIZE_GB="4"
  REDIS_ENABLE_RDB_PERSISTENCE="${REDIS_ENABLE_RDB_PERSISTENCE:-true}"
  GATEWAY_MIN_INSTANCES="${GATEWAY_MIN_INSTANCES:-2}"
  CONTROL_PLANE_MIN_INSTANCES="${CONTROL_PLANE_MIN_INSTANCES:-2}"
  BQ_DELETION_PROTECTION="${BQ_DELETION_PROTECTION:-true}"
  PROMPT_AUDIT_RETENTION_DAYS="${PROMPT_AUDIT_RETENTION_DAYS:-90}"
  GATEWAY_OTEL_TRACES_SAMPLER="${GATEWAY_OTEL_TRACES_SAMPLER:-parentbased_traceidratio}"
  GATEWAY_OTEL_TRACES_SAMPLER_ARG="${GATEWAY_OTEL_TRACES_SAMPLER_ARG:-0.1}"
else
  PG_AVAILABILITY_TYPE="ZONAL"
  PG_TIER="db-custom-2-7680"
  PG_DELETION_PROTECTION="false"
  CLOUD_RUN_DELETION_PROTECTION="${CLOUD_RUN_DELETION_PROTECTION:-false}"
  CLOUD_SQL_MAX_CONNECTIONS="${CLOUD_SQL_MAX_CONNECTIONS:-450}"
  REDIS_TIER="BASIC"
  REDIS_MEMORY_SIZE_GB="1"
  REDIS_ENABLE_RDB_PERSISTENCE="${REDIS_ENABLE_RDB_PERSISTENCE:-false}"
  GATEWAY_MIN_INSTANCES="${GATEWAY_MIN_INSTANCES:-1}"
  CONTROL_PLANE_MIN_INSTANCES="${CONTROL_PLANE_MIN_INSTANCES:-1}"
  BQ_DELETION_PROTECTION="${BQ_DELETION_PROTECTION:-false}"
  PROMPT_AUDIT_RETENTION_DAYS="${PROMPT_AUDIT_RETENTION_DAYS:-30}"
  GATEWAY_OTEL_TRACES_SAMPLER="${GATEWAY_OTEL_TRACES_SAMPLER:-always_on}"
  GATEWAY_OTEL_TRACES_SAMPLER_ARG="${GATEWAY_OTEL_TRACES_SAMPLER_ARG:-}"
fi

if [[ ! "${CLOUD_SQL_MAX_CONNECTIONS}" =~ ^[0-9]+$ ]] || (( 10#${CLOUD_SQL_MAX_CONNECTIONS} < 14 || 10#${CLOUD_SQL_MAX_CONNECTIONS} > 262142 )); then
  echo "ERROR: CLOUD_SQL_MAX_CONNECTIONS must be an integer between 14 and 262142 (got '${CLOUD_SQL_MAX_CONNECTIONS}')." >&2
  exit 1
fi
CLOUD_SQL_MAX_CONNECTIONS=$((10#${CLOUD_SQL_MAX_CONNECTIONS}))

if [[ ! "${GATEWAY_MIN_INSTANCES}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: GATEWAY_MIN_INSTANCES must be a non-negative integer (got '${GATEWAY_MIN_INSTANCES}')." >&2
  exit 1
fi

if [[ ! "${CONTROL_PLANE_MIN_INSTANCES}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: CONTROL_PLANE_MIN_INSTANCES must be a non-negative integer (got '${CONTROL_PLANE_MIN_INSTANCES}')." >&2
  exit 1
fi

if [[ "${REDIS_ENABLE_RDB_PERSISTENCE}" != "true" && "${REDIS_ENABLE_RDB_PERSISTENCE}" != "false" ]]; then
  echo "ERROR: REDIS_ENABLE_RDB_PERSISTENCE must be 'true' or 'false' (got '${REDIS_ENABLE_RDB_PERSISTENCE}')." >&2
  exit 1
fi

if [[ "${BQ_DELETION_PROTECTION}" != "true" && "${BQ_DELETION_PROTECTION}" != "false" ]]; then
  echo "ERROR: BQ_DELETION_PROTECTION must be 'true' or 'false' (got '${BQ_DELETION_PROTECTION}')." >&2
  exit 1
fi

if [[ "${AUTH_MODE}" == "gcp_identity" && -z "${OIDC_ISSUER_URL}" ]]; then
  OIDC_ISSUER_URL="https://accounts.google.com"
fi

if [[ "${BOOTSTRAP_SKIP_WIZARD}" != "true" && "${BOOTSTRAP_SKIP_WIZARD}" != "false" ]]; then
  echo "ERROR: BOOTSTRAP_SKIP_WIZARD must be 'true' or 'false' (got '${BOOTSTRAP_SKIP_WIZARD}')." >&2
  exit 1
fi

if [[ "${ALLOW_BOOTSTRAP_RECOVERY}" != "true" && "${ALLOW_BOOTSTRAP_RECOVERY}" != "false" ]]; then
  echo "ERROR: ALLOW_BOOTSTRAP_RECOVERY must be 'true' or 'false' (got '${ALLOW_BOOTSTRAP_RECOVERY}')." >&2
  exit 1
fi

if [[ "${MODE}" == "multi_device" ]]; then
  ENABLE_INTERNAL_ALB="false"
  if [[ -z "${ENABLE_CONTROL_PLANE_IAP}" ]]; then
    if [[ "${AUTH_MODE}" == "gcp_identity" ]]; then
      ENABLE_CONTROL_PLANE_IAP="true"
    else
      ENABLE_CONTROL_PLANE_IAP="false"
    fi
  fi
  CREATE_SELF_SIGNED_CERT="false"
  ALLOW_STATEFUL_SELF_SIGNED_CA="false"
  # Leave URLs empty by default so Terraform derives deterministic *.run.app URLs
  GATEWAY_PUBLIC_URL="${GATEWAY_URL}"
  CONTROL_PLANE_PUBLIC_URL="${PORTAL_URL}"
else
  ENABLE_INTERNAL_ALB="true"
  ENABLE_CONTROL_PLANE_IAP="${ENABLE_CONTROL_PLANE_IAP:-false}"
  if [[ -n "${INTERNAL_ALB_SSL_CERT_ID}" ]]; then
    CREATE_SELF_SIGNED_CERT="false"
    ALLOW_STATEFUL_SELF_SIGNED_CA="false"
  else
    if [[ "${SIZING}" == "ha_prod" ]]; then
      echo "ERROR: internal_vpc with sizing=ha_prod requires INTERNAL_ALB_SSL_CERT_ID (corporate PKI / Google CAS) so no self-signed CA private key is stored in Terraform state (OPS-04)." >&2
      exit 1
    fi
    CREATE_SELF_SIGNED_CERT="true"
    ALLOW_STATEFUL_SELF_SIGNED_CA="true"
  fi
  GATEWAY_PUBLIC_URL="${GATEWAY_URL:-https://agy-gateway.${INTERNAL_DNS_DOMAIN}}"
  CONTROL_PLANE_PUBLIC_URL="${PORTAL_URL:-https://ai-portal.${INTERNAL_DNS_DOMAIN}}"
fi

if [[ "${ENABLE_EXTERNAL_ALB}" == "true" && "${ENABLE_EVAL_RUNNER}" == "true" ]]; then
  echo "  [INFO] Leaving out the evaluation runner: Gateway ingress is locked to the External ALB."
  ENABLE_EVAL_RUNNER="false"
fi

if [[ "${ENABLE_CONTROL_PLANE_IAP}" != "true" && "${ENABLE_CONTROL_PLANE_IAP}" != "false" ]]; then
  echo "ERROR: ENABLE_CONTROL_PLANE_IAP must be 'true' or 'false' (got '${ENABLE_CONTROL_PLANE_IAP}')." >&2
  exit 1
fi

TMP_DIR="$(umask 077 && mktemp -d /tmp/agy-deploy-XXXXXX)"
cleanup() {
  rm -rf "${TMP_DIR}"
  unset TF_VAR_pg_password 2>/dev/null || true
}
trap cleanup EXIT

# ------------------------------------------------------------------------------
# Pre-flight: CLI Checks, Active gcloud Account & ADC Verification
# ------------------------------------------------------------------------------
command -v gcloud >/dev/null 2>&1 || { echo "ERROR: gcloud CLI not found in PATH." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found in PATH." >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl not found in PATH." >&2; exit 1; }

if ! command -v terraform >/dev/null 2>&1; then
  cat >&2 <<'EOF'
ERROR: `terraform` (>= 1.11.0) is not installed on this machine.

Install Terraform (>= 1.11.0) or run from Google Cloud Shell:
  https://developer.hashicorp.com/terraform/install
EOF
  exit 1
fi
TF_VER="$(terraform version 2>/dev/null | head -n1 | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' || echo "0.0.0")"
if ! python3 -c 'import sys; a=tuple(int(x) for x in sys.argv[1].split(".")[:3]); sys.exit(0 if a >= (1, 11, 0) else 1)' "${TF_VER}"; then
  echo "ERROR: Terraform >= 1.11.0 is required (found v${TF_VER})." >&2
  exit 1
fi

ACTIVE_ACCOUNT="$(gcloud config get-value account --quiet 2>/dev/null || true)"
if [[ "${ACTIVE_ACCOUNT}" == "(unset)" || -z "${ACTIVE_ACCOUNT}" ]]; then
  cat >&2 <<'EOF'
ERROR: No active gcloud account detected.
Sign in first:
  gcloud auth login
  gcloud auth application-default login
EOF
  exit 1
fi

# Always use ADC for Terraform & Python GCP clients (never pass printed access tokens)
unset GOOGLE_OAUTH_ACCESS_TOKEN || true
ADC_FILE="${GOOGLE_APPLICATION_CREDENTIALS:-${HOME}/.config/gcloud/application_default_credentials.json}"
if [[ ! -f "${ADC_FILE}" ]]; then
  if ! curl -sS --max-time 2 -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email" >/dev/null 2>&1; then
    cat >&2 <<'EOF'
ERROR: Application Default Credentials (ADC) not found.
Authenticate Terraform via ADC:
  gcloud auth application-default login
EOF
    exit 1
  fi
fi

# Default admin email when active account is a human user
if [[ -z "${ADMIN_USER_EMAIL}" && "${ACTIVE_ACCOUNT}" != *"gserviceaccount.com" ]]; then
  ADMIN_USER_EMAIL="${ACTIVE_ACCOUNT}"
fi

# Auto-detect Google Workspace / Cloud Identity directory customer ID in gcp_identity mode
if [[ "${AUTH_MODE}" == "gcp_identity" && -z "${GCP_DIRECTORY_CUSTOMER_ID}" ]]; then
  GCP_DIRECTORY_CUSTOMER_ID="$(gcloud organizations list --format='value(owner.directoryCustomerId)' --quiet 2>/dev/null | awk 'NF && !seen {print $1; seen=1}' || true)"
fi

# Default IAP members when Control Plane IAP is enabled and --iap-members is empty
if [[ "${ENABLE_CONTROL_PLANE_IAP}" == "true" && -z "${IAP_MEMBERS}" ]]; then
  if [[ "${ACTIVE_ACCOUNT}" == *"gserviceaccount.com" ]]; then
    IAP_MEMBERS="serviceAccount:${ACTIVE_ACCOUNT}"
  else
    IAP_MEMBERS="user:${ACTIVE_ACCOUNT}"
  fi
fi

# Parse, normalize, and validate IAP members into an HCL list string (strictly blocking public IAM bindings)
IAP_MEMBERS_HCL="$(python3 - "${IAP_MEMBERS}" "${ENABLE_CONTROL_PLANE_IAP}" <<'PYEOF'
import json
import sys

raw_csv, iap_enabled = sys.argv[1], sys.argv[2]
if iap_enabled != "true":
    print("[]")
    sys.exit(0)

valid_prefixes = ("user:", "group:", "domain:", "serviceAccount:")
members = []
seen = set()
for item in raw_csv.split(","):
    entry = item.strip()
    if not entry:
        continue
    if entry.lower() in ("allusers", "allauthenticatedusers"):
        sys.stderr.write(
            f"ERROR: Forbidden public IAM principal '{entry}' in --iap-members. "
            "Never grant allUsers or allAuthenticatedUsers; use user:, group:, domain:, or serviceAccount:.\n"
        )
        sys.exit(1)
    if not entry.startswith(valid_prefixes):
        if "@" in entry:
            entry = f"user:{entry}"
        else:
            sys.stderr.write(
                f"ERROR: Invalid IAP member '{entry}'. Prefix with user:, group:, domain:, or serviceAccount:.\n"
            )
            sys.exit(1)
    if entry not in seen:
        seen.add(entry)
        members.append(entry)

if not members:
    sys.stderr.write("ERROR: --iap-members must contain at least one principal when IAP is enabled.\n")
    sys.exit(1)

print(json.dumps(members))
PYEOF
)"

ALLOWED_DOMAINS_HCL="$(python3 - "${ALLOWED_DOMAINS}" <<'PYEOF'
import json
import sys

domains = []
seen = set()
for item in sys.argv[1].split(","):
    d = item.strip().lower().lstrip("@")
    if d and d not in seen:
        seen.add(d)
        domains.append(d)
print(json.dumps(domains))
PYEOF
)"

IDP_CLIENT_SECRET_IDS_HCL="$(python3 - "${IDP_CLIENT_SECRET_IDS}" <<'PYEOF'
import json
import re
import sys

pat = re.compile(r"^agy-(idp|oidc)-[A-Za-z0-9_-]+$")
ids = []
seen = set()
for item in sys.argv[1].split(","):
    s = item.strip()
    if not s:
        continue
    if not pat.match(s):
        sys.stderr.write(
            f"ERROR: Invalid secret ID '{s}' in IDP_CLIENT_SECRET_IDS. "
            "Must start with 'agy-idp-' or 'agy-oidc-' and contain only letters, digits, underscores, or hyphens.\n"
        )
        sys.exit(1)
    if s not in seen:
        seen.add(s)
        ids.append(s)
print(json.dumps(ids))
PYEOF
)"

echo "================================================================================"
echo " AI Enterprise Gateway — Unified GCP Deployment"
echo " Account    : ${ACTIVE_ACCOUNT}"
echo " Project ID : ${PROJECT_ID} (create=${CREATE_PROJECT})"
echo " Region/Zone: ${REGION} / ${ZONE}"
if [[ "${MODEL_ARMOR_LOCATION}" != "${REGION}" ]]; then
  echo " Model Armor: ${MODEL_ARMOR_LOCATION} (auto-mapped from ${REGION})"
else
  echo " Model Armor: ${MODEL_ARMOR_LOCATION}"
fi
echo " Environment: ${ENV_NAME}"
echo " Access Mode: ${MODE}"
echo " Auth Mode  : ${AUTH_MODE} (IAP=${ENABLE_CONTROL_PLANE_IAP}, skip_wizard=${BOOTSTRAP_SKIP_WIZARD}, break_glass=${ALLOW_BOOTSTRAP_RECOVERY})"
echo " Seed Mode  : ${SEED_MODE} (bootstrap=${BOOTSTRAP_CONFIG_FILE})"
if [[ "${ALLOW_BOOTSTRAP_RECOVERY}" == "true" ]]; then
  echo " [WARN]     : ALLOW_BOOTSTRAP_RECOVERY=true is active (reveals /login?breakglass=1 for org_admin recovery). Disable after IdP recovery."
fi
echo " Sizing     : ${SIZING} (PG=${PG_AVAILABILITY_TYPE}/${PG_TIER}, Redis=${REDIS_TIER}/${REDIS_MEMORY_SIZE_GB}GiB)"
echo " OIDC Guard : ${OIDC_ENFORCE}"
echo " Models Mode: maas_only=${MODEL_GARDEN_MAAS_ONLY}, management_iam=${ENABLE_MODEL_GARDEN_MANAGEMENT}"
echo " Test VM    : ${ENABLE_TEST_VM}"
if [[ "${ENABLE_CONTROL_PLANE_IAP}" == "true" ]]; then
  echo " IAP Members: ${IAP_MEMBERS_HCL}"
elif [[ "${AUTH_MODE}" == "local_pilot" || "${AUTH_MODE}" == "self_serve" ]]; then
  echo " Domains    : ${ALLOWED_DOMAINS_HCL} (require_invite_code=${SELF_SERVE_REQUIRE_INVITE_CODE})"
elif [[ "${AUTH_MODE}" == "oidc_sso" ]]; then
  echo " OIDC Issuer: ${OIDC_ISSUER_URL} (provider=${IDP_PROVIDER})"
fi
if [[ "${AUTH_MODE}" == "gcp_identity" || -n "${GCP_DIRECTORY_CUSTOMER_ID}" ]]; then
  echo " Directory  : ${GCP_DIRECTORY_CUSTOMER_ID:-<unset; pass --gcp-customer-id C0xxxxxxx or set in Setup Wizard Step 1>}"
fi
echo "================================================================================"
echo ""

TOTAL_STEPS=6
if [[ "${ENABLE_TEST_VM}" == "true" ]]; then
  TOTAL_STEPS=7
fi

# ------------------------------------------------------------------------------
# Step 1: Prepare GCP Project & Billing Link
# ------------------------------------------------------------------------------
echo "==> [Step 1/${TOTAL_STEPS}] Preparing GCP project '${PROJECT_ID}' and verifying billing..."
if [[ "${CREATE_PROJECT}" == "true" ]]; then
  if gcloud projects describe "${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    echo "  Project '${PROJECT_ID}' already exists; reusing it."
  else
    CREATE_ARGS=("--name=Antigravity Budget Gateway (${ENV_NAME})" "--quiet")
    if [[ -n "${FOLDER_ID}" ]]; then
      CREATE_ARGS+=("--folder=${FOLDER_ID}")
      echo "  Folder ID       : ${FOLDER_ID}"
    else
      ORG_ID="${ORG_ID:-$(gcloud organizations list --limit=1 --format='value(ID)' --quiet | head -n1 || true)}"
      if [[ -n "${ORG_ID}" ]]; then
        CREATE_ARGS+=("--organization=${ORG_ID}")
        echo "  Organization ID : ${ORG_ID}"
      else
        echo "  [INFO] No GCP Organization discovered; creating standalone project."
      fi
    fi
    gcloud projects create "${PROJECT_ID}" "${CREATE_ARGS[@]}"
  fi

  BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" --format='value(billingEnabled)' --quiet 2>/dev/null || true)"
  BILLING_ENABLED_LC="$(printf '%s' "${BILLING_ENABLED}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${BILLING_ENABLED_LC}" != "true" ]]; then
    BILLING_RAW="${BILLING_ACCOUNT_ID:-$(gcloud billing accounts list --filter='open=true' --limit=1 --format='value(name)' --quiet | head -n1 || true)}"
    BILLING_ACCOUNT_ID="${BILLING_RAW#billingAccounts/}"
    [[ -n "${BILLING_ACCOUNT_ID}" ]] || { echo "ERROR: Could not auto-discover an open Billing Account. Set BILLING_ACCOUNT_ID env var." >&2; exit 1; }
    echo "  Billing Account : ${BILLING_ACCOUNT_ID}"
    gcloud billing projects link "${PROJECT_ID}" \
      --billing-account="${BILLING_ACCOUNT_ID}" \
      --quiet
  else
    echo "  [OK] Billing is already enabled on '${PROJECT_ID}'."
  fi
else
  gcloud projects describe "${PROJECT_ID}" --quiet >/dev/null
  BILLING_ENABLED="$(gcloud billing projects describe "${PROJECT_ID}" --format='value(billingEnabled)' --quiet 2>/dev/null || true)"
  BILLING_ENABLED_LC="$(printf '%s' "${BILLING_ENABLED}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${BILLING_ENABLED_LC}" != "true" ]]; then
    BILLING_RAW="${BILLING_ACCOUNT_ID:-$(gcloud billing accounts list --filter='open=true' --limit=1 --format='value(name)' --quiet | head -n1 || true)}"
    BILLING_ACCOUNT_ID="${BILLING_RAW#billingAccounts/}"
    [[ -n "${BILLING_ACCOUNT_ID}" ]] || { echo "ERROR: Project '${PROJECT_ID}' has no billing linked and no open billing account was found." >&2; exit 1; }
    echo "  Linking open Billing Account ${BILLING_ACCOUNT_ID} to '${PROJECT_ID}'..."
    gcloud billing projects link "${PROJECT_ID}" \
      --billing-account="${BILLING_ACCOUNT_ID}" \
      --quiet
  else
    echo "  [OK] Existing project '${PROJECT_ID}' verified with active billing."
  fi
fi

PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)' --quiet)"
# Export process-scoped project context without mutating global operator gcloud/ADC config (OPS-22).
export CLOUDSDK_CORE_PROJECT="${PROJECT_ID}"
export GOOGLE_CLOUD_QUOTA_PROJECT="${PROJECT_ID}"
echo ""

# ------------------------------------------------------------------------------
# Step 2: Merge DATA_READ & DATA_WRITE Audit Logs for aiplatform.googleapis.com
# ------------------------------------------------------------------------------
echo "==> [Step 2/${TOTAL_STEPS}] Enabling DATA_READ & DATA_WRITE audit logs for aiplatform.googleapis.com..."
gcloud services enable cloudresourcemanager.googleapis.com --project="${PROJECT_ID}" --quiet
IAM_POLICY_IN="${TMP_DIR}/iam_policy_in.json"
IAM_POLICY_OUT="${TMP_DIR}/iam_policy_out.json"
gcloud projects get-iam-policy "${PROJECT_ID}" --format=json --quiet >"${IAM_POLICY_IN}"

AUDIT_STATUS="$(python3 - "${IAM_POLICY_IN}" "${IAM_POLICY_OUT}" <<'PYEOF'
import json
import sys

src_path, dst_path = sys.argv[1], sys.argv[2]
with open(src_path, "r", encoding="utf-8") as fh:
    policy = json.load(fh)

audit_configs = policy.setdefault("auditConfigs", [])
target = next(
    (entry for entry in audit_configs if isinstance(entry, dict) and entry.get("service") == "aiplatform.googleapis.com"),
    None,
)
if target is None:
    target = {"service": "aiplatform.googleapis.com", "auditLogConfigs": []}
    audit_configs.append(target)

log_configs = target.setdefault("auditLogConfigs", [])
existing_types = {cfg.get("logType") for cfg in log_configs if isinstance(cfg, dict)}

changed = False
for log_type in ("DATA_READ", "DATA_WRITE"):
    if log_type not in existing_types:
        log_configs.append({"logType": log_type})
        changed = True

with open(dst_path, "w", encoding="utf-8") as fh:
    json.dump(policy, fh, indent=2)

print("CHANGED" if changed else "UNCHANGED")
PYEOF
)"

if [[ "${AUDIT_STATUS}" == "CHANGED" ]]; then
  gcloud projects set-iam-policy "${PROJECT_ID}" "${IAM_POLICY_OUT}" --quiet >/dev/null
  echo "  [OK] Merged DATA_READ + DATA_WRITE audit configs for aiplatform.googleapis.com (existing bindings preserved)."
else
  echo "  [OK] DATA_READ + DATA_WRITE audit configs for aiplatform.googleapis.com already enabled."
fi
echo ""

# ------------------------------------------------------------------------------
# Step 3: Bootstrap GCP APIs, Artifact Registry, Model Armor & Secrets
# ------------------------------------------------------------------------------
echo "==> [Step 3/${TOTAL_STEPS}] Bootstrapping APIs, Artifact Registry (${REGION}), Model Armor (${MODEL_ARMOR_LOCATION}) & Secrets..."
if [[ -z "${SECRET_REPLICATION_POLICY}" && -z "${SECRET_REPLICATION_LOCATIONS}" ]]; then
  if gcloud secrets describe "agy-pg-password-${ENV_NAME}" \
    --project="${PROJECT_ID}" --format='json(replication)' 2>/dev/null | grep -q '"automatic"'; then
    SECRET_REPLICATION_POLICY="automatic"
    echo "  [INFO] Detected existing automatic-replicated secret agy-pg-password-${ENV_NAME}; setting secret_replication_locations = [] to avoid immutable secret replacement."
  fi
fi
GCP_PROJECT_ID="${PROJECT_ID}" \
GCP_REGION="${REGION}" \
MODEL_ARMOR_LOCATION="${MODEL_ARMOR_LOCATION}" \
ENV_NAME="${ENV_NAME}" \
AUTH_MODE="${AUTH_MODE}" \
OIDC_CLIENT_ID="${OIDC_CLIENT_ID}" \
AR_REPO="${AR_REPO}" \
MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID}" \
LITELLM_BASE_IMAGE="${LITELLM_BASE_IMAGE}" \
SECRET_REPLICATION_POLICY="${SECRET_REPLICATION_POLICY:-user-managed}" \
SECRET_REPLICATION_LOCATIONS="${SECRET_REPLICATION_LOCATIONS}" \
SECRET_CMEK_KEY_ID="${SECRET_CMEK_KEY_ID}" \
OIDC_CLIENT_SECRET_INITIAL="${OIDC_CLIENT_SECRET_INITIAL:-}" \
  bash "${REPO_ROOT}/infra/scripts/bootstrap_gcp.sh"
echo ""

# ------------------------------------------------------------------------------
# Step 4: Remote Cloud Build for Gateway, Control Plane & Evaluation Runner (Zero Local Docker)
# ------------------------------------------------------------------------------
GIT_SHA="$(git -C "${REPO_ROOT}" rev-parse --short=12 HEAD 2>/dev/null || echo "nogit")"
IMAGE_TAG="${IMAGE_TAG:-${ENV_NAME}-${GIT_SHA}}"
if [[ ! "${IMAGE_TAG}" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "ERROR: Invalid IMAGE_TAG '${IMAGE_TAG}'." >&2
  exit 1
fi
GW_IMAGE_TAGGED="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-litellm-gateway:${IMAGE_TAG}"
CP_IMAGE_TAGGED="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-control-plane:${IMAGE_TAG}"
EVAL_IMAGE_TAGGED="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/agy-eval-runner:${IMAGE_TAG}"
EVAL_IMAGE=""

if [[ "${SKIP_BUILD}" == "true" ]]; then
  echo "==> [Step 4/${TOTAL_STEPS}] Skipping Cloud Build (--skip-build); resolving existing Artifact Registry digests..."
  GW_IMAGE="$(gcloud artifacts docker images describe "${GW_IMAGE_TAGGED}" \
    --project="${PROJECT_ID}" \
    --format='value(image_summary.fully_qualified_digest)' \
    --quiet)"
  if [[ -z "${GW_IMAGE}" || "${GW_IMAGE}" != *"@sha256:"* ]]; then
    echo "ERROR: Could not resolve existing Artifact Registry digest for '${GW_IMAGE_TAGGED}'. Re-run without --skip-build." >&2
    exit 1
  fi
  echo "  [OK] Reusing immutable Gateway image: ${GW_IMAGE}"

  CP_IMAGE="$(gcloud artifacts docker images describe "${CP_IMAGE_TAGGED}" \
    --project="${PROJECT_ID}" \
    --format='value(image_summary.fully_qualified_digest)' \
    --quiet)"
  if [[ -z "${CP_IMAGE}" || "${CP_IMAGE}" != *"@sha256:"* ]]; then
    echo "ERROR: Could not resolve existing Artifact Registry digest for '${CP_IMAGE_TAGGED}'. Re-run without --skip-build." >&2
    exit 1
  fi
  echo "  [OK] Reusing immutable Control Plane image: ${CP_IMAGE}"

  if [[ "${ENABLE_EVAL_RUNNER}" == "true" ]]; then
    # Installs from before the evaluation runner have no image yet. They deploy without it.
    EVAL_IMAGE_ERR="${TMP_DIR}/eval_image.err"
    EVAL_IMAGE="$(gcloud artifacts docker images describe "${EVAL_IMAGE_TAGGED}" \
      --project="${PROJECT_ID}" \
      --format='value(image_summary.fully_qualified_digest)' \
      --quiet 2>"${EVAL_IMAGE_ERR}" || true)"
    if [[ "${EVAL_IMAGE}" == *"@sha256:"* ]]; then
      echo "  [OK] Reusing immutable evaluation runner image: ${EVAL_IMAGE}"
    elif grep -qiE "not[ _]found" "${EVAL_IMAGE_ERR}"; then
      EVAL_IMAGE=""
      echo "  [WARN] No evaluation runner image yet, so model evaluations cannot be started. Run once without --skip-build to add it." >&2
    else
      cat "${EVAL_IMAGE_ERR}" >&2
      echo "ERROR: Could not look up '${EVAL_IMAGE_TAGGED}'. Try again, or use --skip-eval-runner to deploy without it." >&2
      exit 1
    fi
  fi
  echo ""
else
  echo "==> [Step 4/${TOTAL_STEPS}] Building & pushing container images remotely via Cloud Build (${REGION})..."
  CB_SA_ID="agy-cloudbuild-sa-${ENV_NAME}"
  CB_SA_EMAIL="${CB_SA_ID}@${PROJECT_ID}.iam.gserviceaccount.com"
  CB_SA_RESOURCE="projects/${PROJECT_ID}/serviceAccounts/${CB_SA_EMAIL}"
  CB_SA_CREATED="false"

  if ! gcloud iam service-accounts describe "${CB_SA_EMAIL}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    gcloud iam service-accounts create "${CB_SA_ID}" \
      --display-name="Antigravity Cloud Build Builder (${ENV_NAME})" \
      --project="${PROJECT_ID}" \
      --quiet
    CB_SA_CREATED="true"
    echo "  [OK] Created dedicated least-privilege Cloud Build SA: ${CB_SA_EMAIL}"
  else
    echo "  [OK] Reusing dedicated Cloud Build SA: ${CB_SA_EMAIL}"
  fi

  # Dedicated private Cloud Build source staging bucket (scoped per env; avoids project-wide storage.objectUser, OPS-07).
  CB_STAGING_BUCKET="${CB_STAGING_BUCKET:-${PROJECT_ID}-agy-cb-staging-${ENV_NAME}}"
  if ! gcloud storage buckets describe "gs://${CB_STAGING_BUCKET}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    gcloud storage buckets create "gs://${CB_STAGING_BUCKET}" \
      --project="${PROJECT_ID}" \
      --location="${REGION}" \
      --uniform-bucket-level-access \
      --public-access-prevention \
      --quiet
    echo "  [OK] Created dedicated Cloud Build staging bucket: gs://${CB_STAGING_BUCKET}"
  fi

  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${CB_SA_EMAIL}" \
    --role="roles/logging.logWriter" \
    --condition=None \
    --quiet >/dev/null

  gcloud storage buckets add-iam-policy-binding "gs://${CB_STAGING_BUCKET}" \
    --member="serviceAccount:${CB_SA_EMAIL}" \
    --role="roles/storage.objectUser" \
    --project="${PROJECT_ID}" \
    --quiet >/dev/null

  gcloud artifacts repositories add-iam-policy-binding "${AR_REPO}" \
    --location="${REGION}" \
    --member="serviceAccount:${CB_SA_EMAIL}" \
    --role="roles/artifactregistry.writer" \
    --project="${PROJECT_ID}" \
    --quiet >/dev/null

  if [[ "${CB_SA_CREATED}" == "true" ]]; then
    echo "  Waiting 30s for newly created Cloud Build SA IAM propagation..."
    sleep 30
  fi

  submit_cloud_build() {
    local max_attempts=4
    local attempt=1
    local out_file="${TMP_DIR}/cloudbuild_submit.out"
    while true; do
      if gcloud builds submit "$@" 2>&1 | tee "${out_file}"; then
        return 0
      fi
      if [[ "${attempt}" -lt "${max_attempts}" ]] && grep -qE "Error 403:|PERMISSION_DENIED|does not have storage\.objects\.get" "${out_file}"; then
        echo "  [WARN] Cloud Build submit hit transient IAM propagation 403 (attempt ${attempt}/${max_attempts}); waiting 20s before retry..." >&2
        sleep 20
        attempt=$((attempt + 1))
        continue
      fi
      return 1
    done
  }

  GW_CLOUDBUILD_YAML="${TMP_DIR}/cloudbuild.gw.yaml"
  cat <<EOF >"${GW_CLOUDBUILD_YAML}"
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "--build-arg"
      - "LITELLM_IMAGE=${LITELLM_BASE_IMAGE}"
      - "-t"
      - "${GW_IMAGE_TAGGED}"
      - "."
images:
  - "${GW_IMAGE_TAGGED}"
options:
  logging: CLOUD_LOGGING_ONLY
EOF

  CB_IGNORE_FILE="${TMP_DIR}/cloudbuild.gcloudignore"
  cat <<'EOF' >"${CB_IGNORE_FILE}"
.git/
node_modules/
apps/*/node_modules/
packages/*/node_modules/
.pnpm-store/
.data/
**/dist/
**/__pycache__/
.pytest_cache/
tests/
.env
.env.*
!.env.example
certs/
*.pem
*.key
*.p12
*.pfx
*.srl
infra/terraform/.terraform/
infra/terraform/*.tfstate*
infra/terraform/terraform.tfstate.d/
infra/terraform/backend.tf
*.tfvars
*.tfvars.json
!*.tfvars.example
environments/*
!environments/example.env
eval-runner/
*.log
EOF

  CB_IGNORE_FILE_EVAL="${TMP_DIR}/cloudbuild.eval.gcloudignore"
  grep -vx 'eval-runner/' "${CB_IGNORE_FILE}" >"${CB_IGNORE_FILE_EVAL}"

  echo "  Building LiteLLM Gateway image (${GW_IMAGE_TAGGED}, base=${LITELLM_BASE_IMAGE})..."
  submit_cloud_build "${REPO_ROOT}/gateway" \
    --region="${REGION}" \
    --service-account="${CB_SA_RESOURCE}" \
    --gcs-source-staging-dir="gs://${CB_STAGING_BUCKET}/source" \
    --config="${GW_CLOUDBUILD_YAML}" \
    --ignore-file="${CB_IGNORE_FILE}" \
    --project="${PROJECT_ID}" \
    --quiet

  GW_IMAGE="$(gcloud artifacts docker images describe "${GW_IMAGE_TAGGED}" \
    --project="${PROJECT_ID}" \
    --format='value(image_summary.fully_qualified_digest)' \
    --quiet)"
  if [[ -z "${GW_IMAGE}" || "${GW_IMAGE}" != *"@sha256:"* ]]; then
    echo "ERROR: Could not resolve immutable Artifact Registry digest for '${GW_IMAGE_TAGGED}'." >&2
    exit 1
  fi
  echo "  [OK] Resolved immutable Gateway image: ${GW_IMAGE}"

  # Derive PINNED_BROKER_HOSTS from configured gateway/control-plane URLs (and overrides.tfvars
  # or deterministic Cloud Run v2 hostnames when custom URLs are not explicitly provided) so
  # downloaded agy-connect binaries pin the customer's official broker hosts at compile time.
  RESOLVED_PINNED_BROKER_HOSTS="$(python3 - \
    "${PINNED_BROKER_HOSTS}" \
    "${GATEWAY_PUBLIC_URL}" \
    "${CONTROL_PLANE_PUBLIC_URL}" \
    "${MODE}" \
    "${ENV_NAME}" \
    "${PROJECT_NUMBER}" \
    "${REGION}" \
    "${REPO_ROOT}/environments/${ENV_NAME}/overrides.tfvars" <<'PYEOF'
import os
import re
import sys
from urllib.parse import urlparse

explicit_csv, gw_url, cp_url, mode, env_name, proj_num, region, overrides_path = sys.argv[1:9]
host_re = re.compile(r"^[A-Za-z0-9.*_-]+$")

hosts = []
seen = set()

def add_host(raw):
    h = (raw or "").strip().lower()
    if not h:
        return
    if "://" in h:
        parsed = urlparse(h)
        h = (parsed.hostname or "").strip().lower()
    else:
        h = h.split("/", 1)[0].split(":", 1)[0].strip().lower()
    if h and host_re.match(h) and h not in seen:
        seen.add(h)
        hosts.append(h)

if explicit_csv.strip():
    for entry in explicit_csv.split(","):
        add_host(entry)
else:
    add_host(gw_url)
    add_host(cp_url)
    if os.path.isfile(overrides_path):
        try:
            content = open(overrides_path, "r", encoding="utf-8").read()
            for var_name in ("gateway_public_url", "control_plane_public_url", "mtls_gateway_domain"):
                m = re.search(rf'^\s*{var_name}\s*=\s*"([^"]+)"', content, re.MULTILINE)
                if m:
                    add_host(m.group(1))
        except Exception:
            pass
    if mode == "multi_device" and proj_num:
        if not gw_url.strip():
            add_host(f"agy-litellm-gateway-{env_name}-{proj_num}.{region}.run.app")
        if not cp_url.strip():
            add_host(f"agy-control-plane-{env_name}-{proj_num}.{region}.run.app")

print(",".join(hosts))
PYEOF
  )"

  CP_CLOUDBUILD_YAML="${TMP_DIR}/cloudbuild.cp.yaml"
  {
    cat <<EOF
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "-f"
      - "apps/api/Dockerfile"
EOF
    if [[ -n "${RESOLVED_PINNED_BROKER_HOSTS}" ]]; then
      cat <<EOF
      - "--build-arg"
      - "PINNED_BROKER_HOSTS=${RESOLVED_PINNED_BROKER_HOSTS}"
EOF
    fi
    cat <<EOF
      - "-t"
      - "${CP_IMAGE_TAGGED}"
      - "."
images:
  - "${CP_IMAGE_TAGGED}"
options:
  logging: CLOUD_LOGGING_ONLY
EOF
  } >"${CP_CLOUDBUILD_YAML}"

  echo "  Building Control Plane image (${CP_IMAGE_TAGGED}, PinnedBrokerHosts=${RESOLVED_PINNED_BROKER_HOSTS:-<unpinned>})..."
  submit_cloud_build "${REPO_ROOT}" \
    --region="${REGION}" \
    --service-account="${CB_SA_RESOURCE}" \
    --gcs-source-staging-dir="gs://${CB_STAGING_BUCKET}/source" \
    --config="${CP_CLOUDBUILD_YAML}" \
    --ignore-file="${CB_IGNORE_FILE}" \
    --project="${PROJECT_ID}" \
    --quiet

  CP_IMAGE="$(gcloud artifacts docker images describe "${CP_IMAGE_TAGGED}" \
    --project="${PROJECT_ID}" \
    --format='value(image_summary.fully_qualified_digest)' \
    --quiet)"
  if [[ -z "${CP_IMAGE}" || "${CP_IMAGE}" != *"@sha256:"* ]]; then
    echo "ERROR: Could not resolve immutable Artifact Registry digest for '${CP_IMAGE_TAGGED}'." >&2
    exit 1
  fi
  echo "  [OK] Resolved immutable Control Plane image: ${CP_IMAGE}"

  if [[ "${ENABLE_EVAL_RUNNER}" == "true" ]]; then
    EVAL_CLOUDBUILD_YAML="${TMP_DIR}/cloudbuild.eval.yaml"
    cat <<EOF >"${EVAL_CLOUDBUILD_YAML}"
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "--build-arg"
      - "AGY_VERSION=${EVAL_AGY_VERSION}"
      - "-t"
      - "${EVAL_IMAGE_TAGGED}"
      - "."
images:
  - "${EVAL_IMAGE_TAGGED}"
options:
  logging: CLOUD_LOGGING_ONLY
EOF

    echo "  Building evaluation runner image (${EVAL_IMAGE_TAGGED}, agy=${EVAL_AGY_VERSION:-newest})..."
    if ! submit_cloud_build "${REPO_ROOT}/eval-runner" \
      --region="${REGION}" \
      --service-account="${CB_SA_RESOURCE}" \
      --gcs-source-staging-dir="gs://${CB_STAGING_BUCKET}/source" \
      --config="${EVAL_CLOUDBUILD_YAML}" \
      --ignore-file="${CB_IGNORE_FILE_EVAL}" \
      --project="${PROJECT_ID}" \
      --quiet; then
      echo "ERROR: The evaluation runner image did not build. Use --skip-eval-runner to deploy without it." >&2
      exit 1
    fi

    EVAL_IMAGE="$(gcloud artifacts docker images describe "${EVAL_IMAGE_TAGGED}" \
      --project="${PROJECT_ID}" \
      --format='value(image_summary.fully_qualified_digest)' \
      --quiet)"
    if [[ -z "${EVAL_IMAGE}" || "${EVAL_IMAGE}" != *"@sha256:"* ]]; then
      echo "ERROR: Could not resolve immutable Artifact Registry digest for '${EVAL_IMAGE_TAGGED}'." >&2
      exit 1
    fi
    echo "  [OK] Resolved immutable evaluation runner image: ${EVAL_IMAGE}"
  fi
  echo ""
fi

# ------------------------------------------------------------------------------
# Step 5: Per-Env Generated Vars, State Isolation & Pre-Seeded Imports
# ------------------------------------------------------------------------------
ENV_DIR="${REPO_ROOT}/environments/${ENV_NAME}"
mkdir -p "${ENV_DIR}"
chmod 0700 "${ENV_DIR}"
GENERATED_TFVARS="${ENV_DIR}/generated.auto.tfvars"
OVERRIDES_TFVARS="${ENV_DIR}/overrides.tfvars"

echo "==> [Step 5/${TOTAL_STEPS}] Generating environments/${ENV_NAME}/generated.auto.tfvars, isolating state & importing pre-seeded resources..."
unset GOOGLE_OAUTH_ACCESS_TOKEN || true

# Write generated.auto.tfvars using Python JSON-to-HCL escaping under umask 077 so
# quotes, backslashes, and `${` / `%{` sequences cannot break or inject HCL (OPS-22).
(
  umask 077
  PROJECT_ID="${PROJECT_ID}" \
  REGION="${REGION}" \
  ENV_NAME="${ENV_NAME}" \
  SIZING="${SIZING}" \
  MODE="${MODE}" \
  AUTH_MODE="${AUTH_MODE}" \
  SEED_MODE="${SEED_MODE}" \
  BOOTSTRAP_CONFIG_FILE="${BOOTSTRAP_CONFIG_FILE}" \
  BOOTSTRAP_SKIP_WIZARD="${BOOTSTRAP_SKIP_WIZARD}" \
  ALLOW_BOOTSTRAP_RECOVERY="${ALLOW_BOOTSTRAP_RECOVERY}" \
  ENABLE_CONSOLE_SOC_AUDIT_VIEWER="${ENABLE_CONSOLE_SOC_AUDIT_VIEWER}" \
  ENABLE_MODEL_GARDEN_MANAGEMENT="${ENABLE_MODEL_GARDEN_MANAGEMENT}" \
  MODEL_GARDEN_MAAS_ONLY="${MODEL_GARDEN_MAAS_ONLY}" \
  BQ_BILLING_EXPORT_TABLE="${BQ_BILLING_EXPORT_TABLE}" \
  BQ_FINOPS_DATASET_ID="${BQ_FINOPS_DATASET_ID}" \
  BQ_SOC_AUDIT_DATASET_ID="${BQ_SOC_AUDIT_DATASET_ID}" \
  ALLOWED_DOMAINS_HCL="${ALLOWED_DOMAINS_HCL}" \
  SELF_SERVE_REQUIRE_INVITE_CODE="${SELF_SERVE_REQUIRE_INVITE_CODE}" \
  ENABLE_INTERNAL_ALB="${ENABLE_INTERNAL_ALB}" \
  ENABLE_EXTERNAL_ALB="${ENABLE_EXTERNAL_ALB}" \
  EXTERNAL_GATEWAY_DOMAIN="${EXTERNAL_GATEWAY_DOMAIN}" \
  EXTERNAL_CONTROL_PLANE_DOMAIN="${EXTERNAL_CONTROL_PLANE_DOMAIN}" \
  ENABLE_CONTROL_PLANE_IAP="${ENABLE_CONTROL_PLANE_IAP}" \
  IAP_MEMBERS_HCL="${IAP_MEMBERS_HCL}" \
  GW_IMAGE="${GW_IMAGE}" \
  CP_IMAGE="${CP_IMAGE}" \
  EVAL_IMAGE="${EVAL_IMAGE}" \
  GATEWAY_PUBLIC_URL="${GATEWAY_PUBLIC_URL}" \
  CONTROL_PLANE_PUBLIC_URL="${CONTROL_PLANE_PUBLIC_URL}" \
  INTERNAL_DNS_DOMAIN="${INTERNAL_DNS_DOMAIN}" \
  CLIENT_RELEASE_BASE_URL="${CLIENT_RELEASE_BASE_URL}" \
  MODEL_ARMOR_LOCATION="${MODEL_ARMOR_LOCATION}" \
  MODEL_ARMOR_TEMPLATE_ID="${MODEL_ARMOR_TEMPLATE_ID}" \
  PROMPT_AUDIT_RETENTION_DAYS="${PROMPT_AUDIT_RETENTION_DAYS}" \
  BQ_DELETION_PROTECTION="${BQ_DELETION_PROTECTION}" \
  FINOPS_VIEWER_GROUP_EMAIL="${FINOPS_VIEWER_GROUP_EMAIL}" \
  SOC_AUDIT_GROUP_EMAIL="${SOC_AUDIT_GROUP_EMAIL}" \
  ADMIN_USER_EMAIL="${ADMIN_USER_EMAIL}" \
  ALERT_NOTIFICATION_EMAIL="${ALERT_NOTIFICATION_EMAIL}" \
  ENABLE_MONITORING_ALERTS="${ENABLE_MONITORING_ALERTS}" \
  IDP_PROVIDER="${IDP_PROVIDER}" \
  GCP_DIRECTORY_CUSTOMER_ID="${GCP_DIRECTORY_CUSTOMER_ID}" \
  OIDC_ISSUER_URL="${OIDC_ISSUER_URL}" \
  OIDC_CLIENT_ID="${OIDC_CLIENT_ID}" \
  IDP_CLIENT_SECRET_IDS_HCL="${IDP_CLIENT_SECRET_IDS_HCL}" \
  OIDC_ENFORCE="${OIDC_ENFORCE}" \
  OIDC_SERVICE_ACCOUNT_ROLES="${OIDC_SERVICE_ACCOUNT_ROLES}" \
  SMTP_HOST="${SMTP_HOST}" \
  SMTP_PORT="${SMTP_PORT}" \
  SMTP_USER="${SMTP_USER}" \
  SMTP_FROM="${SMTP_FROM}" \
  SMTP_PASSWORD_SECRET_ID="${SMTP_PASSWORD_SECRET_ID}" \
  ALERT_EMAIL_WEBHOOK_URL_SECRET_ID="${ALERT_EMAIL_WEBHOOK_URL_SECRET_ID}" \
  ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID="${ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID}" \
  ENABLE_SCIM_RELAY="${ENABLE_SCIM_RELAY}" \
  PG_AVAILABILITY_TYPE="${PG_AVAILABILITY_TYPE}" \
  PG_TIER="${PG_TIER}" \
  PG_DELETION_PROTECTION="${PG_DELETION_PROTECTION}" \
  CLOUD_RUN_DELETION_PROTECTION="${CLOUD_RUN_DELETION_PROTECTION}" \
  CLOUD_SQL_MAX_CONNECTIONS="${CLOUD_SQL_MAX_CONNECTIONS}" \
  REDIS_TIER="${REDIS_TIER}" \
  REDIS_MEMORY_SIZE_GB="${REDIS_MEMORY_SIZE_GB}" \
  REDIS_ENABLE_RDB_PERSISTENCE="${REDIS_ENABLE_RDB_PERSISTENCE}" \
  GATEWAY_MIN_INSTANCES="${GATEWAY_MIN_INSTANCES}" \
  CONTROL_PLANE_MIN_INSTANCES="${CONTROL_PLANE_MIN_INSTANCES}" \
  GATEWAY_OTEL_TRACES_SAMPLER="${GATEWAY_OTEL_TRACES_SAMPLER}" \
  GATEWAY_OTEL_TRACES_SAMPLER_ARG="${GATEWAY_OTEL_TRACES_SAMPLER_ARG}" \
  ENABLE_LITELLM_PRISMA_MIGRATE_JOB="${ENABLE_LITELLM_PRISMA_MIGRATE_JOB}" \
  VERTEX_DEFAULT_LOCATION="${VERTEX_DEFAULT_LOCATION}" \
  SECRET_REPLICATION_POLICY="${SECRET_REPLICATION_POLICY}" \
  SECRET_REPLICATION_LOCATIONS="${SECRET_REPLICATION_LOCATIONS}" \
  SECRET_CMEK_KEY_ID="${SECRET_CMEK_KEY_ID}" \
  INTERNAL_ALB_SSL_CERT_ID="${INTERNAL_ALB_SSL_CERT_ID}" \
  CREATE_SELF_SIGNED_CERT="${CREATE_SELF_SIGNED_CERT}" \
  ALLOW_STATEFUL_SELF_SIGNED_CA="${ALLOW_STATEFUL_SELF_SIGNED_CA}" \
  ENABLE_BOOTSTRAP_RESET_JOB="${ENABLE_BOOTSTRAP_RESET_JOB}" \
  ENABLE_TEST_VM="${ENABLE_TEST_VM}" \
  ZONE="${ZONE}" \
  CLIENT_EXTENSION_PUBLISHER_ID="${CLIENT_EXTENSION_PUBLISHER_ID}" \
  TRUSTED_PROXY_HOPS="${TRUSTED_PROXY_HOPS}" \
  GATEWAY_MAX_CONCURRENCY="${GATEWAY_MAX_CONCURRENCY}" \
  LITELLM_WORKERS="${LITELLM_WORKERS}" \
  BQ_FINOPS_RETENTION_DAYS="${BQ_FINOPS_RETENTION_DAYS}" \
  python3 - "${GENERATED_TFVARS}" <<'PYEOF'
import json
import os
import sys

out_path = sys.argv[1]

def hcl_str(val: str) -> str:
    escaped = val.replace("${", "$${").replace("%{", "%%{")
    return json.dumps(escaped)

def hcl_bool(name: str) -> str:
    return "true" if os.environ.get(name, "").strip().lower() == "true" else "false"

def hcl_int(name: str) -> str:
    return str(int(os.environ[name].strip()))

def hcl_list_from_json(name: str) -> str:
    items = json.loads(os.environ[name])
    return "[" + ", ".join(hcl_str(str(x)) for x in items) + "]"

env = os.environ
lines = [
    f"# Generated by infra/scripts/deploy.sh (env={env['ENV_NAME']}, mode={env['MODE']}, sizing={env['SIZING']}, region={env['REGION']})",
    "# Do NOT edit manually; place persistent custom overrides (mTLS, VPC CIDR, monitoring alerts,",
    f"# oidc_service_account_roles, etc.) in environments/{env['ENV_NAME']}/overrides.tfvars.",
    f"project_id         = {hcl_str(env['PROJECT_ID'])}",
    f"region             = {hcl_str(env['REGION'])}",
    f"environment        = {hcl_str(env['ENV_NAME'])}",
    f"deployment_profile = {hcl_str(env['SIZING'])}",
    "",
    "# Deployment access & auth profile",
    f"access_mode                     = {hcl_str(env['MODE'])}",
    f"auth_mode                       = {hcl_str(env['AUTH_MODE'])}",
    f"seed_mode                       = {hcl_str(env['SEED_MODE'])}",
    f"bootstrap_config_file           = {hcl_str(env['BOOTSTRAP_CONFIG_FILE'])}",
    f"bootstrap_skip_wizard           = {hcl_bool('BOOTSTRAP_SKIP_WIZARD')}",
    f"allow_bootstrap_recovery        = {hcl_bool('ALLOW_BOOTSTRAP_RECOVERY')}",
    f"enable_console_soc_audit_viewer = {hcl_bool('ENABLE_CONSOLE_SOC_AUDIT_VIEWER')}",
    f"enable_model_garden_management  = {hcl_bool('ENABLE_MODEL_GARDEN_MANAGEMENT')}",
    f"model_garden_maas_only          = {hcl_bool('MODEL_GARDEN_MAAS_ONLY')}",
    f"bq_billing_export_table         = {hcl_str(env['BQ_BILLING_EXPORT_TABLE'])}",
    f"bq_finops_dataset_id            = {hcl_str(env['BQ_FINOPS_DATASET_ID'])}",
    f"bq_soc_audit_dataset_id         = {hcl_str(env['BQ_SOC_AUDIT_DATASET_ID'])}",
    f"self_serve_allowed_domains      = {hcl_list_from_json('ALLOWED_DOMAINS_HCL')}",
    f"self_serve_require_invite_code  = {hcl_bool('SELF_SERVE_REQUIRE_INVITE_CODE')}",
    f"enable_internal_alb             = {hcl_bool('ENABLE_INTERNAL_ALB')}",
    f"enable_external_alb             = {hcl_bool('ENABLE_EXTERNAL_ALB')}",
    f"external_gateway_domain         = {hcl_str(env['EXTERNAL_GATEWAY_DOMAIN'])}",
    f"external_control_plane_domain   = {hcl_str(env['EXTERNAL_CONTROL_PLANE_DOMAIN'])}",
    f"enable_control_plane_iap        = {hcl_bool('ENABLE_CONTROL_PLANE_IAP')}",
    f"iap_access_members              = {hcl_list_from_json('IAP_MEMBERS_HCL')}",
    "",
    f"gateway_image       = {hcl_str(env['GW_IMAGE'])}",
    f"control_plane_image = {hcl_str(env['CP_IMAGE'])}",
    f"eval_runner_image   = {hcl_str(env['EVAL_IMAGE'])}",
    "",
    f"gateway_public_url       = {hcl_str(env['GATEWAY_PUBLIC_URL'])}",
    f"control_plane_public_url = {hcl_str(env['CONTROL_PLANE_PUBLIC_URL'])}",
    f"internal_dns_domain      = {hcl_str(env['INTERNAL_DNS_DOMAIN'])}",
    f"client_release_base_url  = {hcl_str(env['CLIENT_RELEASE_BASE_URL'])}",
    "",
    f"model_armor_location        = {hcl_str(env['MODEL_ARMOR_LOCATION'])}",
    f"model_armor_template_id     = {hcl_str(env['MODEL_ARMOR_TEMPLATE_ID'])}",
    f"vertex_default_location     = {hcl_str(env['VERTEX_DEFAULT_LOCATION'])}",
    f"secret_cmek_key_id          = {hcl_str(env['SECRET_CMEK_KEY_ID'])}",
    f"prompt_audit_retention_days = {hcl_int('PROMPT_AUDIT_RETENTION_DAYS')}",
    f"bq_deletion_protection      = {hcl_bool('BQ_DELETION_PROTECTION')}",
    "",
    f"finops_viewer_group_email = {hcl_str(env['FINOPS_VIEWER_GROUP_EMAIL'])}",
    f"soc_audit_group_email     = {hcl_str(env['SOC_AUDIT_GROUP_EMAIL'])}",
    f"admin_user_email          = {hcl_str(env['ADMIN_USER_EMAIL'])}",
    f"alert_notification_email  = {hcl_str(env['ALERT_NOTIFICATION_EMAIL'])}",
    f"enable_monitoring_alerts  = {hcl_bool('ENABLE_MONITORING_ALERTS')}",
    "",
    f"idp_provider               = {hcl_str(env['IDP_PROVIDER'])}",
    f"gcp_directory_customer_id  = {hcl_str(env['GCP_DIRECTORY_CUSTOMER_ID'])}",
    f"oidc_issuer_url            = {hcl_str(env['OIDC_ISSUER_URL'])}",
    f"oidc_client_id             = {hcl_str(env['OIDC_CLIENT_ID'])}",
    f"idp_client_secret_ids      = {hcl_list_from_json('IDP_CLIENT_SECRET_IDS_HCL')}",
    f"oidc_enforce               = {hcl_bool('OIDC_ENFORCE')}",
    f"oidc_service_account_roles = {hcl_str(env['OIDC_SERVICE_ACCOUNT_ROLES'])}",
    "",
    "# Alert emails and SCIM",
    f"smtp_host                           = {hcl_str(env['SMTP_HOST'])}",
    f"smtp_port                           = {hcl_int('SMTP_PORT')}",
    f"smtp_user                           = {hcl_str(env['SMTP_USER'])}",
    f"smtp_from                           = {hcl_str(env['SMTP_FROM'])}",
    f"smtp_password_secret_id             = {hcl_str(env['SMTP_PASSWORD_SECRET_ID'])}",
    f"alert_email_webhook_url_secret_id   = {hcl_str(env['ALERT_EMAIL_WEBHOOK_URL_SECRET_ID'])}",
    f"alert_email_webhook_token_secret_id = {hcl_str(env['ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID'])}",
    f"enable_scim_relay                   = {hcl_bool('ENABLE_SCIM_RELAY')}",
    "",
    f"# Sizing profile ({env['SIZING']})",
    f"pg_availability_type              = {hcl_str(env['PG_AVAILABILITY_TYPE'])}",
    f"pg_tier                           = {hcl_str(env['PG_TIER'])}",
    f"pg_deletion_protection            = {hcl_bool('PG_DELETION_PROTECTION')}",
    f"cloud_run_deletion_protection     = {hcl_bool('CLOUD_RUN_DELETION_PROTECTION')}",
    f"cloud_sql_max_connections         = {hcl_int('CLOUD_SQL_MAX_CONNECTIONS')}",
    f"redis_tier                        = {hcl_str(env['REDIS_TIER'])}",
    f"redis_memory_size_gb              = {hcl_int('REDIS_MEMORY_SIZE_GB')}",
    f"redis_enable_rdb_persistence      = {hcl_bool('REDIS_ENABLE_RDB_PERSISTENCE')}",
    f"gateway_min_instances             = {hcl_int('GATEWAY_MIN_INSTANCES')}",
    f"control_plane_min_instances       = {hcl_int('CONTROL_PLANE_MIN_INSTANCES')}",
    f"gateway_otel_traces_sampler       = {hcl_str(env['GATEWAY_OTEL_TRACES_SAMPLER'])}",
    f"gateway_otel_traces_sampler_arg   = {hcl_str(env['GATEWAY_OTEL_TRACES_SAMPLER_ARG'])}",
    f"enable_litellm_prisma_migrate_job = {hcl_bool('ENABLE_LITELLM_PRISMA_MIGRATE_JOB')}",
    "argolis_require_invoker_iam       = true",
    f"internal_alb_ssl_certificate_id   = {hcl_str(env['INTERNAL_ALB_SSL_CERT_ID'])}",
    f"create_self_signed_internal_cert  = {hcl_bool('CREATE_SELF_SIGNED_CERT')}",
    f"allow_stateful_self_signed_ca     = {hcl_bool('ALLOW_STATEFUL_SELF_SIGNED_CA')}",
    f"enable_bootstrap_reset_job        = {hcl_bool('ENABLE_BOOTSTRAP_RESET_JOB')}",
    f"enable_test_vm                    = {hcl_bool('ENABLE_TEST_VM')}",
    f"test_vm_zone                      = {hcl_str(env['ZONE'])}",
]

if env.get("SECRET_REPLICATION_POLICY", "").strip() == "automatic":
    lines.append("secret_replication_locations = []")
elif env.get("SECRET_REPLICATION_LOCATIONS", "").strip():
    locs = [x.strip() for x in env["SECRET_REPLICATION_LOCATIONS"].split(",") if x.strip()]
    lines.append("secret_replication_locations = [" + ", ".join(hcl_str(x) for x in locs) + "]")
if env.get("CLIENT_EXTENSION_PUBLISHER_ID"):
    lines.append(f"client_extension_publisher_id = {hcl_str(env['CLIENT_EXTENSION_PUBLISHER_ID'])}")
for env_key, tf_key in (
    ("TRUSTED_PROXY_HOPS", "trusted_proxy_hops"),
    ("GATEWAY_MAX_CONCURRENCY", "gateway_max_concurrency"),
    ("LITELLM_WORKERS", "litellm_workers"),
    ("BQ_FINOPS_RETENTION_DAYS", "bq_finops_retention_days"),
):
    if env.get(env_key):
        lines.append(f"{tf_key} = {hcl_int(env_key)}")

with open(out_path, "w", encoding="utf-8") as fh:
    fh.write("\n".join(lines) + "\n")
PYEOF
)
chmod 0600 "${GENERATED_TFVARS}"

TF_VAR_FILE_ARGS=("-var-file=${GENERATED_TFVARS}")
if [[ -f "${OVERRIDES_TFVARS}" ]]; then
  TF_VAR_FILE_ARGS+=("-var-file=${OVERRIDES_TFVARS}")
  echo "  [OK] Loading custom Terraform overrides from environments/${ENV_NAME}/overrides.tfvars"
fi

if [[ -f "${TF_DIR}/terraform.tfvars" ]]; then
  echo "  [WARN] Legacy infra/terraform/terraform.tfvars detected. Move custom settings into environments/${ENV_NAME}/overrides.tfvars and remove infra/terraform/terraform.tfvars to avoid cross-environment bleed." >&2
fi

# Isolate Terraform state per environment (GCS backend prefix or Terraform workspace)
HAS_GCS_BACKEND="false"
if grep -Eq '^[[:space:]]*backend[[:space:]]+"gcs"' "${TF_DIR}"/*.tf 2>/dev/null; then
  HAS_GCS_BACKEND="true"
fi

if [[ "${HAS_GCS_BACKEND}" != "true" && "${SIZING}" == "ha_prod" ]]; then
  echo "ERROR: deployment_profile/sizing 'ha_prod' requires a remote GCS Terraform backend (OPS-04)." >&2
  echo "       Copy infra/terraform/backend.tf.example to infra/terraform/backend.tf and configure a versioned, UBLA, PAP bucket." >&2
  exit 1
fi

if [[ "${HAS_GCS_BACKEND}" == "true" ]]; then
  GCS_STATE_PREFIX="${TF_BACKEND_PREFIX:-agy/${PROJECT_ID}/${ENV_NAME}}"
  terraform -chdir="${TF_DIR}" init -input=false -reconfigure -backend-config="prefix=${GCS_STATE_PREFIX}"
  TF_STATE_SCOPE="gcs:${GCS_STATE_PREFIX}"
  echo "  [OK] Isolated remote GCS Terraform state prefix: ${GCS_STATE_PREFIX}"
else
  terraform -chdir="${TF_DIR}" init -input=false
  if [[ -f "${TF_DIR}/terraform.tfstate" ]] && ! terraform -chdir="${TF_DIR}" workspace list 2>/dev/null | grep -Eq "^[*[:space:]]+${ENV_NAME}$"; then
    echo "  [INFO] Legacy local default state detected at infra/terraform/terraform.tfstate; creating isolated workspace '${ENV_NAME}'."
    echo "         If migrating an existing single-env local pilot into workspace '${ENV_NAME}', copy state safely first:"
    echo "         (umask 077 && tmp=\"\$(mktemp /tmp/agy-legacy-state-XXXXXX.tfstate)\" && trap 'rm -f \"\$tmp\"' EXIT && terraform -chdir=infra/terraform state pull > \"\$tmp\" && terraform -chdir=infra/terraform workspace select -or-create ${ENV_NAME} && terraform -chdir=infra/terraform state push \"\$tmp\")"
  fi
  terraform -chdir="${TF_DIR}" workspace select -or-create "${ENV_NAME}"
  TF_STATE_SCOPE="workspace:${ENV_NAME}"
  echo "  [OK] Isolated local Terraform workspace: ${ENV_NAME}"
fi

# Supply PostgreSQL password ephemerally via TF_VAR_pg_password so it never touches tfvars, plan, or state (OPS-04).
if [[ -z "${TF_VAR_pg_password:-}" ]]; then
  if TF_VAR_pg_password="$(gcloud secrets versions access latest --secret="agy-pg-password-${ENV_NAME}" --project="${PROJECT_ID}" --quiet 2>/dev/null)" && [[ -n "${TF_VAR_pg_password}" ]]; then
    export TF_VAR_pg_password
  else
    unset TF_VAR_pg_password || true
    echo "ERROR: Could not read agy-pg-password-${ENV_NAME} from Secret Manager for ephemeral TF_VAR_pg_password." >&2
    exit 1
  fi
fi

# Guard against cross-project state corruption before import/plan/apply
STATE_SNAPSHOT="${TMP_DIR}/tf_state_check.json"
terraform -chdir="${TF_DIR}" state pull >"${STATE_SNAPSHOT}" 2>/dev/null || true
STATE_PROJECTS="$(python3 - "${STATE_SNAPSHOT}" <<'PYEOF'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        state = json.load(fh)
except Exception:
    sys.exit(0)
resources = state.get("resources") or []
if not resources:
    sys.exit(0)
projects = set()
for res in resources:
    rtype = res.get("type") or ""
    mode = res.get("mode") or ""
    for inst in res.get("instances") or []:
        attrs = inst.get("attributes") or {}
        if rtype == "google_project" and attrs.get("project_id"):
            projects.add(str(attrs["project_id"]))
        elif mode == "managed" and attrs.get("project"):
            projects.add(str(attrs["project"]))
if projects:
    print(",".join(sorted(projects)))
PYEOF
)"
if [[ -n "${STATE_PROJECTS}" && "${STATE_PROJECTS}" != "${PROJECT_ID}" ]]; then
  echo "ERROR: Aborting deploy — active Terraform state (${TF_STATE_SCOPE}) targets GCP project '${STATE_PROJECTS}', which does not match --project '${PROJECT_ID}'." >&2
  echo "       Use a distinct --env / workspace or GCS prefix (agy/${PROJECT_ID}/${ENV_NAME}) so environments never overwrite each other." >&2
  exit 1
fi

# Keep in sync with local.secret_names in infra/terraform/modules/security/main.tf
# (verified automatically by CI infra_and_hygiene).
# Import agy-pg-password first so module.data references resolve cleanly during partial state imports.
TF_MANAGED_SECRETS=(
  agy-pg-password
  agy-litellm-master-key
  agy-litellm-salt-key
  agy-oidc-client-secret
  agy-session-secret
  agy-bootstrap-admin-password
  agy-self-serve-invite-code
  agy-broker-signing-key
  agy-citizen-id-pepper
  agy-client-ip-hash-salt
  agy-mfa-encryption-key
)

echo "  Importing ${#TF_MANAGED_SECRETS[@]} pre-seeded Secret Manager secret shells (idempotent)..."
for s in "${TF_MANAGED_SECRETS[@]}"; do
  addr="module.security.google_secret_manager_secret.secrets[\"${s}\"]"
  if ! terraform -chdir="${TF_DIR}" state show "${addr}" >/dev/null 2>&1; then
    if gcloud secrets describe "${s}-${ENV_NAME}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
      terraform -chdir="${TF_DIR}" import -input=false "${TF_VAR_FILE_ARGS[@]}" "${addr}" "projects/${PROJECT_ID}/secrets/${s}-${ENV_NAME}"
    fi
  fi
done

# Cloud KMS keyrings and crypto keys cannot be permanently deleted in GCP;
# import them idempotently when redeploying into an existing project.
KMS_KR_NAME="agy-governance-kr-${ENV_NAME}"
KMS_KR_ID="projects/${PROJECT_ID}/locations/${REGION}/keyRings/${KMS_KR_NAME}"
KMS_KEY_ID="${KMS_KR_ID}/cryptoKeys/agy-soc-prompt-audit-key"
if gcloud kms keyrings describe "${KMS_KR_NAME}" --location="${REGION}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
  if ! terraform -chdir="${TF_DIR}" state show "module.security.google_kms_key_ring.agy_keyring" >/dev/null 2>&1; then
    echo "  Importing existing Cloud KMS key ring (${KMS_KR_NAME})..."
    terraform -chdir="${TF_DIR}" import -input=false "${TF_VAR_FILE_ARGS[@]}" "module.security.google_kms_key_ring.agy_keyring" "${KMS_KR_ID}" || true
  fi
  if gcloud kms keys describe "agy-soc-prompt-audit-key" --keyring="${KMS_KR_NAME}" --location="${REGION}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    if ! terraform -chdir="${TF_DIR}" state show "module.security.google_kms_crypto_key.soc_audit_cmek" >/dev/null 2>&1; then
      echo "  Importing existing Cloud KMS crypto key (agy-soc-prompt-audit-key)..."
      terraform -chdir="${TF_DIR}" import -input=false "${TF_VAR_FILE_ARGS[@]}" "module.security.google_kms_crypto_key.soc_audit_cmek" "${KMS_KEY_ID}" || true
    fi
  fi
fi

# Import an existing active Model Garden MaaS Enabler custom IAM role idempotently
# when redeploying into a project where the role was already provisioned outside state.
if [[ "${ENABLE_MODEL_GARDEN_MANAGEMENT}" == "true" ]]; then
  MG_ROLE_ID="agyModelGardenEnabler_${ENV_NAME//-/_}"
  MG_ROLE_ADDR='module.security.google_project_iam_custom_role.model_garden_enabler[0]'
  if ! terraform -chdir="${TF_DIR}" state show "${MG_ROLE_ADDR}" >/dev/null 2>&1; then
    MG_ROLE_DELETED="$(gcloud iam roles describe "${MG_ROLE_ID}" --project="${PROJECT_ID}" --format='value(deleted)' --quiet 2>/dev/null || echo "__missing__")"
    if [[ -z "${MG_ROLE_DELETED}" ]]; then
      echo "  Importing existing custom IAM role (${MG_ROLE_ID})..."
      terraform -chdir="${TF_DIR}" import -input=false "${TF_VAR_FILE_ARGS[@]}" "${MG_ROLE_ADDR}" "projects/${PROJECT_ID}/roles/${MG_ROLE_ID}" || true
    fi
  fi
fi
echo ""

# ------------------------------------------------------------------------------
# Step 5b: Idempotent Additive BigQuery Telemetry Column Migration & Table Import
# ------------------------------------------------------------------------------
# Ensure existing BigQuery tables have additive tracing/observability columns
# BEFORE Gateway Cloud Run rollout so streaming inserts never hit unknown-column errors.
migrate_bq_additive_columns() {
  local token
  token="$(gcloud auth print-access-token --quiet 2>/dev/null || true)"
  if [[ -z "${token}" ]]; then
    echo "  [WARN] Unable to acquire access token for BigQuery additive migration check." >&2
    return 0
  fi
  local bq_url="https://bigquery.googleapis.com/bigquery/v2/projects/${PROJECT_ID}/queries"
  # Keep canonical `ag_finops.*` / `ag_audit_prompts.*` literal templates for static schema parity tests,
  # then substitute parameterized dataset IDs when overridden.
  local finops_ddl="ALTER TABLE \`${PROJECT_ID}.ag_finops.inference_usage_events\` ADD COLUMN IF NOT EXISTS auth_method STRING, ADD COLUMN IF NOT EXISTS error_code STRING, ADD COLUMN IF NOT EXISTS ttft_ms INT64, ADD COLUMN IF NOT EXISTS budget_check_ms INT64, ADD COLUMN IF NOT EXISTS model_armor_ms INT64, ADD COLUMN IF NOT EXISTS tool_call_count INT64, ADD COLUMN IF NOT EXISTS tool_names_json STRING, ADD COLUMN IF NOT EXISTS declared_tool_count INT64, ADD COLUMN IF NOT EXISTS tool_schema_est_tokens INT64, ADD COLUMN IF NOT EXISTS repo_slug STRING, ADD COLUMN IF NOT EXISTS project_tag STRING, ADD COLUMN IF NOT EXISTS workflow_type STRING, ADD COLUMN IF NOT EXISTS conversation_id STRING, ADD COLUMN IF NOT EXISTS effort STRING, ADD COLUMN IF NOT EXISTS cache_creation_tokens INT64, ADD COLUMN IF NOT EXISTS web_search_queries INT64"
  local soc_ddl="ALTER TABLE \`${PROJECT_ID}.ag_audit_prompts.prompt_audit_events\` ADD COLUMN IF NOT EXISTS detected_findings STRING, ADD COLUMN IF NOT EXISTS is_test BOOL, ADD COLUMN IF NOT EXISTS is_eval BOOL, ADD COLUMN IF NOT EXISTS test_actor_email STRING"
  local tools_ddl="CREATE TABLE IF NOT EXISTS \`${PROJECT_ID}.ag_finops.tool_usage_events\` (event_ts TIMESTAMP NOT NULL, event_id STRING NOT NULL, telemetry_source STRING NOT NULL, event_kind STRING NOT NULL, request_id STRING, trace_id STRING, conversation_id STRING, trajectory_id STRING, execution_id STRING, tool_call_id STRING, org_id STRING NOT NULL, bu_id STRING NOT NULL, team_id STRING NOT NULL, user_id STRING NOT NULL, user_email STRING NOT NULL, client_surface STRING, client_version STRING, auth_method STRING, served_model STRING, tool_name STRING, tool_category STRING, mcp_server STRING, step_type STRING, status STRING NOT NULL, error_code STRING, duration_ms INT64, arg_bytes INT64, result_bytes INT64, result_est_tokens INT64, declared_tool_count INT64, tool_schema_est_tokens INT64, attributed_usd NUMERIC, generator_invocations INT64, programming_language STRING, termination_reason STRING) PARTITION BY DATE(event_ts) CLUSTER BY org_id, bu_id, team_id, tool_name"
  local tools_columns_ddl="ALTER TABLE \`${PROJECT_ID}.ag_finops.tool_usage_events\` ADD COLUMN IF NOT EXISTS repo_slug STRING, ADD COLUMN IF NOT EXISTS project_tag STRING, ADD COLUMN IF NOT EXISTS workflow_type STRING"
  if [[ "${BQ_FINOPS_DATASET_ID}" != "ag_finops" ]]; then
    finops_ddl="${finops_ddl//.ag_finops./.${BQ_FINOPS_DATASET_ID}.}"
    tools_ddl="${tools_ddl//.ag_finops./.${BQ_FINOPS_DATASET_ID}.}"
    tools_columns_ddl="${tools_columns_ddl//.ag_finops./.${BQ_FINOPS_DATASET_ID}.}"
  fi
  if [[ "${BQ_SOC_AUDIT_DATASET_ID}" != "ag_audit_prompts" ]]; then
    soc_ddl="${soc_ddl//.ag_audit_prompts./.${BQ_SOC_AUDIT_DATASET_ID}.}"
  fi
  local resp_file="${TMP_DIR}/bq_migrate_resp.json"
  local ddl payload http_code check_out
  for ddl in "${finops_ddl}" "${soc_ddl}" "${tools_ddl}" "${tools_columns_ddl}"; do
    payload="$(python3 -c 'import json, sys; print(json.dumps({"query": sys.argv[1], "useLegacySql": False, "location": sys.argv[2]}))' "${ddl}" "${REGION}")"
    http_code="$(curl -sS -o "${resp_file}" -w "%{http_code}" --max-time 60 -X POST "${bq_url}" \
      -K <(printf 'header = "Authorization: Bearer %s"\n' "${token}") \
      -H "Content-Type: application/json" \
      -d "${payload}")"
    if [[ "${http_code}" == "404" ]]; then
      echo "  [INFO] BigQuery dataset/table not found yet (HTTP 404); Terraform will create it."
      continue
    fi
    check_out="$(python3 - "${http_code}" "${resp_file}" <<'PYEOF'
import json, sys
code = int(sys.argv[1])
try:
    body = json.load(open(sys.argv[2], "r", encoding="utf-8"))
except Exception:
    body = {}
err = body.get("error") or {}
msg = str(err.get("message") or "")
errs = body.get("errors") or []
if code == 400 and "Not found:" in msg:
    print("NOT_FOUND")
    sys.exit(0)
if code < 200 or code >= 300 or err or errs:
    detail = msg or json.dumps(errs[:3])
    print(f"ERROR:{code}:{detail[:300]}")
    sys.exit(1)
print("OK")
PYEOF
    )" || {
      echo "ERROR: BigQuery additive schema migration failed (${check_out})." >&2
      return 1
    }
    if [[ "${check_out}" == "NOT_FOUND" ]]; then
      echo "  [INFO] BigQuery target dataset/table not found yet; Terraform will create it."
    fi
  done
}

import_existing_bq_tool_usage_table() {
  local addr="module.observability.google_bigquery_table.tool_usage_events"
  if terraform -chdir="${TF_DIR}" state show "${addr}" >/dev/null 2>&1; then
    return 0
  fi
  local exists="false"
  if command -v bq >/dev/null 2>&1; then
    if bq show --project_id="${PROJECT_ID}" "${PROJECT_ID}:${BQ_FINOPS_DATASET_ID}.tool_usage_events" >/dev/null 2>&1; then
      exists="true"
    fi
  else
    local token http_code
    token="$(gcloud auth print-access-token --quiet 2>/dev/null || true)"
    if [[ -n "${token}" ]]; then
      http_code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 15 \
        -K <(printf 'header = "Authorization: Bearer %s"\n' "${token}") \
        "https://bigquery.googleapis.com/bigquery/v2/projects/${PROJECT_ID}/datasets/${BQ_FINOPS_DATASET_ID}/tables/tool_usage_events" 2>/dev/null || echo 000)"
      if [[ "${http_code}" == "200" ]]; then
        exists="true"
      fi
    fi
  fi
  if [[ "${exists}" == "true" ]]; then
    echo "  Importing existing BigQuery table (${BQ_FINOPS_DATASET_ID}.tool_usage_events) into Terraform state..."
    terraform -chdir="${TF_DIR}" import -input=false "${TF_VAR_FILE_ARGS[@]}" \
      "${addr}" "projects/${PROJECT_ID}/datasets/${BQ_FINOPS_DATASET_ID}/tables/tool_usage_events"
  fi
}

import_existing_bq_views() {
  local views=(
    "v_finops_hierarchy_monthly:module.observability.google_bigquery_table.v_finops_hierarchy_monthly"
    "v_finops_focus_daily:module.observability.google_bigquery_table.v_finops_focus_daily"
    "v_finops_attribution_daily:module.observability.google_bigquery_table.v_finops_attribution_daily"
    "v_tool_usage_unified:module.observability.google_bigquery_table.v_tool_usage_unified"
  )
  if [[ -n "${BQ_BILLING_EXPORT_TABLE}" ]]; then
    views+=("v_reconciliation_daily:module.observability.google_bigquery_table.v_reconciliation_daily[0]")
  fi
  local token=""
  if ! command -v bq >/dev/null 2>&1; then
    token="$(gcloud auth print-access-token --quiet 2>/dev/null || true)"
  fi
  local entry view_id addr exists http_code
  for entry in "${views[@]}"; do
    view_id="${entry%%:*}"
    addr="${entry#*:}"
    if terraform -chdir="${TF_DIR}" state show "${addr}" >/dev/null 2>&1; then
      continue
    fi
    exists="false"
    if command -v bq >/dev/null 2>&1; then
      if bq show --project_id="${PROJECT_ID}" "${PROJECT_ID}:${BQ_FINOPS_DATASET_ID}.${view_id}" >/dev/null 2>&1; then
        exists="true"
      fi
    elif [[ -n "${token}" ]]; then
      http_code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 15 \
        -K <(printf 'header = "Authorization: Bearer %s"\n' "${token}") \
        "https://bigquery.googleapis.com/bigquery/v2/projects/${PROJECT_ID}/datasets/${BQ_FINOPS_DATASET_ID}/tables/${view_id}" 2>/dev/null || echo 000)"
      if [[ "${http_code}" == "200" ]]; then
        exists="true"
      fi
    fi
    if [[ "${exists}" == "true" ]]; then
      echo "  Importing existing BigQuery view (${BQ_FINOPS_DATASET_ID}.${view_id}) into Terraform state..."
      terraform -chdir="${TF_DIR}" import -input=false "${TF_VAR_FILE_ARGS[@]}" \
        "${addr}" "projects/${PROJECT_ID}/datasets/${BQ_FINOPS_DATASET_ID}/tables/${view_id}"
    fi
  done
}

echo "  Running idempotent additive BigQuery column check (if datasets already exist)..."
migrate_bq_additive_columns
import_existing_bq_tool_usage_table
import_existing_bq_views

# ------------------------------------------------------------------------------
# Step 6: Terraform Validate, Plan & Apply
# ------------------------------------------------------------------------------
echo "==> [Step 6/${TOTAL_STEPS}] Running Terraform validate, plan & apply..."
terraform -chdir="${TF_DIR}" validate

TF_PLAN_FILE="${TMP_DIR}/deploy.tfplan"
terraform -chdir="${TF_DIR}" plan -input=false "${TF_VAR_FILE_ARGS[@]}" -out="${TF_PLAN_FILE}"

TF_APPLY_LOG="${TMP_DIR}/tf_apply.log"
run_tf_apply() {
  set +e
  terraform -chdir="${TF_DIR}" apply -input=false "$@" 2>&1 | tee "${TF_APPLY_LOG}"
  local rc=${PIPESTATUS[0]}
  set -e
  if [[ "${rc}" -ne 0 ]] && grep -qE "iam\.managed\.allowedPolicyMembers|iam\.allowedPolicyMemberDomains|CUSTOM_ORG_POLICY_VIOLATION" "${TF_APPLY_LOG}"; then
    cat >&2 <<EOF

[HINT] Domain Restricted Sharing org policy blocked one or more principals in --iap-members.
       Only principals belonging to organizations allowlisted by constraints/iam.managed.allowedPolicyMembers
       (or constraints/iam.allowedPolicyMemberDomains) can be granted roles/iap.httpsResourceAccessor.
       Re-run using principals from your project's own organization domain (with --skip-build to avoid rebuilding):
         bash infra/scripts/deploy.sh --project ${PROJECT_ID} --region ${REGION} --env ${ENV_NAME} --mode ${MODE} --sizing ${SIZING} --iap-members "user:${ACTIVE_ACCOUNT}" --skip-build --yes
       Or switch to Enterprise OIDC SSO or Standalone Local Pilot authentication (zero IAP domain restrictions):
         bash infra/scripts/deploy.sh --project ${PROJECT_ID} --region ${REGION} --env ${ENV_NAME} --mode ${MODE} --auth-mode oidc_sso --sizing ${SIZING} --skip-build --yes
         bash infra/scripts/deploy.sh --project ${PROJECT_ID} --region ${REGION} --env ${ENV_NAME} --mode ${MODE} --auth-mode local_pilot --sizing ${SIZING} --skip-build --yes
EOF
  fi
  return "${rc}"
}

if [[ "${AUTO_APPROVE}" == "true" ]]; then
  run_tf_apply -auto-approve "${TF_PLAN_FILE}"
else
  echo ""
  read -r -p "Review Terraform plan above. Proceed with terraform apply? [y/N]: " CONFIRM_APPLY
  if [[ ! "${CONFIRM_APPLY}" =~ ^[Yy]$ ]]; then
    echo "Aborted before terraform apply."
    exit 0
  fi
  run_tf_apply "${TF_PLAN_FILE}"
fi
echo ""

# ------------------------------------------------------------------------------
# Optional Step 7: Configure Private IAP Test VM (Only if --enable-test-vm)
# ------------------------------------------------------------------------------
if [[ "${ENABLE_TEST_VM}" == "true" ]]; then
  VM_NAME="agy-cli-test-vm-${ENV_NAME}"
  echo "==> [Step 7/${TOTAL_STEPS}] Waiting for opt-in test VM ${VM_NAME} (${ZONE}) IAP SSH readiness..."
  for attempt in $(seq 1 30); do
    if gcloud compute ssh "${VM_NAME}" \
      --zone="${ZONE}" \
      --project="${PROJECT_ID}" \
      --tunnel-through-iap \
      --quiet \
      --command="echo IAP_SSH_READY" >/dev/null 2>&1; then
      echo "  [OK] ${VM_NAME} IAP SSH is reachable."
      break
    fi
    if [[ "${attempt}" -eq 30 ]]; then
      echo "ERROR: Timed out waiting for IAP SSH readiness on ${VM_NAME}." >&2
      exit 1
    fi
    echo "  Waiting for IAP SSH on ${VM_NAME} (attempt ${attempt}/30)..."
    sleep 10
  done

  echo "  Uploading verification script to ${VM_NAME}..."
  if [[ -f "${REPO_ROOT}/client/loopback_helper/agy_auth_helper.py" ]]; then
    gcloud compute scp \
      "${REPO_ROOT}/client/loopback_helper/agy_auth_helper.py" \
      "${REPO_ROOT}/scripts/verify.sh" \
      "${VM_NAME}:/tmp/" \
      --zone="${ZONE}" \
      --project="${PROJECT_ID}" \
      --tunnel-through-iap \
      --quiet
    gcloud compute ssh "${VM_NAME}" \
      --zone="${ZONE}" \
      --project="${PROJECT_ID}" \
      --tunnel-through-iap \
      --quiet \
      --command="sudo install -d -m 0755 /opt/agy-helper && sudo install -m 0644 /tmp/agy_auth_helper.py /opt/agy-helper/agy_auth_helper.py && chmod +x /tmp/verify.sh && sudo systemctl daemon-reload && sudo systemctl enable agy-loopback-proxy.service && sudo systemctl restart agy-loopback-proxy.service"
  else
    gcloud compute scp \
      "${REPO_ROOT}/scripts/verify.sh" \
      "${VM_NAME}:/tmp/" \
      --zone="${ZONE}" \
      --project="${PROJECT_ID}" \
      --tunnel-through-iap \
      --quiet
    gcloud compute ssh "${VM_NAME}" \
      --zone="${ZONE}" \
      --project="${PROJECT_ID}" \
      --tunnel-through-iap \
      --quiet \
      --command="chmod +x /tmp/verify.sh"
    echo "  [INFO] Legacy client/loopback_helper/agy_auth_helper.py was retired in v2.0.0; install agy-connect on the test VM to enroll."
  fi
  echo ""
fi

# ------------------------------------------------------------------------------
# Resolve Live Endpoint URLs & Print Customer Onboarding Summary
# ------------------------------------------------------------------------------
tf_out() {
  terraform -chdir="${TF_DIR}" output -raw "$1" 2>/dev/null || true
}

ADMIN_CONSOLE_URL="$(tf_out admin_console_url)"
GATEWAY_ENDPOINT_URL="$(tf_out gateway_endpoint_url)"

if [[ -z "${ADMIN_CONSOLE_URL}" ]]; then
  if [[ "${MODE}" == "multi_device" ]]; then
    ADMIN_CONSOLE_URL="${CONTROL_PLANE_PUBLIC_URL:-https://agy-control-plane-${ENV_NAME}-${PROJECT_NUMBER}.${REGION}.run.app}"
  else
    ADMIN_CONSOLE_URL="${CONTROL_PLANE_PUBLIC_URL}"
  fi
fi

if [[ -z "${GATEWAY_ENDPOINT_URL}" ]]; then
  if [[ "${MODE}" == "multi_device" ]]; then
    GATEWAY_ENDPOINT_URL="${GATEWAY_PUBLIC_URL:-https://agy-litellm-gateway-${ENV_NAME}-${PROJECT_NUMBER}.${REGION}.run.app}"
  else
    GATEWAY_ENDPOINT_URL="${GATEWAY_PUBLIC_URL}"
  fi
fi

# Execute optional LiteLLM Prisma migration job when enabled (run prior to gateway upgrades).
PRISMA_MIGRATE_JOB="$(tf_out litellm_prisma_migrate_job_name)"
if [[ "${ENABLE_LITELLM_PRISMA_MIGRATE_JOB}" == "true" && -n "${PRISMA_MIGRATE_JOB}" ]]; then
  echo "  Running LiteLLM Prisma migration job (${PRISMA_MIGRATE_JOB})..."
  if gcloud run jobs execute "${PRISMA_MIGRATE_JOB}" --region="${REGION}" --project="${PROJECT_ID}" --wait --quiet; then
    echo "  [OK] LiteLLM Prisma migration job (${PRISMA_MIGRATE_JOB}) succeeded."
  else
    echo "  ERROR: LiteLLM Prisma migration job (${PRISMA_MIGRATE_JOB}) failed. Inspect Cloud Run Job logs before sending traffic." >&2
    exit 1
  fi
  echo ""
fi

# Run the hourly checks once now. Until the first run, System Health warns that they never ran.
MAINTENANCE_JOB="$(tf_out maintenance_job_name)"
if [[ -n "${MAINTENANCE_JOB}" ]]; then
  if gcloud run jobs execute "${MAINTENANCE_JOB}" --region="${REGION}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
    echo "  [OK] Started the hourly checks (${MAINTENANCE_JOB}). Cloud Scheduler starts them every hour from now on."
  else
    echo "  [WARN] Could not start the hourly checks (${MAINTENANCE_JOB}) now. Cloud Scheduler starts them within the hour." >&2
  fi
  echo ""
fi

BOOTSTRAP_RESET_JOB="$(tf_out bootstrap_reset_job_name)"
CONTROL_PLANE_SA_EMAIL="$(tf_out control_plane_sa_email)"
if [[ -z "${CONTROL_PLANE_SA_EMAIL}" ]]; then
  CONTROL_PLANE_SA_EMAIL="$(tf_out control_plane_service_account_email)"
fi
CONTROL_PLANE_SA_EMAIL="${CONTROL_PLANE_SA_EMAIL:-agy-control-plane-sa-${ENV_NAME}@${PROJECT_ID}.iam.gserviceaccount.com}"

cat <<EOF
================================================================================
 AI Enterprise Gateway — Deployment Complete!
================================================================================
 Project ID          : ${PROJECT_ID} (number: ${PROJECT_NUMBER})
 Region / Env        : ${REGION} / ${ENV_NAME}
 Terraform State     : ${TF_STATE_SCOPE}
 Generated Vars      : environments/${ENV_NAME}/generated.auto.tfvars
 Access Mode         : ${MODE}
 Auth Mode           : ${AUTH_MODE} (IAP=${ENABLE_CONTROL_PLANE_IAP})
 Seed Mode           : ${SEED_MODE}
 Sizing Profile      : ${SIZING}
 Admin Console URL   : ${ADMIN_CONSOLE_URL}
 Gateway Endpoint URL: ${GATEWAY_ENDPOINT_URL}
 Control Plane SA    : ${CONTROL_PLANE_SA_EMAIL}
 Directory CustomerID: ${GCP_DIRECTORY_CUSTOMER_ID:-<unset>}
 Bootstrap Reset Job : ${BOOTSTRAP_RESET_JOB:-<disabled; enable_bootstrap_reset_job=false>}
================================================================================
EOF

case "${AUTH_MODE}" in
  gcp_identity)
    cat <<EOF

Next Steps — Google Cloud Identity / IAP First-Time Admin Setup:
  1) Open the IAP-protected Admin Console URL in Chrome signed in as '${ADMIN_USER_EMAIL:-<BOOTSTRAP_ADMIN_EMAIL>}':
       ${ADMIN_CONSOLE_URL}
     Google IAP verifies your identity directly with ZERO password screen and launches
     the 4-Step Setup Wizard (1. Connect IdP & Discover Groups -> 2. Org & Billing ->
     3. Role & Group Mapping -> 4. Sync IdP Users & Activate).

  2) Grant Cloud Identity 'Groups Reader' (1-minute Google Admin Console step for live group sync):
     - Open https://admin.google.com -> Account -> Admin roles -> Groups Reader
     - Click 'Assign admin' -> 'Assign service accounts'
     - Add: ${CONTROL_PLANE_SA_EMAIL}
     - Click 'Assign Role' (Directory Customer ID: ${GCP_DIRECTORY_CUSTOMER_ID:-<enter in Setup Wizard Step 1>})
     Note: IAP sign-in and onboarding work immediately even before this role is assigned
           (directory sync reports 'jit_claims_only' until Groups Reader propagates).
EOF
    ;;
  oidc_sso)
    cat <<EOF

Next Steps — Day-0 Initial Platform Setup (Enterprise OIDC SSO Mode):
  Bootstrap Admin Email: ${ADMIN_USER_EMAIL:-admin@example.com}
  1) Retrieve the one-time Day-0 bootstrap admin password safely via Secret Manager (never printed to logs):
       gcloud secrets versions access latest --secret=agy-bootstrap-admin-password-${ENV_NAME} --project=${PROJECT_ID}

  2) Register this exact OIDC Redirect / Callback URI in your corporate IdP (Entra ID / Okta / Google OAuth):
       ${ADMIN_CONSOLE_URL}/api/v1/auth/oidc/callback

  3) Upload your corporate IdP OIDC Client Secret to Secret Manager (for Auth Code + PKCE & Entra Graph sync)
     and roll a fresh Control Plane revision so Cloud Run mounts the new 'latest' secret version:
       printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | gcloud secrets versions add agy-oidc-client-secret-${ENV_NAME} --data-file=- --project=${PROJECT_ID} --quiet
       gcloud run services update agy-control-plane-${ENV_NAME} --region=${REGION} --project=${PROJECT_ID} --update-labels=secret-rev=\$(date +%s)

  4) Open ${ADMIN_CONSOLE_URL}, sign in to the Day-0 Setup Gate, complete Steps 1-4 of the Setup Wizard,
     and retire the temporary bootstrap admin password on Step 4 to activate Enterprise SSO.
EOF
    ;;
  local_pilot|self_serve)
    cat <<EOF

Next Steps — 3-Stage Enterprise Identity Lifecycle (Platform Auth First — secrets never printed to logs):
  Bootstrap Admin Email: ${ADMIN_USER_EMAIL:-admin@local.dev}
  Stage 1 — Day-0 Platform Auth:
    1) Retrieve the one-time bootstrap admin password safely via Secret Manager:
         gcloud secrets versions access latest --secret=agy-bootstrap-admin-password-${ENV_NAME} --project=${PROJECT_ID}
    2) Open ${ADMIN_CONSOLE_URL}, sign in, rotate your Day-0 password (required on first login),
       and optionally enroll TOTP 2FA with backup recovery codes.
  Stage 2 — Connect Corporate IdP (Hybrid Coexistence, Zero Redeploy):
    - Open Identity and access -> Sign-in to connect Google Workspace, Microsoft Entra ID, Okta,
      ThaID, or SAML 2.0, run Live Preflight + Real Interactive SSO Sign-In Test, and link accounts.
  Stage 3 — Switch to IdP-Only:
    - Click "Disable Platform Auth (Switch to IdP-Only)" once an org_admin has verified SSO.
    - For post-rotation/IdP-only automation (scripts/verify.sh), mint a Scoped Admin API Token
      under Settings -> API Tokens and export AGY_PAT="pat_agy_...".
EOF
    if [[ "${SELF_SERVE_REQUIRE_INVITE_CODE}" == "true" ]]; then
      cat <<EOF
  Optional — Retrieve the developer self-registration invite code safely via Secret Manager:
       gcloud secrets versions access latest --secret=agy-self-serve-invite-code-${ENV_NAME} --project=${PROJECT_ID}
EOF
    fi
    ;;
esac

if [[ "${MODE}" == "multi_device" ]]; then
  case "${AUTH_MODE}" in
    gcp_identity)
      STEP1_LABEL="Open the Admin Console & Developer Portal in Chrome (Google SSO via IAP — zero password screen):"
      ;;
    oidc_sso)
      STEP1_LABEL="Open the Admin Console & Developer Portal in any browser (Enterprise OIDC SSO):"
      ;;
    *)
      STEP1_LABEL="Open the Admin Console & Developer Portal in any browser (Standalone Local Sign-In):"
      ;;
  esac
  if [[ "${ENABLE_CONTROL_PLANE_IAP}" == "true" ]]; then
    SETUP_DOWNLOAD_BASE="${GATEWAY_ENDPOINT_URL}/agy-broker/setup"
    BROKER_ENDPOINT_URL="${GATEWAY_ENDPOINT_URL}/agy-broker"
  else
    SETUP_DOWNLOAD_BASE="${ADMIN_CONSOLE_URL}/api/v1/setup"
    BROKER_ENDPOINT_URL="${ADMIN_CONSOLE_URL}/api/v1/broker"
  fi
  cat <<EOF

Zero-Key-Exposure Developer Onboarding (v2.0.0 — ES256 + RFC 9449 DPoP, Zero Static Keys):

  Step 1) ${STEP1_LABEL}
          ${ADMIN_CONSOLE_URL}/?mode=portal

  Step 2) Option A — Antigravity IDE / VS Code Extension (Recommended, Zero Terminal):
          - Download the packaged extension:
              ${SETUP_DOWNLOAD_BASE}/extension.vsix
          - Install in Antigravity IDE / VS Code:
              Extensions -> "..." -> Install from VSIX... (or \`code --install-extension agy-connect.vsix\`)
          - In the Developer Portal, click "Connect Antigravity IDE" (or copy the \`antigravity://\`
            enrollment link into "AI Enterprise Gateway: Connect with Link or Code").
          - Monitor live spend & request budget top-ups directly from the Activity Bar Usage Monitor.

  Step 2) Option B — Standalone \`agy-connect\` CLI / Signed OS Installers (macOS / Linux / Windows):
          - Inspect available verified downloads & SHA-256 checksums:
              ${SETUP_DOWNLOAD_BASE}/manifest
              ${SETUP_DOWNLOAD_BASE}/checksums.txt
          - Enroll your workstation (backs up existing ~/.gemini/config/config.json automatically):
              agy-connect login \\
                --control-plane "${ADMIN_CONSOLE_URL}" \\
                --broker-url "${BROKER_ENDPOINT_URL}" \\
                --gateway-url "${GATEWAY_ENDPOINT_URL}"
          - Day-to-day CLI commands:
              agy-connect status    # Health, live spend & cap summary
              agy-connect usage     # Live usage TUI (--once, --json, --prompt)
              agy-connect topup     # Submit a DPoP-authenticated budget top-up request
              agy-connect revert    # Revoke device & restore original config cleanly

Run End-to-End Verification directly from this machine:
  # Full 8-gate pilot verification:
  bash scripts/verify.sh \\
    --project "${PROJECT_ID}" \\
    --region "${REGION}" \\
    --env "${ENV_NAME}" \\
    --auth-mode "${AUTH_MODE}" \\
    --gateway-url "${GATEWAY_ENDPOINT_URL}" \\
    --control-plane-url "${ADMIN_CONSOLE_URL}"

  # Read-only production verification (pass AGY_PAT after rotating Day-0 password or switching to idp_only):
  AGY_PAT="pat_agy_..." bash scripts/verify.sh --config "environments/${ENV_NAME}/deploy.env" --prod-safe
EOF
  if [[ -n "${BOOTSTRAP_RESET_JOB}" ]]; then
    cat <<EOF

Optional — Purge pilot rows & re-bootstrap cleanly (requires CONFIRM_RESET=${PROJECT_ID}):
  gcloud run jobs execute "${BOOTSTRAP_RESET_JOB}" --region="${REGION}" --project="${PROJECT_ID}" --update-env-vars="CONFIRM_RESET=${PROJECT_ID}" --wait
EOF
  fi
else
  cat <<EOF

Internal VPC Mode Next Steps:
  - Internal ALB IP: $(tf_out internal_alb_ip)
  - Distribute your internal CA cert (or Terraform self-signed CA) + Phase 1/2 MDM config
    to corporate endpoints connected via Cloud VPN / Interconnect.
EOF
  if [[ "${ENABLE_TEST_VM}" == "true" ]]; then
    cat <<EOF
  - Run E2E verification on test VM (agy-cli-test-vm-${ENV_NAME}):
    gcloud compute ssh agy-cli-test-vm-${ENV_NAME} --zone=${ZONE} --project=${PROJECT_ID} \\
      --tunnel-through-iap --command="bash /tmp/verify.sh --project ${PROJECT_ID} --region ${REGION} --env ${ENV_NAME}"
EOF
  fi
fi
