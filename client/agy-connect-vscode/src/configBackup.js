'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOCAL_BROKER_MANAGED_API_KEY = 'local-broker-managed';
const LOCAL_SECRET_HEADER_NAME = 'X-AGY-Local-Secret';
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
  const headersValue = `${LOCAL_SECRET_HEADER_NAME}=${localSecret.trim()}`;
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
    '# Antigravity Connect — Zero-Key-Exposure Local Loopback Configuration',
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
 * Default Antigravity Gemini 4 model catalog matching `client/agy-connect/config_backup.go`.
 */
function defaultAntigravityModelsConfig() {
  return {
    defaultModelId: 'gemini-4-hydrogen',
    list: [
      {
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen (Workhorse)',
        provider: 'google',
        supportsThinking: true,
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (Balanced Pro)',
        provider: 'google',
        supportsThinking: true,
      },
      {
        modelId: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon (Frontier Reasoning)',
        provider: 'google',
        supportsThinking: true,
      },
      {
        modelId: 'gemini-4-argon',
        displayName: 'Gemini 4 Argon (Frontier Reasoning)',
        provider: 'google',
        supportsThinking: true,
      },
    ],
    tiers: {
      flashLite: ['gemini-4-hydrogen'],
      flash: ['gemini-4-hydrogen'],
      pro: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'],
    },
  };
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
 * Normalizes a broker `allowedModels` array into Antigravity `models.list` entries.
 * Deduplicates by `modelId` while preserving order.
 * When `includeTier` is `true`, preserves normalized optional `tier` for tier mapping
 * (default `false` so `models.list[]` never contains unknown Antigravity fields).
 * @param {unknown} allowedModels
 * @param {{ includeTier?: boolean }} [options={}]
 * @returns {Array<{ modelId: string, displayName: string, provider: string, supportsThinking?: boolean, supportsThoughtCirculation?: boolean, tier?: 'flash_lite' | 'flash' | 'pro' | 'frontier' }>}
 */
function normalizeAllowedModels(allowedModels, { includeTier = false } = {}) {
  if (!Array.isArray(allowedModels)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of allowedModels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const modelId = typeof item.modelId === 'string' ? item.modelId.trim() : '';
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);

    const entry = {
      modelId,
      displayName:
        typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : modelId,
      provider:
        typeof item.provider === 'string' && item.provider.trim()
          ? item.provider.trim()
          : 'google',
    };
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
    out.push(entry);
  }
  return out;
}

/**
 * Builds a complete Antigravity `models` config block from a broker `allowedModels` list.
 * Returns `null` when `allowedModels` is empty or invalid.
 * Uses each model's `tier` field (`flash_lite`, `flash`, `pro`, `frontier`) when present to
 * map every Gateway model (Gemini 4, Claude, GPT, Grok, custom models) cleanly to Antigravity
 * `tiers` (`flashLite`, `flash`, `pro`), without writing `tier` into `models.list[]`.
 * @param {unknown} allowedModels
 * @param {Record<string, any> | null} [existingModels=null]
 */
