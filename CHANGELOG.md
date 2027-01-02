# Changelog

All notable changes to AI Enterprise Gateway are documented in this file.

This project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html) for coordinated platform and workstation client releases.

## [2.0.0] - 2027-01-02

Coordinated enterprise-readiness release across Waves 0 through 5, covering emergency data-safety fixes, Control Plane API hardening, Gateway security and budget math, `v2.0.0` signed workstation clients, air-gapped web console support, infrastructure/CI supply-chain hardening, and enterprise documentation.

### Breaking changes and upgrade notes

- **BigQuery SOC audit table expiration (existing installs):** Deployments created before `v2.0.0` inherited a dataset-level `default_table_expiration_ms` on `ag_audit_prompts.prompt_audit_events`. After applying Terraform, clear the existing table expiration so only expired partitions drop:
  ```sql
  ALTER TABLE `<PROJECT_ID>.ag_audit_prompts.prompt_audit_events`
  SET OPTIONS (expiration_timestamp = NULL);
  ```
- **Secret Manager regional replication (existing installs):** New Terraform deployments default to `user_managed` secret replication in `[var.region]` (via `secret_replication_locations`). Because `google_secret_manager_secret.replication` is immutable (ForceNew), existing deployments whose secrets use `automatic` replication must pass `secret_replication_locations = []` (and `SECRET_REPLICATION_POLICY=automatic` when invoking `bootstrap_gcp.sh`). `deploy.sh` automatically detects existing `automatic` replication on `agy-pg-password-<env>` when neither variable is set and emits `secret_replication_locations = []`.
- **Model Armor default template suffix:** `bootstrap_gcp.sh` and `deploy.sh` now default `MODEL_ARMOR_TEMPLATE_ID` to `agy-enterprise-sdp-template-<env>` while `infra/terraform/variables.tf` keeps `agy-enterprise-sdp-template` for backward compatibility. Existing environments using the unsuffixed template name should pin `MODEL_ARMOR_TEMPLATE_ID=agy-enterprise-sdp-template` in `deploy.env`.
- **Terraform `>= 1.11.0` and Go `1.25`:** Terraform now requires `>= 1.11.0` (with bounded provider constraints `google`/`google-beta >= 7.20.0, < 9.0.0` and `tls >= 4.0.0, < 5.0.0`) to use `ephemeral` secret reads and write-only secret attributes. Client builds use Go `1.25`.
- **`GATEWAY_PUBLIC_HOST` required on Gateway in Cloud Run:** DPoP `htu` verification fails closed with HTTP `503` when `K_SERVICE` is set and `GATEWAY_PUBLIC_HOST` is unset. Terraform wires `GATEWAY_PUBLIC_HOST` from `var.gateway_public_url`.
- **Immutable `.vsix` and `autoUpdate` default:** The Control Plane no longer mutates `.vsix` archives or rewrites `SHA256SUMS` at request time. Tenant host pinning is delivered via OS-managed `managed_extension_settings.json`. `agyConnect.autoUpdate` now defaults to `"notify"` and refuses unsigned automatic installs unless an Ed25519 public key (`AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`) is embedded at build time.
- **Automatic trusted-host rotation removed:** `allowTrustedHostRotation` was removed from the extension auto-updater. Update `managed_extension_settings.json` (or `agyConnect.trustedBrokerHosts`) before migrating to a new custom domain.
- **Retired legacy client helpers:** `client/loopback_helper/` and `client/setup/setup_laptop_*.{sh,ps1}` have been removed. Use `agy-connect` (`v2.0.0`), the IDE extension (`agy-connect.vsix`), or the MDM rollout kits in `client/mdm/`.
- **Legacy `GET` partner SSO removed:** `GET /api/v1/auth/partner/sso?assertion=` now returns HTTP `410 DEPRECATED_GET_ASSERTION`; use `POST`.
- **Query-string alert tokens rejected:** `POST /api/v1/internal/alerts/ingest` rejects `?token=` query parameters with HTTP `401 QUERY_TOKEN_NOT_ALLOWED`.
- **In-process `node:vm` eval execution disabled in production:** Evaluations in `NODE_ENV=production` require `agy-eval-runner-<env>` (`EVAL_RUNNER_REQUIRED`).
- **Default `ha_prod` guardrails:** `deploy.sh` requires a remote GCS Terraform backend and a `@sha256:`-pinned `LITELLM_BASE_IMAGE` when `SIZING="ha_prod"`. `cloud_run_deletion_protection` defaults to `true` in `ha_prod` (and `false` in `pilot`). `enable_model_garden_management` defaults to `false` in `ha_prod`. `OIDC_SERVICE_ACCOUNT_ROLES` defaults `agy-idp-sync-sa-<env>` to `directory_sync` instead of implicit `org_admin`.
- **File-based credential store opt-in:** `agy-connect` disables `EncryptedFileStore` unless `--allow-file-store` or `AGY_ALLOW_FILE_STORE=1` is passed explicitly.

