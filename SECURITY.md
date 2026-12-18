# Security Policy

This document outlines the security controls built into Antigravity Enterprise Budget Gateway, our production hardening checklist, and how to report vulnerabilities privately.

## Security architecture

The gateway separates authentication, budget enforcement, prompt scanning, and audit storage so no single layer exposes keys or raw prompt data. For the full GCP topology and threat model, see [Infrastructure and Security](docs/infrastructure.md).

### Access, identity, and browser hardening

- **Authenticated ingress:** Admin Console sign-in uses Google Cloud Run IAP (`gcp_identity`), OIDC Auth Code + PKCE (`oidc_sso`), or signed session cookies (`local_pilot`). Terraform and `deploy.sh` enforce `OIDC_ENFORCE=true` by default for `gcp_identity`, `oidc_sso`, and `ha_prod`, and block public IAM bindings (`allUsers`, `allAuthenticatedUsers`).
- **Gateway admin UI disabled:** Both `gateway/Dockerfile` and Terraform Cloud Run configuration set `DISABLE_ADMIN_UI=true` and `NO_DOCS=True`. LiteLLM's built-in `/ui` console and Swagger routes always return HTTP `404`.
- **Role-based access control:** Every Control Plane API route checks one of five user roles or a scoped automation role via `OIDC_SERVICE_ACCOUNT_ROLES`:

| Role | Access scope |
| :--- | :--- |
| `org_admin` | Full organization configuration, budgets, models, identity providers, and audit views |
| `bu_admin` | Scoped strictly to their Business Unit, with no `org_admin` escalation |
| `team_manager` | Scoped strictly to their own team and team members |
| `finops_viewer` | Read-only FinOps dashboards, utilization views, and chargeback exports |
| `developer` | Own workspace, enrolled devices, usage metrics, and top-up requests only |
| `directory_sync` | Automation service-account role restricted to `POST /api/v1/identity/sync` and `GET /api/v1/health` |

- **Browser security headers:** Every Control Plane response sets strict hardening headers, and `/api/*` routes disable caching:

