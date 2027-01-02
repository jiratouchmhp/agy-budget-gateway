'use strict';

const os = require('node:os');
const { removeClaudeCodeConfig } = require('./claudeCode');
const { removeCodexConfig } = require('./codexCli');
const { removeFromCopilotCli } = require('./copilotCli');
const { getBackupPaths, isManagedByExtension, revertGatewayConfig } = require('./configBackup');
const { readFileOrNull } = require('./jsonFiles');
const { clearAllSessionLeases } = require('./sessionLease');

/**
 * Safely reverts AI Enterprise Gateway configuration when VS Code / Antigravity uninstalls
 * the `antigravity-gateway.agy-connect` extension (`vscode:uninstall` lifecycle hook).
 *
 * - Runs with zero external dependencies and no VS Code API dependency.
 * - Always clears any stale VS Code session leases under `~/.config/antigravity/vscode-leases`.
 * - Only reverts when `agy-connect-vscode` actively managed `~/.gemini/config/config.json`
 *   (so uninstalling an unused extension or one alongside a standalone Go `agy-connect` CLI
 *   never clobbers unrelated user configs).
 * - Never throws uncaught exceptions so IDE extension uninstallation always completes cleanly.
 *
 * @param {{ homeDir?: string, logger?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void } }} [options={}]
 * @returns {{ reverted: boolean, skipped: boolean, action?: string, description?: string, reason?: string, error?: string, clearedLeases?: number, removedGatewayEnv?: boolean, restoredGatewayEnv?: boolean }}
 */
function runUninstallHook({ homeDir = os.homedir(), logger = console } = {}) {
  try {
    const leaseCleanup = clearAllSessionLeases({ homeDir });
    const clearedLeases =
      leaseCleanup && typeof leaseCleanup.clearedCount === 'number'
        ? leaseCleanup.clearedCount
        : 0;

    if (!isManagedByExtension({ homeDir })) {
      const backupPaths = getBackupPaths(homeDir);
      const goOwned =
        readFileOrNull(backupPaths.manifestPath) === null &&
        readFileOrNull(backupPaths.goMetadataPath) !== null;
      if (!goOwned) {
        try {
          removeClaudeCodeConfig({ homeDir });
        } catch (claudeErr) {
          if (logger && typeof logger.warn === 'function') {
            logger.warn(
              `[agy-connect] Uninstall cleanup could not remove Claude Code config: ${claudeErr instanceof Error ? claudeErr.message : String(claudeErr)}`,
            );
          }
        }
        try {
          removeCodexConfig({ homeDir });
        } catch (codexErr) {
          if (logger && typeof logger.warn === 'function') {
            logger.warn(
              `[agy-connect] Uninstall cleanup could not remove Codex config: ${codexErr instanceof Error ? codexErr.message : String(codexErr)}`,
            );
          }
        }
        try {
          removeFromCopilotCli({ homeDir });
        } catch (copilotErr) {
          if (logger && typeof logger.warn === 'function') {
            logger.warn(
              `[agy-connect] Uninstall cleanup could not remove Copilot CLI config: ${copilotErr instanceof Error ? copilotErr.message : String(copilotErr)}`,
            );
          }
        }
      }
      if (clearedLeases > 0 && logger && typeof logger.info === 'function') {
        logger.info(
          `[agy-connect] Uninstall cleanup cleared ${clearedLeases} stale session lease(s); config already native or unmanaged.`,
        );
      }
      return {
        reverted: false,
        skipped: true,
        reason: 'not_managed_by_extension',
        clearedLeases,
      };
    }

    const result = revertGatewayConfig({ homeDir });
    if (!result.claudeCodeWarning) {
      try {
        removeClaudeCodeConfig({ homeDir });
      } catch (claudeErr) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(
            `[agy-connect] Uninstall cleanup could not remove Claude Code config: ${claudeErr instanceof Error ? claudeErr.message : String(claudeErr)}`,
          );
        }
      }
    }
    if (!result.codexWarning) {
      try {
        removeCodexConfig({ homeDir });
      } catch (codexErr) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(
            `[agy-connect] Uninstall cleanup could not remove Codex config: ${codexErr instanceof Error ? codexErr.message : String(codexErr)}`,
          );
        }
      }
    }
    if (!result.copilotCliWarning) {
      try {
        removeFromCopilotCli({ homeDir });
      } catch (copilotErr) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(
            `[agy-connect] Uninstall cleanup could not remove Copilot CLI config: ${copilotErr instanceof Error ? copilotErr.message : String(copilotErr)}`,
          );
        }
      }
    }
    if (logger && typeof logger.info === 'function') {
      let envNote = '';
      if (result.restoredGatewayEnv) {
        envNote = ' (restored original ~/.config/antigravity/gateway.env)';
      } else if (result.removedGatewayEnv) {
        envNote = ' (removed ~/.config/antigravity/gateway.env)';
      }
      const leaseNote =
        clearedLeases > 0 ? ` (cleared ${clearedLeases} session lease(s))` : '';
      logger.info(
        `[agy-connect] Uninstall cleanup complete: ${result.description}${envNote}${leaseNote}`,
      );
    }
    return {
      reverted: true,
      skipped: false,
      action: result.action,
      description: result.description,
      configPath: result.configPath,
      gatewayEnvPath: result.gatewayEnvPath,
      removedGatewayEnv: Boolean(result.removedGatewayEnv),
      restoredGatewayEnv: Boolean(result.restoredGatewayEnv),
      clearedBackup: result.clearedBackup,
      clearedLeases,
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
