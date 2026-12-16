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
  isDeepLinkEnrollInput,
  isTrustedHost,
  normalizeTrustedBrokerHosts,
  parseEnrollUri,
  validateEndpointUrl,
} = require('./uriValidator');
const {
  applyGatewayConfig,
  getBackupStatus,
  readConfiguredGatewayInfo,
  readConfiguredLocalSecret,
  revertGatewayConfig,
  syncAllowedModelsConfig,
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
let activePort = DEFAULT_PORT;
let statusBarItem = null;
let outputChannel = null;
let externalDaemonHealthy = false;
let lastAuthError = null;

function logMessage(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  if (outputChannel && typeof outputChannel.appendLine === 'function') {
    outputChannel.appendLine(line);
  } else if (level === 'WARN' || level === 'ERROR') {
    console.warn(`[agy-connect] ${message}`);
  }
}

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
  const cleanedControlPlane = raw.controlPlaneUrl
    ? String(raw.controlPlaneUrl).trim().replace(/\/+$/, '')
    : null;
  return {
    deviceId: String(raw.deviceId || ''),
    privateJwk: raw.privateJwk,
    publicJwk: raw.publicJwk,
    refreshToken: String(raw.refreshToken || ''),
    brokerUrl: String(raw.brokerUrl || '').trim().replace(/\/+$/, ''),
    gatewayUrl: String(raw.gatewayUrl || '').trim().replace(/\/+$/, ''),
    controlPlaneUrl: cleanedControlPlane || null,
    userEmail: String(raw.userEmail || ''),
    teamName: String(raw.teamName || ''),
    cohortExpiresAt: raw.cohortExpiresAt || null,
  };
}

/**
 * Builds the host verification modal specification for enrollment confirmation (`EUX-09`):
 * - When `trustedBrokerHosts` is non-empty and does not match -> blocked.
 * - When `trustedBrokerHosts` matches -> labeled "Verified Trusted Host" (info modal).
 * - When `trustedBrokerHosts` is empty -> labeled "Unverified Host" (warning modal with
 *   Cancel first as the default safe option).
 *
 * @param {string} brokerHost
 * @param {string[]} [trustedBrokerHosts=[]]
 */
function buildEnrollmentConfirmation(brokerHost, trustedBrokerHosts = []) {
  const cleanedTrusted = normalizeTrustedBrokerHosts(trustedBrokerHosts);
  const hostPinned = cleanedTrusted.length > 0;
  const hostVerified = hostPinned && isTrustedHost(brokerHost, cleanedTrusted);

  if (hostPinned && !hostVerified) {
    return {
      blocked: true,
      hostPinned: true,
      hostVerified: false,
      error: `Blocked untrusted broker host "${brokerHost}" (not in agyConnect.trustedBrokerHosts).`,
    };
  }

  if (hostVerified) {
    return {
      blocked: false,
      hostPinned: true,
      hostVerified: true,
      severity: 'info',
      label: 'Verified Trusted Host',
      message: `Verified Trusted Host: Connect Antigravity to '${brokerHost}'? Your current ~/.gemini/config/config.json will be backed up automatically.`,
      detail: `Host '${brokerHost}' matched agyConnect.trustedBrokerHosts.`,
      buttons: [
        { title: 'Connect' },
        { title: 'Cancel', isCloseAffordance: true },
      ],
    };
  }

  return {
    blocked: false,
    hostPinned: false,
    hostVerified: false,
    severity: 'warning',
    label: 'Unverified Host',
    message: `Unverified Host: Connect Antigravity to unverified host '${brokerHost}'? Only continue if this is your organization's official domain. Your current ~/.gemini/config/config.json will be backed up automatically.`,
    detail:
      'agyConnect.trustedBrokerHosts is empty, so this broker domain has not been pinned by your organization.',
    buttons: [
      { title: 'Cancel', isCloseAffordance: true },
      { title: 'Connect' },
    ],
  };
}

