# VPC Service Controls, Private Networking, and Air-Gap Guide

Use this guide to deploy and operate AI Enterprise Gateway inside restricted enterprise networks, sovereign environments, or air-gapped developer workstations where browsers and laptops cannot reach public CDNs or GitHub.

## 1. Air-Gapped Web Console (Self-Hosted Fonts and Strict CSP)

Starting in `v2.0.0`, the Admin Console and **My usage** (`/me`) portal load **zero** external assets from the public internet (no `fonts.googleapis.com`, `fonts.gstatic.com`, or third-party JS/CSS CDNs).

- **Self-hosted fonts (`apps/web/package.json`):** `@fontsource/inter`, `@fontsource/jetbrains-mono`, and `@fontsource/noto-sans-thai` are bundled into `apps/web/dist/` and served from the Control Plane itself. `apps/web/vite.config.ts` keeps `.woff2`, `.woff`, `.ttf`, `.otf`, and `.eot` assets external (not inlined as `data:font/` URIs) so CSS stays compact and strict CSP holds.
- **Strict Content Security Policy (`apps/api/src/server.ts`):**
  - Standard console responses emit:
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
  - Exported executive HTML reports (`/api/v1/finops/executive-report`) emit:
    `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox allow-modals`
    and are opened via verified same-origin navigation rather than `text/html` `blob:` URLs so browsers enforce the `sandbox` directive.
- **Verification:** Open browser DevTools (Network tab) on `/home` and `/me` and confirm zero requests leave `<ADMIN_CONSOLE_HOST>` and zero CSP violation messages appear in the console.

## 2. Offline Ed25519 Signed Client Updates and Immutable `.vsix`

In `v2.0.0`, the Control Plane serves immutable `agy-connect.vsix` archives and never rewrites `SHA256SUMS` at request time. Both the VS Code extension (`client/agy-connect-vscode/src/autoUpdater.js`) and the Go CLI (`client/agy-connect/update.go`) verify a detached Ed25519 signature (`SHA256SUMS.sig` or `checksums.txt.sig`) over the exact raw `SHA256SUMS` bytes against a public key compiled into the client (`AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`).

If no public key is embedded at build time, `agyConnect.autoUpdate` stays clamped to `"notify"` and automatic installation fails closed.

### 2.1 Generate an Ed25519 signing keypair (one time, offline)

Generate the keypair on an offline admin workstation with `node >= 24` and store the secret key in your HSM/vault and GitHub Actions secrets (never commit it to Git):

```bash
umask 077
node - <<'NODE_EOF'
const crypto = require('node:crypto');
const fs = require('node:fs');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const privDerB64 = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
const pubRaw32B64 = spkiDer.subarray(spkiDer.length - 32).toString('base64');
fs.writeFileSync('agy-update-signing.key.b64', privDerB64 + '\n', { mode: 0o600 });
fs.writeFileSync('agy-update-signing.pub.b64', pubRaw32B64 + '\n', { mode: 0o644 });
console.log('Public key (raw 32-byte standard base64):', pubRaw32B64);
NODE_EOF
```

Upload both values to your GitHub repository (or internal CI vault):

```bash
gh secret set AGY_UPDATE_SIGNING_PRIVATE_KEY_B64 < agy-update-signing.key.b64
gh secret set AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 < agy-update-signing.pub.b64
# Optional: also store the public key as a repository variable for non-secret builds
gh variable set AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 < agy-update-signing.pub.b64
# Back up agy-update-signing.key.b64 to your offline vault, then shred the local copy
rm -f agy-update-signing.key.b64
```

Both `.github/workflows/release-client.yml` and `apps/api/Dockerfile` (`--build-arg AGY_UPDATE_SIGNING_PUBLIC_KEY_B64=...`) accept standard base64 of the raw 32-byte public key (or 44-byte SPKI DER). When cutting a release, set `require_signing=true` in `release-client.yml` so unsigned artifacts fail the workflow instead of shipping silently.

### 2.2 Internal release mirror (no GitHub access from laptops)

1. Run `.github/workflows/release-client.yml` (or your internal build pipeline) to produce `agy-connect.vsix`, `.pkg`, `.msi`, `.deb`, `.rpm`, `SHA256SUMS`, `SHA256SUMS.sig`, and `SHA256SUMS.sigstore.json`.
2. Copy the release folder verbatim (without modifying `SHA256SUMS` or `.vsix`) to your internal HTTPS artifact server or GCS/CDN bucket, for example `https://downloads.corp.internal/agy-connect/v2.0.0`.
3. Set `CLIENT_RELEASE_BASE_URL` (Terraform `client_release_base_url`) or **Settings -> Installers -> Download address** (`officialDownloadDomain`) to that URL. Ensure `SHA256SUMS.sig` (or `checksums.txt.sig`) is present alongside `SHA256SUMS` and that `sha256` entries match the advertised `latestVersion` (the Control Plane refuses to advertise external installers with missing hashes or mismatched versions).

### 2.3 OS-managed host pinning (`managed_extension_settings.json`)

