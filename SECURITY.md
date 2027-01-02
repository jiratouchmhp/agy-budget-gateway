# Security Policy

This document describes the security controls built into AI Enterprise Gateway, the versions that receive security fixes, the production hardening checklist, and how to report vulnerabilities privately.

## Supported versions

| Version | Supported | Notes |
| :--- | :---: | :--- |
| `2.0.x` | Yes | Current release line (client `v2.0.0`, Waves 0 through 5 enterprise hardening) |
| `1.x` (`<= 1.9.x`) | No | Upgrade to `2.0.x` for offline Ed25519 client update verification, air-gapped CSP, Wave 0-5 security fixes, and partition-level BigQuery audit expiration |

## Security architecture

The gateway separates authentication, budget enforcement, prompt scanning, and audit storage so no single layer exposes static keys or raw prompt text. For the full GCP topology, threat model, and trust-boundary analysis, see [Infrastructure and Security](docs/infrastructure.md) and [Pentest Scope and Trust Boundaries](docs/pentest-and-trust-boundaries.md).

This platform is deployed inside the customer's own Google Cloud project. Its controls support customer alignment with frameworks such as SOC 2 Type II, ISO/IEC 27001, ISO/IEC 42001, GDPR, and PDPA, but the repository itself is not certified under those frameworks; the customer remains responsible for operating, auditing, and certifying their environment. See [Compliance Matrix](docs/compliance-matrix.md).

### Access, identity, and browser hardening

- **Authenticated ingress and `multi_device` exposure:** Admin Console sign-in uses Google Cloud Run IAP (`gcp_identity`), OIDC Auth Code + PKCE (`oidc_sso`), SAML 2.0, or signed session cookies (`local_pilot`). Terraform and `deploy.sh` avoid public IAM bindings (`allUsers`, `allAuthenticatedUsers`) so `constraints/iam.allowedPolicyMemberDomains` remains satisfied. However, in the default `multi_device` mode, Terraform sets `invoker_iam_disabled = true` on Cloud Run services (on the Gateway always, and on the Control Plane when `enable_control_plane_iap = false`), which permits unauthenticated public HTTP/HTTPS connections to reach the Cloud Run edge. Application middleware enforces authentication on every protected route (ES256 DPoP tokens, corporate mTLS, or virtual keys on the Gateway; session cookies, OIDC/SAML, or IAP on the Control Plane). For private-only ingress, deploy `MODE=internal_vpc`; for public-edge DDoS/WAF and IP allowlisting, front both services with the optional External Application Load Balancer and Cloud Armor policy.
- **OIDC enforcement and `dev_open` guard:** Terraform and `deploy.sh` enforce `OIDC_ENFORCE=true` by default for `gcp_identity`, `oidc_sso`, and `ha_prod`. In `NODE_ENV=production`, `AUTH_MODE=dev_open` is blocked at startup unless both `ALLOW_INSECURE_DEV_OPEN_IN_PROD=true` and `TRUST_IAP_HEADERS=true` are set explicitly (for isolated IAP-fronted demos).
- **Gateway admin UI disabled:** Both `gateway/Dockerfile` and Terraform Cloud Run configuration set `DISABLE_ADMIN_UI=true` and `NO_DOCS=True`. LiteLLM's built-in `/ui`, `/docs`, `/openapi.json`, and `/redoc` routes return HTTP `404`, and `/swagger`, `/`, `/health`, `/metrics`, and `/key/info` are blocked by the Gateway allowlist.
- **Role-based access control:** Every Control Plane API route checks one of six human user roles (`packages/shared/src/types.ts`, `packages/shared/src/rbac.ts`) or a scoped automation service-account role configured via `OIDC_SERVICE_ACCOUNT_ROLES` (`apps/api/src/config.ts`, `apps/api/src/server.ts`):

