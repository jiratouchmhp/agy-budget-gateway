'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BRAND_NAME } = require('./brand');
const { removeFromCopilotCli } = require('./copilotCli');
const { removeClaudeCodeConfig } = require('./claudeCode');
const { removeCodexConfig } = require('./codexCli');
const {
  parseJsonObjectOrNull,
  readFileOrNull,
  stableJsonStringify,
  writeFileAtomic,
} = require('./jsonFiles');

const LOCAL_BROKER_MANAGED_API_KEY = 'local-broker-managed';
const LOCAL_SECRET_HEADER_NAME = 'X-AGY-Local-Secret';
const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const EFFORT_LABELS = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
});
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_LEVEL_SET = new Set(EFFORT_LEVELS);
const NON_REASONING_MODEL_RE =
  /(?:^|[-_./])(flash[-_]lite|haiku|mini|nano|embed|embedding|imagen|dall-e|image|audio|tts|whisper|moderation|rerank)(?:$|[-_./])/i;
const OPENAI_OR_XAI_MODEL_RE = /(?:^|[-_./])(gpt-|o[1-9]|grok)/i;
const GENERIC_REASONING_MODEL_RE =
  /(?:deepseek-r|qwq|thinking|reasoner|reasoning|(?:^|[-_./])r1(?:$|[-_./]))/i;
const FLASH_WORKHORSE_MODEL_RE = /(?:^|[-_./])(flash|hydrogen|helium|workhorse)(?:$|[-_./])/i;
const FLASH_LITE_MODEL_RE = /(?:^|[-_./])(flash[-_]lite|haiku|mini|nano)(?:$|[-_./])/i;
const TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE =
  /\s*\((?:low|medium|high|x-?high|max|workhorse|balanced(?:\s+pro)?|frontier(?:\s+reasoning)?|deep\s+reasoning|reasoning|thinking|fast(?:\s+worker)?|economy|preview|public\s+preview|private\s+preview|experimental|beta)\)\s*$/i;
const STANDARD_OTEL_ENV_KEYS = Object.freeze([
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_EXPORTER_OTLP_HEADERS',
]);
const MANAGED_OTEL_ENV_KEYS = Object.freeze([
  'ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT',
  'ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL',
  'ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS',
  ...STANDARD_OTEL_ENV_KEYS,
]);

const GO_PROFILE_MARKER_START = '# >>> agy-connect initialize >>>';
const GO_PROFILE_MARKER_END = '# <<< agy-connect initialize <<<';
const GO_LEGACY_PROFILE_NOTE = '# Antigravity Enterprise Budget Gateway';

/**
 * Derives an OTLP-only key (`HMAC-SHA256(localSecret, "otlp")`) restricted strictly to
 * `POST /agy-otel/*` so terminal `environmentVariableCollection` and GUI env vars never
 * expose the master `X-AGY-Local-Secret`.
 * @param {string} localSecret
 * @returns {string}
 */
function deriveOtlpKey(localSecret) {
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    throw new Error('localSecret must be a non-empty string');
  }
  return crypto.createHmac('sha256', localSecret.trim()).update('otlp').digest('hex');
}

function assertNotSymlink(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw Object.assign(
        new Error(`Refusing to follow symlink when writing secret-bearing config: ${filePath}`),
        { code: 'SYMLINK_FORBIDDEN' },
      );
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Writes secret-bearing `config.json` atomically without ever following symlinks (`O_NOFOLLOW` / `lstat`).
 */
function writeConfigFileAtomic(configPath, content, fileMode = 0o600, dirMode = 0o700) {
  assertNotSymlink(path.dirname(configPath));
  assertNotSymlink(configPath);
  writeFileAtomic(configPath, content, fileMode, dirMode, { noFollow: true });
}

/**
 * Strips Go `agy-connect` shell profile marker block (`# >>> agy-connect initialize >>>` ..
 * `# <<< agy-connect initialize <<<`) and any legacy `.config/antigravity/gateway.env` source
 * line from a shell profile file without following symlinks or modifying `$HOME` permissions.
 *
 * @param {string} profilePath
 * @returns {boolean}
 */
function removeGoShellProfileMarker(profilePath) {
  if (typeof profilePath !== 'string' || !profilePath.trim() || !path.isAbsolute(profilePath)) {
    return false;
  }
  let stat;
  try {
    stat = fs.lstatSync(profilePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return false;
  }
  const text = fs.readFileSync(profilePath, 'utf8');
  if (
    !text.includes(GO_PROFILE_MARKER_START) &&
    !text.includes('.config/antigravity/gateway.env')
  ) {
    return false;
  }
  const hadTrailingNewline = text.endsWith('\n');
  const trimmedText = hadTrailingNewline ? text.slice(0, -1) : text;
  const lines = trimmedText.split('\n');
  const out = [];
  let inBlock = false;
  let changed = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === GO_PROFILE_MARKER_START) {
      inBlock = true;
      changed = true;
      if (out.length > 0 && out[out.length - 1].trim() === '') {
        out.pop();
      }
      continue;
    }
    if (inBlock) {
      if (trimmed === GO_PROFILE_MARKER_END) {
        inBlock = false;
      }
      continue;
    }
    if (trimmed.includes('.config/antigravity/gateway.env')) {
      changed = true;
      if (out.length > 0 && out[out.length - 1].trim() === GO_LEGACY_PROFILE_NOTE) {
        out.pop();
        if (out.length > 0 && out[out.length - 1].trim() === '') {
          out.pop();
        }
      }
      continue;
    }
    out.push(lines[i]);
  }
  if (!changed) return false;
  const rebuilt = out.length > 0 && hadTrailingNewline ? `${out.join('\n')}\n` : out.join('\n');
  const perm = (stat.mode & 0o777) || 0o644;
  // Pass dirMode=0o755 so writeFileAtomic never chmods a parent directory like $HOME.
  writeFileAtomic(profilePath, rebuilt, perm, 0o755, { noFollow: true });
  return true;
}

/**
 * Resolves exact Antigravity user config and backup paths matching `client/agy-connect/config_backup.go`.
 * @param {string} [homeDir=os.homedir()]
 */
function getBackupPaths(homeDir = os.homedir()) {
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  const configPath = path.join(geminiConfigDir, 'config.json');
  const antigravityConfigDir = path.join(homeDir, '.config', 'antigravity');
  const gatewayEnvPath = path.join(antigravityConfigDir, 'gateway.env');
  const backupDir = path.join(antigravityConfigDir, 'backups');
  const manifestPath = path.join(backupDir, 'manifest.json');
  const goMetadataPath = path.join(backupDir, 'metadata.json');
  const originalConfigBackup = path.join(backupDir, 'original-config.json');
  const originalGatewayEnvBackup = path.join(backupDir, 'original-gateway.env');
  return {
    geminiConfigDir,
    configPath,
    antigravityConfigDir,
    gatewayEnvPath,
    backupDir,
    manifestPath,
    goMetadataPath,
    originalConfigBackup,
    originalGatewayEnvBackup,
  };
}

/**
 * Single-quotes a string safely for POSIX shells (`sh`/`bash`/`zsh`).
 * @param {unknown} value
 * @returns {string}
 */
function posixShellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`;
}

/**
 * Builds the local loopback OTLP environment variables for `gateway.env` and VS Code
 * `environmentVariableCollection`.
 *
 * @param {{
 *   port: number,
 *   localSecret: string,
 *   enableOtlpTelemetry?: boolean,
 *   exportStandardOtelEnv?: boolean
 * }} options
 * @returns {Record<string, string>}
 */
function buildOtlpEnvVars({
  port,
  localSecret,
  enableOtlpTelemetry = true,
  exportStandardOtelEnv = false,
}) {
  if (!enableOtlpTelemetry) {
    return {};
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid loopback proxy port: ${String(port)}`);
  }
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    throw new Error('localSecret must be a non-empty string');
  }

  const endpoint = `http://127.0.0.1:${port}/agy-otel`;
  const otlpKey = deriveOtlpKey(localSecret);
  const headersValue = `${LOCAL_SECRET_HEADER_NAME}=${otlpKey}`;
  const envVars = {
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS: headersValue,
  };
  if (exportStandardOtelEnv) {
    envVars.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
    envVars.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/protobuf';
    envVars.OTEL_EXPORTER_OTLP_HEADERS = headersValue;
  }
  return envVars;
}

/**
 * Renders POSIX shell `export` statements for `~/.config/antigravity/gateway.env` (0600,
 * zero upstream tokens or static API keys).
 *
 * @param {{
 *   port: number,
 *   localSecret: string,
 *   enableOtlpTelemetry?: boolean,
 *   exportStandardOtelEnv?: boolean,
 *   models?: { list?: Array<{ modelId: string }>, tiers?: { flashLite?: string[], flash?: string[], pro?: string[] } } | null,
 *   allowedModels?: unknown,
 *   omitDefaultModelsWhenEmpty?: boolean
 * }} options
 * @returns {string}
 */
