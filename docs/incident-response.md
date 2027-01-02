# Incident Response Playbook

Use this playbook to contain, investigate, and recover from security and availability incidents in AI Enterprise Gateway.

Replace `<PROJECT_ID>`, `<REGION>`, `<ENV>`, `<CONTROL_PLANE_URL>`, and `<GATEWAY_URL>` with your environment values. Never print newly generated secret values to terminal logs or tickets.

## 1. Severity Levels and First-15-Minute Triage

| Severity | Trigger examples | Target initial response | Containment priority |
| :--- | :--- | :--- | :--- |
| **SEV-1 (Critical)** | Leaked `LITELLM_MASTER_KEY`, `agy-broker-signing-key`, `AGY_UPDATE_SIGNING_PRIVATE_KEY_B64`, or `agy-pg-password`; unauthorized `org_admin` access; active prompt-injection or auth bypass; complete production outage | Immediate (<= 15 min) | Revoke/rotate credential, block affected traffic, preserve logs |
| **SEV-2 (High)** | Lost/stolen developer laptop; offboarded user still able to call Gateway; Model Armor fail-closed `503` spike (`MODEL_ARMOR_RATE_LIMITED` or 5xx outage); `revocation_outbox` stalled; compromised single-user PAT or OIDC client secret | <= 30 min | Targeted device/user/token revocation or quota mitigation |
| **SEV-3 (Medium)** | Single-team budget spike; `bq_usage_row_dropped` backlog; repeated `idp_sync_job_failure` with no active offboarding gap; `cloud_trace` degraded | <= 2 hours | Investigate cause, drain backlog, schedule fix |

### First-15-minute checklist (all SEV-1 / SEV-2)

1. Open an incident channel and assign an Incident Commander.
2. Snapshot current state before changing anything:
   - Active Cloud Run revisions (`gcloud run revisions list`).
   - Recent `admin_audit_events` and Cloud Logging (`severity>=WARNING`, `auth.*`, `MODEL_ARMOR_*`, `TOKEN_REUSE_DETECTED`).
   - `GET /api/v1/ops/health-summary` output.
3. Preserve evidence before deleting or overwriting records (see Section 7).
4. Execute the matching containment playbook below.

## 2. Credential and Key Compromise

### 2.1 Rotatable platform secrets (quick matrix)

For each compromised secret, add a new Secret Manager version, roll the dependent Cloud Run services (Cloud Run Jobs pick up `latest` on their next run), verify health, and then disable/destroy the exposed version.

