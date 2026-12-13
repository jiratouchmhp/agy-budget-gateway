# Antigravity Enterprise Hierarchical Budget & IdP Governance Platform

A production-ready, GCP-native FinOps, Identity, and Security governance platform for deploying **Google Antigravity** (App, CLI, VS Code, Visual Studio, JetBrains, and Zed) against **Gemini Enterprise Agent Platform (Vertex AI Model Garden)** with:

- **Real-Time 5-Scope USD Budget Enforcement (`Org -> BU -> Team -> User Monthly + User Daily`):** Atomic sub-2ms Redis Lua accounting with progressive guardrails (`70% / 85%` alerts -> `90%` automatic Flash downgrade -> `100%` fail-closed `HTTP 429` hard stop -> Manager Top-Up unlock).
- **Zero-License-Cost Data Plane:** Hardened **LiteLLM OSS** (`>= v1.111.0`, nonroot UID `65532`) on Cloud Run with 1P Gemini + 3P Claude/OpenAI `genai` wire-protocol compatibility (`protojson` normalization + Gemini Enterprise attribution header preservation).
- **Enterprise Identity (Microsoft Entra ID & Google Cloud Identity):** Pluggable OIDC SSO, Group-to-Team auto-mapping, Phase 1 Self-Serve Keys, Phase 2 zero-static-key local loopback auth helper (`127.0.0.1:8787`), and automated 15-minute offboarding via Cloud Scheduler.
- **Split-Plane Observability & Inline DLP:** **Google Cloud Model Armor** streaming SDP redaction, metadata-only FinOps BigQuery (`ag_finops`), CMEK-encrypted SOC-only prompt audit BigQuery (`ag_audit_prompts`), and OpenTelemetry traces in **Cloud Trace**.

---

## Architecture at a Glance

```mermaid
flowchart TD
    subgraph WS["Developer Workstations (MDM Managed)"]
        AGY["Antigravity Surfaces (App, CLI, VS Code, JetBrains/Zed ACP)"]
        MDM["admin_settings.json (Root-owned 0644, wireProtocol=genai)"]
        HELPER["Phase 2 Local Loopback Helper (http://127.0.0.1:8787)"]
        AGY -. "reads" .-> MDM
        AGY -->|"Phase 1: HTTPS + Personal Key"| ALB
        AGY -->|"Phase 2: Loopback HTTP"| HELPER
    end

    subgraph IDP["Enterprise Identity Provider"]
        ENTRA["Microsoft Entra ID / Google Cloud Identity (OIDC + Directory API)"]
    end

    HELPER -. "OIDC PKCE + MFA" .-> ENTRA

    subgraph GCP["Google Cloud Project (Private VPC + VPC Service Controls)"]
        ALB["Internal HTTPS Application Load Balancer (Corporate VPN / Interconnect)"]
        HELPER -->|"HTTPS + 4h Ephemeral Token"| ALB

        subgraph CP["Control Plane (Cloud Run)"]
            API["Fastify Control Plane API + React Admin Console & Developer Portal"]
            SCHED["Cloud Scheduler (*/15 min -> POST /api/v1/identity/sync)"]
            SCHED -->|"OIDC Token (idp_sync_sa)"| API
        end

        subgraph DP["Data Plane (Cloud Run, 3600s Timeout, min=1)"]
            GW["LiteLLM OSS Gateway (>= v1.111.0, nonroot)"]
            HOOKS["AntigravityCompatCallback + HierarchicalBudgetCallback"]
            OTEL["OTel Collector Sidecar"]
            GW --- HOOKS
            GW --> OTEL
        end

        subgraph STATE["Private Data & Secrets (PSA Peered)"]
            REDIS["Memorystore Redis 7.2 HA (TLS + AUTH, Atomic Lua Counters)"]
            PG["Cloud SQL PostgreSQL 16 HA (litellm + agy_control_plane)"]
            SM["Secret Manager + Cloud KMS CMEK (90d Rotation)"]
        end

        subgraph UP["Inline Security & Model Garden"]
            MA["Google Cloud Model Armor (Prompt Injection + Streaming SDP)"]
            MG["Vertex AI Model Garden (1P Gemini + 3P Claude / OpenAI)"]
        end

        subgraph OBS["Split-Plane Observability & Alerts"]
            BQ_FIN["BigQuery: ag_finops (Metadata Only, FinOps IAM)"]
            BQ_SOC["BigQuery: ag_audit_prompts (CMEK + SDP Redacted, SOC IAM Only)"]
            TRACE["Google Cloud Trace"]
            PUBSUB["Pub/Sub: agy-budget-alerts + DLQ (Slack / Teams / Email)"]
        end

        ALB -->|"/v1beta/*, /v1/*"| GW
        ALB -->|"/api/*, /"| API

        API <--> ENTRA
        API <--> PG
        API <--> REDIS
        API -->|"Mint / Revoke Keys"| GW

        HOOKS <-->|"Atomic 5-Scope Lua"| REDIS
        HOOKS -->|"70/85/90/100% Alerts"| PUBSUB
        GW <--> PG
        GW -. "reads" .-> SM
        GW <-->|"Pre/Post SDP"| MA
        GW -->|"gateway_sa (roles/aiplatform.user)"| MG

        HOOKS -->|"Cost & Token Metadata"| BQ_FIN
        HOOKS -->|"Redacted Audit Rows"| BQ_SOC
        OTEL --> TRACE
    end
```

