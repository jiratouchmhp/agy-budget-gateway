'use strict';

/**
 * Configures Claude Code to route requests through the local loopback proxy.
 *
 * Claude Code reads `settings.json` for `apiKeyHelper` and `env`. We point it at
 * `127.0.0.1:<port>` and run a tiny command that prints the derived key plus the
 * encoded working directory, so no secret is stored inside `settings.json`.
 *
 * `client/agy-connect/claude_code.go` follows the same file format and paths.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildWindowsDerivedKeyShellCommand,
  parseJsonObjectOrNull,
  readFileOrNull,
  stableJsonStringify,
  writeFileAtomic,
} = require('./jsonFiles');
const { pruneDeadLeases } = require('./sessionLease');

const CLAUDE_CODE_SURFACE = 'claude-code';
const CLAUDE_CODE_TTL_MS = '60000';
const CLAUDE_CODE_CUSTOM_HEADER = 'X-AGY-Client-Surface: claude-code';
const KEY_FILENAME = 'claude-code.key';
const STATE_FILENAME = 'claude-code.json';

const ALL_MANAGED_TOP_KEYS = Object.freeze(['apiKeyHelper']);
const ALL_MANAGED_ENV_KEYS = Object.freeze([
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
]);

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const trimOrNull = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

function getClaudeCodeFiles(homeDir) {
  const folder = path.join(homeDir, '.config', 'antigravity');
  return {
    key: path.join(folder, KEY_FILENAME),
    state: path.join(folder, STATE_FILENAME),
  };
}

const getAbsolute = (value) =>
  typeof value === 'string' && value.length > 0 && path.isAbsolute(value) ? value : null;

function findClaudeCodeSettingsPath(homeDir, env = {}) {
  const folder = getAbsolute(env && env.CLAUDE_CONFIG_DIR) || path.join(homeDir, '.claude');
  return path.join(folder, 'settings.json');
}

/** Derived so every process with the local secret can verify it without exposing that secret. */
function deriveClaudeCodeKey(localSecret) {
  return crypto.createHmac('sha256', localSecret).update('claude-code').digest('hex');
}

/** Runs with `sh` on POSIX or `cmd.exe` on Windows. Appends base64url(cwd) for attribution. */
function getApiKeyHelperCommand(keyPath, platform, options = {}) {
  if (platform === 'win32') {
    return buildWindowsDerivedKeyShellCommand(keyPath, {
      ...options,
      surface: CLAUDE_CODE_SURFACE,
    });
  }
  const shQuoted = String(keyPath).replaceAll("'", "'\\''");
  return `sh -c 'printf "%s.%s\\n" "$(cat "$1")" "$(printf "%s" "$(pwd)" | base64 | tr "+/" "-_" | tr -d "=\\n")"' _ '${shQuoted}'`;
}

function getLegacyWindowsApiKeyHelperCommand(keyPath) {
  const psQuoted = String(keyPath).replaceAll("'", "''");
  return `powershell -NoProfile -NonInteractive -Command "$k=(Get-Content -LiteralPath '${psQuoted}' -Raw).Trim(); $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path)).TrimEnd('=').Replace('+','-').Replace('/','_'); Write-Output ($k+'.'+$b)"`;
}

/**
 * Normalizes broker `claudeCodeSettings` fail-closed (disabled unless `enabled === true`).
 * @param {unknown} raw
 */
function normalizeClaudeCodeSettings(raw) {
  if (!isObject(raw)) return null;
  return {
    enabled: raw.enabled === true,
    defaultModelId: trimOrNull(raw.defaultModelId),
    smallTaskModelId: trimOrNull(raw.smallTaskModelId),
    opusModelId: trimOrNull(raw.opusModelId),
    sonnetModelId: trimOrNull(raw.sonnetModelId),
    disableNonessentialTraffic: raw.disableNonessentialTraffic === true,
  };
}

/** Reads `settings.json`. Returns null when the file is invalid and must not be touched. */
function readSettings(bytes) {
  const json = parseJsonObjectOrNull(bytes || '{}');
  if (!json) return null;
  if (json.env !== undefined && !isObject(json.env)) return null;
  return json;
}

