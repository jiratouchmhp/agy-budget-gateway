'use strict';

const ANTIGRAVITY_EXTENSION_ID = 'google.google-antigravity';
const RESTART_SERVER_COMMAND = 'antigravity.restartServer';
// Published Antigravity versions up to 1.14.0 do not have RESTART_SERVER_COMMAND.
const RESTART_EXTENSION_HOST_COMMAND = 'workbench.action.restartExtensionHost';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const DEFAULT_RESTART_DEBOUNCE_MS = 1500;

function isStandaloneIde(vscodeApi) {
  const env = (vscodeApi && vscodeApi.env) || {};
  const uriScheme = typeof env.uriScheme === 'string' ? env.uriScheme.trim().toLowerCase() : '';
  const appName = typeof env.appName === 'string' ? env.appName.trim() : '';
  return uriScheme === 'antigravity' || /antigravity/i.test(appName);
}

/**
 * True when Antigravity has finished starting, so its server has read its settings already. While it
 * is still starting together with us its server has not: that process takes longer to come up than
 * our synchronous write. Synchronous, so activate() can ask right where it writes the settings.
 *
 * @param {any} vscodeApi
 * @returns {boolean}
 */
function hasAntigravityFinishedStarting(vscodeApi) {
  if (isStandaloneIde(vscodeApi)) return true;
  try {
    const ext = vscodeApi.extensions.getExtension(ANTIGRAVITY_EXTENSION_ID);
    return Boolean(ext && ext.isActive);
  } catch {
    return false;
  }
}

/**
 * Detects the host IDE and Google Antigravity runtime capabilities without throwing.
 *
 * @param {any} vscodeApi
 * @returns {Promise<{
 *   hasAntigravityExtension: boolean,
 *   isAntigravityExtensionActive: boolean,
 *   hasAntigravityStarted: boolean,
 *   hasRestartCommand: boolean,
 *   isStandaloneAntigravityIde: boolean,
 *   targetLabel: string
 * }>}
 */
async function detectAntigravityRuntime(vscodeApi) {
  let hasAntigravityExtension = false;
  let isAntigravityExtensionActive = false;
  let contributedCommands = [];

  if (
    vscodeApi &&
    vscodeApi.extensions &&
    typeof vscodeApi.extensions.getExtension === 'function'
  ) {
    try {
      const ext = vscodeApi.extensions.getExtension(ANTIGRAVITY_EXTENSION_ID);
      if (ext) {
        hasAntigravityExtension = true;
        isAntigravityExtensionActive = Boolean(ext.isActive);
        const contributes = ext.packageJSON && ext.packageJSON.contributes;
        if (contributes && Array.isArray(contributes.commands)) {
          contributedCommands = contributes.commands.map((c) => c && c.command);
        }
      }
    } catch {
      // Treat inaccessible extension registry as not detected
    }
  }

  let hasRestartCommand = false;
  let hasRegisteredCommand = false;
  if (
    vscodeApi &&
    vscodeApi.commands &&
    typeof vscodeApi.commands.getCommands === 'function'
  ) {
    try {
      const commands = await vscodeApi.commands.getCommands(true);
      hasRestartCommand = Array.isArray(commands) && commands.includes(RESTART_SERVER_COMMAND);
      // VS Code lists a contributed command only once its extension has started registering them.
      hasRegisteredCommand =
        Array.isArray(commands) && contributedCommands.some((c) => commands.includes(c));
    } catch {
      hasRestartCommand = false;
    }
  }

  const isStandaloneAntigravityIde = isStandaloneIde(vscodeApi);

  let targetLabel = 'VS Code (agy CLI)';
  if (isStandaloneAntigravityIde) {
    targetLabel = 'Antigravity IDE';
  } else if (hasAntigravityExtension || hasRestartCommand) {
    targetLabel = 'Google Antigravity (VS Code)';
  }

  return {
    hasAntigravityExtension,
    isAntigravityExtensionActive,
    hasAntigravityStarted:
      isAntigravityExtensionActive ||
      hasRestartCommand ||
      hasRegisteredCommand ||
      isStandaloneAntigravityIde,
    hasRestartCommand,
    isStandaloneAntigravityIde,
    targetLabel,
  };
}