---

## Quickstart 1: Local Evaluation (2 Commands — Zero Cloud Setup)

Evaluate the entire governance platform locally on your laptop with **no GCP project, no Docker, and no external database required**.

**Prerequisites:** Node.js `>= 24.0.0` (includes built-in `node:sqlite`) and `pnpm >= 10.0.0`.

```bash
pnpm install
pnpm dev
```

*(Equivalent Makefile shortcut: `make setup && make dev`.)*

### What Starts Automatically
- **Control Plane API (`http://localhost:8080`):** Fastify + TypeScript backed by a **real persistent SQLite database** (`.data/control-plane.db`) pre-seeded with a realistic enterprise hierarchy (`Org -> 3 Business Units -> 6 Teams -> 12 Developers`) and an atomic 5-scope micro-USD budget engine matching production Redis Lua semantics.
- **Live Gateway SSE Simulator (`/gateway/v1beta/models/:model:streamGenerateContent?alt=sse`):** Streams real Server-Sent Events responses, emits `X-AGY-Budget-Action` / `X-AGY-Served-Model` headers, triggers real `70% / 85%` alerts, executes live `90%` auto-downgrades to `gemini-3.8-flash`, enforces real `100%` `HTTP 429` blocks, and runs inline Model Armor SDP PII/secret masking.
- **Enterprise Admin Console & Developer Portal (`http://localhost:5173`):** Open in your browser to explore all **8 Ops Console screens**:

| # | Ops Console Screen | Capabilities |
| :--- | :--- | :--- |
| **1** | **Overview (FinOps Pulse)** | Live Org monthly spend vs. cap, active downgrades/blocks, prompt-cache savings, 1P vs. 3P spend trend chart, and daily Cloud Billing reconciliation status. |
| **2** | **Budget Hierarchy** | Expandable `Org -> BU -> Team -> User` ledger tree with `70/85/90/100%` threshold markers, full Org/BU/Team/User CRUD, and slide-over policy editor (monthly cap, daily runaway-loop cap, downgrade map). |
| **3** | **Live Gateway SSE Simulator** | Interactive Antigravity request bench: select any developer & model, send live streaming prompts (including PII/secret test presets), and watch budgets climb across all 5 scopes through `90%` downgrade and `429` hard stop. |
| **4** | **Top-Up Approvals** | Self-service temporary budget top-up queue with one-click Manager Approve/Reject and Ops Emergency Top-Up that immediately unlocks a `429`-blocked developer, team, or BU. |
| **5** | **Model Garden & Pricing** | Full CRUD over approved 1P Gemini & 3P Claude/OpenAI models, per-1M token input/output/cached/thinking rates, `>200K` long-context multipliers, enable/disable toggles, and downgrade targets. |
| **6** | **Identity & Access** | Microsoft Entra ID / Google Cloud Identity OIDC configuration, Group-to-`BU / Team / Role` auto-mapping rules, manual directory sync trigger, and one-click **Offboard & Revoke All Keys**. |
| **7** | **Observability & Audit Logs** | Strict split-plane viewer switching between **FinOps Metadata Ledger** (zero prompts + OTel Trace waterfall) and **SOC Prompt Audit** (CMEK-restricted, Model Armor SDP-redacted prompts/responses). |
| **8** | **Ops Settings & Developer Portal** | Configure Model Armor SDP mode (`enforce_mask` / `observe_only`), fail-closed Redis behavior, Slack/Teams/Email alert webhooks, retention policy, plus the **Developer Self-Serve Portal** (Phase 1 personal key issuance + Phase 2 `127.0.0.1:8787` OIDC Token Broker tester). |