### Wave 0: Emergency data-safety and hardening

- Switched `ag_audit_prompts` from `default_table_expiration_ms` to `default_partition_expiration_ms` with a Terraform test guard.
- Configured Memorystore Redis with `maxmemory-policy = noeviction` and added an `evicted_keys > 0` Cloud Monitoring alert.
- Tightened `.gitignore`, `.dockerignore`, and the Cloud Build ignore file in `deploy.sh` to exclude `.env*`, `certs/`, `*.key`, `*.pem`, `*.p12`, `*.pfx`, `*.srl`, `*.tfvars`, and `infra/terraform/backend.tf`.
- Replaced leaked test hostnames in `extension.test.mjs` with synthetic placeholders and added a CI hygiene guard.
- Disabled in-process `node:vm` evaluation execution in production, pinned `modelArmorTemplateId` to the deployment project, added `redirect: 'error'` and strict DLP template validation, hardened OIDC SA JWKS verification (`email_verified` and strict `email`), blocked non-`org_admin` identity-binding edits and self-decisions in access reviews, prevented SCIM `externalId` takeover with transactional uniqueness checks, and enforced default-deny routing and handler-level `401`/`403` guards in `apps/api/src/server.ts`.
- Authenticated `X-AGY-Broker-Relay` setup calls via `X-AGY-Relay-Secret`, added `private, no-store` and `Vary` headers, and required verified SHA-256 checksums and matching versions on external release manifest redirects.
- Hardened MDM installer shell scripts (safe `mktemp`, `launchctl asuser` / `runuser`, `.agy-recommended` preservation, `icacls` exit-code checks) and prevented green Guardrails banners when Model Armor is unavailable, observe-only, or disabled.

### Wave 1: Control Plane API auth, RBAC, multi-IdP, budgets, and storage

- Blocked `AUTH_MODE=dev_open` in production unless both `ALLOW_INSECURE_DEV_OPEN_IN_PROD=true` and `TRUST_IAP_HEADERS=true` are set.
- Hardened IAP ES256 JWT assertion checks, required `BROKER_SIGNING_PRIVATE_KEY_PEM` in production, tightened refresh-token previous-hash grace window to 60 seconds with reuse detection, rotated browser sessions on MFA verification, upgraded MFA recovery codes to 16 characters, and removed the MFA lockout oracle.
- Tightened SAML 2.0 ACS validation (signed bearer `SubjectConfirmation`, `InResponseTo` bound via `agy_saml_state`, bounded replay TTL) and OIDC/Entra/multi-IdP verification (`email_verified` on `generic_oidc` JIT, `tid` checks, `subject_mismatch_for_email` guards, issuer normalization).
- Routed outbound IdP, Model Garden, webhook, and WIF calls through `safeFetchPublicHttps` with DNS-pinned transport and header stripping on cross-origin redirects.
- Required explicit expiry and non-empty valid scopes on admin PAT creation; added `isSameActorOrOwner` so PATs cannot bypass Segregation of Duties or peer `bu_admin` checks.
- Stripped security-setting fields from `/api/v1/ops/import-config` unless `applySecuritySettings=true`.
- Added immediate `revoked_before` vs. JWT `iat` enforcement for service accounts and fixed `revocation_outbox` draining (`redis_revoke_device`, `litellm_delete_key`) with error propagation so failed revocations retry instead of dropping.
- Added immutability triggers (`UPDATE`, `DELETE`, `TRUNCATE`) on `admin_audit_events` gated on `app.allow_audit_purge = 'on'`, added `schemaParity.test.ts`, forwarded `pgCaCert`/`pgSslMode` across all API and job entrypoints, encrypted webhook URLs at rest (`enc:wh:v1:`), enforced SMTP TLS verification, and enforced fail-closed PostgreSQL advisory locking across IdP auto-sync.

### Wave 2: Gateway security, Model Armor, budget math, and telemetry

