'use strict';

const http = require('node:http');
const https = require('node:https');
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
const {
  ThresholdAlertEvaluator,
  computeAdaptivePollIntervalMs,
} = require('./usageTracker');
const {
  createUsageViewProvider,
  formatTokensCompact,
  openUsagePanel,
} = require('./usageWebview');

const EXTENSION_VERSION = '1.1.0';
const CREDENTIALS_SECRET_KEY = 'agyConnect.credentials.v1';
const PROFILES_SECRET_KEY = 'agyConnect.profiles.v1';
const LOCAL_SECRET_KEY = 'agyConnect.localSecret.v1';
const DEFAULT_PROFILE_NAME = 'default';
const PROFILE_NAME_RE = /^[a-z0-9_-]{1,32}$/;
const INITIAL_USAGE_POLL_DELAY_MS = 1500;
const EXTERNAL_DAEMON_POLL_MAX_MS = 30 * 1000;
const LIVE_SPEED_RECENCY_MS = 30 * 1000;
const UPDATE_CHECK_DELAY_MS = 2000;
const UPDATE_CHECK_TIMEOUT_MS = 8000;

const BROKER_DOMAIN_404_CODES = new Set([
  'DEVICE_NOT_FOUND',
  'USER_NOT_FOUND',
  'ENROLLMENT_NOT_FOUND',
  'TEAM_NOT_FOUND',
]);

let activeProxy = null;
let activePort = DEFAULT_PORT;
let activeCreds = null;
let activeProfileName = DEFAULT_PROFILE_NAME;
let activeHomeDir = os.homedir();
let statusBarItem = null;
let outputChannel = null;
let externalDaemonHealthy = false;
let lastAuthError = null;
let latestUsageSnapshot = null;
let usageViewProvider = null;
let usageUnsubscribe = null;
let externalUsageTimer = null;
let externalAlertEvaluator = new ThresholdAlertEvaluator();
let activeExtensionContext = null;
let updateCheckDoneThisSession = false;
let updateCheckTimer = null;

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
  const usageAlertsEnabled = cfg.get('usageAlertsEnabled', true) !== false;
  const rawFormat = String(cfg.get('statusBarFormat', 'detailed') || 'detailed').trim().toLowerCase();
  const statusBarFormat = ['detailed', 'compact', 'minimal'].includes(rawFormat)
    ? rawFormat
    : 'detailed';
  const rawRefreshSec = Number(cfg.get('usageRefreshSeconds', 0));
  const usageRefreshSeconds =
    Number.isFinite(rawRefreshSec) && rawRefreshSec > 0
      ? Math.min(3600, Math.floor(rawRefreshSec))
      : 0;

  return {
    trustedBrokerHosts: Array.isArray(trustedBrokerHosts) ? trustedBrokerHosts : [],
    defaultBrokerUrl,
    defaultGatewayUrl,
    localPort,
    usageAlertsEnabled,
    statusBarFormat,
    usageRefreshSeconds,
  };
}

/**
 * Fetches `GET http://127.0.0.1:<port>/_agy_connect/usage` (with optional `?refresh=1`)
 * authenticated via `X-AGY-Local-Secret` when reusing an external standalone `agy-connect` Go daemon.
 *
 * @param {number} port
 * @param {string} localSecret
 * @param {{ refresh?: boolean, timeoutMs?: number }} [options={}]
 * @returns {Promise<any | null>}
 */
