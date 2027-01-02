# Customer Handoff and APAC Replication Guide

Use this guide to plan an enterprise rollout with IT, FinOps, and InfoSec teams, or to run a repeatable 15-minute customer POV anywhere in APAC.

## 0. Pay-As-You-Go Billing and Identity Architecture

Customers evaluating Antigravity often ask how this gateway compares to Gemini Enterprise seat licenses, direct Google Cloud Pay-As-You-Go, and Workforce Identity Federation (WIF). Here is the 30-second summary:

| Mode | Billing Model | Developer GCP IAM / WIF Required? | How Requests Authenticate |
| :--- | :--- | :---: | :--- |
| **Governed Gateway (Default)** | Pay-As-You-Go per token on GCP Cloud Billing | No | Users sign in via Workspace/Cloud Identity (IAP) or OIDC (Entra ID, Okta, Ping). The gateway calls Vertex AI with its own service account. |
| **Direct GCP / WIF (Hybrid)** | Pay-As-You-Go per token on GCP Cloud Billing | Yes (Cloud Identity or WIF pool) | Users sign in directly (for example, Antigravity Web). An MDM profile locks `licenseType: "paygo"` and the target project. |
| **Gemini Enterprise Seats** | Fixed per-user seat license | Yes | Separate licensing track; not required by this gateway. |

### Common billing and identity questions