### Run Automated Verification Suites
```bash
pnpm typecheck && pnpm build
pnpm test        # Real Fastify + SQLite budget, SSE, top-up & revocation integration tests
pnpm test:py     # Python unittest suites for LiteLLM callbacks & Phase 2 loopback helper
```

---

## Quickstart 2: Full Docker Stack (1 Command)

Replicate the full multi-container production topology locally with real **PostgreSQL 16**, **Redis 7**, **LiteLLM OSS Gateway**, and the **unified Control Plane + compiled React UI**:

```bash
docker compose up --build
```

*(Equivalent Makefile shortcut: `make docker-up`. Tear down cleanly with `docker compose down -v`.)*

| Service | Local URL / Port | Purpose |
| :--- | :--- | :--- |
| **Control Plane + Admin UI** | `http://localhost:8080` | Fastify API (`/api/*`), Health check (`/healthz`), and compiled React Ops Console (`/`) |
| **LiteLLM OSS Gateway** | `http://localhost:4000` | Pinned LiteLLM OSS (`>= v1.111.0`, nonroot UID `65532`) with `callbacks.py` & `redis_budget.lua` |
| **PostgreSQL 16** | `localhost:5432` | Auto-initialized with `db/schema.sql` (`agy_control_plane` database) |
| **Redis 7** | `localhost:6379` | Authenticated Redis executing atomic 5-scope micro-USD Lua scripts |

---

## Quickstart 3: Production GCP Deployment (3 Simple Steps)

Deploy the entire private, HA, VPC-isolated governance stack to Google Cloud using **Cloud Shell** or any authenticated workstation (`gcloud` + `terraform >= 1.7.0`).

### Step 1: Bootstrap Project APIs, Artifact Registry, Model Armor & Secrets
```bash
export GCP_PROJECT_ID="your-gcp-project-id"
export GCP_REGION="us-central1"
export ENV_NAME="prod"

bash infra/scripts/bootstrap_gcp.sh
```
This script enables all required GCP APIs (and verifies `cloudscheduler.googleapis.com` is active), creates the `agy-governance` Artifact Registry repository, provisions the baseline Model Armor template, and seeds initial Secret Manager versions.

> **1-Time Pre-Flight Checklist after Bootstrap:**
> 1. Add your Entra ID / Cloud Identity OIDC Client Secret version:
>    ```bash
>    printf '%s' '<YOUR_OIDC_CLIENT_SECRET>' | gcloud secrets versions add "agy-oidc-client-secret-${ENV_NAME}" --data-file=- --project="${GCP_PROJECT_ID}"
>    ```
> 2. Enable your desired 3P partner models (Anthropic Claude, OpenAI) in the **Vertex AI Model Garden** console.
> 3. Enable **Data Access Audit Logs** (`DATA_READ` / `DATA_WRITE`) for `aiplatform.googleapis.com` to confirm Gemini Enterprise attribution headers.

### Step 2: Build & Push Container Images (`gcloud builds submit`)
Build both production nonroot images directly in **Cloud Build** (no local Docker daemon needed):

