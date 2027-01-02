#!/usr/bin/env node
/**
 * Code <-> Terraform Cloud Run environment variable parity guard (OPS-19).
 *
 * Parses `infra/terraform/modules/cloud_run/main.tf` (HCL) without external
 * dependencies, auto-discovers every `google_cloud_run_v2_service` and
 * `google_cloud_run_v2_job` resource block (covering all 7 core resources plus
 * optional jobs such as `prisma_migrate` when present), and verifies:
 *   1. Every core Cloud Run resource exists and exposes its required env vars
 *      and Secret Manager mounts (including `dynamic "env"` + `local.*` maps).
 *   2. Every auto-discovered Cloud Run resource wires at least one env var and
 *      any optional resource present (e.g. `prisma_migrate`) satisfies its contract.
 *   3. Auto-discovers environment variables referenced in runtime source code
 *      (`apps/api/src`, `gateway`, `eval-runner`) and classifies them as wired
 *      in Terraform, explicitly allowlisted (local-dev, runtime-injected, or
 *      optional tuning knob), or newly unwired (reported as warnings by default;
 *      fails with exit code 1 under `--strict-discovery`).
 *
 * Usage:
 *   node scripts/check-terraform-env-parity.mjs
 *   node scripts/check-terraform-env-parity.mjs --tf path/to/cloud_run/main.tf
 *   node scripts/check-terraform-env-parity.mjs --strict-discovery
 *   node scripts/check-terraform-env-parity.mjs --no-code-scan
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TF_PATH = path.join(REPO_ROOT, 'infra/terraform/modules/cloud_run/main.tf');

const SHARED_PG_REDIS_VARS = [
  'PGHOST',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
  'REDIS_HOST',
  'REDIS_PASSWORD',
];

/**
 * Required environment variables per core Cloud Run v2 resource (all 7).
 * Keep aligned with runtime config consumers in `apps/api/`, `gateway/`, and `eval-runner/`.
 */
export const REQUIRED_ENV_VARS = [
  {
    resourceType: 'google_cloud_run_v2_service',
    resourceName: 'control_plane',
    envVars: [
      'MFA_ENCRYPTION_KEY',
      'CLIENT_RELEASE_BASE_URL',
      'MODEL_GARDEN_MAAS_ONLY',
      'ENABLE_MODEL_GARDEN_MANAGEMENT',
      'PROMPT_AUDIT_RETENTION_DAYS',
      'EVAL_RUNNER_JOB',
      'GATEWAY_PUBLIC_HOST',
      'CONTROL_PLANE_HOST',
      'SESSION_SECRET',
      'LITELLM_INTERNAL_URL',
      'LITELLM_MASTER_KEY',
      'AUTH_MODE',
      'OIDC_ENFORCE',
      'OIDC_SERVICE_ACCOUNT_ROLES',
      'AGY_BROKER_RELAY_SECRET',
      'TRUSTED_PROXY_HOPS',
      ...SHARED_PG_REDIS_VARS,
    ],
  },
  {
    resourceType: 'google_cloud_run_v2_service',
    resourceName: 'litellm_gateway',
    envVars: [
      'LITELLM_WORKERS',
      'MODEL_ARMOR_LOCATION',
      'GATEWAY_PUBLIC_HOST',
      'LITELLM_MASTER_KEY',
      'LITELLM_SALT_KEY',
      'CONTROL_PLANE_INTERNAL_URL',
      'AGY_BROKER_RELAY_SECRET',
      'BUDGET_FAIL_OPEN',
      'TRUSTED_PROXY_HOPS',
      ...SHARED_PG_REDIS_VARS,
    ],
  },
  {
    // EVAL_RUN_ID and EVAL_RUN_TOKEN are supplied per execution when the Control Plane starts the job.
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'eval_runner',
    envVars: ['EVAL_GATEWAY_URL'],
  },
  {
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'maintenance',
    envVars: [
      'LITELLM_INTERNAL_URL',
      'LITELLM_MASTER_KEY',
      'BQ_FINOPS_TABLE',
      'BQ_SOC_AUDIT_TABLE',
      'BQ_TOOL_USAGE_TABLE',
      'PROMPT_AUDIT_RETENTION_DAYS',
      'SESSION_SECRET',
      'MFA_ENCRYPTION_KEY',
      ...SHARED_PG_REDIS_VARS,
    ],
  },
  {
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'idp_directory_sync',
    envVars: [
      'GCP_PROJECT_ID',
      'IDP_PROVIDER',
      'LITELLM_INTERNAL_URL',
      'LITELLM_MASTER_KEY',
      ...SHARED_PG_REDIS_VARS,
    ],
  },
  {
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'bootstrap_reset',
    envVars: [
      'AUTH_MODE',
      'SEED_MODE',
      'SESSION_SECRET',
      'LITELLM_INTERNAL_URL',
      'LITELLM_MASTER_KEY',
      'MFA_ENCRYPTION_KEY',
      ...SHARED_PG_REDIS_VARS,
    ],
  },
  {
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'weekly_finops_digest',
    envVars: [
      'GCP_PROJECT_ID',
      'SEED_MODE',
      'SESSION_SECRET',
      'BQ_FINOPS_TABLE',
      'BQ_TOOL_USAGE_TABLE',
      ...SHARED_PG_REDIS_VARS,
    ],
  },
];

