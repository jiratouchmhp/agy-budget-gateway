# Security Policy

This document summarizes the security boundaries built into Antigravity Enterprise Budget Gateway and how to report vulnerabilities.

## Security Architecture

- **Zero-trust ingress and identity:** Admin Console access is authenticated via Google Cloud Run IAP (`gcp_identity`), Enterprise OIDC Auth Code + PKCE (`oidc_sso`), or standalone session cookies (`local_pilot`). `OIDC_ENFORCE=true` is enabled by default in Terraform and by `deploy.sh` for `gcp_identity`, `oidc_sso`, and all `ha_prod` deployments. Public IAM bindings (`allUsers`, `allAuthenticatedUsers`) are rejected by deployment scripts and Terraform validation.
- **Browser security headers:** Every Control Plane response sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `Content-Security-Policy`, and (on HTTPS / production) `Strict-Transport-Security: max-age=31536000; includeSubDomains`, with `Cache-Control: no-store` on `/api/*`.
- **Gateway admin UI lockdown:** The LiteLLM Gateway sets `DISABLE_ADMIN_UI=true` and `NO_DOCS=True` (in both `gateway/Dockerfile` and Terraform Cloud Run env) so LiteLLM's built-in `/ui` console and Swagger endpoints return HTTP `404` and are never exposed.
- **Strict RBAC & least-privilege service accounts:** Every Control Plane API route enforces role-based access control (`org_admin`, `bu_admin`, `team_manager`, `finops_viewer`, `developer`). `developer` accounts are restricted to their own workspace, devices, and top-up requests; `team_manager` actions are restricted to their own team; `bu_admin` actions are scoped to their Business Unit without `org_admin` escalation. Automated service accounts can be scoped via `OIDC_SERVICE_ACCOUNT_ROLES` (for example, `directory_sync` restricts a service account strictly to `POST /api/v1/identity/sync` and `GET /api/v1/health`).
- **Fail-closed guardrails:** Budget checks run first in O(1) Memorystore Redis Lua (`BUDGET_FAIL_OPEN=false`, HTTP 503 if Redis is unreachable), followed by inline Google Cloud Model Armor + Advanced Cloud DLP SDP sanitization on prompts and incremental SSE streams. Prompt injection or jailbreak hits return HTTP 400 and record a Plane B SOC audit row; unreachable Model Armor fails closed (HTTP 503).
- **Split-Plane BigQuery isolation:**
  - **Plane A (`ag_finops`):** Tables `inference_usage_events` and `tool_usage_events` store metadata-only usage, token counts, costs, tool names, and budget actions. Zero prompt or response text is written here. `agy-gateway-sa-<env>` receives dataset-level `WRITER` only (never project-wide `bigquery.dataEditor`).
  - **Plane B (`ag_audit_prompts`):** Table `prompt_audit_events` is CMEK-encrypted via Cloud KMS (`agy-soc-prompt-audit-key`, 90-day rotation), partitioned with `prompt_audit_retention_days` expiration, restricted to `SOC_AUDIT_GROUP_EMAIL` (and optionally `agy-control-plane-sa-<env>` only when `enable_console_soc_audit_viewer = true`), and stores only SDP-redacted text plus HMAC-SHA256 hashed client IPs salted via `CLIENT_IP_HASH_SALT` (`agy-client-ip-hash-salt-<env>`).
- **Keyless workload auth, Secret Manager & safe operational jobs:** Cloud Run services run as non-root users (`node` / UID `65532` LiteLLM) under dedicated service accounts with per-secret `roles/secretmanager.secretAccessor` bindings. All 10 managed secrets (including `agy-broker-signing-key`, `agy-citizen-id-pepper`, and `agy-client-ip-hash-salt`) live in Google Cloud Secret Manager and never enter git or `admin_settings.json`. The destructive `agy-bootstrap-reset-job-<env>` Cloud Run Job is disabled by default (`enable_bootstrap_reset_job = false`) and requires explicit `CONFIRM_RESET=<GCP_PROJECT_ID>` in production.
- **Zero-key-exposure workstation auth & MDM:** `agy-connect` stores an EC P-256 device key and rotating refresh token in OS Keychain / DPAPI / `libsecret`, holds 15-minute `agy_bt_<jwt>` tokens in RAM only, and signs per-request RFC 9449 DPoP proofs. Hosted pipe-to-shell installers (`install.sh` / `install.ps1`) return HTTP `403 PIPE_TO_SHELL_DISABLED` by default. MDM `admin_settings.json` uses `0644` permissions and never stores personal API keys.

## Hardening Recommendations Before Production Go-Live

1. Deploy with `--sizing ha_prod`, `--oidc-enforce true` (or `auth_mode = "gcp_identity"` with IAP limited to corporate groups), and pin `LITELLM_BASE_IMAGE` to an immutable `@sha256:` digest.
2. Close Phase 1 static virtual keys (`allowPhase1StaticKeys = false`) after rolling out `agy-connect` or corporate mTLS (`enable_gateway_mtls = true`), and verify production with `make verify-prod ENV=prod` (`scripts/verify.sh --prod-safe`).
3. Configure dedicated IAM groups for `FINOPS_VIEWER_GROUP_EMAIL` and `SOC_AUDIT_GROUP_EMAIL`, and scope `OIDC_SERVICE_ACCOUNT_ROLES` to `directory_sync` for automated sync service accounts when not running interactive E2E checks.
4. Set `ENABLE_CONSOLE_SOC_AUDIT_VIEWER="false"` if your InfoSec policy requires SOC analysts to query `ag_audit_prompts` directly in BigQuery rather than from the web console.
5. Keep `enable_bootstrap_reset_job = false` in production, store Terraform state in a versioned GCS bucket with per-environment prefixes (`agy/<PROJECT_ID>/<ENV>`, see [infra/terraform/backend.tf.example](infra/terraform/backend.tf.example)), and keep custom overrides in `environments/<env>/overrides.tfvars`.
6. Rotate `agy-litellm-master-key`, `agy-session-secret`, `agy-oidc-client-secret`, `agy-broker-signing-key`, and `agy-client-ip-hash-salt` in Secret Manager on your enterprise rotation cadence, rolling a fresh Cloud Run revision after each secret update. Treat `agy-citizen-id-pepper` as a program-epoch secret and never rotate it mid-cohort.

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities.

Instead, report security issues privately via **GitHub Security Advisories** (`Security` -> `Advisories` -> `Report a vulnerability` on this repository) or contact the repository maintainers directly. Include:

- Affected component (`gateway`, `apps/api`, `apps/web`, `infra/terraform`, `client/agy-connect`, or `client/setup`)
- Reproduction steps or proof-of-concept request/config
- Expected vs. actual security behavior

We aim to acknowledge reports within 2 business days and publish fixes with clear remediation notes.