```bash
# 1. LiteLLM OSS Gateway (>= v1.111.0, nonroot UID 65532)
gcloud builds submit ./gateway \
  --tag "${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/agy-governance/agy-litellm-gateway:v1.111.0" \
  --project "${GCP_PROJECT_ID}"

# 2. Unified Control Plane API + Compiled React Admin UI
gcloud builds submit . \
  --project "${GCP_PROJECT_ID}" \
  --config /dev/stdin <<CBEOF
steps:
  - name: gcr.io/cloud-builders/docker
    args:
      - "build"
      - "-f"
      - "apps/api/Dockerfile"
      - "-t"
      - "${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/agy-governance/agy-control-plane:v1.0.0"
      - "."
images:
  - "${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/agy-governance/agy-control-plane:v1.0.0"
CBEOF
```

### Step 3: Configure Variables & Apply Modular Terraform
```bash
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars with your project_id, image URIs, FinOps/SOC IAM groups, and OIDC settings

terraform init

# Import the 4 secret shells pre-seeded in Step 1 so Terraform manages their IAM & lifecycle cleanly:
for s in agy-litellm-master-key agy-litellm-salt-key agy-pg-password agy-oidc-client-secret; do
  terraform import "module.security.google_secret_manager_secret.secrets[\"${s}\"]" \
    "projects/${GCP_PROJECT_ID}/secrets/${s}-${ENV_NAME}" || true
done

terraform validate
terraform plan
terraform apply
```

### Post-Apply Finishing Steps
1. **Initialize PostgreSQL Schema:** Apply `db/schema.sql` to the `agy_control_plane` database on Cloud SQL (`cloud_sql_private_ip` output).
2. **Create BigQuery FinOps Views & Reconciliation:** Update your Cloud Billing Detailed Export table name in `db/bigquery_views.sql` and run it in BigQuery.
3. **Attach Corporate PKI TLS Cert & Private DNS:** Upload your internal TLS certificate via `gcloud compute ssl-certificates create --region=${GCP_REGION}`, set `internal_alb_ssl_certificate_id` in `terraform.tfvars`, re-run `terraform apply`, and create Private Cloud DNS `A` records for `agy-gateway.corp.internal` and `ai-portal.corp.internal` pointing to the `internal_alb_ip` output.
4. **Run End-to-End Smoke Verification:**
   ```bash
   bash scripts/verify_gateway.sh "https://agy-gateway.corp.internal" "<TEST_VIRTUAL_API_KEY>"
   ```
   Then verify attribution in **Cloud Logging**:
   ```text
   protoPayload.serviceName="aiplatform.googleapis.com"
   AND protoPayload.requestMetadata.callerSuppliedUserAgent:"auth_method=gateway"
   ```

---

## Argolis Singapore (`asia-southeast1`) Cloudtop Deployment & Live `agy` CLI Testing

Deploy a complete, zero-org-policy-exception Argolis sandbox in **Singapore (`asia-southeast1`)** directly from your **Cloudtop terminal**—with **zero `allUsers` IAM bindings**, **zero public VM IPs**, **zero local Docker**, and live end-to-end verification using the real **`agy` CLI** (`>= 1.2.15`) against Vertex AI Model Garden.

### 1. Prepare an Isolated Cloudtop `gcloud` Config (One-Time)
Never run Argolis sandbox scripts with a `@google.com` corporate account. Create an isolated Cloudtop configuration and authenticate with Cloudtop ADC:

```bash
gcloud config configurations create argolis-agy
gcloud auth login admin@<ldap>.altostrat.com
gcloud auth application-default login
```

### 2. Deploy the Full Stack in Singapore (`asia-southeast1`)
```bash
bash infra/scripts/deploy_argolis.sh
# Optional flags:
#   bash infra/scripts/deploy_argolis.sh --existing-project <PROJECT_ID> --yes
```