/**
 * Optional Cloud Run v2 resources checked automatically whenever declared in Terraform.
 */
export const OPTIONAL_RESOURCE_ENV_VARS = [
  {
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'litellm_prisma_migrate',
    envVars: ['PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'],
  },
];

/**
 * Runtime environment variables intentionally not wired (or conditionally/externally
 * supplied) in `infra/terraform/modules/cloud_run/main.tf`.
 */
export const INTENTIONALLY_UNWIRED_ENV_VARS = {
  api: new Set([
    // Cloud Run / OS / container-baked defaults
    'BOOTSTRAP_CONFIG_PATH',
    'CLIENT_DOWNLOADS_DIR',
    'GOOGLE_CLOUD_PROJECT',
    'PORT',
    'REDIS_LUA_PATH',
    'SQLITE_PATH',
    'WEB_DIST_DIR',
    // Local development, test-only, or compose connection shortcuts
    'ALLOW_DEMO_SEED_IN_PROD',
    'ALLOW_INSECURE_DEV_OPEN_IN_PROD',
    'ALLOW_UNSAFE_IN_PROCESS_EVAL_VM',
    'DATABASE_URL',
    'MODEL_ARMOR_HEALTH_ACCESS_TOKEN',
    'REDIS_CA_CERT_PATH',
    'REDIS_URL',
    'SEED_IF_EMPTY',
    // One-off operator/job execution overrides (passed at job run time, not static Terraform)
    'CONFIRM_RESET',
    'FINOPS_DIGEST_ACTOR_EMAIL',
    'FINOPS_DIGEST_MONTH',
    'FINOPS_DIGEST_RANGE',
    'FINOPS_DIGEST_SCOPE_ID',
    'FINOPS_DIGEST_SCOPE_TYPE',
    'FINOPS_DIGEST_TARGET',
    'FORCE_RESET_CONFIRMED',
    'RESET_ACTOR_EMAIL',
    // Optional tuning knobs and feature/integration overrides (safe code defaults)
    'AGY_CONNECT_VERSION',
    'ALERT_EMAIL_WEBHOOK_API_KEY',
    'ALERT_INGEST_TOKEN',
    'ALERT_PAGERDUTY_ROUTING_KEY',
    'ALERT_PAGERDUTY_WEBHOOK_URL',
    'BOOTSTRAP_FORCE_PASSWORD_CHANGE',
    'BQ_MAX_BYTES_BILLED_AUDIT',
    'BQ_MAX_BYTES_BILLED_USAGE',
    'BROKER_SIGNING_KEYS_JSON',
    'BUDGET_EST_RESERVATION_MICRO_USD',
    'CSRF_REQUIRE_ORIGIN',
    'DISABLE_BUDGET_SNAPSHOT',
    'EVAL_MAX_CONCURRENT_RUNS',
    'EVAL_RUN_TOKEN_DELIVERY',
    'EVAL_RUN_TOKEN_REQUIRE_SECRET',
    'EVAL_RUN_TOKEN_SECRET',
    'IAP_JWT_AUDIENCE',
    'IAP_REQUIRE_JWT_ASSERTION',
    'LOG_LEVEL',
    'MODEL_ARMOR_ENABLED',
    'OIDC_GCP_DOMAIN',
    'OIDC_JWKS_URI',
    'OKTA_API_TOKEN',
    'PARTNER_HMAC_SECRETS_JSON',
    'PGSSLROOTCERT',
    'PG_CA_CERT',
    'RECAPTCHA_ENTERPRISE_PROJECT_ID',
    'RECAPTCHA_ENTERPRISE_SITE_KEY',
    'RECAPTCHA_PROJECT_ID',
    'RECAPTCHA_SITE_KEY',
    'SKIP_SCHEMA_INIT',
    'SMTP_SECURE',
    'SMTP_TLS_REJECT_UNAUTHORIZED',
    'VERTEX_LOCATION',
  ]),
  gateway: new Set([
    // Cloud Run / OS / container-baked defaults or entrypoint-constructed values
    'DATABASE_URL',
    'ENV',
    'ENVIRONMENT',
    'K_SERVICE',
    'PATH',
    'PORT',
    'REDIS_CA_CERT_PATH',
    'REDIS_SSL_CERT_REQS',
    // Optional tuning knobs and feature/integration overrides (safe code defaults)
    'AGY_ALLOW_UNCONFIGURED_PUBLIC_HOST',
    'AGY_DISABLE_ROUTER_SYNC_LISTENER',
    'APPROVED_MODEL_API_BASE_HOSTS',
    'BQ_BATCH_FLUSH_INTERVAL_SEC',
    'BROKER_ENROLL_RATE_LIMIT_PER_MIN',
    'BROKER_JWKS_CACHE_TTL_SEC',
    'BROKER_JWKS_JSON',
    'BROKER_JWKS_REFRESH_COOLDOWN_SEC',
    'BROKER_OPS_SETTINGS_CACHE_TTL_SEC',
    'BROKER_RELAY_MAX_CONCURRENCY',
    'BROKER_RELAY_RATE_LIMIT_PER_MIN',
    'BROKER_TOKEN_RATE_LIMIT_PER_MIN',
    'BROKER_USAGE_RATE_LIMIT_PER_MIN',
    'BUDGET_EST_RESERVATION_MICRO_USD',
    'BUDGET_RESERVATION_TTL_SEC',
    'CACHE_EPOCH_POLL_INTERVAL_SEC',
    'DEFAULT_DOWNGRADE_MODEL_ID',
    'DISABLE_SCHEMA_UPDATE',
    'FALLBACK_CACHED_INPUT_USD_PER_1M',
    'FALLBACK_INPUT_USD_PER_1M',
    'FALLBACK_MAX_COST_RATIO',
    'FALLBACK_OUTPUT_USD_PER_1M',
    'MODEL_ARMOR_BATCH_PROMPTS',
    'MODEL_ARMOR_ENABLED',
    'MODEL_ARMOR_FAIL_ON_ERROR',
    'MODEL_ARMOR_REJECT_UNSCANNABLE_MEDIA',
    'MODEL_ARMOR_REQUIRE_POLICY',
    'MODEL_ARMOR_SSE_OVERLAP_CHARS',
    'MODEL_ARMOR_SSE_WINDOW_CHARS',
    'MODEL_ARMOR_TIMEOUT_SEC',
    'MODEL_CATALOG_SCAN_CACHE_TTL_SEC',
    'MTLS_IDENTITY_CACHE_TTL_SEC',
    'OTEL_INGEST_MAX_CONCURRENCY',
    'OTEL_INGEST_RATE_LIMIT_PER_MIN',
    'OTEL_LOCAL_TRACES_ENDPOINT',
    'PRECALL_SETTLE_WATCHDOG_DELAY_SEC',
    'REDIS_CIRCUIT_BREAKER_SEC',
    'SETTLEMENT_DEAD_LETTER_PATH',
    'STREAM_SETTLE_WATCHDOG_DELAY_SEC',
    'STRICT_DATA_RESIDENCY',
    'TELEMETRY_QUEUE_MAXSIZE',
    'TELEMETRY_RELAY_TIMEOUT_SEC',
    'TELEMETRY_SYNC_FALLBACK',
    'TRACE_FORWARD_MAX_CONCURRENCY',
    'TRACE_FORWARD_MAX_PENDING',
    'TRUSTED_PROXY_CIDRS',
    'VERTEX_DEFAULT_LOCATION',
    'WEBHOOK_ALLOWED_HOSTS',
  ]),
  evalRunner: new Set([
    // Supplied per Cloud Run Job execution or runtime environment
    'CLOUD_RUN_EXECUTION',
    'CLOUD_RUN_TASK_INDEX',
    'EVAL_RUN_ID',
    'EVAL_RUN_TOKEN',
    'EVAL_RUN_TOKEN_FILE',
    'EVAL_RUN_TOKEN_SECRET',
    'HOME',
    'NODE_TEST_CONTEXT',
    'PATH',
    'TMPDIR',
    // Optional proxy and custom CA/mTLS settings for private-VPC/enterprise deployments
    'EVAL_CA_CERT_PATH',
    'EVAL_CLIENT_CERT_PATH',
    'EVAL_CLIENT_KEY_PASSPHRASE',
    'EVAL_CLIENT_KEY_PASSPHRASE_FILE',
    'EVAL_CLIENT_KEY_PATH',
    'EVAL_HTTPS_PROXY',
    'EVAL_HTTP_PROXY',
    'EVAL_NO_PROXY',
    'EVAL_TLS_SERVERNAME',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
  ]),
};

