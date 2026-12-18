# Infrastructure, Architecture, and Security

Architecture, Terraform modules, IAM boundaries, Zero-Key-Exposure (G2C) DPoP authentication, honest threat model, IAP relay, ingress modes, and runtime budget and Model Armor enforcement for Google Cloud deployments.

## System Topology

A deployment separates administration, inference proxying, private state, and observability inside one GCP project:

- **Control Plane (`agy-control-plane-<env>`):** Cloud Run service (`2 vCPU`, `2 GiB` RAM, min `1`, max `5`, `300s` timeout, VPC egress `ALL_TRAFFIC`, `startup_probe` on `/healthz`, `liveness_probe` on `/livez` so transient Redis blips never crash-loop the service). Serves the Fastify API (`/api/*`), compiled React Admin UI and **My Workspace** portal (`/` and `/?mode=portal` with English `en` / Thai `th-TH` i18n and strict browser security headers: `CSP`, `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `Cache-Control: no-store` on `/api/*`), OIDC Auth Code with PKCE SSO (Entra ID, Google Workspace, Okta, ThaID), Partner Federation handoff (`/api/v1/auth/partner/*`), ES256 Device Token Broker (`/api/v1/broker/*`), sanitized Tenant Config Export/Import (`/api/v1/ops/{export,import}-config`), distribution manifest and client downloads (`/api/v1/setup/*`), live IdP directory sync (supporting `?dryRun=true`), and live BigQuery REST queries (`apps/api/src/services/bigqueryTelemetry.ts`). Passes `PROMPT_AUDIT_RETENTION_DAYS` and optional `OIDC_SERVICE_ACCOUNT_ROLES` from Terraform. Its multi-stage Dockerfile (`apps/api/Dockerfile`) cross-compiles all 6 zero-dependency Go 1.24 `agy-connect` binaries in Stage 1, packages `agy-connect.vsix` and Linux `.deb`/`.rpm` installers (`amd64` + `arm64`) with unified `SHA256SUMS` in Stage 2, and copies `/client-downloads` into the nonroot runtime stage at `/app/client-downloads`.
- **Control Plane Jobs:** In `multi_device` mode (or whenever Cloud Run IAP is enabled), `agy-idp-directory-sync-job-<env>` runs the scheduled 15-minute IdP directory sync. The destructive on-demand Cloud Run v2 Job `agy-bootstrap-reset-job-<env>` is gated off by default (`enable_bootstrap_reset_job = false`) and should only be enabled explicitly in pilot/staging environments.
- **LiteLLM Data Plane (`agy-litellm-gateway-<env>`):** Cloud Run service (`4 vCPU`, `8 GiB` RAM, min `1`, max `20`, `cpu_idle = false`, nonroot UID `65532`, `3600s` timeout, VPC egress `PRIVATE_RANGES_ONLY`). Sets `DISABLE_ADMIN_UI=true` and `NO_DOCS=True` so LiteLLM's built-in `/ui` returns HTTP `404`, and mounts `CLIENT_IP_HASH_SALT` from Secret Manager (`agy-client-ip-hash-salt-<env>`). The 60-minute timeout prevents Cloud Run from cutting off long agentic SSE turns. Mounts `gateway/custom_auth.py` (mTLS + ES256/DPoP broker auth), `gateway/otel_ingest.py` (`/agy-otel/v1/{logs,traces}` OTLP telemetry receiver + allowlisted `/agy-broker/*` IAP relay), and an `otelcol-google:0.166.0` sidecar (`1 vCPU`, `512 MiB`, `127.0.0.1:4318`) exporting trace-only spans to Cloud Trace.
- **Private VPC state:** Cloud SQL PostgreSQL 16 (`agy-budget-pg-<env>`) and Memorystore Redis 7.2 (`agy-budget-redis-<env>`) sit on a Private Service Access `/16` range with no public IPs. PostgreSQL hosts `litellm` (virtual keys) and `agy_control_plane` (hierarchy, cohorts, enrolled devices, partner configs, policies, IdP config, top-ups) with `ENCRYPTED_ONLY` SSL and PITR backups. Memorystore requires AUTH and `SERVER_AUTHENTICATION` CA-verified TLS.
- **Split-Plane BigQuery:** FinOps analysts and SOC investigators read separate datasets with distinct IAM, encryption, and retention rules so chargeback reporting never exposes prompt text.

### Split-Plane BigQuery isolation

| Attribute | Plane A: `ag_finops.inference_usage_events` | Plane B: `ag_audit_prompts.prompt_audit_events` |
| :--- | :--- | :--- |
| Contents | Metadata only: timestamps, `request_id`, `trace_id`, hierarchy IDs, `user_email`, `client_surface`, `auth_method`, requested/served model, `budget_action`, `triggered_scope`, token counts, `estimated_usd`, `latency_ms`, `ttft_ms`, `budget_check_ms`, `model_armor_ms`, `tool_call_count`, `tool_names_json`, `declared_tool_count`, `tool_schema_est_tokens`, `http_status`, `error_code`. Companion table `ag_finops.tool_usage_events` (plus coalesced view `ag_finops.v_tool_usage_unified`) stores metadata-only per-tool executions from Layer 1 Gateway wire extraction and Layer 2 `/agy-otel/v1/{logs,traces}` OTLP ingestion | Redacted audit payload: `request_id`, `trace_id`, `user_email`, `bu_id`, `team_id`, `served_model`, `model_armor_verdict` (`PASS`, `MASKED`, `BLOCKED`), `detected_findings`, `redacted_prompt_json`, `redacted_response_text`, `client_ip_hash` |
| Raw prompts or code | Never stored | Never stored raw; written only after Model Armor SDP sanitization |
| Encryption | Google-managed | Cloud KMS CMEK (`agy-soc-prompt-audit-key`, 90-day rotation) |
| Partitioning and clustering | Daily `DATE(event_ts)`; clustered by `org_id, bu_id, team_id, served_model` | Daily `DATE(event_ts)`; clustered by `bu_id, user_email, model_armor_verdict` |
| Retention | Indefinite | Partition expiration (`prompt_audit_retention_days`: `deploy.sh` sets `30` in `pilot`, `90` in `ha_prod`; Terraform default `90`) |
| Readers | `control_plane_sa`, `finops_viewer_group_email`, optional `admin_user_email` | `soc_audit_group_email`, optional `admin_user_email`, and `control_plane_sa` only when `enable_console_soc_audit_viewer = true` |

Set `enable_console_soc_audit_viewer = false` for air-gapped SOC setups where the Control Plane service account must hold zero BigQuery or KMS read access on `ag_audit_prompts`.

---

## Government-to-Citizen (G2C) Zero-Key-Exposure Architecture

Distributing long-lived `sk-...` API keys to thousands of employees or public citizens guarantees leaked keys in Git repos, shell history, and resold credential markets. The Zero-Key-Exposure Token Broker replaces static keys end-to-end with hardware/OS-protected device keys, sender-constrained RFC 9449 DPoP proofs, and 15-minute RAM-only tokens.

```mermaid
flowchart LR
    IDE["Antigravity App / CLI / VS Code\n(apiKey: local-broker-managed\n+ X-AGY-Local-Secret)"]
    CLI["agy-connect (127.0.0.1:8787)\n- P-256 key + rotating RT in OS Keychain\n- 15m agy_bt_JWT strictly in RAM\n- Per-request RFC 9449 DPoP signer"]
    GW["LiteLLM Gateway\n- Verifies ES256 JWT via agy:broker:jwks\n- Verifies DPoP cnf.jkt, htm, htu, ath, jti\n- Checks agy:revoked:device:did (sub-1s)\n- Runs Redis Lua caps + Model Armor"]
    CP["Control Plane Broker\n- ES256 P-256 signer (Secret Manager)\n- PKCE / Partner bootstrap enrollment\n- Rotating RT reuse family revocation"]
    VTX["Vertex AI Model Garden\n& BigQuery ag_finops"]

    IDE -->|"Inference (/v1beta/*)\n& OTLP (/agy-otel/*)"| CLI
    CLI -->|"Bearer agy_bt_JWT\n+ DPoP ES256 proof"| GW
    CLI -.->|"POST /token (DPoP, RT)\nvia /agy-broker/* relay or direct"| CP
    GW --> VTX
```

### How static `sk-...` keys are eliminated end-to-end

1. **On-device P-256 keypair in OS secure storage (`client/agy-connect/`):** During `agy-connect login`, the zero-dependency Go binary generates an EC P-256 keypair locally. The private key never leaves the workstation and is stored (alongside the rotating refresh token and a random 32-byte `localSecret`) in **macOS Keychain** (`com.antigravity.connect`), **Windows CurrentUser DPAPI** (`%LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi`), or **Linux `libsecret`** (`secret-tool`, falling back to AES-256-GCM at `~/.config/antigravity/credentials.enc` `0600` on headless SSH/VDI hosts).
2. **Sender-constrained enrollment (`apps/api/src/routes/broker.ts`):** Enrollment binds the device's RFC 7638 JWK Thumbprint (`jwkThumbprint`) either through PKCE `S256` + authenticated browser approval (`POST /device/start` -> `/?mode=approve-device` -> `POST /device/complete`) or via a 5-minute single-use Partner Portal bootstrap code (`POST /device/complete-bootstrap`). Max active devices per user (`maxDevicesPerUser`, default `2`, range `1–10`) automatically evicts the oldest enrollment in both PostgreSQL and Redis.
3. **15-minute RAM-only `agy_bt_<es256-jwt>` access tokens:** The Control Plane signs short-lived tokens (`alg: "ES256"`, `typ: "at+jwt"`, `iss: "agy-control-plane"`, `aud: "agy-gateway"`, default TTL `900s`, configurable `300–3600s`) embedding `sub`, `email`, `org_id`, `bu_id`, `team_id`, `did`, `jti`, `cnf.jkt`, and optional `cohort_exp`. `agy-connect` keeps `agy_bt_<jwt>` strictly in process RAM — never in `config.json`, `gateway.env`, or Keychain — and performs a single-flight refresh 2 minutes before expiry.
4. **Rotating refresh tokens with reuse family revocation:** Every `POST /token` rotates `refresh_token_hash` (stored SHA-256 hashed in PostgreSQL) and retains `prev_refresh_token_hash`. If a stolen previous refresh token is replayed, the broker immediately rejects with HTTP 401 `TOKEN_REUSE_DETECTED` and revokes the entire `refresh_family_id` in PostgreSQL and Redis.
5. **Per-request RFC 9449 DPoP verification (`gateway/custom_auth.py`):** For every upstream call, `agy-connect` signs a fresh `DPoP: <dpop+jwt>` proof containing `htm` (HTTP method), `htu` (exact URL without query/fragment), `ath` (`base64url(SHA-256(accessToken))`), `iat` (`±120s`), and a unique `jti`. The Gateway verifies the ES256 broker token against cached public JWKS (`agy:broker:jwks`, 60s TTL + 1x instant cache-miss reload on unknown `kid`), verifies `cnf.jkt == thumbprint(dpop.jwk)`, checks uncached Redis device revocation (`agy:revoked:device:<did>`), enforces replay protection via atomic `SET agy:dpop:jti:<sha256> 1 EX 180 NX`, and checks live user `status` and `cohort_expires_at` in `agy:user_id:<sub>`.
6. **Hardened loopback proxy & zero-key OTLP telemetry (`client/agy-connect/proxy.go`):** `agy-connect serve` binds exclusively to `127.0.0.1:8787`, rejects non-loopback `Host` headers (DNS rebinding), blocks cross-site `Sec-Fetch-Site` and foreign `Origin` headers (CSRF), rejects path traversal, and requires a constant-time match on `X-AGY-Local-Secret`. Antigravity's native OTLP client telemetry points at `ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel` with `X-AGY-Local-Secret`; `agy-connect` strips the local secret, attaches the RAM-only `agy_bt_<jwt>` + freshly signed DPoP proof, and forwards to `<GATEWAY_URL>/agy-otel/v1/{logs,traces}`. No static key is needed even for client telemetry.

### Honest 5-Layer Threat Model & Anti-Abuse Architecture

No client-side control on an unmanaged personal laptop is invincible against a user with root/debugger privileges on their own machine. The architecture is intentionally layered so that **financial blast radius, identity fraud, and data leakage remain bounded server-side** even when a workstation is untrusted:

| Layer | Controls Implemented | What It Prevents | Honest Residual Risk & Boundary |
| :--- | :--- | :--- | :--- |
| **Tier 0 *(Optional Companion)*** — Zero-Local-Footprint Hosted Workspace | Run Antigravity inside managed **Google Cloud Workstations** or browser-based VDI inside your VPC (no local binary or token on personal citizen devices) | Eliminates endpoint malware, local proxy tampering, and unmanaged BYOD egress completely | Adds per-active-hour Cloud Workstations compute cost; choose Tier 0 when program policy forbids local code/IDE execution on citizen-owned devices |
| **Layer 1** — Identity, Sybil & Cohort Lifecycle | Direct ThaID / National Digital ID OIDC (`pid` -> peppered HMAC-SHA256 `citizen_id_hash`, raw ID never stored), `requireCitizenIdDedup`, single-use `jti` Partner Assertions (`<= 300s`), `maxDevicesPerUser` (default `2`), `team.expiresAt` cohort expiry, optional reCAPTCHA Enterprise | Multi-account Sybil farming ("1 citizen claiming 50 free grants"), expired cohort tail spend, replayed partner handoffs, raw national ID leakage under PDPA | A compromised partner signing key or a citizen sharing their live ThaID biometric approval can still enroll 1 identity's quota; protect partner signing keys in HSM/KMS and alert on anomalous partner mint volume |
| **Layer 2** — Zero-Key-Exposure & Sender-Constrained DPoP | Pure-Go `agy-connect`, OS Keychain / DPAPI / `libsecret` P-256 key, 15m RAM-only `agy_bt_<jwt>`, per-request RFC 9449 DPoP (`cnf.jkt`, `ath`, `jti` 180s Redis anti-replay), rotating refresh tokens with reuse family kill-switch | Accidental `sk-...` key leaks in Git commits / `.env` / shell history, passive bearer token theft or resale (a copied `agy_bt_` token is useless without the device's P-256 private key), offline token replay | On an unmanaged personal machine where the user holds OS admin/debugger privileges, local malware or a determined owner can still send requests through the local loopback proxy or inspect process memory while active — Layer 4 caps the dollar impact |
| **Layer 3** — Loopback & Client Surface Friction | `127.0.0.1`-only listener, DNS-rebinding `Host` check, CSRF `Origin`/`Sec-Fetch-Site` check, path-traversal guard, per-install `X-AGY-Local-Secret`, optional `enforceAntigravityClientOnly` (`agy:ops:settings.enforce_antigravity_client_only` restricting paths to `/v1beta/`, `/v1beta1/`, `/v1internal:`, `/agy-otel/`, `/models` + Antigravity client headers) | Malicious browser tabs calling `127.0.0.1:8787`, cross-user local snooping, casual scripting or dropping credentials into third-party OpenAI wrappers | HTTP headers (`User-Agent`, `X-Goog-Api-Client`) can be forged by a local proxy/script on an unmanaged device; treat `enforceAntigravityClientOnly` as abuse friction, not cryptographic client attestation |
| **Layer 4** — Real-Time Economic Blast-Radius Containment | Atomic 5-scope micro-USD Redis Lua engine (`user_daily`, `user_monthly`, `team_monthly`, `bu_monthly`, `org_monthly`), 90% auto-downgrade to `gemini-4-hydrogen`, 100% fail-closed HTTP 429, strict model allowlist intersection (`Org ∩ BU ∩ Team ∩ User`), TPM/RPM/`maxParallelRequests` rate limits | Runaway agent loops, credential-abuse bill spikes, unauthorized Frontier model burn, cohort budget overruns — enforces a strict mathematical ceiling even if an endpoint is fully compromised | A compromised citizen device can still consume up to that single user's daily/monthly cap (e.g., `$5/day`, `$25/month`) before hitting HTTP 429; size citizen cohort daily caps tightly |
| **Layer 5** — Content Safety, `<1s` Revocation & Split-Plane Audit | Inline regional Model Armor (prompt injection/jailbreak + Cloud DLP 11-InfoType SDP masking), uncached Redis `agy:revoked:device:<did>` kill-switch (`<1s`), instant user suspension (`agy:user_id:<id>`), split-plane BigQuery (`ag_finops` vs. CMEK `ag_audit_prompts`), Cloud Trace waterfalls | Prompt injection abuse, PII/credential exfiltration, lingering access on lost/stolen laptops, FinOps exposure of sensitive prompts | Requires `BUDGET_FAIL_OPEN=false` and `MODEL_ARMOR_FAIL_ON_ERROR=true` (both default); tune Model Armor PI confidence and custom DLP templates for local-language PII if required |

### IAP `/agy-broker/*` Relay Architecture

In `multi_device` deployments with Google Cloud Identity (`auth_mode = "gcp_identity"` / `enable_control_plane_iap = true`), Cloud Run built-in IAP protects the Control Plane (`agy-control-plane-<env>`). Because `curl .../install.sh`, `irm .../install.ps1`, binary downloads, and headless `agy-connect` background DPoP refreshes cannot attach Google browser IAP cookies, the LiteLLM Gateway exposes an **allowlisted relay** under `/agy-broker/*` (`gateway/otel_ingest.py` `BrokerRelayProxy`):

- **Automatic endpoint resolution:** Whenever `trustIapHeaders` is true or `authMode == "gcp_identity"`, the Control Plane's `resolvePublicEndpoints()` automatically emits `brokerPublicUrl = <GATEWAY_URL>/agy-broker` and `setupBaseUrl = <GATEWAY_URL>/agy-broker/setup` inside installer scripts, partner handoff responses, and MDM bundles. When IAP is off (for example `oidc_sso` or `internal_vpc` without IAP), clients can talk directly to `<CONTROL_PLANE_URL>/api/v1/broker` and `/api/v1/setup` (though `/agy-broker/*` works there too).
- **Upstream authentication:** `BrokerRelayProxy` fetches and caches (45-minute TTL) a GCE Metadata Server Cloud Run IAM ID token for `CONTROL_PLANE_IAM_AUDIENCE` as `agy-gateway-sa-<env>`, strips any inbound `Authorization`/`Cookie` headers (forwarding the caller's `agy_bt_...` token in `X-AGY-Broker-Access-Token` exclusively on `/agy-broker/me/usage`), preserves `DPoP`, `Content-Type`, `Accept`, and `User-Agent`, enforces a 2 MiB body cap for JSON/script requests and a 100 MiB streaming cap for package/VSIX/binary downloads, and forwards to `CONTROL_PLANE_INTERNAL_URL`. Terraform grants `agy-gateway-sa-<env>` both `roles/run.invoker` and `roles/iap.httpsResourceAccessor` on `agy-control-plane-<env>`.
- **Strict 17-route allowlist (zero admin/approval exposure):**

| Gateway Relay Route (`/agy-broker/*`) | Upstream Control Plane Route | Purpose |
| :--- | :--- | :--- |
| `GET /agy-broker/setup/manifest` | `/api/v1/setup/manifest` | Public distribution channel flags, endpoints, and artifact SHA-256 metadata |
| `GET /agy-broker/setup/extension.vsix` | `/api/v1/setup/extension.vsix` | Streaming Antigravity IDE extension download (`.vsix`) |
| `GET /agy-broker/setup/package/{pkg_format}` | `/api/v1/setup/package/{pkg_format}` | Streaming signed OS installers (`macos-pkg`, `windows[-arm64]-msi`, `linux[-arm64]-{deb,rpm}`) |
| `GET /agy-broker/setup/checksums.txt` | `/api/v1/setup/checksums.txt` | Unified `SHA256SUMS` for binaries, `.vsix`, and OS installers |
| `GET /agy-broker/setup/binary/{os}/{arch}` | `/api/v1/setup/binary/{os}/{arch}` | Strict allowlist (`darwin\|linux\|windows` × `amd64\|arm64`, streamed) |
| `GET /agy-broker/setup/install.sh`, `install.ps1` | `/api/v1/setup/install.{sh,ps1}` | Opt-in pipe-to-shell installers (`HTTP 403 PIPE_TO_SHELL_DISABLED` by default) |
| `GET /agy-broker/setup/uninstall.sh`, `uninstall.ps1` | `/api/v1/setup/uninstall.{sh,ps1}` | Opt-in revert scripts (`HTTP 403 PIPE_TO_SHELL_DISABLED` by default) |
| `GET /agy-broker/jwks.json` | `/api/v1/broker/.well-known/jwks.json` | Public ES256 broker JWKS |
| `POST /agy-broker/device/start`, `GET /device/poll` | `/api/v1/broker/device/{start,poll}` | Start PKCE enrollment & poll approval status |
| `POST /agy-broker/device/complete`, `complete-bootstrap` | `/api/v1/broker/device/{complete,complete-bootstrap}` | Complete PKCE or Partner bootstrap with DPoP proof |
| `POST /agy-broker/token`, `POST /agy-broker/revoke` | `/api/v1/broker/{token,revoke}` | Rotating RT refresh & DPoP self-revocation |
| `GET /agy-broker/me/usage` | `/api/v1/broker/me/usage` | Strict caller-only personal usage summary (ES256 `agy_bt_` + DPoP `ath`/`jkt`/`jti`) |

`/api/v1/broker/device/approve`, `/api/v1/broker/devices`, `/api/v1/identity/*`, and all Admin/Portal endpoints are **never** exposed through `/agy-broker/*` — approving a device always requires a real human browser session directly on the Control Plane behind IAP or OIDC SSO.

### Signed Citizen Client Release Pipeline (`.github/workflows/release-client.yml`)

The Cloud Run container image builds all 6 Go binaries, `agy-connect.vsix`, and Linux `.deb`/`.rpm` packages on Linux, while macOS `.pkg` (requiring `pkgbuild`/`productbuild`/`notarytool`) and Windows WiX v4 `.msi` (requiring `wix` + Authenticode) must be built and signed on native runners. `.github/workflows/release-client.yml` runs across `macos-latest`, `windows-latest`, and `ubuntu-latest` on every `v*` tag push or manual `workflow_dispatch`, renders `ThailandGov.AgyConnect.yaml` (Winget) and `agy-connect.rb` (Homebrew), generates unified `SHA256SUMS`, and signs `SHA256SUMS` with Sigstore `cosign` keyless OIDC (`SHA256SUMS.sigstore.json`, `SHA256SUMS.sig`, `SHA256SUMS.pem`).

All signing secrets are optional so forks and staging repos can dry-run unsigned builds; before public citizen distribution, agencies configure the following GitHub Actions secrets and variables in their release repository:

#### 1. Apple Developer ID Signing & Notarization (`macos-latest`)

Requires an **Apple Developer Program** (Organization / Government) membership with both a **Developer ID Application** certificate (to sign `AgyConnect.app` with Hardened Runtime) and a **Developer ID Installer** certificate (to sign `agy-connect-macos-universal.pkg`), plus an **App Store Connect API Key** for `xcrun notarytool`:

| GitHub Secret | Format / Source |
| :--- | :--- |
| `APPLE_CERT_P12_BASE64` | Base64-encoded `.p12` export containing both Developer ID Application and Developer ID Installer certificates + private keys |
| `APPLE_CERT_P12_PASSWORD` | Export passphrase for the `.p12` archive |
| `APPLE_DEV_ID_APP` | Exact signing identity string, e.g. `Developer ID Application: Digital Government Development Agency (TEAMID1234)` |
| `APPLE_DEV_ID_INSTALLER` | Exact signing identity string, e.g. `Developer ID Installer: Digital Government Development Agency (TEAMID1234)` |
| `APPLE_NOTARY_KEY_BASE64` | Base64-encoded App Store Connect API `.p8` key (`AuthKey_<KEYID>.p8`) |
| `APPLE_NOTARY_KEY_ID` | 10-character App Store Connect Key ID |
| `APPLE_NOTARY_ISSUER_ID` | App Store Connect Issuer UUID |

`packaging/macos/build_pkg.sh` creates an ephemeral macOS keychain, signs the universal Mach-O binary and `AgyConnect.app`, builds and signs `agy-connect-macos-universal.pkg`, submits to `xcrun notarytool submit --wait`, staples the ticket via `xcrun stapler staple`, and deletes the temporary keychain and `.p8` key on exit.

#### 2. Windows Authenticode EV & Azure Trusted Signing (`windows-latest`)

To eliminate Windows Defender SmartScreen "Windows protected your PC" warnings on citizen machines, sign both the embedded `.exe` binaries and the per-user WiX v4 `.msi` installers (`packaging/windows/build_msi.ps1`):

- **Option A — Azure Trusted Signing (recommended for public agencies, zero exportable PFX):** Register an organization identity in Azure Trusted Signing, configure GitHub OIDC federated credentials for the release repository, and add an `azure/trusted-signing-action` step in `build_windows` after `.exe` and `.msi` generation. Certificates rotate automatically in HSM-backed Azure storage and carry immediate SmartScreen reputation.
- **Option B — Authenticode EV / Organization PFX via `signtool.exe` (wired out of the box):** Set `WINDOWS_SIGN_CERT_PFX_BASE64` (base64 `.pfx`) and `WINDOWS_SIGN_CERT_PASSWORD` (plus optional `WINDOWS_SIGN_TIMESTAMP_URL`, default `http://timestamp.digicert.com`). Self-hosted Windows runners attached to an HSM/smartcard token can instead set `WINDOWS_SIGN_CERT_THUMBPRINT`. The workflow deletes the temporary `.pfx` in an `if: always()` step.

#### 3. Linux GPG Package Signing & Sigstore `cosign` Verification (`ubuntu-latest`)

- **Optional `.deb` / `.rpm` GPG signatures:** Set `LINUX_GPG_PRIVATE_KEY_BASE64` (base64 ASCII-armored private key) and `LINUX_GPG_PASSPHRASE`. `nfpm` signs both `.deb` (`type: origin`) and `.rpm` packages automatically; publish the corresponding public key on your agency download page so `apt` / `dnf` can verify packages offline.
- **Automatic Sigstore `cosign` keyless OIDC provenance:** Every release run signs `SHA256SUMS` using GitHub's OIDC identity (`id-token: write`). Agencies and auditors can verify any download against the Rekor transparency log without managing static PGP keys:
  ```bash
  cosign verify-blob \
    --bundle SHA256SUMS.sigstore.json \
    --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
    --certificate-identity-regexp "^https://github\\.com/<ORG>/<REPO>/\\.github/workflows/release-client\\.yml@" \
    SHA256SUMS
  sha256sum -c SHA256SUMS --ignore-missing
  ```

#### 4. Open VSX Publisher Credentials (`agy-connect.vsix`)

1. Register your agency namespace (for example `gov-agy` or `dga-th`) on `https://open-vsx.org` and claim verified publisher ownership.
2. Update `publisher` in `client/agy-connect-vscode/package.json` and set matching `extensionPublisherId` + `extensionMarketplaceUrl` in **Gateway → Guardrails & Settings → Distribution & MDM**.
3. Create an Open VSX Personal Access Token and store it as GitHub Secret `OVSX_PAT`. On every `v*` tag push, `release-client.yml` runs `npx --yes ovsx publish agy-connect.vsix -p "$OVSX_PAT"` automatically.

#### 5. `.go.th` Custom Domain Pinning (End-to-End Anti-Phishing)

Pin your official agency domain across all three layers so citizens cannot be redirected by a forged deep link:

1. **Compile-time Go binary pinning:** Set repository variable `AGY_PINNED_BROKER_HOSTS` (or pass the `pinned_broker_hosts` input on `workflow_dispatch`) to your agency hostname pattern — for example `ai.agency.go.th,*.go.th`. `release-client.yml` injects `-ldflags "-s -w -X main.Version=<VER> -X main.PinnedBrokerHosts=<HOSTS>"` into every macOS, Windows, and Linux binary so `agy-connect enroll-uri` refuses any non-`.go.th` broker, gateway, or control-plane URL. (When building custom Cloud Run images via Docker, pass `--build-arg PINNED_BROKER_HOSTS=ai.agency.go.th,*.go.th`.)
2. **Branded download origin:** Set repository variable `AGY_OFFICIAL_DOWNLOAD_BASE_URL` (or `download_base_url` dispatch input, e.g. `https://downloads.agency.go.th/releases/v1.1.0`) so Winget (`ThailandGov.AgyConnect.yaml`) and Homebrew (`agy-connect.rb`) manifests point to your `.go.th` CDN/bucket, and set `officialDownloadDomain` in **Gateway → Guardrails & Settings → Distribution & MDM** to the same agency domain.
3. **IDE extension host allowlist:** Configure `agyConnect.trustedBrokerHosts` (e.g. `["ai.agency.go.th", "*.go.th"]`) in agency IDE policies or workspace recommendations.

---

## Terraform Modules

`infra/terraform/main.tf` composes five core modules and one opt-in module:

| Module | Resources provisioned |
| :--- | :--- |
| `modules/networking` | VPC `agy-gateway-vpc-<env>`, subnet `10.42.0.0/20` (Private Google Access), `/16` PSA range `agy-psa-range-<env>`, Cloud Router + Cloud NAT (`ERRORS_ONLY`), IAP SSH firewall (`35.235.240.0/20`). With `enable_internal_alb = true`, adds `/23` proxy-only subnet (`10.42.240.0/23`), Serverless NEGs, Regional Internal HTTPS ALB (`INTERNAL_MANAGED`, TLS 1.2 `MODERN`), and optional self-signed CA + Private Cloud DNS `corp.internal`. With `enable_gateway_mtls = true`, provisions Certificate Manager `TrustConfig`, `ServerTlsPolicy` (`REJECT_INVALID`), and External/Internal mTLS ALB headers. |
| `modules/security` | Dedicated service accounts, project IAM roles, Cloud KMS keyring `agy-governance-kr-<env>` and crypto key `agy-soc-prompt-audit-key` (`7776000s` rotation), and 10 Secret Manager secret shells with per-secret accessors. |
| `modules/data` | Cloud SQL PostgreSQL 16 (`agy-budget-pg-<env>`, `litellm` and `agy_control_plane` DBs, `agy` user) and Memorystore Redis 7.2 (`agy-budget-redis-<env>`). |
| `modules/observability` | BigQuery datasets and tables (`ag_finops` and `ag_audit_prompts`), dataset IAM bindings, Pub/Sub topic `agy-budget-alerts-<env>`, subscription `agy-budget-alerts-sub-<env>` (7-day retention, 5 delivery attempts), DLQ `agy-budget-alerts-dlq-<env>`, and 4 Cloud Monitoring SRE alert policies (`enable_monitoring_alerts = true`: Gateway 5xx, Control Plane 5xx, DLQ backlog, IdP Sync Job failure) with optional email notification channel. |
| `modules/cloud_run` | Cloud Run services (`agy-litellm-gateway-<env>`, `agy-control-plane-<env>`), runtime secrets (`agy-redis-auth-<env>`, `agy-otel-config-<env>`, optional `agy-mtls-edge-secret-<env>`), Cloud Scheduler job `agy-idp-directory-sync-<env>` (`*/15 * * * *`), Cloud Run Job `agy-idp-directory-sync-job-<env>` (in `multi_device` or IAP mode), optional weekly FinOps digest scheduler, and opt-in job `agy-bootstrap-reset-job-<env>` (`enable_bootstrap_reset_job = false` default). |
| `modules/test_vm` *(opt-in)* | Shielded Debian 12 VM `agy-cli-test-vm-<env>` (`enable_test_vm = true`) with no public IP, IAP SSH, preinstalled `agy` CLI, and `agy-loopback-proxy.service` loopback helper. |

## Service Accounts, Secrets, and KMS

Every workload runs under a dedicated, non-default service account:

| Service account | Project-level roles | Resource-scoped grants | Secret Manager access |
| :--- | :--- | :--- | :--- |
| `agy-gateway-sa-<env>` | `roles/aiplatform.user`, `roles/modelarmor.user`, `roles/cloudsql.client`, `roles/cloudtrace.agent`, `roles/logging.logWriter` | BigQuery `WRITER` on `ag_finops` and `ag_audit_prompts` only; Pub/Sub `roles/pubsub.publisher` on `agy-budget-alerts-<env>`; `roles/run.invoker` + (when IAP enabled) `roles/iap.httpsResourceAccessor` on `agy-control-plane-<env>` for `/agy-broker/*` relay | `agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-client-ip-hash-salt`, `agy-redis-auth`, `agy-otel-config`, optional `agy-mtls-edge-secret` |
| `agy-control-plane-sa-<env>` | `roles/cloudsql.client`, `roles/logging.logWriter`, `roles/bigquery.jobUser`, `roles/cloudtrace.user` | BigQuery `READER` on `ag_finops`; optional `READER` on `ag_audit_prompts` + KMS `cryptoKeyDecrypter` when `enable_console_soc_audit_viewer = true`; Pub/Sub publisher on `agy-budget-alerts-<env>`; `roles/run.invoker` on Gateway | `agy-litellm-master-key`, `agy-pg-password`, `agy-oidc-client-secret`, `agy-session-secret`, `agy-bootstrap-admin-password`, `agy-self-serve-invite-code`, `agy-broker-signing-key`, `agy-citizen-id-pepper`, `agy-redis-auth` |
| `agy-idp-sync-sa-<env>` | `roles/logging.logWriter` | `roles/run.invoker` on `agy-idp-directory-sync-job-<env>` and Control Plane; `roles/iap.httpsResourceAccessor` when IAP is enabled; Cloud Scheduler SA holds `serviceAccountTokenCreator` on it | None |
| `agy-cloudbuild-sa-<env>` | `roles/cloudbuild.builds.builder`, `roles/artifactregistry.writer`, `roles/logging.logWriter`, `roles/storage.objectUser` | Created by `deploy.sh` for remote container builds only | None |
| `agy-test-vm-sa-<env>` *(optional)* | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | `roles/run.invoker` on Gateway and Control Plane | None |

Google-managed service agents receive narrow grants:

- `service-<PROJECT_NUMBER>@gcp-sa-iap.iam.gserviceaccount.com` holds `roles/run.invoker` on the Control Plane when Cloud Run IAP is enabled.
- `service-<PROJECT_NUMBER>@gcp-sa-modelarmor.iam.gserviceaccount.com` holds `roles/dlp.reader` and `roles/dlp.user` so Model Armor can invoke the regional Cloud DLP templates.
- The BigQuery default encryption service account holds `roles/cloudkms.cryptoKeyEncrypterDecrypter` on `agy-soc-prompt-audit-key`.
- The Pub/Sub service agent holds publisher on the DLQ topic and subscriber on the alerts subscription.

### Secret Manager layout

`infra/scripts/bootstrap_gcp.sh` creates and populates **10 secrets** out of band so plaintext credentials never enter Terraform HCL or `tfvars` (each suffixed with `-<env>`, and verified for 1:1 parity against `infra/scripts/deploy.sh` by CI):

1. `agy-litellm-master-key-<env>`
2. `agy-litellm-salt-key-<env>`
3. `agy-pg-password-<env>`
4. `agy-oidc-client-secret-<env>`
5. `agy-session-secret-<env>`
6. `agy-bootstrap-admin-password-<env>`
7. `agy-self-serve-invite-code-<env>`
8. `agy-broker-signing-key-<env>` — EC P-256 (`prime256v1`) private key PEM mounted as `BROKER_SIGNING_PRIVATE_KEY_PEM` on the Control Plane only (override secret resource ID via Terraform `broker_signing_key_secret_id`).
9. `agy-citizen-id-pepper-<env>` — 256-bit hex pepper mounted as `CITIZEN_ID_PEPPER` on the Control Plane only for deterministic PDPA-safe HMAC-SHA256 `citizen_id_hash` computation (override via `citizen_id_pepper_secret_id`).
10. `agy-client-ip-hash-salt-<env>` — 256-bit hex salt mounted as `CLIENT_IP_HASH_SALT` on the LiteLLM Gateway only for keyed HMAC-SHA256 hashing of `client_ip_hash` in Plane B SOC prompt audits (`ag_audit_prompts.prompt_audit_events`).

Terraform provisions 2 additional runtime secrets (`agy-redis-auth-<env>` and `agy-otel-config-<env>`, plus `agy-mtls-edge-secret-<env>` when `enable_gateway_mtls = true`) and mounts all secrets into Cloud Run via `secret_key_ref` or secret volumes.

### Multi-environment state isolation & variable overrides

`infra/scripts/deploy.sh` and `destroy.sh` keep every environment strictly isolated:

- Generated Terraform variables write to `environments/<env>/generated.auto.tfvars` (never overwriting a shared `infra/terraform/terraform.tfvars`).
- Persistent custom variables (`enable_gateway_mtls`, `vpc_cidr`, `enable_monitoring_alerts`, `oidc_service_account_roles`, `enable_bootstrap_reset_job`, etc.) belong in `environments/<env>/overrides.tfvars` and are appended automatically via `-var-file`.
- State is isolated per environment using `terraform workspace select -or-create <env>` (local state) or `-backend-config="prefix=agy/<PROJECT_ID>/<ENV>"` whenever `infra/terraform/backend.tf` declares `backend "gcs"`. Both scripts inspect `terraform state pull` before running and abort immediately if existing state targets a different `project_id`.

## Sizing Profiles, Ingress Modes, and Org Policies

### Sizing profiles (`pilot` vs `ha_prod`)

Pick `pilot` to keep spend low during trials and staging. Pick `ha_prod` for production teams where a single-zone database or Redis outage cannot interrupt developer workflows.

| Setting | `pilot` | `ha_prod` | Terraform variable |
| :--- | :--- | :--- | :--- |
| Cloud SQL availability | `ZONAL` | `REGIONAL` | `pg_availability_type` |
| Cloud SQL machine tier | `db-custom-2-7680` (2 vCPU / 7.5 GiB) | `db-custom-4-15360` (4 vCPU / 15 GiB) | `pg_tier` |
| Cloud SQL deletion protection | `false` | `true` | `pg_deletion_protection` |
| Memorystore Redis tier | `BASIC` | `STANDARD_HA` | `redis_tier` |
| Memorystore Redis capacity | `1` GiB | `4` GiB | `redis_memory_size_gb` |
| SOC prompt audit retention | `30` days | `90` days | `prompt_audit_retention_days` |
| Control Plane strict OIDC guard | `true` (`gcp_identity`/`oidc_sso`); `false` (`local_pilot`) | `true` | `oidc_enforce` |
| Destructive bootstrap reset job | `false` (opt-in `--enable-bootstrap-reset-job`) | `false` | `enable_bootstrap_reset_job` |

### Ingress modes (`multi_device` vs `internal_vpc`)

**`multi_device` (default):** Both Cloud Run services use `INGRESS_TRAFFIC_ALL` (or `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCING` on the Gateway when `enable_gateway_mtls = true`) and deterministic `*.run.app` HTTPS URLs, so macOS, Windows, and Linux laptops connect directly without a VPN or internal CA certificate.
- The Gateway sets `invoker_iam_disabled = true` and authenticates every call via ES256 + RFC 9449 DPoP (`agy_bt_...`), corporate mTLS, or revocable LiteLLM virtual keys (`sk-...`), while exposing `/agy-broker/*` as an allowlisted IAP relay.
- The Control Plane enables Cloud Run built-in IAP in `gcp_identity` mode, or sets `invoker_iam_disabled = true` and enforces browser OIDC PKCE (`oidc_sso`) or signed session cookies (`local_pilot`).

**`internal_vpc`:** Both Cloud Run services enforce `INGRESS_TRAFFIC_INTERNAL_ONLY` behind the Regional Internal HTTPS ALB (`INTERNAL_MANAGED`) for workstations reaching GCP over Cloud VPN or Cloud Interconnect.
- Attach a corporate PKI certificate via `internal_alb_ssl_certificate_id` (with SANs for both hostnames), or set `create_self_signed_internal_cert = true` for evaluation.
- The ALB routes `/v1beta/`, `/v1beta1/`, `/v1beta:`, `/v1/`, `/models`, `/chat/`, `/key/`, `/v1internal:`, and `/agy-otel/` to the Gateway, and `/api/` (including `/api/v1/broker/*` and `/api/v1/setup/*`), `/healthz`, and `/` to the Control Plane.

### Custom domains and Cloud Armor

To expose `multi_device` endpoints on corporate or ministry hostnames (such as `https://agy-gateway.company.com` and `https://ai-portal.company.com`) or add WAF and IP allowlists:

1. Place a Global External Application Load Balancer with Serverless NEGs in front of both Cloud Run services using Google-managed TLS certificates (automated when `enable_gateway_mtls = true` and `mtls_alb_scheme = "external"`).
2. Attach a Google Cloud Armor security policy to the Gateway backend service (for example, rate limiting, geo-fencing for national G2C programs, or corporate egress IP allowlisting).
3. Set `GATEWAY_URL` and `PORTAL_URL` in `environments/<env>/deploy.env` and re-run `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env --skip-build` so CORS allowlists, OIDC redirect URIs, hosted `install.sh`/`install.ps1` scripts, MDM bundles, and HTTP 429 `/?mode=portal&action=topup` links use your custom hostnames.

> **Operational Note — Externally Managed Global External HTTPS Load Balancer + IAP:**
> When hosting behind an externally managed Global External HTTPS Load Balancer + IAP backend service (where IAP settings are managed outside this Terraform state), add `lifecycle { ignore_changes = [iap] }` on the Terraform `google_compute_backend_service` so subsequent `terraform apply` runs do not overwrite or disable IAP. Set the backing Cloud Run service ingress to `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER` to prevent direct `*.run.app` bypass, and grant `roles/run.invoker` strictly to the project's IAP service agent (`service-<PROJECT_NUMBER>@gcp-sa-iap.iam.gserviceaccount.com`) — never `allUsers`.

### GCP organization policies

The Terraform modules deploy under strict enterprise org policies without exceptions:

- **Domain Restricted Sharing (`constraints/iam.allowedPolicyMemberDomains` and `constraints/iam.managed.allowedPolicyMembers`):** Neither `deploy.sh` nor Terraform creates `allUsers` or `allAuthenticatedUsers` bindings. Cloud Run `invoker_iam_disabled = true` skips Cloud Run IAM without adding a public IAM member, while application auth enforces DPoP broker tokens, mTLS, virtual keys, or OIDC sessions. In `gcp_identity` mode, every entry in `iap_access_members` must belong to an allowlisted domain; for cross-domain or public citizen access, use `oidc_sso` or `local_pilot`.
- **No external VM IPs (`constraints/compute.vmExternalIpAccess`):** Cloud Run and PSA data stores have no VM external IPs. The optional test VM uses IAP SSH and Cloud NAT only.
- **Restricted Cloud Run ingress (`constraints/run.allowedIngress`):** Set `MODE="internal_vpc"` when your organization blocks `INGRESS_TRAFFIC_ALL`.
- **VPC Service Controls:** For strict perimeters, enroll the project in a VPC-SC perimeter covering `aiplatform.googleapis.com`, `modelarmor.googleapis.com`, `bigquery.googleapis.com`, `secretmanager.googleapis.com`, and `sqladmin.googleapis.com`.

## How Runtime Enforcement Works

### 5-scope O(1) micro-USD Redis Lua engine

`gateway/redis_budget.lua` executes atomically via `EVALSHA` on every request. All monetary figures use 64-bit integer micro-USD (`$1.00 = 1,000,000` micro-USD) to avoid floating-point drift.

Pre-call `CHECK_AND_RESERVE` evaluates five scopes from narrowest to broadest:

1. `user_daily` (`YYYY-MM-DD` in org reset timezone) — stops runaway agent loops before monthly quota drains
2. `user_monthly` (`YYYY-MM` in org reset timezone)
3. `team_monthly` (`YYYY-MM` in org reset timezone)
4. `bu_monthly` (`YYYY-MM` in org reset timezone)
5. `org_monthly` (`YYYY-MM` in org reset timezone)

To stay O(1) under high concurrency without leaking budget when a worker crashes mid-stream, inflight reservations use three per-scope keys: a running integer sum (`<inflight_key>:inflight_sum`), a request-to-amount hash (`<inflight_key>:inflight_req`), and an expiration ZSET (`<inflight_key>:inflight_exp`, scored by `now + 3600s` with a `$0.25` default reservation capped at `$0.50`).

Each pre-call prunes at most 100 expired entries (`ZRANGEBYSCORE ... LIMIT 0 100`) and decrements `inflight_sum` atomically instead of scanning the entire active set, reads `projected = spend + inflight_sum + est_micro` in O(1) against `limit_micro_usd + active_topup_micro_usd`, mirrors the live sum to `<inflight_key>` for Control Plane `MGET` snapshots, and enforces:

- **70% (`alert_pct_1`) and 85% (`alert_pct_2`):** Request proceeds. `SET NX EX` dedup keys (`agy:alerted:*`) ensure each threshold emits one alert to Pub/Sub and Redis `agy:alerts:recent`.
- **90% (`downgrade_pct`):** When `autoDowngradeEnabled` is true, Pro and Frontier models downgrade to `gemini-4-hydrogen` (or the model's configured downgrade target, respecting the effective `Org ∩ BU ∩ Team ∩ User` model allowlist) and return `X-AGY-Budget-Action: downgraded`, `X-AGY-Served-Model`, and `X-AGY-Triggered-Scope`. Economy floor models (`gemini-4-hydrogen`, `claude-haiku-5-5`) are never downgraded.
- **100% (`hard_stop_pct`):** Short-circuits before calling Model Armor or Vertex AI and returns HTTP 429 citing the triggered scope, utilization percentage, and `<CONTROL_PLANE_PORTAL_URL>/?mode=portal&action=topup`. Setting a monthly cap to `$0` (without checking **Uncapped**) acts as an immediate hard-stop freeze.

Post-call `SETTLE` looks up the request's exact reservation in `<inflight_key>:inflight_req`, decrements `inflight_sum`, removes the member from `<inflight_key>:inflight_exp`, and increments `agy:spend:*` by actual token cost (or `0` on failure/cancellation). `HierarchicalBudgetCallback` reloads the Lua script automatically on `NOSCRIPT` errors and fails closed with HTTP 503 if Memorystore is unreachable (`BUDGET_FAIL_OPEN=false`).

### Live Redis configuration sync

When an admin updates budgets, model pricing, devices, users, or guardrail settings in PostgreSQL, `BudgetEngine` (`apps/api/src/services/budgetEngine.ts`) writes them immediately to Redis:

- `agy:policy:<scope>:<entity_id>` (and `agy:policy:user_daily:<user_id>`): Limits, active temporary top-ups, `allowed_models_json`, and threshold percentages.
- `agy:model:<model_id>`: Per-1M token rates, long-context thresholds and multipliers, enablement flag, and `downgrade_target_model_id`.
- `agy:ops:settings`: `model_armor_mode`, `model_armor_template_id`, `auto_downgrade_enabled`, `fail_closed_on_redis_error`, `allow_phase1_static_keys`, `deployment_profile`, `zero_exposure_broker_enabled`, `enforce_antigravity_client_only`, `allow_pipe_to_shell_installers`, `primary_distribution_channel`, `default_reset_timezone`, `slack_webhook_url`, and `teams_webhook_url`.
- `agy:broker:jwks`: Active ES256 public JWKS published by the Control Plane on startup so Gateway workers verify `agy_bt_<jwt>` tokens locally with zero Control Plane round-trips (60s worker cache + instant 1x cache-miss reload on unknown `kid`).
- `agy:revoked:device:<device_id>`: Instant device kill-switch (`"1"`, TTL `3600s`), checked live (uncached) on every DPoP request for `<1s` revocation.
- `agy:dpop:jti:<sha256>`: Atomic `SET NX EX 180` replay cache shared across DPoP proof `jti`s and partner assertion `jti`s (`partner:<partnerId>:<jti>`).
- `agy:user_id:<user_id>` & `agy:user_email:<email>`: Hierarchy IDs, `status`, `tpm_limit`, `rpm_limit`, `max_parallel_requests`, and `cohort_expires_at` (5s worker cache on Gateway for `<5s` offboarding enforcement).
- `agy:alerts:recent` and `agy:alerts:acked`: Recent threshold alerts written by the Gateway (`LTRIM 0 199`) and operator acknowledgement state (90-day TTL).

Running Gateway workers cache `agy:model:*` and `agy:ops:settings` for 15 seconds in memory, so pricing and guardrail updates apply without restarting Cloud Run.

### Native Google GenAI callback chain and Model Armor SDP

Antigravity clients speak the native Google GenAI REST/SSE protocol (`/v1beta/models/{model}:generateContent` and `:streamGenerateContent?alt=sse`). `gateway/config.yaml` runs four callbacks in order:

1. **`callbacks.antigravity_compat` (`AntigravityCompatCallback`):**
   - Copies `User-Agent` (containing `auth_method=gateway`), `X-Goog-Api-Client`, and `X-Goog-Ext-525006001-bin` upstream so Vertex AI Data Access logs credit your Gemini Enterprise agreement.
   - Joins multi-part `systemInstruction` text while preserving binary parts, and normalizes Go `protojson` quirks for 3P partner models (stripping `propertyOrdering` and `nullable`, lowercasing schema types, converting string integers, mapping `thinkingLevel` to `thinkingBudget`, and synthesizing missing tool call IDs).
2. **`callbacks.hierarchical_budget` (`HierarchicalBudgetCallback`):** Runs the O(1) Redis Lua reserve/settle cycle first so over-budget or disallowed-model requests fail fast before paying Model Armor latency/cost, injects downgrade response headers, publishes threshold alerts, and streams metadata and redacted audit rows to BigQuery asynchronously via a bounded queue.
3. **`callbacks.native_model_armor` (`NativeGenAIModelArmorCallback`):**
   - LiteLLM's built-in `model_armor` guardrail does not inspect native GenAI `contents` arrays and classifies Gemini SSE streams as `OPAQUE_SSE` (failing with HTTP 500 when `default_on: true`). The built-in `gcp-model-armor-sdp` guardrail therefore stays opt-in (`default_on: false`).
   - This callback invokes regional Model Armor REST (`https://modelarmor.<location>.rep.googleapis.com/v1/...:sanitizeUserPrompt` and `:sanitizeModelResponse`) directly on native GenAI and OpenAI/Anthropic prompts and incremental SSE windows (`MODEL_ARMOR_SSE_WINDOW_CHARS`, default `1024`, plus a 5-minute Redis verdict cache for repeated `systemInstruction` blocks).
   - It fails closed with HTTP 400 on prompt injection, jailbreak, RAI, malicious URI, or unmasked SDP hits, and HTTP 503 on Model Armor API errors.
   - It masks 11 Cloud DLP InfoTypes in place and forwards sanitized snapshots to Plane B SOC audit, while `turn_off_message_logging: true` keeps prompt text out of LiteLLM logs and Cloud Trace.
4. **`otel`:** Sends trace-only spans to the local `otelcol-google` sidecar for Google Cloud Trace.

#### Regional Model Armor filters and APAC endpoint mapping

`infra/scripts/bootstrap_gcp.sh` enables Prompt Injection/Jailbreak and Advanced Cloud DLP SDP in every supported region. It adds the Malicious URI filter in full-support regions (`us-central1`, `us-east1`, `us-east4`, `us-west1`, `europe-west1`, `europe-west3`, `europe-west4`, `europe-west9`, `europe-southwest1`, `us`, `eu`, `global`) and omits it in limited-support regions such as `asia-southeast1`.

Model Armor hosts APAC Regional Endpoints in `asia-southeast1` (Singapore), `asia-northeast1` (Tokyo), `asia-northeast3` (Seoul), `asia-south1` (Mumbai), and `australia-southeast2` (Melbourne). When deploying Cloud Run to APAC regions without a local Model Armor REP (`australia-southeast1`, `asia-southeast2`, `asia-east1`, `asia-east2`, `asia-northeast2`), `setup.sh`, `deploy.sh`, and `bootstrap_gcp.sh` automatically map `MODEL_ARMOR_LOCATION` to the nearest supported APAC REP unless overridden with `--model-armor-location`. See [Customer Handoff and APAC Replication](customer-handoff.md#1-apac-region-and-data-residency-matrix) for the full residency matrix.

## Related Guides

- [Getting Started](getting-started.md): Day-0 environment setup, deploy, and verify.
- [Customer Handoff and APAC Replication](customer-handoff.md): APAC residency matrix, monthly GCP cost estimate, and IT/InfoSec checklist.
- [Admin and Developer Onboarding](onboarding.md): IdP setup, ThaID & Partner Portal federation, Setup Wizard, and cross-OS / MDM rollout.
- [Day-2 Operations](operations.md): Budget operations, `<1s` device revocation, broker key & pepper rotation, cohort expirations, and troubleshooting.