function renderGatewayEnv({
  port,
  localSecret,
  enableOtlpTelemetry = true,
  exportStandardOtelEnv = false,
  models = null,
  allowedModels = undefined,
  omitDefaultModelsWhenEmpty = false,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid loopback proxy port: ${String(port)}`);
  }
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    throw new Error('localSecret must be a non-empty string');
  }

  const cleanedSecret = localSecret.trim();
  const localBaseUrl = `http://127.0.0.1:${port}`;
  const hasValidModelsArg = Boolean(
    models &&
      typeof models === 'object' &&
      Array.isArray(models.list) &&
      models.list.some((m) => m && typeof m.modelId === 'string' && m.modelId.trim()),
  );
  const resolvedModels = hasValidModelsArg
    ? models
    : buildModelsConfigFromAllowed(allowedModels, null);
  const effectiveModels =
    resolvedModels || (omitDefaultModelsWhenEmpty ? null : defaultAntigravityModelsConfig());

  const lines = [
    `# ${BRAND_NAME} — Zero-Key-Exposure Local Loopback Configuration`,
    '# Permissions: chmod 600 (contains ZERO upstream tokens or static API keys)',
    `export AGY_LLM_GATEWAY_URL=${posixShellQuote(localBaseUrl)}`,
    `export AGY_LLM_GATEWAY_API_KEY=${posixShellQuote(LOCAL_BROKER_MANAGED_API_KEY)}`,
    "export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'",
    `export AGY_LLM_GATEWAY_HEADERS=${posixShellQuote(`${LOCAL_SECRET_HEADER_NAME}:${cleanedSecret}`)}`,
  ];

  if (effectiveModels) {
    const modelIds = effectiveModels.list
      .map((m) => (m && typeof m.modelId === 'string' ? m.modelId.trim() : ''))
      .filter(Boolean);
    if (modelIds.length > 0) {
      const modelsCsv = modelIds.join(',');
      const flashLiteTier =
        (effectiveModels.tiers &&
          effectiveModels.tiers.flashLite &&
          effectiveModels.tiers.flashLite[0]) ||
        modelIds[0];
      const flashTier =
        (effectiveModels.tiers && effectiveModels.tiers.flash && effectiveModels.tiers.flash[0]) ||
        flashLiteTier;
      const proTier =
        (effectiveModels.tiers && effectiveModels.tiers.pro && effectiveModels.tiers.pro[0]) ||
        modelIds[0];

      lines.push(
        `export AGY_LLM_GATEWAY_MODELS=${posixShellQuote(modelsCsv)}`,
        `export AGY_LLM_GATEWAY_TIER_FLASH_LITE=${posixShellQuote(flashLiteTier)}`,
        `export AGY_LLM_GATEWAY_TIER_FLASH=${posixShellQuote(flashTier)}`,
        `export AGY_LLM_GATEWAY_TIER_PRO=${posixShellQuote(proTier)}`,
      );
    }
  }

  if (enableOtlpTelemetry) {
    const otlpVars = buildOtlpEnvVars({
      port,
      localSecret: cleanedSecret,
      enableOtlpTelemetry: true,
      exportStandardOtelEnv: Boolean(exportStandardOtelEnv),
    });
    lines.push(
      '# Antigravity Native Client OTLP/HTTP Telemetry (metadata only, routed via local DPoP broker)',
    );
    lines.push(
      `export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${posixShellQuote(otlpVars.ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT)}`,
    );
    lines.push(
      `export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=${posixShellQuote(otlpVars.ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL)}`,
    );
    lines.push(
      `export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=${posixShellQuote(otlpVars.ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS)}`,
    );
    if (exportStandardOtelEnv) {
      lines.push('# Standard OpenTelemetry OTLP/HTTP Telemetry (opt-in)');
      lines.push(
        `export OTEL_EXPORTER_OTLP_ENDPOINT=${posixShellQuote(otlpVars.OTEL_EXPORTER_OTLP_ENDPOINT)}`,
      );
      lines.push(
        `export OTEL_EXPORTER_OTLP_PROTOCOL=${posixShellQuote(otlpVars.OTEL_EXPORTER_OTLP_PROTOCOL)}`,
      );
      lines.push(
        `export OTEL_EXPORTER_OTLP_HEADERS=${posixShellQuote(otlpVars.OTEL_EXPORTER_OTLP_HEADERS)}`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Atomically writes `~/.config/antigravity/gateway.env` with `0600` file permissions.
 *
 * @param {{
 *   homeDir?: string,
 *   port: number,
 *   localSecret: string,
 *   enableOtlpTelemetry?: boolean,
 *   exportStandardOtelEnv?: boolean,
 *   models?: object | null,
 *   allowedModels?: unknown,
 *   omitDefaultModelsWhenEmpty?: boolean
 * }} options
 */
function writeGatewayEnv({
  homeDir = os.homedir(),
  port,
  localSecret,
  enableOtlpTelemetry = true,
  exportStandardOtelEnv = false,
  models = null,
  allowedModels = undefined,
  omitDefaultModelsWhenEmpty = false,
}) {
  const paths = getBackupPaths(homeDir);
  const content = renderGatewayEnv({
    port,
    localSecret,
    enableOtlpTelemetry,
    exportStandardOtelEnv,
    models,
    allowedModels,
    omitDefaultModelsWhenEmpty,
  });
  writeFileAtomic(paths.gatewayEnvPath, Buffer.from(content, 'utf8'), 0o600, 0o700);
  return {
    gatewayEnvPath: paths.gatewayEnvPath,
    envVars: buildOtlpEnvVars({
      port,
      localSecret,
      enableOtlpTelemetry,
      exportStandardOtelEnv,
    }),
    written: true,
  };
}

/**
 * Cleanly removes `~/.config/antigravity/gateway.env` if present.
 * @param {{ homeDir?: string }} [options={}]
 * @returns {{ removed: boolean, gatewayEnvPath: string }}
 */
function removeGatewayEnv({ homeDir = os.homedir() } = {}) {
  const paths = getBackupPaths(homeDir);
  try {
    fs.unlinkSync(paths.gatewayEnvPath);
    return { removed: true, gatewayEnvPath: paths.gatewayEnvPath };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { removed: false, gatewayEnvPath: paths.gatewayEnvPath };
    }
    throw err;
  }
}

/**
 * Infers a provider identifier from a bare model ID when explicit provider metadata is absent.
 * @param {unknown} modelId
 * @returns {string}
 */
function inferProviderFromModelId(modelId) {
  const lower = String(modelId || '').trim().toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('gemini')) return 'google';
  if (lower.startsWith('gpt-') || /^o[1-9](?:[-.]|$)/.test(lower)) return 'openai';
  if (lower.includes('grok')) return 'xai';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('qwen') || lower.includes('qwq')) return 'qwen';
  if (lower.includes('llama')) return 'meta';
  return 'custom_openai';
}

/**
 * Normalizes an arbitrary effort-level list into canonical ascending order
 * (`low`, `medium`, `high`, `xhigh`, `max`), deduplicated.
 *
 * - Returns `null` when `raw === null || raw === undefined` (or not an array),
 *   signaling "Auto — adaptive pattern".
 * - Returns `[]` when `raw` is an explicitly empty array (`[]`), signaling "Off / disabled".
 *
 * @param {unknown} raw
 * @returns {string[] | null}
 */
function normalizeEffortLevels(raw) {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const valid = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const lower = item.trim().toLowerCase();
    if (EFFORT_LEVEL_SET.has(lower)) {
      valid.add(lower);
    }
  }
  return EFFORT_LEVELS.filter((level) => valid.has(level));
}

/**
 * Splits a trailing effort suffix (`-low`, `-medium`, `-high`, `-xhigh`, `-max`)
 * from a model ID, returning the canonical base model ID and parsed effort level.
 *
 * @param {string} modelId
 * @returns {{ baseModelId: string, effort: string | null }}
 */
function stripEffortSuffix(modelId) {
  const trimmed = String(modelId || '').trim();
  const match = EFFORT_SUFFIX_RE.exec(trimmed);
  if (!match) {
    return { baseModelId: trimmed, effort: null };
  }
  return {
    baseModelId: trimmed.slice(0, -match[0].length),
    effort: match[1].toLowerCase(),
  };
}

/**
 * Produces a clean base model display name suitable for appending `" (Low)"` .. `" (Max)"`
 * by stripping trailing descriptive parentheticals and existing effort parentheticals.
 *
 * @param {string | undefined | null} displayName
 * @param {string} modelId
 * @returns {string}
 */
function cleanBaseModelDisplayName(displayName, modelId) {
  const fallback = String(modelId || '').trim();
  const initial =
    typeof displayName === 'string' && displayName.trim().length > 0
      ? displayName.trim()
      : fallback;

  let cleaned = initial;
  while (TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE.test(cleaned)) {
    const next = cleaned.replace(TRAILING_DESCRIPTIVE_OR_EFFORT_PAREN_RE, '').trim();
    if (!next || next === cleaned) {
      break;
    }
    cleaned = next;
  }

  return cleaned || initial || fallback;
}

/**
 * Resolves the canonical reasoning effort levels for any model using adaptive
 * provider, tier, and thinking-capability patterns (zero hardcoded model-ID tables).
 * Parity with `packages/shared/src/modelEffort.ts`.
 *
 * @param {{ modelId: string, provider?: string | null, tier?: string | null, supportsThinking?: boolean | null, effortLevels?: string[] | null }} model
 * @returns {string[]}
 */
function resolveModelEffortLevels(model) {
  if (!model || typeof model !== 'object') {
    return [];
  }
  if (model.effortLevels !== undefined && model.effortLevels !== null) {
    return normalizeEffortLevels(model.effortLevels) ?? [];
  }

  const id = String(model.modelId ?? '').trim();
  if (!id || EFFORT_SUFFIX_RE.test(id)) {
    return [];
  }

  const tier =
    typeof model.tier === 'string' ? model.tier.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';

  if (model.supportsThinking === false || tier === 'flash_lite' || NON_REASONING_MODEL_RE.test(id)) {
    return [];
  }

  const provider = typeof model.provider === 'string' ? model.provider.trim().toLowerCase() : '';

  if (provider === 'anthropic' || /claude/i.test(id)) {
    return ['low', 'medium', 'high', 'max'];
  }

  if (provider === 'google' || /gemini/i.test(id)) {
    if (tier === 'frontier' && !/(?:helium|neon|hydrogen)/i.test(id)) {
      return ['low', 'medium', 'high'];
    }
    return ['low', 'medium', 'high', 'xhigh'];
  }

  if (provider === 'openai' || provider === 'xai' || OPENAI_OR_XAI_MODEL_RE.test(id)) {
    return ['low', 'medium', 'high', 'xhigh'];
  }

  if (model.supportsThinking === true || GENERIC_REASONING_MODEL_RE.test(id)) {
    return ['low', 'medium', 'high'];
  }

  return [];
}

/**
 * Selects the recommended default variant ID for a base model given its resolved
 * effort levels and optional tier (`-medium` for flash/workhorse, `-high` for pro/frontier).
 *
 * @param {string} baseId
 * @param {string[]} levels
 * @param {string | null} [tier]
 * @returns {string}
 */
function pickDefaultEffortVariant(baseId, levels, tier = null) {
  const id = String(baseId || '').trim();
  const normalized = normalizeEffortLevels(levels) ?? [];
  if (!id || normalized.length < 2) {
    return id;
  }

  const normTier =
    typeof tier === 'string' ? tier.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  const preferMedium =
    normTier === 'flash' ||
    normTier === 'flash_lite' ||
    (!normTier && FLASH_WORKHORSE_MODEL_RE.test(id));
  const preferHigh = normTier === 'pro' || normTier === 'frontier' || (!normTier && !preferMedium);

  let chosen = normalized[0];
  if (preferMedium && normalized.includes('medium')) {
    chosen = 'medium';
  } else if (preferHigh && normalized.includes('high')) {
    chosen = 'high';
  }

  return `${id}-${chosen}`;
}

/**
 * Expands a list of models into Antigravity-native effort variants (`<base>-<effort>`).
 * Parity with `packages/shared/src/modelEffort.ts`.
 *
 * @param {Array<{ modelId: string, displayName?: string | null, provider?: string | null, tier?: string | null, supportsThinking?: boolean | null, supportsThoughtCirculation?: boolean | null, effortLevels?: string[] | null }>} models
 * @returns {Array<{ modelId: string, displayName: string, provider: string, baseModelId: string, effort?: string, tier?: string, supportsThinking?: boolean, supportsThoughtCirculation?: boolean }>}
 */
function expandModelsWithEffortVariants(models) {
  if (!Array.isArray(models)) {
    return [];
  }
  const seen = new Set();
  const out = [];

  for (const model of models) {
    if (!model || typeof model !== 'object') continue;
    const baseId = String(model.modelId ?? '').trim();
    if (!baseId) continue;

    const provider =
      typeof model.provider === 'string' && model.provider.trim().length > 0
        ? model.provider.trim()
        : 'google';
    const tier =
      typeof model.tier === 'string' && model.tier.trim().length > 0
        ? model.tier.trim()
        : undefined;
    const levels = resolveModelEffortLevels(model);

    if (levels.length >= 2) {
      const cleanBase = cleanBaseModelDisplayName(model.displayName, baseId);
      for (const level of levels) {
        const variantId = `${baseId}-${level}`;
        if (seen.has(variantId)) continue;
        seen.add(variantId);

        const entry = {
          modelId: variantId,
          displayName: `${cleanBase} (${EFFORT_LABELS[level]})`,
          provider,
          baseModelId: baseId,
          effort: level,
          supportsThinking: true,
        };
        if (tier !== undefined) {
          entry.tier = tier;
        }
        if (typeof model.supportsThoughtCirculation === 'boolean') {
          entry.supportsThoughtCirculation = model.supportsThoughtCirculation;
        }
        out.push(entry);
      }
      continue;
    }

    if (seen.has(baseId)) continue;
    seen.add(baseId);

    const { baseModelId: strippedBase, effort: existingEffort } = stripEffortSuffix(baseId);
    const displayName = existingEffort
      ? typeof model.displayName === 'string' && model.displayName.trim().length > 0
        ? `${cleanBaseModelDisplayName(model.displayName, strippedBase)} (${EFFORT_LABELS[existingEffort]})`
        : baseId
      : cleanBaseModelDisplayName(model.displayName, baseId);

    const entry = {
      modelId: baseId,
      displayName,
      provider,
      baseModelId: strippedBase,
    };
    if (existingEffort !== null) {
      entry.effort = existingEffort;
    }
    if (tier !== undefined) {
      entry.tier = tier;
    }
    if (typeof model.supportsThinking === 'boolean') {
      entry.supportsThinking = model.supportsThinking;
    }
    if (typeof model.supportsThoughtCirculation === 'boolean') {
      entry.supportsThoughtCirculation = model.supportsThoughtCirculation;
    }
    out.push(entry);
  }

  return out;
}

/**
 * Default Antigravity Gemini 4 model catalog matching `client/agy-connect/config_backup.go`,
 * expanded cleanly with adaptive native effort variants.
 */
function defaultAntigravityModelsConfig() {
  return buildModelsConfigFromAllowed([
    {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen (Workhorse)',
      provider: 'google',
      tier: 'flash',
      supportsThinking: true,
    },
    {
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon (Balanced Pro)',
      provider: 'google',
      tier: 'pro',
      supportsThinking: true,
    },
    {
      modelId: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon (Frontier Reasoning)',
      provider: 'google',
      tier: 'frontier',
      supportsThinking: true,
    },
    {
      modelId: 'gemini-4-argon',
      displayName: 'Gemini 4 Argon (Frontier Reasoning)',
      provider: 'google',
      tier: 'frontier',
      supportsThinking: true,
    },
  ]);
}

/**
 * Normalizes an optional Gateway model tier string (`flash_lite`, `flash`, `pro`, `frontier`).
 * @param {unknown} rawTier
 * @returns {'flash_lite' | 'flash' | 'pro' | 'frontier' | null}
 */
function normalizeModelTier(rawTier) {
  if (typeof rawTier !== 'string') return null;
  const cleaned = rawTier.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (cleaned === 'flash_lite' || cleaned === 'flashlite') return 'flash_lite';
  if (cleaned === 'flash') return 'flash';
  if (cleaned === 'pro') return 'pro';
  if (cleaned === 'frontier') return 'frontier';
  return null;
}

/**
 * Normalizes a broker `allowedModels` array (or bare model ID string array) into clean
 * Antigravity model entries. Deduplicates by `modelId` while preserving order.
 *
 * When `includeTier` / `includeEffortLevels` are enabled, preserves normalized optional `tier`
 * and `effortLevels` metadata for internal effort expansion and tier mapping (default `false`
 * so directly emitted `models.list[]` entries never contain unknown Antigravity fields).
 *
 * @param {unknown} allowedModels
 * @param {{ includeTier?: boolean, includeEffortLevels?: boolean, preserveMissingProvider?: boolean }} [options={}]
 * @returns {Array<{ modelId: string, displayName: string, provider?: string, supportsThinking?: boolean, supportsThoughtCirculation?: boolean, tier?: 'flash_lite' | 'flash' | 'pro' | 'frontier', effortLevels?: string[] }>}
 */
function normalizeAllowedModels(
  allowedModels,
  { includeTier = false, includeEffortLevels = includeTier, preserveMissingProvider = false } = {},
) {
  if (!Array.isArray(allowedModels)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of allowedModels) {
    if (typeof item === 'string') {
      const modelId = item.trim();
      if (!modelId || seen.has(modelId)) continue;
      seen.add(modelId);
      out.push({
        modelId,
        displayName: modelId,
        provider: inferProviderFromModelId(modelId),
      });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const modelId = typeof item.modelId === 'string' ? item.modelId.trim() : '';
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);

    const explicitProvider =
      typeof item.provider === 'string' && item.provider.trim() ? item.provider.trim() : '';
    const entry = {
      modelId,
      displayName:
        typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : modelId,
    };
    if (explicitProvider) {
      entry.provider = explicitProvider;
    } else if (!preserveMissingProvider) {
      entry.provider = 'google';
    }
    if (typeof item.supportsThinking === 'boolean') {
      entry.supportsThinking = item.supportsThinking;
    }
    if (typeof item.supportsThoughtCirculation === 'boolean') {
      entry.supportsThoughtCirculation = item.supportsThoughtCirculation;
    }
    if (includeTier) {
      const normalizedTier = normalizeModelTier(item.tier);
      if (normalizedTier) {
        entry.tier = normalizedTier;
      }
    }
    if (includeEffortLevels && item.effortLevels !== undefined && item.effortLevels !== null) {
      const normalizedLevels = normalizeEffortLevels(item.effortLevels);
      if (normalizedLevels !== null) {
        entry.effortLevels = normalizedLevels;
      }
    }
    out.push(entry);
  }
  return out;
}

/**
 * Builds a complete Antigravity `models` config block from a broker `allowedModels` list
 * (or bare model ID array), adaptively expanding reasoning models into native `<base>-<effort>`
 * variants with zero bare-ID enum collisions and strictly schema-clean `models.list[]` objects.
 *
 * Returns `null` when `allowedModels` is empty or invalid.
 *
 * @param {unknown} allowedModels
 * @param {Record<string, any> | null} [existingModels=null]
 */
function buildModelsConfigFromAllowed(allowedModels, existingModels = null) {
  const normalizedInputs = normalizeAllowedModels(allowedModels, {
    includeTier: true,
    includeEffortLevels: true,
    preserveMissingProvider: true,
  });
  if (normalizedInputs.length === 0) {
    return null;
  }

  const expanded = expandModelsWithEffortVariants(normalizedInputs);
  if (expanded.length === 0) {
    return null;
  }

  const list = expanded.map((item) => {
    const modelEntry = {
      modelId: item.modelId,
      displayName: item.displayName,
      provider: item.provider,
    };
    if (typeof item.supportsThinking === 'boolean') {
      modelEntry.supportsThinking = item.supportsThinking;
    }
    if (typeof item.supportsThoughtCirculation === 'boolean') {
      modelEntry.supportsThoughtCirculation = item.supportsThoughtCirculation;
    }
    return modelEntry;
  });

  const modelIds = list.map((m) => m.modelId);
  const idSet = new Set(modelIds);

  const pushUnique = (arr, id) => {
    if (id && idSet.has(id) && !arr.includes(id)) {
      arr.push(id);
    }
  };

  const byFlashLite = [];
  const byFlash = [];
  const byPro = [];
  const byFrontier = [];
  const untiered = [];
  const preferredAll = [];
  const inferredFlashLite = [];
  const inferredFlash = [];
  const inferredPro = [];

  for (const input of normalizedInputs) {
    const levels = resolveModelEffortLevels(input);
    const preferred = pickDefaultEffortVariant(input.modelId, levels, input.tier);
    const resolvedId = idSet.has(preferred) ? preferred : modelIds[0];
    pushUnique(preferredAll, resolvedId);

    if (input.tier === 'flash_lite') {
      pushUnique(byFlashLite, resolvedId);
    } else if (input.tier === 'flash') {
      pushUnique(byFlash, resolvedId);
    } else if (input.tier === 'pro') {
      pushUnique(byPro, resolvedId);
    } else if (input.tier === 'frontier') {
      pushUnique(byFrontier, resolvedId);
    } else {
      pushUnique(untiered, resolvedId);
    }

    const baseId = stripEffortSuffix(input.modelId).baseModelId;
    if (FLASH_LITE_MODEL_RE.test(baseId)) {
      pushUnique(inferredFlashLite, resolvedId);
    } else if (FLASH_WORKHORSE_MODEL_RE.test(baseId)) {
      pushUnique(inferredFlash, resolvedId);
    } else {
      pushUnique(inferredPro, resolvedId);
    }
  }

  const hasAnyTierMetadata =
    byFlashLite.length > 0 || byFlash.length > 0 || byPro.length > 0 || byFrontier.length > 0;

  const prevDefault =
    existingModels &&
    typeof existingModels === 'object' &&
    typeof existingModels.defaultModelId === 'string'
      ? existingModels.defaultModelId.trim()
      : '';
  const defaultModelId =
    prevDefault && idSet.has(prevDefault)
      ? prevDefault
      : hasAnyTierMetadata
        ? byFlash[0] || byPro[0] || byFlashLite[0] || byFrontier[0] || preferredAll[0] || modelIds[0]
        : inferredFlash[0] || inferredPro[0] || inferredFlashLite[0] || preferredAll[0] || modelIds[0];

  let flashLite;
  let flash;
  let pro;

  if (hasAnyTierMetadata) {
    const proAndFrontier = [];
    for (const id of [...byPro, ...byFrontier, ...untiered]) {
      pushUnique(proAndFrontier, id);
    }
    flashLite =
      byFlashLite.length > 0
        ? byFlashLite
        : byFlash.length > 0
          ? byFlash
          : [defaultModelId];
    flash =
      byFlash.length > 0
        ? byFlash
        : byFlashLite.length > 0
          ? byFlashLite
          : [defaultModelId];
    pro =
      proAndFrontier.length > 0
        ? proAndFrontier
        : byFlash.length > 0
          ? byFlash
          : byFlashLite.length > 0
            ? byFlashLite
            : [defaultModelId];
  } else {
    const prevTiers =
      existingModels &&
      typeof existingModels === 'object' &&
      existingModels.tiers &&
      typeof existingModels.tiers === 'object'
        ? existingModels.tiers
        : null;

    const filterExistingTier = (arr) =>
      Array.isArray(arr) ? arr.filter((id) => typeof id === 'string' && idSet.has(id)) : [];

    const prevFlashLite = filterExistingTier(prevTiers ? prevTiers.flashLite : null);
    const prevFlash = filterExistingTier(prevTiers ? prevTiers.flash : null);
    const prevPro = filterExistingTier(prevTiers ? prevTiers.pro : null);

    flashLite =
      prevFlashLite.length > 0
        ? prevFlashLite
        : inferredFlashLite.length > 0
          ? inferredFlashLite
          : inferredFlash.length > 0
            ? inferredFlash
            : [defaultModelId];
    flash =
      prevFlash.length > 0
        ? prevFlash
        : inferredFlash.length > 0
          ? inferredFlash
          : inferredFlashLite.length > 0
            ? inferredFlashLite
            : [defaultModelId];
    pro =
      prevPro.length > 0
        ? prevPro
        : inferredPro.length > 0
          ? inferredPro
          : inferredFlash.length > 0
            ? inferredFlash
            : [defaultModelId];
  }

  return {
    defaultModelId,
    list,
    tiers: {
      flashLite,
      flash,
      pro,
    },
  };
}

/**
 * @param {Buffer | string} data
 * @returns {string}
 */
function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Canonical JSON string of all keys EXCEPT `gateway` and `models`.
 * Returns `null` if input is not a valid JSON object.
 * @param {Buffer | null} raw
 * @returns {string | null}
 */
function nonGatewaySettingsCanonical(raw) {
  const obj = parseJsonObjectOrNull(raw);
  if (obj === null) return null;
  const copy = { ...obj };
  delete copy.gateway;
  delete copy.models;
  return stableJsonStringify(copy);
}

/**
 * Checks whether any key outside `gateway` and `models` changed compared to pre-install state.
 * @param {Buffer} currBytes
 * @param {Buffer | null} origBytes
 * @param {boolean} hadOriginal
 * @returns {boolean}
 */
function hasOtherSettingsChanged(currBytes, origBytes, hadOriginal) {
  const currRest = nonGatewaySettingsCanonical(currBytes);
  if (currRest === null) {
    // Non-JSON or non-object user edit: treat conservatively as edited.
    return true;
  }
  if (!hadOriginal) {
    return currRest !== '{}';
  }
  // We start from an empty object when the original is not JSON
  return currRest !== (nonGatewaySettingsCanonical(origBytes) ?? '{}');
}

/**
 * Loads existing backup manifest (`manifest.json`, falling back to Go CLI `metadata.json`).
 * @param {ReturnType<typeof getBackupPaths>} paths
 */
function loadManifest(paths) {
  for (const candidate of [paths.manifestPath, paths.goMetadataPath]) {
    const raw = readFileOrNull(candidate);
    if (!raw) continue;
    const parsed = parseJsonObjectOrNull(raw);
    if (parsed) {
      return parsed;
    }
  }
  return null;
}

/**
 * Inspects backup presence without modifying any files.
 * @param {{ homeDir?: string }} [options={}]
 */
function getBackupStatus({ homeDir = os.homedir() } = {}) {
  const paths = getBackupPaths(homeDir);
  const manifest = loadManifest(paths);
  const originalFileExists = readFileOrNull(paths.originalConfigBackup) !== null;
  return {
    hasManifest: manifest !== null,
    originalFileExists,
    existedBefore: Boolean(manifest && manifest.existedBefore),
    backedUpAt: manifest && typeof manifest.backedUpAt === 'string' ? manifest.backedUpAt : null,
    backupPath: paths.originalConfigBackup,
    manifestPath: paths.manifestPath,
    configPath: paths.configPath,
  };
}

/**
 * Reads the currently configured loopback `gateway.url` and `X-AGY-Local-Secret` from
 * `~/.gemini/config/config.json`, if present.
 * @param {{ homeDir?: string }} [options={}]
 * @returns {{ url: string | null, apiKey: string | null, localSecret: string | null } | null}
 */
function readConfiguredGatewayInfo({ homeDir = os.homedir() } = {}) {
  const paths = getBackupPaths(homeDir);
  const obj = parseJsonObjectOrNull(readFileOrNull(paths.configPath));
  if (!obj || !obj.gateway || typeof obj.gateway !== 'object') {
    return null;
  }
  const gw = obj.gateway;
  const fromCustom =
    gw.customHeaders && typeof gw.customHeaders === 'object'
      ? gw.customHeaders[LOCAL_SECRET_HEADER_NAME]
      : null;
  const fromHeaders =
    gw.headers && typeof gw.headers === 'object'
      ? gw.headers[LOCAL_SECRET_HEADER_NAME]
      : null;
  const localSecret =
    typeof fromCustom === 'string' && fromCustom.trim()
      ? fromCustom.trim()
      : typeof fromHeaders === 'string' && fromHeaders.trim()
        ? fromHeaders.trim()
        : null;
  const url = typeof gw.url === 'string' && gw.url.trim() ? gw.url.trim().replace(/\/+$/, '') : null;
  const apiKey = typeof gw.apiKey === 'string' && gw.apiKey.trim() ? gw.apiKey.trim() : null;
  return { url, apiKey, localSecret };
}

/**
 * Reads the currently configured `X-AGY-Local-Secret` from `~/.gemini/config/config.json`, if any.
 * @param {{ homeDir?: string }} [options={}]
 * @returns {string | null}
 */
function readConfiguredLocalSecret({ homeDir = os.homedir() } = {}) {
  const info = readConfiguredGatewayInfo({ homeDir });
  return info ? info.localSecret : null;
}

/**
 * Returns true when `~/.gemini/config/config.json` is actively managed by `agy-connect-vscode`
 * (either its `manifest.json` exists, or an orphaned `local-broker-managed` loopback gateway
 * config exists without a standalone Go `metadata.json` manifest).
 * @param {{ homeDir?: string }} [options={}]
 * @returns {boolean}
 */
function isManagedByExtension({ homeDir = os.homedir() } = {}) {
  const paths = getBackupPaths(homeDir);
  if (readFileOrNull(paths.manifestPath) !== null) {
    return true;
  }
  // If standalone Go `agy-connect` owns the backup metadata (without VS Code manifest.json),
  // do not revert it during VS Code extension uninstall.
  if (readFileOrNull(paths.goMetadataPath) !== null) {
    return false;
  }
  const gwInfo = readConfiguredGatewayInfo({ homeDir });
  return Boolean(
    gwInfo &&
      gwInfo.apiKey === LOCAL_BROKER_MANAGED_API_KEY &&
      gwInfo.url &&
      gwInfo.url.startsWith('http://127.0.0.1:'),
  );
}

/**
 * Returns `true` iff `~/.gemini/config/config.json` is actively managed by `agy-connect-vscode`
 * AND already points at `http://127.0.0.1:<port>` with the matching `X-AGY-Local-Secret`.
 *
 * @param {{ homeDir?: string, port: number, localSecret: string }} [options={}]
 * @returns {boolean}
 */
function isConfigManagedForActiveProxy({ homeDir = os.homedir(), port, localSecret } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  const expectedSecret = typeof localSecret === 'string' ? localSecret.trim() : '';
  if (!expectedSecret) {
    return false;
  }
  if (!isManagedByExtension({ homeDir })) {
    return false;
  }
  const gwInfo = readConfiguredGatewayInfo({ homeDir });
  if (!gwInfo) {
    return false;
  }
  return gwInfo.url === `http://127.0.0.1:${port}` && gwInfo.localSecret === expectedSecret;
}

function getRoutingStatePath(paths) {
  return path.join(paths.antigravityConfigDir, 'vscode-routing.json');
}

function writeRoutingState(paths, patch) {
  const previous = parseJsonObjectOrNull(readFileOrNull(getRoutingStatePath(paths))) || {};
  const next = { ...previous, ...patch };
  writeFileAtomic(getRoutingStatePath(paths), `${JSON.stringify(next)}\n`, 0o600, 0o700);
}

function recordRoutingChange(paths) {
  const previous = parseJsonObjectOrNull(readFileOrNull(getRoutingStatePath(paths)));
  const previousAt = previous && typeof previous.changedAt === 'number' ? previous.changedAt : 0;
  writeRoutingState(paths, { changedAt: Math.max(Date.now(), previousAt + 1) });
}

function routingSettingsCanonical(cfg) {
  return stableJsonStringify({ gateway: cfg.gateway ?? null, models: cfg.models ?? null });
}

/**
 * Reads when the managed `gateway`/`models` settings last changed and which device they belong to.
 * Antigravity reads those settings once, when its server starts, so every window compares this time
 * with what its own server loaded. Returns `null` when the user's own settings are in place.
 * @param {{ homeDir?: string }} [options={}]
 * @returns {{ changedAt: number, deviceId: string } | null}
 */
function readRoutingState({ homeDir = os.homedir() } = {}) {
  const paths = getBackupPaths(homeDir);
  const manifest = parseJsonObjectOrNull(readFileOrNull(paths.manifestPath));
  if (!manifest) return null;
  const state = parseJsonObjectOrNull(readFileOrNull(getRoutingStatePath(paths))) || {};
  return {
    // Versions before 1.2.3 left only the manifest.
    changedAt:
      typeof state.changedAt === 'number' ? state.changedAt : Date.parse(manifest.backedUpAt) || 0,
    deviceId: typeof state.deviceId === 'string' ? state.deviceId : '',
  };
}

/**
 * Tells the other windows which signed-in device the shared proxy should run for.
 * @param {{ homeDir?: string, deviceId: string }} options
 */
function recordRoutingDevice({ homeDir = os.homedir(), deviceId }) {
  const current = readRoutingState({ homeDir });
  if (current && deviceId && current.deviceId !== deviceId) {
    writeRoutingState(getBackupPaths(homeDir), { changedAt: current.changedAt, deviceId });
  }
}

/**
 * Updates `models` (`models.list`, `defaultModelId`, `tiers`) in `~/.gemini/config/config.json`
 * from a broker `allowedModels` array WITHOUT disturbing the original backup manifest
 * (`manifest.json`, `metadata.json`, or `original-config.json`).
 *
 * Because `revertGatewayConfig()` ignores `gateway` and `models` when detecting unrelated
 * user edits, leaving the backup manifest untouched preserves exact-restore and surgical-revert
 * semantics.
 *
 * @param {{ homeDir?: string, allowedModels: unknown }} options
 */
function syncAllowedModelsConfig({ homeDir = os.homedir(), allowedModels }) {
  const paths = getBackupPaths(homeDir);
  if (!isManagedByExtension({ homeDir })) {
    return {
      updated: false,
      unchanged: false,
      reason: 'not_managed',
      configPath: paths.configPath,
    };
  }
  const currentBytes = readFileOrNull(paths.configPath);
  const existingCfg = parseJsonObjectOrNull(currentBytes);
  if (existingCfg === null) {
    return {
      updated: false,
      unchanged: false,
      reason: 'config_missing_or_invalid',
      configPath: paths.configPath,
    };
  }

  const nextModels = buildModelsConfigFromAllowed(allowedModels, existingCfg.models);
  if (!nextModels) {
    return {
      updated: false,
      unchanged: false,
      reason: 'empty_or_invalid_allowed_models',
      configPath: paths.configPath,
    };
  }

  if (
    existingCfg.models &&
    stableJsonStringify(existingCfg.models) === stableJsonStringify(nextModels)
  ) {
    return {
      updated: false,
      unchanged: true,
      configPath: paths.configPath,
      modelCount: nextModels.list.length,
      models: nextModels,
    };
  }

  existingCfg.models = nextModels;
  const encodedCfg = Buffer.from(`${JSON.stringify(existingCfg, null, 2)}\n`, 'utf8');
  writeConfigFileAtomic(paths.configPath, encodedCfg, 0o600, 0o700);
  if (readFileOrNull(paths.manifestPath) !== null) {
    recordRoutingChange(paths);
  }

  return {
    updated: true,
    unchanged: false,
    configPath: paths.configPath,
    modelCount: nextModels.list.length,
    models: nextModels,
  };
}

/**
 * Backs up existing `~/.gemini/config/config.json` once (idempotently) with SHA-256 hash into
 * `~/.config/antigravity/backups/manifest.json`, then merges the managed loopback `gateway`
 * (and default `models` catalog) into `~/.gemini/config/config.json` with `0600` permissions.
 *
 * @param {{
 *   homeDir?: string,
 *   port: number,
 *   localSecret: string,
 *   gatewayUrl?: string | null,
 *   otlpEndpoint?: string | null,
 *   enableOtlpTelemetry?: boolean,
 *   exportStandardOtelEnv?: boolean,
 *   models?: object,
 *   allowedModels?: unknown,
 *   omitDefaultModelsWhenEmpty?: boolean
 * }} options
 */
function applyGatewayConfig({
  homeDir = os.homedir(),
  port,
  localSecret,
  gatewayUrl = null,
  otlpEndpoint = null,
  enableOtlpTelemetry = true,
  exportStandardOtelEnv = false,
  models,
  allowedModels,
  omitDefaultModelsWhenEmpty = false,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid loopback proxy port: ${String(port)}`);
  }
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    throw new Error('localSecret must be a non-empty string');
  }

  const paths = getBackupPaths(homeDir);
  let manifest = loadManifest(paths);
  let createdBackup = false;

  if (!manifest) {
    createdBackup = true;
    manifest = {
      version: 1,
      backedUpAt: new Date().toISOString(),
      existedBefore: false,
      gatewayEnvExisted: false,
      managedBy: 'agy-connect-vscode',
    };

    const origBytes = readFileOrNull(paths.configPath);
    if (origBytes !== null) {
      manifest.existedBefore = true;
      manifest.originalConfigSha256 = sha256Hex(origBytes);
      writeFileAtomic(paths.originalConfigBackup, origBytes, 0o600, 0o700);
    }

    const origEnvBytes = readFileOrNull(paths.gatewayEnvPath);
    if (origEnvBytes !== null) {
      manifest.gatewayEnvExisted = true;
      writeFileAtomic(paths.originalGatewayEnvBackup, origEnvBytes, 0o600, 0o700);
    }

    writeFileAtomic(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o600, 0o700);
  }

  // Merge `gateway` + `models` into existing config.json while preserving all unrelated user keys.
  const currentBytes = readFileOrNull(paths.configPath);
  const existingCfg = parseJsonObjectOrNull(currentBytes) || {};
  const routingBefore = routingSettingsCanonical(existingCfg);

  const localBaseUrl = `http://127.0.0.1:${port}`;
  existingCfg.gateway = {
    enabled: true,
    url: localBaseUrl,
    apiKey: LOCAL_BROKER_MANAGED_API_KEY,
    headers: {
      [LOCAL_SECRET_HEADER_NAME]: localSecret,
    },
    customHeaders: {
      [LOCAL_SECRET_HEADER_NAME]: localSecret,
    },
    wireProtocol: 'genai',
    routeWebFetch: false,
  };
  const modelsFromAllowed =
    allowedModels !== undefined
      ? buildModelsConfigFromAllowed(allowedModels, existingCfg.models)
      : null;
  const hasExistingManagedModels = Boolean(
    !createdBackup &&
      existingCfg.models &&
      typeof existingCfg.models === 'object' &&
      Array.isArray(existingCfg.models.list) &&
      existingCfg.models.list.length > 0,
  );
  if (models) {
    existingCfg.models = models;
  } else if (modelsFromAllowed) {
    existingCfg.models = modelsFromAllowed;
  } else if (hasExistingManagedModels) {
    // Preserve already-managed models list across loopback re-applies.
  } else if (omitDefaultModelsWhenEmpty) {
    // Let Antigravity `agy --hub` use Tier 3 Live Gateway Discovery (GET /v1beta/models)
    // instead of injecting hardcoded default models.
    delete existingCfg.models;
  } else {
    existingCfg.models = defaultAntigravityModelsConfig();
  }

  const encodedCfg = Buffer.from(`${JSON.stringify(existingCfg, null, 2)}\n`, 'utf8');
  writeConfigFileAtomic(paths.configPath, encodedCfg, 0o600, 0o700);

  let wroteGatewayEnv = false;
  if (enableOtlpTelemetry) {
    writeGatewayEnv({
      homeDir,
      port,
      localSecret,
      enableOtlpTelemetry: true,
      exportStandardOtelEnv: Boolean(exportStandardOtelEnv),
      models: existingCfg.models || null,
      omitDefaultModelsWhenEmpty: Boolean(omitDefaultModelsWhenEmpty),
    });
    wroteGatewayEnv = true;
  }

  // Record post-write hash (and non-secret routing metadata) in manifest.json + Go-compatible metadata.json.
  manifest.writtenConfigSha256 = sha256Hex(encodedCfg);
  manifest.localPort = port;
  if (gatewayUrl) {
    manifest.upstreamGatewayUrl = gatewayUrl;
  }
  if (otlpEndpoint) {
    manifest.otlpEndpoint = otlpEndpoint;
  }
  const encodedManifest = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileAtomic(paths.manifestPath, encodedManifest, 0o600, 0o700);

  // Mirror Go `agy-connect` compatible metadata.json so `agy-connect revert` stays interoperable.
  const goMetadata = {
    version: 1,
    backedUpAt: manifest.backedUpAt,
    existedBefore: Boolean(manifest.existedBefore),
    ...(manifest.originalConfigSha256
      ? { originalConfigSha256: manifest.originalConfigSha256 }
      : {}),
    writtenConfigSha256: manifest.writtenConfigSha256,
    gatewayEnvExisted: Boolean(manifest.gatewayEnvExisted),
    ...(Array.isArray(manifest.modifiedShellProfiles)
      ? { modifiedShellProfiles: manifest.modifiedShellProfiles }
      : {}),
  };
  writeFileAtomic(paths.goMetadataPath, `${JSON.stringify(goMetadata, null, 2)}\n`, 0o600, 0o700);

  const routingChanged = routingBefore !== routingSettingsCanonical(existingCfg);
  if (routingChanged) {
    recordRoutingChange(paths);
  }

  return {
    configPath: paths.configPath,
    gatewayEnvPath: paths.gatewayEnvPath,
    wroteGatewayEnv,
    backupDir: paths.backupDir,
    manifestPath: paths.manifestPath,
    originalConfigBackup: paths.originalConfigBackup,
    manifest,
    createdBackup,
    routingChanged,
  };
}

/**
 * Restores `~/.gemini/config/config.json` and `~/.config/antigravity/gateway.env` cleanly:
 * - If `config.json` did not exist originally and was not modified outside `gateway`/`models`,
 *   removes `config.json`.
 * - If `original-config.json` exists and current hash matches post-write hash (or no unrelated
 *   keys were modified), restores `original-config.json` byte-for-byte.
 * - If the user or `agy` edited unrelated keys (e.g. `plugins`) after enrollment, surgically
 *   strips ONLY `gateway` & `models` (restoring original `gateway`/`models` if they existed in
 *   `original-config.json`) while preserving all newer user keys.
 * - If `manifest.gatewayEnvExisted` is true and `original-gateway.env` exists, restores
 *   `original-gateway.env` atomically with `0600` perms; otherwise removes `gateway.env`.
 * - Cleans up backup manifest and snapshots after restore.
 *
 * @param {{ homeDir?: string }} [options={}]
 */
function revertGatewayConfig({ homeDir = os.homedir() } = {}) {
  const paths = getBackupPaths(homeDir);
  const manifest = loadManifest(paths);
  const goMetadata = parseJsonObjectOrNull(readFileOrNull(paths.goMetadataPath));
  const origBytes = readFileOrNull(paths.originalConfigBackup);
  const hasOrigBackup = origBytes !== null;
  const currBytes = readFileOrNull(paths.configPath);
  const currExists = currBytes !== null;

  let action = 'no_config_present';
  let description = 'No config.json present';

  // Compares the settings and not a hash of the file. The user may have installed a plugin before we
  // wrote the file for the last time, and then our own last version already contains it.
  const hadOriginal = Boolean(hasOrigBackup && (!manifest || manifest.existedBefore));
  const userEditedOtherSettings =
    currExists && hasOtherSettingsChanged(currBytes, origBytes, hadOriginal);

  if (userEditedOtherSettings) {
    const currObj = parseJsonObjectOrNull(currBytes);
    if (currObj !== null) {
      const origObj = hadOriginal ? parseJsonObjectOrNull(origBytes) : null;
      const hadGateway = Object.prototype.hasOwnProperty.call(currObj, 'gateway');
      const hadModels = Object.prototype.hasOwnProperty.call(currObj, 'models');

      if (origObj && Object.prototype.hasOwnProperty.call(origObj, 'gateway')) {
        currObj.gateway = origObj.gateway;
      } else {
        delete currObj.gateway;
      }
      if (origObj && Object.prototype.hasOwnProperty.call(origObj, 'models')) {
        currObj.models = origObj.models;
      } else {
        delete currObj.models;
      }

      if (hadGateway || hadModels || (origObj && (origObj.gateway || origObj.models))) {
        writeConfigFileAtomic(
          paths.configPath,
          `${JSON.stringify(currObj, null, 2)}\n`,
          0o600,
          0o700,
        );
        action = 'surgical_revert';
        description =
          'Surgically reverted gateway and models keys while preserving newer user settings';
      } else {
        action = 'preserved_edited';
        description = 'Preserved user-edited config.json (no gateway/models keys found)';
      }
    } else {
      action = 'preserved_non_json';
      description = 'Preserved user-edited non-JSON config.json';
    }
  } else if (manifest && !manifest.existedBefore) {
    if (currExists) {
      assertNotSymlink(paths.configPath);
      fs.unlinkSync(paths.configPath);
      action = 'removed_created_config';
      description = `Removed config.json (did not exist before ${BRAND_NAME} enrollment)`;
    } else {
      action = 'already_absent';
      description = 'config.json already absent';
    }
  } else if (hasOrigBackup) {
    writeConfigFileAtomic(paths.configPath, origBytes, 0o600, 0o700);
    action = 'restored_exact';
    description = 'Restored original config.json byte-for-byte (0600)';
  } else if (currExists) {
    const currObj = parseJsonObjectOrNull(currBytes);
    if (
      currObj !== null &&
      (Object.prototype.hasOwnProperty.call(currObj, 'gateway') ||
        Object.prototype.hasOwnProperty.call(currObj, 'models'))
    ) {
      delete currObj.gateway;
      delete currObj.models;
      writeConfigFileAtomic(
        paths.configPath,
        `${JSON.stringify(currObj, null, 2)}\n`,
        0o600,
        0o700,
      );
      action = 'stripped_managed_keys';
      description = 'Removed gateway and models keys from config.json (preserved other settings)';
    } else {
      action = 'no_managed_keys';
      description = 'No gateway or models keys present in config.json';
    }
  }

  const origEnvBytes = readFileOrNull(paths.originalGatewayEnvBackup);
  let restoredGatewayEnv = false;
  let removedGatewayEnv = false;
  if (manifest && manifest.gatewayEnvExisted && origEnvBytes !== null) {
    writeFileAtomic(paths.gatewayEnvPath, origEnvBytes, 0o600, 0o700);
    restoredGatewayEnv = true;
    removedGatewayEnv = false;
  } else {
    const removedEnvRes = removeGatewayEnv({ homeDir });
    removedGatewayEnv = removedEnvRes.removed;
    restoredGatewayEnv = false;
  }

  let copilotCliWarning = null;
  try {
    removeFromCopilotCli({ homeDir });
  } catch (err) {
    // A problem with Copilot's providers.json must not abort Antigravity backup/manifest cleanup.
    copilotCliWarning = err instanceof Error ? err.message : String(err);
  }

  let claudeCodeWarning = null;
  try {
    removeClaudeCodeConfig({ homeDir });
  } catch (err) {
    // A problem with Claude Code's settings.json must not abort Antigravity backup/manifest cleanup.
    claudeCodeWarning = err instanceof Error ? err.message : String(err);
  }

  let codexWarning = null;
  try {
    removeCodexConfig({ homeDir });
  } catch (err) {
    // A problem with Codex's config.toml must not abort Antigravity backup/manifest cleanup.
    codexWarning = err instanceof Error ? err.message : String(err);
  }

  // Strip Go `agy-connect` shell profile markers before removing metadata.json (`CLI-19`).
  const shellProfileCandidates = new Set();
  for (const source of [manifest, goMetadata]) {
    if (source && Array.isArray(source.modifiedShellProfiles)) {
      for (const p of source.modifiedShellProfiles) {
        if (typeof p === 'string' && p.trim() && path.isAbsolute(p.trim())) {
          shellProfileCandidates.add(p.trim());
        }
      }
    }
  }
  if (goMetadata) {
    for (const rel of ['.zshrc', '.bashrc', '.bash_profile']) {
      shellProfileCandidates.add(path.join(homeDir, rel));
    }
  }
  const cleanedShellProfiles = [];
  for (const profPath of shellProfileCandidates) {
    try {
      if (removeGoShellProfileMarker(profPath)) {
        cleanedShellProfiles.push(profPath);
      }
    } catch {
      // Best-effort shell profile cleanup
    }
  }

  let clearedBackup = false;
  for (const p of [
    paths.manifestPath,
    paths.goMetadataPath,
    paths.originalConfigBackup,
    paths.originalGatewayEnvBackup,
    getRoutingStatePath(paths),
  ]) {
    try {
      fs.unlinkSync(p);
      clearedBackup = true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  return {
    action,
    description,
    configPath: paths.configPath,
    gatewayEnvPath: paths.gatewayEnvPath,
    removedGatewayEnv,
    restoredGatewayEnv,
    clearedBackup,
    ...(cleanedShellProfiles.length > 0 ? { cleanedShellProfiles } : {}),
    ...(copilotCliWarning ? { copilotCliWarning } : {}),
    ...(claudeCodeWarning ? { claudeCodeWarning } : {}),
    ...(codexWarning ? { codexWarning } : {}),
  };
}

module.exports = {
  LOCAL_BROKER_MANAGED_API_KEY,
  LOCAL_SECRET_HEADER_NAME,
  EFFORT_LEVELS,
  EFFORT_LABELS,
  EFFORT_SUFFIX_RE,
  STANDARD_OTEL_ENV_KEYS,
  MANAGED_OTEL_ENV_KEYS,
  GO_PROFILE_MARKER_START,
  GO_PROFILE_MARKER_END,
  deriveOtlpKey,
  removeGoShellProfileMarker,
  getBackupPaths,
  posixShellQuote,
  buildOtlpEnvVars,
  renderGatewayEnv,
  writeGatewayEnv,
  removeGatewayEnv,
  inferProviderFromModelId,
  normalizeEffortLevels,
  stripEffortSuffix,
  cleanBaseModelDisplayName,
  resolveModelEffortLevels,
  pickDefaultEffortVariant,
  expandModelsWithEffortVariants,
  defaultAntigravityModelsConfig,
  normalizeAllowedModels,
  buildModelsConfigFromAllowed,
  getBackupStatus,
  readConfiguredGatewayInfo,
  readConfiguredLocalSecret,
  isManagedByExtension,
  isConfigManagedForActiveProxy,
  readRoutingState,
  recordRoutingDevice,
  syncAllowedModelsConfig,
  applyGatewayConfig,
  revertGatewayConfig,
};
