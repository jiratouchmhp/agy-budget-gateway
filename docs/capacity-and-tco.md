# Capacity Sizing and Total Cost of Ownership (TCO)

Use this guide to size Cloud Run, Cloud SQL, Memorystore Redis, BigQuery, Cloud Trace, and Model Armor quotas for **500**, **2,000**, and **10,000** developers, and to estimate monthly GCP infrastructure and inspection costs.

> **Pricing disclaimer:** All USD figures are approximate on-demand list-price estimates for `asia-southeast1` and `us-central1` and exclude negotiated enterprise discounts and Committed Use Discounts (CUDs). **Vertex AI model token charges are billed separately** and depend on prompt size, model mix, and cache hit rate.

## 1. Workload Assumptions

- **Workdays per month:** `22`
- **Workday length:** `8` hours (`480` minutes)
- **Call volume:** `150` calls/developer/day (typical coding) and `300` calls/developer/day (heavy agentic use)
- **Peak burst factor:** `2.4x` average workday rate
- **Model Armor checks per call:** `~4` average (with the 24-hour clean-only Redis verdict cache and SSE window batching)
- **Inspected tokens per call (Model Armor):** `2,000` (short chat) to `15,000` (long multi-turn coding session without cache hits)
- **Cloud Run Gateway scale-out:** `4 vCPU`, `8 GiB`, `cpu_idle = false`, `gateway_max_concurrency = 80`; Cloud Run begins scaling out near 60% utilization (`~48` concurrent requests/instance)
- **Estimated monthly calls:**
  - **500 developers:** `1.65M` (150/day) to `3.3M` (300/day)
  - **2,000 developers:** `6.6M` (150/day) to `13.2M` (300/day)
  - **10,000 developers:** `33.0M` (150/day) to `66.0M` (300/day)

## 2. Recommended Component Sizing

### 2.1 Compute and Data Tier (`environments/<env>/overrides.tfvars`)

| Component / Setting | `pilot` (<= 100 devs) | 500 developers | 2,000 developers | 10,000 developers |
| :--- | :--- | :--- | :--- | :--- |
| **Gateway CPU / RAM** | `4 vCPU / 8 GiB` | `4 vCPU / 8 GiB` | `4 vCPU / 8 GiB` | `4 vCPU / 8 GiB` (or `8 vCPU / 16 GiB`) |
| **`gateway_min_instances` / `max`** | `1 / 10` | `2 / 10` | `3 / 20` | `8 / 50` |
| **`gateway_max_concurrency`** | `80` | `80` | `80` | `80` |
| **`litellm_workers`** | `2` | `2` | `2` | `4` |
| **OTel sidecar** (`cpu_idle = false`) | `1 vCPU / 512 MiB` | `1 vCPU / 512 MiB` | `1 vCPU / 512 MiB` | `1 vCPU / 1 GiB` |
| **Control Plane CPU / RAM** | `2 vCPU / 2 GiB` | `2 vCPU / 2 GiB` | `2 vCPU / 4 GiB` | `4 vCPU / 8 GiB` |
| **`control_plane_min_instances` / `max`** | `1 / 3` | `2 / 4` | `2 / 6` | `4 / 12` |
| **Cloud SQL PG 16 availability** | `ZONAL` | `REGIONAL` | `REGIONAL` | `REGIONAL` (+ DR replica recommended) |
| **Cloud SQL tier** | `db-custom-2-7680` | `db-custom-4-15360` | `db-custom-8-32768` | `db-custom-16-65536` (or Enterprise Plus) |
| **`cloud_sql_max_connections`** | `400` | `600` | `1000` | `2500` (see Section 2.2) |
| **`sql_disk_autoresize_limit_gb`** | `100` | `250` | `250` | `500` |
| **Memorystore Redis 7.2** | `BASIC`, `1 GiB` | `STANDARD_HA`, `4 GiB` | `STANDARD_HA`, `8 GiB` | `STANDARD_HA`, `16 GiB` (or separate verdict cache) |
| **`redis_enable_rdb_persistence`** | `false` | `true` | `true` | `true` |
| **`gateway_otel_traces_sampler`** | `always_on` | `parentbased_traceidratio` (`0.1`) | `parentbased_traceidratio` (`0.1`) | `parentbased_traceidratio` (`0.05` - `0.1`) |

### 2.2 Cloud SQL `max_connections` Formula

Include serving pools, scheduled Cloud Run Jobs (4 jobs using `PgControlPlaneRepository` with default pool `max = 20` each = `80` connections), rolling-deploy surge headroom (50% of serving pools), and PostgreSQL's `3` superuser reserved connections:

```text
steady_serving = (gateway_max_instances * litellm_workers * 5) + (control_plane_max_instances * 20)
total_needed   = steady_serving + 80 + ceil(0.5 * steady_serving) + 3
```