function buildModelsConfigFromAllowed(allowedModels, existingModels = null) {
  const normalizedWithTier = normalizeAllowedModels(allowedModels, { includeTier: true });
  if (normalizedWithTier.length === 0) {
    return null;
  }

  const tierById = new Map();
  const list = normalizedWithTier.map((entry) => {
    const { tier, ...modelEntry } = entry;
    if (tier) {
      tierById.set(modelEntry.modelId, tier);
    }
    return modelEntry;
  });

  const modelIds = list.map((m) => m.modelId);
  const idSet = new Set(modelIds);

  const byFlashLite = [];
  const byFlash = [];
  const byPro = [];
  const byFrontier = [];
  const untiered = [];
  for (const id of modelIds) {
    const tier = tierById.get(id);
    if (tier === 'flash_lite') {
      byFlashLite.push(id);
    } else if (tier === 'flash') {
      byFlash.push(id);
    } else if (tier === 'pro') {
      byPro.push(id);
    } else if (tier === 'frontier') {
      byFrontier.push(id);
    } else {
      untiered.push(id);
    }
  }
  const hasAnyTierMetadata =
    byFlashLite.length > 0 || byFlash.length > 0 || byPro.length > 0 || byFrontier.length > 0;

  const prevDefault =
    existingModels && typeof existingModels === 'object' && typeof existingModels.defaultModelId === 'string'
      ? existingModels.defaultModelId.trim()
      : '';
  const defaultModelId =
    prevDefault && idSet.has(prevDefault)
      ? prevDefault
      : hasAnyTierMetadata
        ? byFlash[0] || byPro[0] || byFlashLite[0] || byFrontier[0] || modelIds[0]
        : idSet.has('gemini-4-hydrogen')
          ? 'gemini-4-hydrogen'
          : modelIds[0];

  let flashLite;
  let flash;
  let pro;

  if (hasAnyTierMetadata) {
    const proAndFrontier = [...byPro, ...byFrontier, ...untiered];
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

    const nonHydrogen = modelIds.filter((id) => id !== 'gemini-4-hydrogen');
    flashLite =
      prevFlashLite.length > 0
        ? prevFlashLite
        : idSet.has('gemini-4-hydrogen')
          ? ['gemini-4-hydrogen']
          : [defaultModelId];
    flash =
      prevFlash.length > 0
        ? prevFlash
        : idSet.has('gemini-4-hydrogen')
          ? ['gemini-4-hydrogen']
          : [defaultModelId];
    pro =
      prevPro.length > 0
        ? prevPro
        : nonHydrogen.length > 0
          ? nonHydrogen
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
 * Atomically writes a file with restrictive permissions (`0600` file, `0700` parent dir).
 * @param {string} targetPath
 * @param {Buffer | string} content
 * @param {number} [fileMode=0o600]
 * @param {number} [dirMode=0o700]
 */
function writeFileAtomic(targetPath, content, fileMode = 0o600, dirMode = 0o700) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { mode: fileMode });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, fileMode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Reads a file as Buffer or returns null if ENOENT.
 * @param {string} filePath
 * @returns {Buffer | null}
 */
function readFileOrNull(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * Parses a JSON object safely; returns null if invalid or not a plain object.
 * @param {Buffer | string | null} raw
 * @returns {Record<string, any> | null}
 */
function parseJsonObjectOrNull(raw) {
  if (!raw) return null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8').trim() : String(raw).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Deterministically serializes an object with sorted keys recursively for comparison.
 * @param {unknown} value
 * @returns {string}
 */
function stableJsonStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJsonStringify(value[k])}`)
    .join(',')}}`;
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
  const origRest = nonGatewaySettingsCanonical(origBytes);
  if (origRest === null) {
    return true;
  }
  return currRest !== origRest;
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
  writeFileAtomic(paths.configPath, encodedCfg, 0o600, 0o700);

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
  writeFileAtomic(paths.configPath, encodedCfg, 0o600, 0o700);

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

  return {
    configPath: paths.configPath,
    gatewayEnvPath: paths.gatewayEnvPath,
    wroteGatewayEnv,
    backupDir: paths.backupDir,
    manifestPath: paths.manifestPath,
    originalConfigBackup: paths.originalConfigBackup,
    manifest,
    createdBackup,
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
  const origBytes = readFileOrNull(paths.originalConfigBackup);
  const hasOrigBackup = origBytes !== null;
  const currBytes = readFileOrNull(paths.configPath);
  const currExists = currBytes !== null;

  let action = 'no_config_present';
  let description = 'No config.json present';

  const matchesWrittenHash = Boolean(
    currExists &&
      manifest &&
      typeof manifest.writtenConfigSha256 === 'string' &&
      manifest.writtenConfigSha256.length > 0 &&
      sha256Hex(currBytes) === manifest.writtenConfigSha256,
  );

  const hadOriginal = Boolean(hasOrigBackup && (!manifest || manifest.existedBefore));
  const userEditedOtherSettings = Boolean(
    currExists &&
      !matchesWrittenHash &&
      hasOtherSettingsChanged(currBytes, origBytes, hadOriginal),
  );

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
        writeFileAtomic(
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
      fs.unlinkSync(paths.configPath);
      action = 'removed_created_config';
      description = 'Removed config.json (did not exist before Antigravity Connect enrollment)';
    } else {
      action = 'already_absent';
      description = 'config.json already absent';
    }
  } else if (hasOrigBackup) {
    writeFileAtomic(paths.configPath, origBytes, 0o600, 0o700);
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
      writeFileAtomic(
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

  let clearedBackup = false;
  for (const p of [
    paths.manifestPath,
    paths.goMetadataPath,
    paths.originalConfigBackup,
    paths.originalGatewayEnvBackup,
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
  };
}

module.exports = {
  LOCAL_BROKER_MANAGED_API_KEY,
  LOCAL_SECRET_HEADER_NAME,
  STANDARD_OTEL_ENV_KEYS,
  MANAGED_OTEL_ENV_KEYS,
  getBackupPaths,
  posixShellQuote,
  buildOtlpEnvVars,
  renderGatewayEnv,
  writeGatewayEnv,
  removeGatewayEnv,
  defaultAntigravityModelsConfig,
  normalizeAllowedModels,
  buildModelsConfigFromAllowed,
  getBackupStatus,
  readConfiguredGatewayInfo,
  readConfiguredLocalSecret,
  isManagedByExtension,
  isConfigManagedForActiveProxy,
  syncAllowedModelsConfig,
  applyGatewayConfig,
  revertGatewayConfig,
};
