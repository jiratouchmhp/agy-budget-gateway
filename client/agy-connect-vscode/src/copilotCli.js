'use strict';

/**
 * Offers the Gateway's models to the GitHub Copilot CLI.
 *
 * The CLI reads extra models from `providers.json`. We add one provider that points to the local proxy.
 * Before every request the CLI runs a command that prints the key, so there is no key in that file.
 * The key opens the proxy on this computer only, and there only the chat.
 *
 * `client/agy-connect/copilot_cli.go` does the same with the same files.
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

const COPILOT_CLI_SURFACE = 'copilot-cli';
const PROVIDER_NAME = 'company-gateway';
const SURFACE_HEADER = 'X-AGY-Client-Surface';

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function getFiles(homeDir) {
  const folder = path.join(homeDir, '.config', 'antigravity');
  return { key: path.join(folder, 'copilot-cli.key'), state: path.join(folder, 'copilot-cli.json') };
}

const getAbsolute = (value) => (value && path.isAbsolute(value) ? value : null);

function getCopilotFolder(homeDir, env) {
  return getAbsolute(env.COPILOT_HOME) || path.join(homeDir, '.copilot');
}

function findProvidersPath(homeDir, env) {
  return (
    getAbsolute(env.COPILOT_PROVIDERS_CONFIG) ||
    path.join(getCopilotFolder(homeDir, env), 'providers.json')
  );
}

/** Derived, so that every process with the local secret knows it, but nobody can get that secret from it. */
function deriveCopilotCliKey(localSecret) {
  return crypto.createHmac('sha256', localSecret).update('copilot-cli').digest('hex');
}

/** The CLI runs this with `sh`, or with `cmd.exe` on Windows. Appends base64url(cwd) for attribution. */
function getKeyCommand(keyPath, platform, options = {}) {
  if (platform === 'win32') {
    return buildWindowsDerivedKeyShellCommand(keyPath, {
      ...options,
      surface: COPILOT_CLI_SURFACE,
    });
  }
  const shQuoted = String(keyPath).replaceAll("'", "'\\''");
  return `sh -c 'printf "%s.%s\\n" "$(cat "$1")" "$(printf "%s" "$(pwd)" | base64 | tr "+/" "-_" | tr -d "=\\n")"' _ '${shQuoted}'`;
}

function buildEntry({ homeDir, port, models, platform }) {
  return {
    provider: {
      name: PROVIDER_NAME,
      type: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyCommand: getKeyCommand(getFiles(homeDir).key, platform),
      headers: { [SURFACE_HEADER]: COPILOT_CLI_SURFACE },
    },
    models: models.map((model) => ({
      id: model.id,
      ...(typeof model.id === 'string' && /^claude-opus-5[.-]6/i.test(model.id)
        ? { modelId: 'claude-opus-5.5' }
        : {}),
      name: model.name,
      provider: PROVIDER_NAME,
      maxPromptTokens: model.maxInputTokens,
      // `maxOutputTokens` stays out. The CLI would ask for that much every time, and the Gateway would
      // hold the money for all of it.
      maxContextWindowTokens: model.maxInputTokens + model.maxOutputTokens,
      capabilities: {
        supports: {
          vision: model.supportsImages,
          toolCalls: true,
          ...(model.effortLevels.length > 1 ? { reasoning_effort: model.effortLevels } : {}),
        },
      },
    })),
  };
}

/** Reads the user's file. Returns null when we must not touch it. */
function readProviders(bytes) {
  const json = parseJsonObjectOrNull(bytes || '{}');
  const isList = (value) => value === undefined || value === null || Array.isArray(value);
  if (!json || !isList(json.providers) || !isList(json.models)) return null;
  return { ...json, providers: json.providers || [], models: json.models || [] };
}

const hasOurName = (provider) => isObject(provider) && provider.name === PROVIDER_NAME;
const isOurs = (provider) =>
  hasOurName(provider) && isObject(provider.headers) && provider.headers[SURFACE_HEADER] === COPILOT_CLI_SURFACE;