| Tier | `steady_serving` | Jobs + reserved | +50% surge | `total_needed` | Recommended `max_connections` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **500 devs** (`gw 10x2`, `cp 4`) | `100 + 80 = 180` | `83` | `90` | `353` | **`600`** |
| **2,000 devs** (`gw 20x2`, `cp 6`) | `200 + 120 = 320` | `83` | `160` | `563` | **`1000`** |
| **10,000 devs** (`gw 50x4`, `cp 12`) | `1000 + 240 = 1240` | `83` | `620` | `1943` | **`2500`** |

At 10,000+ developers (or if you raise `gateway_max_instances` beyond 50), introduce a PgBouncer pooler in front of Cloud SQL or tune Prisma/pg per-worker pool sizes so idle connections do not consume excessive PostgreSQL backend RAM.

### 2.3 Memorystore Redis Sizing (`noeviction`)

Because Memorystore Redis uses `maxmemory-policy = noeviction`, reserve comfortable headroom for the 24-hour clean-only Model Armor verdict cache (`MODEL_ARMOR_VERDICT_CACHE_TTL_SEC=86400`), which is the largest variable consumer of Redis RAM.

- Policy, user, model, and spend-counter keys stay small (tens of MB even at 10,000 users).
- Each clean Model Armor verdict entry is small (~200-500 bytes including key hash), but repeated unique prompt blocks across 10,000 heavy developers (millions of distinct entries/day) can reach 1-4 GiB before 24-hour expiration, plus `~25-30%` overhead for `STANDARD_HA` replication buffers and RDB fork headroom.
- If `redis.googleapis.com/stats/memory/usage_ratio` trends above 70%, either increase `redis_memory_size_gb`, shorten `MODEL_ARMOR_VERDICT_CACHE_TTL_SEC` (for example to `21600` = 6 hours), or isolate the verdict cache onto a dedicated `allkeys-lru` cache instance.

### 2.4 BigQuery Batching, Partition Filters, and Storage Growth

- **Gateway batching (`gateway/callbacks.py`):** FinOps, tool, and SOC rows are inserted in batches (50 rows or 0.5 seconds, 4 worker threads) to stay well within BigQuery streaming-insert throughput and minimize per-request overhead. Any overflow, timeout, or insert failure emits `bq_usage_row_dropped` and increments the Redis dropped-row counter.
- **Partition filters and query guardrails:** Set `bq_require_partition_filter = true` only when all BI/ad-hoc callers query the base tables directly with an `event_ts` filter (the default is `false` so the 5 published FinOps/tool views remain queryable; the Control Plane API always queries base tables with partition pruning). `BQ_MAX_BYTES_BILLED_USAGE` defaults to `250 GiB` and `BQ_MAX_BYTES_BILLED_AUDIT` defaults to `100 GiB` per query (tunable via Terraform).
- **`LiteLLM_SpendLogs` (7-day retention in Cloud SQL):** `gateway/config.yaml` deletes up to `2,000` rows × `750` batches = `1.5M` rows every 4 hours (`9M` rows/day). At `~3 KiB/row` and 300 calls/dev/day over 7 days:
  - **500 devs:** `~1.05M` rows (`~3.1 GiB`)
  - **2,000 devs:** `~4.2M` rows (`~12.6 GiB`)
  - **10,000 devs:** `~21.0M` rows (`~63 GiB`, `3M` new rows/day vs. `9M/day` cleanup capacity)
- **BigQuery `prompt_audit_events` growth (`~33 KB/row` observed average):**
  - Only flagged/masked/blocked or audited calls produce rows depending on your audit policy. Upper bound if 100% of calls at 150/dev/day log a row (90-day partition retention): `~163 GB` (500 devs), `~650 GB` (2,000 devs), `~3.3 TB` (10,000 devs). If only 10% of calls log rows, divide by 10.
  - `ag_finops.inference_usage_events` is much smaller (`~430-600 bytes/row`): roughly `~1-20 GB/month` across 500 to 10,000 developers.

## 3. Model Armor Quota Sizing (Required Before Rollout)

Google Cloud's default Model Armor `RequestsPerMinute` quota is **1,200 checks/minute per project**. Because the Gateway runs fail-closed (`MODEL_ARMOR_FAIL_ON_ERROR=true`), exhausting that quota causes HTTP `503` responses. Open a **Google Cloud Customer Care support case** (24-48 hours typical triage) sized for **peak burst** before rollout:

| Developers | 150 calls/day (avg / peak checks/min) | 300 calls/day (avg / peak checks/min) | Recommended requested quota |
| :--- | :---: | :---: | :---: |
| **500** | `625` / `1,500` | `1,250` / `3,000` | `4,000` - `5,000` / min |
| **2,000** | `2,500` / `6,000` | `5,000` / `12,000` | `15,000` - `20,000` / min |
| **10,000** | `12,500` / `30,000` | `25,000` / `60,000` | `75,000` - `100,000` / min |

