'use strict';

const os = require('node:os');
const { isManagedByExtension, revertGatewayConfig } = require('./configBackup');

/**
 * Safely reverts Antigravity gateway configuration when VS Code / Antigravity uninstalls
 * the `gov-agy.agy-connect` extension (`vscode:uninstall` lifecycle hook).
 *
 * - Runs with zero external dependencies and no VS Code API dependency.
 * - Only reverts when `agy-connect-vscode` actively managed `~/.gemini/config/config.json`
 *   (so uninstalling an unused extension or one alongside a standalone Go `agy-connect` CLI
 *   never clobbers unrelated user configs).
 * - Never throws uncaught exceptions so IDE extension uninstallation always completes cleanly.
 *
 * @param {{ homeDir?: string, logger?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void } }} [options={}]
 * @returns {{ reverted: boolean, skipped: boolean, action?: string, description?: string, reason?: string, error?: string }}
 */
function runUninstallHook({ homeDir = os.homedir(), logger = console } = {}) {
  try {
    if (!isManagedByExtension({ homeDir })) {
      return {
        reverted: false,
        skipped: true,
        reason: 'not_managed_by_extension',
      };
    }

    const result = revertGatewayConfig({ homeDir });
    if (logger && typeof logger.info === 'function') {
      const envNote = result.removedGatewayEnv ? ' (removed ~/.config/antigravity/gateway.env)' : '';
      logger.info(`[agy-connect] Uninstall cleanup complete: ${result.description}${envNote}`);
    }
    return {
      reverted: true,
      skipped: false,
      action: result.action,
      description: result.description,
      configPath: result.configPath,
      gatewayEnvPath: result.gatewayEnvPath,
      removedGatewayEnv: Boolean(result.removedGatewayEnv),
      clearedBackup: result.clearedBackup,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[agy-connect] Uninstall cleanup skipped due to error: ${message}`);
    }
    return {
      reverted: false,
      skipped: false,
      error: message,
    };
  }
}

if (require.main === module) {
  runUninstallHook();
}

module.exports = {
  runUninstallHook,
};