| Role | Type | Access scope |
| :--- | :--- | :--- |
| `org_admin` | User (or explicit SA) | Full organization configuration, budgets, models, identity providers, guardrails, and audit views |
| `bu_admin` | User | Scoped strictly to their Business Unit, with no self-cap edits, self-approvals, or `org_admin` escalation |
| `team_manager` | User | Scoped strictly to their own team and team members (cannot edit own team or personal cap) |
| `finops_viewer` | User | Read-only FinOps dashboards, utilization views, and chargeback exports (no prompt audit or writes) |
| `security_auditor` | User | Organization-wide audit access to prompt security findings (including case triage), spend and tool logs, admin change logs, role matrix, and system health; cannot modify budgets, users, policies, or models |
| `developer` | User | Own workspace, enrolled devices, usage metrics, and top-up requests only |
| `directory_sync` | Automation SA | Strictly limited to `POST /api/v1/identity/sync` and `GET /api/v1/health` (plus `/health`, `/healthz`) |
| `finops_digest` | Automation SA | Strictly limited to `POST /api/v1/analytics/digest/send` and `GET /api/v1/health` (plus `/health`, `/healthz`) |

  *Note on service-account mapping:* Legacy `OIDC_ALLOWED_SERVICE_ACCOUNTS` entries without an explicit `OIDC_SERVICE_ACCOUNT_ROLES` entry default to `org_admin` for backward compatibility. Terraform defaults `agy-idp-sync-sa-<env>` to `directory_sync` and verifies GCP Cloud Identity OIDC tokens via JWKS with `email_verified` and exact `email` matching.

- **Browser security headers:** Every Control Plane response sets strict hardening headers (`apps/api/src/server.ts`). The console bundles its own `.woff2` fonts (`@fontsource/*`) with zero external CDN requests, and `/api/*` and `/scim/*` routes disable caching by default:

| Header | Value | Scope |
| :--- | :--- | :--- |
| `X-Content-Type-Options` | `nosniff` | All responses |
| `X-Frame-Options` | `DENY` | All responses |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | All responses |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` | All responses |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'` | All standard responses |
| `Content-Security-Policy` (executive HTML report) | `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox allow-modals` | `/api/v1/finops/executive-report` (HTML) |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | HTTPS / production |
| `Cache-Control` | `no-store` | `/api/*` and `/scim/*` routes (unless explicitly marked) |

### Budget, prompt scanning, and data isolation

- **Hard stops when guardrails fail:** Budget checks run first inside Memorystore Redis Lua (`gateway/redis_budget.lua`) with `BUDGET_FAIL_OPEN=false`. Memorystore Redis is configured with `maxmemory-policy = noeviction` (with a Cloud Monitoring alert on `evicted_keys > 0`) so memory pressure fails writes loudly with HTTP `503` instead of silently evicting spend counters, device revocations, or DPoP replay keys.
- **Inline Model Armor and DLP:** Approved prompts (including tool declarations, tool calls, reasoning blocks, and chunked `inlineData` up to 16 MiB) and incremental SSE response streams pass through regional Model Armor and Cloud DLP Sensitive Data Protection (SDP). Injection or jailbreak hits return HTTP `400` and log a SOC audit row; unreachable Model Armor returns HTTP `503`. The 24-hour Redis verdict cache stores verdicts only for clean text, never `MASKED` text.
- **Append-only admin audit log:** PostgreSQL triggers (`trg_admin_audit_events_immutable` and `trg_admin_audit_events_no_truncate`) block `UPDATE`, `DELETE`, and `TRUNCATE` on `admin_audit_events` unless `app.allow_audit_purge = 'on'` is set explicitly inside a maintenance session.
- **Split-plane BigQuery storage:** FinOps usage and security prompt audits live in separate datasets with distinct IAM boundaries.