function withoutOurs(json) {
  const hasForeign = json.providers.some((provider) => hasOurName(provider) && !isOurs(provider));
  return {
    ...json,
    providers: json.providers.filter((provider) => !isOurs(provider)),
    // Never drop models of a provider the user replaced with their own under the same name.
    models: hasForeign
      ? json.models
      : json.models.filter((model) => !isObject(model) || model.provider !== PROVIDER_NAME),
  };
}

function textOrNull(rest) {
  const empty = rest.providers.length === 0 && rest.models.length === 0 && Object.keys(rest).length === 2;
  return empty ? null : `${JSON.stringify(rest, null, 2)}\n`;
}

function readState(statePath) {
  const state = parseJsonObjectOrNull(readFileOrNull(statePath));
  if (!state || typeof state.providersPath !== 'string' || !path.isAbsolute(state.providersPath)) {
    return null;
  }
  if (state.original !== null && typeof state.original !== 'string') return null;
  return state;
}

/** Resolves a link even when its target does not exist yet, so the link itself stays intact. */
function resolveWriteTarget(providersPath) {
  let target = providersPath;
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

/** Writes through a link, so that people who keep their settings in another folder keep the link. */
function writeProviders(providersPath, content) {
  let target = providersPath;
  let mode = 0o600;
  try {
    target = fs.realpathSync(providersPath);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    target = resolveWriteTarget(providersPath);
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
    // Not there, a symlink/junction, or Copilot keeps other files in it
  }
}

/**
 * Adds our models or brings them up to date. Without models it takes our entry out.
 *
 * @param {{
 *   homeDir?: string,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   port: number,
 *   localSecret: string,
 *   models: { id: string, name: string, maxInputTokens: number, maxOutputTokens: number, supportsImages: boolean, supportsTools: boolean, effortLevels: string[] }[],
 * }} input
 * @returns {'ready' | 'none' | 'unreadable' | 'name_taken'}
 */
function addToCopilotCli({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  port,
  localSecret,
  models,
}) {
  const usable = models.filter((model) => model.supportsTools);
  if (usable.length === 0) {
    removeFromCopilotCli({ homeDir });
    return 'none';
  }

  const files = getFiles(homeDir);
  const state = readState(files.state);
  const providersPath = state ? state.providersPath : findProvidersPath(homeDir, env);
  const bytes = readFileOrNull(providersPath);
  const current = readProviders(bytes);
  if (!current) return 'unreadable';
  const rest = withoutOurs(current);
  if (rest.providers.some(hasOurName)) return 'name_taken';
  const hadOurs =
    current.providers.some(isOurs) ||
    current.models.some((model) => isObject(model) && model.provider === PROVIDER_NAME);

  let entry;
  try {
    entry = buildEntry({ homeDir, port, models: usable, platform });
  } catch {
    return 'unreadable';
  }
  const next = {
    ...rest,
    providers: [...rest.providers, entry.provider],
    models: [...rest.models, ...entry.models],
  };
  // Write providers.json before the key and state markers so an unwritable file never marks the CLI ready.
  if (stableJsonStringify(next) !== stableJsonStringify(current)) {
    writeProviders(providersPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  const key = `${deriveCopilotCliKey(localSecret)}\n`;
  if (String(readFileOrNull(files.key)) !== key) writeFileAtomic(files.key, key);

  if (!state) {
    // If the state file was deleted while our entry was still there, recreate it so sign-out cleans up.
    const original = hadOurs ? textOrNull(rest) : bytes === null ? null : bytes.toString('utf8');
    writeFileAtomic(files.state, `${JSON.stringify({ providersPath, original })}\n`);
  }
  return 'ready';
}

/**
 * Takes our entry and the key away. The user's file is byte for byte as before, unless the user
 * changed it in the meantime. Those changes stay.
 *
 * @param {{ homeDir?: string }} [options]
 */
function removeFromCopilotCli({ homeDir = os.homedir(), env = process.env } = {}) {
  const files = getFiles(homeDir);
  deleteIfThere(files.key);
  const state = readState(files.state);
  if (!state) {
    // Fallback strip when copilot-cli.json is missing or corrupt so our provider does not stay behind.
    const fallbackPath = findProvidersPath(homeDir, env);
    const bytes = readFileOrNull(fallbackPath);
    const current = bytes === null ? null : readProviders(bytes);
    if (current) {
      const rest = withoutOurs(current);
      const hasForeign = current.providers.some((provider) => hasOurName(provider) && !isOurs(provider));
      const hadOurs =
        current.providers.some(isOurs) ||
        (!hasForeign && current.models.some((model) => isObject(model) && model.provider === PROVIDER_NAME));
      if (hadOurs) {
        const nextText = textOrNull(rest);
        if (nextText === null) {
          deleteIfThere(resolveWriteTarget(fallbackPath));
          const defaultFolder = path.join(homeDir, '.copilot');
          if (path.resolve(path.dirname(fallbackPath)) === path.resolve(defaultFolder)) {
            removeIfEmpty(defaultFolder);
          }
        } else {
          writeProviders(fallbackPath, nextText);
        }
      }
    }
    deleteIfThere(files.state);
    return;
  }

  const { providersPath, original } = state;
  const bytes = readFileOrNull(providersPath);
  const current = bytes === null ? null : readProviders(bytes);
  if (current) {
    const rest = withoutOurs(current);
    const hasForeign = current.providers.some((provider) => hasOurName(provider) && !isOurs(provider));
    const hadOurs =
      current.providers.some(isOurs) ||
      (!hasForeign && current.models.some((model) => isObject(model) && model.provider === PROVIDER_NAME));
    if (hadOurs) {
      const before = readProviders(original);
      if (!before || stableJsonStringify(rest) !== stableJsonStringify(before)) {
        writeProviders(providersPath, `${JSON.stringify(rest, null, 2)}\n`);
      } else if (typeof original === 'string') {
        writeProviders(providersPath, original);
      } else {
        deleteIfThere(resolveWriteTarget(providersPath));
        const defaultFolder = path.join(homeDir, '.copilot');
        if (path.resolve(path.dirname(providersPath)) === path.resolve(defaultFolder)) {
          removeIfEmpty(defaultFolder);
        }
      }
    }
  }
  deleteIfThere(files.state);
}

/** True when the CLI has our models, no matter which window or program put them there. */
function isInCopilotCli({ homeDir = os.homedir() } = {}) {
  const files = getFiles(homeDir);
  return fs.existsSync(files.key) && fs.existsSync(files.state);
}

/**
 * The command that starts the CLI with one of our models. Without `--model` the CLI would use the
 * last chosen model, or none at all for people without a GitHub account.
 */
function getCopilotCliCommand({
  homeDir = os.homedir(),
  env = process.env,
  models,
  defaultModelId = null,
}) {
  const settings = parseJsonObjectOrNull(
    readFileOrNull(path.join(getCopilotFolder(homeDir, env), 'settings.json')),
  );
  const ids = models.filter((model) => model.supportsTools).map((model) => `${PROVIDER_NAME}/${model.id}`);
  if (settings && ids.includes(settings.model)) return 'copilot';
  const preferred =
    typeof defaultModelId === 'string' && defaultModelId.trim()
      ? `${PROVIDER_NAME}/${defaultModelId.trim()}`
      : null;
  if (preferred && ids.includes(preferred) && /^[\w./:@-]+$/.test(preferred)) {
    return `copilot --model ${preferred}`;
  }
  // The ID comes from the Gateway and ends up in a shell
  const first = ids.find((id) => /^[\w./:@-]+$/.test(id));
  return first ? `copilot --model ${first}` : 'copilot';
}

module.exports = {
  COPILOT_CLI_SURFACE,
  addToCopilotCli,
  deriveCopilotCliKey,
  getCopilotCliCommand,
  isInCopilotCli,
  removeFromCopilotCli,
};
