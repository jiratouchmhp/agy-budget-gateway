'use strict';

const http = require('node:http');
const os = require('node:os');
const vscode = require('vscode');
const {
  createDpopProof,
  generateDeviceKeypair,
  generateLocalSecret,
} = require('./dpopCrypto');
const {
  ENROLL_CODE_RE,
  isTrustedHost,
  parseEnrollUri,
  validateEndpointUrl,
} = require('./uriValidator');
const {
  applyGatewayConfig,
  getBackupStatus,
  readConfiguredLocalSecret,
  revertGatewayConfig,
} = require('./configBackup');
const {
  DEFAULT_PORT,
  createLoopbackProxy,
  postJsonBuiltin,
} = require('./loopbackProxy');

const EXTENSION_VERSION = '1.0.0';
const CREDENTIALS_SECRET_KEY = 'agyConnect.credentials.v1';
const LOCAL_SECRET_KEY = 'agyConnect.localSecret.v1';

const BROKER_DOMAIN_404_CODES = new Set([
  'DEVICE_NOT_FOUND',
  'USER_NOT_FOUND',
  'ENROLLMENT_NOT_FOUND',
  'TEAM_NOT_FOUND',
]);

let activeProxy = null;
let statusBarItem = null;
let externalDaemonHealthy = false;

function normalizePlatform(platform) {
  if (platform === 'win32') return 'windows';
  return platform || 'unknown';
}

function normalizeArch(arch) {
  if (arch === 'x64') return 'amd64';
  return arch || 'unknown';
}

/**
 * Returns ONLY the exact durable credential fields permitted in VS Code SecretStorage
 * (strictly excluding short-lived `accessToken`).
 * @param {Record<string, any>} raw
 */
function sanitizePersistedCredentials(raw) {
  return {
    deviceId: String(raw.deviceId || ''),
    privateJwk: raw.privateJwk,
    publicJwk: raw.publicJwk,
    refreshToken: String(raw.refreshToken || ''),
    brokerUrl: String(raw.brokerUrl || '').trim().replace(/\/+$/, ''),
    gatewayUrl: String(raw.gatewayUrl || '').trim().replace(/\/+$/, ''),
    userEmail: String(raw.userEmail || ''),
    teamName: String(raw.teamName || ''),
    cohortExpiresAt: raw.cohortExpiresAt || null,
  };
}

function getExtensionConfig() {
  const cfg = vscode.workspace.getConfiguration('agyConnect');
  const trustedBrokerHosts = cfg.get('trustedBrokerHosts', []);
  const defaultBrokerUrl = String(cfg.get('defaultBrokerUrl', '') || '').trim();
  const defaultGatewayUrl = String(cfg.get('defaultGatewayUrl', '') || '').trim();
  const rawPort = Number(cfg.get('localPort', DEFAULT_PORT));
  const localPort =
    Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;

  return {
    trustedBrokerHosts: Array.isArray(trustedBrokerHosts) ? trustedBrokerHosts : [],
    defaultBrokerUrl,
    defaultGatewayUrl,
    localPort,
  };
}

/**
 * Probes `http://127.0.0.1:<port>/healthz` (and `/_agy_connect/health` for standalone Go
 * `agy-connect` daemon) to detect if a loopback proxy is already healthy.
 * @param {number} port
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<{ healthy: boolean, endpoint: string | null, data: any }>}
 */
async function probeLocalHealth(port, timeoutMs = 1500) {
  for (const healthPath of ['/healthz', '/_agy_connect/health']) {
    const result = await new Promise((resolve) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: healthPath,
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (res.statusCode !== 200) {
              resolve(null);
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (parsed && (parsed.ok === true || parsed.status === 'ok')) {
                resolve({ healthy: true, endpoint: healthPath, data: parsed });
                return;
              }
            } catch {
              // Ignore non-JSON response
            }
            resolve(null);
          });
        },
      );
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => resolve(null));
      req.end();
    });
    if (result && result.healthy) {
      return result;
    }
  }
  return { healthy: false, endpoint: null, data: null };
}

/**
 * Calls the broker bootstrap enrollment endpoint with a freshly generated ES256 DPoP proof.
 * Uses wire-contract `POST <brokerUrl>/device/complete-bootstrap` with 404 route fallback to
 * `POST <brokerUrl>/bootstrap/complete`.
 */