| BigQuery plane | Dataset & tables | Data stored | Access & encryption |
| :--- | :--- | :--- | :--- |
| **Plane A (FinOps)** | `ag_finops` (parameterizable): `inference_usage_events`, `tool_usage_events` | Metadata only: tokens, costs, tool names, budget actions. Never stores prompt or response text. | `agy-gateway-sa-<env>` gets dataset-level `WRITER` only (never project-wide `bigquery.dataEditor`). `projectOwners` holds `OWNER`; `agy-control-plane-sa-<env>` and `finops_viewer_group_email` hold `READER`. Optional CMEK via `finops_cmek_key_id`. |
| **Plane B (SOC Audit)** | `ag_audit_prompts` (parameterizable): `prompt_audit_events` | SDP-redacted text and HMAC-SHA256 hashed client IPs salted with `CLIENT_IP_HASH_SALT` (`agy-client-ip-hash-salt-<env>`). | CMEK-encrypted via Cloud KMS (`agy-soc-prompt-audit-key`, 90-day rotation), partitioned daily with partition-level expiration (`default_partition_expiration_ms = prompt_audit_retention_days`, so only expired partitions drop). Dataset ACL grants `OWNER` to `projectOwners`, `WRITER` to `agy-gateway-sa-<env>`, `READER` to `soc_audit_group_email`, `READER` to `admin_user_email` when configured (leave `admin_user_email` empty or use a dedicated non-privileged address for strict Segregation of Duties), and `READER` to `agy-control-plane-sa-<env>` only when `enable_console_soc_audit_viewer = true`. |

### Workloads, secrets, and workstation authentication

- **Container user privileges and read-only application files:**
  - `agy-control-plane-<env>` runs as non-root user `node`. Application code, `node_modules/`, and `/app/client-downloads` are owned by `root:root` (`0644`/`0755`) so the runtime process cannot modify served `.vsix` files, binaries, or `SHA256SUMS`.
  - `agy-litellm-gateway-<env>` runs as non-root UID `65532:65532` with application files and `/app/.venv` owned by `root:root` (`0644`/`0755`).
  - `agy-eval-runner-<env>` (optional Cloud Run Gen2 job, zero IAM roles, no VPC access, no mounted secrets) **starts as `root`** solely to create isolated Linux network, PID, mount, and IPC namespaces (`unshare`) and apply `setpriv` / `prlimit` caps. Untrusted agent execution and hidden tests immediately drop privileges to UID `10001` (`agent`) and UID `10002` (`tester`) with all capabilities dropped and `--no-new-privs`, and `applyDiff` runs unprivileged. If sandbox isolation checks fail, the attempt fails closed with `infra_error`.
- **Least-privilege Secret Manager:** Terraform manages **11 core secret shells** in `modules/security` (`agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-oidc-client-secret`, `agy-session-secret`, `agy-mfa-encryption-key`, `agy-bootstrap-admin-password`, `agy-self-serve-invite-code`, `agy-broker-signing-key`, `agy-citizen-id-pepper`, `agy-client-ip-hash-salt`) plus **3 runtime secrets** in `modules/cloud_run` (`agy-redis-auth`, `agy-otel-config`, and optional `agy-mtls-edge-secret`), each suffixed with `-<env>` and granted per-secret `roles/secretmanager.secretAccessor` bindings. Additional customer-managed secrets (per-source `agy-idp-*` / `agy-oidc-*`, external provider `agy-ext-*`, SMTP password, alert webhook URL/token, optional `alert_push_token_secret_id`, and optional `AGY_BROKER_RELAY_SECRET`) require explicit prefix-validated variables. Secrets never enter Git, `admin_settings.json`, or `managed_extension_settings.json`.
- **Guarded reset job:** The destructive `agy-bootstrap-reset-job-<env>` Cloud Run Job is disabled by default (`enable_bootstrap_reset_job = false`) and requires `CONFIRM_RESET=<GCP_PROJECT_ID>` in production.
- **No static API keys on laptops:** `agy-connect` (`v2.0.0`) stores an EC P-256 device key, rotating refresh token, and `localSecret` in OS Keychain, Windows DPAPI (native Win32 syscalls), or Linux `libsecret` (file fallback is disabled unless `--allow-file-store` / `AGY_ALLOW_FILE_STORE=1` is passed). Short-lived 15-minute `agy_bt_<jwt>` tokens stay in RAM only and bind to each request with RFC 9449 DPoP proofs. Shared-host health probes use HMAC-SHA256 challenge-response (`X-AGY-Health-Nonce` -> `X-AGY-Health-Proof`) so `X-AGY-Local-Secret` is never sent to an unverified listener, and OTLP telemetry uses a derived key (`HMAC-SHA256(localSecret, "otlp")`) restricted strictly to `POST /agy-otel/*`.
- **Signed offline updates and immutable `.vsix`:** Extension and CLI automatic installs verify a detached Ed25519 signature (`SHA256SUMS.sig` / `checksums.txt.sig`) over raw `SHA256SUMS` bytes against a build-time pinned public key (`AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`). When no key is embedded, `autoUpdate` defaults to `"notify"` and automatic installs fail closed. The Control Plane serves immutable release `.vsix` artifacts; tenant host pinning is delivered via OS-managed `managed_extension_settings.json`.
- **Safe rollout defaults:** Hosted pipe-to-shell scripts (`install.sh`, `install.ps1`) return HTTP `403 PIPE_TO_SHELL_DISABLED` unless an admin explicitly opts in. MDM policy files use `0644` permissions (`root:wheel` / `root:root`) or language-neutral Windows SID ACLs (`*S-1-5-18:F`, `*S-1-5-32-544:F`, `*S-1-5-32-545:R`) and never contain personal API keys. Legacy `client/loopback_helper/` and `client/setup/setup_laptop_*` scripts were retired in `v2.0.0`.