What `deploy_argolis.sh` automates:
- **Safety Gate & Discovery:** Blocks `@google.com` / service-account contexts, verifies `terraform` + Cloudtop ADC, discovers your Argolis Org ID & open Billing Account, creates/links the project, and checks effective `constraints/run.allowedIngress`.
- **Audit Logs & Region-Aware Bootstrap:** Merges `DATA_READ` / `DATA_WRITE` Data Access audit logs for `aiplatform.googleapis.com` without clobbering existing IAM bindings, then runs `infra/scripts/bootstrap_gcp.sh` in `asia-southeast1` (enabling `iap.googleapis.com` + `dns.googleapis.com`, omitting Malicious URI from Model Armor in limited-support regions, and seeding all 4 secrets including a placeholder OIDC secret).
- **Remote Cloud Build & Cost-Optimized Argolis Terraform:** Builds both container images remotely in `asia-southeast1` (`ghcr.io/berriai/litellm-non_root:main-stable` gateway + monorepo Control Plane), writes `infra/terraform/terraform.tfvars` (`ZONAL` Cloud SQL `db-custom-2-7680`, `BASIC` 1 GiB Redis, `argolis_require_invoker_iam = true`, self-signed internal CA + Private Cloud DNS, and private IAP-only `agy-cli-test-vm-argolis` in `asia-southeast1-b`), imports the 4 pre-seeded Secret Manager shells, and runs `terraform apply`.
- **Private Test VM & Loopback Proxy:** Waits for IAP SSH on `agy-cli-test-vm-argolis`, uploads `client/loopback_helper/agy_auth_helper.py` and `scripts/verify_argolis_agy_cli.sh`, and starts `agy-argolis-proxy.service` on `127.0.0.1:8787` (injecting GCE Metadata Server OIDC tokens via `X-Serverless-Authorization` over HTTPS using `/etc/antigravity/corp-ca.pem`).

### 3. Run the 8-Gate Live `agy` CLI E2E Verification
```bash
gcloud compute ssh agy-cli-test-vm-argolis \
  --zone=asia-southeast1-b \
  --project="<PROJECT_ID>" \
  --tunnel-through-iap \
  --command="bash /tmp/verify_argolis_agy_cli.sh <PROJECT_ID>"
```

The verifier validates all **8 live E2E gates** end-to-end:
1. Control Plane `/healthz` reports `dbDriver == "postgres"`, `redisMode == "redis"`, `litellmMode == "remote"`.
2. Mints a live LiteLLM virtual key via the Control Plane API and verifies the returned key prefix.
3. Confirms unauthenticated inference calls return `HTTP 401`/`403`.
4. Verifies `agy --version` (`>= 1.2.15`), runs `agy models`, and executes `agy -p "Reply with exactly ARGOLIS_LIVE_OK"` against live Vertex AI Model Garden with zero Google sign-in prompt.
5. Triggers a **90% budget auto-downgrade** on a Pro request (`curl -i -N`) and asserts `X-AGY-Budget-Action: downgraded` with served model switched to Flash.
6. Triggers a **100% hard-stop (`HTTP 429`)** with Top-Up Portal URL, submits & approves a **Manager Top-Up**, and confirms `agy -p "Reply with UNLOCKED_OK"` immediately succeeds.
7. Streams a synthetic SSN (`John Doe SSN 123-45-6789`) through **Model Armor inline SDP** over `:streamGenerateContent?alt=sse` and asserts `HTTP 200` (zero `HTTP 400`).
8. Emits (and queries when permitted) **Cloud Logging** (`auth_method=gateway`) and **BigQuery** (`ag_finops.inference_usage_events`) verification commands.

### 4. Open the Live Admin Console in Cloudtop Chrome (IAP Tunnel)
```bash
gcloud compute ssh agy-cli-test-vm-argolis \
  --zone=asia-southeast1-b \
  --project="<PROJECT_ID>" \
  --tunnel-through-iap \
  -- -L 8787:127.0.0.1:8787
```
Then open `http://localhost:8787` in Cloudtop Chrome to inspect the live Admin Console, Budget Hierarchy, Top-Up Approvals, and Developer Portal.