function fetchExternalDaemonUsage(port, localSecret, { refresh = false, timeoutMs = 4000 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(null);
  }
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    return Promise.resolve(null);
  }
  const reqPath = refresh ? '/_agy_connect/usage?refresh=1' : '/_agy_connect/usage';
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-AGY-Local-Secret': localSecret.trim(),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        const maxBytes = 2 * 1024 * 1024;
        res.on('data', (c) => {
          total += c.length;
          if (total <= maxBytes) chunks.push(c);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (parsed && typeof parsed === 'object' && parsed.ok === true) {
              resolve(parsed);
              return;
            }
          } catch {
            // Ignore malformed JSON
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

    const resp = await postJsonBuiltin(
      endpoint,
      payload,
      { DPoP: dpopProof, 'X-AGY-Client-Version': EXTENSION_VERSION },
      30 * 1000,
    );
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

function validateProfileName(rawName) {
  const cleaned = String(rawName || '').trim();
  if (!PROFILE_NAME_RE.test(cleaned)) {
    throw new Error(
      `Invalid profile name "${rawName}": must be 1-32 characters matching [a-z0-9_-].`,
    );
  }
  return cleaned;
}

function normalizeProfileName(rawName) {
  const cleaned = String(rawName || '').trim();
  if (!cleaned) return DEFAULT_PROFILE_NAME;
  return validateProfileName(cleaned);
}

function parseRawCredentialsJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.deviceId &&
      parsed.privateJwk &&
      parsed.refreshToken
    ) {
      return sanitizePersistedCredentials(parsed);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Loads the multi-profile credential store from VS Code SecretStorage, seamlessly migrating
 * legacy single-profile `agyConnect.credentials.v1` entries into the `"default"` profile.
 */
async function loadProfileStore(context) {
  let rawProfiles = null;
  if (context && context.secrets && typeof context.secrets.get === 'function') {
    rawProfiles = await context.secrets.get(PROFILES_SECRET_KEY);
  }
  let store = {
    version: 1,
    activeProfile: DEFAULT_PROFILE_NAME,
    profiles: {},
  };
  let hadProfileStore = false;

  if (rawProfiles) {
    try {
      const parsed = JSON.parse(rawProfiles);
      if (parsed && typeof parsed === 'object') {
        hadProfileStore = true;
        if (typeof parsed.activeProfile === 'string' && PROFILE_NAME_RE.test(parsed.activeProfile.trim())) {
          store.activeProfile = parsed.activeProfile.trim();
        }
        if (parsed.profiles && typeof parsed.profiles === 'object' && !Array.isArray(parsed.profiles)) {
          for (const [key, val] of Object.entries(parsed.profiles)) {
            if (!PROFILE_NAME_RE.test(key)) continue;
            if (val && typeof val === 'object' && val.deviceId && val.privateJwk && val.refreshToken) {
              store.profiles[key] = sanitizePersistedCredentials(val);
            }
          }
        }
      }
    } catch {
      hadProfileStore = false;
    }
  }

  let migratedFromLegacy = false;
  if (!hadProfileStore && context && context.secrets && typeof context.secrets.get === 'function') {
    const legacyRaw = await context.secrets.get(CREDENTIALS_SECRET_KEY);
    const legacyCreds = parseRawCredentialsJson(legacyRaw);
    if (legacyCreds) {
      store.activeProfile = DEFAULT_PROFILE_NAME;
      store.profiles[DEFAULT_PROFILE_NAME] = legacyCreds;
      migratedFromLegacy = true;
      await context.secrets.store(PROFILES_SECRET_KEY, JSON.stringify(store));
    }
  } else if (
    store.activeProfile === DEFAULT_PROFILE_NAME &&
    !store.profiles[DEFAULT_PROFILE_NAME] &&
    context &&
    context.secrets &&
    typeof context.secrets.get === 'function'
  ) {
    const legacyRaw = await context.secrets.get(CREDENTIALS_SECRET_KEY);
    const legacyCreds = parseRawCredentialsJson(legacyRaw);
    if (legacyCreds) {
      store.profiles[DEFAULT_PROFILE_NAME] = legacyCreds;
      migratedFromLegacy = true;
      await context.secrets.store(PROFILES_SECRET_KEY, JSON.stringify(store));
    }
  }

  return {
    ...store,
    migratedFromLegacy,
  };
}

async function saveProfileStore(context, store) {
  const normalizedActive = normalizeProfileName(store.activeProfile);
  const sanitizedProfiles = {};
  if (store.profiles && typeof store.profiles === 'object') {
    for (const [k, v] of Object.entries(store.profiles)) {
      if (!PROFILE_NAME_RE.test(k) || !v) continue;
      sanitizedProfiles[k] = sanitizePersistedCredentials(v);
    }
  }
  const payload = {
    version: 1,
    activeProfile: normalizedActive,
    profiles: sanitizedProfiles,
  };
  await context.secrets.store(PROFILES_SECRET_KEY, JSON.stringify(payload));

  // Mirror active profile into legacy CREDENTIALS_SECRET_KEY for 100% backward compatibility.
  const activeEntry = sanitizedProfiles[normalizedActive] || null;
  if (activeEntry) {
    await context.secrets.store(CREDENTIALS_SECRET_KEY, JSON.stringify(activeEntry));
  } else {
    await context.secrets.delete(CREDENTIALS_SECRET_KEY);
  }
  return payload;
}

async function loadStoredCredentials(context, profileName = null) {
  const store = await loadProfileStore(context);
  const target = profileName ? normalizeProfileName(profileName) : store.activeProfile;
  if (!profileName) {
    activeProfileName = store.activeProfile;
  }
  return store.profiles[target] || null;
}

async function saveStoredCredentials(context, creds, profileName = null) {
  const store = await loadProfileStore(context);
  const target = profileName ? normalizeProfileName(profileName) : store.activeProfile;
  const sanitized = sanitizePersistedCredentials(creds);
  store.profiles[target] = sanitized;
  store.activeProfile = target;
  await saveProfileStore(context, store);
  activeProfileName = target;
  return sanitized;
}

async function saveProfileCredentials(context, profileName, creds, { setActive = true } = {}) {
  const target = validateProfileName(profileName);
  const store = await loadProfileStore(context);
  const sanitized = sanitizePersistedCredentials(creds);
  store.profiles[target] = sanitized;
  if (setActive) {
    store.activeProfile = target;
    activeProfileName = target;
  }
  await saveProfileStore(context, store);
  return sanitized;
}

async function listProfiles(context) {
  const store = await loadProfileStore(context);
  const nameSet = new Set([DEFAULT_PROFILE_NAME, store.activeProfile, ...Object.keys(store.profiles)]);
  const sortedNames = [...nameSet].sort((a, b) => {
    if (a === DEFAULT_PROFILE_NAME) return -1;
    if (b === DEFAULT_PROFILE_NAME) return 1;
    return a.localeCompare(b);
  });
  return {
    activeProfile: store.activeProfile,
    migratedFromLegacy: store.migratedFromLegacy,
    profiles: sortedNames.map((name) => {
      const entry = store.profiles[name] || null;
      return {
        name,
        active: name === store.activeProfile,
        enrolled: Boolean(entry),
        userEmail: entry ? entry.userEmail : '',
        teamName: entry ? entry.teamName : '',
        gatewayUrl: entry ? entry.gatewayUrl : '',
        brokerUrl: entry ? entry.brokerUrl : '',
        deviceId: entry ? entry.deviceId : '',
      };
    }),
  };
}

async function switchProfile(context, profileName, options = {}) {
  const target = validateProfileName(profileName);
  const store = await loadProfileStore(context);
  store.activeProfile = target;
  await saveProfileStore(context, store);
  activeProfileName = target;

  const targetCreds = store.profiles[target] || null;
  await stopActiveProxy();
  lastAuthError = null;
  latestUsageSnapshot = null;
  externalAlertEvaluator.reset();

  if (targetCreds) {
    const started = await ensureLoopbackProxyRunning(context, targetCreds, null, 0, {
      homeDir: options.homeDir || activeHomeDir || os.homedir(),
      forceConfigUpdate: true,
    });
    return { activeProfile: target, creds: targetCreds, started };
  }

  activeCreds = null;
  const cfg = getExtensionConfig();
  updateStatusBar('disconnected', null, cfg.localPort);
  if (usageViewProvider) {
    usageViewProvider.refresh();
  }
  return { activeProfile: target, creds: null, started: null };
}

async function deleteProfile(context, profileName, options = {}) {
  const target = validateProfileName(profileName);
  const store = await loadProfileStore(context);
  const existed = Object.prototype.hasOwnProperty.call(store.profiles, target);
  delete store.profiles[target];

  const wasActive = store.activeProfile === target;
  const remainingNames = Object.keys(store.profiles);
  if (wasActive) {
    store.activeProfile = remainingNames.includes(DEFAULT_PROFILE_NAME)
      ? DEFAULT_PROFILE_NAME
      : remainingNames[0] || DEFAULT_PROFILE_NAME;
    activeProfileName = store.activeProfile;
  }

  if (remainingNames.length === 0) {
    await context.secrets.delete(PROFILES_SECRET_KEY);
    await context.secrets.delete(CREDENTIALS_SECRET_KEY);
  } else {
    await saveProfileStore(context, store);
  }

  if (wasActive) {
    const nextCreds = store.profiles[store.activeProfile] || null;
    await stopActiveProxy();
    lastAuthError = null;
    latestUsageSnapshot = null;
    externalAlertEvaluator.reset();
    if (nextCreds) {
      await ensureLoopbackProxyRunning(context, nextCreds, null, 0, {
        homeDir: options.homeDir || activeHomeDir || os.homedir(),
        forceConfigUpdate: true,
      });
    } else {
      activeCreds = null;
      const cfg = getExtensionConfig();
      updateStatusBar('disconnected', null, cfg.localPort);
      if (usageViewProvider) {
        usageViewProvider.refresh();
      }
    }
  }

  return {
    deleted: existed,
    activeProfile: store.activeProfile,
  };
}

// ---------------------------------------------------------------------------
// SemVer Comparison & Non-Intrusive Session Update Check
// ---------------------------------------------------------------------------

function parseSemver(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return null;
  const noV = cleaned.startsWith('v') || cleaned.startsWith('V') ? cleaned.slice(1) : cleaned;
  const noBuild = noV.split('+')[0];
  const dashIdx = noBuild.indexOf('-');
  const coreStr = dashIdx >= 0 ? noBuild.slice(0, dashIdx) : noBuild;
  const preStr = dashIdx >= 0 ? noBuild.slice(dashIdx + 1).trim() : '';
  const parts = coreStr.split('.');
  if (parts.length < 1 || parts.length > 3) return null;
  const nums = [0, 0, 0];
  for (let i = 0; i < parts.length; i += 1) {
    if (!/^\d+$/.test(parts[i])) return null;
    nums[i] = Number.parseInt(parts[i], 10);
  }
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease: preStr ? preStr.split('.') : [],
  };
}

/**
 * Compares two SemVer 2.0.0 strings. Returns -1 if a < b, 0 if a === b, +1 if a > b.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const na = String(a || '').trim().replace(/^[vV]/, '');
    const nb = String(b || '').trim().replace(/^[vV]/, '');
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) {
      const diff = Number.parseInt(ia, 10) - Number.parseInt(ib, 10);
      return diff < 0 ? -1 : 1;
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

/**
 * Evaluates current extension version against a `/agy-broker/setup/manifest` response.
 */
function evaluateUpdateStatus(currentVersion, manifest) {
  const cur = String(currentVersion || EXTENSION_VERSION).trim();
  const latestVersion =
    manifest && typeof manifest.latestVersion === 'string' && manifest.latestVersion.trim()
      ? manifest.latestVersion.trim()
      : null;
  const rawMin =
    manifest && typeof manifest.minSupportedVersion === 'string' && manifest.minSupportedVersion.trim()
      ? manifest.minSupportedVersion.trim()
      : manifest && typeof manifest.minClientVersion === 'string' && manifest.minClientVersion.trim()
        ? manifest.minClientVersion.trim()
        : manifest && typeof manifest.minimumVersion === 'string' && manifest.minimumVersion.trim()
          ? manifest.minimumVersion.trim()
          : null;

  const belowMinimum = Boolean(rawMin && compareSemver(cur, rawMin) < 0);
  const updateAvailable = Boolean(latestVersion && compareSemver(cur, latestVersion) < 0);

  let downloadUrl = null;
  if (manifest && Array.isArray(manifest.artifacts)) {
    const vsixArt = manifest.artifacts.find(
      (a) => a && (a.kind === 'vsix' || a.id === 'extension-vsix') && typeof a.downloadUrl === 'string' && a.downloadUrl.trim(),
    );
    if (vsixArt) {
      downloadUrl = vsixArt.downloadUrl.trim();
    }
  }
  if (!downloadUrl && manifest && typeof manifest.controlPlaneUrl === 'string' && manifest.controlPlaneUrl.trim()) {
    downloadUrl = manifest.controlPlaneUrl.trim();
  } else if (!downloadUrl && manifest && typeof manifest.gatewayUrl === 'string' && manifest.gatewayUrl.trim()) {
    downloadUrl = manifest.gatewayUrl.trim();
  }

  return {
    status: belowMinimum ? 'required' : updateAvailable ? 'available' : 'up_to_date',
    currentVersion: cur,
    latestVersion,
    minSupportedVersion: rawMin,
    updateAvailable,
    belowMinimum,
    downloadUrl,
  };
}

function resolveManifestUrl(creds = null, cfg = null) {
  const gw = creds && typeof creds.gatewayUrl === 'string' ? creds.gatewayUrl.trim().replace(/\/+$/, '') : '';
  if (gw) {
    return `${gw}/agy-broker/setup/manifest`;
  }
  const broker = creds && typeof creds.brokerUrl === 'string' ? creds.brokerUrl.trim().replace(/\/+$/, '') : '';
  if (broker) {
    if (broker.endsWith('/agy-broker')) return `${broker}/setup/manifest`;
    if (broker.endsWith('/api/v1/broker')) return `${broker.slice(0, -'/broker'.length)}/setup/manifest`;
    return `${broker}/setup/manifest`;
  }
  const defGw = cfg && typeof cfg.defaultGatewayUrl === 'string' ? cfg.defaultGatewayUrl.trim().replace(/\/+$/, '') : '';
  if (defGw) {
    return `${defGw}/agy-broker/setup/manifest`;
  }
  const defBroker = cfg && typeof cfg.defaultBrokerUrl === 'string' ? cfg.defaultBrokerUrl.trim().replace(/\/+$/, '') : '';
  if (defBroker) {
    if (defBroker.endsWith('/agy-broker')) return `${defBroker}/setup/manifest`;
    if (defBroker.endsWith('/api/v1/broker')) return `${defBroker.slice(0, -'/broker'.length)}/setup/manifest`;
    return `${defBroker}/setup/manifest`;
  }
  return null;
}

function getJsonBuiltin(targetUrl, extraHeaders = {}, timeoutMs = UPDATE_CHECK_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-AGY-Client-Version': EXTENSION_VERSION,
          ...extraHeaders,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        const maxRespBytes = 1024 * 1024;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= maxRespBytes) chunks.push(chunk);
        });
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = bodyText.trim() ? JSON.parse(bodyText) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode || 0, bodyText, json });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Manifest check timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Performs a non-intrusive background update check (once per session) against
 * `/agy-broker/setup/manifest`, showing a calm info toast when a newer version is
 * available or a warning toast when below `minSupportedVersion`.
 */