## Production hardening checklist

Complete these steps before opening a production environment to users:

1. **Use HA sizing, pinned digests, and remote state:** Deploy with `--sizing ha_prod` and `--oidc-enforce true` (or `auth_mode = "gcp_identity"` with IAP restricted to corporate groups). Pin `LITELLM_BASE_IMAGE` to an immutable `@sha256:` digest, and store Terraform state in a versioned, access-restricted GCS bucket (using Terraform `>= 1.11` write-only secret attributes so secrets stay out of state).
2. **Protect the network edge:** In `multi_device` mode, enable the External ALB and Cloud Armor WAF (with rate limiting across `/v1/*`, `/v1beta/*`, `/agy-broker/*`, `/agy-otel/*`, `/scim/*`, and `/api/v1/auth/`, Adaptive Protection, and IP allowlisting where applicable). For environments that cannot expose public endpoints, deploy `MODE=internal_vpc`.
3. **Close Phase 1 static keys and enforce `v2.0.0` clients:** Set `allowPhase1StaticKeys = false` once `agy-connect` `v2.0.0` or corporate mTLS (`enable_gateway_mtls = true`) is rolled out. Configure `AGY_UPDATE_SIGNING_PRIVATE_KEY_B64` and `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64` before enabling automatic client updates. Verify the live deployment with `make verify-prod ENV=prod` (`scripts/verify.sh --prod-safe`).
4. **Separate FinOps, SOC, and sync permissions:** Assign dedicated IAM groups to `FINOPS_VIEWER_GROUP_EMAIL` and `SOC_AUDIT_GROUP_EMAIL`. Map `agy-idp-sync-sa-<env>` to `directory_sync` in `OIDC_SERVICE_ACCOUNT_ROLES` (and any weekly digest SA to `finops_digest`). Set `ENABLE_CONSOLE_SOC_AUDIT_VIEWER="false"` if analysts must query `ag_audit_prompts` directly in BigQuery rather than through the console. Keep `enable_model_garden_management = false` in `ha_prod` unless in-console partner API enablement is approved.
5. **Confirm data residency and CMEK:** Configure `secret_replication_locations` to your approved regions (instead of automatic global replication), set `vertex_default_location` when single-region LLM inference is required, and attach CMEK keys to Cloud SQL (including any DR replica), Memorystore Redis, `ag_finops`, `ag_audit_prompts`, and Pub/Sub where required by policy.
6. **Verify BigQuery partition expiration on upgraded installs:** Deployments upgraded from pre-Wave-0 versions must clear any inherited table-level expiration on `ag_audit_prompts.prompt_audit_events` (`ALTER TABLE \`<project>.ag_audit_prompts.prompt_audit_events\` SET OPTIONS (expiration_timestamp = NULL);`) so only expired partitions drop.
7. **Keep reset and break-glass controls off:** Keep `enable_bootstrap_reset_job = false` and `allow_bootstrap_recovery = false` outside explicit, audited emergencies.
8. **Follow safe secret rotation rules:** Rotate `agy-litellm-master-key`, `agy-session-secret`, `agy-oidc-client-secret`, `agy-broker-signing-key` (or dual-key `BROKER_SIGNING_KEYS_JSON`), `agy-pg-password`, and `agy-client-ip-hash-salt` on your standard schedule, then roll a fresh Cloud Run revision.
   - **Never rotate `agy-litellm-salt-key` (`LITELLM_SALT_KEY`)** once LiteLLM has encrypted keys in PostgreSQL.
   - **Never rotate `agy-mfa-encryption-key` (`MFA_ENCRYPTION_KEY`) without a migration plan**, because it decrypts enrolled TOTP 2FA secrets at rest in PostgreSQL (rotating it locks out enrolled TOTP users until their 2FA is reset or re-encrypted).
   - **Never rotate `agy-citizen-id-pepper` mid-cohort**, because changing it breaks 1-citizen-1-grant deduplication hashes.
   - See [Day-2 Operations](docs/operations.md) for rotation steps and [Incident Response](docs/incident-response.md) for compromise procedures.

