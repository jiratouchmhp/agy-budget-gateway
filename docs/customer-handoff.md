# Customer Handoff and APAC Replication Guide

Planning guide for enterprise IT, FinOps, and InfoSec teams adopting Antigravity Enterprise Budget Gateway, and a concise 15-minute POV replication runbook for field engineers across APAC.

## 0. Pay-As-You-Go (PAYG) Billing & Identity Architecture

Customers evaluating Google Antigravity often ask how this gateway relates to **Gemini Enterprise seat licenses**, **Google Cloud Project Pay As You Go**, and **BYOID / Workforce Identity Federation (WIF)**:

- **100% Pay-As-You-Go (no seat licenses required):** Every request routes through the Gateway's central service account (`agy-gateway-sa`, holding `roles/aiplatform.user`) to Vertex AI / Gemini Enterprise Agent Platform (`aiplatform.googleapis.com`) and bills strictly per token to your GCP Cloud Billing account. Gemini Enterprise contract attribution is preserved via `User-Agent` and `X-Goog-Api-Client` headers.
- **No per-developer GCP IAM or WIF pools required:** In Governed Gateway PAYG mode, developers authenticate with **Google Workspace / Cloud Identity** (IAP) or **BYOID external IdPs** (Microsoft Entra ID, Okta, Ping) directly against the Control Plane — **not** via Antigravity's built-in "Continue with Google Cloud" or "WIF Config" screens. Once `~/.gemini/config/config.json` or MDM `admin_settings.json` is installed, Antigravity App, CLI, and IDEs skip Google Cloud / WIF / Billing Model prompts automatically.
- **Hybrid Direct GCP PAYG / WIF support + 3-source visibility:** If a subset of users needs Antigravity Web or direct Cloud Identity / WIF login without a proxy, export a **Direct GCP PAYG / WIF** MDM profile (`GET /api/v1/ops/mdm-config/direct_paygo`) from **Gateway → Guardrails & Settings → Distribution & MDM** to lock `licenseType: "paygo"`, `gcpProjectId`, `gcpLocation`, and optional `wifProvider` so developers stay strictly on **Consumption Pay-As-You-Go** (never Gemini Enterprise seat-licensed native models). Link your Vertex AI Request-Response BigQuery table (`BQ_AGY_VERTEX_DIRECT_TABLE`) or `aiplatform.googleapis.com` Data Access Audit Sink (`BQ_AGY_VERTEX_AUDIT_TABLE`) in **Gateway → Guardrails & Settings → Telemetry & Alerts** so **Dashboard → Overview** and **Dashboard → Chargeback & FOCUS** unify Gateway PAYG + Direct Cloud Identity / WIF PAYG consumption with automatic Gateway SA exclusion to prevent double-counting.

## 1. APAC Region and Data Residency Matrix

Cloud Run, Cloud SQL, Memorystore Redis, Artifact Registry, Cloud KMS, and both BigQuery datasets (`ag_finops` and `ag_audit_prompts`) always deploy inside your chosen `REGION`.

Google Cloud Model Armor operates Regional Endpoints (REPs) in a subset of GCP regions. When you select an APAC Cloud Run region without a local Model Armor REP, `setup.sh`, `deploy.sh`, and `bootstrap_gcp.sh` automatically map `MODEL_ARMOR_LOCATION` (and its paired Cloud DLP inspect/de-identify templates) to the nearest supported APAC REP unless you pass `--model-armor-location` explicitly.

