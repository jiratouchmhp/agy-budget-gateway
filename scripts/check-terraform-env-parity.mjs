#!/usr/bin/env node
/**
 * Code <-> Terraform Cloud Run environment variable parity guard.
 *
 * Parses `infra/terraform/modules/cloud_run/main.tf` (HCL) without external
 * dependencies and verifies that critical runtime environment variables and
 * Secret Manager mounts stay wired across:
 *   - google_cloud_run_v2_job.maintenance
 *   - google_cloud_run_v2_service.control_plane
 *   - google_cloud_run_v2_service.litellm_gateway
 *   - google_cloud_run_v2_job.eval_runner
 *
 * Usage:
 *   node scripts/check-terraform-env-parity.mjs
 *   node scripts/check-terraform-env-parity.mjs --tf path/to/cloud_run/main.tf
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TF_PATH = path.join(REPO_ROOT, 'infra/terraform/modules/cloud_run/main.tf');

/**
 * Required environment variables per Cloud Run v2 resource.
 * Keep aligned with runtime config consumers in `apps/api/` and `gateway/`.
 */
export const REQUIRED_ENV_VARS = [
  {
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'maintenance',
    envVars: [
      'LITELLM_INTERNAL_URL',
      'LITELLM_MASTER_KEY',
      'BQ_SOC_AUDIT_TABLE',
      'BQ_TOOL_USAGE_TABLE',
    ],
  },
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
    ],
  },
  {
    resourceType: 'google_cloud_run_v2_service',
    resourceName: 'litellm_gateway',
    envVars: [
      'LITELLM_WORKERS',
      'MODEL_ARMOR_LOCATION',
      'GATEWAY_PUBLIC_HOST',
    ],
  },
  {
    // EVAL_RUN_ID and EVAL_RUN_TOKEN come from the Control Plane when it starts the job.
    resourceType: 'google_cloud_run_v2_job',
    resourceName: 'eval_runner',
    envVars: ['EVAL_GATEWAY_URL'],
  },
];

/**
 * Strips HCL comments (`#`, `//`, `/* ... * /`) and heredoc bodies (`<<EOF`, `<<-EOF`)
 * while preserving double-quoted string literals intact.
 * Replacing comments and heredocs with whitespace/newlines prevents embedded
 * scripts or commented-out blocks from affecting brace depth or env matching.
 */
export function stripHclCommentsAndHeredocs(source) {
  let out = '';
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';

    // Double-quoted string literal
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

    // Line comments: `# ...` or `// ...`
    if (ch === '#' || (ch === '/' && next === '/')) {
      while (i < n && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Block comments: `/* ... */`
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

    // Heredoc literal: `<<MARKER` or `<<-MARKER`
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

/**
 * Finds the index of the closing `}` matching `text[openIdx] === '{'`,
 * skipping string literals.
 */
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

/**
 * Collects top-level `locals { map_name = { KEY = ... } }` env-map keys so
 * `dynamic "env" { for_each = local.<map_name> ... }` blocks are resolved too.
 */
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
 * Extracts the inner body of `resource "<type>" "<name>" { ... }`.
 */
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

/**
 * Extracts all environment variable names wired via `env { ... }` or
 * `dynamic "env" { ... }` blocks inside a Cloud Run resource body.
 */
export function extractEnvVarNames(resourceBody, localMaps = new Map()) {
  const names = new Set();

  // 1. Static `env { name = "FOO" ... }` blocks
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

  // 2. Dynamic `dynamic "env" { for_each = ... content { name = ... } }` blocks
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

    // Map-driven dynamic block: `name = env.key` (or custom iterator `<iter>.key`)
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

export function checkTerraformEnvParity(tfPath = DEFAULT_TF_PATH) {
  const source = fs.readFileSync(tfPath, 'utf8');
  const cleaned = stripHclCommentsAndHeredocs(source);
  const localMaps = extractLocalMaps(cleaned);

  const results = [];
  let hasFailures = false;

  for (const spec of REQUIRED_ENV_VARS) {
    const resourceId = `${spec.resourceType}.${spec.resourceName}`;
    const body = extractResourceBlock(cleaned, spec.resourceType, spec.resourceName);
    if (body === null) {
      hasFailures = true;
      results.push({
        resourceId,
        foundResource: false,
        totalEnvVars: 0,
        required: spec.envVars,
        missing: [...spec.envVars],
      });
      continue;
    }

    const wired = extractEnvVarNames(body, localMaps);
    const missing = spec.envVars.filter((envName) => !wired.has(envName));
    if (missing.length > 0) {
      hasFailures = true;
    }
    results.push({
      resourceId,
      foundResource: true,
      totalEnvVars: wired.size,
      required: spec.envVars,
      missing,
    });
  }

  return { ok: !hasFailures, tfPath, results };
}

function parseArgs(argv) {
  let tfPath = DEFAULT_TF_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tf' && i + 1 < argv.length) {
      tfPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--tf=')) {
      tfPath = path.resolve(arg.slice('--tf='.length));
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-terraform-env-parity.mjs [--tf <path/to/main.tf>]');
      process.exit(0);
    } else {
      console.error(`ERROR: Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { tfPath };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const { tfPath } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(tfPath)) {
    console.error(`ERROR: Terraform file not found: ${tfPath}`);
    process.exit(1);
  }

  const report = checkTerraformEnvParity(tfPath);
  const relPath = path.relative(REPO_ROOT, report.tfPath) || report.tfPath;

  for (const r of report.results) {
    if (!r.foundResource) {
      console.error(`ERROR: Missing Terraform resource block \`${r.resourceId}\` in ${relPath}`);
    } else if (r.missing.length > 0) {
      console.error(
        `ERROR: \`${r.resourceId}\` in ${relPath} is missing required env var(s): ${r.missing.join(', ')} (found ${r.totalEnvVars} env var(s))`,
      );
    } else {
      console.log(
        `[OK] ${r.resourceId}: verified ${r.required.length} required env vars (${r.required.join(', ')}) [${r.totalEnvVars} total wired]`,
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
    `[OK] Terraform Cloud Run env-var parity passed (${totalRequired} critical env vars verified across ${report.results.length} resources in ${relPath}).`,
  );
}
