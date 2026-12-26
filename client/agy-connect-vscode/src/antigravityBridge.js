'use strict';

const ANTIGRAVITY_EXTENSION_ID = 'google.google-antigravity';
const RESTART_SERVER_COMMAND = 'antigravity.restartServer';
const DEFAULT_RESTART_DEBOUNCE_MS = 1500;

/**
 * Detects the host IDE and Google Antigravity runtime capabilities without throwing.
 *
 * @param {any} vscodeApi
 * @returns {Promise<{
 *   hasAntigravityExtension: boolean,
 *   isAntigravityExtensionActive: boolean,
 *   hasRestartCommand: boolean,
 *   isStandaloneAntigravityIde: boolean,
 *   targetLabel: string
 * }>}
 */
async function detectAntigravityRuntime(vscodeApi) {
  let hasAntigravityExtension = false;
  let isAntigravityExtensionActive = false;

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
      }
    } catch {
      // Treat inaccessible extension registry as not detected
    }
  }

  let hasRestartCommand = false;
  if (
    vscodeApi &&
    vscodeApi.commands &&
    typeof vscodeApi.commands.getCommands === 'function'
  ) {
    try {
      const commands = await vscodeApi.commands.getCommands(true);
      hasRestartCommand = Array.isArray(commands) && commands.includes(RESTART_SERVER_COMMAND);
    } catch {
      hasRestartCommand = false;
    }
  }

  const uriScheme =
    vscodeApi && vscodeApi.env && typeof vscodeApi.env.uriScheme === 'string'
      ? vscodeApi.env.uriScheme.trim().toLowerCase()
      : '';
  const appName =
    vscodeApi && vscodeApi.env && typeof vscodeApi.env.appName === 'string'
      ? vscodeApi.env.appName.trim()
      : '';

  const isStandaloneAntigravityIde =
    uriScheme === 'antigravity' || /antigravity/i.test(appName);

  let targetLabel = 'VS Code (agy CLI)';
  if (isStandaloneAntigravityIde) {
    targetLabel = 'Antigravity IDE';
  } else if (hasAntigravityExtension || hasRestartCommand) {
    targetLabel = 'Google Antigravity (VS Code)';
  }

  return {
    hasAntigravityExtension,
    isAntigravityExtensionActive,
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

/**
 * Creates a single-flight, debounced bridge to synchronize routing changes between
 * `antigravity-gateway.agy-connect` and the host Google Antigravity runtime.
 *
 * @param {{
 *   logger?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void, error?: (...args: any[]) => void },
 *   debounceMs?: number,
 *   nowFn?: () => number
 * }} [options={}]
 */
function createAntigravityBridge({
  logger,
  debounceMs = DEFAULT_RESTART_DEBOUNCE_MS,
  nowFn = () => Date.now(),
} = {}) {
  const effectiveDebounceMs =
    typeof debounceMs === 'number' && Number.isFinite(debounceMs) && debounceMs >= 0
      ? debounceMs
      : DEFAULT_RESTART_DEBOUNCE_MS;
  const clock = typeof nowFn === 'function' ? nowFn : () => Date.now();

  let inFlightRestart = null;
  let lastRestartAtMs = null;

  /**
   * Synchronizes host Antigravity routing by restarting `agy --hub` via
   * `antigravity.restartServer`, recommending window reload in standalone Antigravity IDE,
   * or reporting that `google.google-antigravity` is not installed.
   *
   * @param {any} vscodeApi
   * @param {{
   *   mode?: 'gateway' | 'native' | string,
   *   reason?: string,
   *   autoRestart?: boolean,
   *   promptReload?: boolean,
   *   force?: boolean
   * }} [opts={}]
   */
  async function syncRouting(
    vscodeApi,
    {
      mode = 'gateway',
      reason = 'connect',
      autoRestart = true,
      promptReload = true,
      force = false,
    } = {},
  ) {
    const runtime = await detectAntigravityRuntime(vscodeApi);

    if (runtime.hasRestartCommand) {
      if (!autoRestart) {
        return {
          restarted: false,
          skippedBySetting: true,
          method: 'restartServer',
          mode,
          reason,
          runtime,
        };
      }

      if (inFlightRestart) {
        return await inFlightRestart;
      }

      const nowMs = clock();
      if (
        !force &&
        lastRestartAtMs !== null &&
        nowMs - lastRestartAtMs < effectiveDebounceMs
      ) {
        return {
          restarted: false,
          debounced: true,
          method: 'restartServer',
          mode,
          reason,
          runtime,
        };
      }

      const executeRestart = async () => {
        try {
          if (
            !vscodeApi ||
            !vscodeApi.commands ||
            typeof vscodeApi.commands.executeCommand !== 'function'
          ) {
            return {
              restarted: false,
              error: 'VS Code commands API unavailable',
              method: 'restartServer',
              mode,
              reason,
              runtime,
            };
          }
          await vscodeApi.commands.executeCommand(RESTART_SERVER_COMMAND);
          lastRestartAtMs = clock();
          if (logger && typeof logger.info === 'function') {
            logger.info(
              `Executed ${RESTART_SERVER_COMMAND} (mode=${mode}, reason=${reason})`,
            );
          }
          return {
            restarted: true,
            method: 'restartServer',
            mode,
            reason,
            runtime,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (logger && typeof logger.warn === 'function') {
            logger.warn(
              `${RESTART_SERVER_COMMAND} failed (mode=${mode}, reason=${reason}): ${message}`,
            );
          }
          return {
            restarted: false,
            error: message,
            method: 'restartServer',
            mode,
            reason,
            runtime,
          };
        }
      };

      inFlightRestart = executeRestart().finally(() => {
        inFlightRestart = null;
      });
      return await inFlightRestart;
    }

    if (runtime.isStandaloneAntigravityIde) {
      if (
        promptReload &&
        vscodeApi &&
        vscodeApi.window &&
        typeof vscodeApi.window.showInformationMessage === 'function'
      ) {
        const message =
          mode === 'native'
            ? 'Antigravity Connect disconnected. Reload Window to restore native default models.'
            : 'Antigravity Enterprise Gateway is configured. Reload Window to apply gateway model routing.';
        try {
          const promptPromise = vscodeApi.window.showInformationMessage(
            message,
            'Reload Window',
          );
          if (promptPromise && typeof promptPromise.then === 'function') {
            promptPromise
              .then((choice) => {
                if (
                  choice === 'Reload Window' &&
                  vscodeApi.commands &&
                  typeof vscodeApi.commands.executeCommand === 'function'
                ) {
                  return Promise.resolve(
                    vscodeApi.commands.executeCommand('workbench.action.reloadWindow'),
                  ).catch((err) => {
                    if (logger && typeof logger.warn === 'function') {
                      logger.warn(
                        `Failed to reload Antigravity IDE window: ${err instanceof Error ? err.message : String(err)}`,
                      );
                    }
                  });
                }
                return undefined;
              })
              .catch((err) => {
                if (logger && typeof logger.warn === 'function') {
                  logger.warn(
                    `Reload Window prompt failed: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              });
          }
        } catch (err) {
          if (logger && typeof logger.warn === 'function') {
            logger.warn(
              `Failed to show Reload Window prompt: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      return {
        restarted: false,
        reloadRecommended: true,
        method: 'reloadWindow',
        mode,
        reason,
        runtime,
      };
    }

    return {
      restarted: false,
      extensionMissing: !runtime.hasAntigravityExtension,
      method: 'installExtension',
      mode,
      reason,
      runtime,
    };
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
  DEFAULT_RESTART_DEBOUNCE_MS,
  detectAntigravityRuntime,
  openInstallExtension,
  createAntigravityBridge,
};
