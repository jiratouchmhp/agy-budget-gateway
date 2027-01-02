# Infrastructure, Architecture, and Security

This guide explains how AI Enterprise Gateway runs on Google Cloud. It covers service topology, broker-based authentication without static API keys, the 5-layer threat model, the IAP relay, signed client releases, Terraform modules, IAM, sizing profiles, and runtime enforcement.

## System Topology

Every deployment separates administration, inference proxying, private state, and audit storage inside one GCP project:

| Component | Cloud Resource & Sizing | Key Responsibilities |
| :--- | :--- | :--- |
| **Control Plane** (`agy-control-plane-<env>`) | Cloud Run (Terraform default `2 vCPU`, `2 GiB`, min `2`/max `5`; `pilot` profile sets min `1`; `300s` timeout, VPC egress `ALL_TRAFFIC`, `/healthz` startup, `/livez` liveness) | Serves Fastify `/api/*`, React Admin UI (**Home**, **Inbox**, FinOps, Govern, Admin) & **My usage** (`/me`, legacy `/?mode=portal`, `EN`/`ไทย`), OIDC PKCE SSO, Partner handoff (`POST /api/v1/auth/partner/*`), ES256 Device Broker (`/api/v1/broker/*`), live wildcard Model Garden MaaS discovery & 1-click enablement (`MODEL_GARDEN_MAAS_ONLY`, `ENABLE_MODEL_GARDEN_MANAGEMENT`), dedicated TOTP encryption (`MFA_ENCRYPTION_KEY`), external installer mirror resolution (`CLIENT_RELEASE_BASE_URL`), Tenant Config Export/Import (`/api/v1/ops/{export,import}-config`), `/api/v1/setup/*`, live IdP sync (`?dryRun=true`), and BigQuery REST queries (`apps/api/src/services/bigqueryTelemetry.ts`). |
| **Control Plane Security & Build** | Multi-stage `apps/api/Dockerfile` (non-root `node`; runtime files owned `root:root` `0644`/`0755`) | Enforces strict air-gapped browser headers (self-hosted `@fontsource/*` `.woff2` fonts, `font-src 'self'` CSP, sandboxed `EXECUTIVE_REPORT_CSP_POLICY`, `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `Cache-Control: no-store` on `/api/*` and `/scim/*`). Stage 1 cross-compiles 6 Go 1.25 `agy-connect` binaries (`v2.0.0`); Stage 2 packages immutable `agy-connect.vsix`, Linux `.deb`/`.rpm` (`amd64`/`arm64`), and `SHA256SUMS` into `/app/client-downloads` (read-only to `node`). Accepts build arg `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`. |
| **Control Plane Jobs** | Cloud Run Jobs | `agy-maintenance-job-<env>` runs every hour in every mode with LiteLLM + BigQuery env parity and `SKIP_SCHEMA_INIT=true` (drains `revocation_outbox`, checks unusual spend, purges old prompt records aligned with BigQuery retention, closes finished top-ups, and reconciles drifted/orphaned LiteLLM model routes). `agy-idp-directory-sync-job-<env>` runs the 15-minute IdP sync in `multi_device` / IAP mode. Optional `agy-weekly-finops-digest-job-<env>` runs `apps/api/dist/finopsDigestJob.js` with `SKIP_SCHEMA_INIT=true`. `agy-bootstrap-reset-job-<env>` is off by default (`enable_bootstrap_reset_job = false`) for production safety. |
| **Evaluation Runner** (`agy-eval-runner-<env>`, optional) | Cloud Run Job Gen2 (`2 vCPU`, `4 GiB`, up to 6 tasks at a time, `10800s` timeout, no VPC access, zero IAM) | Runs `agy` on test tasks in a sandbox (`unshare`/`setpriv` -> UID `10001`/`10002`, `prlimit` caps, `0o660` socket, private pipe FD sentinel) for **Models → Evaluations**. Started by the Control Plane, talks only to the Gateway. Only enabled with `multi_device` and without `enable_gateway_mtls`. See [Evaluation runner](operations.md#evaluation-runner). |
| **LiteLLM Data Plane** (`agy-litellm-gateway-<env>`) | Cloud Run (Terraform default `4 vCPU`, `8 GiB`, min `2`/max `20`; `pilot` profile sets min `1`; `LITELLM_WORKERS=2`, `cpu_idle = false`, non-root UID `65532`, runtime files owned `root:root`, `3600s` timeout, VPC egress `ALL_TRAFFIC`) | Proxies long agentic SSE turns up to 60 minutes, shares Cloud NAT egress with Control Plane (`AUTO_ONLY` ephemeral IPs by default; configure `MANUAL_ONLY` static IPs if upstream allowlisting is required), requires `GATEWAY_PUBLIC_HOST` in Cloud Run for DPoP `htu` validation, honors `DISABLE_SCHEMA_UPDATE=true` (for dedicated pre-rollout Prisma migration jobs), and serves internal master-key endpoints (`/agy-internal/model-probe`, `/agy-internal/pricing-hints`, `/agy-internal/secret-check`, `/agy-internal/cache-invalidate`). Sets `DISABLE_ADMIN_UI=true` and `NO_DOCS=True` (`/ui` returns `404`), mounts `CLIENT_IP_HASH_SALT`, `gateway/custom_auth.py`, `gateway/otel_ingest.py` (`/agy-otel/v1/{logs,traces}`, `/agy-broker/*` including `SHA256SUMS.sig` / `checksums.txt.sig` with `X-AGY-Relay-Secret`, and optional `/scim/v2/*` relay), and a digest-pinned `otelcol-google:0.166.0` sidecar (`1 vCPU`, `512 MiB`, `cpu_idle = false`, `127.0.0.1:4318`) for trace-only export. |
| **Private VPC State** | Cloud SQL PostgreSQL 16 (`agy-budget-pg-<env>`) & Memorystore Redis 7.2 (`agy-budget-redis-<env>`) | Private Service Access `/16` range with zero public IPs. PostgreSQL hosts `litellm` and `agy_control_plane` with `ENCRYPTED_ONLY` SSL (`PG_CA_CERT` `verify-ca`) and PITR. Redis requires AUTH, `SERVER_AUTHENTICATION` CA-verified TLS, and `maxmemory-policy = noeviction`. |

### Split-Plane BigQuery isolation

FinOps reporting and SOC prompt audits live in separate datasets with distinct IAM, encryption, and retention rules so chargeback analysts never see prompt text:

| Attribute | Plane A: `ag_finops.inference_usage_events` | Plane B: `ag_audit_prompts.prompt_audit_events` |
| :--- | :--- | :--- |
| **Contents** | Metadata only: timestamps, `request_id`, `trace_id`, hierarchy IDs, `user_email`, `client_surface`, `auth_method`, requested/served model, `budget_action`, `triggered_scope`, tokens, `estimated_usd`, `latency_ms`, `ttft_ms`, `budget_check_ms`, `model_armor_ms`, `tool_call_count`, `tool_names_json`, `declared_tool_count`, `tool_schema_est_tokens`, `http_status`, `error_code`. Companion `ag_finops.tool_usage_events` and view `ag_finops.v_tool_usage_unified` store Layer 1 wire and Layer 2 `/agy-otel/v1/{logs,traces}` tool metadata. | Sanitized audit record: `request_id`, `trace_id`, `user_email`, `bu_id`, `team_id`, `served_model`, `model_armor_verdict` (`PASS`, `MASKED`, `BLOCKED`), `detected_findings`, `redacted_prompt_json`, `redacted_response_text`, `client_ip_hash`. |
| **Raw prompts / code** | Never stored | Never stored raw; written only after Model Armor SDP masking |
| **Encryption** | Google-managed (optional CMEK via `finops_cmek_key_id`) | Cloud KMS CMEK (`agy-soc-prompt-audit-key`, 90-day rotation, `prevent_destroy = true`) |
| **Partition & cluster** | Daily `DATE(event_ts)`; clustered by `org_id, bu_id, team_id, served_model` (optional `bq_require_partition_filter`, default `false` to preserve the 5 aggregated views) | Daily `DATE(event_ts)`; clustered by `bu_id, user_email, model_armor_verdict` (optional `bq_require_partition_filter`, default `false`) |
| **Retention** | Indefinite (`bq_finops_retention_days = 0`) | Partition-level expiry (`default_partition_expiration_ms = prompt_audit_retention_days`: `30` in `pilot`, `90` in `ha_prod`; Terraform default `90`) |
| **Access** | `OWNER`: `projectOwners`; `WRITER`: `gateway_sa`; `READER`: `control_plane_sa`, `finops_viewer_group_email`, optional `admin_user_email` | `OWNER`: `projectOwners`; `WRITER`: `gateway_sa`; `READER`: `soc_audit_group_email`, optional `admin_user_email`, and `control_plane_sa` only if `enable_console_soc_audit_viewer = true` |

Set `enable_console_soc_audit_viewer = false` for air-gapped SOC deployments where `agy-control-plane-sa-<env>` must hold zero BigQuery or KMS read access on `ag_audit_prompts`.

## Broker Authentication Without Static API Keys

Distributing long-lived `sk-...` keys to thousands of employees or citizens guarantees leaked keys in Git repos and shell history. The Token Broker replaces static keys with OS-protected device keys, per-request DPoP proofs (RFC 9449), and 15-minute RAM-only tokens.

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

### How static `sk-...` keys are eliminated (6-step flow)

1. **Local P-256 keypair (`client/agy-connect/`):** `agy-connect login` generates an EC P-256 keypair on the laptop. The private key, rotating refresh token, and 32-byte `localSecret` stay in macOS Keychain (`com.antigravity.connect`), Windows CurrentUser DPAPI (native Win32 syscalls, `%LOCALAPPDATA%\Antigravity\agy-connect\credentials.dpapi`), or Linux `libsecret` (`secret-tool`; `EncryptedFileStore` AES-256-GCM fallback at `~/.config/antigravity/credentials.enc` `0600` is disabled unless `--allow-file-store` / `AGY_ALLOW_FILE_STORE=1` is passed).
2. **Sender-constrained enrollment (`apps/api/src/routes/broker.ts`):** Binds the device's RFC 7638 `jwkThumbprint` via PKCE `S256` browser approval (`POST /device/start` -> `/?mode=approve-device` -> `POST /device/complete`) or a 5-minute single-use Partner bootstrap code (`POST /device/complete-bootstrap`). `maxDevicesPerUser` (default `2`, range `1–10`) auto-evicts the oldest enrollment.
3. **15-minute RAM-only access tokens:** The Control Plane signs `agy_bt_<es256-jwt>` (`ES256`, `at+jwt`, `iss: "agy-control-plane"`, `aud: "agy-gateway"`, default `900s`, range `300–3600s`) containing `sub`, `email`, `org_id`, `bu_id`, `team_id`, `did`, `jti`, `cnf.jkt`, and optional `cohort_exp`. `agy-connect` holds it strictly in RAM and refreshes 2 minutes before expiry.
4. **Refresh token rotation & reuse kill-switch:** Every `POST /token` rotates SHA-256 `refresh_token_hash` and keeps `prev_refresh_token_hash`. Replaying an old refresh token returns `HTTP 401 TOKEN_REUSE_DETECTED` and revokes the entire `refresh_family_id` in PostgreSQL and Redis.
5. **Per-request DPoP verification (`gateway/custom_auth.py`):** Each request carries a fresh `DPoP: <dpop+jwt>` (`htm`, `htu`, `ath`, `iat` `±120s`, `jti`). The Gateway validates the ES256 token via `agy:broker:jwks` (60s cache + 1x miss reload), checks `cnf.jkt` and `htu` scheme/host, reads uncached `agy:revoked:device:<did>`, blocks replay with `SET agy:dpop:jti:<sha256> 1 EX 300 NX` (`300s > 2 × 120s` clock skew), and checks `status` and `cohort_expires_at` in `agy:user_id:<sub>`.
6. **Hardened loopback proxy, shared-host IPC, & keyless OTLP (`client/agy-connect/proxy.go`):** Listens only on `127.0.0.1:8787`, rejects non-loopback `Host` (host + port), foreign `Origin`/`Sec-Fetch-Site` (CSRF), encoded path delimiters (`%2f`, `%5c`, `%3f`, `%23`, `%00`), and UNC paths, and enforces a 64-connection cap. Health probes use 2-step HMAC-SHA256 challenge-response (`X-AGY-Health-Nonce` -> `X-AGY-Health-Proof`) so `X-AGY-Local-Secret` is never sent to an unverified listener on a shared host. Client OTLP (`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel`) uses an OTLP-only derived key (`HMAC-SHA256(localSecret, "otlp")`) restricted strictly to `POST /agy-otel/*` and forwards with `agy_bt_<jwt>` + DPoP to `<GATEWAY_URL>/agy-otel/v1/{logs,traces}` with zero static keys.

### Honest 5-layer threat model

No client-side check on an unmanaged personal laptop stops a local admin with a debugger. Instead, the gateway bounds financial blast radius, identity fraud, and data leakage server-side:

| Layer | Controls Implemented | What It Prevents | Residual Risk & Boundary |
| :--- | :--- | :--- | :--- |
| **Tier 0** *(Optional)* — Hosted Workspace | Run Antigravity inside managed **Google Cloud Workstations** or VPC VDI (zero local binary or tokens). | Endpoint malware, local proxy tampering, unmanaged BYOD egress. | Adds per-active-hour Cloud Workstations compute cost; choose when policy forbids local IDE installs. |
| **Layer 1** — Identity, Sybil & Cohort Lifecycle | Direct ThaID / National ID OIDC (`pid` -> peppered HMAC-SHA256 `citizen_id_hash`), `requireCitizenIdDedup`, single-use `jti` Partner Assertions (`<= 300s`), `maxDevicesPerUser` (`2`), `team.expiresAt`, optional reCAPTCHA Enterprise. | Multi-account Sybil farming, expired cohort tail spend, replayed handoffs, raw national ID storage under PDPA. | A leaked partner signing key or shared biometric approval can still enroll 1 identity's quota; protect partner keys in KMS/HSM and alert on mint spikes. |
| **Layer 2** — Device Keys & DPoP | Go `agy-connect`, OS Keychain/DPAPI/`libsecret` P-256 key, 15m RAM `agy_bt_<jwt>`, per-request DPoP (`cnf.jkt`, `ath`, 300s `jti` anti-replay), rotating RT reuse kill-switch. | Static `sk-...` leaks in Git/shell history, passive bearer token theft or resale, offline replay. | Local root malware or a determined owner can still inspect process memory or call localhost while active — Layer 4 caps dollar loss. |
| **Layer 3** — Loopback & Client Friction | `127.0.0.1`-only listener, DNS-rebinding `Host` check, CSRF checks, path-traversal guard, `X-AGY-Local-Secret`, optional **Approved tools only** (`enforceAntigravityClientOnly`, checks paths and headers: `/v1beta/`, `/v1beta1/`, `/v1internal:`, `/agy-otel/`, `/models` for Antigravity, and `/v1/chat/completions`, `/v1/models` for GitHub Copilot while `copilotEnabled` is on). | Malicious browser tabs calling `127.0.0.1:8787`, local snooping, casual scripting in third-party wrappers. | HTTP headers (`User-Agent`, `X-Goog-Api-Client`, `X-AGY-Client-Surface`) can be forged locally; treat `enforceAntigravityClientOnly` and `copilotEnabled` as friction, not cryptographic attestation. |
| **Layer 4** — Real-Time Economic Caps | Atomic 5-scope micro-USD Redis Lua engine (`user_daily` to `org_monthly`), 90% auto-downgrade to `gemini-4-hydrogen`, 100% HTTP `429` hard stop, `Org ∩ BU ∩ Team ∩ User` allowlist, TPM/RPM/`maxParallelRequests`. | Runaway loops, credential-abuse bill spikes, unauthorized frontier burn, cohort overruns. | A compromised device can spend up to one user's daily/monthly cap (e.g. `$5/day`, `$25/mo`) before HTTP `429`; keep citizen daily caps tight. |
| **Layer 5** — Content Safety, `<1s` Revocation & Audit | Inline regional Model Armor (PI/jailbreak + 11-InfoType DLP SDP), uncached `agy:revoked:device:<did>` (`<1s`), instant user suspension (`<5s`), Split-Plane BigQuery, Cloud Trace. | Prompt injection, PII/credential leaks, lost-laptop lingering access, FinOps prompt exposure. | Requires `BUDGET_FAIL_OPEN=false` and `MODEL_ARMOR_FAIL_ON_ERROR=true` (both default); tune PI confidence and local DLP templates as needed. |

### IAP `/agy-broker/*` Relay Architecture

When Cloud Run IAP protects `agy-control-plane-<env>` (`auth_mode = "gcp_identity"` / `enable_control_plane_iap = true`), unauthenticated downloads and headless `agy-connect` refreshes cannot attach Google browser IAP cookies. The same is true for Pub/Sub and for an outside identity provider. The Gateway passes a short, fixed list of routes on to the Control Plane (`BrokerRelayProxy` in `gateway/otel_ingest.py`):

- **Automatic endpoint discovery:** When `trustIapHeaders` is true or `authMode == "gcp_identity"`, `resolvePublicEndpoints()` emits `brokerPublicUrl = <GATEWAY_URL>/agy-broker` and `setupBaseUrl = <GATEWAY_URL>/agy-broker/setup`. Without IAP (`oidc_sso` or `internal_vpc`), clients can call `<CONTROL_PLANE_URL>/api/v1/{broker,setup}` directly or use `/agy-broker/*`.
- **IAM and HMAC forwarding:** `BrokerRelayProxy` caches (45m TTL) a GCE Metadata IAM ID token for `CONTROL_PLANE_IAM_AUDIENCE` as `agy-gateway-sa-<env>`, authenticates `X-AGY-Broker-Relay: true` with `X-AGY-Relay-Secret` (from `AGY_BROKER_RELAY_SECRET`, or HMAC derived from `LITELLM_MASTER_KEY` if unset), and forwards to `CONTROL_PLANE_INTERNAL_URL`. It strips inbound `Authorization`/`Cookie` (passing `agy_bt_` as `X-AGY-Broker-Access-Token` only on `/agy-broker/me/usage`), keeps `DPoP`/`Content-Type`/`Accept`/`User-Agent`, preserves `Vary`, and caps bodies at 2 MiB (JSON) or 100 MiB (downloads). Terraform grants `agy-gateway-sa-<env>` `roles/run.invoker` and `roles/iap.httpsResourceAccessor` on the Control Plane.
- **The caller's own token:** The Gateway needs `Authorization` for itself, so the token of Pub/Sub or of the identity provider travels in `X-AGY-Relayed-Bearer`. The Control Plane checks that token like any other. Sending the header without a valid token gains nothing.

| Gateway Relay Route | Upstream Control Plane Route | Purpose |
| :--- | :--- | :--- |
| `GET`/`HEAD /agy-broker/setup/manifest` | `/api/v1/setup/manifest` | Public distribution flags, endpoints, and SHA-256 metadata |
| `GET`/`HEAD /agy-broker/setup/extension.vsix` | `/api/v1/setup/extension.vsix` | Streaming **immutable** IDE extension download (`.vsix`, never mutated at request time; tenant host pinning is delivered via `managed_extension_settings.json`) |
| `GET`/`HEAD /agy-broker/setup/package/{pkg_format}` | `/api/v1/setup/package/{pkg_format}` | Streaming signed installers or redirects to `CLIENT_RELEASE_BASE_URL` (`macos-pkg`, `windows[-arm64]-msi`, `linux[-arm64]-{deb,rpm}`) |
| `GET`/`HEAD /agy-broker/setup/checksums.txt` | `/api/v1/setup/checksums.txt` | Verbatim `SHA256SUMS` for binaries, `.vsix`, and OS packages |
| `GET`/`HEAD /agy-broker/setup/checksums.txt.sig`, `SHA256SUMS.sig` | `/api/v1/setup/checksums.txt.sig`, `SHA256SUMS.sig` | Detached Ed25519 signature over raw `SHA256SUMS` bytes for offline client update verification |
| `GET`/`HEAD /agy-broker/setup/binary/{os}/{arch}` | `/api/v1/setup/binary/{os}/{arch}` | Allowlisted binaries (`darwin\|linux\|windows` × `amd64\|arm64`) |
| `GET`/`HEAD /agy-broker/setup/install.{sh,ps1}` | `/api/v1/setup/install.{sh,ps1}` | Opt-in install scripts (`403 PIPE_TO_SHELL_DISABLED` by default) |
| `GET`/`HEAD /agy-broker/setup/uninstall.{sh,ps1}` | `/api/v1/setup/uninstall.{sh,ps1}` | Opt-in revert scripts (`403 PIPE_TO_SHELL_DISABLED` by default) |
| `GET /agy-broker/jwks.json` | `/api/v1/broker/.well-known/jwks.json` | Public ES256 broker JWKS |
| `POST /agy-broker/device/start`, `GET /device/poll` | `/api/v1/broker/device/{start,poll}` | Start PKCE enrollment and poll browser approval |
| `POST /agy-broker/device/complete`, `complete-bootstrap` | `/api/v1/broker/device/{complete,complete-bootstrap}` | Finish PKCE or Partner bootstrap with DPoP proof |
| `POST /agy-broker/token`, `POST /agy-broker/revoke` | `/api/v1/broker/{token,revoke}` | Rotating refresh token exchange and self-revocation |
| `GET /agy-broker/me/usage` | `/api/v1/broker/me/usage` | Caller-only personal usage (ES256 `agy_bt_` + DPoP `ath`/`jkt`/`jti`) |
| `POST /agy-broker/internal/alerts` | `/api/v1/internal/alerts/ingest` | Budget alerts from Pub/Sub (Google identity token of `agy-alerts-sa-<env>`) |
| `/scim/v2/{Users,Groups,ServiceProviderConfig}` | `/scim/v2/*` | People from Entra ID or Okta (SCIM token of the identity source). Off unless `enable_scim_relay = true`. Limited to 300 calls a minute per address. |

`/api/v1/broker/device/approve`, `/api/v1/broker/devices`, `/api/v1/identity/*`, and all Admin/Portal routes are never exposed through the Gateway. Device approval always requires a browser session directly on the Control Plane behind IAP or OIDC SSO.

### How a budget alert reaches people

```mermaid
flowchart LR
    GW["Gateway\n(a budget passes a limit)"]
    PS["Pub/Sub\nagy-budget-alerts"]
    RL["Gateway\n/agy-broker/internal/alerts"]
    CP["Control Plane\n(checks, saves, sends)"]
    CHAT["Slack, Teams"]
    MAIL["Email"]
    DLQ["agy-budget-alerts-dlq-sub\n(kept 7 days)"]

    GW -->|"at once"| CHAT
    GW -->|"alert + channels that accepted it"| PS
    PS -->|"signed delivery"| RL
    RL --> CP
    CP --> MAIL
    CP -.->|"only if the Gateway's attempt failed"| CHAT
    PS -.->|"after 5 failed attempts"| DLQ
```

- **Who may deliver:** Pub/Sub signs in as `agy-alerts-sa-<env>`, an account that can do nothing else. The Control Plane accepts a delivery only if Google signed the token, the token was made out to the Gateway's `run.app` address, and it belongs to that account. Your own sign-in provider plays no part in this, so it works the same with Entra ID, Okta, or Google.
- **Why the `run.app` address:** Pub/Sub can reach a service with internal ingress only through that address, never through a custom domain. The subscription therefore ignores `gateway_public_url`.
- **Private networks:** When Cloud Run itself checks callers of the Gateway (`internal_vpc` with `argolis_require_invoker_iam = true`), it removes the signature from the token it has checked. Terraform then adds a second token to the delivery address and stores it in `agy-alert-push-token-<env>`, so the Control Plane still has something to check.
- **Upgrades:** The subscription existed before, but nothing read it. The upgrade changes it in place. Alerts from the last 7 days are then delivered and saved, and only those from the last day are sent.

What to do when an alert does not arrive is in [Day-2 Operations](operations.md#how-alerts-travel).

### Signed Client Release Pipeline (`.github/workflows/release-client.yml`)

The Cloud Run container builds Go binaries, `.vsix`, and Linux `.deb`/`.rpm` packages. Native macOS `.pkg` and Windows `.msi` installers require platform runners for code signing and notarization.

`.github/workflows/release-client.yml` runs on `macos-latest`, `windows-latest`, and `ubuntu-latest` for every `v*` tag or `workflow_dispatch`. It renders Winget (`Antigravity.AgyConnect.yaml`, overrideable via `AGY_WINGET_PACKAGE_ID`) and Homebrew (`agy-connect.rb`) manifests, produces a detached Ed25519 signature (`SHA256SUMS.sig`) when `AGY_UPDATE_SIGNING_PRIVATE_KEY_B64` is configured, and signs `SHA256SUMS` with keyless Sigstore `cosign` (`SHA256SUMS.sigstore.json`, `SHA256SUMS.cosign.sig`, `SHA256SUMS.pem`). Set `require_signing=true` on production releases so missing signing credentials fail the workflow instead of publishing unsigned artifacts. Set `CLIENT_RELEASE_BASE_URL` (Terraform `client_release_base_url`, e.g. `https://github.com/<ORG>/<REPO>/releases/download/v2.0.0` or your internal CDN mirror) on the Control Plane so `/api/v1/setup/manifest` advertises signed macOS `.pkg` and Windows `.msi` artifacts (with verified SHA-256 and matching version) and `/api/v1/setup/package/:format` redirects cleanly without rebuilding the container.

A companion workflow, `.github/workflows/release-containers.yml`, builds, Trivy-scans, generates Syft SBOMs for, and Cosign-signs the three container images (`agy-litellm-gateway`, `agy-control-plane`, `agy-eval-runner`) on `v*` tags.

#### Offline Ed25519 update signing setup

In `v2.0.0`, both `agy-connect.vsix` (`autoUpdater.js`) and `agy-connect` (`update.go`) require a valid detached Ed25519 signature (`SHA256SUMS.sig` / `checksums.txt.sig`) verified against a build-time pinned public key (`AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`) before installing an update automatically. When no public key is embedded, `agyConnect.autoUpdate` stays clamped to `"notify"` and unsigned automatic installs fail closed.

Generate an Ed25519 keypair offline (with `node >= 24`) and upload the base64-encoded values to GitHub Actions:

```bash
umask 077
node - <<'NODE_EOF'
const crypto = require('node:crypto');
const fs = require('node:fs');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
fs.writeFileSync('agy-update.key.b64', privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') + '\n', { mode: 0o600 });
const spki = publicKey.export({ format: 'der', type: 'spki' });
fs.writeFileSync('agy-update.pub.b64', spki.subarray(spki.length - 32).toString('base64') + '\n', { mode: 0o644 });
NODE_EOF

gh secret set AGY_UPDATE_SIGNING_PRIVATE_KEY_B64 < agy-update.key.b64
gh secret set AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 < agy-update.pub.b64
rm -f agy-update.key.b64  # after backing up to your offline vault
```

Pass the same public key as `--build-arg AGY_UPDATE_SIGNING_PUBLIC_KEY_B64=...` when building `apps/api/Dockerfile` so container-bundled clients also verify signed updates. Because `.vsix` files stay immutable, deliver tenant host pinning (`agyConnect.requirePinnedHost: true`, `agyConnect.trustedBrokerHosts`) through OS-managed `managed_extension_settings.json` (see [VPC-SC and Air-Gap Guide](vpc-sc-and-airgap.md#2-offline-ed25519-signed-client-updates-and-immutable-vsix)).

#### Apple Developer ID signing & notarization (`macos-latest`)

Requires an Apple Developer Program (Organization / Government) membership with Developer ID Application and Installer certificates plus an App Store Connect API Key. `packaging/macos/build_pkg.sh` creates an ephemeral keychain, signs the universal Mach-O binary, `AgyConnect.app` (Hardened Runtime), and `agy-connect-macos-universal.pkg`, submits to `xcrun notarytool submit --wait`, staples via `xcrun stapler staple`, and wipes temporary secrets on exit.

| GitHub Secret | Purpose |
| :--- | :--- |
| `APPLE_CERT_P12_BASE64`, `APPLE_CERT_P12_PASSWORD` | Base64 `.p12` bundle (Application + Installer certs & keys) and passphrase |
| `APPLE_DEV_ID_APP`, `APPLE_DEV_ID_INSTALLER` | Exact Developer ID Application and Installer signing identity strings |
| `APPLE_NOTARY_KEY_BASE64`, `APPLE_NOTARY_KEY_ID`, `APPLE_NOTARY_ISSUER_ID` | Base64 App Store Connect `.p8` key, 10-char Key ID, and Issuer UUID |

#### Windows, Linux, Open VSX, and `.go.th` pinning

| Platform / Channel | Required GitHub Secrets or Variables | Build & Verification Details |
| :--- | :--- | :--- |
| **Windows MSI** (`windows-latest`) | **Option A (Recommended):** Azure Trusted Signing via GitHub OIDC (`azure/trusted-signing-action`, no exportable PFX). **Option B (Wired):** `WINDOWS_SIGN_CERT_PFX_BASE64`, `WINDOWS_SIGN_CERT_PASSWORD`, optional `WINDOWS_SIGN_TIMESTAMP_URL` (default `http://timestamp.digicert.com`), or `WINDOWS_SIGN_CERT_THUMBPRINT` for HSM runners. | `packaging/windows/build_msi.ps1` signs both `.exe` binaries and per-user WiX v4 `.msi` installers to clear SmartScreen warnings. Temporary `.pfx` files delete in `if: always()`. |
| **Linux GPG & Sigstore** (`ubuntu-latest`) | Optional `LINUX_GPG_PRIVATE_KEY_BASE64` and `LINUX_GPG_PASSPHRASE` (`nfpm` signs `.deb` `type: origin` and `.rpm`). Keyless `cosign` uses GitHub `id-token: write`. | Verify any downloaded artifact against Rekor using `cosign verify-blob` below. |
| **Open VSX** (`agy-connect.vsix`) | `OVSX_PAT` (Personal Access Token for your verified publisher namespace on `open-vsx.org`). | Update `publisher` in `client/agy-connect-vscode/package.json` plus `extensionPublisherId` & `extensionMarketplaceUrl` in Settings. Workflow runs pinned `ovsx@1.5.1` (`npx --yes ovsx@1.5.1 publish agy-connect.vsix -p "$OVSX_PAT"`). |
| **`.go.th` Domain Pinning** | Repo vars `AGY_PINNED_BROKER_HOSTS` (e.g. `ai.agency.go.th,*.go.th`, dispatch `pinned_broker_hosts`, Docker `--build-arg PINNED_BROKER_HOSTS`) and `AGY_OFFICIAL_DOWNLOAD_BASE_URL` (e.g. `https://downloads.agency.go.th/releases/<TAG>`). | Injects `-ldflags "-s -w -X main.Version=<VER> -X main.PinnedBrokerHosts=<HOSTS>"` so `agy-connect enroll-uri` rejects foreign hosts. Match `officialDownloadDomain` in Settings and `agyConnect.trustedBrokerHosts` in IDE policy. |

```bash
cosign verify-blob \
  --bundle SHA256SUMS.sigstore.json \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  --certificate-identity-regexp "^https://github\\.com/<ORG>/<REPO>/\\.github/workflows/release-client\\.yml@" \
  SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
```

## Terraform Modules, IAM, and Secrets

`infra/terraform/main.tf` composes five core modules and one opt-in test VM module:

| Module | Resources Provisioned |
| :--- | :--- |
| `modules/networking` | VPC `agy-gateway-vpc-<env>`, subnet `10.42.0.0/20` (Private Google Access), `/16` PSA range `agy-psa-range-<env>`, Cloud Router + Cloud NAT (`ERRORS_ONLY`), IAP SSH firewall (`35.235.240.0/20`). With `enable_internal_alb = true`: `/23` proxy-only subnet (`10.42.240.0/23`), Serverless NEGs, Regional Internal HTTPS ALB (`INTERNAL_MANAGED`, TLS 1.2 `MODERN`), optional self-signed CA + Private Cloud DNS `corp.internal`. With `enable_gateway_mtls = true`: Certificate Manager `TrustConfig`, `ServerTlsPolicy` (`REJECT_INVALID`), and mTLS ALB headers. |
| `modules/security` | Dedicated service accounts, project IAM roles, opt-in 7-permission custom IAM role `agyModelGardenEnabler_<env>` (`enable_model_garden_management = true`), Cloud KMS keyring `agy-governance-kr-<env>`, `agy-soc-prompt-audit-key` (`7776000s` rotation), and 11 Secret Manager secret shells (including `agy-mfa-encryption-key-<env>`) with per-secret accessors. |
| `modules/data` | Cloud SQL PostgreSQL 16 (`agy-budget-pg-<env>`, `litellm` & `agy_control_plane` DBs, `agy` user) and Memorystore Redis 7.2 (`agy-budget-redis-<env>`). |
| `modules/observability` | BigQuery datasets/tables (parameterizable, defaulting to `ag_finops` and `ag_audit_prompts`, with optional `bq_require_partition_filter` (default `false` so the 5 aggregated views remain queryable) and `default_partition_expiration_ms`), Terraform-managed BigQuery SQL views (`v_tool_usage_unified`, `v_finops_hierarchy_monthly`, `v_finops_focus_daily`, `v_finops_attribution_daily`, and optional `v_reconciliation_daily`), IAM bindings, Pub/Sub topic `agy-budget-alerts-<env>`, sub `agy-budget-alerts-sub-<env>` (delivers to the Gateway, `never` expiration, 7d retention, 5 attempts), DLQ `agy-budget-alerts-dlq-<env>` with sub `agy-budget-alerts-dlq-sub-<env>`, and Cloud Monitoring SRE alert policies, SLOs, and dashboard (`enable_monitoring_alerts = true`, covering 17+ baseline policies including 5xx ratios, Redis `evicted_keys`, Model Armor blocks/quota/5xx, dropped BigQuery rows, SQL/Redis/Cloud Run saturation, replica lag, and missed/failed jobs). |
| `modules/cloud_run` | Cloud Run services (`agy-litellm-gateway-<env>`, `agy-control-plane-<env>`) with parameterized CPU, memory, min/max instances, concurrency, `LITELLM_WORKERS`, and `CLIENT_RELEASE_BASE_URL`; runtime secrets (`agy-redis-auth-<env>`, `agy-otel-config-<env>`, optional `agy-mtls-edge-secret-<env>` and `agy-alert-push-token-<env>`); 15m IdP scheduler/job; hourly checks scheduler/job (`agy-maintenance-job-<env>` with full LiteLLM + BigQuery env parity); optional weekly FinOps digest scheduler; opt-in `agy-bootstrap-reset-job-<env>`; and optional `agy-eval-runner-<env>` (`eval_runner_image`). |
| `modules/test_vm` *(opt-in)* | Shielded Debian 12 VM `agy-cli-test-vm-<env>` (`enable_test_vm = true`), zero public IP, IAP SSH, preinstalled `agy` CLI, and `agy-loopback-proxy.service`. |

### Service accounts and least-privilege IAM

Every workload runs under a dedicated, non-default service account:

| Service Account | Project Roles | Resource-Scoped Grants | Secret Manager Access |
| :--- | :--- | :--- | :--- |
| `agy-gateway-sa-<env>` | `aiplatform.user`, `modelarmor.user`, `cloudsql.client`, `cloudtrace.agent`, `logging.logWriter` | BigQuery `WRITER` on `ag_finops` & `ag_audit_prompts`; Pub/Sub publisher on `agy-budget-alerts-<env>`; `roles/run.invoker` + (if IAP) `roles/iap.httpsResourceAccessor` on Control Plane | `agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-client-ip-hash-salt`, `agy-redis-auth`, `agy-otel-config`, optional `agy-mtls-edge-secret`, per-secret `secretAccessor` on `external_provider_secret_ids` (`agy-ext-*`) |
| `agy-control-plane-sa-<env>` | `aiplatform.viewer`, `serviceusage.serviceUsageViewer`, opt-in custom role `agyModelGardenEnabler_<env>` (`enable_model_garden_management = true`), `cloudsql.client`, `logging.logWriter`, `bigquery.jobUser`, `cloudtrace.user`, `modelarmor.viewer` | BigQuery `READER` on `ag_finops`; optional `READER` on `ag_audit_prompts` + KMS `cryptoKeyDecrypter` (`enable_console_soc_audit_viewer = true`); `roles/run.invoker` on Gateway; `roles/run.jobsExecutorWithOverrides` on `agy-eval-runner-<env>` | `agy-litellm-master-key`, `agy-pg-password`, `agy-oidc-client-secret`, `agy-session-secret`, `agy-mfa-encryption-key`, `agy-bootstrap-admin-password`, `agy-self-serve-invite-code`, `agy-broker-signing-key`, `agy-citizen-id-pepper`, `agy-redis-auth`, optional `agy-alert-push-token` and mail password secret; per-secret `secretAccessor` on `idp_client_secret_ids` (`agy-idp-*` / `agy-oidc-*`); metadata-only `secretmanager.viewer` on `external_provider_secret_ids` (`agy-ext-*`) |
| `agy-eval-runner-<env>` *(optional)* | None | None | None |
| `agy-alerts-sa-<env>` | None | `roles/run.invoker` on Gateway (Pub/Sub signs in with it to deliver budget alerts) | None |
| `agy-idp-sync-sa-<env>` | `logging.logWriter` | `roles/run.invoker` on sync job, hourly checks job & Control Plane; `roles/iap.httpsResourceAccessor` when IAP is on; Scheduler SA holds `serviceAccountTokenCreator` | None |
| `agy-cloudbuild-sa-<env>` | `cloudbuild.builds.builder`, `artifactregistry.writer`, `logging.logWriter`, `storage.objectUser` | Created by `deploy.sh` for remote container builds only | None |
| `agy-test-vm-sa-<env>` *(opt)* | `logging.logWriter`, `monitoring.metricWriter` | `roles/run.invoker` on Gateway and Control Plane | None |

Google-managed service agents receive narrow bindings:
- **IAP SA** (`service-<PROJECT_NUMBER>@gcp-sa-iap.iam.gserviceaccount.com`): `roles/run.invoker` on Control Plane when IAP is enabled.
- **Model Armor SA** (`service-<PROJECT_NUMBER>@gcp-sa-modelarmor.iam.gserviceaccount.com`): `roles/dlp.reader` and `roles/dlp.user` for regional DLP templates.
- **BigQuery encryption SA:** `roles/cloudkms.cryptoKeyEncrypterDecrypter` on `agy-soc-prompt-audit-key`.
- **Pub/Sub SA:** publisher on the DLQ topic, subscriber on the alerts subscription, and `roles/iam.serviceAccountTokenCreator` on `agy-alerts-sa-<env>` only.

#### Model Garden MaaS IAM and Catalog Mode

The Control Plane never holds Vertex AI inference permissions (`roles/aiplatform.user` stays exclusively on `agy-gateway-sa-<env>`):

- **Always-on read-only discovery:** `agy-control-plane-sa-<env>` receives `roles/aiplatform.viewer` (single-wildcard `publishers/*/models?filter=is_hf_wildcard(false)` discovery across `global` and regional endpoints) and `roles/serviceusage.serviceUsageViewer` (1 batch query to read enabled `*.cloudpartnerservices.goog` partner services).
- **Opt-in 7-permission enabler role (`enable_model_garden_management = true`, default):** `modules/security` creates the project custom role `agyModelGardenEnabler_<env>` (with hyphens replaced by underscores in `role_id`) and binds it strictly to `agy-control-plane-sa-<env>` with only these 7 GCP-verified permissions:
  - `aiplatform.endpoints.get`
  - `aiplatform.endpoints.create`
  - `aiplatform.endpoints.fetchPublisherModelConfig`
  - `aiplatform.endpoints.setPublisherModelConfig`
  - `serviceusage.services.get`
  - `serviceusage.services.list`
  - `serviceusage.services.enable`
- **Read-only opt-out (`enable_model_garden_management = false`):** Skips creating and binding the custom role while retaining `roles/aiplatform.viewer` and `roles/serviceusage.serviceUsageViewer`. Admins still get live wildcard discovery, dynamic LiteLLM pricing hints, live enablement status badges, and direct GCP Console `requestAccess` / CLI remediation links.
- **Catalog UI toggle (`model_garden_maas_only = true`, default):** Passes `MODEL_GARDEN_MAAS_ONLY=true` to the Control Plane so `/models` shows **Active catalog**, **Model Garden MaaS**, and **Test**. Set `model_garden_maas_only = false` (or `MODEL_GARDEN_MAAS_ONLY="false"` in `deploy.env`) to expose **Provider keys**, external API keys, and Vertex Dedicated Endpoints in the UI while keeping all backend APIs unchanged.

### Secret Manager layout and multi-environment isolation

`infra/scripts/bootstrap_gcp.sh` populates **11 secrets** out of band (verified 1:1 against `deploy.sh` and `modules/security/main.tf` in CI) so plaintext values never enter Terraform HCL or `tfvars`:

1. `agy-litellm-master-key-<env>` — LiteLLM admin API key.
2. `agy-litellm-salt-key-<env>` — Static LiteLLM DB encryption key (**never rotate** once DB models exist).
3. `agy-pg-password-<env>` — Cloud SQL PostgreSQL password for user `agy`.
4. `agy-oidc-client-secret-<env>` — Optional Enterprise or ThaID OIDC client secret shell (left empty on Day-0 Platform Auth First so no placeholder secret is mounted until OIDC is configured; additional per-source secrets can be created with `agy-idp-*` / `agy-oidc-*` prefixes and bound via Terraform `idp_client_secret_ids`).
5. `agy-session-secret-<env>` — Browser cookie signing secret (`agy_session` / `agy_oidc_state` / `agy_saml_state`). Safe to rotate without affecting enrolled TOTP 2FA users.
6. `agy-mfa-encryption-key-<env>` — Dedicated 256-bit AES-256-GCM key (`MFA_ENCRYPTION_KEY`, Control Plane only; override `mfa_encryption_key_secret_id`) encrypting enrolled TOTP 2FA secrets at rest in PostgreSQL independently from `SESSION_SECRET`.
7. `agy-bootstrap-admin-password-<env>` — One-time Day-0 bootstrap admin password (forced rotation on first login).
8. `agy-self-serve-invite-code-<env>` — Self-registration invite code (`local_pilot`).
9. `agy-broker-signing-key-<env>` — EC P-256 PEM (`BROKER_SIGNING_PRIVATE_KEY_PEM`, Control Plane only; override `broker_signing_key_secret_id`).
10. `agy-citizen-id-pepper-<env>` — 256-bit hex pepper (`CITIZEN_ID_PEPPER`, Control Plane only; override `citizen_id_pepper_secret_id`).
11. `agy-client-ip-hash-salt-<env>` — 256-bit hex salt (`CLIENT_IP_HASH_SALT`, Gateway only, for Plane B SOC `client_ip_hash`).

Terraform adds runtime secrets (`agy-redis-auth-<env>`, `agy-otel-config-<env>`, and optional `agy-mtls-edge-secret-<env>` and `agy-alert-push-token-<env>`). You create the secret for the mail password yourself, and Terraform only lets the Control Plane read it. `deploy.sh` and `destroy.sh` isolate each environment via `environments/<env>/generated.auto.tfvars`, persistent `environments/<env>/overrides.tfvars`, and per-env Terraform workspaces or GCS `prefix=agy/<PROJECT_ID>/<ENV>` (aborting if pulled state targets a different `project_id`).

### Email, SCIM, and hourly check settings

Set these in `environments/<env>/deploy.env`, or use the Terraform name in `overrides.tfvars`. The steps are in [Day-2 Operations](operations.md#set-up-alert-emails).

| `deploy.env` | Terraform Variable | What it does |
| :--- | :--- | :--- |
| `SMTP_HOST`, `SMTP_PORT` | `smtp_host`, `smtp_port` | Mail server and port (default `587`; port 25 works only for a server in your own network) |
| `SMTP_FROM` | `smtp_from` | Sender address, required with a mail server |
| `SMTP_USER`, `SMTP_PASSWORD_SECRET_ID` | `smtp_user`, `smtp_password_secret_id` | User name, and the name of the secret that holds the password. Set both or neither. |
| `ALERT_EMAIL_WEBHOOK_URL_SECRET_ID`, `ALERT_EMAIL_WEBHOOK_TOKEN_SECRET_ID` | `alert_email_webhook_url_secret_id`, `alert_email_webhook_token_secret_id` | Secret Manager secret names (`agy-*`) holding the HTTPS email webhook URL and optional bearer token, used instead of a mail server |
| `ENABLE_SCIM_RELAY` | `enable_scim_relay` | Lets an outside identity provider reach SCIM through the Gateway (default `false`) |
| `CLIENT_RELEASE_BASE_URL` | `client_release_base_url` | Optional HTTPS base URL for externally hosted signed installers (`.pkg`, `.msi`) served via `/setup/manifest` and `/setup/package/:format` redirects |

Terraform refuses settings that would deploy and then not work: a mail server without a sender, a user name without a password, and SCIM through a Gateway that the identity provider cannot call.

The Control Plane and `agy-maintenance-job-<env>` both send email and get the same settings. CI also enforces `node scripts/check-terraform-env-parity.mjs` so critical runtime env vars (`MFA_ENCRYPTION_KEY`, `CLIENT_RELEASE_BASE_URL`, `LITELLM_WORKERS`, `MODEL_ARMOR_LOCATION`, `MODEL_GARDEN_MAAS_ONLY`, `ENABLE_MODEL_GARDEN_MANAGEMENT`, `PROMPT_AUDIT_RETENTION_DAYS`, and maintenance LiteLLM/BigQuery vars) stay wired in `modules/cloud_run/main.tf`. Run `terraform test` in `infra/terraform` after changing this part. It needs no Google Cloud project.

## Sizing Profiles, Ingress Modes, and Org Policies

### Sizing profiles (`pilot` vs `ha_prod`)

Pick `pilot` to minimize spend during evaluations, or `ha_prod` when a single-zone database or Redis outage must not disrupt developers:

| Setting | `pilot` | `ha_prod` | Terraform Variable |
| :--- | :--- | :--- | :--- |
| Cloud SQL availability / tier | `ZONAL` / `db-custom-2-7680` (2 vCPU, 7.5 GiB) | `REGIONAL` / `db-custom-4-15360` (4 vCPU, 15 GiB) | `pg_availability_type`, `pg_tier` |
| Cloud SQL deletion protection | `false` | `true` | `pg_deletion_protection` |
| Memorystore Redis tier / RAM | `BASIC` / `1` GiB | `STANDARD_HA` / `4` GiB | `redis_tier`, `redis_memory_size_gb` |
| SOC prompt audit retention | `30` days | `90` days | `prompt_audit_retention_days` |
| Control Plane strict OIDC guard | `true` (`gcp_identity`/`oidc_sso`); `false` (`local_pilot`) | `true` | `oidc_enforce` |
| Bootstrap reset job | `false` (opt-in `--enable-bootstrap-reset-job`) | `false` | `enable_bootstrap_reset_job` |

Cloud Run scaling and worker knobs are parameterized in Terraform so large deployments (500-10,000+ users) can tune capacity in `environments/<env>/overrides.tfvars` without editing module files: `gateway_min_instances` (Terraform default `2`; `pilot` profile sets `1`), `gateway_max_instances` (`20`), `gateway_max_concurrency` (`80`), `gateway_cpu` (`"4"`), `gateway_memory` (`"8Gi"`), `litellm_workers` (`2`, passed as `LITELLM_WORKERS`), `control_plane_min_instances` (Terraform default `2`; `pilot` profile sets `1`), `control_plane_max_instances` (`5`), `control_plane_cpu` (`"2"`), and `control_plane_memory` (`"2Gi"`). Cloud Run services also accept `cloud_run_deletion_protection` (default `true` in `ha_prod`, `false` in `pilot`), and BigQuery tables accept `bq_deletion_protection`, `bq_require_partition_filter` (`false` default; opt-in when querying base tables directly instead of the 5 aggregated views), and `bq_finops_retention_days` (`0` = indefinite). For full 500 / 2,000 / 10,000 developer sizing, see [Capacity Sizing and TCO](capacity-and-tco.md).

### Model Armor quota and sizing

Google Cloud's default Model Armor API quota is **1,200 checks per minute (`RequestsPerMinute`) per project**. Because Model Armor checks run fail-closed by default (`MODEL_ARMOR_FAIL_ON_ERROR=true`), exhausting that quota causes the Gateway to return HTTP `503` (after brief retries) and triggers the **AGY Gateway Model Armor Quota / Refusal Spike** Cloud Monitoring alert.

With Release 1 caching and batching, each model call needs roughly **4 Model Armor checks** on average (spread across an 8-hour / 480-minute workday, assuming roughly a 2.4x peak burst factor):

| Developers | 150 calls/day (avg / peak checks/min) | 300 calls/day (avg / peak checks/min) | Fits default 1,200/min? |
| :--- | :--- | :--- | :--- |
| **100** | ~125 / ~300 | ~250 / ~600 | Yes |
| **300** | ~375 / ~900 | ~750 / ~1,800 | Typical only; request a raise for heavy bursts |
| **1,000** | ~1,250 / ~3,000 | ~2,500 / ~6,000 | No; quota increase required before rollout |
| **3,000** | ~3,750 / ~9,000 | ~7,500 / ~18,000 | No; quota increase required before rollout |

- **Requesting an increase:** Increases above 1,200 checks/minute cannot be approved self-service in the console. Open a **Google Cloud Customer Care support case** before rollout (typically 24-48 hours for initial triage) and size the target quota for peak bursts rather than daily averages. `infra/scripts/bootstrap_gcp.sh` runs a non-blocking read-only check during setup as a reminder.
- **65,536-token per-check limit:** Model Armor enforces a **65,536-token limit per sanitization request**. Above 65,536 tokens, Model Armor can skip its prompt-injection and safety filters and return no match, so any combined or batched check must stay at or below 65,536 tokens (and oversized text should be split into smaller checks).

### Ingress modes (`multi_device` vs `internal_vpc`) and auth defaults

- **Platform Auth First defaults:** Terraform and `deploy.sh` default to `access_mode = "multi_device"`, `auth_mode = "local_pilot"`, `idp_provider = "standalone_local"`, `enable_control_plane_iap = false`, `bootstrap_skip_wizard = false`, and `allow_bootstrap_recovery = false`. Cloud Run mounts `OIDC_CLIENT_SECRET` only when `auth_mode = "oidc_sso"` or `oidc_client_id` is non-empty; post-deploy OIDC/SAML sources read `clientSecretRef` live from Secret Manager (using `agy-oidc-client-secret-<env>` or customer-managed `idp_client_secret_ids`).
- **`multi_device` (default):** Both services use `INGRESS_TRAFFIC_ALL` (or `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER` on Gateway when `enable_gateway_mtls = true`) with standard `*.run.app` URLs so laptops connect without a VPN. Gateway sets `invoker_iam_disabled = true` and authenticates calls via DPoP broker tokens, mTLS, or virtual keys. Control Plane uses signed session cookies, OIDC PKCE, SAML 2.0, or opt-in Cloud Run IAP (`enable_control_plane_iap = true` with `auth_mode = "gcp_identity"`).
- **`internal_vpc`:** Both services set `INGRESS_TRAFFIC_INTERNAL_ONLY` behind a Regional Internal HTTPS ALB (`INTERNAL_MANAGED`) for Cloud VPN / Interconnect workstations. Provide a corporate cert via `internal_alb_ssl_certificate_id` (or `create_self_signed_internal_cert = true` with optional `internal_dns_domain`, default `corp.internal`, for testing). The ALB routes `/v1beta/`, `/v1beta1/`, `/v1beta:`, `/v1/`, `/models`, `/chat/`, `/key/`, `/v1internal:`, `/agy-otel/`, `/agy-broker/`, `/scim/`, and `/health/` to the Gateway (supporting DPoP broker enrollment/refresh, setup downloads, Pub/Sub alert delivery, SCIM relay when enabled, and Gateway health checks), and `/api/`, `/healthz`, and `/` to the Control Plane.
- **SRE break-glass recovery:** `allow_bootstrap_recovery` defaults to `false` (`ALLOW_BOOTSTRAP_RECOVERY=false`). Setting it `true` temporarily during an IdP outage reveals `/login?breakglass=1` for active `org_admin` break-glass accounts across both `local_pilot` and `gcp_identity` deployments, enforcing TOTP MFA if enrolled and emitting a high-severity `auth.bootstrap_recovery_login` alert.

### Custom domains, Cloud Armor, and org policies

To expose custom corporate or ministry hostnames (such as `https://agy-gateway.company.com`) or add Cloud Armor WAF/geo-fencing:

1. Place a Global External Application Load Balancer with Serverless NEGs and Google-managed TLS certs in front of both services (automated when `enable_gateway_mtls = true` and `mtls_alb_scheme = "external"`).
2. Attach a Google Cloud Armor policy to the Gateway backend service (rate limits, national geo-fencing, or corporate IP allowlists).
3. Update `GATEWAY_URL` and `PORTAL_URL` in `environments/<env>/deploy.env` and re-run `bash infra/scripts/deploy.sh --config environments/<env>/deploy.env --skip-build` so CORS, OIDC redirects, MDM bundles, and 429 portal links reflect your custom domains.

**Moving to a custom domain:** Automatic trusted-host rotation (`allowTrustedHostRotation`) was **removed in `v2.0.0`** so a compromised update host cannot silently pivot pinned endpoints. Before cutover to a new custom domain, update `agyConnect.trustedBrokerHosts` in `managed_extension_settings.json` (via MDM) or user/extension settings (for self-managed clients), and update `GATEWAY_PUBLIC_HOST` on the Gateway to match.

> **Operational Note — Externally Managed Global External HTTPS Load Balancer + IAP:**
> If IAP is managed outside this Terraform state, add `lifecycle { ignore_changes = [iap] }` on `google_compute_backend_service` so `terraform apply` never disables IAP. Set Cloud Run ingress to `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER` to prevent `*.run.app` bypass, and grant `roles/run.invoker` strictly to `service-<PROJECT_NUMBER>@gcp-sa-iap.iam.gserviceaccount.com` — never `allUsers`.

**GCP Organization Policy compatibility:**
- **Domain Restricted Sharing (`constraints/iam.allowedPolicyMemberDomains`, `constraints/iam.managed.allowedPolicyMembers`):** Zero `allUsers` or `allAuthenticatedUsers` bindings are created (`invoker_iam_disabled = true` avoids public IAM bindings). In `gcp_identity`, `iap_access_members` must match allowlisted domains; use `oidc_sso` or `local_pilot` for cross-domain or public users.
- **No external VM IPs (`constraints/compute.vmExternalIpAccess`) & restricted ingress (`constraints/run.allowedIngress`):** Neither Cloud Run nor PSA data stores assign external VM IPs (test VM uses IAP SSH + Cloud NAT). Set `MODE="internal_vpc"` if `INGRESS_TRAFFIC_ALL` is blocked.
- **VPC Service Controls:** Enroll `aiplatform.googleapis.com`, `modelarmor.googleapis.com`, `bigquery.googleapis.com`, `secretmanager.googleapis.com`, and `sqladmin.googleapis.com` in your perimeter.

## Runtime Enforcement

### 5-scope O(1) micro-USD Redis Lua engine

`gateway/redis_budget.lua` runs atomically via `EVALSHA` on every request using 64-bit integer micro-USD (`$1.00 = 1,000,000`) to avoid floating-point drift. Pre-call `CHECK_AND_RESERVE` checks five scopes narrowest-to-broadest (`user_daily`, `user_monthly`, `team_monthly`, `bu_monthly`, `org_monthly` in org reset timezone).

Inflight reservations use three keys per scope to stay O(1) without leaking budget on worker crashes: running sum (`:inflight_sum`), request-to-amount hash (`:inflight_req`), and expiration ZSET (`:inflight_exp`, `now + 3600s`, `$0.25` default capped at `$0.50`). Each call prunes up to 100 expired entries (`ZRANGEBYSCORE ... LIMIT 0 100`), evaluates `spend + inflight_sum + est_micro` against `limit_micro_usd + active_topup_micro_usd`, and enforces:

- **70% (`alert_pct_1`) & 85% (`alert_pct_2`):** Proceeds and publishes one deduplicated alert via `SET NX EX` (`agy:alerted:*`) to Pub/Sub and `agy:alerts:recent`.
- **90% (`downgrade_pct`):** Downgrades Pro/Frontier models to `gemini-4-hydrogen` (or the configured target within the `Org ∩ BU ∩ Team ∩ User` allowlist) when `autoDowngradeEnabled` is true, returning `X-AGY-Budget-Action: downgraded`, `X-AGY-Served-Model`, and `X-AGY-Triggered-Scope`. Economy floor models (`gemini-4-hydrogen`, `claude-haiku-5-5`) never downgrade.
- **100% (`hard_stop_pct`):** Stops before Model Armor or Vertex AI with HTTP `429` citing the triggered scope, utilization %, and `<CONTROL_PLANE_PORTAL_URL>/?mode=portal&action=topup`. A `$0` cap (not **Uncapped**) acts as an immediate freeze.

Post-call `SETTLE` looks up `:inflight_req`, decrements `:inflight_sum`, removes `:inflight_exp`, and adds actual token cost (`0` on error/cancel) to `agy:spend:*`. `HierarchicalBudgetCallback` reloads the Lua script on `NOSCRIPT` and returns HTTP `503` if Memorystore is unreachable (`BUDGET_FAIL_OPEN=false`).

### Live Redis key map

`BudgetEngine` (`apps/api/src/services/budgetEngine.ts`) syncs PostgreSQL edits straight to Redis. Gateway workers cache `agy:model:*` and `agy:ops:settings` for 15 seconds, so pricing and guardrail changes apply live:

| Redis Key Pattern | Contents & Caching Behavior |
| :--- | :--- |
| `agy:policy:<scope>:<id>` & `agy:policy:user_daily:<id>` | Limits, active top-ups, `allowed_models_json`, and threshold percentages. |
| `agy:model:<model_id>` | Per-1M token rates, long-context multipliers, enable flag, `downgrade_target_model_id`, and optional `context_window_tokens`, `max_output_tokens`, `supports_images` (empty means automatic) (15s worker cache). |
| `agy:ops:settings` | `model_armor_mode`, `model_armor_template_id`, `auto_downgrade_enabled`, `fail_closed_on_redis_error`, `allow_phase1_static_keys`, `deployment_profile`, `zero_exposure_broker_enabled`, `enforce_antigravity_client_only`, `copilot_enabled`, `allow_pipe_to_shell_installers`, `primary_distribution_channel`, `default_reset_timezone`, Slack/Teams webhooks (15s cache). |
| `agy:broker:jwks` | Active ES256 public JWKS published on Control Plane startup (60s worker cache + 1x miss reload). |
| `agy:revoked:device:<device_id>` | Instant device kill-switch (`"1"`, TTL `3600s`), checked **uncached** on every DPoP call (`<1s`). |
| `agy:dpop:jti:<sha256>` | Atomic `SET NX EX 300` replay cache for DPoP proofs and partner assertions (`partner:<partnerId>:<jti>`). |
| `agy:user_id:<id>` & `agy:user_email:<email>` | Hierarchy IDs, `status`, `tpm_limit`, `rpm_limit`, `max_parallel_requests`, `cohort_expires_at` (5s cache). |
| `agy:alerts:recent` & `agy:alerts:acked` | Recent Gateway alerts (`LTRIM 0 199`) and operator acknowledgements (90-day TTL). |

### Native Google GenAI callback chain and Model Armor APAC mapping

Antigravity speaks native Google GenAI REST/SSE (`/v1beta/models/{model}:generateContent` and `:streamGenerateContent?alt=sse`). `gateway/config.yaml` executes four callbacks in order:

1. **`callbacks.antigravity_compat`:** Copies `User-Agent` (`auth_method=gateway`), `X-Goog-Api-Client`, and `X-Goog-Ext-525006001-bin` upstream for Gemini Enterprise attribution. Joins multi-part `systemInstruction` text while preserving binary parts. Normalizes Go `protojson` quirks for 3P partner models (strips `propertyOrdering`/`nullable`, lowercases schema types, casts string integers, maps `thinkingLevel` to `thinkingBudget`, and synthesizes missing tool call IDs).
2. **`callbacks.hierarchical_budget`:** Runs the Redis Lua check first so over-budget or disallowed calls reject before paying Model Armor latency. Sets downgrade headers, publishes alerts, and streams metadata and audit rows to BigQuery asynchronously.
3. **`callbacks.native_model_armor`:** Replaces LiteLLM's built-in `gcp-model-armor-sdp` (`default_on: false`), which skips native GenAI `contents` arrays and errors on Gemini SSE streams (`OPAQUE_SSE`).
   - Calls regional Model Armor REST (`:sanitizeUserPrompt` / `:sanitizeModelResponse`) across incremental SSE windows (`MODEL_ARMOR_SSE_WINDOW_CHARS`, default `1024`) with a 24-hour Redis cache (`MODEL_ARMOR_VERDICT_CACHE_TTL_SEC`, default `86400`, renewed on hit, storing verdicts only for clean text, keyed with the template's last-change time) for repeated `systemInstruction` blocks and prior turns, looked up in one batched `MGET`.
   - Blocks prompt injection, jailbreak, RAI, malicious URIs, or unmasked SDP with HTTP `400`, and returns HTTP `503` on Model Armor API errors.
   - Masks 11 Cloud DLP InfoTypes for Plane B audit, while `turn_off_message_logging: true` keeps raw prompts out of LiteLLM logs and Cloud Trace.
4. **`otel`:** Exports trace-only spans to the local `otelcol-google` sidecar for Cloud Trace.

**GitHub Copilot (VS Code Chat and CLI)** uses the OpenAI format for every model. The VS Code extension sends Chat requests through the same local proxy to `POST /v1/chat/completions` with `X-AGY-Client-Surface: copilot-vscode`. The Copilot CLI authenticates to the same local proxy using a derived HMAC-SHA256 key (`~/.config/antigravity/copilot-cli.key`, mode `0600`, scoped strictly to `POST /v1/chat/completions` and `GET /v1/models`), and the proxy stamps `X-AGY-Client-Surface: copilot-cli` and replaces the local key with the short-lived DPoP-bound broker token. Both run the same budget and safety callbacks. With the same header the client reads `GET /v1/models`, which lists each model's `context_window`, `max_output_tokens`, `supports_images`, `supports_tools`, and `effort_levels`. The Gateway takes the limits from LiteLLM's model data unless an admin set them in **Models**. See [GitHub Copilot](github-copilot.md).

**Claude Code and OpenAI Codex** share the same local loopback proxy, budget checks, and Model Armor scanning without storing static API keys. Claude Code configures `~/.claude/settings.json` and calls Anthropic-compatible `/v1/messages`; OpenAI Codex configures `~/.codex/config.toml` and calls stateless `/v1/responses` across CLI, VS Code, and Desktop. Both authenticate to `127.0.0.1:8787` using surface-scoped derived keys (`agy-connect print-key --surface claude-code|codex`), restricted to their allowed paths. See [Claude Code](claude-code.md) and [OpenAI Codex](codex.md).

**Regional filters & APAC REP auto-mapping:**
- `bootstrap_gcp.sh` enables Prompt Injection/Jailbreak and Cloud DLP SDP everywhere. It adds the Malicious URI filter in full-support regions (`us-central1`, `us-east1`, `us-east4`, `us-west1`, `europe-west1`, `europe-west3`, `europe-west4`, `europe-west9`, `europe-southwest1`, `us`, `eu`, `global`) and omits it in limited-support regions such as `asia-southeast1`.
- APAC Model Armor Regional Endpoints run in `asia-southeast1` (Singapore), `asia-northeast1` (Tokyo), `asia-northeast3` (Seoul), `asia-south1` (Mumbai), and `australia-southeast2` (Melbourne).
- Deploying Cloud Run in `australia-southeast1`, `asia-southeast2`, `asia-east1`, `asia-east2`, or `asia-northeast2` auto-maps `MODEL_ARMOR_LOCATION` to the nearest APAC REP unless overridden via `--model-armor-location` (see [Customer Handoff and APAC Replication](customer-handoff.md)).

## Related Guides

- [Getting Started](getting-started.md): Day-0 setup, deploy, verification, and teardown.
- [Admin and Developer Onboarding](onboarding.md): Day-1 corporate IdP setup, Setup Wizard, and workstation/MDM rollout.
- [GitHub Copilot](github-copilot.md): Setup for VS Code Chat and the Copilot CLI, what stays with GitHub, and fixes.
- [Citizen Programs Guide](citizen-programs.md): ThaID / Partner Portal federation, distribution guardrails, and cohort management.
- [Day-2 Operations](operations.md): Budget management, model onboarding, key rotation, BigQuery SQL, and troubleshooting.
- [Rollback, Restore, and Password Rotation](rollback.md): Pinned `@sha256` image rollbacks, `v1.1.0` evaluation-key SQL note, Cloud SQL restore/PITR, and DB password rotation.
- [Customer Handoff and APAC Replication](customer-handoff.md): PAYG vs. WIF FAQ, APAC residency matrix, monthly GCP costs, and IT checklist.
- [Compliance Matrix](compliance-matrix.md): Control mappings supporting customer alignment with SOC 2 Type II, ISO/IEC 27001, ISO/IEC 42001, GDPR, and PDPA.
- [Disaster Recovery](disaster-recovery.md) and [Incident Response](incident-response.md): RPO/RTO targets, SQL DR replica failover/failback, Redis cold rebuild, and compromise playbooks.
- [VPC-SC and Air-Gap Guide](vpc-sc-and-airgap.md) and [Pentest and Trust Boundaries](pentest-and-trust-boundaries.md): Air-gapped console/CSP, offline Ed25519 updates, VPC-SC YAML, and trust-boundary analysis.
- [Capacity Sizing and TCO](capacity-and-tco.md) and [Database Migrations](database-migrations.md): 500 / 2,000 / 10,000 developer sizing and online Postgres/Prisma migration rules.