Because the `.vsix` is immutable and never stamped per tenant, deliver host pinning and update policy via `managed_extension_settings.json` (generated by **Settings -> Workstations -> IT Fleet Rollout (MDM)**):

| OS | File path | Required ownership and permissions |
| :--- | :--- | :--- |
| **macOS** | `/Library/Application Support/Antigravity/managed_extension_settings.json` | `root:wheel`, mode `0644` |
| **Windows** | `C:\ProgramData\Antigravity\managed_extension_settings.json` | `icacls` language-neutral SIDs: `*S-1-5-18:F`, `*S-1-5-32-544:F`, `*S-1-5-32-545:R` |
| **Linux** | `/etc/antigravity/managed_extension_settings.json` | `root:root`, mode `0644` |

Both JS and Go clients reject `managed_extension_settings.json` if it (or a parent directory) is a symlink or group/world-writable (`0o022`) on POSIX, or has an unexpected owner SID on Windows. User-level `agyConnect.trustedBrokerHosts` can only narrow (intersect) the managed/bundled allowlist.

For fully air-gapped fleets that prohibit client self-updates altogether, set `"agyConnect.autoUpdate": "off"` in `managed_extension_settings.json` and distribute upgrades strictly through Jamf, Intune, or Ansible.

## 3. Mirroring Container Images and Packages (Offline Builds)

For disconnected Cloud Build worker pools or offline CI runners, mirror all pinned upstream images into your private Artifact Registry repository (`<REGION>-docker.pkg.dev/<PROJECT_ID>/agy-governance-mirror/`):

- `ghcr.io/berriai/litellm:main-stable@sha256:3da50b8ad7c69c7188b1da1bde3c42f0b60d87abdf4d931a374e916dfc041c31` (pass via `LITELLM_BASE_IMAGE`)
- `ghcr.io/astral-sh/uv:0.9.26@sha256:9a23023be68b2ed09750ae636228e903a54a05ea56ed03a934d00fe9fbeded4b`
- `golang:1.25-alpine@sha256:1ae0735f00daffa3aaf1363a5184c0d2dc55c78e3db4ec70241cdac97bf84b59`
- `node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202`
- `us-docker.pkg.dev/cloud-ops-agents-artifacts/google-cloud-opentelemetry-collector/otelcol-google:0.166.0@sha256:0636f9e9b777de1ac52107ee3d527ba01ac58667b609638cccaa80d7e9c916f8`

*(Check `gateway/Dockerfile`, `apps/api/Dockerfile`, `eval-runner/Dockerfile`, and `infra/terraform/modules/cloud_run/main.tf` for the exact digests pinned in your checked-out commit.)*

Also mirror:
- **npm packages:** Artifact Registry remote/standard npm repository populated from `pnpm-lock.yaml` (and `corepack` pnpm tarball if not pre-baked).
- **Python packages:** Artifact Registry Python repository for the 7 packages in `gateway/Dockerfile` (`redis==8.1.0`, `cryptography`, `google-cloud-pubsub`, `google-cloud-bigquery`, `google-auth`, `httpx`, `opentelemetry-exporter-otlp-proto-http`).
- **Go modules:** None required; `client/agy-connect` uses only the Go 1.25 standard library.
- **Disable `eval-runner` in private/air-gapped stacks:** `eval-runner/Dockerfile` downloads the `agy` CLI unless pre-mirrored, and `agy-eval-runner-<env>` is automatically disabled when `access_mode = "internal_vpc"` or `enable_gateway_mtls = true`. Set `ENABLE_EVAL_RUNNER="false"` (or pass `--skip-eval-runner`).

## 4. Corporate CA and Outbound Proxy Configuration