### 5. Clean Teardown (`$0` Ongoing Spend)
```bash
bash infra/scripts/destroy_argolis.sh "<PROJECT_ID>"
# To also delete the entire Argolis sandbox project for $0 ongoing spend:
bash infra/scripts/destroy_argolis.sh "<PROJECT_ID>" --delete-project
```

---

## Modular Terraform Architecture (`infra/terraform/`)

The Terraform stack is split into 5 minimal-boilerplate, self-contained modules composed by `infra/terraform/main.tf`:

| Module | Path | Provisions |
| :--- | :--- | :--- |
| **Networking** | `modules/networking/` | Private VPC, Cloud Run VPC subnet (`private_ip_google_access = true`), ALB proxy-only subnet, PSA peering for SQL/Redis, Regional Internal HTTPS ALB serverless NEGs & URL map (`/v1beta/*` + `/v1/*` -> Gateway; `/api/*` + `/` -> Control Plane), and optional TLS forwarding rule. |
| **Security** | `modules/security/` | Least-privilege Service Accounts (`gateway_sa`, `control_plane_sa`, `idp_sync_sa`), minimal project IAM roles, Cloud KMS keyring + 90-day rotating CMEK key + BigQuery encryption SA grant, Secret Manager shells (`agy-litellm-master-key`, `agy-litellm-salt-key`, `agy-pg-password`, `agy-oidc-client-secret`) with per-secret IAM. |
| **Data** | `modules/data/` | Regional HA Cloud SQL PostgreSQL 16 (private IP only, `ENCRYPTED_ONLY` SSL, PITR, `litellm` & `agy_control_plane` DBs) + Standard HA Memorystore Redis 7.2 (private PSA, TLS + AUTH). |
| **Observability** | `modules/observability/` | Split-plane BigQuery datasets (`ag_finops` metadata-only + CMEK-encrypted `ag_audit_prompts` with configurable retention and strict SOC group IAM) + Pub/Sub `agy-budget-alerts` topic, pull subscription, and dead-letter topic. |
| **Cloud Run** | `modules/cloud_run/` | `agy-litellm-gateway` (`INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER`, `3600s` timeout, `min_instance_count = 1`, direct VPC egress, OTel Collector sidecar, no Cloud Run IAM check on Bearer route), `agy-control-plane` (API + React UI), and 15-minute Cloud Scheduler job (`*/15 * * * *`) calling `/api/v1/identity/sync` with `idp_sync_sa` OIDC token. |

---

## Phase 1 & Phase 2 Workstation MDM Rollout

Enterprise workstations receive locked gateway configuration through your MDM platform (**Microsoft Intune**, **Jamf Pro**, or **Ansible**).

> **CRITICAL PERMISSIONS WARNING (`0644` Mandatory):**
> `admin_settings.json` **must** be root/Administrator-owned and **world-readable (`0644`)**. Using `sudo cp` often leaves `0600`, which causes Antigravity to silently ignore the policy and fall back to consumer login! Always deploy with `install -m 0644` (macOS/Linux) or explicit `Users:(R)` ACLs (Windows).

### Exact MDM Installation Commands

**macOS (Jamf / MDM Script):**
```bash
sudo mkdir -p "/Library/Application Support/Antigravity"
sudo install -o root -g wheel -m 0644 \
  client/mdm/admin_settings.phase1.json \
  "/Library/Application Support/Antigravity/admin_settings.json"
```

**Linux (Ansible / Puppet / Bash):**
```bash
sudo mkdir -p /etc/antigravity
sudo install -o root -g root -m 0644 \
  client/mdm/admin_settings.phase1.json \
  /etc/antigravity/admin_settings.json
```

**Windows (Intune / PowerShell as Administrator):**
```powershell
$TargetDir = Join-Path $env:ProgramData "Antigravity"
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
$TargetFile = Join-Path $TargetDir "admin_settings.json"
Copy-Item -Force "client\mdm\admin_settings.phase1.json" $TargetFile
icacls $TargetFile /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "Users:(R)"
```