async function checkForUpdatesOnce(context, options = {}) {
  if (updateCheckDoneThisSession && !options.force) {
    return { skipped: true, reason: 'already_checked' };
  }

  const cfg = getExtensionConfig();
  const creds = options.creds !== undefined ? options.creds : activeCreds;
  const manifestUrl = options.manifestUrl || resolveManifestUrl(creds, cfg);
  if (!manifestUrl) {
    return { skipped: true, reason: 'no_manifest_url' };
  }

  updateCheckDoneThisSession = true;

  let manifest = null;
  try {
    if (typeof options.fetchManifest === 'function') {
      manifest = await options.fetchManifest(manifestUrl);
    } else {
      const resp = await getJsonBuiltin(manifestUrl, {}, options.timeoutMs || UPDATE_CHECK_TIMEOUT_MS);
      if (resp.statusCode >= 200 && resp.statusCode < 300 && resp.json && typeof resp.json === 'object') {
        manifest = resp.json;
      }
    }
  } catch (err) {
    logMessage('INFO', `Background update check skipped: ${err instanceof Error ? err.message : String(err)}`);
    return { skipped: true, reason: 'fetch_failed' };
  }

  if (!manifest || typeof manifest !== 'object') {
    return { skipped: true, reason: 'empty_manifest' };
  }

  const evaluation = evaluateUpdateStatus(options.currentVersion || EXTENSION_VERSION, manifest);
  const openDownload = async () => {
    if (!evaluation.downloadUrl) return;
    try {
      const validated = validateEndpointUrl(evaluation.downloadUrl, 'updateDownloadUrl', {
        allowInsecureLocalhost: Boolean(options.allowInsecureLocalhost),
      });
      if (vscode.env && typeof vscode.env.openExternal === 'function') {
        await vscode.env.openExternal(vscode.Uri.parse(validated.url));
      }
    } catch {
      // Never throw on invalid update URL
    }
  };

  if (evaluation.belowMinimum) {
    const targetVer = evaluation.latestVersion || evaluation.minSupportedVersion;
    const msg = `Antigravity Connect v${evaluation.currentVersion} is below the minimum supported version (v${evaluation.minSupportedVersion}). Please update to v${targetVer}.`;
    const actions = evaluation.downloadUrl ? ['Download Update'] : [];
    const choice = await vscode.window.showWarningMessage(msg, ...actions);
    if (choice === 'Download Update') {
      await openDownload();
    }
  } else if (evaluation.updateAvailable) {
    const msg = `Antigravity Connect v${evaluation.latestVersion} is available (current: v${evaluation.currentVersion}).`;
    const actions = evaluation.downloadUrl ? ['View Update'] : [];
    const choice = await vscode.window.showInformationMessage(msg, ...actions);
    if (choice === 'View Update') {
      await openDownload();
    }
  }

  return { skipped: false, ...evaluation, manifestUrl };
}