function isConnectConfirmed(choice) {
  return (
    choice === 'Connect' ||
    Boolean(choice && typeof choice === 'object' && choice.title === 'Connect')
  );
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

function updateStatusBar(state, creds = null, port = DEFAULT_PORT, authError = null) {
  if (!statusBarItem) return;

  if (state === 'connecting') {
    statusBarItem.text = '$(sync~spin) AI Grant: Connecting...';
    statusBarItem.tooltip = 'Completing zero-key-exposure Antigravity enrollment...';
    statusBarItem.backgroundColor = undefined;
    statusBarItem.show();
    return;
  }

  if (state === 're_enroll') {
    const err = authError || lastAuthError;
    const lines = ['Antigravity Zero-Key Connect — Re-enrollment Required'];
    if (err && err.code) {
      lines.push(`Reason: ${err.code}`);
    }
    if (err && (err.fix || err.message)) {
      lines.push(err.fix || err.message);
    }
    if (err && err.portalUrl) {
      lines.push(`Portal: ${err.portalUrl}`);
    }
    lines.push('Click to view status or re-enroll.');

    statusBarItem.text = '$(warning) AI Grant: Re-enroll Required';
    statusBarItem.tooltip = lines.join('\n');
    if (typeof vscode.ThemeColor === 'function') {
      statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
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
    statusBarItem.backgroundColor = undefined;
    statusBarItem.show();
    return;
  }

  statusBarItem.text = '$(shield) AI Grant: Disconnected';
  statusBarItem.tooltip = 'Antigravity Zero-Key Connect — click to sign in or check status';
  statusBarItem.backgroundColor = undefined;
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

async function ensureLoopbackProxyRunning(
  context,
  creds,
  initialToken = null,
  initialExpiresInSec = 0,
  options = {},
) {
  const { localPort } = getExtensionConfig();
  const homeDir = options.homeDir || os.homedir();
  const allowedModels = Array.isArray(options.allowedModels) ? options.allowedModels : undefined;
  const otlpEndpoint = options.otlpEndpoint || null;

  let bindPort = localPort;
  let portConflict = false;
  let conflictingDeviceId = null;

  // Check if a standalone `agy-connect` daemon (or another window) is already healthy on the port,
  // verifying strict `deviceId` ownership before reusing (`EUX-07`).
  if (!activeProxy || !activeProxy.isRunning) {
    const probe = await probeLocalHealth(localPort);
    if (probe.healthy) {
      const probeDeviceId =
        probe.data && typeof probe.data.deviceId === 'string' ? probe.data.deviceId : '';
      if (probeDeviceId && probeDeviceId === creds.deviceId) {
        externalDaemonHealthy = true;
        activePort = localPort;
        if (probe.data && probe.data.lastErrorCode) {
          lastAuthError = {
            code: probe.data.lastErrorCode,
            message: probe.data.lastErrorMessage || probe.data.lastErrorCode,
          };
          updateStatusBar('re_enroll', creds, localPort, lastAuthError);
        } else {
          lastAuthError = null;
          updateStatusBar('connected', creds, localPort);
        }
        logMessage(
          'INFO',
          `Reusing healthy loopback proxy on 127.0.0.1:${localPort} owned by matching deviceId ${creds.deviceId}`,
        );
        return {
          port: localPort,
          externalDaemon: true,
          portConflict: false,
          conflictingDeviceId: null,
        };
      }

      // Different deviceId owns localPort: do NOT reuse; start in-process proxy on ephemeral port 0.
      portConflict = true;
      conflictingDeviceId = probeDeviceId || null;
      bindPort = 0;
      logMessage(
        'WARN',
        `Loopback port 127.0.0.1:${localPort} is owned by another device (${conflictingDeviceId || 'unknown'} !== ${creds.deviceId}); falling back to an ephemeral port with our own X-AGY-Local-Secret.`,
      );
    }
  }

  await stopActiveProxy();

  let localSecret = await context.secrets.get(LOCAL_SECRET_KEY);
  if (!localSecret && !portConflict) {
    localSecret = readConfiguredLocalSecret({ homeDir });
  }
  let needsConfigUpdate = portConflict || Boolean(options.forceConfigUpdate);
  if (!localSecret) {
    localSecret = generateLocalSecret(32);
    await context.secrets.store(LOCAL_SECRET_KEY, localSecret);
    needsConfigUpdate = true;
  }

  const initialExpiresAt =
    initialToken && initialExpiresInSec > 0 ? Date.now() + initialExpiresInSec * 1000 : null;

  const buildProxy = (portToBind) => {
    let createdProxy = null;
    createdProxy = createLoopbackProxy({
      port: portToBind,
      localSecret,
      deviceId: creds.deviceId,
      privateJwk: creds.privateJwk,
      publicJwk: creds.publicJwk,
      brokerUrl: creds.brokerUrl,
      gatewayUrl: creds.gatewayUrl,
      portalUrl: creds.controlPlaneUrl || null,
      refreshToken: creds.refreshToken,
      accessToken: initialToken,
      accessTokenExpiresAt: initialExpiresAt,
      userEmail: creds.userEmail,
      teamName: creds.teamName,
      cohortExpiresAt: creds.cohortExpiresAt,
      secretStore: {
        saveCredentials: async (updated) => {
          await saveStoredCredentials(context, {
            ...creds,
            ...updated,
          });
        },
      },
      onAuthFailure: (err) => {
        lastAuthError = err;
        logMessage('WARN', `Broker refresh failed [${err.code}]: ${err.message}`);
        updateStatusBar('re_enroll', creds, (createdProxy && createdProxy.port) || activePort, err);
      },
      onAuthRecovered: () => {
        if (lastAuthError) {
          lastAuthError = null;
          logMessage('INFO', 'Broker token refresh recovered.');
          updateStatusBar('connected', creds, (createdProxy && createdProxy.port) || activePort);
        }
      },
      onAllowedModels: (modelsList) => {
        try {
          const syncRes = syncAllowedModelsConfig({ homeDir, allowedModels: modelsList });
          if (syncRes.updated) {
            logMessage(
              'INFO',
              `Synced ${syncRes.modelCount} allowed model(s) to ${syncRes.configPath}`,
            );
          }
        } catch (syncErr) {
          logMessage(
            'WARN',
            `Failed to sync allowedModels to config.json: ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
          );
        }
      },
    });
    return createdProxy;
  };

  let proxy = buildProxy(bindPort);
  let started;
  try {
    started = await proxy.start();
  } catch (err) {
    if (bindPort !== 0 && err && err.code === 'EADDRINUSE') {
      portConflict = true;
      needsConfigUpdate = true;
      logMessage(
        'WARN',
        `Loopback port 127.0.0.1:${bindPort} is already in use (EADDRINUSE); falling back to an ephemeral free port.`,
      );
      proxy = buildProxy(0);
      started = await proxy.start();
    } else {
      throw err;
    }
  }

  const expectedLocalUrl = `http://127.0.0.1:${started.port}`;
  if (!needsConfigUpdate) {
    const gwInfo = readConfiguredGatewayInfo({ homeDir });
    if (!gwInfo || gwInfo.url !== expectedLocalUrl || gwInfo.localSecret !== localSecret) {
      needsConfigUpdate = true;
    }
  }

  if (needsConfigUpdate) {
    applyGatewayConfig({
      homeDir,
      port: started.port,
      localSecret,
      gatewayUrl: creds.gatewayUrl,
      otlpEndpoint,
      allowedModels,
    });
    if (portConflict) {
      logMessage(
        'INFO',
        `Started in-process DPoP proxy on ephemeral port 127.0.0.1:${started.port} and updated config.json with our own X-AGY-Local-Secret.`,
      );
    }
  }

  activeProxy = proxy;
  activePort = started.port;
  externalDaemonHealthy = false;
  lastAuthError = null;
  updateStatusBar('connected', creds, started.port);
  return {
    port: started.port,
    externalDaemon: false,
    portConflict,
    conflictingDeviceId,
  };
}

/**
 * End-to-end enrollment flow shared by URI handler and manual Enrollment Code command.
 */
async function performEnrollment(
  context,
  { code, brokerUrl, gatewayUrl, controlPlaneUrl = null, brokerHost },
  options = {},
) {
  const cfg = getExtensionConfig();
  const homeDir = options.homeDir || os.homedir();

  const confirmSpec = buildEnrollmentConfirmation(brokerHost, cfg.trustedBrokerHosts);
  if (confirmSpec.blocked) {
    vscode.window.showErrorMessage(confirmSpec.error);
    return false;
  }

  const modalOptions = { modal: true, detail: confirmSpec.detail };
  const choice =
    confirmSpec.severity === 'warning'
      ? await vscode.window.showWarningMessage(
          confirmSpec.message,
          modalOptions,
          ...confirmSpec.buttons,
        )
      : await vscode.window.showInformationMessage(
          confirmSpec.message,
          modalOptions,
          ...confirmSpec.buttons,
        );
  if (!isConnectConfirmed(choice)) {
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

    const finalControlPlaneUrl = String(
      enrolled.controlPlaneUrl || enrolled.portalUrl || controlPlaneUrl || '',
    )
      .trim()
      .replace(/\/+$/, '') || null;

    const creds = await saveStoredCredentials(context, {
      deviceId: enrolled.deviceId,
      privateJwk,
      publicJwk,
      refreshToken: enrolled.refreshToken,
      brokerUrl: finalBrokerUrl,
      gatewayUrl: finalGatewayUrl,
      controlPlaneUrl: finalControlPlaneUrl,
      userEmail: enrolled.userEmail || '',
      teamName: enrolled.teamName || '',
      cohortExpiresAt: enrolled.cohortExpiresAt || null,
    });

    let localSecret = await context.secrets.get(LOCAL_SECRET_KEY);
    if (!localSecret) {
      localSecret = generateLocalSecret(32);
      await context.secrets.store(LOCAL_SECRET_KEY, localSecret);
    }

    const allowedModels = Array.isArray(enrolled.allowedModels)
      ? enrolled.allowedModels
      : undefined;

    await stopActiveProxy();
    const started = await ensureLoopbackProxyRunning(
      context,
      creds,
      enrolled.accessToken || null,
      Number(enrolled.expiresIn) || 0,
      {
        homeDir,
        otlpEndpoint: enrolled.otlpEndpoint || null,
        allowedModels,
        forceConfigUpdate: true,
      },
    );

    if (started.externalDaemon) {
      applyGatewayConfig({
        homeDir,
        port: started.port,
        localSecret,
        gatewayUrl: creds.gatewayUrl,
        otlpEndpoint: enrolled.otlpEndpoint || null,
        allowedModels,
      });
    }

    const teamSuffix = creds.teamName ? ` (${creds.teamName})` : '';
    vscode.window.showInformationMessage(
      `Antigravity Connect: Connected as ${creds.userEmail || creds.deviceId}${teamSuffix}. Your previous config was backed up automatically.`,
    );
    return true;
  } catch (err) {
    const existing = await loadStoredCredentials(context);
    updateStatusBar(
      existing && (activeProxy?.isRunning || externalDaemonHealthy) ? 'connected' : 'disconnected',
      existing,
      activePort || cfg.localPort,
    );
    vscode.window.showErrorMessage(
      `Antigravity Connect enrollment failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function handleConnectWithCode(context, options = {}) {
  const cfg = getExtensionConfig();
  const cleanedTrusted = normalizeTrustedBrokerHosts(cfg.trustedBrokerHosts);

  const rawInput = await vscode.window.showInputBox({
    title: 'Antigravity Connect: Paste Enrollment Link or Code',
    prompt:
      'Paste a full antigravity:// or vscode:// enrollment link from your portal, OR a 5-minute enrollment code (boot_...)',
    placeHolder:
      'antigravity://gov-agy.agy-connect/enroll?code=boot_...&broker=https://...  or  boot_...',
    ignoreFocusOut: true,
    validateInput: (val) => {
      const trimmed = String(val || '').trim();
      if (!trimmed) {
        return 'Paste a full antigravity:// or vscode:// enrollment link, or an enrollment code';
      }
      if (isDeepLinkEnrollInput(trimmed)) {
        try {
          parseEnrollUri(trimmed, {
            trustedBrokerHosts: cleanedTrusted,
            allowInsecureLocalhost: false,
          });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }
      if (!ENROLL_CODE_RE.test(trimmed)) {
        return 'Enter a valid antigravity:// / vscode:// enrollment link or an 8-256 character enrollment code (letters, digits, "_", or "-")';
      }
      return null;
    },
  });
  if (!rawInput) return false;

  const trimmedInput = String(rawInput).trim();

  // EUX-02: Full antigravity:// or vscode:// enrollment link pasted — auto-parse without a separate Broker URL prompt.
  if (isDeepLinkEnrollInput(trimmedInput)) {
    let parsed;
    try {
      parsed = parseEnrollUri(trimmedInput, {
        trustedBrokerHosts: cleanedTrusted,
        allowInsecureLocalhost: false,
      });
    } catch (err) {
      const errCode = err && typeof err.code === 'string' ? ` [${err.code}]` : '';
      vscode.window.showErrorMessage(
        `Antigravity Connect rejected enrollment link${errCode}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }

    return performEnrollment(
      context,
      {
        code: parsed.code,
        brokerUrl: parsed.brokerUrl,
        gatewayUrl: parsed.gatewayUrl,
        controlPlaneUrl: parsed.controlPlaneUrl,
        brokerHost: parsed.brokerHost,
      },
      options,
    );
  }

  // Raw enrollment code pasted: validate format, then fall back to defaultBrokerUrl or prompt only when missing.
  if (!ENROLL_CODE_RE.test(trimmedInput)) {
    vscode.window.showErrorMessage(
      'Enrollment code must be 8-256 characters (letters, digits, "_", or "-") or a full antigravity:// enrollment link.',
    );
    return false;
  }

  let validatedBroker = null;
  if (cfg.defaultBrokerUrl) {
    try {
      validatedBroker = validateEndpointUrl(cfg.defaultBrokerUrl, 'broker');
    } catch (err) {
      vscode.window.showWarningMessage(
        `Configured agyConnect.defaultBrokerUrl is invalid (${err instanceof Error ? err.message : String(err)}). Please enter your Broker URL.`,
      );
      validatedBroker = null;
    }
  }

  if (!validatedBroker) {
    const rawBroker = await vscode.window.showInputBox({
      title: 'Antigravity Connect: Broker URL',
      prompt: 'Enter your organization or government program Token Broker URL (https://...)',
      value: cfg.defaultBrokerUrl,
      placeHolder: 'https://ai-portal.example.go.th/api/v1/broker',
      ignoreFocusOut: true,
      validateInput: (val) => {
        try {
          const parsed = validateEndpointUrl(val, 'broker');
          if (cleanedTrusted.length > 0 && !isTrustedHost(parsed.hostname, cleanedTrusted)) {
            return `Broker host "${parsed.hostname}" is not allowed by agyConnect.trustedBrokerHosts`;
          }
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    });
    if (!rawBroker) return false;

    try {
      validatedBroker = validateEndpointUrl(rawBroker, 'broker');
    } catch (err) {
      vscode.window.showErrorMessage(
        `Invalid Broker URL: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  if (cleanedTrusted.length > 0 && !isTrustedHost(validatedBroker.hostname, cleanedTrusted)) {
    vscode.window.showErrorMessage(
      `Blocked untrusted broker host "${validatedBroker.hostname}" (not in agyConnect.trustedBrokerHosts).`,
    );
    return false;
  }

  return performEnrollment(
    context,
    {
      code: trimmedInput,
      brokerUrl: validatedBroker.url,
      gatewayUrl: cfg.defaultGatewayUrl || null,
      controlPlaneUrl: null,
      brokerHost: validatedBroker.hostname,
    },
    options,
  );
}

async function handleConnectMenu(context) {
  const cfg = getExtensionConfig();
  const items = [
    {
      label: '$(key) Connect with Enrollment Link or Code',
      description: 'Paste a full antigravity:// link or 5-minute bootstrap code from your portal',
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
  const currentPort =
    activeProxy && activeProxy.isRunning ? activeProxy.port : activePort || cfg.localPort;
  const health = await probeLocalHealth(currentPort);
  const backup = getBackupStatus({ homeDir: os.homedir() });

  const items = [];
  if (creds) {
    const activeErrorCode =
      (lastAuthError && lastAuthError.code) ||
      (health.data && health.data.lastErrorCode) ||
      null;
    const activeErrorMessage =
      (lastAuthError && (lastAuthError.fix || lastAuthError.message)) ||
      (health.data && health.data.lastErrorMessage) ||
      null;

    if (activeErrorCode) {
      items.push({
        label: `$(warning) Re-enroll Required (${activeErrorCode})`,
        description: activeErrorMessage || 'Select to re-enroll this workstation',
        action: 'connect',
      });
    }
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
        ? `$(pulse) Loopback Proxy: Healthy on 127.0.0.1:${currentPort}`
        : `$(warning) Loopback Proxy: Stopped (port ${currentPort})`,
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
      label: '$(plug) Connect with Enrollment Link or Code',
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
      const restarted = await ensureLoopbackProxyRunning(context, creds);
      vscode.window.showInformationMessage(
        `Antigravity Connect: Local DPoP proxy running on 127.0.0.1:${restarted.port}.`,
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
  const homeDir = options.homeDir || os.homedir();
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
  lastAuthError = null;
  activePort = cfg.localPort;

  // 3. Clear VS Code SecretStorage entries
  await context.secrets.delete(CREDENTIALS_SECRET_KEY);
  await context.secrets.delete(LOCAL_SECRET_KEY);

  // 4. Cleanly restore or surgically revert ~/.gemini/config/config.json
  let revertSummary = 'Original configuration restored.';
  try {
    const revertResult = revertGatewayConfig({ homeDir });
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
  if (typeof vscode.window.createOutputChannel === 'function') {
    outputChannel = vscode.window.createOutputChannel('Antigravity Zero-Key Connect');
    context.subscriptions.push(outputChannel);
  }

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'agyConnect.status';
  context.subscriptions.push(statusBarItem);
  lastAuthError = null;
  activePort = getExtensionConfig().localPort;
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
        controlPlaneUrl: parsed.controlPlaneUrl,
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
  // is already healthy on 127.0.0.1:<port>/healthz with matching deviceId; if not, auto-start
  // in-process loopbackProxy (falling back to an ephemeral port on deviceId conflict).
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
  lastAuthError = null;
  activePort = DEFAULT_PORT;
  if (statusBarItem) {
    statusBarItem.dispose();
    statusBarItem = null;
  }
  if (outputChannel) {
    if (typeof outputChannel.dispose === 'function') {
      outputChannel.dispose();
    }
    outputChannel = null;
  }
}

module.exports = {
  activate,
  deactivate,
  CREDENTIALS_SECRET_KEY,
  LOCAL_SECRET_KEY,
  sanitizePersistedCredentials,
  buildEnrollmentConfirmation,
  probeLocalHealth,
  completeBootstrapEnrollment,
  revokeDeviceBestEffort,
  ensureLoopbackProxyRunning,
  performEnrollment,
  handleConnectWithCode,
};