*(Formula: `avg = developers * calls_per_day * 4 / 480`; `peak = avg * 2.4`.)*

## 4. Monthly Cost Estimates (USD, Excluding Vertex AI Tokens)

### 4.1 Fixed and Semi-Variable Infrastructure

Each always-on warm Gateway instance (`4 vCPU`, `8 GiB`, `cpu_idle = false`, plus `1 vCPU / 512 MiB` OTel sidecar) costs roughly **`$220-$300/month`**.

| Line item | 500 developers | 2,000 developers | 10,000 developers |
| :--- | :---: | :---: | :---: |
| **Cloud Run: Gateway + OTel sidecar** (min warm + burst) | `$480 - $750` | `$800 - $1,500` | `$2,200 - $5,000` |
| **Cloud Run: Control Plane + Jobs** | `$100 - $200` | `$180 - $380` | `$500 - $1,200` |
| **Cloud SQL PG 16 (`REGIONAL`)** (excl. optional DR replica) | `$450 - $580` | `$900 - $1,150` | `$1,800 - $2,400` |
| **Memorystore Redis 7.2 (`STANDARD_HA` + RDB)** | `$240 - $320` | `$480 - $640` | `$960 - $1,280` |
| **External ALB + Cloud Armor WAF** (optional, recommended) | `$40 - $100` | `$60 - $180` | `$150 - $600` |
| **BigQuery, Cloud Trace (10% sampled), Logging, NAT, KMS, Secrets, Pub/Sub** | `$100 - $250` | `$300 - $800` | `$1,200 - $3,500` |
| **Subtotal: Base Platform Infra** | **`~$1,410 - $2,200 / mo`** | **`~$2,720 - $4,650 / mo`** | **`~$6,810 - $13,980 / mo`** |
| **Base Infra per Developer** | **`~$2.82 - $4.40 / dev`** | **`~$1.36 - $2.33 / dev`** | **`~$0.68 - $1.40 / dev`** |

*(Adding an optional cross-region Cloud SQL DR replica adds roughly 50% of the primary `REGIONAL` Cloud SQL cost.)*

### 4.2 Model Armor Inspection (Variable)

Estimated using `calls/month * 2,000 to 15,000 tokens * $0.10 per million` (before paired Cloud DLP Sensitive Data Protection inspection charges, which vary by InfoType count and byte volume):

| Developers | 150 calls/dev/day (monthly range) | 300 calls/dev/day (monthly range) |
| :--- | :---: | :---: |
| **500** (`1.65M` / `3.3M` calls) | `$330 - $2,475 / mo` | `$660 - $4,950 / mo` |
| **2,000** (`6.6M` / `13.2M` calls) | `$1,320 - $9,900 / mo` | `$2,640 - $19,800 / mo` |
| **10,000** (`33.0M` / `66.0M` calls) | `$6,600 - $49,500 / mo` | `$13,200 - $99,000 / mo` |

### 4.3 Combined Platform + Model Armor TCO (Excl. LLM Tokens)

| Developers | Typical (150 calls/day, excl. DLP & LLM tokens) | Heavy (300 calls/day, excl. DLP & LLM tokens) |
| :--- | :---: | :---: |
| **500** | `~$1,740 - $4,675 / mo` | `~$2,070 - $7,150 / mo` |
| **2,000** | `~$4,040 - $14,550 / mo` | `~$5,360 - $24,450 / mo` |
| **10,000** | `~$13,410 - $63,480 / mo` | `~$20,010 - $112,980 / mo` |

## 5. Cost Optimization Levers at Scale

- **Keep the 24-hour Model Armor verdict cache enabled:** In testing, `MODEL_ARMOR_VERDICT_CACHE_TTL_SEC=86400` reduced repeat-checked tokens on long sessions by roughly 55% to 80% compared with a 5-minute TTL.
- **Sample Cloud Trace (`0.05` - `0.1`):** Do not leave `gateway_otel_traces_sampler = "always_on"` at 2,000+ developers unless debugging an active issue.
- **Use 1-year or 3-year CUDs:** Apply Google Cloud Committed Use Discounts to steady-state Cloud SQL vCPU/RAM and Memorystore Redis capacity once sizing stabilizes.
- **Enforce `bq_require_partition_filter = true` (opt-in):** Prevents runaway ad-hoc BigQuery scans on base tables when callers do not rely on the 5 aggregated FinOps/tool views (or enable `requirePartitionFilter` directly on `prompt_audit_events`, which has no views referencing it).
- **Use 90% auto-downgrades and prompt caching:** Automatically shifting frontier traffic to `gemini-4-hydrogen` at 90% of cap and preserving Vertex AI prompt caching typically saves far more on LLM token spend than the entire platform infrastructure cost.