function clonePreviousValues(previousValues) {
  if (!isObject(previousValues)) return {};
  const out = { ...previousValues };
  if (isObject(previousValues.env)) {
    out.env = { ...previousValues.env };
  }
  if (isObject(previousValues.top)) {
    out.top = { ...previousValues.top };
  }
  return out;
}

function lookupPreviousEnvValue(previousValues, envKey) {
  if (!isObject(previousValues)) return { found: false, value: undefined };
  const dotted = `env.${envKey}`;
  if (hasOwn(previousValues, dotted)) {
    return { found: true, value: previousValues[dotted] };
  }
  if (isObject(previousValues.env) && hasOwn(previousValues.env, envKey)) {
    return { found: true, value: previousValues.env[envKey] };
  }
  if (hasOwn(previousValues, envKey)) {
    return { found: true, value: previousValues[envKey] };
  }
  return { found: false, value: undefined };
}

function deletePreviousEnvValue(previousValues, envKey) {
  if (!isObject(previousValues)) return;
  delete previousValues[`env.${envKey}`];
  delete previousValues[envKey];
  if (isObject(previousValues.env) && hasOwn(previousValues.env, envKey)) {
    const nextEnv = { ...previousValues.env };
    delete nextEnv[envKey];
    if (Object.keys(nextEnv).length === 0) {
      delete previousValues.env;
    } else {
      previousValues.env = nextEnv;
    }
  }
}

function lookupPreviousTopValue(previousValues, topKey) {
  if (!isObject(previousValues)) return { found: false, value: undefined };
  if (hasOwn(previousValues, topKey)) {
    return { found: true, value: previousValues[topKey] };
  }
  if (isObject(previousValues.top) && hasOwn(previousValues.top, topKey)) {
    return { found: true, value: previousValues.top[topKey] };
  }
  return { found: false, value: undefined };
}

function deletePreviousTopValue(previousValues, topKey) {
  if (!isObject(previousValues)) return;
  delete previousValues[topKey];
  if (isObject(previousValues.top) && hasOwn(previousValues.top, topKey)) {
    const nextTop = { ...previousValues.top };
    delete nextTop[topKey];
    if (Object.keys(nextTop).length === 0) {
      delete previousValues.top;
    } else {
      previousValues.top = nextTop;
    }
  }
}

function readState(statePath) {
  const state = parseJsonObjectOrNull(readFileOrNull(statePath));
  if (!state || typeof state.settingsPath !== 'string' || !path.isAbsolute(state.settingsPath)) {
    return null;
  }
  if (state.original !== null && typeof state.original !== 'string') return null;
  return {
    settingsPath: state.settingsPath,
    original: state.original,
    managedEnvKeys: Array.isArray(state.managedEnvKeys)
      ? state.managedEnvKeys.filter((k) => typeof k === 'string')
      : [],
    managedTopKeys: Array.isArray(state.managedTopKeys)
      ? state.managedTopKeys.filter((k) => typeof k === 'string')
      : [],
    previousValues: clonePreviousValues(state.previousValues),
  };
}

/** Resolves a symlink even when its target does not exist yet, keeping the link intact. */
function resolveWriteTarget(filePath) {
  let target = filePath;
  for (let hop = 0; hop < 16; hop += 1) {
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isSymbolicLink()) return target;
      target = path.resolve(path.dirname(target), fs.readlinkSync(target));
    } catch {
      return target;
    }
  }
  return target;
}

/** Writes through a symlink while preserving the existing file mode (default 0600). */
function writeSettings(settingsPath, content) {
  let target = settingsPath;
  let mode = 0o600;
  try {
    target = fs.realpathSync(settingsPath);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    target = resolveWriteTarget(settingsPath);
  }
  writeFileAtomic(target, content, mode, 0o700);
}

function deleteIfThere(filePath) {
  fs.rmSync(filePath, { force: true });
}

function removeIfEmpty(folder) {
  try {
    if (!fs.lstatSync(folder).isDirectory()) return;
    fs.rmdirSync(folder);
  } catch {
    // Not there, a symlink/junction, or Claude Code keeps other files in it
  }
}

const LOOPBACK_BASE_URL_RE = /^http:\/\/127\.0\.0\.1:\d+$/;