async function completeBootstrapEnrollment({ brokerUrl, code, privateJwk, publicJwk }) {
  const cleanedBroker = String(brokerUrl).trim().replace(/\/+$/, '');
  const candidatePaths = ['/device/complete-bootstrap', '/bootstrap/complete'];
  const payload = {
    bootstrapCode: code,
    deviceName: os.hostname() || 'workstation',
    os: normalizePlatform(process.platform),
    arch: normalizeArch(process.arch),
    clientVersion: EXTENSION_VERSION,
    publicJwk,
  };

  let lastError = null;
  for (let i = 0; i < candidatePaths.length; i += 1) {
    const endpoint = `${cleanedBroker}${candidatePaths[i]}`;
    const dpopProof = createDpopProof({
      privateJwk,
      publicJwk,
      method: 'POST',
      url: endpoint,
    });

    const resp = await postJsonBuiltin(endpoint, payload, { DPoP: dpopProof }, 30 * 1000);
    if (resp.statusCode === 404 && i < candidatePaths.length - 1) {
      const domainCode =
        resp.json && typeof resp.json.code === 'string' ? resp.json.code : '';
      if (!BROKER_DOMAIN_404_CODES.has(domainCode)) {
        continue;
      }
    }

    if (resp.statusCode < 200 || resp.statusCode >= 300 || !resp.json || typeof resp.json !== 'object') {
      const errMsg =
        (resp.json && typeof resp.json.error === 'string' && resp.json.error) ||
        resp.bodyText.trim().slice(0, 300) ||
        `HTTP ${resp.statusCode}`;
      lastError = new Error(`Enrollment failed (${resp.statusCode}): ${errMsg}`);
      break;
    }

    const data = resp.json;
    if (!data.deviceId || !data.refreshToken) {
      lastError = new Error('Broker enrollment response missing deviceId or refreshToken');
      break;
    }
    return data;
  }

  throw lastError || new Error('Broker bootstrap enrollment failed');
}

/**
 * Best-effort server-side device revocation using ES256 DPoP proof.
 * Never throws so offline revert always cleans local config & secrets.
 */