### Phase 1 vs. Phase 2 Rollout Path

| Rollout Phase | MDM Template | How Developers Authenticate | Key Posture |
| :--- | :--- | :--- | :--- |
| **Phase 1 (Weeks 1–3 Pilot)** | `client/mdm/admin_settings.phase1.json` | Points directly to `https://agy-gateway.corp.internal`. `gateway.apiKey` is **intentionally omitted** in MDM so developers sign in at `https://ai-portal.corp.internal` (Entra ID / Cloud Identity OIDC) and store their expiring 30-day personal key in `~/.antigravity/settings.json` or `AGY_LLM_GATEWAY_API_KEY`. | Expiring personal virtual key (30d TTL, immediately revocable) |
| **Phase 2 (Weeks 4–6 Zero-Static-Key)** | `client/mdm/admin_settings.phase2.json` | Deploy `client/loopback_helper/agy_auth_helper.py` as a signed LaunchAgent / systemd user unit / Windows Service listening strictly on `http://127.0.0.1:8787`, then push `admin_settings.phase2.json`. The helper runs OIDC PKCE + MFA via the OS browser and exchanges the JWT at `POST /api/v1/auth/exchange` for a 4-hour RAM-only ephemeral key. | **Zero static API keys on disk**; full MFA & Conditional Access |

> **JetBrains & Zed ACP Compatibility Note:**
> JetBrains and Zed ACP extensions (`1.3+`) strictly require `"wireProtocol": "genai"`. Both MDM templates lock `"wireProtocol": "genai"` across all Antigravity surfaces (App `2.15+`, CLI `1.2.15+`, VS Code, Visual Studio, JetBrains, Zed), while `AntigravityCompatCallback` in `gateway/callbacks.py` transparently normalizes Go `protojson` quirks so 3P Model Garden partner models (Claude, OpenAI) work seamlessly. *(Note: Antigravity Web does not support Enterprise Gateway mode; governed enterprise usage requires the desktop App, CLI, or IDE extensions.)*

---

## Operations Team Day-2 Guide

Platform Operations, FinOps, and InfoSec teams manage everyday governance directly from the **Admin Console** (`https://ai-portal.corp.internal` in production, `http://localhost:5173` locally) with immediate synchronization to PostgreSQL and Memorystore Redis:

1. **Managing `Org -> BU -> Team -> User` Budgets (`Budget Hierarchy` screen):**
   - Create or edit Business Units, Teams, and Users directly in the hierarchy tree.
   - Click any Org, BU, Team, or User row to open the **Policy Drawer** and adjust monthly USD caps, per-user daily runaway-loop limits, `70% / 85% / 90% / 100%` thresholds, or custom downgrade model mappings. Changes persist to Cloud SQL and sync to Redis (`agy:policy:*`) immediately.
2. **Managing Model Garden Pricing & Approved Models (`Model Garden & Pricing` screen):**
   - Add newly enabled Vertex AI Model Garden models, toggle model availability on/off, update per-1M token input/output/cached-read/thinking rates, configure `>200K` long-context multipliers, and choose the `90%` downgrade target model.
   - Check the **Overview -> Daily Cloud Billing Reconciliation** panel to spot any `> 1%` rate variance against GCP Cloud Billing Detailed Usage Export and update catalog rates with zero redeployment.
3. **Managing Model Armor DLP & Guardrail Settings (`Ops Settings` screen):**
   - Switch **Model Armor SDP** between `enforce_mask` (live PII/credential redaction on request & SSE response streams) and `observe_only`, or update the active `modelArmorTemplateId`.
   - Toggle `failClosedOnRedisError` (keep `true` in production so outages never allow unbounded spend), configure Slack/Teams webhook URLs and email recipients for `70/85/90/100%` alerts, and verify the SOC prompt audit retention window.