| Secret (`-<ENV>`) | Dependent services | Rotation notes and immediate impact |
| :--- | :--- | :--- |
| `agy-litellm-master-key` | `agy-litellm-gateway`, `agy-control-plane` | Roll both services closely together (brief `401` between CP and Gateway during transition). Also rotate `AGY_BROKER_RELAY_SECRET` if unset (since fallback derives from it). |
| `agy-broker-signing-key` | `agy-control-plane` | Generate a new EC P-256 key (`openssl ecparam -name prime256v1 -genkey -noout`). In-flight 15m `agy_bt_<jwt>` tokens fail once with `401`; `agy-connect` refreshes automatically without user re-login. For zero-401 planned rotation, use dual-key `BROKER_SIGNING_KEYS_JSON`; during **compromise**, immediately remove the leaked key (do not keep it in `BROKER_SIGNING_KEYS_JSON`). |
| `AGY_BROKER_RELAY_SECRET` (if configured) | `agy-litellm-gateway`, `agy-control-plane` | Generate 32 random bytes (`openssl rand -hex 32`), add Secret Manager version, roll both services. |
| `agy-session-secret` | `agy-control-plane` | Signs browser cookies (`agy_session`, `agy_oidc_state`, `agy_saml_state`) and encrypts stored `enc:wh:v1:` webhook URLs. Rotating immediately signs out all browser sessions. Does **not** break TOTP 2FA enrollments (which use `agy-mfa-encryption-key`). |
| `agy-oidc-client-secret` (and `agy-idp-*`) | `agy-control-plane` | Rotate in the corporate IdP first, add the new Secret Manager version, roll Control Plane (or wait up to 5 min for per-source cache expiry), then revoke the old secret in the IdP. |
| `agy-pg-password` | `agy-litellm-gateway`, `agy-control-plane` | Follow [Rotating the database password](rollback.md#4-rotating-the-database-password) using `--prompt-for-password` or stdin (never pass plaintext `--password=` on the CLI). |
| `agy-redis-auth` | `agy-litellm-gateway`, `agy-control-plane` | Regenerate the Memorystore AUTH string (`gcloud redis instances update` / Terraform), update `agy-redis-auth-<ENV>`, roll both services, then verify `policiesSynced: true`. |
| `agy-mtls-edge-secret` | `agy-litellm-gateway` + ALB | Rotate via Terraform/Secret Manager so the ALB `custom_request_headers` (`X-AGY-LB-Edge-Secret`) and Gateway stay aligned. |
| `agy-client-ip-hash-salt` | `agy-litellm-gateway` | Add new 32-byte hex version and roll Gateway. Prior Plane B `client_ip_hash` rows remain valid but will not correlate with new rows. |
| `agy-ext-*` (external provider keys) | None (live read) | Rotate at the external vendor, add a new Secret Manager version, test in **Models**, then revoke the old vendor key. |
| Admin PAT (`pat_agy_...`) | N/A | Revoke immediately in **Identity and access -> API tokens** (or `DELETE /api/v1/auth/tokens/:id`), then inspect `admin_audit_events` for actions taken by that token. |

### 2.2 High-impact secrets that must NOT be blindly rotated

| Secret (`-<ENV>`) | Why blind rotation breaks data | Compromise procedure |
| :--- | :--- | :--- |
| **`agy-litellm-salt-key`** | Encrypts LiteLLM DB-stored model credentials in PostgreSQL (`litellm`). Changing it makes existing encrypted model credentials unreadable. | 1. Rotate all upstream external model API keys first. 2. Take a Cloud SQL backup. 3. During a maintenance window, remove DB-backed encrypted credentials from LiteLLM, rotate `agy-litellm-salt-key-<ENV>`, roll Gateway, and re-register/re-sync models via Control Plane (**Models -> Sync Drift**). |
| **`agy-mfa-encryption-key`** | AES-256-GCM key protecting enrolled TOTP 2FA secrets at rest in PostgreSQL (`agy_control_plane`). | 1. Treat any exposed database dump + leaked key as TOTP compromise. 2. Rotate `agy-mfa-encryption-key-<ENV>` and roll Control Plane. 3. Reset 2FA for all enrolled users (**People -> Edit -> Reset 2FA**) and require re-enrollment, or rely on Stage 3 corporate IdP MFA (`idp_only`). |
| **`agy-citizen-id-pepper`** | Peppered HMAC key for `citizen_id_hash` (1-citizen-1-grant deduplication). Rotating mid-cohort breaks deduplication and causes `409 CITIZEN_ID_CONFLICT`. | Rotate only at a cohort boundary, or temporarily pause new citizen enrollments while running a coordinated migration from a verified identity source. |

### 2.3 Compromise of the offline Ed25519 client update key (`AGY_UPDATE_SIGNING_PRIVATE_KEY_B64`)

If `AGY_UPDATE_SIGNING_PRIVATE_KEY_B64` is leaked, an attacker who also compromises your release mirror or TLS path could forge `SHA256SUMS.sig` for clients on `autoUpdate: "auto"`.

1. **Freeze automatic updates fleet-wide via MDM:** Push `agyConnect.autoUpdate: "notify"` (or `"off"`) in `managed_extension_settings.json` (and disable/freeze `CLIENT_RELEASE_BASE_URL` if untrusted).
2. **Generate a fresh Ed25519 keypair** (see [Infrastructure and Security](infrastructure.md#offline-ed25519-update-signing-setup)) and overwrite GitHub secrets `AGY_UPDATE_SIGNING_PRIVATE_KEY_B64` and `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`.
3. **Cut a new signed release** (for example `v2.0.1`) embedding the new public key into `agy-connect.vsix` and `agy-connect`, and rebuild the Control Plane image with the new `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64` build arg.
4. **Push the new release via MDM** (Jamf, Intune, or Ansible) rather than self-update so every workstation replaces the compromised pinned public key.
5. **Audit release artifacts:** Compare `SHA256SUMS` against the Sigstore Rekor bundle (`SHA256SUMS.sigstore.json`) and GitHub Actions build logs to verify no rogue package was published.

## 3. Compromised Device, User, or Workstation Fleet

### 3.1 Single lost or stolen laptop (`<1s` kill-switch)

```bash
# Find the active device ID
curl -fsS "${CONTROL_PLANE_URL}/api/v1/broker/devices?status=active&search=<EMAIL>&page=1&pageSize=25" \
  -H "Authorization: Bearer <TOKEN>"

# Revoke immediately (writes SET agy:revoked:device:<DEVICE_ID> "1" EX 3600)
curl -fsS -X DELETE "${CONTROL_PLANE_URL}/api/v1/broker/devices/<DEVICE_ID>?reason=compromised_device" \
  -H "Authorization: Bearer <TOKEN>"
```

`gateway/custom_auth.py` checks `agy:revoked:device:<DEVICE_ID>` uncached on every request and returns HTTP `401 DEVICE_REVOKED` in under 1 second. Other enrolled devices for the same user stay active.

### 3.2 Compromised user account

```bash
curl -fsS -X POST "${CONTROL_PLANE_URL}/api/v1/identity/users/<USER_UUID>/revoke" \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  -d '{"reason":"suspected_account_compromise","offboard":false}'
```

Set `"offboard": true` for permanent termination or `"offboard": false` to suspend pending investigation. Within 5 seconds, the Gateway rejects mTLS and `agy_bt_<jwt>` calls (`HTTP 403`), deletes LiteLLM keys, and invalidates browser sessions (`HTTP 403 USER_INACTIVE`). Also revoke the user's session in the corporate IdP and inspect Plane A/B BigQuery for unusual activity.

### 3.3 Fleet-wide emergency halt (broker or Phase 1 static keys)

- **Disable all Phase 1 static keys:**
  ```bash
  curl -fsS -X POST "${CONTROL_PLANE_URL}/api/v1/ops/revoke-phase1-keys" \
    -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
    -d '{"disablePhase1":true,"reason":"incident_containment"}'
  ```
- **Pause new enrollments and token refreshes:** Set `zeroExposureBrokerEnabled: false` via `PUT /api/v1/ops/settings` (`HTTP 403 BROKER_DISABLED`). Existing 15-minute `agy_bt_<jwt>` tokens expire naturally unless you also rotate `agy-broker-signing-key-<ENV>` (which invalidates all active tokens immediately).
- **Automatic refresh-token reuse detection:** If a stolen refresh token is replayed after the 60-second rotation grace window, the Control Plane returns `HTTP 401 TOKEN_REUSE_DETECTED` and revokes the entire `refresh_family_id`. Always investigate every `TOKEN_REUSE_DETECTED` event in Cloud Logging.

## 4. Model Armor Outage or Quota Exhaustion

By default, `MODEL_ARMOR_FAIL_ON_ERROR=true`. When Model Armor cannot complete a scan, the Gateway rejects calls with HTTP `503` instead of forwarding unscanned prompts.

### 4.1 Diagnose `4xx` vs. `429` quota vs. `5xx` outage

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="agy-litellm-gateway-'"${ENV}"'" AND (textPayload:"MODEL_ARMOR" OR jsonPayload.error_code=~"MODEL_ARMOR")' \
  --project="${PROJECT_ID}" --freshness=1h --limit=50 \
  --format="table(timestamp,severity,jsonPayload.error_code,jsonPayload.http_status,jsonPayload.message)"
```

- **HTTP `400` from Model Armor (client/payload error):** Typically an oversized chunk or invalid payload (remember the **65,536-token per-check limit**). Confirm it is isolated to specific requests rather than a service outage.
- **`MODEL_ARMOR_RATE_LIMITED` / `model_armor_quota_exceeded` (HTTP `429`):** Your project hit its `RequestsPerMinute` quota (default **1,200 checks/minute**).
  - Check whether `MODEL_ARMOR_VERDICT_CACHE_TTL_SEC` is still `86400` (24 hours) and Redis is healthy (a cold Redis flush causes a temporary burst of cache misses).
  - Check for a single runaway user/workload and reduce its RPM/TPM cap or daily limit.
  - Open an urgent Google Cloud Customer Care support case to raise Model Armor `RequestsPerMinute`.
- **HTTP `5xx` or timeouts from Model Armor (regional outage):**
  - Check the Google Cloud Service Health dashboard for your `MODEL_ARMOR_LOCATION`.
  - **Failover to another approved REP (if permitted by data residency):** Ensure the paired DLP and Model Armor templates exist in the backup REP, update `MODEL_ARMOR_LOCATION` / `model_armor_template_id` in Terraform/Console, and confirm traffic resumes with full scanning.
  - **Temporary `observe_only` override:** Only switch Model Armor out of enforcing mode in **Guardrails** with explicit, written CISO approval, a time-boxed ticket, and an audit entry. Never leave a production environment in `observe_only` silently after the incident resolves.

## 5. Offboarding Failure and `revocation_outbox` Drain

When a user is offboarded or a device is revoked while Redis or LiteLLM is briefly unreachable, the Control Plane writes a durable retry row to `revocation_outbox` (`apps/api/src/db/pgRepository.ts`, `db/schema.sql`) with `kind` values such as `redis_revoke_device` and `litellm_delete_key`.

### 5.1 Check scheduled IdP sync health

```bash
gcloud run jobs executions list \
  --job="agy-idp-directory-sync-job-${ENV}" \
  --region="${REGION}" --project="${PROJECT_ID}" --limit=10
```

If sync is failing (for example expired OIDC/Graph credentials or revoked Workspace Groups Reader), fix the credential, run a dry-run (`POST /api/v1/identity/sync?dryRun=true`), and then trigger a full execution:

```bash
gcloud run jobs execute "agy-idp-directory-sync-job-${ENV}" \
  --region="${REGION}" --project="${PROJECT_ID}" --wait
```

### 5.2 Inspect and drain `revocation_outbox`

Connect to `agy_control_plane` over your private VPC jump host / IAP tunnel or Cloud SQL Auth Proxy:

```sql
SELECT id, kind, target_id, attempts, last_error, next_retry_at, created_at
FROM revocation_outbox
ORDER BY created_at ASC
LIMIT 50;
```

Trigger the maintenance job to run `drainRevocationOutbox()` immediately (after confirming Redis and LiteLLM are healthy):

```bash
gcloud run jobs execute "agy-maintenance-job-${ENV}" \
  --region="${REGION}" --project="${PROJECT_ID}" --wait
```

If rows are backed off far into the future (`next_retry_at > NOW()`) after a prolonged outage, reset `next_retry_at = NOW()` for those rows and re-run `agy-maintenance-job-${ENV}`:

```sql
UPDATE revocation_outbox SET next_retry_at = NOW() WHERE next_retry_at > NOW();
```

Confirm the query returns `0` pending rows and verify Cloud Logging shows `maintenance_revocation_outbox_drained` with `failed: 0`. For compromised or edited workload service accounts, verify `revoked_before` was updated so pre-edit JWTs (checked directly against `iat`, bypassing the 5-second identity cache) are rejected immediately.

## 6. Break-Glass Admin Access (IdP Outage)

Local password login is disabled in `idp_only` and `gcp_identity` modes (`ALLOW_BOOTSTRAP_RECOVERY=false`). Use break-glass only when your corporate IdP or IAP is unavailable and an active `org_admin` requires emergency console access.

1. Record the incident ticket and obtain two-person approval if required by policy.
2. Enable break-glass temporarily:
   ```bash
   gcloud run services update "agy-control-plane-${ENV}" \
     --region="${REGION}" --project="${PROJECT_ID}" \
     --update-env-vars="ALLOW_BOOTSTRAP_RECOVERY=true"
   ```
3. Sign in at `https://<ADMIN_CONSOLE_HOST>/login?breakglass=1` as an active `org_admin` (TOTP 2FA is enforced if enrolled). The session is tagged `break_glass` and emits a high-severity `auth.bootstrap_recovery_login` audit event and warning log.
4. Perform only the minimum required recovery actions.
5. **Disable break-glass immediately** once the IdP recovers (and verify `terraform plan` shows no drift):
   ```bash
   gcloud run services update "agy-control-plane-${ENV}" \
     --region="${REGION}" --project="${PROJECT_ID}" \
     --update-env-vars="ALLOW_BOOTSTRAP_RECOVERY=false"
   ```
6. Rotate `agy-session-secret-<ENV>` after the incident if you want to immediately terminate the break-glass session, and review all `admin_audit_events` generated during the window.

## 7. Evidence Preservation and Post-Incident Review

- Export relevant `admin_audit_events` rows (`SELECT * FROM admin_audit_events WHERE event_ts BETWEEN ...`) to a write-once (retention-locked) GCS bucket.
- Copy relevant BigQuery partitions from `ag_finops` and `ag_audit_prompts` into an isolated forensics dataset (before the 30/90-day partition expiration on `ag_audit_prompts` drops them).
- Export Cloud Logging entries (including `cloudaudit.googleapis.com/activity` and `data_access`) covering the incident window.
- Never destroy an old Secret Manager version until you verify all live revisions have rolled and forensic correlation is finished; **disable** it first during containment.
- Complete a blameless post-incident review within 5 business days for SEV-1/SEV-2 events, documenting root cause, detection gap, timeline, and tracked preventive actions.