- Extended `gateway/redis_budget.lua` (and `FALLBACK_LUA_SCRIPT` verbatim) to return 5-scope `min_remaining_micro` and `min_remaining_scope` (11-element tuple), required non-empty `bu_monthly`/`team_monthly` hashes (honoring explicit `monthly_uncapped`), and guarded against `NaN`/`inf` and negative reservations.
- Anchored mutable `custom_auth.py` state in `sys.__dict__` for `exec_module` safety, added single-flight JWKS refresh lock + cooldown, required `GATEWAY_PUBLIC_HOST` in production for DPoP `htu`, enforced team revocation/expiry on primary and secondary teams for DPoP and mTLS, enforced per-tool `allowed_paths` and optional `tool_id` claims, folded repeated `X-Forwarded-For` headers, validated `nbf`/future `iat`, and scoped DPoP `jti` replay keys by `did`.
- Added pre-auth `401` and body-size (`413`) guards before buffering effort-suffixed GenAI requests, tightened `/v1beta/models/` and `/v1beta1/models/` allowlists to anchored 3-action regexes, removed unused `/agy-otlp/`, sanitized protobuf and JSON OTLP traces (overwriting `enduser.id`/`user.id` with authenticated `user_id`), hardened `/agy-internal/model-probe` with DNS pinning, and mapped GitHub Copilot built-in tools out of `"other"`.
- Expanded Model Armor prompt scanning to tool declarations, tool calls/args, reasoning blocks, dict keys, code execution output, and chunked `inlineData` (up to 16 MiB) with cross-part boundary overlap scanning. Expanded response scanning across Anthropic, GenAI, and Responses API streams, stripped response logprobs outside `observe_only`, capped streaming buffers, and stopped caching `sanitized_text` in Redis for `MASKED` verdicts.
- Replaced the abrupt output-token reservation cliff with a monotonic dynamic cap, scoped `agy:cache_share` by `(user_id, conv_id, norm_model, prompt_prefix_hash)`, added conservative `googleSearch` reservation, decoupled `fail_closed_on_redis_error` so security checks never fail open, enforced `egress_boundary` on fallbacks, stripped caller override fields (`guardrails`, `api_base`, `vertex_*`), added a 3600s settlement watchdog, and batched BigQuery inserts (50 rows / 0.5s, 4 workers) with dropped-row logging and Redis counters.
- Updated `gateway/entrypoint.sh` to support `STRICT_DATA_RESIDENCY`, unset `PGPASSWORD` after building `DATABASE_URL`, and honor `DISABLE_SCHEMA_UPDATE=true`. Synced `db/bigquery_views.sql` with Terraform.

### Wave 3: Workstation clients `v2.0.0`, signed auto-update, and MDM overhaul

- Coordinated `v2.0.0` version bump across `client/agy-connect-vscode/`, `client/agy-connect/`, `apps/api/src/config.ts`, `apps/api/Dockerfile`, and `distribution-e2e.yml`, and upgraded Go to `1.25`.
- Implemented fail-closed offline Ed25519 signature verification over `SHA256SUMS` (`SHA256SUMS.sig` / `checksums.txt.sig`) in both JS (`autoUpdater.js`) and Go (`update.go`) using build-time pinned `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`. Renamed the Cosign blob signature to `SHA256SUMS.cosign.sig` and added `require_signing` in `release-client.yml`.
- Added OS-managed `managed_extension_settings.json` enforcement (rejecting symlinks and group/world-writable files or parent directories on POSIX; verifying owner SID on Windows) with strict intersection for user `trustedBrokerHosts`.
- Replaced raw health-probe secret transmission with 2-step HMAC-SHA256 challenge-response (`X-AGY-Health-Nonce` -> `X-AGY-Health-Proof`) and issued an OTLP-only derived key (`HMAC-SHA256(localSecret, "otlp")`) restricted to `POST /agy-otel/*`.
- Hardened loopback proxy routing (rejected encoded path delimiters, validated `Host`/`Origin` host and port, added idle timeouts and a 64-connection cap, rejected UNC paths, preserved `NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE` and VS Code proxy settings, `O_NOFOLLOW` writes, shared `~/.config/antigravity/refresh.lock`, 60s owner-window session lease heartbeat).
- Added a shared JS/Go golden conformance suite (`client/conformance/fixtures.json`).
- Implemented `agy-connect service install|uninstall|status` (LaunchAgent, systemd user unit with `MemoryMax=512M`, non-admin Windows Scheduled Task) and `agy-connect print-key --surface ...`, switched Windows DPAPI/`MessageBox`/env helpers to native Win32 syscalls (CLM-safe), and updated `icacls` to language-neutral SIDs (`*S-1-5-18`, `*S-1-5-32-544`, `*S-1-5-32-545`).
- Overhauled Jamf, Intune, and Ansible MDM kits with `agy-connect service install`, real detection scripts, `-Type ExpandString` Active Setup, conditional `allowManagedMcpServersOnly`, and `export_windows_scep_cert.ps1` ACL fixes. Added `persist-credentials: false` across workflow checkouts.

### Wave 4: Web console scale, accuracy, air-gap fonts/CSP, and multi-tool UX