function renderAsciiBar(pct, width = 10) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`;
}

function formatCapShort(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '';
  return Math.abs(usd - Math.round(usd)) < 0.005 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
}

function formatPctShort(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '';
  return pct >= 100 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

/**
 * Pure presentation helper computing status bar text, tooltip, severity background, and click
 * command across disconnected, connecting, re-enroll, connected (initial), and live usage states.
 *
 * @param {{
 *   state: 'disconnected' | 'connecting' | 're_enroll' | 'connected',
 *   creds?: any,
 *   port?: number,
 *   authError?: any,
 *   snapshot?: any,
 *   externalDaemon?: boolean,
 *   format?: 'detailed' | 'compact' | 'minimal',
 *   nowMs?: number
 * }} params
 */
function formatStatusBarPresentation({
  state,
  creds = null,
  port = DEFAULT_PORT,
  authError = null,
  snapshot = null,
  externalDaemon = false,
  format = 'detailed',
  profileName = DEFAULT_PROFILE_NAME,
  nowMs = Date.now(),
}) {
  if (state === 'connecting') {
    return {
      text: '$(sync~spin) AI Grant: Connecting...',
      tooltipText: 'Completing zero-key-exposure Antigravity enrollment...',
      tooltipMarkdown: null,
      backgroundColorId: null,
      command: 'agyConnect.status',
    };
  }

  if (state === 're_enroll') {
    const err = authError;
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
    lines.push('Click to re-enroll this workstation.');

    return {
      text: '$(warning) AI Grant: Re-enroll Required',
      tooltipText: lines.join('\n'),
      tooltipMarkdown: null,
      backgroundColorId: 'statusBarItem.errorBackground',
      command: 'agyConnect.connectWithCode',
    };
  }

  if (state === 'connected' && creds) {
    const cloud = snapshot && snapshot.cloud ? snapshot.cloud : null;
    const local = snapshot && snapshot.localSession ? snapshot.localSession : null;
    const cloudMonthly = cloud && cloud.limits ? cloud.limits.monthly : null;
    const cloudDaily = cloud && cloud.limits ? cloud.limits.daily : null;
    const cloudTeam = cloud && cloud.limits ? cloud.limits.teamMonthly : null;

    const hasHeaderSpend = Boolean(
      local &&
        (typeof local.lastHeaderSpendUsd === 'number' ||
          typeof local.lastHeaderDailySpendUsd === 'number'),
    );
    const hasLocalCalls = Boolean(local && local.requestCount > 0);
    const hasUsageData = Boolean(cloudMonthly || cloudDaily || hasHeaderSpend || hasLocalCalls);

    const proxyDesc = externalDaemon
      ? `127.0.0.1:${port} (standalone daemon)`
      : `127.0.0.1:${port} (in-process DPoP)`;

    if (!hasUsageData) {
      const plainLines = [
        'Antigravity Zero-Key Connect (ES256 + DPoP)',
        `User: ${creds.userEmail || 'Unknown'}`,
      ];
      if (profileName && profileName !== DEFAULT_PROFILE_NAME) {
        plainLines.push(`Profile: ${profileName}`);
      }
      if (creds.teamName) plainLines.push(`Team / Cohort: ${creds.teamName}`);
      if (creds.cohortExpiresAt) plainLines.push(`Grant Expires: ${creds.cohortExpiresAt}`);
      plainLines.push(`Device ID: ${creds.deviceId}`);
      plainLines.push(`Proxy: ${proxyDesc}`);
      plainLines.push('Click to open Antigravity Usage Monitor.');

      return {
        text: '$(shield) AI Grant: Connected',
        tooltipText: plainLines.join('\n'),
        tooltipMarkdown: null,
        backgroundColorId: null,
        command: 'agyConnect.openUsageMonitor',
      };
    }

    // Resolve authoritative + live header monthly spend & cap
    const hdrSpend = local && typeof local.lastHeaderSpendUsd === 'number' ? local.lastHeaderSpendUsd : null;
    const hdrLimit = local && typeof local.lastHeaderLimitUsd === 'number' ? local.lastHeaderLimitUsd : null;
    const hdrPct = local && typeof local.lastHeaderPct === 'number' ? local.lastHeaderPct : null;
    const hdrDailyPct =
      local && typeof local.lastHeaderDailyPct === 'number' ? local.lastHeaderDailyPct : null;

    const cloudSpend =
      cloudMonthly && typeof cloudMonthly.spendUsd === 'number' ? cloudMonthly.spendUsd : null;
    const spendUsd =
      hdrSpend !== null && (cloudSpend === null || hdrSpend >= cloudSpend)
        ? hdrSpend
        : cloudSpend !== null
          ? cloudSpend
          : local && typeof local.estimatedSpendUsd === 'number'
            ? local.estimatedSpendUsd
            : 0;

    const uncapped = cloudMonthly
      ? Boolean(cloudMonthly.uncapped)
      : hdrLimit === null;
    const limitUsd = uncapped
      ? null
      : hdrLimit !== null && hdrLimit > 0
        ? hdrLimit
        : cloudMonthly && typeof cloudMonthly.limitUsd === 'number' && cloudMonthly.limitUsd > 0
          ? cloudMonthly.limitUsd
          : null;

    let pct = null;
    if (!uncapped) {
      if (
        hdrPct !== null &&
        (!cloudMonthly || hdrPct >= (cloudMonthly.utilizationPct || 0))
      ) {
        pct = hdrPct;
      } else if (cloudMonthly && typeof cloudMonthly.utilizationPct === 'number') {
        pct = cloudMonthly.utilizationPct;
      } else if (limitUsd !== null && limitUsd > 0) {
        pct = (spendUsd / limitUsd) * 100;
      }
    }

    const dailyPct = Math.max(
      cloudDaily && !cloudDaily.uncapped && typeof cloudDaily.utilizationPct === 'number'
        ? cloudDaily.utilizationPct
        : 0,
      hdrDailyPct || 0,
    );
    const teamPct =
      cloudTeam && !cloudTeam.uncapped && typeof cloudTeam.utilizationPct === 'number'
        ? cloudTeam.utilizationPct
        : 0;
    const maxPct = Math.max(pct || 0, dailyPct, teamPct);

    const isBlocked = Boolean(
      (local && local.lastBudgetAction === 'blocked') ||
        maxPct >= 100 ||
        (cloudMonthly && cloudMonthly.status === 'blocked') ||
        (cloudDaily && cloudDaily.status === 'blocked'),
    );
    const isDowngraded = Boolean(
      !isBlocked &&
        ((local && local.lastBudgetAction === 'downgraded') ||
          maxPct >= 90 ||
          (cloudMonthly && cloudMonthly.status === 'downgraded')),
    );
    const isWarning = !isBlocked && (isDowngraded || maxPct >= 85);

    const icon = isBlocked ? '$(error)' : isWarning ? '$(warning)' : '$(pulse)';
    const backgroundColorId = isBlocked
      ? 'statusBarItem.errorBackground'
      : isWarning
        ? 'statusBarItem.warningBackground'
        : null;

    // Append live tok/s if a call completed within the last 30s
    let tokSuffix = '';
    if (local && local.liveTokensPerSec > 0 && local.lastCallAt) {
      const lastCallMs = Date.parse(local.lastCallAt);
      if (Number.isFinite(lastCallMs) && nowMs - lastCallMs <= LIVE_SPEED_RECENCY_MS) {
        tokSuffix = ` · ${Math.round(local.liveTokensPerSec)} tok/s`;
      }
    }

    let text;
    if (format === 'minimal') {
      text =
        pct !== null
          ? `${icon} AGY ${formatPctShort(pct)}`
          : `${icon} AGY $${spendUsd.toFixed(2)}`;
    } else if (format === 'compact') {
      text =
        pct !== null
          ? `${icon} AGY $${spendUsd.toFixed(2)} (${formatPctShort(pct)})${tokSuffix}`
          : `${icon} AGY $${spendUsd.toFixed(2)}${tokSuffix}`;
    } else if (limitUsd !== null && limitUsd > 0 && pct !== null) {
      text = `${icon} AGY $${spendUsd.toFixed(2)}/${formatCapShort(limitUsd)} (${formatPctShort(pct)})${tokSuffix}`;
    } else if (spendUsd > 0 || cloudMonthly) {
      text = `${icon} AGY $${spendUsd.toFixed(2)} MTD${tokSuffix}`;
    } else {
      text = `${icon} AGY ${formatTokensCompact((local && local.totalTokens) || 0)} tok${tokSuffix}`;
    }

    // Build rich Markdown tooltip with Daily/Monthly/Team progress bars & cache hit %
    const profileSuffix =
      profileName && profileName !== DEFAULT_PROFILE_NAME ? ` · profile: \`${profileName}\`` : '';
    const mdLines = [
      `**Antigravity Usage Monitor**`,
      `${creds.userEmail || 'Developer'}${creds.teamName ? ` · ${creds.teamName}` : ''}${profileSuffix}`,
      '',
    ];
    if (cloudDaily) {
      const dStr = cloudDaily.uncapped
        ? `$${Number(cloudDaily.spendUsd || 0).toFixed(2)} (uncapped)`
        : `$${Number(cloudDaily.spendUsd || 0).toFixed(2)} / ${formatCapShort(cloudDaily.limitUsd)} \`${renderAsciiBar(cloudDaily.utilizationPct)}\` ${formatPctShort(cloudDaily.utilizationPct)}`;
      mdLines.push(`- **Daily:** ${dStr}`);
    } else if (local && typeof local.lastHeaderDailySpendUsd === 'number') {
      const dp = typeof local.lastHeaderDailyPct === 'number' ? ` \`${renderAsciiBar(local.lastHeaderDailyPct)}\` ${formatPctShort(local.lastHeaderDailyPct)}` : '';
      mdLines.push(`- **Daily:** $${local.lastHeaderDailySpendUsd.toFixed(2)}${dp}`);
    }
    if (cloudMonthly) {
      const mStr = cloudMonthly.uncapped
        ? `$${spendUsd.toFixed(2)} (uncapped)`
        : `$${spendUsd.toFixed(2)} / ${formatCapShort(limitUsd)} \`${renderAsciiBar(pct || 0)}\` ${formatPctShort(pct || 0)}`;
      mdLines.push(`- **Monthly:** ${mStr}`);
    } else if (hdrSpend !== null) {
      const mStr =
        limitUsd !== null && pct !== null
          ? `$${spendUsd.toFixed(2)} / ${formatCapShort(limitUsd)} \`${renderAsciiBar(pct)}\` ${formatPctShort(pct)}`
          : `$${spendUsd.toFixed(2)}`;
      mdLines.push(`- **Monthly:** ${mStr}`);
    }
    if (cloudTeam) {
      const tStr = cloudTeam.uncapped
        ? `$${Number(cloudTeam.spendUsd || 0).toFixed(2)} (uncapped)`
        : `$${Number(cloudTeam.spendUsd || 0).toFixed(2)} / ${formatCapShort(cloudTeam.limitUsd)} \`${renderAsciiBar(cloudTeam.utilizationPct)}\` ${formatPctShort(cloudTeam.utilizationPct)}`;
      mdLines.push(`- **Team Pool:** ${tStr}`);
    }

    const todayWin = cloud && cloud.windows ? cloud.windows.today : null;
    if (todayWin) {
      mdLines.push(
        `- **Cache Hit (Today):** ${Number(todayWin.cacheHitRatePct || 0).toFixed(1)}% · Saved $${Number(todayWin.cacheSavedUsd || 0).toFixed(2)}`,
      );
    } else if (local && local.inputTokens + local.cachedInputTokens > 0) {
      const localCachePct =
        (local.cachedInputTokens / (local.inputTokens + local.cachedInputTokens)) * 100;
      mdLines.push(`- **Cache Hit (Session):** ${localCachePct.toFixed(1)}%`);
    }

    mdLines.push('');
    mdLines.push(`Proxy: \`${proxyDesc}\``);
    mdLines.push('');
    mdLines.push('_Click to open Antigravity Usage Monitor_');

    const mdJoined = mdLines.join('\n');
    return {
      text,
      tooltipText: mdJoined,
      tooltipMarkdown: mdJoined,
      backgroundColorId,
      command: 'agyConnect.openUsageMonitor',
    };
  }

  return {
    text: '$(shield) AI Grant: Disconnected',
    tooltipText: 'Antigravity Zero-Key Connect — click to sign in or check status',
    tooltipMarkdown: null,
    backgroundColorId: null,
    command: 'agyConnect.connect',
  };
}

function updateStatusBar(state, creds = null, port = DEFAULT_PORT, authError = null) {
  if (!statusBarItem) return;
  const cfg = getExtensionConfig();
  const pres = formatStatusBarPresentation({
    state,
    creds,
    port,
    authError: authError || (state === 're_enroll' ? lastAuthError : null),
    snapshot: latestUsageSnapshot,
    externalDaemon: externalDaemonHealthy,
    format: cfg.statusBarFormat,
    profileName: activeProfileName,
  });

  statusBarItem.text = pres.text;
  statusBarItem.command = pres.command;
  if (pres.tooltipMarkdown && typeof vscode.MarkdownString === 'function') {
    const md = new vscode.MarkdownString(pres.tooltipMarkdown);
    md.isTrusted = false;
    statusBarItem.tooltip = md;
  } else {
    statusBarItem.tooltip = pres.tooltipText;
  }
  if (pres.backgroundColorId && typeof vscode.ThemeColor === 'function') {
    statusBarItem.backgroundColor = new vscode.ThemeColor(pres.backgroundColorId);
  } else {
    statusBarItem.backgroundColor = undefined;
  }
  statusBarItem.show();
}