| Customer `REGION` | City | Cloud Run / SQL / Redis / BQ / KMS | Model Armor & DLP (`MODEL_ARMOR_LOCATION`) | Mapping | Malicious URI Filter |
| :--- | :--- | :--- | :--- | :--- | :---: |
| `asia-southeast1` | Singapore | `asia-southeast1` | `asia-southeast1` | Direct | Omitted |
| `asia-northeast1` | Tokyo | `asia-northeast1` | `asia-northeast1` | Direct | Omitted |
| `asia-northeast3` | Seoul | `asia-northeast3` | `asia-northeast3` | Direct | Omitted |
| `asia-south1` | Mumbai | `asia-south1` | `asia-south1` | Direct | Omitted |
| `australia-southeast2` | Melbourne | `australia-southeast2` | `australia-southeast2` | Direct | Omitted |
| `australia-southeast1` | Sydney | `australia-southeast1` | `australia-southeast2` (Melbourne) | Auto-mapped (in-country AU) | Omitted |
| `asia-southeast2` | Jakarta | `asia-southeast2` | `asia-southeast1` (Singapore) | Auto-mapped | Omitted |
| `asia-east1` | Taiwan | `asia-east1` | `asia-southeast1` (Singapore) | Auto-mapped | Omitted |
| `asia-east2` | Hong Kong | `asia-east2` | `asia-southeast1` (Singapore) | Auto-mapped | Omitted |
| `asia-northeast2` | Osaka | `asia-northeast2` | `asia-northeast1` (Tokyo) | Auto-mapped (in-country JP) | Omitted |

### InfoSec data residency notes

- **In-country APAC options:** Customers in Singapore, Japan (Tokyo or Osaka), South Korea (Seoul), India (Mumbai), and Australia (Sydney or Melbourne) keep compute, databases, audit logs, KMS keys, and Model Armor/DLP scanning strictly inside the same country.
- **Cross-border Model Armor review:** Customers in Indonesia (`asia-southeast2`), Taiwan (`asia-east1`), or Hong Kong (`asia-east2`) route inline Model Armor prompt/response sanitization through `asia-southeast1` (Singapore) by default. You can override this with `--model-armor-location` (for example, `asia-northeast1`) if your corporate compliance policy prefers another supported REP.
- **Vertex AI model endpoint:** Default Gemini 4 routes call the Vertex AI `global` endpoint (`VERTEX_AI_LOCATION=global`) for maximum model availability and throughput. If your regulator requires single-region LLM inference, update `vertex_location` in `gateway/config.yaml` and `VERTEX_AI_LOCATION` in Terraform to a regional Vertex AI endpoint that hosts your approved model catalog.

## 2. Monthly GCP Infrastructure Cost Estimate

The estimates below cover the always-on gateway and governance infrastructure (on-demand list pricing in `asia-southeast1` / `us-central1`). **Vertex AI model token charges are separate** and depend on developer prompt/output volume and cache hit rates.

| Component | `pilot` (Zonal / Trial) | `ha_prod` (Regional HA) | Notes |
| :--- | :---: | :---: | :--- |
| Cloud Run — LiteLLM Gateway (`4 vCPU`, `8 GiB`, min 1, `cpu_idle=false`) + OTel sidecar | ~$220–$300 / mo | ~$300–$600+ / mo | Scales up to 20 instances under heavy concurrent SSE traffic |
| Cloud Run — Control Plane (`2 vCPU`, `2 GiB`, min 1) | ~$55–$90 / mo | ~$90–$180 / mo | Serves Admin Console, **My Workspace** portal, and API |
| Cloud SQL PostgreSQL 16 | ~$110–$140 / mo (`ZONAL`, `db-custom-2-7680`) | ~$450–$560 / mo (`REGIONAL`, `db-custom-4-15360`) | Includes SSD storage and PITR backups |
| Memorystore for Redis 7.2 | ~$35–$45 / mo (`BASIC`, 1 GiB) | ~$240–$300 / mo (`STANDARD_HA`, 4 GiB) | Sub-millisecond 5-scope Lua ledger |
| Cloud NAT, Secret Manager, Cloud KMS, BigQuery, Pub/Sub, Model Armor | ~$30–$60 / mo | ~$80–$200 / mo | Model Armor and Cloud DLP scale with inspected token volume |
| **Estimated Infrastructure Total (excl. LLM tokens)** | **~$450–$650 / mo** | **~$1,200–$1,800 / mo** | Committed Use Discounts (CUDs) reduce steady-state Cloud SQL/Run spend |

