# Rollback, Restore, and Password Rotation

Use this runbook to roll back a release using pinned container digests, restore Cloud SQL PostgreSQL from a backup or Point-in-Time Recovery (PITR), or rotate the database password.

For full regional outage failover/failback (cross-region Cloud SQL DR replica), Redis `noeviction` cold rebuild, and quantitative RPO/RTO targets, see [Disaster Recovery](disaster-recovery.md). For schema migration rules, see [Database Migrations](database-migrations.md).

Replace `my-gcp-project`, `<REGION>`, and `<ENV>` (for example `pilot` or `prod`) with your environment values.

## 1. Before You Roll Back

- **Use pinned `@sha256` digests, never rebuild a moving tag.** Although `v2.0.0` pins `LITELLM_IMAGE` to an immutable `@sha256:` digest in `gateway/Dockerfile` (and requires a pinned digest in `ha_prod`), rebuilding an older Git tag without pinning pulls whatever upstream LiteLLM image happens to be current. Always roll back using recorded `@sha256:` digests from Artifact Registry.
- **Do not rely on `deploy.sh --skip-build` for a rollback.** `--skip-build` points to the most recently built environment tag rather than your previous known-good revision digest.
- **Note all workloads that share an image:**
  - `agy-litellm-gateway-<ENV>` (Cloud Run service) uses `gateway_image`.
  - `agy-control-plane-<ENV>` (Cloud Run service) uses `control_plane_image`.
  - These Cloud Run jobs also use `control_plane_image`: `agy-idp-directory-sync-job-<ENV>` (in `multi_device` or IAP mode), `agy-maintenance-job-<ENV>`, and (if enabled) `agy-weekly-finops-digest-job-<ENV>` and `agy-bootstrap-reset-job-<ENV>`.
  - `agy-eval-runner-<ENV>` (optional Cloud Run job) uses `eval_runner_image`.

### Pre-check when rolling back to `v1.1.0` after an evaluation

If you are downgrading to `v1.1.0` from a pre-fix build where at least one model evaluation was run, the `issued_keys` table in `agy_control_plane` may contain rows with `auth_phase = 'eval_runner'`. Because `v1.1.0` enforces an older `issued_keys_auth_phase_check` constraint on startup, the `v1.1.0` Control Plane and its Cloud Run jobs exit with status `1` until those rows are updated.

Connect to the `agy_control_plane` database (via your VPC jump host / IAP tunnel or Cloud SQL Auth Proxy) and run this command **before** shifting traffic or applying a `v1.1.0` rollback:

```sql
UPDATE issued_keys SET auth_phase = 'phase2_broker' WHERE auth_phase = 'eval_runner';
```

Release 1 and later store evaluation keys with `auth_phase = 'phase2_broker'` and `is_eval_runner = TRUE`, and migrate any existing `'eval_runner'` rows automatically at startup. You only need the manual command above when rolling back from a pre-fix build to `v1.1.0`.

## 2. Rolling Back to the Previous Image Digest

### Step 1: Find the previous known-good revisions and digests

Check recent Cloud Run revisions (and the digests recorded in `environments/<ENV>/generated.auto.tfvars` or Artifact Registry):

```bash
export PROJECT_ID="my-gcp-project"
export REGION="<REGION>"
export ENV="<ENV>"

gcloud run revisions list --service="agy-control-plane-${ENV}" \
  --region="${REGION}" --project="${PROJECT_ID}" \
  --format="table(metadata.name,status.conditions[0].status,metadata.creationTimestamp,spec.containers[0].image)"

gcloud run revisions list --service="agy-litellm-gateway-${ENV}" \
  --region="${REGION}" --project="${PROJECT_ID}" \
  --format="table(metadata.name,status.conditions[0].status,metadata.creationTimestamp,spec.containers[0].image)"

gcloud artifacts docker images list \
  "${REGION}-docker.pkg.dev/${PROJECT_ID}/agy-governance/agy-control-plane" \
  --include-tags --sort-by="~UPDATE_TIME" --limit=10 --project="${PROJECT_ID}"

gcloud artifacts docker images list \
  "${REGION}-docker.pkg.dev/${PROJECT_ID}/agy-governance/agy-litellm-gateway" \
  --include-tags --sort-by="~UPDATE_TIME" --limit=10 --project="${PROJECT_ID}"
```

Save the exact `@sha256:` image URIs for the previous known-good release:

```bash
export PREV_CP_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/agy-governance/agy-control-plane@sha256:<PREV_CP_DIGEST>"
export PREV_GW_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/agy-governance/agy-litellm-gateway@sha256:<PREV_GW_DIGEST>"
```

### Step 2 (Optional, urgent outage): Shift Cloud Run traffic immediately