function refreshUsageUi() {
  if (usageViewProvider) {
    usageViewProvider.refresh();
  }
  if (lastAuthError) {
    updateStatusBar('re_enroll', activeCreds, activePort, lastAuthError);
  } else if (activeCreds && ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy)) {
    updateStatusBar('connected', activeCreds, activePort);
  } else {
    updateStatusBar('disconnected', null, activePort);
  }
}

function maybeNotifyThresholdAlert(context, snapshot, evaluator = null) {
  if (!snapshot) return null;
  const evalObj =
    evaluator ||
    (activeProxy && activeProxy.usageTracker ? activeProxy.usageTracker : null);
  const alert = evalObj
    ? typeof evalObj.evaluateThresholdAlert === 'function'
      ? evalObj.evaluateThresholdAlert(snapshot)
      : typeof evalObj.evaluate === 'function'
        ? evalObj.evaluate(snapshot)
        : null
    : null;
  if (!alert) return null;

  const cfg = getExtensionConfig();
  if (!cfg.usageAlertsEnabled) {
    return null;
  }

  const actions = ['Open Usage Monitor', 'Request Top-Up'];
  let toastPromise;
  if (alert.severity === 'error') {
    toastPromise = vscode.window.showErrorMessage(alert.message, ...actions);
  } else if (alert.severity === 'warning') {
    toastPromise = vscode.window.showWarningMessage(alert.message, ...actions);
  } else {
    toastPromise = vscode.window.showInformationMessage(alert.message, ...actions);
  }

  Promise.resolve(toastPromise)
    .then((choice) => {
      if (choice === 'Open Usage Monitor') {
        return handleOpenUsageMonitor(context);
      }
      if (choice === 'Request Top-Up') {
        return handleRequestTopUp(context);
      }
      return undefined;
    })
    .catch(() => {
      // Ignore notification action errors
    });

  return alert;
}

function stopExternalUsagePoller() {
  if (externalUsageTimer) {
    clearTimeout(externalUsageTimer);
    externalUsageTimer = null;
  }
}

function startExternalUsagePoller(context, creds, port, homeDir, initialDelayMs = INITIAL_USAGE_POLL_DELAY_MS) {
  stopExternalUsagePoller();

  const scheduleNext = (delayMs) => {
    stopExternalUsagePoller();
    externalUsageTimer = setTimeout(async () => {
      externalUsageTimer = null;
      if (!externalDaemonHealthy || activePort !== port) return;
      try {
        await pollExternalDaemonOnce(context, creds, port, homeDir, { refresh: false });
      } catch {
        // Ignore transient poll errors
      }
      if (externalDaemonHealthy && activePort === port) {
        const cfg = getExtensionConfig();
        const overrideMs = cfg.usageRefreshSeconds > 0 ? cfg.usageRefreshSeconds * 1000 : null;
        const adaptiveMs = computeAdaptivePollIntervalMs({
          snapshot: latestUsageSnapshot,
          overrideIntervalMs: overrideMs,
        });
        const nextDelay = overrideMs
          ? overrideMs
          : Math.min(EXTERNAL_DAEMON_POLL_MAX_MS, adaptiveMs);
        scheduleNext(nextDelay);
      }
    }, delayMs);
    if (typeof externalUsageTimer.unref === 'function') {
      externalUsageTimer.unref();
    }
  };

  scheduleNext(initialDelayMs);
}

async function pollExternalDaemonOnce(context, creds, port, homeDir, { refresh = false } = {}) {
  let localSecret = await context.secrets.get(LOCAL_SECRET_KEY);
  if (!localSecret) {
    localSecret = readConfiguredLocalSecret({ homeDir });
  }
  if (!localSecret) {
    return null;
  }
  const snap = await fetchExternalDaemonUsage(port, localSecret, { refresh });
  if (snap) {
    latestUsageSnapshot = snap;
    refreshUsageUi();
    maybeNotifyThresholdAlert(context, snap, externalAlertEvaluator);
  }
  return snap;
}