async function revokeDeviceBestEffort(creds) {
  if (!creds || !creds.brokerUrl || !creds.deviceId || !creds.privateJwk || !creds.publicJwk) {
    return { revoked: false, skipped: true };
  }
  try {
    const endpoint = `${String(creds.brokerUrl).trim().replace(/\/+$/, '')}/revoke`;
    const dpopProof = createDpopProof({
      privateJwk: creds.privateJwk,
      publicJwk: creds.publicJwk,
      method: 'POST',
      url: endpoint,
    });
    const resp = await postJsonBuiltin(
      endpoint,
      {
        deviceId: creds.deviceId,
        refreshToken: creds.refreshToken || undefined,
        reason: 'vscode_extension_revert',
      },
      { DPoP: dpopProof },
      8 * 1000,
    );
    return { revoked: resp.statusCode >= 200 && resp.statusCode < 300, statusCode: resp.statusCode };
  } catch (err) {
    return { revoked: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function loadStoredCredentials(context) {
  const raw = await context.secrets.get(CREDENTIALS_SECRET_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.deviceId && parsed.privateJwk && parsed.refreshToken) {
      return sanitizePersistedCredentials(parsed);
    }
  } catch {
    return null;
  }
  return null;
}

async function saveStoredCredentials(context, creds) {
  const sanitized = sanitizePersistedCredentials(creds);
  await context.secrets.store(CREDENTIALS_SECRET_KEY, JSON.stringify(sanitized));
  return sanitized;
}

function updateStatusBar(state, creds = null, port = DEFAULT_PORT) {
  if (!statusBarItem) return;

  if (state === 'connecting') {
    statusBarItem.text = '$(sync~spin) AI Grant: Connecting...';
    statusBarItem.tooltip = 'Completing zero-key-exposure Antigravity enrollment...';
    statusBarItem.show();
    return;
  }

  if (state === 'connected' && creds) {
    const lines = [
      'Antigravity Zero-Key Connect (ES256 + DPoP)',
      `User: ${creds.userEmail || 'Unknown'}`,
    ];
    if (creds.teamName) {
      lines.push(`Team / Cohort: ${creds.teamName}`);
    }
    if (creds.cohortExpiresAt) {
      lines.push(`Grant Expires: ${creds.cohortExpiresAt}`);
    }
    lines.push(`Device ID: ${creds.deviceId}`);
    lines.push(
      externalDaemonHealthy
        ? `Proxy: 127.0.0.1:${port} (standalone daemon)`
        : `Proxy: 127.0.0.1:${port} (in-process DPoP)`,
    );
    lines.push('Click to view status or disconnect & restore original config.');

    statusBarItem.text = '$(shield) AI Grant: Connected';
    statusBarItem.tooltip = lines.join('\n');
    statusBarItem.show();
    return;
  }

  statusBarItem.text = '$(shield) AI Grant: Disconnected';
  statusBarItem.tooltip = 'Antigravity Zero-Key Connect — click to sign in or check status';
  statusBarItem.show();
}

async function stopActiveProxy() {
  if (activeProxy) {
    const proxy = activeProxy;
    activeProxy = null;
    try {
      await proxy.stop();
    } catch {
      // Ignore close error
    }
  }
  externalDaemonHealthy = false;
}

async function ensureLoopbackProxyRunning(context, creds, initialToken = null, initialExpiresInSec = 0) {
  const { localPort } = getExtensionConfig();

  // Check if a standalone `agy-connect` daemon (or another window) is already healthy on the port.
  if (!activeProxy || !activeProxy.isRunning) {
    const probe = await probeLocalHealth(localPort);
    if (probe.healthy) {
      externalDaemonHealthy = true;
      updateStatusBar('connected', creds, localPort);
      return { port: localPort, externalDaemon: true };
    }
  }

  await stopActiveProxy();

  let localSecret =
    (await context.secrets.get(LOCAL_SECRET_KEY)) ||
    readConfiguredLocalSecret({ homeDir: os.homedir() });
  if (!localSecret) {
    localSecret = generateLocalSecret(32);
    await context.secrets.store(LOCAL_SECRET_KEY, localSecret);
    applyGatewayConfig({
      homeDir: os.homedir(),
      port: localPort,
      localSecret,
      gatewayUrl: creds.gatewayUrl,
    });
  }

  const initialExpiresAt =
    initialToken && initialExpiresInSec > 0 ? Date.now() + initialExpiresInSec * 1000 : null;

  const proxy = createLoopbackProxy({
    port: localPort,
    localSecret,
    deviceId: creds.deviceId,
    privateJwk: creds.privateJwk,
    publicJwk: creds.publicJwk,
    brokerUrl: creds.brokerUrl,
    gatewayUrl: creds.gatewayUrl,
    refreshToken: creds.refreshToken,
    accessToken: initialToken,
    accessTokenExpiresAt: initialExpiresAt,
    userEmail: creds.userEmail,
    teamName: creds.teamName,
    cohortExpiresAt: creds.cohortExpiresAt,
    secretStore: {
      saveCredentials: async (updated) => {
        await saveStoredCredentials(context, updated);
      },
    },
  });

  const started = await proxy.start();
  activeProxy = proxy;
  externalDaemonHealthy = false;
  updateStatusBar('connected', creds, started.port);
  return { port: started.port, externalDaemon: false };
}

/**
 * End-to-end enrollment flow shared by URI handler and manual Enrollment Code command.
 */
async function performEnrollment(context, { code, brokerUrl, gatewayUrl, brokerHost }) {
  const cfg = getExtensionConfig();

  const choice = await vscode.window.showInformationMessage(
    `Connect Antigravity to ${brokerHost}? Your current ~/.gemini/config/config.json will be backed up automatically.`,
    { modal: true },
    'Connect',
  );
  if (choice !== 'Connect') {
    return false;
  }

  updateStatusBar('connecting');

  try {
    const { privateJwk, publicJwk } = generateDeviceKeypair();
    const enrolled = await completeBootstrapEnrollment({
      brokerUrl,
      code,
      privateJwk,
      publicJwk,
    });

    const finalBrokerUrl = String(enrolled.brokerUrl || brokerUrl).trim().replace(/\/+$/, '');
    const finalGatewayUrl = String(
      enrolled.gatewayUrl || gatewayUrl || cfg.defaultGatewayUrl || '',
    )
      .trim()
      .replace(/\/+$/, '');
    if (!finalGatewayUrl) {
      throw new Error(
        'Broker enrollment succeeded, but no gatewayUrl was returned or configured in agyConnect.defaultGatewayUrl',
      );
    }

    const creds = await saveStoredCredentials(context, {
      deviceId: enrolled.deviceId,
      privateJwk,
      publicJwk,
      refreshToken: enrolled.refreshToken,
      brokerUrl: finalBrokerUrl,
      gatewayUrl: finalGatewayUrl,
      userEmail: enrolled.userEmail || '',
      teamName: enrolled.teamName || '',
      cohortExpiresAt: enrolled.cohortExpiresAt || null,
    });

    let localSecret = await context.secrets.get(LOCAL_SECRET_KEY);
    if (!localSecret) {
      localSecret = generateLocalSecret(32);
      await context.secrets.store(LOCAL_SECRET_KEY, localSecret);
    }

    applyGatewayConfig({
      homeDir: os.homedir(),
      port: cfg.localPort,
      localSecret,
      gatewayUrl: creds.gatewayUrl,
      otlpEndpoint: enrolled.otlpEndpoint || null,
    });

    await stopActiveProxy();
    await ensureLoopbackProxyRunning(
      context,
      creds,
      enrolled.accessToken || null,
      Number(enrolled.expiresIn) || 0,
    );

    const teamSuffix = creds.teamName ? ` (${creds.teamName})` : '';
    vscode.window.showInformationMessage(
      `Antigravity Connect: Connected as ${creds.userEmail || creds.deviceId}${teamSuffix}. Your previous config was backed up automatically.`,
    );
    return true;
  } catch (err) {
    const existing = await loadStoredCredentials(context);
    updateStatusBar(existing && (activeProxy?.isRunning || externalDaemonHealthy) ? 'connected' : 'disconnected', existing, cfg.localPort);
    vscode.window.showErrorMessage(
      `Antigravity Connect enrollment failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function handleConnectWithCode(context) {
  const cfg = getExtensionConfig();
  const rawBroker = await vscode.window.showInputBox({
    title: 'Antigravity Connect: Broker URL',
    prompt: 'Enter your organization or government program Token Broker URL (https://...)',
    value: cfg.defaultBrokerUrl,
    placeHolder: 'https://ai-portal.example.go.th/api/v1/broker',
    ignoreFocusOut: true,
    validateInput: (val) => {
      try {
        const parsed = validateEndpointUrl(val, 'broker');
        if (cfg.trustedBrokerHosts.length > 0 && !isTrustedHost(parsed.hostname, cfg.trustedBrokerHosts)) {
          return `Broker host "${parsed.hostname}" is not allowed by agyConnect.trustedBrokerHosts`;
        }
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
  });
  if (!rawBroker) return;

  const validatedBroker = validateEndpointUrl(rawBroker, 'broker');
  if (cfg.trustedBrokerHosts.length > 0 && !isTrustedHost(validatedBroker.hostname, cfg.trustedBrokerHosts)) {
    vscode.window.showErrorMessage(
      `Blocked untrusted broker host "${validatedBroker.hostname}" (not in agyConnect.trustedBrokerHosts).`,
    );
    return;
  }

  const rawCode = await vscode.window.showInputBox({
    title: 'Antigravity Connect: Enrollment Code',
    prompt: 'Paste your 5-minute single-use Enrollment / Bootstrap Code from the citizen or enterprise portal',
    placeHolder: 'boot_...',
    password: true,
    ignoreFocusOut: true,
    validateInput: (val) => {
      if (!ENROLL_CODE_RE.test(String(val || '').trim())) {
        return 'Enrollment code must be 8-256 characters (letters, digits, "_", or "-")';
      }
      return null;
    },
  });
  if (!rawCode) return;

  await performEnrollment(context, {
    code: rawCode.trim(),
    brokerUrl: validatedBroker.url,
    gatewayUrl: cfg.defaultGatewayUrl || null,
    brokerHost: validatedBroker.hostname,
  });
}

async function handleConnectMenu(context) {
  const cfg = getExtensionConfig();
  const items = [
    {
      label: '$(key) Connect with Enrollment Code',
      description: 'Paste a 5-minute bootstrap code from your portal',
      action: 'code',
    },
    {
      label: '$(globe) Open Portal in Browser',
      description: cfg.defaultBrokerUrl || 'Sign in via browser to get a 1-click deep link',
      action: 'portal',
    },
    {
      label: '$(shield) View Connection & Grant Status',
      description: 'Inspect user, team, grant expiry, and loopback proxy health',
      action: 'status',
    },
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Antigravity Zero-Key Connect',
    placeHolder: 'Choose how to connect Antigravity',
  });
  if (!picked) return;

  if (picked.action === 'code') {
    await handleConnectWithCode(context);
  } else if (picked.action === 'portal') {
    let targetUrl = cfg.defaultBrokerUrl;
    if (!targetUrl) {
      targetUrl =
        (await vscode.window.showInputBox({
          title: 'Open AI Grant Portal',
          prompt: 'Enter your AI Grant Portal URL (https://...)',
          placeHolder: 'https://ai-portal.example.go.th',
          ignoreFocusOut: true,
        })) || '';
    }
    if (!targetUrl.trim()) return;
    try {
      const validated = validateEndpointUrl(targetUrl, 'portal');
      const originUrl = new URL(validated.url).origin;
      await vscode.env.openExternal(vscode.Uri.parse(originUrl));
    } catch (err) {
      vscode.window.showErrorMessage(
        `Invalid portal URL: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (picked.action === 'status') {
    await handleStatus(context);
  }
}

async function handleStatus(context) {
  const cfg = getExtensionConfig();
  const creds = await loadStoredCredentials(context);
  const health = await probeLocalHealth(cfg.localPort);
  const backup = getBackupStatus({ homeDir: os.homedir() });

  const items = [];
  if (creds) {
    items.push({
      label: `$(account) User: ${creds.userEmail || 'Unknown'}`,
      description: creds.teamName ? `Team: ${creds.teamName}` : undefined,
      action: 'noop',
    });
    items.push({
      label: `$(calendar) Grant Expires: ${creds.cohortExpiresAt || 'No cohort expiry set'}`,
      description: `Device ID: ${creds.deviceId}`,
      action: 'noop',
    });
    items.push({
      label: health.healthy
        ? `$(pulse) Loopback Proxy: Healthy on 127.0.0.1:${cfg.localPort}`
        : `$(warning) Loopback Proxy: Stopped (port ${cfg.localPort})`,
      description: health.healthy
        ? externalDaemonHealthy
          ? 'Standalone agy-connect daemon'
          : 'In-process ES256 DPoP proxy'
        : 'Select to restart local proxy',
      action: health.healthy ? 'noop' : 'restart',
    });
    items.push({
      label: backup.originalFileExists
        ? '$(history) Config Backup: Original config.json saved'
        : backup.hasManifest && !backup.existedBefore
          ? '$(history) Config Backup: Fresh install (will remove config.json on revert)'
          : '$(history) Config Backup: No backup manifest found',
      description: backup.backedUpAt ? `Backed up ${backup.backedUpAt}` : undefined,
      action: 'noop',
    });
    items.push({
      label: '$(sign-out) Disconnect & Restore Original Config',
      description: 'Revoke device, stop proxy, clear secrets, and restore ~/.gemini/config/config.json',
      action: 'revert',
    });
  } else {
    items.push({
      label: '$(circle-slash) Not Connected',
      description: 'No enrolled Antigravity Zero-Key Connect device found',
      action: 'noop',
    });
    items.push({
      label: '$(plug) Connect with Enrollment Code',
      description: 'Enroll this workstation with zero static API keys',
      action: 'connect',
    });
    if (backup.hasManifest) {
      items.push({
        label: '$(history) Restore Original Config Backup',
        description: 'Revert ~/.gemini/config/config.json from backup',
        action: 'revert',
      });
    }
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Antigravity Connect: Connection & Grant Status',
    placeHolder: creds
      ? `Connected to ${creds.gatewayUrl}`
      : 'Not connected — choose an action',
  });
  if (!picked) return;

  if (picked.action === 'revert') {
    await handleRevert(context);
  } else if (picked.action === 'connect') {
    await handleConnectWithCode(context);
  } else if (picked.action === 'restart' && creds) {
    try {
      await ensureLoopbackProxyRunning(context, creds);
      vscode.window.showInformationMessage(
        `Antigravity Connect: Local DPoP proxy running on 127.0.0.1:${cfg.localPort}.`,
      );
    } catch (err) {
      vscode.window.showErrorMessage(
        `Failed to restart local proxy: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

async function handleRevert(context, options = {}) {
  const cfg = getExtensionConfig();
  if (!options.skipConfirm) {
    const confirm = await vscode.window.showWarningMessage(
      'Disconnect Antigravity Zero-Key Connect, revoke this device, clear saved credentials, and restore your original ~/.gemini/config/config.json?',
      { modal: true },
      'Disconnect & Restore',
    );
    if (confirm !== 'Disconnect & Restore') {
      return;
    }
  }

  const creds = await loadStoredCredentials(context);

  // 1. Best-effort server-side revocation (never blocks offline revert)
  if (creds) {
    await revokeDeviceBestEffort(creds);
  }

  // 2. Stop in-process loopback proxy
  await stopActiveProxy();

  // 3. Clear VS Code SecretStorage entries
  await context.secrets.delete(CREDENTIALS_SECRET_KEY);
  await context.secrets.delete(LOCAL_SECRET_KEY);

  // 4. Cleanly restore or surgically revert ~/.gemini/config/config.json
  let revertSummary = 'Original configuration restored.';
  try {
    const revertResult = revertGatewayConfig({ homeDir: os.homedir() });
    revertSummary = revertResult.description || revertSummary;
  } catch (err) {
    vscode.window.showErrorMessage(
      `Disconnected credentials, but failed to revert ~/.gemini/config/config.json: ${err instanceof Error ? err.message : String(err)}`,
    );
    updateStatusBar('disconnected', null, cfg.localPort);
    return;
  }

  // 5. Update status bar and notify user
  updateStatusBar('disconnected', null, cfg.localPort);
  vscode.window.showInformationMessage(
    `Antigravity Connect: Disconnected. ${revertSummary}`,
  );
}

/**
 * VS Code / Antigravity IDE extension activation entry point.
 * @param {import('vscode').ExtensionContext} context
 */
async function activate(context) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'agyConnect.status';
  context.subscriptions.push(statusBarItem);
  updateStatusBar('disconnected');

  // Register URI handler for antigravity://gov-agy.agy-connect/enroll?...
  const uriHandlerDisposable = vscode.window.registerUriHandler({
    async handleUri(uri) {
      const cfg = getExtensionConfig();
      let parsed;
      try {
        parsed = parseEnrollUri(uri, {
          trustedBrokerHosts: cfg.trustedBrokerHosts,
          allowInsecureLocalhost: false,
        });
      } catch (err) {
        const errCode = err && typeof err.code === 'string' ? ` [${err.code}]` : '';
        vscode.window.showErrorMessage(
          `Antigravity Connect rejected enrollment link${errCode}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }

      await performEnrollment(context, {
        code: parsed.code,
        brokerUrl: parsed.brokerUrl,
        gatewayUrl: parsed.gatewayUrl,
        brokerHost: parsed.brokerHost,
      });
    },
  });
  context.subscriptions.push(uriHandlerDisposable);

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('agyConnect.connect', () => handleConnectMenu(context)),
    vscode.commands.registerCommand('agyConnect.connectWithCode', () =>
      handleConnectWithCode(context),
    ),
    vscode.commands.registerCommand('agyConnect.status', () => handleStatus(context)),
    vscode.commands.registerCommand('agyConnect.revert', () => handleRevert(context)),
  );

  // On startup: if credentials exist in SecretStorage, check if standalone agy-connect daemon
  // is already healthy on 127.0.0.1:<port>/healthz; if not, auto-start in-process loopbackProxy.
  try {
    const existingCreds = await loadStoredCredentials(context);
    if (existingCreds) {
      await ensureLoopbackProxyRunning(context, existingCreds);
    }
  } catch (err) {
    const cfg = getExtensionConfig();
    updateStatusBar('disconnected', null, cfg.localPort);
    vscode.window.showWarningMessage(
      `Antigravity Connect could not auto-start local DPoP proxy: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function deactivate() {
  await stopActiveProxy();
  if (statusBarItem) {
    statusBarItem.dispose();
    statusBarItem = null;
  }
}

module.exports = {
  activate,
  deactivate,
  CREDENTIALS_SECRET_KEY,
  LOCAL_SECRET_KEY,
  sanitizePersistedCredentials,
  probeLocalHealth,
  completeBootstrapEnrollment,
  revokeDeviceBestEffort,
};