- **How are tokens billed without seat licenses?** Every gateway request calls Vertex AI (`aiplatform.googleapis.com`) using `agy-gateway-sa` (`roles/aiplatform.user`) and bills strictly per token to your GCP Cloud Billing account. Gemini Enterprise contract attribution stays intact through `User-Agent` and `X-Goog-Api-Client` headers.
- **Why don't developers need GCP IAM or WIF pools in gateway mode?** Developers authenticate directly against the Control Plane using your corporate IdP. Once `~/.gemini/config/config.json` or MDM `admin_settings.json` is installed, Antigravity App, CLI, and IDEs skip the Google Cloud, WIF, and billing prompts automatically.
- **How do we support hybrid direct users without losing FinOps visibility?** Export a Direct GCP PAYG / WIF profile (`GET /api/v1/ops/mdm-config/direct_paygo`) from **Settings → Installers**. It locks `licenseType: "paygo"`, `gcpProjectId`, `gcpLocation`, and optional `wifProvider` so direct users stay on Pay-As-You-Go billing.
- **How do we avoid double-counting when both modes run together?** Link `BQ_AGY_VERTEX_DIRECT_TABLE` (Vertex AI Request-Response table) or `BQ_AGY_VERTEX_AUDIT_TABLE` (`aiplatform.googleapis.com` Data Access Audit Sink) in **Settings → Usage data**. **Home**, **Costs**, and **Chargeback** combine gateway and direct spend while excluding `agy-gateway-sa`.
- **Can developers use GitHub Copilot with the gateway?** Yes, in Copilot Chat in VS Code and in the Copilot CLI. Those calls are billed, budgeted, and checked like every other gateway call. Inline suggestions and GitHub's own models still run at GitHub. See [GitHub Copilot](github-copilot.md).
- **Can developers use Claude Code or OpenAI Codex with the gateway?** Yes. Enable **Claude Code** (routes `~/.claude/settings.json` over `/v1/messages`) or **OpenAI Codex** (routes `~/.codex/config.toml` over stateless `/v1/responses` for CLI, VS Code, and Desktop) in **Settings → Workstations → Approved AI tools**. Both use zero static keys via `agy-connect` (`v2.0.0`) or `agy-connect.vsix` and share the same budgets, Model Armor scanning, and reports. See [Claude Code](claude-code.md) and [OpenAI Codex](codex.md).
- **Can we benchmark models before rolling them out?** Yes. **Models → Evaluations** runs coding tasks and hidden tests inside the optional, zero-IAM, sandboxed `agy-eval-runner-<env>` Cloud Run Gen2 job (with per-attempt and per-run spend caps). See [Day-2 Operations](operations.md#evaluation-runner).

## 1. APAC Region and Data Residency Matrix

Cloud Run, Cloud SQL, Memorystore Redis, Artifact Registry, Cloud KMS, and both BigQuery datasets (`ag_finops` and `ag_audit_prompts`) always deploy inside your chosen `REGION`.

Google Cloud Model Armor runs Regional Endpoints (REPs) in a subset of GCP regions. When your chosen Cloud Run region has no local REP, `setup.sh`, `deploy.sh`, and `bootstrap_gcp.sh` automatically map `MODEL_ARMOR_LOCATION` and its paired Cloud DLP templates to the nearest supported APAC REP. Override this anytime with `--model-armor-location`.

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

- **In-country APAC options:** Singapore, Japan (Tokyo or Osaka), South Korea (Seoul), India (Mumbai), and Australia (Sydney or Melbourne) keep compute, databases, audit logs, KMS keys, and Model Armor/DLP scanning inside the same country.
- **Cross-border Model Armor review:** Deployments in Indonesia (`asia-southeast2`), Taiwan (`asia-east1`), or Hong Kong (`asia-east2`) route inline prompt and response inspection through `asia-southeast1` (Singapore) by default. Pass `--model-armor-location` (for example, `asia-northeast1`) if compliance requires another supported REP.
- **Vertex AI model endpoint and secret replication:** Default Day-0 Gemini 4 routes in `gateway/config.yaml` read `VERTEX_DEFAULT_LOCATION` (defaulting to `global` in `gateway/entrypoint.sh`, or your `GCP_REGION` when `STRICT_DATA_RESIDENCY=true`). If regulators require single-region LLM inference, set `vertex_default_location` in Terraform and each model's `vertexLocation` in the Admin Console (**Models → Active catalog** or **Model Garden MaaS**) to an approved regional endpoint. Configure `secret_replication_locations` (default `[var.region]` in `v2.0.0`) so Secret Manager payloads remain inside approved regions, and attach optional CMEK keys (`finops_cmek_key_id`, `sql_encryption_key_name`, `sql_dr_encryption_key_name`, `redis_customer_managed_key`, `pubsub_cmek_key_id`) where required. See [Compliance Matrix](compliance-matrix.md) for cross-border DPIA checkpoints.

## 2. Monthly GCP Infrastructure Cost Estimate

These estimates cover always-on gateway and governance infrastructure using on-demand list pricing in `asia-southeast1` and `us-central1`. **Vertex AI model token charges and Google Cloud Model Armor inspection are billed separately** and depend on developer usage, inspected text volume, and cache hit rates.

| Component | `pilot` (Zonal / Trial) | `ha_prod` (Regional HA) | Notes |
| :--- | :---: | :---: | :--- |
| Cloud Run — LiteLLM Gateway (`4 vCPU`, `8 GiB`, `cpu_idle=false`) + OTel sidecar | ~$220–$300 / mo (min 1) | ~$440–$600+ / mo (min 2) | Scales up to 20 instances under heavy concurrent SSE traffic. Each extra warm Gateway instance adds roughly $220–$300/month. |
| Cloud Run — Control Plane (`2 vCPU`, `2 GiB`) | ~$55–$90 / mo (min 1) | ~$90–$180 / mo (min 2) | Serves Admin Console, **My usage** portal, and API |
| Cloud SQL PostgreSQL 16 | ~$110–$140 / mo (`ZONAL`, `db-custom-2-7680`) | ~$450–$560 / mo (`REGIONAL`, `db-custom-4-15360`) | Includes SSD storage and PITR backups |
| Memorystore for Redis 7.2 | ~$35–$45 / mo (`BASIC`, 1 GiB) | ~$240–$300 / mo (`STANDARD_HA`, 4 GiB) | Sub-millisecond 5-scope Lua ledger |
| Cloud NAT, Secret Manager, Cloud KMS, BigQuery, Pub/Sub | ~$30–$60 / mo | ~$80–$200 / mo | BigQuery query and storage spend grows with team size and retention; excludes Model Armor |
| Google Cloud Model Armor | Variable (see below) | Variable (~$660–$5,000 / mo at 1,000 devs) | `calls/month x 2,000 to 15,000 tokens x $0.10 per million` (see table below) |
| **Estimated Base Infrastructure Total (excl. LLM tokens & Model Armor)** | **~$450–$650 / mo** | **~$1,300–$1,850+ / mo** | Baseline with 2 warm Gateways and 2 warm Control Planes; add ~$220–$300/month per extra warm Gateway. Committed Use Discounts (CUDs) reduce steady-state Cloud SQL/Run spend. |

### Model Armor cost estimate

Model Armor is billed per inspected token, so at enterprise scale it can exceed the fixed infrastructure total above. Estimate it with:

`calls/month x 2,000 to 15,000 tokens x $0.10 per million`

Assuming 22 workdays per month:

| Team size | Calls / dev / day | Calls / month | Typical Model Armor range |
| :--- | :---: | :---: | :---: |
| 100 developers | 150 | ~330,000 | ~$65–$500 / mo |
| 1,000 developers | 150 | ~3.3 million | ~$660–$5,000 / mo |
| 1,000 developers | 300 | ~6.6 million | ~$1,320–$10,000 / mo |
| 3,000 developers | 300 | ~19.8 million | ~$3,960–$30,000 / mo |

Short chats stay near the low end (around 2,000 inspected tokens per call), while long multi-turn coding sessions without cache hits reach up to roughly 15,000 tokens per call. The Gateway keeps a **24-hour Redis verdict cache** (`MODEL_ARMOR_VERDICT_CACHE_TTL_SEC`, default `86400`, renewed on every hit, storing verdicts only for clean text and keyed to the template's last-change time), which cuts repeat checks on unchanged system instructions and earlier turns during long chats (in testing, roughly 55% to 80% fewer repeat-checked tokens on long sessions compared with the earlier 5-minute TTL). Paired Cloud DLP (Sensitive Data Protection) inspection scales with inspected volume as well; check current regional list prices before finalizing budgets, and request a quota increase above 1,200 checks/minute before rolling out to 300+ developers (see [Model Armor quota and sizing](infrastructure.md#model-armor-quota-and-sizing)).

### Warm Gateway scaling cost (`ha_prod`)

Each extra always-on warm Gateway instance (`4 vCPU`, `8 GiB`, `cpu_idle=false`) in `ha_prod` adds roughly **`$220-$300/month`** (for example, raising `gateway_min_instances` from 1 to 2 adds ~$220-$300/month, and raising from 2 to 3 adds another ~$220-$300/month). Each instance serves up to 80 concurrent requests, and Cloud Run starts scaling out around 60% utilization (roughly 48 concurrent requests). When raising `gateway_max_instances`, stay within Cloud SQL's connection limit. For full **500 / 2,000 / 10,000 developer** sizing and monthly TCO tables, see [Capacity Sizing and TCO](capacity-and-tco.md).

For short workshops or customer demos, run `make destroy ENV=pilot` afterward so idle Cloud SQL, Redis, and Cloud Run charges stop right away.

## 3. Customer IT and InfoSec Pre-Flight Checklist

Complete these items before your kickoff call so Day-0 deployment and Day-1 SSO onboarding finish in one session.

### Cloud Platform and Terraform

- [ ] Target GCP Project ID created and linked to an active Billing Account.
- [ ] Deploying engineer granted `roles/owner`, or the scoped roles listed in [Getting Started](getting-started.md#required-gcp-iam-permissions).
- [ ] Primary `REGION` confirmed against the APAC Residency Matrix above.
- [ ] For staging or prod GitOps: versioned GCS bucket created for remote Terraform state using [infra/terraform/backend.tf.example](../infra/terraform/backend.tf.example).
- [ ] Optional: BigQuery Cloud Billing Export table FQN (`project.dataset.gcp_billing_export_v1_...`) identified for **Settings → Usage data** reconciliation.
- [ ] Optional: Enable third-party partner models (Anthropic Claude, OpenAI GPT, xAI Grok) in Vertex AI Model Garden if needed beyond Gemini 4. You can onboard them post-deploy via **Models → + Add model**.

### Identity Provider (Pick One)

- [ ] **Google Workspace / Cloud Identity (`gcp_identity`):**
  - Directory Customer ID (`C0XXXXXXX`) confirmed.
  - Security groups created for admins, managers, developers, and FinOps viewers.
  - Workspace Super Admin available to assign **Groups Reader** to `agy-control-plane-sa-<env>@<PROJECT_ID>.iam.gserviceaccount.com` right after `make deploy`.
- [ ] **Microsoft Entra ID (`oidc_sso`):**
  - App Registration created with Web Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback`.
  - `groups` claim enabled in ID tokens; Microsoft Graph Application permissions `GroupMember.Read.All` and `User.Read.All` granted admin consent.
  - Client secret ready to upload to Secret Manager (`agy-oidc-client-secret-<env>`).
- [ ] **Okta / Ping / Generic OIDC (`oidc_sso`):**
  - OIDC Auth Code + PKCE app created with Redirect URI `https://<ADMIN_CONSOLE_HOST>/api/v1/auth/oidc/callback` and `groups` claim enabled.
  - Client secret ready to upload to Secret Manager (`agy-oidc-client-secret-<env>`).

### Networking, Security, and Workstations

- [ ] Access mode chosen: `multi_device` (direct HTTPS `*.run.app` or External ALB + Cloud Armor) or `internal_vpc` (Private HTTPS ALB over Cloud VPN / Interconnect).
- [ ] Corporate proxy and firewall allow outbound HTTPS to Gateway and Control Plane hosts with **SSE response buffering disabled** and idle timeout `>= 3600s`.
- [ ] InfoSec decision recorded for `ENABLE_CONSOLE_SOC_AUDIT_VIEWER` (`true` for in-console Plane B review by `org_admin`/`bu_admin`, or `false` for BigQuery-only SOC access).
- [ ] IAM groups chosen for `FINOPS_VIEWER_GROUP_EMAIL` (Plane A metadata) and `SOC_AUDIT_GROUP_EMAIL` (Plane B CMEK redacted audit).
- [ ] Optional, for GitHub Copilot, Claude Code, and Codex: laptops run VS Code 1.147 or newer for Copilot Chat, plus `agy-connect.vsix` or `agy-connect` CLI `v2.0.0`. With Copilot Business or Copilot Enterprise, a GitHub admin is ready to turn on **Bring Your Own Language Model Key in VS Code** ([Copilot guide](github-copilot.md), [Claude Code guide](claude-code.md), [Codex guide](codex.md)).
- [ ] Endpoint team ready to package immutable `agy-connect.vsix` (`v2.0.0`), `agy-connect` CLI (`agy-connect service install`), and `managed_extension_settings.json` via Jamf, Kandji, Intune, Homebrew, WinGet, or Ansible. If enabling automatic client updates, Ed25519 signing keys (`AGY_UPDATE_SIGNING_PRIVATE_KEY_B64` / `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`) are configured in your release pipeline.

## 4. APAC Field Replication Quick-Runbook (15-Minute POV)

Follow these four steps to stand up a clean customer POV in any APAC region with zero mock data.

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

For Sydney (`australia-southeast1`), Jakarta (`asia-southeast2`), Taiwan (`asia-east1`), Hong Kong (`asia-east2`), or Osaka (`asia-northeast2`), `setup.sh` sets `MODEL_ARMOR_LOCATION` to the nearest supported APAC REP automatically.

### Step 2 — Deploy and run the 8-gate live check (8–10 min)

```bash
make deploy ENV=pilot
make verify ENV=pilot
```

When using Google Cloud Identity, grant **Groups Reader** to the printed `Control Plane SA` at `https://admin.google.com`. Then open the **Admin Console URL** and complete the 4-step Setup Wizard.

### Step 3 — Live 5-minute customer walkthrough

1. **Identity and RBAC:** Open **Identity and access → Sign-in** to show synced IdP groups and role mappings. Verify that `finops_viewer` sees cost reports and CSV export with no prompt text or write actions, while `developer` sees only **My usage** (`/me`).
2. **Workstation onboarding (no static API keys on disk):**
   - Open **My usage** (`/me`) and run 1-click `antigravity://` enrollment into `agy-connect.vsix`, or enroll `agy-connect` CLI with hardware-bound ES256 DPoP tokens.
   - Send a live prompt to `gemini-4-hydrogen`, then view personal spend, token breakdown, and remaining budget in the VS Code **AI Enterprise Gateway Usage** sidebar or with `agy-connect usage --once`.
   - Optional: open Copilot Chat in VS Code (or start the Copilot CLI with `copilot --model company-gateway/<id>`), pick one of your models, and show **GitHub Copilot** or **GitHub Copilot CLI** under **Apps** in **Costs**.
   - For a fast pilot shortcut, mint a temporary Phase 1 static key in **My usage**, save the downloaded `config.json` to `~/.gemini/config/config.json` (`chmod 600`), and run `agy models`.
3. **Progressive budget enforcement:** Lower a test user's monthly cap in **People** (or org/BU/team caps in **Budgets**).
   - At 90% spend, confirm auto-downgrade from `gemini-4-neon` to `gemini-4-hydrogen` (`X-AGY-Budget-Action: downgraded`).
   - At 100% spend, confirm the hard cap stops requests with `HTTP 429` and a `/?mode=portal&action=topup` link.
   - Approve the request in **Inbox** and confirm calls succeed right away.
4. **Model Armor masking and split-plane BigQuery:**
   - Send a prompt with synthetic SSN `123-45-6780` and verify `[US_SOCIAL_SECURITY_NUMBER]` masking in **Audit log → Security findings**.
   - Send a prompt-injection attempt and verify the `HTTP 400` block in **Audit log → Security findings** (and waiting triage item in **Inbox**).
   - Switch to **Costs → Requests** to confirm Plane A contains zero prompt text. Click **Export** for Finance CSV/chargeback, and open **Audit log → Admin changes** to review policy updates.

### Step 4 — Clean teardown after POV

```bash
make destroy ENV=pilot
```

## Related Guides

- [Demo Guide](../DEMOGUIDE.md): Local preview (`make demo-local`) and full live customer demo script.
- [Getting Started](getting-started.md): Day-0 setup, GitOps Terraform, and verification gates.
- [Admin and Developer Onboarding](onboarding.md): IdP setup, Setup Wizard, and MDM distribution.
- [GitHub Copilot](github-copilot.md): Setup for VS Code Chat and the Copilot CLI, what stays with GitHub, and fixes.
- [Citizen Programs](citizen-programs.md): Public-sector, ThaID federation, and Partner Portal deployments.
- [Infrastructure and Security](infrastructure.md): Architecture, IAM boundaries, and Redis Lua enforcement.
- [Day-2 Operations](operations.md): Budget operations, BigQuery SQL, and troubleshooting.
- [SIEM Forwarding (Splunk and Google SecOps)](siem-forwarding.md): Cloud Logging filters, Pub/Sub routing, and the built-in blocked-attack alert.
- [Capacity Sizing and TCO](capacity-and-tco.md): Full 500 / 2,000 / 10,000 developer sizing, quotas, and monthly cost estimates.
- [Compliance Matrix](compliance-matrix.md): Control mappings supporting customer alignment with SOC 2 Type II, ISO/IEC 27001, ISO/IEC 42001, GDPR, and PDPA.
- [Disaster Recovery](disaster-recovery.md), [Incident Response](incident-response.md), [VPC-SC and Air-Gap Guide](vpc-sc-and-airgap.md), and [Pentest and Trust Boundaries](pentest-and-trust-boundaries.md): Continuity, security, and air-gap runbooks.