If you need traffic back on the previous revision right away before running Terraform, route 100% of traffic to the last healthy revision of each service and update the scheduled jobs to match (complete the `v1.1.0` SQL pre-check above first if applicable):

```bash
gcloud run services update-traffic "agy-control-plane-${ENV}" \
  --to-revisions="<PREV_CP_REVISION>=100" \
  --region="${REGION}" --project="${PROJECT_ID}"

gcloud run services update-traffic "agy-litellm-gateway-${ENV}" \
  --to-revisions="<PREV_GW_REVISION>=100" \
  --region="${REGION}" --project="${PROJECT_ID}"

gcloud run jobs update "agy-maintenance-job-${ENV}" \
  --image="${PREV_CP_IMAGE}" --region="${REGION}" --project="${PROJECT_ID}"

# Run if the directory sync job exists in your environment (multi_device or IAP mode):
gcloud run jobs update "agy-idp-directory-sync-job-${ENV}" \
  --image="${PREV_CP_IMAGE}" --region="${REGION}" --project="${PROJECT_ID}"
```

Also update `agy-weekly-finops-digest-job-${ENV}`, `agy-bootstrap-reset-job-${ENV}`, or `agy-eval-runner-${ENV}` with their previous `@sha256` digest if those optional jobs are deployed.

### Step 3: Apply the pinned rollback in Terraform (removes drift)

Even if you ran Step 2, apply the pinned digests in Terraform so the next deployment does not roll services and jobs forward, and so every job and sidecar stays aligned. Cloud Run only shifts traffic to a new revision after its startup probe passes.

```bash
terraform -chdir=infra/terraform workspace select "${ENV}"

terraform -chdir=infra/terraform plan \
  -var-file="../../environments/${ENV}/generated.auto.tfvars" \
  -var-file="../../environments/${ENV}/overrides.tfvars" \
  -var="gateway_image=${PREV_GW_IMAGE}" \
  -var="control_plane_image=${PREV_CP_IMAGE}"

terraform -chdir=infra/terraform apply \
  -var-file="../../environments/${ENV}/generated.auto.tfvars" \
  -var-file="../../environments/${ENV}/overrides.tfvars" \
  -var="gateway_image=${PREV_GW_IMAGE}" \
  -var="control_plane_image=${PREV_CP_IMAGE}"
```

If `agy-eval-runner-${ENV}` is enabled, also pass `-var="eval_runner_image=<PREV_EVAL_DIGEST>"` (or `-var="eval_runner_image="` when rolling back to `v1.1.0`).

If you manually pinned traffic in Step 2, return both services to `--to-latest` once Terraform finishes creating the rolled-back revisions:

```bash
gcloud run services update-traffic "agy-control-plane-${ENV}" --to-latest --region="${REGION}" --project="${PROJECT_ID}"
gcloud run services update-traffic "agy-litellm-gateway-${ENV}" --to-latest --region="${REGION}" --project="${PROJECT_ID}"
```

### Step 4: Verify the rollback

1. Confirm both `/api/v1/health` (`dbConnected: true`, `redisConnected: true`, `policiesSynced: true`) on the Control Plane and `/health/readiness` on the Gateway return HTTP `200`.
2. Run `make verify-prod ENV="${ENV}"` (or `make verify ENV="${ENV}"` if Phase 1 keys are open).
3. Trigger or inspect the next execution of `agy-idp-directory-sync-job-${ENV}` and `agy-maintenance-job-${ENV}` to verify they succeed without startup errors.

## 3. Restoring a Cloud SQL Backup or PITR Clone

The Cloud SQL PostgreSQL 16 instance `agy-budget-pg-<ENV>` holds both `agy_control_plane` and `litellm` on a private IP. Automated backups (default 14 retained) and Point-in-Time Recovery (default 7 days of transaction logs on Enterprise edition) are enabled by default.

### Option A: In-place backup restore (overwrites the live instance)

In-place restore replaces both `agy_control_plane` and `litellm` and restarts the instance. Take a safety backup first if the current state may be needed for forensics.

```bash
# 1. List available backups
gcloud sql backups list --instance="agy-budget-pg-${ENV}" --project="${PROJECT_ID}"

# 2. Pause scheduled Cloud Scheduler jobs during the restore
gcloud scheduler jobs pause "agy-idp-directory-sync-${ENV}" --location="${REGION}" --project="${PROJECT_ID}"
gcloud scheduler jobs pause "agy-maintenance-${ENV}" --location="${REGION}" --project="${PROJECT_ID}"
# If enabled:
# gcloud scheduler jobs pause "agy-weekly-finops-digest-${ENV}" --location="${REGION}" --project="${PROJECT_ID}"

# 3. Restore the selected backup
gcloud sql backups restore "<BACKUP_ID>" \
  --restore-instance="agy-budget-pg-${ENV}" \
  --project="${PROJECT_ID}"
```

