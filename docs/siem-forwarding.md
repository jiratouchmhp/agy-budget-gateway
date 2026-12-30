# SIEM Forwarding (Splunk and Google SecOps)

The Gateway and Control Plane already write single-line JSON records for blocked attacks and admin changes to standard output, which Cloud Run sends straight to Cloud Logging. You do not need to deploy a custom log agent or change application code to forward them to Splunk or Google SecOps (Chronicle).

Replace `my-gcp-project`, `<REGION>`, and `<ENV>` (for example `pilot` or `prod`) with your environment values.

## Built-in blocked-attack alert (1 per hour)

Even before you connect a SIEM, Terraform (`infra/terraform/modules/observability/main.tf`, enabled by default with `enable_monitoring_alerts = true`) creates a Cloud Monitoring log-based alert on:

```text
jsonPayload.component="agy-litellm-gateway" AND jsonPayload.model_armor_verdict="BLOCKED"
```

- **Rate limit:** At most one notification per hour (`3600s`), so a burst of blocked attempts does not flood on-call inboxes.
- **Recipients:** Delivered to the existing Cloud Monitoring notification channels configured by `alert_notification_email` (falling back to `admin_user_email`) and, when set, `alert_webhook_channel_url` in `environments/<env>/overrides.tfvars`.
- **Console triage:** Every blocked prompt or response also opens an urgent item in **Inbox** (`/inbox`) and writes a `BLOCKED` row to BigQuery `ag_audit_prompts.prompt_audit_events`. (There is no separate security-recipient email list inside **Settings → Notifications**; use Cloud Monitoring channels or your SIEM for alerting.)

## What gets logged (no prompt text)

Neither stdout event includes raw prompt or response text. Redacted prompt and response payloads stay inside the CMEK-encrypted BigQuery table `ag_audit_prompts.prompt_audit_events`.

| Event | Source | Severity | Key `jsonPayload` fields |
| :--- | :--- | :--- | :--- |
| **Model Armor blocked prompt or response** | `agy-litellm-gateway-<ENV>` (`gateway/callbacks.py`) | `WARNING` | `component="agy-litellm-gateway"`, `message` (`Model Armor blocked prompt` or `Model Armor blocked response`), `model_armor_verdict="BLOCKED"`, `error_code` (`MODEL_ARMOR_PROMPT_BLOCKED` / `MODEL_ARMOR_RESPONSE_BLOCKED`), `detected_findings`, `http_status=400`, `user_email`, `bu_id`, `team_id`, `repo_slug`, `project_tag`, `requested_model`, `served_model`, `request_id` (plus `trace` / `spanId` promoted from `logging.googleapis.com/trace` and `spanId`) |
| **Admin audit change** | `agy-control-plane-<ENV>` (`apps/api/src/routes/context.ts`) | `NOTICE` | `agy_siem_event="admin_audit"`, `auditId`, `eventTs`, `actorEmail`, `actorRole`, `action`, `targetType`, `targetId`, `summary`, `clientIp`, `userAgent`, `authSource`, `requestId`, `buId` |
| **Completed call with masked finding** *(optional)* | `agy-litellm-gateway-<ENV>` (`gateway/callbacks.py`) | `INFO` | `component="agy-litellm-gateway"`, `message="Gateway inference completed"`, `model_armor_verdict="MASKED"`, `detected_findings`, `user_email`, `bu_id`, `team_id`, `served_model`, `request_id`, `estimated_usd` |

Admin `before` and `after` JSON snapshots remain in PostgreSQL `admin_audit_events` (not in stdout logs). For response blocks, the Gateway line also includes token counts and `estimated_usd` when the upstream model already generated output.

## Cloud Logging sink filters

Pick the filter that matches what your security team collects:

- **Blocked prompts and responses only:**

  ```text
  jsonPayload.component="agy-litellm-gateway" AND jsonPayload.model_armor_verdict="BLOCKED"
  ```

- **Admin audit changes only:**

  ```text
  jsonPayload.agy_siem_event="admin_audit"
  ```

- **Both blocked attacks and admin changes (recommended default):**

  ```text
  (jsonPayload.component="agy-litellm-gateway" AND jsonPayload.model_armor_verdict="BLOCKED") OR jsonPayload.agy_siem_event="admin_audit"
  ```

- **Include masked findings too** *(higher volume)*: replace `jsonPayload.model_armor_verdict="BLOCKED"` with `jsonPayload.model_armor_verdict=("BLOCKED" OR "MASKED")`.

If more than one environment shares the same GCP project, restrict each clause to its Cloud Run service name (for example `resource.labels.service_name="agy-litellm-gateway-<ENV>"` and `resource.labels.service_name="agy-control-plane-<ENV>"`).