| Header | Value | Scope |
| :--- | :--- | :--- |
| `X-Content-Type-Options` | `nosniff` | All responses |
| `X-Frame-Options` | `DENY` | All responses |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | All responses |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` | All responses |
| `Content-Security-Policy` | Strict script/frame/connect policy | All responses |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | HTTPS / production |
| `Cache-Control` | `no-store` | `/api/*` routes |

### Budget, prompt scanning, and data isolation

- **Hard stops when guardrails fail:** Budget checks run first inside Memorystore Redis Lua with `BUDGET_FAIL_OPEN=false`. If Redis is unreachable, the gateway stops requests with HTTP `503`.
- **Inline Model Armor and DLP:** Approved prompts and incremental SSE response streams pass through regional Model Armor and Cloud DLP Sensitive Data Protection (SDP). Injection or jailbreak hits return HTTP `400` and log a SOC audit row; unreachable Model Armor returns HTTP `503`.
- **Split-plane BigQuery storage:** FinOps usage and security prompt audits live in separate datasets with distinct IAM boundaries.

| BigQuery plane | Dataset & tables | Data stored | Access & encryption |
| :--- | :--- | :--- | :--- |
| **Plane A (FinOps)** | `ag_finops`: `inference_usage_events`, `tool_usage_events` | Metadata only: tokens, costs, tool names, budget actions. Never stores prompt or response text. | `agy-gateway-sa-<env>` gets dataset-level `WRITER` only (never project-wide `bigquery.dataEditor`). |
| **Plane B (SOC Audit)** | `ag_audit_prompts`: `prompt_audit_events` | SDP-redacted text and HMAC-SHA256 hashed client IPs salted with `CLIENT_IP_HASH_SALT` (`agy-client-ip-hash-salt-<env>`). | CMEK-encrypted via Cloud KMS (`agy-soc-prompt-audit-key`, 90-day rotation), partitioned with `prompt_audit_retention_days`. Restricted to `SOC_AUDIT_GROUP_EMAIL` (and `agy-control-plane-sa-<env>` only when `enable_console_soc_audit_viewer = true`). |

### Workloads, secrets, and workstation authentication

- **Non-root containers:** Cloud Run workloads run as non-root users (`node` on Control Plane, UID `65532` on LiteLLM Gateway) under dedicated service accounts.
- **Least-privilege Secret Manager:** All 10 managed secrets (including `agy-litellm-salt-key`, `agy-broker-signing-key`, `agy-citizen-id-pepper`, and `agy-client-ip-hash-salt`) live in Secret Manager with per-secret `roles/secretmanager.secretAccessor` bindings. Secrets never enter git or `admin_settings.json`.
- **Guarded reset job:** The destructive `agy-bootstrap-reset-job-<env>` Cloud Run Job is disabled by default (`enable_bootstrap_reset_job = false`) and requires `CONFIRM_RESET=<GCP_PROJECT_ID>` in production.
- **No static API keys on laptops:** `agy-connect` stores an EC P-256 device key and rotating refresh token in OS Keychain, Windows DPAPI, or Linux `libsecret`. Short-lived 15-minute `agy_bt_<jwt>` tokens stay in RAM only and bind to each request with RFC 9449 DPoP proofs.
- **Safe rollout defaults:** Hosted pipe-to-shell scripts (`install.sh`, `install.ps1`) return HTTP `403 PIPE_TO_SHELL_DISABLED` unless an admin explicitly opts in. MDM `admin_settings.json` uses `0644` permissions and never contains personal API keys.

## Production hardening checklist

Complete these steps before opening a production environment to users:

1. **Use HA sizing and pinned images:** Deploy with `--sizing ha_prod` and `--oidc-enforce true` (or `auth_mode = "gcp_identity"` with IAP restricted to corporate groups). Pin `LITELLM_BASE_IMAGE` to an immutable `@sha256:` digest.
2. **Close Phase 1 static keys:** Set `allowPhase1StaticKeys = false` once `agy-connect` or corporate mTLS (`enable_gateway_mtls = true`) is rolled out. Verify the live deployment with `make verify-prod ENV=prod` (`scripts/verify.sh --prod-safe`).
3. **Separate FinOps, SOC, and sync permissions:** Assign dedicated IAM groups to `FINOPS_VIEWER_GROUP_EMAIL` and `SOC_AUDIT_GROUP_EMAIL`. Scope automated sync service accounts to `directory_sync` in `OIDC_SERVICE_ACCOUNT_ROLES` when not running interactive E2E checks.
4. **Restrict SOC prompt queries if required:** Set `ENABLE_CONSOLE_SOC_AUDIT_VIEWER="false"` if your security policy requires analysts to query `ag_audit_prompts` directly in BigQuery instead of the web console.
5. **Protect Terraform state and reset jobs:** Keep `enable_bootstrap_reset_job = false` in production. Store Terraform state in a versioned GCS bucket with per-environment prefixes (`agy/<PROJECT_ID>/<ENV>`, see [infra/terraform/backend.tf.example](infra/terraform/backend.tf.example)), and keep custom variables in `environments/<env>/overrides.tfvars`.
6. **Follow safe secret rotation rules:** Rotate `agy-litellm-master-key`, `agy-session-secret`, `agy-oidc-client-secret`, `agy-broker-signing-key`, and `agy-client-ip-hash-salt` in Secret Manager on your standard schedule, then roll a fresh Cloud Run revision. **Never rotate `agy-litellm-salt-key` (`LITELLM_SALT_KEY`)** once LiteLLM has encrypted keys in PostgreSQL, and **never rotate `agy-citizen-id-pepper` mid-cohort** because changing it breaks citizen deduplication hashes. See [Day-2 Operations](docs/operations.md) for rotation steps.

## Reporting a vulnerability

Do **not** open a public GitHub issue for security vulnerabilities.

Report issues privately through **GitHub Security Advisories** (`Security` -> `Advisories` -> `Report a vulnerability` on [this repository](https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway)) or contact the maintainers directly. Please include:

- **Affected component:** `gateway`, `apps/api`, `apps/web`, `infra/terraform`, `client/agy-connect`, `client/agy-connect-vscode`, or `client/setup`
- **Reproduction details:** Steps to reproduce or a minimal proof-of-concept request or config
- **Impact summary:** Expected security behavior versus what actually happened

We aim to acknowledge reports within 2 business days and ship fixes with clear remediation notes.