After `gcloud sql instances describe "agy-budget-pg-${ENV}" --format="value(state)"` reports `RUNNABLE`:

1. Roll both `agy-control-plane-${ENV}` and `agy-litellm-gateway-${ENV}` (see label-bump command in Section 4) so stale database connections reset and the Control Plane resyncs Redis.
2. Resume the paused Cloud Scheduler jobs with `gcloud scheduler jobs resume`.
3. Verify `/api/v1/health` and recent logs.

### Option B: Point-in-Time Recovery (PITR) clone (safer, non-destructive)

PITR cloning creates a separate PostgreSQL instance at an exact UTC timestamp without touching the live database:

```bash
gcloud sql instances clone "agy-budget-pg-${ENV}" "agy-budget-pg-${ENV}-pitr" \
  --point-in-time="2026-12-30T02:00:00Z" \
  --project="${PROJECT_ID}"
```

1. Connect to `agy-budget-pg-${ENV}-pitr` over your private VPC (or Cloud SQL Auth Proxy) and inspect the recovered rows.
2. Export and restore only the needed database or tables into `agy-budget-pg-${ENV}` (pausing Cloud Scheduler jobs and rolling the Cloud Run services afterward), or swap after validating schema and spend counters.
3. Delete the temporary clone once you finish so it stops incurring charges (disable deletion protection on the clone first if it was copied from `ha_prod`).

## 4. Rotating the Database Password

`infra/terraform/modules/data/main.tf` uses Terraform `>= 1.11` write-only password management (ignoring manual drift after creation), so Terraform will not overwrite a rotated password or persist it in state on later applies. Both Cloud Run services and all Control Plane Cloud Run jobs mount `agy-pg-password-<ENV>` from Secret Manager.

Expect a brief window of HTTP `503` responses between updating the PostgreSQL user password and finishing the Cloud Run rollouts, so run this during a planned maintenance window.

```bash
export PROJECT_ID="my-gcp-project"
export REGION="<REGION>"
export ENV="<ENV>"

# 1. Generate a strong URL-safe password in a 0600 temp file (never pass --password on the CLI where ps can expose it)
umask 077
PW_TMP="$(mktemp)"
trap 'rm -f "${PW_TMP}"' EXIT
openssl rand -base64 24 | tr -d '\n' | tr '+/' '-_' > "${PW_TMP}"

# 2. Add the new password as the latest Secret Manager version
gcloud secrets versions add "agy-pg-password-${ENV}" \
  --data-file="${PW_TMP}" --project="${PROJECT_ID}" --quiet

# 3. Update the PostgreSQL 'agy' user via --prompt-for-password (reads stdin / prompt; not visible in process args)
printf '%s\n' "$(cat "${PW_TMP}")" | gcloud sql users set-password "agy" \
  --instance="agy-budget-pg-${ENV}" \
  --prompt-for-password \
  --project="${PROJECT_ID}" --quiet

# Or, if running interactively without piping, run:
# gcloud sql users set-password "agy" --instance="agy-budget-pg-${ENV}" --prompt-for-password --project="${PROJECT_ID}"

# Remove the temporary file immediately
rm -f "${PW_TMP}"

# 4. Roll both Cloud Run services so new revisions mount version 'latest'
ROTATED_AT="$(date +%Y%m%d%H%M)"
gcloud run services update "agy-litellm-gateway-${ENV}" \
  --region="${REGION}" --project="${PROJECT_ID}" \
  --update-labels="pg-pw-rotated=${ROTATED_AT}"

gcloud run services update "agy-control-plane-${ENV}" \
  --region="${REGION}" --project="${PROJECT_ID}" \
  --update-labels="pg-pw-rotated=${ROTATED_AT}"
```

Cloud Run jobs resolve `version = "latest"` on each execution, so they pick up the new password automatically on their next run (trigger `agy-maintenance-job-${ENV}` once if you want immediate confirmation).

After verifying `/api/v1/health` (`dbConnected: true`) on the Control Plane and `/health/readiness` on the Gateway, disable the superseded Secret Manager version:

```bash
gcloud secrets versions list "agy-pg-password-${ENV}" --project="${PROJECT_ID}"
gcloud secrets versions disable "<OLD_VERSION>" --secret="agy-pg-password-${ENV}" --project="${PROJECT_ID}"
```

**Do not rotate `agy-litellm-salt-key-<ENV>`** during a database password change; rotating it breaks decryption of stored LiteLLM model credentials. For other platform secrets (including `agy-broker-signing-key-<ENV>`), see [Day-2 Operations](operations.md#rotating-platform-secrets-and-agy-broker-signing-key-env).