Preview matching records before creating the sink:

```bash
export PROJECT_ID="my-gcp-project"
export REGION="<REGION>"
export ENV="<ENV>"

gcloud logging read \
  '(jsonPayload.component="agy-litellm-gateway" AND jsonPayload.model_armor_verdict="BLOCKED") OR jsonPayload.agy_siem_event="admin_audit"' \
  --project="${PROJECT_ID}" --freshness=7d --limit=10
```

## Step 1: Create the Pub/Sub topic and Cloud Logging sink

Routing through Pub/Sub buffers events during SIEM maintenance and lets you attach a dead-letter topic so failed deliveries are not lost. Set `--expiration-period=never` on the subscription so quiet periods do not trigger Pub/Sub's 31-day idle expiry.

```bash
# 1. Create the topic and a pull subscription (used by Splunk Dataflow or pull verification):
gcloud pubsub topics create "agy-siem-events-${ENV}" --project="${PROJECT_ID}"

gcloud pubsub subscriptions create "agy-siem-events-sub-${ENV}" \
  --topic="agy-siem-events-${ENV}" \
  --expiration-period=never \
  --project="${PROJECT_ID}"

# 2. Create the Cloud Logging sink:
gcloud logging sinks create "agy-siem-sink-${ENV}" \
  "pubsub.googleapis.com/projects/${PROJECT_ID}/topics/agy-siem-events-${ENV}" \
  --log-filter='(jsonPayload.component="agy-litellm-gateway" AND jsonPayload.model_armor_verdict="BLOCKED") OR jsonPayload.agy_siem_event="admin_audit"' \
  --project="${PROJECT_ID}"

# 3. Grant the sink's service account permission to publish to the topic:
WRITER_ID="$(gcloud logging sinks describe "agy-siem-sink-${ENV}" \
  --project="${PROJECT_ID}" --format='value(writerIdentity)')"

gcloud pubsub topics add-iam-policy-binding "agy-siem-events-${ENV}" \
  --member="${WRITER_ID}" \
  --role="roles/pubsub.publisher" \
  --project="${PROJECT_ID}"
```

Verify that logs arrive by making a harmless admin update (or sending a test blocked prompt), then pulling one message:

```bash
gcloud pubsub subscriptions pull "agy-siem-events-sub-${ENV}" \
  --project="${PROJECT_ID}" --limit=5
```

Pass `--auto-ack` once you confirm the payload looks right, so test messages do not linger.

## Step 2A: Forward to Splunk HEC (Dataflow template)

Use Google's managed **Cloud Pub/Sub to Splunk** (`Cloud_PubSub_to_Splunk`) streaming Dataflow template. It batches events over HTTPS to Splunk HTTP Event Collector (HEC) without running a Splunk Heavy Forwarder or static service account keys.

1. **Create an HEC token in Splunk** (with indexer acknowledgement disabled unless required by your Dataflow configuration) and store it in Secret Manager instead of passing it in plaintext:

   ```bash
   printf '%s' '<SPLUNK_HEC_TOKEN>' | gcloud secrets create "agy-splunk-hec-token-${ENV}" \
     --data-file=- --replication-policy=automatic --project="${PROJECT_ID}"
   ```

2. **Create a dead-letter topic and subscription** for events that cannot be delivered to Splunk:

   ```bash
   gcloud pubsub topics create "agy-siem-splunk-dlq-${ENV}" --project="${PROJECT_ID}"

   gcloud pubsub subscriptions create "agy-siem-splunk-dlq-sub-${ENV}" \
     --topic="agy-siem-splunk-dlq-${ENV}" \
     --expiration-period=never \
     --project="${PROJECT_ID}"
   ```

3. **Grant IAM roles to your Dataflow worker service account** (`<DATAFLOW_SA>`): `roles/dataflow.worker`, `roles/pubsub.subscriber` and `roles/pubsub.viewer` on `agy-siem-events-sub-${ENV}`, `roles/pubsub.publisher` on `agy-siem-splunk-dlq-${ENV}`, `roles/secretmanager.secretAccessor` on `agy-splunk-hec-token-${ENV}`, and `roles/storage.objectAdmin` on your staging bucket.