/**
 * Opens the VS Code Extensions view directly to `google.google-antigravity`,
 * falling back to extension search if `extension.open` fails.
 *
 * @param {any} vscodeApi
 * @param {{ logger?: { warn?: (...args: any[]) => void } }} [options={}]
 * @returns {Promise<boolean>}
 */
async function openInstallExtension(vscodeApi, { logger } = {}) {
  if (
    !vscodeApi ||
    !vscodeApi.commands ||
    typeof vscodeApi.commands.executeCommand !== 'function'
  ) {
    return false;
  }

  try {
    await vscodeApi.commands.executeCommand('extension.open', ANTIGRAVITY_EXTENSION_ID);
    return true;
  } catch {
    try {
      await vscodeApi.commands.executeCommand(
        'workbench.extensions.search',
        ANTIGRAVITY_EXTENSION_ID,
      );
      return true;
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(
          `Failed to open extension marketplace for ${ANTIGRAVITY_EXTENSION_ID}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return false;
    }
  }
}

const RESTART_WORDING = {
  restartServer: { action: 'Restart Antigravity', button: 'Restart Antigravity' },
  reloadWindow: { action: 'Reload the window', button: 'Reload Window' },
  restartExtensionHost: { action: 'Restart extensions', button: 'Restart Extensions' },
};

/**
 * Creates the bridge that gets the host Google Antigravity runtime to load changed settings.
 *
 * @param {{
 *   logger?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void, error?: (...args: any[]) => void },
 *   debounceMs?: number,
 *   nowFn?: () => number,
 *   beforeWindowRestart?: (info: { mode: string, reason: string }) => (() => void) | void
 * }} [options={}] `beforeWindowRestart` runs before our own extension is shut down by a restart. It
 *   may return a function that undoes it, called when the restart fails.
 */
function createAntigravityBridge({
  logger,
  debounceMs = DEFAULT_RESTART_DEBOUNCE_MS,
  nowFn = () => Date.now(),
  beforeWindowRestart = null,
} = {}) {
  const effectiveDebounceMs =
    typeof debounceMs === 'number' && Number.isFinite(debounceMs) && debounceMs >= 0
      ? debounceMs
      : DEFAULT_RESTART_DEBOUNCE_MS;
  const clock = typeof nowFn === 'function' ? nowFn : () => Date.now();

  let inFlightRestart = null;
  let lastRestartAtMs = null;

  function warn(message) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(message);
    }
  }

  async function runCommand(vscodeApi, command) {
    if (
      !vscodeApi ||
      !vscodeApi.commands ||
      typeof vscodeApi.commands.executeCommand !== 'function'
    ) {
      throw new Error('VS Code commands API unavailable');
    }
    await vscodeApi.commands.executeCommand(command);
  }

  async function restartServer(vscodeApi, base, force) {
    if (inFlightRestart) {
      const shared = await inFlightRestart;
      // That restart may have begun before the latest settings were written.
      if (!force) return shared;
    }
    if (
      !force &&
      lastRestartAtMs !== null &&
      clock() - lastRestartAtMs < effectiveDebounceMs
    ) {
      return { ...base, debounced: true };
    }

    const execute = async () => {
      try {
        await runCommand(vscodeApi, RESTART_SERVER_COMMAND);
        lastRestartAtMs = clock();
        if (logger && typeof logger.info === 'function') {
          logger.info(
            `Executed ${RESTART_SERVER_COMMAND} (mode=${base.mode}, reason=${base.reason})`,
          );
        }
        return { ...base, restarted: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warn(
          `${RESTART_SERVER_COMMAND} failed (mode=${base.mode}, reason=${base.reason}): ${message}`,
        );
        return { ...base, reloadRecommended: true, error: message };
      }
    };

    const current = execute().finally(() => {
      if (inFlightRestart === current) inFlightRestart = null;
    });
    inFlightRestart = current;
    return await current;
  }

  /** Restarts the extension host or reloads the window. Either one also shuts down our extension. */
  async function restartWindow(vscodeApi, base) {
    const command =
      base.method === 'reloadWindow' ? RELOAD_WINDOW_COMMAND : RESTART_EXTENSION_HOST_COMMAND;
    const undo =
      typeof beforeWindowRestart === 'function'
        ? beforeWindowRestart({ mode: base.mode, reason: base.reason })
        : null;
    try {
      await runCommand(vscodeApi, command);
      if (base.method === 'reloadWindow') {
        return { ...base, restarting: true };
      }
      // A restart ends this extension host, so the command returns only when it was refused
      if (typeof undo === 'function') undo();
      return { ...base, reloadRecommended: true };
    } catch (err) {
      if (typeof undo === 'function') undo();
      const message = err instanceof Error ? err.message : String(err);
      warn(`${command} failed (mode=${base.mode}, reason=${base.reason}): ${message}`);
      return { ...base, reloadRecommended: true, error: message };
    }
  }

  function promptRestart(vscodeApi, base, onAccept) {
    if (
      !vscodeApi ||
      !vscodeApi.window ||
      typeof vscodeApi.window.showInformationMessage !== 'function'
    ) {
      return;
    }
    const { action, button } = RESTART_WORDING[base.method];
    const message =
      base.mode === 'native'
        ? `${action} to go back to your own Antigravity models.`
        : `${action} to load your gateway models in Antigravity.`;
    Promise.resolve()
      .then(() => vscodeApi.window.showInformationMessage(message, button))
      .then((choice) => (choice === button ? onAccept() : undefined))
      .catch((err) => {
        warn(`Restart prompt failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  /**
   * Gets Antigravity to load the current settings: restarts it when allowed, otherwise asks.
   * Never reports a restart that did not happen.
   *
   * @param {any} vscodeApi
   * @param {{
   *   mode?: 'gateway' | 'native' | string,
   *   reason?: string,
   *   autoRestart?: boolean,
   *   promptReload?: boolean,
   *   force?: boolean,
   *   upToDate?: boolean,
   *   allowHostRestart?: boolean,
   *   allowReload?: boolean,
   *   onAccept?: (() => any) | null
   * }} [opts={}] `upToDate`: Antigravity already loaded the current settings. `allowHostRestart` and
   *   `allowReload`: restart all extensions, or reload the standalone IDE, without asking first.
   *   `onAccept`: runs instead of the plain restart when the user accepts the prompt.
   */
  async function syncRouting(
    vscodeApi,
    {
      mode = 'gateway',
      reason = 'connect',
      autoRestart = true,
      promptReload = true,
      force = false,
      upToDate = false,
      allowHostRestart = false,
      allowReload = false,
      onAccept = null,
    } = {},
  ) {
    const runtime = await detectAntigravityRuntime(vscodeApi);
    const method = runtime.hasRestartCommand
      ? 'restartServer'
      : runtime.isStandaloneAntigravityIde
        ? 'reloadWindow'
        : runtime.hasAntigravityExtension
          ? 'restartExtensionHost'
          : 'installExtension';
    const base = { restarted: false, method, mode, reason, runtime };

    if (method === 'installExtension') {
      return { ...base, extensionMissing: true };
    }
    // A server that has not started yet reads the current settings by itself.
    if (upToDate || !runtime.hasAntigravityStarted) {
      return { ...base, upToDate: true };
    }

    const restart = () =>
      method === 'restartServer'
        ? restartServer(vscodeApi, base, force)
        : restartWindow(vscodeApi, base);
    const allowed =
      method === 'restartServer'
        ? autoRestart
        : method === 'reloadWindow'
          ? allowReload
          : autoRestart && allowHostRestart;
    if (allowed) {
      return await restart();
    }

    if (promptReload) {
      promptRestart(vscodeApi, base, typeof onAccept === 'function' ? onAccept : restart);
    }
    return { ...base, reloadRecommended: true, skippedBySetting: !autoRestart };
  }

  return {
    detectRuntime: detectAntigravityRuntime,
    syncRouting,
    openInstallExtension: (vscodeApi) => openInstallExtension(vscodeApi, { logger }),
  };
}

module.exports = {
  ANTIGRAVITY_EXTENSION_ID,
  RESTART_SERVER_COMMAND,
  RESTART_EXTENSION_HOST_COMMAND,
  RELOAD_WINDOW_COMMAND,
  DEFAULT_RESTART_DEBOUNCE_MS,
  detectAntigravityRuntime,
  hasAntigravityFinishedStarting,
  openInstallExtension,
  createAntigravityBridge,
};