function isOurApiKeyHelper(value, keyPath) {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (value === getApiKeyHelperCommand(keyPath, 'linux')) return true;
  if (value === getLegacyWindowsApiKeyHelperCommand(keyPath)) return true;
  try {
    return value === getApiKeyHelperCommand(keyPath, 'win32');
  } catch {
    return false;
  }
}

function isLocalhostBaseUrl(value) {
  return typeof value === 'string' && LOOPBACK_BASE_URL_RE.test(value);
}

function hasOurSurfaceHeader(value) {
  return typeof value === 'string' && value.includes(CLAUDE_CODE_CUSTOM_HEADER);
}

function isNonEmptySetting(value) {
  return value !== undefined && value !== null && value !== '';
}

function hasForeignConflict(current, state, keyPath) {
  const helperIsOurs = isOurApiKeyHelper(current.apiKeyHelper, keyPath);
  if (isNonEmptySetting(current.apiKeyHelper) && !helperIsOurs) {
    return true;
  }
  const envObj = isObject(current.env) ? current.env : {};
  if (isNonEmptySetting(envObj.ANTHROPIC_BASE_URL)) {
    if (!isLocalhostBaseUrl(envObj.ANTHROPIC_BASE_URL)) {
      return true;
    }
    const managedBase = Boolean(
      state && Array.isArray(state.managedEnvKeys) && state.managedEnvKeys.includes('ANTHROPIC_BASE_URL'),
    );
    const recoveredBase = !state && helperIsOurs;
    if (!managedBase && !recoveredBase) {
      return true;
    }
  }
  if (
    isNonEmptySetting(envObj.ANTHROPIC_CUSTOM_HEADERS) &&
    !hasOurSurfaceHeader(envObj.ANTHROPIC_CUSTOM_HEADERS)
  ) {
    const prev = state
      ? lookupPreviousEnvValue(state.previousValues, 'ANTHROPIC_CUSTOM_HEADERS')
      : { found: false, value: undefined };
    const savedPrev = prev.found ? prev.value : undefined;
    if (envObj.ANTHROPIC_CUSTOM_HEADERS !== savedPrev) {
      return true;
    }
  }
  return false;
}

function stripWithoutState(current) {
  const next = { ...current };
  delete next.apiKeyHelper;
  if (isObject(current.env)) {
    const nextEnv = { ...current.env };
    const hadSurface = hasOurSurfaceHeader(nextEnv.ANTHROPIC_CUSTOM_HEADERS);
    if (isLocalhostBaseUrl(nextEnv.ANTHROPIC_BASE_URL)) {
      delete nextEnv.ANTHROPIC_BASE_URL;
    }
    if (nextEnv.CLAUDE_CODE_API_KEY_HELPER_TTL_MS === CLAUDE_CODE_TTL_MS) {
      delete nextEnv.CLAUDE_CODE_API_KEY_HELPER_TTL_MS;
    }
    if (hadSurface) {
      for (const key of ALL_MANAGED_ENV_KEYS) {
        if (key === 'ANTHROPIC_BASE_URL' && !isLocalhostBaseUrl(nextEnv[key])) continue;
        delete nextEnv[key];
      }
    }
    if (Object.keys(nextEnv).length === 0) {
      delete next.env;
    } else {
      next.env = nextEnv;
    }
  }
  return next;
}

function restoreKey(targetObj, key, lookup, origContainer) {
  const { found: hasPrev, value: prevVal } = lookup;
  const origHadNull = Boolean(origContainer && hasOwn(origContainer, key) && origContainer[key] === null);
  if (hasPrev && prevVal !== undefined && (prevVal !== null || origHadNull)) {
    if (!hasOwn(targetObj, key) || targetObj[key] !== prevVal) {
      targetObj[key] = prevVal;
      return true;
    }
    return false;
  }
  if (hasOwn(targetObj, key)) {
    delete targetObj[key];
    return true;
  }
  return false;
}

function removeEmptyDefaultFolder(homeDir, settingsPath) {
  const defaultFolder = path.join(homeDir, '.claude');
  if (path.resolve(path.dirname(settingsPath)) === path.resolve(defaultFolder)) {
    removeIfEmpty(defaultFolder);
  }
}