/**
 * Strips HCL comments (`#`, `//`, `/* ... * /`) and heredoc bodies (`<<EOF`, `<<-EOF`)
 * while preserving double-quoted string literals intact.
 */
export function stripHclCommentsAndHeredocs(source) {
  let out = '';
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';

    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\' && i < n) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === '"') break;
      }
      continue;
    }

    if (ch === '#' || (ch === '/' && next === '/')) {
      while (i < n && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n) {
        if (source[i] === '*' && i + 1 < n && source[i + 1] === '/') {
          i += 2;
          break;
        }
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    if (ch === '<' && next === '<') {
      const rest = source.slice(i);
      const m = /^<<(-?)([A-Za-z_][A-Za-z0-9_]*)[ \t]*\r?\n/.exec(rest);
      if (m) {
        const indented = m[1] === '-';
        const marker = m[2];
        out += '""\n';
        i += m[0].length;
        while (i < n) {
          const lineEnd = source.indexOf('\n', i);
          const endIdx = lineEnd === -1 ? n : lineEnd;
          const line = source.slice(i, endIdx).replace(/\r$/, '');
          const candidate = indented ? line.trimStart() : line;
          i = lineEnd === -1 ? n : lineEnd + 1;
          out += '\n';
          if (candidate === marker) break;
        }
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function findMatchingBrace(text, openIdx) {
  let depth = 0;
  let i = openIdx;
  const n = text.length;

  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }

  return -1;
}

function extractLocalMaps(cleanedHcl) {
  const maps = new Map();
  const localsRe = /(?<![A-Za-z0-9_-])locals\s*\{/g;
  let match;

  while ((match = localsRe.exec(cleanedHcl)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingBrace(cleanedHcl, openIdx);
    if (closeIdx === -1) continue;
    const body = cleanedHcl.slice(openIdx + 1, closeIdx);

    const assignRe = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\{/g;
    let assignMatch;
    while ((assignMatch = assignRe.exec(body)) !== null) {
      const localName = assignMatch[1];
      const mapOpen = assignMatch.index + assignMatch[0].length - 1;
      const mapClose = findMatchingBrace(body, mapOpen);
      if (mapClose === -1) continue;
      const mapBody = body.slice(mapOpen + 1, mapClose);
      const keys = new Set();
      const keyRe = /(?:"([A-Z][A-Z0-9_]+)"|(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]+))\s*=/g;
      let keyMatch;
      while ((keyMatch = keyRe.exec(mapBody)) !== null) {
        keys.add(keyMatch[1] || keyMatch[2]);
      }
      if (keys.size > 0) {
        maps.set(localName, keys);
      }
    }
  }

  return maps;
}

/**
 * Auto-discovers every `google_cloud_run_v2_service` and `google_cloud_run_v2_job`
 * declared in a cleaned HCL source string (ignoring IAM member/binding resources).
 */
export function discoverCloudRunResources(cleanedHcl) {
  const found = [];
  const resRe = /(?<![A-Za-z0-9_-])resource\s+"(google_cloud_run_v2_(?:service|job))"\s+"([^"]+)"\s*\{/g;
  let match;

  while ((match = resRe.exec(cleanedHcl)) !== null) {
    const resourceType = match[1];
    const resourceName = match[2];
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingBrace(cleanedHcl, openIdx);
    if (closeIdx === -1) {
      throw new Error(`Unbalanced braces while parsing ${resourceType}.${resourceName}`);
    }
    found.push({
      resourceType,
      resourceName,
      resourceId: `${resourceType}.${resourceName}`,
      body: cleanedHcl.slice(openIdx + 1, closeIdx),
    });
  }

  return found;
}

export function extractResourceBlock(cleanedHcl, resourceType, resourceName) {
  const escapedType = resourceType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedName = resourceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(
    `(?<![A-Za-z0-9_-])resource\\s+"${escapedType}"\\s+"${escapedName}"\\s*\\{`,
  );
  const match = headerRe.exec(cleanedHcl);
  if (!match) return null;

  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingBrace(cleanedHcl, openIdx);
  if (closeIdx === -1) {
    throw new Error(`Unbalanced braces while parsing ${resourceType}.${resourceName}`);
  }
  return cleanedHcl.slice(openIdx + 1, closeIdx);
}

export function extractEnvVarNames(resourceBody, localMaps = new Map()) {
  const names = new Set();

  const staticEnvRe = /(?<![A-Za-z0-9_-])env\s*\{/g;
  let m;
  while ((m = staticEnvRe.exec(resourceBody)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingBrace(resourceBody, openIdx);
    if (closeIdx === -1) continue;
    const block = resourceBody.slice(openIdx + 1, closeIdx);
    const nameMatch = /(?<![A-Za-z0-9_-])name\s*=\s*"([^"]+)"/.exec(block);
    if (nameMatch) {
      names.add(nameMatch[1]);
    }
  }

  const dynamicEnvRe = /(?<![A-Za-z0-9_-])dynamic\s+"env"\s*\{/g;
  while ((m = dynamicEnvRe.exec(resourceBody)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingBrace(resourceBody, openIdx);
    if (closeIdx === -1) continue;
    const dynBody = resourceBody.slice(openIdx + 1, closeIdx);

    const contentHeader = /(?<![A-Za-z0-9_-])content\s*\{/.exec(dynBody);
    if (!contentHeader) continue;
    const contentOpen = contentHeader.index + contentHeader[0].length - 1;
    const contentClose = findMatchingBrace(dynBody, contentOpen);
    if (contentClose === -1) continue;
    const contentBody = dynBody.slice(contentOpen + 1, contentClose);

    const literalName = /(?<![A-Za-z0-9_-])name\s*=\s*"([^"]+)"/.exec(contentBody);
    if (literalName) {
      names.add(literalName[1]);
      continue;
    }

    if (/(?<![A-Za-z0-9_-])name\s*=\s*[A-Za-z_][A-Za-z0-9_]*\.key\b/.test(contentBody)) {
      const prefix = dynBody.slice(0, contentHeader.index);
      const localRef = /for_each\s*=\s*local\.([A-Za-z_][A-Za-z0-9_]*)/.exec(prefix);
      if (localRef && localMaps.has(localRef[1])) {
        for (const key of localMaps.get(localRef[1])) {
          names.add(key);
        }
      } else {
        const inlineKeyRe = /(?:"([A-Z][A-Z0-9_]+)"|(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]+))\s*=/g;
        let km;
        while ((km = inlineKeyRe.exec(prefix)) !== null) {
          names.add(km[1] || km[2]);
        }
      }
    }
  }

  return names;
}

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '__tests__',
  'tests',
  'test',
  'tasks',
  '__pycache__',
  '.pytest_cache',
]);

function walkSourceFiles(dir, extensions, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkSourceFiles(fullPath, extensions, out);
    } else if (
      extensions.some((ext) => entry.name.endsWith(ext)) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.mjs')
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

function scanEnvVarsInDir(dir, extensions, patterns) {
  const vars = new Set();
  for (const filePath of walkSourceFiles(dir, extensions)) {
    const text = fs.readFileSync(filePath, 'utf8');
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (match[1]) vars.add(match[1]);
      }
    }
    // Also detect simple destructuring: `const { FOO, BAR: bar } = process.env` or `= env`
    const destructRe = /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:process\.)?env\b/g;
    let dm;
    while ((dm = destructRe.exec(text)) !== null) {
      const keyRe = /\b([A-Z][A-Z0-9_]{2,})\b/g;
      let km;
      while ((km = keyRe.exec(dm[1])) !== null) {
        vars.add(km[1]);
      }
    }
  }
  return vars;
}