async function stopActiveProxy() {
  stopExternalUsagePoller();
  if (usageUnsubscribe) {
    try {
      usageUnsubscribe();
    } catch {
      // Ignore unsubscribe error
    }
    usageUnsubscribe = null;
  }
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
  latestUsageSnapshot = null;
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
        activeCreds = creds;
        activeHomeDir = homeDir;
        latestUsageSnapshot = null;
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
        startExternalUsagePoller(context, creds, localPort, homeDir);
        if (usageViewProvider) {
          usageViewProvider.refresh();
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
      clientVersion: EXTENSION_VERSION,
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
        if (usageViewProvider) {
          usageViewProvider.refresh();
        }
      },
      onAuthRecovered: () => {
        if (lastAuthError) {
          lastAuthError = null;
          logMessage('INFO', 'Broker token refresh recovered.');
          updateStatusBar('connected', creds, (createdProxy && createdProxy.port) || activePort);
          if (usageViewProvider) {
            usageViewProvider.refresh();
          }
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
  activeCreds = creds;
  activeHomeDir = homeDir;
  externalDaemonHealthy = false;
  lastAuthError = null;
  latestUsageSnapshot = proxy.getUsageSnapshot();

  if (proxy.usageTracker) {
    usageUnsubscribe = proxy.usageTracker.subscribe((snap) => {
      latestUsageSnapshot = snap;
      refreshUsageUi();
      maybeNotifyThresholdAlert(context, snap, proxy.usageTracker);
    });
    const cfgNow = getExtensionConfig();
    const overrideIntervalMs =
      cfgNow.usageRefreshSeconds > 0 ? cfgNow.usageRefreshSeconds * 1000 : null;
    proxy.usageTracker.startPolling({
      initialDelayMs: INITIAL_USAGE_POLL_DELAY_MS,
      overrideIntervalMs,
    });
  }

  updateStatusBar('connected', creds, started.port);
  if (usageViewProvider) {
    usageViewProvider.refresh();
  }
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

    const creds = await saveStoredCredentials(
      context,
      {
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
      },
      options.profileName || null,
    );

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

async function handleSwitchProfile(context, options = {}) {
  const { activeProfile, profiles } = await listProfiles(context);
  const items = profiles.map((p) => {
    const icon = p.active ? '$(check)' : '$(layers)';
    const activeSuffix = p.active ? ' (active)' : '';
    const desc = p.enrolled
      ? `${p.userEmail || p.deviceId}${p.gatewayUrl ? ` · ${p.gatewayUrl}` : ''}`
      : 'Not enrolled';
    return {
      label: `${icon} ${p.name}${activeSuffix}`,
      description: desc,
      action: 'select',
      profileName: p.name,
    };
  });

  items.push({
    label: '$(add) Add / Enroll New Profile...',
    description: 'Create a named gateway profile ([a-z0-9_-]{1,32}) and enroll',
    action: 'add',
  });

  const deletable = profiles.filter((p) => p.enrolled);
  if (deletable.length > 0) {
    items.push({
      label: '$(trash) Delete a Profile...',
      description: 'Remove saved credentials for a profile from SecretStorage',
      action: 'delete',
    });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Antigravity Connect: Switch Gateway Profile',
    placeHolder: `Active profile: ${activeProfile} — choose a profile or create a new one`,
  });
  if (!picked) return null;

  if (picked.action === 'select') {
    const res = await switchProfile(context, picked.profileName, options);
    if (res.creds) {
      vscode.window.showInformationMessage(
        `Antigravity Connect: Switched to profile "${res.activeProfile}" (${res.creds.gatewayUrl}).`,
      );
    } else {
      vscode.window.showInformationMessage(
        `Antigravity Connect: Active profile set to "${res.activeProfile}". Sign in to enroll this profile.`,
      );
    }
    return res;
  }

  if (picked.action === 'add') {
    const newName = await vscode.window.showInputBox({
      title: 'Antigravity Connect: New Profile Name',
      prompt: 'Enter a profile name (1-32 lowercase letters, digits, underscores, or hyphens)',
      placeHolder: 'staging',
      ignoreFocusOut: true,
      validateInput: (val) => {
        try {
          validateProfileName(val);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    });
    if (!newName) return null;
    const validated = validateProfileName(newName);
    return handleConnectWithCode(context, { ...options, profileName: validated });
  }

  if (picked.action === 'delete') {
    const target = await vscode.window.showQuickPick(
      deletable.map((p) => ({
        label: `$(trash) ${p.name}${p.active ? ' (active)' : ''}`,
        description: p.gatewayUrl || p.userEmail || '',
        profileName: p.name,
      })),
      {
        title: 'Antigravity Connect: Delete Profile',
        placeHolder: 'Select the profile credentials to remove',
      },
    );
    if (!target) return null;
    const delRes = await deleteProfile(context, target.profileName, options);
    vscode.window.showInformationMessage(
      `Antigravity Connect: Removed profile "${target.profileName}" (active: "${delRes.activeProfile}").`,
    );
    return delRes;
  }

  return null;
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
      label: `$(layers) Switch Gateway Profile (active: ${activeProfileName})`,
      description: 'Store or switch between named Antigravity gateway profiles',
      action: 'profile',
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
  } else if (picked.action === 'profile') {
    await handleSwitchProfile(context);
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

async function handleOpenUsageMonitor(context, options = {}) {
  const openAsPanel = Boolean(options && options.asPanel);
  let openedSidebar = false;
  if (!openAsPanel && vscode.commands && typeof vscode.commands.executeCommand === 'function') {
    try {
      await vscode.commands.executeCommand('workbench.view.extension.agyConnect');
      openedSidebar = true;
    } catch {
      openedSidebar = false;
    }
  }
  if (!openedSidebar && usageViewProvider) {
    openUsagePanel({ vscodeApi: vscode, provider: usageViewProvider });
  }
  // Trigger a non-blocking background refresh if connected
  handleRefreshUsage(context, { force: false }).catch(() => {});
}

async function handleRefreshUsage(context, { force = true } = {}) {
  const creds = activeCreds || (await loadStoredCredentials(context));
  if (!creds) {
    latestUsageSnapshot = null;
    refreshUsageUi();
    return null;
  }

  if (externalDaemonHealthy) {
    return pollExternalDaemonOnce(context, creds, activePort, activeHomeDir, { refresh: force });
  }

  if (activeProxy && activeProxy.usageTracker) {
    const snap = await activeProxy.usageTracker.refreshCloud({ force });
    latestUsageSnapshot = snap;
    refreshUsageUi();
    return snap;
  }

  return latestUsageSnapshot;
}

const VALID_TOPUP_SCOPES = new Set(['user', 'team', 'bu']);

/**
 * Normalizes any scope hint (e.g. `user_monthly`, `team_monthly`, `bu_monthly`, `user`)
 * into a Control Plane top-up `scopeType` (`user` | `team` | `bu`).
 * @param {string | null | undefined} rawScope
 * @returns {'user' | 'team' | 'bu'}
 */
function normalizeTopUpScopeType(rawScope) {
  const s = String(rawScope || '').trim().toLowerCase();
  if (s === 'team' || s.startsWith('team_')) return 'team';
  if (s === 'bu' || s.startsWith('bu_')) return 'bu';
  return 'user';
}

/**
 * Resolves the broker API base URL for DPoP `/token` and `/me/topups` calls.
 * Prefers `creds.brokerUrl`, falling back to `<creds.gatewayUrl>/agy-broker`.
 * @param {any} creds
 * @returns {string}
 */
function resolveBrokerBaseUrl(creds) {
  if (creds && typeof creds.brokerUrl === 'string' && creds.brokerUrl.trim()) {
    return creds.brokerUrl.trim().replace(/\/+$/, '');
  }
  if (creds && typeof creds.gatewayUrl === 'string' && creds.gatewayUrl.trim()) {
    return `${creds.gatewayUrl.trim().replace(/\/+$/, '')}/agy-broker`;
  }
  return '';
}

/**
 * Builds and validates the Developer Portal top-up deep link URL using query params
 * (`?mode=portal&action=topup`, plus optional `&scope=...`) instead of legacy `#topup` hashes.
 *
 * @param {{
 *   cloudLinks?: { topUpUrl?: string, portalUrl?: string } | null,
 *   creds?: { controlPlaneUrl?: string | null, brokerUrl?: string | null } | null,
 *   defaultBrokerUrl?: string,
 *   scope?: string | null,
 *   allowInsecureLocalhost?: boolean
 * }} params
 * @returns {string}
 */
function buildTopUpPortalUrl({
  cloudLinks = null,
  creds = null,
  defaultBrokerUrl = '',
  scope = null,
  allowInsecureLocalhost = false,
} = {}) {
  let rawBase = '';
  if (cloudLinks && typeof cloudLinks.topUpUrl === 'string' && cloudLinks.topUpUrl.trim()) {
    rawBase = cloudLinks.topUpUrl.trim();
  } else if (cloudLinks && typeof cloudLinks.portalUrl === 'string' && cloudLinks.portalUrl.trim()) {
    rawBase = `${cloudLinks.portalUrl.trim().replace(/\/+$/, '')}/`;
  } else if (creds && typeof creds.controlPlaneUrl === 'string' && creds.controlPlaneUrl.trim()) {
    rawBase = `${creds.controlPlaneUrl.trim().replace(/\/+$/, '')}/`;
  } else if (creds && typeof creds.brokerUrl === 'string' && creds.brokerUrl.trim()) {
    try {
      rawBase = `${new URL(creds.brokerUrl.trim()).origin}/`;
    } catch {
      rawBase = '';
    }
  } else if (typeof defaultBrokerUrl === 'string' && defaultBrokerUrl.trim()) {
    try {
      rawBase = `${new URL(defaultBrokerUrl.trim()).origin}/`;
    } catch {
      rawBase = '';
    }
  }

  if (!rawBase) {
    return '';
  }

  if (/[\x00-\x1f\x7f]/.test(rawBase)) {
    throw new Error('Top-up portal URL contains forbidden control characters');
  }

  const parsed = new URL(rawBase);
  // Migrate legacy `#topup` fragment URLs from older servers to `?mode=portal&action=topup`.
  if (parsed.hash && parsed.hash.toLowerCase() === '#topup') {
    parsed.hash = '';
  } else if (parsed.hash) {
    throw new Error('Top-up portal URL must not contain a fragment');
  }
  if (!parsed.pathname) {
    parsed.pathname = '/';
  }
  parsed.searchParams.set('mode', 'portal');
  parsed.searchParams.set('action', 'topup');

  const cleanedScope = typeof scope === 'string' ? scope.trim() : '';
  if (cleanedScope) {
    parsed.searchParams.set('scope', cleanedScope);
  }

  const validated = validateEndpointUrl(parsed.toString(), 'topUpUrl', {
    allowInsecureLocalhost,
  });
  return validated.url;
}

/**
 * Refreshes a short-lived `agy_bt_<jwt>` access token directly against `<brokerBase>/token`
 * using ES256 DPoP (`X-AGY-Client-Version` attached) when no in-process `activeProxy` is active.
 */
async function refreshBrokerTokenDirect({
  creds,
  context = null,
  postJson = postJsonBuiltin,
  nowFn = () => Date.now(),
  timeoutMs = 15 * 1000,
}) {
  const brokerBase = resolveBrokerBaseUrl(creds);
  if (!brokerBase) {
    throw new Error('Missing brokerUrl or gatewayUrl in stored credentials');
  }
  if (!creds || !creds.deviceId || !creds.refreshToken || !creds.privateJwk || !creds.publicJwk) {
    throw new Error('Stored DPoP credentials are incomplete; re-enroll this workstation');
  }

  const candidatePaths = ['/token', '/token/refresh'];
  let lastError = null;
  for (let i = 0; i < candidatePaths.length; i += 1) {
    const endpoint = `${brokerBase}${candidatePaths[i]}`;
    const dpopProof = createDpopProof({
      privateJwk: creds.privateJwk,
      publicJwk: creds.publicJwk,
      method: 'POST',
      url: endpoint,
      nowSec: Math.floor(nowFn() / 1000),
    });

    const resp = await postJson(
      endpoint,
      {
        deviceId: creds.deviceId,
        refreshToken: creds.refreshToken,
      },
      {
        DPoP: dpopProof,
        'X-AGY-Client-Version': EXTENSION_VERSION,
      },
      timeoutMs,
    );

    if (resp.statusCode === 404 && i < candidatePaths.length - 1) {
      const domainCode =
        resp.json && typeof resp.json.code === 'string' ? resp.json.code : '';
      if (!BROKER_DOMAIN_404_CODES.has(domainCode)) {
        continue;
      }
    }

    if (resp.statusCode !== 200 || !resp.json || typeof resp.json !== 'object' || !resp.json.accessToken) {
      const errMsg =
        (resp.json && typeof resp.json.error === 'string' && resp.json.error) ||
        (resp.bodyText && resp.bodyText.trim().slice(0, 300)) ||
        `HTTP ${resp.statusCode}`;
      lastError = new Error(`Broker token refresh failed (${resp.statusCode}): ${errMsg}`);
      break;
    }

    if (
      typeof resp.json.refreshToken === 'string' &&
      resp.json.refreshToken.trim() &&
      resp.json.refreshToken !== creds.refreshToken
    ) {
      creds.refreshToken = resp.json.refreshToken.trim();
      if (context && context.secrets) {
        try {
          await saveStoredCredentials(context, creds);
        } catch {
          // Best-effort persistence
        }
      }
    }
    return String(resp.json.accessToken);
  }

  throw lastError || new Error('Broker token refresh failed');
}

/**
 * Submits a native DPoP-authenticated top-up request to `POST <brokerBase>/me/topups`
 * (which relays through `<gateway>/agy-broker/me/topups` under IAP).
 * Retries once on HTTP 401 after invalidating/refreshing the short-lived `agy_bt_` token.
 *
 * @param {{
 *   creds: Record<string, any>,
 *   requestedUsd: number,
 *   justification: string,
 *   scopeType?: 'user' | 'team' | 'bu',
 *   durationDays?: number,
 *   proxy?: { isRunning?: boolean, getValidAccessToken?: () => Promise<string>, invalidateAccessToken?: (tok: string) => void } | null,
 *   getAccessToken?: () => Promise<string>,
 *   invalidateAccessToken?: (tok: string) => void,
 *   context?: any,
 *   postJson?: typeof postJsonBuiltin,
 *   nowFn?: () => number,
 *   timeoutMs?: number
 * }} params
 */
async function submitBrokerTopUp({
  creds,
  requestedUsd,
  justification,
  scopeType = 'user',
  durationDays = 7,
  proxy = null,
  getAccessToken = null,
  invalidateAccessToken = null,
  context = null,
  postJson = postJsonBuiltin,
  nowFn = () => Date.now(),
  timeoutMs = 15 * 1000,
}) {
  const amount = Number(requestedUsd);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
    throw new Error('Top-up amount must be a positive USD number up to $100,000');
  }

  const cleanedReason = String(justification || '').trim();
  if (cleanedReason.length < 5 || cleanedReason.length > 500) {
    throw new Error('Justification must be between 5 and 500 characters');
  }

  const normalizedScope = String(scopeType || 'user').trim().toLowerCase();
  if (!VALID_TOPUP_SCOPES.has(normalizedScope)) {
    throw new Error(`Invalid top-up scope "${scopeType}" (expected user, team, or bu)`);
  }

  const parsedDays = Math.floor(Number(durationDays) || 7);
  if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 31) {
    throw new Error('Top-up durationDays must be an integer between 1 and 31');
  }

  if (!creds || !creds.privateJwk || !creds.publicJwk) {
    throw new Error('No enrolled DPoP device credentials available');
  }

  const brokerBase = resolveBrokerBaseUrl(creds);
  if (!brokerBase) {
    throw new Error('Missing brokerUrl or gatewayUrl in stored credentials');
  }

  const endpoint = `${brokerBase}/me/topups`;
  const payload = {
    scopeType: normalizedScope,
    requestedUsd: Math.round(amount * 100) / 100,
    durationDays: parsedDays,
    justification: cleanedReason,
  };

  const acquireToken = async () => {
    if (typeof getAccessToken === 'function') {
      return getAccessToken();
    }
    if (proxy && proxy.isRunning && typeof proxy.getValidAccessToken === 'function') {
      return proxy.getValidAccessToken();
    }
    return refreshBrokerTokenDirect({ creds, context, postJson, nowFn, timeoutMs });
  };

  const clearToken = (failedToken) => {
    if (typeof invalidateAccessToken === 'function') {
      invalidateAccessToken(failedToken);
    } else if (proxy && typeof proxy.invalidateAccessToken === 'function') {
      proxy.invalidateAccessToken(failedToken);
    }
  };

  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const accessToken = await acquireToken();
    const dpopProof = createDpopProof({
      privateJwk: creds.privateJwk,
      publicJwk: creds.publicJwk,
      method: 'POST',
      url: endpoint,
      accessToken,
      nowSec: Math.floor(nowFn() / 1000),
    });

    const resp = await postJson(
      endpoint,
      payload,
      {
        Authorization: `Bearer ${accessToken}`,
        DPoP: dpopProof,
        'X-AGY-Client-Version': EXTENSION_VERSION,
      },
      timeoutMs,
    );

    if (resp.statusCode === 401 && attempt === 0) {
      clearToken(accessToken);
      lastError = new Error(
        (resp.json && typeof resp.json.error === 'string' && resp.json.error) ||
          'Unauthorized (HTTP 401)',
      );
      continue;
    }

    if (resp.statusCode < 200 || resp.statusCode >= 300 || !resp.json || typeof resp.json !== 'object') {
      const errMsg =
        (resp.json && typeof resp.json.error === 'string' && resp.json.error) ||
        (resp.bodyText && resp.bodyText.trim().slice(0, 300)) ||
        `HTTP ${resp.statusCode}`;
      throw new Error(`Top-up request failed (${resp.statusCode}): ${errMsg}`);
    }

    const topup =
      resp.json.topup && typeof resp.json.topup === 'object' ? resp.json.topup : resp.json;
    const requestId = String(topup.requestId || topup.id || '').trim();
    return {
      ...topup,
      requestId,
    };
  }

  throw lastError || new Error('Top-up request failed');
}

async function handleRequestTopUp(context, options = {}) {
  const cfg = getExtensionConfig();
  const creds = activeCreds || (await loadStoredCredentials(context));
  const requestedScope =
    options && typeof options.scope === 'string' && options.scope.trim()
      ? options.scope.trim()
      : null;

  const cloudLinks =
    latestUsageSnapshot && latestUsageSnapshot.cloud && latestUsageSnapshot.cloud.links
      ? latestUsageSnapshot.cloud.links
      : null;

  const openInBrowser = async () => {
    let targetUrl = '';
    try {
      targetUrl = buildTopUpPortalUrl({
        cloudLinks,
        creds,
        defaultBrokerUrl: cfg.defaultBrokerUrl,
        scope: requestedScope,
      });
    } catch (err) {
      vscode.window.showErrorMessage(
        `Invalid top-up portal URL: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }

    if (!targetUrl) {
      vscode.window.showInformationMessage(
        'Antigravity Connect: Sign in first to open your Developer Portal top-up page.',
      );
      return false;
    }

    await vscode.env.openExternal(vscode.Uri.parse(targetUrl));
    return true;
  };

  const hasActiveDpopSession = Boolean(
    creds &&
      creds.deviceId &&
      creds.privateJwk &&
      creds.publicJwk &&
      creds.refreshToken &&
      resolveBrokerBaseUrl(creds) &&
      ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy || options.forceNativePrompt),
  );

  if (!hasActiveDpopSession) {
    return openInBrowser();
  }

  const picked = await vscode.window.showQuickPick(
    [
      {
        label: '$(add) Submit Top-Up Request Now (In-IDE)',
        description: 'Send a DPoP-authenticated top-up request without leaving your IDE',
        action: 'in_ide',
      },
      {
        label: '$(globe) Open Developer Portal in Browser',
        description: 'Open the Developer Portal top-up page in your web browser',
        action: 'browser',
      },
    ],
    {
      title: 'Antigravity Connect: Request Budget Top-Up',
      placeHolder: 'Choose how to submit your temporary budget top-up request',
    },
  );
  if (!picked) {
    return false;
  }

  if (picked.action === 'browser') {
    return openInBrowser();
  }

  const rawAmount = await vscode.window.showInputBox({
    title: 'Request Budget Top-Up (1/2): Amount (USD)',
    prompt: 'Enter the additional budget amount in USD (e.g. 25)',
    placeHolder: '25',
    ignoreFocusOut: true,
    validateInput: (val) => {
      const trimmed = String(val || '').trim().replace(/^\$/, '');
      if (!trimmed) return 'Enter a USD amount (for example, 25)';
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100000) {
        return 'Enter a valid amount greater than $0 and at most $100,000';
      }
      return null;
    },
  });
  if (!rawAmount) {
    return false;
  }
  const requestedUsd = Number(String(rawAmount).trim().replace(/^\$/, ''));

  const rawReason = await vscode.window.showInputBox({
    title: 'Request Budget Top-Up (2/2): Justification',
    prompt: 'Explain why this temporary budget increase is needed (5-500 characters)',
    placeHolder: 'Sprint release regression testing and large refactoring pass',
    ignoreFocusOut: true,
    validateInput: (val) => {
      const trimmed = String(val || '').trim();
      if (trimmed.length < 5) {
        return 'Justification must be at least 5 characters';
      }
      if (trimmed.length > 500) {
        return 'Justification must be 500 characters or fewer';
      }
      return null;
    },
  });
  if (!rawReason) {
    return false;
  }

  const scopeType = normalizeTopUpScopeType(requestedScope);
  try {
    const created = await submitBrokerTopUp({
      creds,
      requestedUsd,
      justification: String(rawReason).trim(),
      scopeType,
      proxy: activeProxy,
      context,
    });
    const reqId = created.requestId || 'submitted';
    const statusLabel = created.status ? ` (${created.status})` : '';
    vscode.window.showInformationMessage(
      `Antigravity Connect: Top-up request submitted for +$${requestedUsd.toFixed(2)} — Request ID: ${reqId}${statusLabel}.`,
    );
    return { ok: true, mode: 'in_ide', topup: created };
  } catch (err) {
    vscode.window.showErrorMessage(
      `Antigravity Connect: Top-up request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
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
      label: '$(graph) Open Usage Monitor',
      description: 'View live tokens, cache savings, budget limits, and recent calls',
      action: 'usage',
    });
    items.push({
      label: `$(layers) Switch Gateway Profile (active: ${activeProfileName})`,
      description: 'Switch between or enroll named gateway profiles',
      action: 'profile',
    });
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
    items.push({
      label: `$(layers) Switch Gateway Profile (active: ${activeProfileName})`,
      description: 'Switch between or create named gateway profiles',
      action: 'profile',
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

  if (picked.action === 'usage') {
    await handleOpenUsageMonitor(context);
  } else if (picked.action === 'profile') {
    await handleSwitchProfile(context);
  } else if (picked.action === 'revert') {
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
  activeCreds = null;
  lastAuthError = null;
  latestUsageSnapshot = null;
  externalAlertEvaluator.reset();
  activePort = cfg.localPort;

  // 3. Clear VS Code SecretStorage entries for the active profile
  const profileStore = await loadProfileStore(context);
  delete profileStore.profiles[profileStore.activeProfile];
  if (Object.keys(profileStore.profiles).length === 0) {
    await context.secrets.delete(PROFILES_SECRET_KEY);
    await context.secrets.delete(CREDENTIALS_SECRET_KEY);
    activeProfileName = DEFAULT_PROFILE_NAME;
  } else {
    profileStore.activeProfile = Object.prototype.hasOwnProperty.call(
      profileStore.profiles,
      DEFAULT_PROFILE_NAME,
    )
      ? DEFAULT_PROFILE_NAME
      : Object.keys(profileStore.profiles)[0];
    activeProfileName = profileStore.activeProfile;
    await saveProfileStore(context, profileStore);
  }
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
  if (usageViewProvider) {
    usageViewProvider.refresh();
  }
  vscode.window.showInformationMessage(
    `Antigravity Connect: Disconnected. ${revertSummary}`,
  );
}

/**
 * VS Code / Antigravity IDE extension activation entry point.
 * @param {import('vscode').ExtensionContext} context
 */
async function activate(context) {
  activeExtensionContext = context;
  if (typeof vscode.window.createOutputChannel === 'function') {
    outputChannel = vscode.window.createOutputChannel('Antigravity Zero-Key Connect');
    context.subscriptions.push(outputChannel);
  }

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'agyConnect.connect';
  context.subscriptions.push(statusBarItem);
  lastAuthError = null;
  latestUsageSnapshot = null;
  activeCreds = null;
  externalAlertEvaluator = new ThresholdAlertEvaluator();
  activePort = getExtensionConfig().localPort;
  updateStatusBar('disconnected');

  // Register Activity Bar Usage Monitor WebviewViewProvider
  usageViewProvider = createUsageViewProvider({
    getUsageSnapshot: () => latestUsageSnapshot,
    getUiState: () => ({
      connected: Boolean(activeCreds && ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy)),
      userEmail: activeCreds ? activeCreds.userEmail : '',
      teamName: activeCreds ? activeCreds.teamName : '',
      port: activePort,
      externalDaemon: externalDaemonHealthy,
      authError: lastAuthError,
    }),
    onAction: async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'refresh') {
        await handleRefreshUsage(context, { force: true });
      } else if (msg.type === 'viewOpened') {
        await handleRefreshUsage(context, { force: false });
      } else if (msg.type === 'requestTopUp') {
        await handleRequestTopUp(context);
      } else if (msg.type === 'copyCliCmd') {
        if (vscode.env && vscode.env.clipboard && typeof vscode.env.clipboard.writeText === 'function') {
          await vscode.env.clipboard.writeText('agy-connect usage');
        }
        vscode.window.showInformationMessage('Copied `agy-connect usage` to clipboard.');
      } else if (msg.type === 'status') {
        await handleStatus(context);
      } else if (msg.type === 'connect') {
        await handleConnectMenu(context);
      } else if (msg.type === 'connectWithCode') {
        await handleConnectWithCode(context);
      }
    },
  });
  if (typeof vscode.window.registerWebviewViewProvider === 'function') {
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider('agyConnect.usageView', usageViewProvider, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
    );
  }

  // React to settings updates (statusBarFormat, usageRefreshSeconds, usageAlertsEnabled)
  if (vscode.workspace && typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e && typeof e.affectsConfiguration === 'function' && !e.affectsConfiguration('agyConnect')) {
          return;
        }
        const cfg = getExtensionConfig();
        if (activeProxy && activeProxy.usageTracker) {
          activeProxy.usageTracker.setOverrideIntervalMs(
            cfg.usageRefreshSeconds > 0 ? cfg.usageRefreshSeconds * 1000 : null,
          );
        }
        refreshUsageUi();
      }),
    );
  }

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
    vscode.commands.registerCommand('agyConnect.switchProfile', () =>
      handleSwitchProfile(context),
    ),
    vscode.commands.registerCommand('agyConnect.status', () => handleStatus(context)),
    vscode.commands.registerCommand('agyConnect.revert', () => handleRevert(context)),
    vscode.commands.registerCommand('agyConnect.openUsageMonitor', (opts) =>
      handleOpenUsageMonitor(context, opts),
    ),
    vscode.commands.registerCommand('agyConnect.refreshUsage', () =>
      handleRefreshUsage(context, { force: true }),
    ),
    vscode.commands.registerCommand('agyConnect.requestTopUp', (opts) =>
      handleRequestTopUp(context, opts),
    ),
  );

  // On startup: if credentials exist in SecretStorage, check if standalone agy-connect daemon
  // is already healthy on 127.0.0.1:<port>/healthz with matching deviceId; if not, auto-start
  // in-process loopbackProxy (falling back to an ephemeral port on deviceId conflict).
  let startupCreds = null;
  try {
    const existingCreds = await loadStoredCredentials(context);
    startupCreds = existingCreds;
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

  // Non-intrusive background update check (once per session against /agy-broker/setup/manifest).
  const manifestUrlCandidate = resolveManifestUrl(startupCreds, getExtensionConfig());
  if (manifestUrlCandidate && !updateCheckDoneThisSession) {
    if (updateCheckTimer) {
      clearTimeout(updateCheckTimer);
    }
    updateCheckTimer = setTimeout(() => {
      updateCheckTimer = null;
      checkForUpdatesOnce(context, { creds: activeCreds || startupCreds }).catch(() => {});
    }, UPDATE_CHECK_DELAY_MS);
    if (typeof updateCheckTimer.unref === 'function') {
      updateCheckTimer.unref();
    }
  }
}