/**
 * Syncs Claude Code's `settings.json` with the active local proxy and admin settings.
 * When disabled, removes our managed entries and restores the original file.
 *
 * @param {{
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   port?: number,
 *   localSecret?: string,
 *   settings?: {
 *     enabled?: boolean,
 *     defaultModelId?: string | null,
 *     smallTaskModelId?: string | null,
 *     opusModelId?: string | null,
 *     sonnetModelId?: string | null,
 *     disableNonessentialTraffic?: boolean,
 *   } | null,
 * }} [input]
 * @returns {{ status: 'ready' | 'disabled' | 'skipped_invalid' | 'skipped_conflict', path: string, defaultModelId?: string | null }}
 */
function syncClaudeCodeConfig({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  port,
  localSecret,
  settings,
} = {}) {
  const files = getClaudeCodeFiles(homeDir);
  const state = readState(files.state);
  const settingsPath = state ? state.settingsPath : findClaudeCodeSettingsPath(homeDir, env);

  if (!settings || settings.enabled !== true || !port || !localSecret) {
    removeClaudeCodeConfig({ homeDir, env });
    return { status: 'disabled', path: settingsPath };
  }

  const bytes = readFileOrNull(settingsPath);
  const current = readSettings(bytes);
  if (!current) {
    return { status: 'skipped_invalid', path: settingsPath };
  }

  if (hasForeignConflict(current, state, files.key)) {
    return { status: 'skipped_conflict', path: settingsPath };
  }

  const defaultModelId = trimOrNull(settings.defaultModelId);
  const smallTaskModelId = trimOrNull(settings.smallTaskModelId);
  const opusModelId = trimOrNull(settings.opusModelId);
  const sonnetModelId = trimOrNull(settings.sonnetModelId);

  let helperCmd;
  try {
    helperCmd = getApiKeyHelperCommand(files.key, platform);
  } catch {
    return { status: 'skipped_invalid', path: settingsPath };
  }
  const desiredTop = {
    apiKeyHelper: helperCmd,
  };
  const desiredEnv = {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_API_KEY_HELPER_TTL_MS: CLAUDE_CODE_TTL_MS,
    ANTHROPIC_CUSTOM_HEADERS: CLAUDE_CODE_CUSTOM_HEADER,
  };
  if (defaultModelId) desiredEnv.ANTHROPIC_MODEL = defaultModelId;
  if (smallTaskModelId) desiredEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = smallTaskModelId;
  if (opusModelId) desiredEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = opusModelId;
  if (sonnetModelId) desiredEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = sonnetModelId;
  if (settings.disableNonessentialTraffic === true) {
    desiredEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  }

  const hadOursWithoutState = !state && isOurApiKeyHelper(current.apiKeyHelper, files.key);
  const original = state
    ? state.original
    : hadOursWithoutState
      ? (() => {
          const stripped = stripWithoutState(current);
          return Object.keys(stripped).length === 0 ? null : `${JSON.stringify(stripped, null, 2)}\n`;
        })()
      : bytes === null
        ? null
        : bytes.toString('utf8');

  const origObj = original === null ? null : readSettings(original);
  const origEnv = origObj && isObject(origObj.env) ? origObj.env : null;
  const prevManagedTop = new Set(state ? state.managedTopKeys : []);
  const prevManagedEnv = new Set(state ? state.managedEnvKeys : []);
  const nextPreviousValues = clonePreviousValues(state && state.previousValues);

  const next = { ...current };
  const nextManagedTopKeys = [];
  for (const key of ALL_MANAGED_TOP_KEYS) {
    if (hasOwn(desiredTop, key)) {
      if (!prevManagedTop.has(key) && !hadOursWithoutState && hasOwn(current, key)) {
        if (!lookupPreviousTopValue(nextPreviousValues, key).found) {
          nextPreviousValues[key] = current[key];
        }
      }
      next[key] = desiredTop[key];
      nextManagedTopKeys.push(key);
    } else if (prevManagedTop.has(key)) {
      restoreKey(next, key, lookupPreviousTopValue(nextPreviousValues, key), origObj);
      deletePreviousTopValue(nextPreviousValues, key);
    }
  }

  const currentEnv = isObject(current.env) ? current.env : {};
  const nextEnv = { ...currentEnv };
  const nextManagedEnvKeys = [];
  for (const key of ALL_MANAGED_ENV_KEYS) {
    if (hasOwn(desiredEnv, key)) {
      if (!prevManagedEnv.has(key) && !hadOursWithoutState && hasOwn(currentEnv, key)) {
        if (!lookupPreviousEnvValue(nextPreviousValues, key).found) {
          nextPreviousValues[`env.${key}`] = currentEnv[key];
        }
      }
      nextEnv[key] = desiredEnv[key];
      nextManagedEnvKeys.push(key);
    } else if (prevManagedEnv.has(key)) {
      restoreKey(nextEnv, key, lookupPreviousEnvValue(nextPreviousValues, key), origEnv);
      deletePreviousEnvValue(nextPreviousValues, key);
    }
  }
  next.env = nextEnv;

  // Write settings.json before the key and state markers so an unwritable file never marks Claude Code ready.
  if (bytes === null || stableJsonStringify(next) !== stableJsonStringify(current)) {
    writeSettings(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  const keyText = `${deriveClaudeCodeKey(localSecret)}\n`;
  const existingKey = readFileOrNull(files.key);
  if (!existingKey || existingKey.toString('utf8') !== keyText) {
    writeFileAtomic(files.key, keyText, 0o600, 0o700);
  }

  const nextState = {
    settingsPath,
    original,
    managedEnvKeys: nextManagedEnvKeys,
    managedTopKeys: nextManagedTopKeys,
    previousValues: nextPreviousValues,
  };
  const existingState = readFileOrNull(files.state);
  if (!state || !existingState || stableJsonStringify(nextState) !== stableJsonStringify(state)) {
    writeFileAtomic(files.state, `${JSON.stringify(nextState, null, 2)}\n`, 0o600, 0o700);
  }

  return { status: 'ready', path: settingsPath, defaultModelId: defaultModelId || null };
}

/**
 * Removes the derived key and our managed Claude Code settings. Restores the original
 * file byte-for-byte unless the user made unrelated edits while signed in.
 *
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, preserveIfLeaseHeld?: boolean }} [options]
 */
function removeClaudeCodeConfig({
  homeDir = os.homedir(),
  env = process.env,
  preserveIfLeaseHeld = false,
} = {}) {
  if (preserveIfLeaseHeld && pruneDeadLeases({ homeDir }).length > 0) {
    return { removed: false, skipped: true, reason: 'lease_held' };
  }

  const files = getClaudeCodeFiles(homeDir);
  deleteIfThere(files.key);
  const state = readState(files.state);

  if (!state) {
    deleteIfThere(files.state);
    const settingsPath = findClaudeCodeSettingsPath(homeDir, env);
    const bytes = readFileOrNull(settingsPath);
    const current = bytes === null ? null : readSettings(bytes);
    if (current && isOurApiKeyHelper(current.apiKeyHelper, files.key)) {
      const next = stripWithoutState(current);
      if (Object.keys(next).length === 0) {
        deleteIfThere(resolveWriteTarget(settingsPath));
        removeEmptyDefaultFolder(homeDir, settingsPath);
      } else {
        writeSettings(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
      }
      return { removed: true, skipped: false, path: settingsPath };
    }
    return { removed: false, skipped: false, path: settingsPath };
  }

  const { settingsPath, original, managedEnvKeys, managedTopKeys, previousValues } = state;
  const bytes = readFileOrNull(settingsPath);
  const current = bytes === null ? null : readSettings(bytes);
  let removed = false;

  if (current) {
    const origObj = original === null ? null : readSettings(original);
    const origEnv = origObj && isObject(origObj.env) ? origObj.env : null;
    const hadEnvOriginally = Boolean(origObj && hasOwn(origObj, 'env'));
    const helperIsOurs = isOurApiKeyHelper(current.apiKeyHelper, files.key);
    const currentEnv = isObject(current.env) ? current.env : null;
    const baseUrlIsOurs = Boolean(currentEnv && isLocalhostBaseUrl(currentEnv.ANTHROPIC_BASE_URL));
    const surfaceIsOurs = Boolean(currentEnv && hasOurSurfaceHeader(currentEnv.ANTHROPIC_CUSTOM_HEADERS));
    const stillOurs =
      helperIsOurs || (current.apiKeyHelper === undefined && (baseUrlIsOurs || surfaceIsOurs));

    const next = { ...current };
    let changed = false;

    for (const key of managedTopKeys) {
      if (key === 'apiKeyHelper' && !helperIsOurs) continue;
      if (key !== 'apiKeyHelper' && !stillOurs) continue;
      if (restoreKey(next, key, lookupPreviousTopValue(previousValues, key), origObj)) changed = true;
    }

    if (currentEnv) {
      const nextEnv = { ...currentEnv };
      for (const key of managedEnvKeys) {
        if (key === 'ANTHROPIC_BASE_URL' && !(baseUrlIsOurs && stillOurs)) continue;
        if (key === 'ANTHROPIC_CUSTOM_HEADERS' && !surfaceIsOurs) continue;
        if (key !== 'ANTHROPIC_BASE_URL' && key !== 'ANTHROPIC_CUSTOM_HEADERS' && !stillOurs) {
          continue;
        }
        if (restoreKey(nextEnv, key, lookupPreviousEnvValue(previousValues, key), origEnv)) changed = true;
      }
      if (Object.keys(nextEnv).length === 0 && !hadEnvOriginally) {
        delete next.env;
        changed = true;
      } else {
        next.env = nextEnv;
      }
    }

    if (changed) {
      removed = true;
      if (typeof original === 'string') {
        if (origObj && stableJsonStringify(next) === stableJsonStringify(origObj)) {
          writeSettings(settingsPath, original);
        } else {
          writeSettings(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
        }
      } else if (Object.keys(next).length === 0) {
        deleteIfThere(resolveWriteTarget(settingsPath));
        removeEmptyDefaultFolder(homeDir, settingsPath);
      } else {
        writeSettings(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
      }
    }
  }

  deleteIfThere(files.state);
  return { removed, skipped: false, path: settingsPath };
}

/**
 * Read-only status check for the sidebar and tests. Never returns key bytes.
 *
 * @param {{ homeDir?: string, env?: Record<string, string | undefined> }} [options]
 */
function inspectClaudeCodeConfig({ homeDir = os.homedir(), env = process.env } = {}) {
  const files = getClaudeCodeFiles(homeDir);
  const state = readState(files.state);
  const settingsPath = state ? state.settingsPath : findClaudeCodeSettingsPath(homeDir, env);
  const hasKey = fs.existsSync(files.key);
  const hasState = Boolean(state);
  const bytes = readFileOrNull(settingsPath);

  if (bytes === null) {
    return {
      status: 'disabled',
      path: settingsPath,
      hasKey,
      hasState,
      configured: false,
      defaultModelId: null,
    };
  }

  const current = readSettings(bytes);
  if (!current) {
    return {
      status: 'skipped_invalid',
      path: settingsPath,
      hasKey,
      hasState,
      configured: false,
      defaultModelId: null,
    };
  }

  if (hasForeignConflict(current, state, files.key)) {
    return {
      status: 'skipped_conflict',
      path: settingsPath,
      hasKey,
      hasState,
      configured: false,
      defaultModelId: null,
    };
  }

  const hasHelper = isOurApiKeyHelper(current.apiKeyHelper, files.key);
  const envObj = isObject(current.env) ? current.env : {};
  const configured = hasKey && hasState && hasHelper;
  return {
    status: configured ? 'ready' : 'disabled',
    path: settingsPath,
    hasKey,
    hasState,
    configured,
    defaultModelId: configured ? trimOrNull(envObj.ANTHROPIC_MODEL) : null,
  };
}

module.exports = {
  ALL_MANAGED_ENV_KEYS,
  ALL_MANAGED_TOP_KEYS,
  CLAUDE_CODE_CUSTOM_HEADER,
  CLAUDE_CODE_SURFACE,
  CLAUDE_CODE_TTL_MS,
  deriveClaudeCodeKey,
  findClaudeCodeSettingsPath,
  getApiKeyHelperCommand,
  getClaudeCodeFiles,
  inspectClaudeCodeConfig,
  normalizeClaudeCodeSettings,
  removeClaudeCodeConfig,
  syncClaudeCodeConfig,
};