## Reporting a vulnerability

Do **not** open a public GitHub issue or pull request for security vulnerabilities.

1. **Primary channel:** Report issues privately through **GitHub Security Advisories** (`Security` -> `Advisories` -> `Report a vulnerability` on <https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway>).
2. **Alternative / private contact:** If you cannot access GitHub Security Advisories (for example, in an air-gapped or private enterprise fork), contact the organization's repository security maintainers directly through your established support channel or your fork's designated security contact. If you maintain a downstream fork of this repository, replace this note with your team's monitored security email address and PGP key fingerprint.

Please include:

- **Affected component:** `gateway`, `apps/api`, `apps/web`, `packages/shared`, `infra/terraform`, `infra/scripts`, `client/agy-connect`, `client/agy-connect-vscode`, `client/mdm`, `packaging`, or `eval-runner`
- **Version / commit:** Release tag (for example `v2.0.0`) or commit SHA, plus relevant deployment flags (`multi_device` vs. `internal_vpc`, `auth_mode`, `enable_gateway_mtls`)
- **Reproduction details:** Steps to reproduce or a minimal proof-of-concept request or configuration
- **Impact summary:** Expected security behavior versus observed behavior

### Triage and remediation SLAs

Severity is assessed using CVSS v3.1 adjusted for default configuration, authentication requirements, and real-world blast radius inside a customer-hosted deployment.

| Severity | Examples | Initial acknowledgment | Triage & severity confirmation | Target fix release |
| :--- | :--- | :--- | :--- | :--- |
| **Critical** | Unauthenticated RCE, auth bypass on Gateway or Control Plane, cross-tenant secret disclosure, `eval-runner` container escape | 1 business day | 24 hours | 7 calendar days |
| **High** | Authenticated privilege escalation (e.g., `developer` to `org_admin`), RBAC/SoD bypass, DPoP replay or update-signature bypass, Model Armor fail-open bypass | 2 business days | 2 business days | 30 calendar days |
| **Medium** | Scoped authorization gap within a single tier, XSS mitigated by CSP, DoS/resource exhaustion requiring auth, non-sensitive info disclosure | 2 business days | 5 business days | 90 calendar days |
| **Low** | Defense-in-depth hardening, minor header or log-hygiene issues, non-exploitable dependency alerts | 5 business days | 10 business days | Next scheduled minor release (up to 180 days) |

We follow a coordinated vulnerability disclosure window of up to **90 calendar days** from report receipt (or earlier by mutual agreement once a fix and upgrade guidance are published).