export function discoverCodeEnvVars(repoRoot = REPO_ROOT) {
  return {
    api: scanEnvVarsInDir(path.join(repoRoot, 'apps/api/src'), ['.ts'], [
      /\bprocess\.env\.([A-Z][A-Z0-9_]{2,})\b/g,
      /\bprocess\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g,
      /(?<![A-Za-z0-9_])env\.([A-Z][A-Z0-9_]{2,})\b/g,
    ]),
    gateway: scanEnvVarsInDir(path.join(repoRoot, 'gateway'), ['.py', '.sh', '.yaml'], [
      /\bos\.environ\.get\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
      /\bos\.environ\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/g,
      /\bos\.getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
      /os\.environ\/([A-Z][A-Z0-9_]{2,})\b/g,
      /\$\{([A-Z][A-Z0-9_]{2,})[:}?/-]/g,
    ]),
    evalRunner: scanEnvVarsInDir(path.join(repoRoot, 'eval-runner'), ['.mjs', '.py'], [
      /\bprocess\.env\.([A-Z][A-Z0-9_]{2,})\b/g,
      /\bprocess\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g,
      /(?<![A-Za-z0-9_])env\.([A-Z][A-Z0-9_]{2,})\b/g,
      /\bos\.environ(?:\.get)?[([]\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
    ]),
  };
}

export function checkTerraformEnvParity(tfPath = DEFAULT_TF_PATH, options = {}) {
  const { strictDiscovery = false, includeCodeScan = true, repoRoot = REPO_ROOT } = options;
  const source = fs.readFileSync(tfPath, 'utf8');
  const cleaned = stripHclCommentsAndHeredocs(source);
  const localMaps = extractLocalMaps(cleaned);
  const discovered = discoverCloudRunResources(cleaned);
  const discoveredById = new Map();
  const allWiredEnvVars = new Set();

  for (const res of discovered) {
    const wired = extractEnvVarNames(res.body, localMaps);
    discoveredById.set(res.resourceId, { ...res, wired });
    for (const envName of wired) {
      allWiredEnvVars.add(envName);
    }
  }

  const results = [];
  const checkedIds = new Set();
  let hasFailures = false;

  const evaluateSpec = (spec, optional) => {
    const resourceId = `${spec.resourceType}.${spec.resourceName}`;
    checkedIds.add(resourceId);
    const entry = discoveredById.get(resourceId);
    if (!entry) {
      if (optional) return;
      hasFailures = true;
      results.push({
        resourceId,
        foundResource: false,
        optional,
        totalEnvVars: 0,
        required: spec.envVars,
        missing: [...spec.envVars],
      });
      return;
    }
    const missing = spec.envVars.filter((envName) => !entry.wired.has(envName));
    if (missing.length > 0) {
      hasFailures = true;
    }
    results.push({
      resourceId,
      foundResource: true,
      optional,
      totalEnvVars: entry.wired.size,
      required: spec.envVars,
      missing,
    });
  };

  for (const spec of REQUIRED_ENV_VARS) evaluateSpec(spec, false);
  for (const spec of OPTIONAL_RESOURCE_ENV_VARS) evaluateSpec(spec, true);

  // Include any newly added Cloud Run resource discovered in HCL so it is never silently skipped.
  const extraDiscovered = [];
  for (const [resourceId, entry] of discoveredById.entries()) {
    if (checkedIds.has(resourceId)) continue;
    extraDiscovered.push({
      resourceId,
      totalEnvVars: entry.wired.size,
    });
    if (entry.wired.size === 0) {
      hasFailures = true;
    }
  }

  const discovery = { api: [], gateway: [], evalRunner: [] };
  if (includeCodeScan) {
    const codeVars = discoverCodeEnvVars(repoRoot);
    for (const surface of ['api', 'gateway', 'evalRunner']) {
      const allowlist = INTENTIONALLY_UNWIRED_ENV_VARS[surface];
      const unknown = [...codeVars[surface]]
        .filter((envName) => !allWiredEnvVars.has(envName) && !allowlist.has(envName))
        .sort();
      discovery[surface] = unknown;
      if (strictDiscovery && unknown.length > 0) {
        hasFailures = true;
      }
    }
  }

  return {
    ok: !hasFailures,
    tfPath,
    discoveredCount: discovered.length,
    totalUniqueWiredEnvVars: allWiredEnvVars.size,
    results,
    extraDiscovered,
    discovery,
  };
}

function parseArgs(argv) {
  let tfPath = DEFAULT_TF_PATH;
  let strictDiscovery = false;
  let includeCodeScan = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tf' && i + 1 < argv.length) {
      tfPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--tf=')) {
      tfPath = path.resolve(arg.slice('--tf='.length));
    } else if (arg === '--strict-discovery') {
      strictDiscovery = true;
    } else if (arg === '--no-code-scan') {
      includeCodeScan = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-terraform-env-parity.mjs [--tf <path/to/main.tf>] [--strict-discovery] [--no-code-scan]',
      );
      process.exit(0);
    } else {
      console.error(`ERROR: Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { tfPath, strictDiscovery, includeCodeScan };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const { tfPath, strictDiscovery, includeCodeScan } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(tfPath)) {
    console.error(`ERROR: Terraform file not found: ${tfPath}`);
    process.exit(1);
  }

  const report = checkTerraformEnvParity(tfPath, { strictDiscovery, includeCodeScan });
  const relPath = path.relative(REPO_ROOT, report.tfPath) || report.tfPath;

  for (const r of report.results) {
    const tag = r.optional ? ' [optional]' : '';
    if (!r.foundResource) {
      console.error(`ERROR: Missing Terraform resource block \`${r.resourceId}\` in ${relPath}`);
    } else if (r.missing.length > 0) {
      console.error(
        `ERROR: \`${r.resourceId}\`${tag} in ${relPath} is missing required env var(s): ${r.missing.join(', ')} (found ${r.totalEnvVars} env var(s))`,
      );
    } else {
      console.log(
        `[OK] ${r.resourceId}${tag}: verified ${r.required.length} required env vars [${r.totalEnvVars} total wired]`,
      );
    }
  }

  for (const extra of report.extraDiscovered) {
    if (extra.totalEnvVars === 0) {
      console.error(
        `ERROR: Newly discovered Cloud Run resource \`${extra.resourceId}\` in ${relPath} defines 0 env vars; add its parity contract to scripts/check-terraform-env-parity.mjs.`,
      );
    } else {
      console.log(
        `[INFO] Discovered additional Cloud Run resource \`${extra.resourceId}\` [${extra.totalEnvVars} total wired] (consider adding an explicit contract).`,
      );
    }
  }

  if (includeCodeScan) {
    for (const [surface, unknown] of Object.entries(report.discovery)) {
      if (unknown.length === 0) continue;
      const prefix = strictDiscovery ? 'ERROR' : 'WARN';
      const writer = strictDiscovery ? console.error : console.warn;
      writer(
        `[${prefix}] Unclassified ${surface} env var(s) not wired in ${relPath} or INTENTIONALLY_UNWIRED_ENV_VARS: ${unknown.join(', ')}`,
      );
    }
  }

  if (!report.ok) {
    console.error(
      `\nFAILED: Code <-> Terraform Cloud Run env-var parity check failed for ${relPath}.`,
    );
    process.exit(1);
  }

  const totalRequired = report.results.reduce((acc, r) => acc + r.required.length, 0);
  console.log(
    `[OK] Terraform Cloud Run env-var parity passed (${totalRequired} required env vars verified across ${report.results.length} checked / ${report.discoveredCount} auto-discovered Cloud Run resources; ${report.totalUniqueWiredEnvVars} unique wired env vars in ${relPath}).`,
  );
}