- Removed external Google Fonts links and bundled `@fontsource/inter`, `@fontsource/jetbrains-mono`, and `@fontsource/noto-sans-thai` as external `.woff2` assets (no `data:font/` inlining); tightened `BROWSER_CSP_POLICY` to `font-src 'self'` and `img-src 'self' data:`.
- Coalesced concurrent `401` session refreshes with monotonic `sessionGenRef` and `AbortController` guards; tightened `EXECUTIVE_REPORT_CSP_POLICY` with `sandbox allow-modals` and opened HTML reports via verified same-origin URLs instead of `blob:` URLs; added `allowJson` safe downloads and React error boundaries across routes, tabs, and charts.
- Removed 1,000-10,000+ user frontend bottlenecks: `?includeItems=false` on access reviews, single-pass server-side filtering in `listInbox()`, server-side `buId` filtering on alert logs/CSV, `from`/`to` forwarding on tool analytics, and 32 `SearchableSelect` replacements for native `<select>` lists.
- Split lazy-loaded chunks for `copy.th.ts` and secondary tabs on `ModelsPage`, `BudgetsPage`, `CostsPage`, and `AccessPage` (zero chunks over 500 kB).
- Added per-protocol routing chips, `App` (`clientSurface`) filters, `Codex (VS Code)` labeling, inline `LoadError` banners, synchronous `DisplayCurrencyProvider` updates, focus traps and `Escape` stacks on drawers/dialogs, OS-aware `Ctrl+K` / `Cmd+K`, and dark-mode vendor icon contrast. Removed 8 unreachable files.

### Wave 5: Infrastructure, CI/CD, supply chain, `eval-runner`, licensing, and docs

- Pinned base and sidecar container images (`litellm`, `uv`, `node`, `golang`, `otelcol-google`) to immutable `@sha256:` digests; changed runtime application files and `/app/client-downloads` to `root:root` ownership (`0644`/`0755`); added `gateway/Dockerfile` `HEALTHCHECK` and `gateway/.dockerignore`; added opt-in pinned version and SHA-256 enforcement in `eval-runner/Dockerfile`.
- Hardened `docker-compose.yml` to bind published ports to `127.0.0.1:`, split the `litellm` database from `agy_control_plane`, and pass Redis auth via `REDISCLI_AUTH`.
- Expanded `.github/workflows/ci.yml` (`@agy/shared test`, `pnpm typecheck`, all extension and conformance tests, ShellCheck across all tracked `.sh` files, 4-file version parity, 3 Dockerfile smoke builds, Terraform `1.11.4`, timeouts, concurrency, `persist-credentials: false`), pinned `ovsx@1.5.1` in `release-client.yml`, and added `.github/workflows/security.yml` (CodeQL, Trivy, `pnpm audit`, `govulncheck`, Gitleaks, `tflint`), `.github/workflows/release-containers.yml` (Trivy, Syft SBOM, Cosign), and `.github/dependabot.yml`.
- Updated npm overrides in `package.json` (`pnpm-lock.yaml`) for `minimatch`, `@isaacs/nonrecursive-glob-match`, `glob`, and `tar`.
- Upgraded Terraform to `>= 1.11.0` with bounded provider ranges, write-only secret attributes, optional standalone External ALB + Cloud Armor WAF for Gateway and Control Plane, extended WAF rate limits and coding-prompt exclusions, scoped `agy-cloudbuild-sa`, `^agy-` secret-ID validations, regional Secret Manager replication and optional CMEK expansion, `cloud_run_deletion_protection`, `bq_require_partition_filter`, `cpu_idle = false` on `otel-collector`, `PG_CA_CERT` (`verify-ca`), optional LiteLLM Prisma pre-rollout migration job, `apps/api/src/finopsDigestJob.ts`, Cloud Monitoring SLOs/alerts/dashboard, and operational script fixes (including the 5 missing GCP APIs in `bootstrap_gcp.sh`).
- Hardened `eval-runner` with per-attempt `prlimit`/`ulimit` caps, fail-closed IPC namespace checks, cached/bounded `GET /v1beta/models`, file/secret-backed `EVAL_RUN_TOKEN` delivery, private pipe FD for the Python test sentinel, unprivileged `applyDiff`, `0o660` Unix socket permissions, strict `/dev/mqueue` cleanup, and upstream socket timeouts.
- Restored the canonical 201-line Apache License 2.0 text in `LICENSE`, updated `package.json` license/description metadata, expanded `THIRD_PARTY_NOTICES.md`, corrected `SECURITY.md` with Supported Versions and severity-based SLAs, added 7 enterprise operations/compliance guides under `docs/`, and refreshed all existing guides to `v2.0.0`.

## [1.1.0] - 2026-12-24

Initial tagged public release (`agy-connect` `v1.1.0` ES256 + RFC 9449 DPoP broker, zero-static-key onboarding, and split-plane BigQuery telemetry). Intermediate capabilities merged between `v1.1.0` and `v2.0.0` (including GitHub Copilot Chat and CLI, Claude Code, OpenAI Codex, Model Evaluations, dynamic Model Garden MaaS discovery, laptop safety policies, project budgets, and the `AI Enterprise Gateway` rebrand) are consolidated into the `2.0.0` release.