- **Workstation CA certificates:** In `v2.0.0`, both the VS Code extension and `agy-connect` honor `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and VS Code's proxy settings (`http.proxy`, `http.proxyStrictSSL`). If your Internal HTTPS ALB uses a private corporate CA (or self-signed pilot CA), set `caCertPath` in `admin_settings.json` and distribute the root CA PEM via MDM (never `0600`; use `0644` / `Users:R`).
- **SSL-inspecting corporate proxies:** On the Gateway hostname, **disable HTTP response buffering for Server-Sent Events (SSE)** (`text/event-stream`) and raise the idle read timeout to **`>= 3600` seconds** (matching Cloud Run's `3600s` timeout on `agy-litellm-gateway-<env>`).
- **Allowlisted egress from workstations:** Only two HTTPS origins are required in gateway mode: `<ADMIN_CONSOLE_HOST>` (for SSO, `/me`, and device approval) and `<GATEWAY_HOST>` (for inference, `/agy-otel/*`, and `/agy-broker/*` relay), plus your corporate IdP and optional internal `CLIENT_RELEASE_BASE_URL`.
- **Allowlisted egress from GCP (`internal_vpc`):**
  - `restricted.googleapis.com` (`199.36.153.4/30`) for VPC-SC-supported Google APIs.
  - Private Service Access `/16` range (`agy-psa-range-<env>`) for Cloud SQL and Memorystore Redis.
  - Approved external IdP token/JWKS/Graph endpoints (only if using Entra ID, Okta, Ping, or ThaID).
  - Approved external model providers (only if `MODEL_GARDEN_MAAS_ONLY=false`).
  - Approved SMTP/webhook endpoint (only if configured for alerts).

## 5. VPC Service Controls (VPC-SC) Setup

Use `MODE=internal_vpc` alongside `restricted.googleapis.com` (`199.36.153.4/30`) and a VPC-SC perimeter attached to your GCP project.

### 5.1 Private DNS for `restricted.googleapis.com`

Create a Private Cloud DNS zone for `googleapis.com` attached to `agy-gateway-vpc-<env>` mapping `*.googleapis.com` (`CNAME`) -> `restricted.googleapis.com.` and `restricted.googleapis.com.` (`A`) -> `199.36.153.4`, `199.36.153.5`, `199.36.153.6`, `199.36.153.7`. (Repeat `*.pkg.dev` -> `restricted.googleapis.com.` for Artifact Registry if building inside the perimeter with private Cloud Build pools.)

### 5.2 Restricted services and dry-run rollout

Start with a **dry-run** perimeter (`gcloud access-context-manager perimeters dry-run create`) for at least 7 days before enforcing. Restrict these core services (and verify current Google Cloud VPC-SC support for `modelarmor.googleapis.com` in your target region before enforcing):

```yaml
restrictedServices:
  - aiplatform.googleapis.com
  - artifactregistry.googleapis.com
  - bigquery.googleapis.com
  - cloudkms.googleapis.com
  - logging.googleapis.com
  - modelarmor.googleapis.com
  - monitoring.googleapis.com
  - pubsub.googleapis.com
  - redis.googleapis.com
  - run.googleapis.com
  - secretmanager.googleapis.com
  - sqladmin.googleapis.com
  - storage.googleapis.com
  - dlp.googleapis.com
```

### 5.3 Example ingress policy YAML (CI deployer and Cloud Run admins)

```yaml
# Allow the Terraform deployer SA / CI pipeline to manage resources inside the perimeter
- ingressFrom:
    identities:
      - serviceAccount:terraform-deployer@<ADMIN_PROJECT_ID>.iam.gserviceaccount.com
    sources:
      - accessLevel: "*" # Replace with your corporate IP / device-trust Access Level
  ingressTo:
    operations:
      - serviceName: "*"
    resources:
      - projects/<PROJECT_NUMBER>
```

If `BQ_BILLING_EXPORT_TABLE` lives in a separate billing-export project, either include that project in a perimeter bridge or add a targeted egress rule allowing `agy-control-plane-sa-<env>` to run `bigquery.jobs.create` / read `bigquery.googleapis.com` against the billing-export project only.

## 6. Shared VPC, PSC, and Egress Firewall Roadmap

Be aware of what `infra/terraform/modules/networking` automates today versus what landing-zone teams configure alongside it:

| Capability | Current status (`v2.0.0`) | Recommended approach today |
| :--- | :--- | :--- |
| **Standalone VPC + `internal_vpc` Internal HTTPS ALB** | Automated by Terraform (`MODE=internal_vpc`) | Ready for use over Cloud VPN or Interconnect |
| **Regional Secret Manager replication + CMEK** | Automated (`secret_replication_locations`, optional CMEK on SQL, Redis, `ag_finops`, `ag_audit_prompts`, Pub/Sub) | Ready for use |
| **Existing VPC / Shared VPC attachment** | **Not yet automated** (Terraform creates a standalone `agy-gateway-vpc-<env>`) | Peer/connect via NCC or wait for the planned `existing_vpc_name` / `host_project_id` Terraform inputs; or fork `modules/networking` to point Cloud Run Direct VPC egress at a Shared VPC subnet |
| **Private Service Connect (PSC) endpoints** | **Not yet automated** (uses Private Google Access + PSA `/16`) | Attach a customer-managed PSC endpoint for `vpc-sc` inside the VPC and route `*.googleapis.com` to its IP |
| **Static outbound Cloud NAT IPs** | `AUTO_ONLY` ephemeral IPs by default in `modules/networking` | Reserve static external IPs (`MANUAL_ONLY`) in a wrapper/override if external model providers require IP allowlisting |
| **Default-deny egress firewall** | **Not yet automated** (GCP implied allow-all egress applies) | Add a priority-65534 egress deny rule (`0.0.0.0/0`) plus explicit allow rules for `199.36.153.4/30`, your PSA `/16`, and approved IdP/provider/SMTP destinations |
| **VPC Flow Logs, Firewall Logs, and full Data Access audit logs** | `deploy.sh` enables `DATA_READ`/`DATA_WRITE` for `aiplatform.googleapis.com` only | Enable VPC Flow Logs on the subnet, firewall logging, NAT `ALL` logging, LB `log_config`, and `google_project_iam_audit_config` for `secretmanager`, `bigquery`, `cloudkms`, `sqladmin`, and `iam` |
| **VPC-SC perimeter IaC** | Documented here; not provisioned by `modules/security` | Manage inside your org-level landing-zone Terraform repo using Section 5 above |