For short customer workshops or demos, tear down resources with `make destroy ENV=pilot` once complete so idle Cloud SQL, Redis, and Cloud Run charges stop immediately.

## 3. Customer IT and InfoSec Pre-Flight Checklist

Complete these items before your kickoff deployment call so Day-0 deploy and Day-1 SSO onboarding finish in a single session:

### Cloud Platform & Terraform

- [ ] Target GCP Project ID provisioned and linked to an active Billing Account.
- [ ] Deploying engineer granted `roles/owner` on the project (or the scoped role list in [Getting Started](getting-started.md#required-gcp-iam-permissions)).
- [ ] Primary `REGION` confirmed against the APAC Residency Matrix above.
- [ ] For staging/prod GitOps: versioned GCS bucket created for remote Terraform state using [infra/terraform/backend.tf.example](../infra/terraform/backend.tf.example).
- [ ] Optional: BigQuery Cloud Billing Export table FQN (`project.dataset.gcp_billing_export_v1_...`) identified for **Dashboard → Overview** reconciliation.
- [ ] Optional: Third-party partner models (Anthropic Claude, OpenAI GPT, xAI Grok) enabled in Vertex AI Model Garden (or onboarded post-deploy via **Gateway → Models & Vault → + Onboard Model**) if required beyond the four Gemini 4 models.

### Identity Provider (Pick One)

- [ ] **Google Workspace / Cloud Identity (`gcp_identity`):**
  - Directory Customer ID (`C0XXXXXXX`) confirmed.
  - Corporate security groups created for admins, managers, developers, and FinOps viewers.
  - Workspace Super Admin ready to grant the **Groups Reader** admin role to `agy-control-plane-sa-<env>@<PROJECT_ID>.iam.gserviceaccount.com` right after `make deploy`.
- [ ] **Microsoft Entra ID (`oidc_sso`):**
  - App Registration created with Web Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.
  - `groups` claim enabled in ID tokens; Microsoft Graph Application permissions `GroupMember.Read.All` and `User.Read.All` granted admin consent.
  - Client secret ready to upload to Secret Manager (`agy-oidc-client-secret-<env>`).
- [ ] **Okta / Ping / Generic OIDC (`oidc_sso`):**
  - OIDC Auth Code + PKCE app created with Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback` and `groups` claim enabled.
  - Client secret ready to upload to Secret Manager (`agy-oidc-client-secret-<env>`).

### Networking, Security & Workstations

- [ ] Access mode chosen: `multi_device` (direct HTTPS `*.run.app` or External ALB + Cloud Armor) vs. `internal_vpc` (Private HTTPS ALB over Cloud VPN / Interconnect).
- [ ] Corporate web proxy / firewall allows outbound HTTPS to the Gateway and Control Plane hostnames with **SSE response buffering disabled** and idle timeout `>= 3600s`.
- [ ] InfoSec decision recorded for `ENABLE_CONSOLE_SOC_AUDIT_VIEWER` (`true` for in-console Plane B SOC review by `org_admin`/`bu_admin`, or `false` for BigQuery-only air-gapped SOC access).
- [ ] Dedicated IAM groups identified for `FINOPS_VIEWER_GROUP_EMAIL` (Plane A metadata) and `SOC_AUDIT_GROUP_EMAIL` (Plane B CMEK redacted audit).
- [ ] Endpoint engineering team ready to distribute zero-key-exposure `agy-connect.vsix` (v1.1.0) / `agy-connect` CLI (v1.1.0) packages via Jamf, Kandji, Intune, Homebrew, WinGet, or Ansible (or Phase 1 static `admin_settings.json` with `0644` / Windows `Users:(R)` for short Day-0 pilots).

## 4. APAC Field Replication Quick-Runbook (15-Minute POV)

Use this sequence to spin up a clean, repeatable customer POV in any APAC region with zero mock data:

### Step 1 — Preflight and generate environment config (2 min)

```bash
make doctor
./setup.sh --non-interactive \
  --env pilot \
  --project "<CUSTOMER_PROJECT_ID>" \
  --region "asia-southeast1" \
  --auth-mode gcp_identity \
  --domain "<CUSTOMER_DOMAIN>" \
  --gcp-customer-id "<C0XXXXXXX>" \
  --iap-members "user:<ADMIN_EMAIL>,domain:<CUSTOMER_DOMAIN>" \
  --org-name "<CUSTOMER_ORG_NAME>" \
  --monthly-cap 5000
```

If deploying to Sydney (`australia-southeast1`), Jakarta (`asia-southeast2`), Taiwan (`asia-east1`), Hong Kong (`asia-east2`), or Osaka (`asia-northeast2`), `setup.sh` automatically sets `MODEL_ARMOR_LOCATION` to the nearest supported APAC REP.

### Step 2 — Deploy and run the 8-gate live check (8–10 min)

```bash
make deploy ENV=pilot
make verify ENV=pilot
```

If using Google Cloud Identity, assign **Groups Reader** to the printed `Control Plane SA` in `https://admin.google.com`, then open the **Admin Console URL** and finish the 4-step Setup Wizard.

### Step 3 — Live 5-minute customer walkthrough

1. **Identity & RBAC:** Show live synced IdP groups and role mappings in **Access → Identity & SSO**; confirm `finops_viewer` sees FinOps + CSV export with zero SOC prompt visibility and zero mutation buttons, while `developer` is locked to **My Workspace**.
2. **Zero-Key-Exposure Workstation Onboarding (`agy-connect.vsix` v1.1.0 & `agy-connect` CLI v1.1.0):** Open **My Workspace** and run 1-click `antigravity://` enrollment into the Antigravity / VS Code extension (`agy-connect.vsix` v1.1.0) or enroll the `agy-connect` CLI (v1.1.0) using hardware-bound ES256 + DPoP tokens with zero static `sk-...` keys on disk. Send a live prompt through `gemini-4-hydrogen`, then inspect live personal spend, token anatomy, and remaining budget headroom in the VS Code **Antigravity Usage** sidebar and via `agy-connect usage --once`. *(Optional 5-minute Day-0 shortcut: mint a temporary Phase 1 static key in **My Workspace**, run `client/setup/setup_laptop_unix.sh` or `.ps1`, and run `agy models`.)*
3. **Progressive budget governance:** Lower a test user's monthly cap in **Budgets → People Directory** (or **Budgets → Org & BU Structure**) to trigger 90% auto-downgrade (`gemini-4-neon` -> `gemini-4-hydrogen`, `X-AGY-Budget-Action: downgraded`), then 100% hard stop (`HTTP 429` with `/?mode=portal&action=topup` link), then approve a top-up in **Budgets → Approvals** and confirm immediate unlock.
4. **Model Armor SDP & Split-Plane BigQuery:**
   - Send a prompt containing synthetic SSN `123-45-6780` -> show `[US_SOCIAL_SECURITY_NUMBER]` highlighted in **Access → Audit & Traces → SOC Prompt Audit**.
   - Send a prompt-injection attempt -> show fail-closed `HTTP 400` and `[BLOCKED_BY_MODEL_ARMOR:...]` badge in **SOC Prompt Audit**.
   - Switch to **Access → Audit & Traces → FinOps Ledger** -> verify zero prompt text exists in Plane A and click **Export CSV** for Finance chargeback (or inspect **Admin Changes** for every policy mutation).

### Step 4 — Clean teardown after POV

```bash
make destroy ENV=pilot
```

## Related Guides

- [Demo Guide & Seller Walkthrough](../DEMOGUIDE.md): 2-minute zero-GCP local demo and live customer walkthrough script.
- [Getting Started](getting-started.md): Full Day-0 setup, GitOps Terraform, and verification details.
- [Infrastructure and Security](infrastructure.md): Module breakdown, IAM, and Redis Lua architecture.
- [Admin and Developer Onboarding](onboarding.md): Detailed IdP setup, Setup Wizard, and MDM rollout.
- [Day-2 Operations](operations.md): Budget operations, BigQuery SQL, and troubleshooting.