4. **Handling Top-Up Approvals & Emergency Unlocks (`Top-Up Approvals` screen):**
   - When a developer or team hits `100%`, the gateway returns `HTTP 429` with a direct link to the Top-Up Portal.
   - Team/BU Managers review pending requests (justification, requested USD, duration in days) and click **Approve**—atomically crediting `temp_topup_usd` in Postgres & Redis to lift the `429` block on the very next request. Ops admins can also issue an **Emergency Top-Up** directly for urgent production incidents.
5. **Entra ID / Cloud Identity Offboarding & Group Mapping (`Identity & Access` screen):**
   - Maintain **Group -> BU / Team / Role** auto-mapping rules so newly onboarded engineers inherit the right cost center and budget pool on first login.
   - The Terraform-managed **Cloud Scheduler** job (`agy-idp-directory-sync-<env>`) invokes `POST /api/v1/identity/sync` every **15 minutes** to sync group moves and automatically revoke keys for disabled accounts.
   - For immediate incident response or urgent termination, locate the user in the directory and click **Offboard & Revoke All Keys**—every active Phase 1 and Phase 2 key is revoked in LiteLLM and returns `HTTP 401` immediately.

---

## Repository Structure

```text
agy-budget-gateway-handover/
├── README.md                              # Customer setup, MDM rollout & Day-2 Operations guide
├── Makefile                               # Shortcuts: make setup, dev, test, docker-up, gcp-bootstrap, tf-apply
├── docker-compose.yml                     # 1-command full local stack (PG 16 + Redis 7 + LiteLLM + Control Plane)
├── packages/shared/                       # Canonical Zod schemas, TypeScript domain contracts & pricing catalog
├── apps/
│   ├── api/                               # Fastify Control Plane API, Token Broker, Live SSE Gateway & Dockerfile
│   └── web/                               # React 19 + Vite + Tailwind v4 Ops Console & Developer Portal
├── gateway/                               # Hardened LiteLLM OSS (>= v1.111.0), config.yaml, callbacks.py, redis_budget.lua
├── client/
│   ├── mdm/                               # Validated admin_settings.phase1.json & admin_settings.phase2.json
│   └── loopback_helper/                   # Phase 2 127.0.0.1:8787 OIDC PKCE loopback proxy + unit tests
├── db/
│   ├── schema.sql                         # Production Cloud SQL PostgreSQL 16 DDL
│   └── bigquery_views.sql                 # Split-plane FinOps views, Row-Level Security & Cloud Billing reconciliation
├── infra/
│   ├── scripts/
│   │   ├── bootstrap_gcp.sh               # API enablement (+ scheduler/IAP/DNS), AR repo, Model Armor & secrets
│   │   ├── deploy_argolis.sh              # One-command Argolis Singapore (asia-southeast1) Cloudtop deployment
│   │   └── destroy_argolis.sh             # Clean Terraform destroy, firewall cleanup & optional project deletion
│   └── terraform/
│       ├── main.tf                        # Clean root orchestrating modular GCP infrastructure
│       ├── variables.tf                   # Validated root inputs (zero unused variables)
│       ├── outputs.tf                     # Endpoints, ALB IP, SAs, data IPs, BQ datasets & Pub/Sub topics
│       ├── terraform.tfvars.example       # Copy-paste customer configuration template
│       └── modules/
│           ├── networking/                # Private VPC, subnet, PSA peering, Internal HTTPS ALB NEGs & URL map
│           ├── security/                  # SAs (gateway, control_plane, idp_sync), IAM, KMS CMEK, Secret Manager
│           ├── data/                      # Cloud SQL PostgreSQL 16 HA + Memorystore Redis 7.2 HA
│           ├── observability/             # Split-plane BigQuery (ag_finops + CMEK ag_audit_prompts) & Pub/Sub + DLQ
│           └── cloud_run/                 # LiteLLM Gateway (3600s + OTel), Control Plane & 15m IdP Sync Scheduler
└── scripts/
    ├── verify_gateway.sh                  # End-to-end production smoke, SSE, protojson & Model Armor test script
    └── verify_argolis_agy_cli.sh          # Live Argolis 8-gate agy CLI, budget downgrade/429/top-up & SDP verifier
```