4. **Start the streaming Dataflow job** (use the regional template bucket `gs://dataflow-templates-${REGION}` to keep execution regional; omit `/services/collector` from `url` because the template appends the collector path):

   ```bash
   gcloud dataflow jobs run "agy-siem-splunk-${ENV}" \
     --gcs-location="gs://dataflow-templates-${REGION}/latest/Cloud_PubSub_to_Splunk" \
     --region="${REGION}" \
     --project="${PROJECT_ID}" \
     --service-account-email="<DATAFLOW_SA>" \
     --staging-location="gs://<DATAFLOW_TEMP_BUCKET>/staging" \
     --parameters="inputSubscription=projects/${PROJECT_ID}/subscriptions/agy-siem-events-sub-${ENV},url=https://<SPLUNK_HEC_HOST>:8088,outputDeadletterTopic=projects/${PROJECT_ID}/topics/agy-siem-splunk-dlq-${ENV},tokenSource=SECRET_MANAGER,tokenSecretId=projects/${PROJECT_ID}/secrets/agy-splunk-hec-token-${ENV}/versions/1,batchCount=10"
   ```

   If your Splunk HEC endpoint is private or your organization enforces `constraints/compute.vmExternalIpAccess`, add `--network`, `--subnetwork`, and `--disable-public-ips`.

5. **Confirm events in Splunk** by searching the index tied to your HEC token for `jsonPayload.model_armor_verdict="BLOCKED"` or `jsonPayload.agy_siem_event="admin_audit"`. Add a Cloud Monitoring alert on `agy-siem-splunk-dlq-${ENV}` so undelivered messages are caught quickly.

## Step 2B: Forward to Google SecOps (Chronicle)

Google SecOps's built-in direct GCP ingestion covers core Google Cloud audit and network logs, not custom Cloud Run stdout logs, so route `agy-siem-events-${ENV}` using a Pub/Sub feed.

### Option 1: Pub/Sub push feed (recommended)

1. In Google SecOps, open **SIEM Settings → Feeds → Add new**.
2. Choose **Google Cloud Pub/Sub** (`HTTPS_PUSH_GOOGLE_CLOUD_PUBSUB`) as the source type, pick your target JSON or Google Cloud log type (and attach a custom parser if your team maps `jsonPayload` fields directly into UDM), and finish creating the feed to copy the generated push endpoint URL and authentication details.
3. Create a dead-letter topic (so temporary outages do not drop events) and a **push subscription** on `agy-siem-events-${ENV}` pointing to that feed endpoint (if you are not also using Splunk, you can delete the unused pull subscription created in Step 1):

   ```bash
   gcloud pubsub topics create "agy-siem-secops-dlq-${ENV}" --project="${PROJECT_ID}"

   gcloud pubsub subscriptions create "agy-siem-secops-sub-${ENV}" \
     --topic="agy-siem-events-${ENV}" \
     --push-endpoint="<SECOPS_FEED_PUSH_ENDPOINT>" \
     --dead-letter-topic="agy-siem-secops-dlq-${ENV}" \
     --max-delivery-attempts=5 \
     --expiration-period=never \
     --project="${PROJECT_ID}"
   ```

   Follow the Google SecOps feed wizard to attach the required authentication (for example `--push-auth-service-account` or the feed's secret header/token), and grant Pub/Sub's service agent permission to publish to `agy-siem-secops-dlq-${ENV}` and acknowledge from `agy-siem-secops-sub-${ENV}` when using a dead-letter policy.
4. Trigger a test admin change or blocked prompt and confirm it appears in Google SecOps **UDM Search** (or **Raw Log Scan**).

### Option 2: Alternatives

- **Bindplane (OpenTelemetry collector):** Point a Bindplane **Google Cloud Pub/Sub (Pull)** source at `agy-siem-events-sub-${ENV}` and forward to your Google SecOps destination over the Chronicle API. Useful if you already run Bindplane to normalize and route logs across clouds.
- **Cloud Storage sink + feed:** If your security team prefers batch ingestion, point the Step 1 Cloud Logging sink at a GCS bucket (`storage.googleapis.com/<BUCKET_NAME>`) and configure a **Google Cloud Storage V2** feed in Google SecOps.

## On-demand exports and historical lookups

- **Admin audit NDJSON / CSV:** Pull records directly from the Control Plane API (`org_admin` or `bu_admin`):
  - `GET /api/v1/logs/admin/export.ndjson`
  - `GET /api/v1/logs/admin/export.csv`
- **Redacted security findings (Plane B):** Query `ag_audit_prompts.prompt_audit_events` in BigQuery (see [BigQuery FinOps and SOC SQL queries](operations.md#bigquery-finops-and-soc-sql-queries)).

## Related Guides

- [Day-2 Operations](operations.md): Cloud Logging checks, SRE alerts, BigQuery SQL, and troubleshooting.
- [Infrastructure and Security](infrastructure.md): Split-plane architecture, IAM boundaries, and Model Armor configuration.
- [Customer Handoff and APAC Replication](customer-handoff.md): Data residency matrix, monthly cost estimates, and InfoSec pre-flight checklist.