async function deactivate() {
  if (updateCheckTimer) {
    clearTimeout(updateCheckTimer);
    updateCheckTimer = null;
  }
  updateCheckDoneThisSession = false;
  activeProfileName = DEFAULT_PROFILE_NAME;
  await stopActiveProxy();
  activeCreds = null;
  activeExtensionContext = null;
  lastAuthError = null;
  latestUsageSnapshot = null;
  externalAlertEvaluator.reset();
  activePort = DEFAULT_PORT;
  if (usageViewProvider) {
    usageViewProvider.dispose();
    usageViewProvider = null;
  }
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
  EXTENSION_VERSION,
  CREDENTIALS_SECRET_KEY,
  PROFILES_SECRET_KEY,
  LOCAL_SECRET_KEY,
  DEFAULT_PROFILE_NAME,
  PROFILE_NAME_RE,
  validateProfileName,
  normalizeProfileName,
  loadProfileStore,
  saveProfileCredentials,
  listProfiles,
  switchProfile,
  deleteProfile,
  handleSwitchProfile,
  compareSemver,
  evaluateUpdateStatus,
  resolveManifestUrl,
  checkForUpdatesOnce,
  sanitizePersistedCredentials,
  buildEnrollmentConfirmation,
  formatStatusBarPresentation,
  fetchExternalDaemonUsage,
  probeLocalHealth,
  completeBootstrapEnrollment,
  revokeDeviceBestEffort,
  ensureLoopbackProxyRunning,
  performEnrollment,
  handleConnectWithCode,
  handleOpenUsageMonitor,
  handleRefreshUsage,
  handleRequestTopUp,
  buildTopUpPortalUrl,
  submitBrokerTopUp,
  normalizeTopUpScopeType,
};
