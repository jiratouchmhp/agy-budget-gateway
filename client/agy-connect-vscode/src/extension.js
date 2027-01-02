'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const {
  createDpopProof,
  generateDeviceKeypair,
  generateLocalSecret,
  timingSafeEqualStrings,
} = require('./dpopCrypto');
const {
  ENROLL_CODE_RE,
  isDeepLinkEnrollInput,
  isTrustedHost,
  normalizeTrustedBrokerHosts,
  parseEnrollUri,
  validateEndpointUrl,
  validateTrustedExternalUrl,
} = require('./uriValidator');
const {
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_INITIAL_DELAY_MS,
  PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64,
  compareSemver,
  createAutoUpdater,
  isHostRuleAuthorizedByPolicy,
} = require('./autoUpdater');
const {
  LOCAL_BROKER_MANAGED_API_KEY,
  MANAGED_OTEL_ENV_KEYS,
  STANDARD_OTEL_ENV_KEYS,
  applyGatewayConfig,
  buildOtlpEnvVars,
  expandModelsWithEffortVariants,
  getBackupPaths,
  getBackupStatus,
  inferProviderFromModelId,
  isManagedByExtension,
  normalizeAllowedModels,
  readConfiguredGatewayInfo,
  readConfiguredLocalSecret,
  readRoutingState,
  recordRoutingDevice,
  removeGatewayEnv,
  revertGatewayConfig,
  syncAllowedModelsConfig,
  writeGatewayEnv,
} = require('./configBackup');
const {
  ANTIGRAVITY_EXTENSION_ID,
  createAntigravityBridge,
  hasAntigravityFinishedStarting,
} = require('./antigravityBridge');
const {
  acquireSessionLease,
  pruneDeadLeases,
  refreshSessionLeaseHeartbeat,
  releaseSessionLease,
} = require('./sessionLease');
const {
  createWorkspaceAttributionResolver,
  sanitizeTeamId,
} = require('./workspaceAttribution');
const {
  DEFAULT_PORT,
  computeHealthProof,
  createLoopbackProxy,
  deriveOtlpKey,
  postJsonBuiltin,
} = require('./loopbackProxy');
const { createOutboundRequest, setVscodeHttpProxyConfig } = require('./netTransport');
const {
  TRANSIENT_RATE_LIMIT_TTL_MS,
  ThresholdAlertEvaluator,
  computeAdaptivePollIntervalMs,
  formatBlockReason,
  isRateLimitBlock,
  parseRetryAfterSeconds,
} = require('./usageTracker');
const {
  inspectClaudeCodeConfig,
  normalizeClaudeCodeSettings,
  removeClaudeCodeConfig,
  syncClaudeCodeConfig,
} = require('./claudeCode');
const {
  CODEX_VSCODE_SURFACE,
  inspectCodexConfig,
  normalizeCodexSettings,
  removeCodexConfig,
  syncCodexConfig,
} = require('./codexCli');
const {
  addToCopilotCli,
  getCopilotCliCommand,
  isInCopilotCli,
  removeFromCopilotCli,
} = require('./copilotCli');
const {
  applyAdminCopilotModels,
  createCopilotProvider,
  hasCopilot,
  registerCopilotProvider,
  restoreAdminCopilotModels,
  restoreSmallTasksModel,
  useChosenModelForSmallTasks,
} = require('./copilotProvider');
const {
  BRAND_NAME,
  BRAND_SHORT,
  PANEL_TITLE,
  STATUS_TAG,
} = require('./brand');
const {
  createUsageViewProvider,
  formatRenewalFailureMessage,
  formatResetCountdown,
  formatSharedPoolNoticeText,
  formatTokensCompact,
  openUsagePanel,
  resolveBudgetStopState,
  resolveSharedPoolNotice,
} = require('./usageWebview');

let PACKAGE_VERSION = '2.0.0';
try {
  const pkg = require('../package.json');
  if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
    PACKAGE_VERSION = pkg.version.trim();
  }
} catch {
  // Keep fallback when loaded outside standard package directory
}

const EXTENSION_VERSION = PACKAGE_VERSION;
const SELF_EXTENSION_ID = 'antigravity-gateway.agy-connect';
const LEGACY_EXTENSION_ID = 'gov-agy.agy-connect';
const CREDENTIALS_SECRET_KEY = 'agyConnect.credentials.v1';
const PROFILES_SECRET_KEY = 'agyConnect.profiles.v1';
const LOCAL_SECRET_KEY = 'agyConnect.localSecret.v1';
const LAST_PORTAL_URL_STATE_KEY = 'agyConnect.lastPortalUrl';
const CACHED_ALLOWED_MODELS_STATE_KEY = 'agyConnect.cachedAllowedModels.v1';
const CACHED_MODELS_SOURCE_STATE_KEY = 'agyConnect.cachedModelsSource.v1';
// Non-secret hint { profile, port, localPort } that lets activate() write the gateway settings at once.
const SAVED_SESSION_STATE_KEY = 'agyConnect.session.v1';
// Left for activate() when we restart this window ourselves: 'connected' and 'no_models' welcome the
// user, 'signed_out' keeps them signed out, 'restarted' only says that it was us.
const AFTER_RESTART_STATE_KEY = 'agyConnect.afterRestart.v1';
const DEFAULT_BUNDLED_DEFAULTS_PATH = path.join(__dirname, '..', 'defaults.json');
const DEFAULT_PROFILE_NAME = 'default';
const PROFILE_NAME_RE = /^[a-z0-9_-]{1,32}$/;
const INITIAL_USAGE_POLL_DELAY_MS = 1500;
const EXTERNAL_DAEMON_POLL_MAX_MS = 30 * 1000;
const LIVE_SPEED_RECENCY_MS = 30 * 1000;
const UPDATE_CHECK_DELAY_MS = DEFAULT_INITIAL_DELAY_MS;
const UPDATE_CHECK_INTERVAL_MS = DEFAULT_CHECK_INTERVAL_MS;
const UPDATE_CHECK_TIMEOUT_MS = 8000;
const UPDATE_REPROMPT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const UPDATE_IDLE_BEFORE_PROMPT_MS = 3 * 60 * 1000;
const UPSTREAM_ALERT_COOLDOWN_MS = 60 * 1000;
const BUDGET_STOP_ALERT_DEDUP_MS = 30 * 1000;
const TOPUP_DECISION_NOTIFIED_STATE_KEY = 'agyConnect.topUpDecisionNotified.v1';
const TOPUP_PENDING_IDS_STATE_KEY = 'agyConnect.topUpPendingIds.v1';
const MAX_TRACKED_TOPUP_IDS = 20;
const DEVICE_POLL_INTERVAL_MS = 2500;
const DEVICE_POLL_MAX_MS = 3 * 60 * 1000;
const DEVICE_POLL_RETRY_AFTER_DEFAULT_SEC = 5;
const DEVICE_POLL_RETRY_AFTER_MIN_SEC = 2;
const DEVICE_POLL_RETRY_AFTER_MAX_SEC = 30;
const SIBLING_WATCH_INTERVAL_MS = 5000;
const OWNER_LEASE_HEARTBEAT_INTERVAL_MS = 60 * 1000;
const ROUTING_WATCH_INTERVAL_MS = 3000;
const PROXY_HANDOVER_WAIT_MS = 6000;
const WINDOW_RESTART_GRACE_MS = 5000;
const ROUTING_LOCK_WAIT_MS = 2500;
const ROUTING_LOCK_STALE_MS = 5000;
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024;
const MAX_MANAGED_SETTINGS_BYTES = 256 * 1024;
const POST_ENROLL_VERIFY_WAIT_MS = 2000;
const STARTUP_VERIFY_DELAY_MS = 50;
const COPILOT_LIST_MAX_AGE_MS = 5 * 60 * 1000;
const COPILOT_LIST_CHECK_MS = 60 * 1000;
const COPILOT_WELCOME_DELAY_MS = 5000;
const COPILOT_HINT_STATE_KEY = 'agyConnect.copilotHint.v1';
const CLI_TEST_COMMAND = 'source ~/.config/antigravity/gateway.env && agy -p "Hello"';

const BROKER_DOMAIN_404_CODES = new Set([
  'DEVICE_NOT_FOUND',
  'USER_NOT_FOUND',
  'ENROLLMENT_NOT_FOUND',
  'TEAM_NOT_FOUND',
]);

const TERMINAL_REVOCATION_ERROR_CODES = new Set([
  'DEVICE_REVOKED',
  'DEVICE_NOT_FOUND',
  'DEVICE_REAUTH_REQUIRED',
  'INVALID_REFRESH_TOKEN',
  'REFRESH_TOKEN_REUSE',
  'TOKEN_REUSE_DETECTED',
  'USER_INACTIVE',
  'COHORT_EXPIRED',
  'TEAM_INACTIVE',
  'LOCAL_AUTH_DISABLED',
  'BROKER_DISABLED',
]);

function isTerminalRevocationError(err) {
  const code = err && typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
  return Boolean(code && TERMINAL_REVOCATION_ERROR_CODES.has(code));
}

function formatTerminalRevocationNotice(err) {
  const code = err && typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
  const reason =
    err && typeof err.revokeReason === 'string' ? err.revokeReason.trim().toLowerCase() : '';
  if (
    code === 'DEVICE_REVOKED' &&
    (reason === 'max_devices_exceeded' || reason === 'inactivity_expired')
  ) {
    return formatRenewalFailureMessage({ authError: err });
  }
  if (code === 'DEVICE_REVOKED') {
    return 'Previous device was signed out. Sign in again to reconnect.';
  }
  if (code === 'DEVICE_NOT_FOUND') {
    return 'Previous device registration was removed. Sign in again to reconnect.';
  }
  if (code === 'INVALID_REFRESH_TOKEN') {
    return 'Your saved sign-in is no longer valid. Sign in again to reconnect.';
  }
  if (code === 'REFRESH_TOKEN_REUSE' || code === 'TOKEN_REUSE_DETECTED') {
    return 'Previous session was signed out for security. Sign in again to reconnect.';
  }
  if (code === 'USER_INACTIVE') {
    return 'Your account is inactive. Contact your administrator, then sign in again.';
  }
  if (code === 'DEVICE_REAUTH_REQUIRED') {
    return 'Your sign-in reached its identity provider session limit. Sign in again to reconnect.';
  }
  if (code === 'COHORT_EXPIRED') {
    return 'Your program or team access cohort has expired. Contact your administrator.';
  }
  if (code === 'TEAM_INACTIVE') {
    return 'Your team or business unit is inactive. Contact your administrator.';
  }
  if (code === 'LOCAL_AUTH_DISABLED' || code === 'BROKER_DISABLED') {
    return 'Device sign-in is disabled by your administrator.';
  }
  return (
    (err && (err.shortMessage || err.fix || err.message)) ||
    'Previous session ended. Sign in again to reconnect.'
  );
}

function createDefaultRoutingState() {
  return {
    status: 'idle',
    targetLabel: '',
    modelCount: null,
    modelIds: [],
    latencyMs: null,
    verifiedAt: null,
    lastError: null,
    restartedVia: null,
    extensionMissing: false,
    reloadRecommended: false,
  };
}

let activeProxy = null;
let activePort = DEFAULT_PORT;
let activeCreds = null;
let activeProfileName = DEFAULT_PROFILE_NAME;
let activeHomeDir = os.homedir();
let statusBarItem = null;
let outputChannel = null;
let externalDaemonHealthy = false;
let externalDaemonStopped = false;
let cliTakeoverPending = false;
let lastAuthError = null;
let lastRefreshFailure = null;
let latestUsageSnapshot = null;
let usageViewProvider = null;
let usagePanelVisible = false;
let usageUnsubscribe = null;
let externalUsageTimer = null;
let externalAlertEvaluator = new ThresholdAlertEvaluator();
let activeExtensionContext = null;
let workspaceAttributionResolver = null;
let activeLocalSecret = null;
let lastRenderedRepoSlug = null;
let updateCheckDoneThisSession = false;
let updateCheckTimer = null;
let activeAutoUpdater = null;
let reloadPromptShownVersion = null;
let reloadPromptLastShownAt = 0;
let reloadPromptTimer = null;
let checkingUpdatesInteractively = false;
let serverBehindNotifiedKey = null;
let activeCopilotSettings = null;
let activeClaudeCodeSettings = null;
let claudeCodeStatus = null;
let activeCodexSettings = null;
let codexStatus = null;
let cachedCodexModels = null;
let codexModelsRefreshPromise = null;
let lastBrokerModelIdsByProfile = new Map();
let lastUpstreamAlertByKey = new Map();
let lastBudgetUpstreamAlertByScope = new Map();
let pendingTopUpIdsByStore = new WeakMap();
let notifiedTopUpDecisionsByStore = new WeakMap();
const FALLBACK_TOPUP_STORE_KEY = {};
let refreshedApprovedTopUpIds = new Set();
let activeBundledDefaultsPath = DEFAULT_BUNDLED_DEFAULTS_PATH;
let activeManagedSettingsPath;
let activeManagedSettingsExpectedUid = 0;
let activePendingSignIn = null;
let routingState = createDefaultRoutingState();
let activeWindowId = crypto.randomUUID();
let activeLeaseHomeDir = null;
let hasActiveLease = false;
let adoptedSiblingProxy = false;
let siblingProxyTimer = null;
let ownerLeaseHeartbeatTimer = null;
let ownerLeaseHeartbeatIntervalMs = OWNER_LEASE_HEARTBEAT_INTERVAL_MS;
let backgroundVerifyTimer = null;
let extensionSelfObserved = false;
let uninstallCleanupTriggered = false;
let sessionGeneration = 0;
let terminalRevocationInFlight = null;
// Set while we restart this window's extensions ourselves, so deactivate() leaves config.json alone.
let keepConfigOnDeactivate = false;
let windowRestartTimer = null;
let windowRestartGraceMs = WINDOW_RESTART_GRACE_MS;
let proxyHandoverWaitMs = PROXY_HANDOVER_WAIT_MS;
// `changedAt` of the settings Antigravity in this window loaded: null = the user's own settings,
// undefined = older than the current ones.
let loadedRouting = null;
let promptedRouting;
let siblingWatchIntervalMs = SIBLING_WATCH_INTERVAL_MS;
let routingWatchTimer = null;
let routingWatchRun = null;
let lastSeenRouting;
let ownRoutingChanges = 0;
// The user signed out and Antigravity has not restarted since.
let signOutPending = false;
let profileStoreQueue = Promise.resolve();
let copilot = null;
// Why this window could not give the Copilot CLI our models: null, 'unreadable' or 'name_taken'
let copilotCliProblem = null;
let copilotRefreshTimer = null;
let copilotWelcomeTimer = null;
let copilotWindowListener = null;

function logMessage(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  if (outputChannel && typeof outputChannel.appendLine === 'function') {
    outputChannel.appendLine(line);
  } else if (level === 'WARN' || level === 'ERROR') {
    console.warn(`[agy-connect] ${message}`);
  }
}

function makeAntigravityBridge() {
  return createAntigravityBridge({
    logger: {
      info: (msg) => logMessage('INFO', msg),
      warn: (msg) => logMessage('WARN', msg),
      error: (msg) => logMessage('ERROR', msg),
    },
    beforeWindowRestart: ({ mode }) => {
      keepConfigOnDeactivate = mode === 'gateway';
      return () => {
        keepConfigOnDeactivate = false;
      };
    },
  });
}

let antigravityBridge = makeAntigravityBridge();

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
 * - When `requirePinnedHost === true` and `trustedBrokerHosts` is empty -> blocked (`PINNED_HOST_REQUIRED`, zero click-through).
 * - When `trustedBrokerHosts` is non-empty and does not match -> blocked (`UNTRUSTED_BROKER_HOST`).
 * - When `trustedBrokerHosts` matches -> labeled "Verified Trusted Host" (info modal).
 * - When `trustedBrokerHosts` is empty and `requirePinnedHost` is false -> labeled "Unverified Host"
 *   (warning modal with Cancel first as the default safe option).
 *
 * @param {string} brokerHost
 * @param {string[]} [trustedBrokerHosts=[]]
 * @param {{ requirePinnedHost?: boolean }} [options={}]
 */
function buildEnrollmentConfirmation(brokerHost, trustedBrokerHosts = [], options = {}) {
  const cleanedTrusted = normalizeTrustedBrokerHosts(trustedBrokerHosts);
  const requirePinnedHost = Boolean(options && options.requirePinnedHost);
  const hostPinned = cleanedTrusted.length > 0;
  const hostVerified = hostPinned && isTrustedHost(brokerHost, cleanedTrusted);

  if (requirePinnedHost && !hostPinned) {
    return {
      blocked: true,
      code: 'PINNED_HOST_REQUIRED',
      hostPinned: false,
      hostVerified: false,
      requirePinnedHost: true,
      error:
        'Blocked enrollment [PINNED_HOST_REQUIRED]: agyConnect.requirePinnedHost is enabled, but agyConnect.trustedBrokerHosts is empty.',
    };
  }

  if (hostPinned && !hostVerified) {
    return {
      blocked: true,
      code: 'UNTRUSTED_BROKER_HOST',
      hostPinned: true,
      hostVerified: false,
      requirePinnedHost,
      error: `Blocked untrusted broker host "${brokerHost}" (not in agyConnect.trustedBrokerHosts).`,
    };
  }

  if (hostVerified) {
    return {
      blocked: false,
      hostPinned: true,
      hostVerified: true,
      requirePinnedHost,
      severity: 'info',
      label: 'Verified Trusted Host',
      message: `Verified Trusted Host: Connect ${BRAND_NAME} to '${brokerHost}'? Your current ~/.gemini/config/config.json will be backed up automatically.`,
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
    requirePinnedHost: false,
    severity: 'warning',
    label: 'Unverified Host',
    message: `Unverified Host: Connect ${BRAND_NAME} to unverified host '${brokerHost}'? Only continue if this is your organization's official domain. Your current ~/.gemini/config/config.json will be backed up automatically.`,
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

/**
 * Safely reads pre-configured deployment defaults from `defaults.json` stamped inside
 * the `.vsix` package. Returns `{}` if absent or invalid — never throws.
 * @param {string} [defaultsPath]
 */
function loadBundledDefaults(defaultsPath = activeBundledDefaultsPath) {
  try {
    if (!defaultsPath || typeof defaultsPath !== 'string') {
      return {};
    }
    const raw = fs.readFileSync(defaultsPath, 'utf8');
    if (!raw || !raw.trim()) {
      return {};
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out = {};
    if (typeof parsed.defaultPortalUrl === 'string' && parsed.defaultPortalUrl.trim()) {
      out.defaultPortalUrl = parsed.defaultPortalUrl.trim();
    }
    if (typeof parsed.defaultBrokerUrl === 'string' && parsed.defaultBrokerUrl.trim()) {
      out.defaultBrokerUrl = parsed.defaultBrokerUrl.trim();
    }
    if (typeof parsed.defaultGatewayUrl === 'string' && parsed.defaultGatewayUrl.trim()) {
      out.defaultGatewayUrl = parsed.defaultGatewayUrl.trim();
    }
    const trusted = normalizeTrustedBrokerHosts(parsed.trustedBrokerHosts);
    if (trusted.length > 0) {
      out.trustedBrokerHosts = trusted;
    }
    if (typeof parsed.preconfiguredHost === 'string' && parsed.preconfiguredHost.trim()) {
      out.preconfiguredHost = parsed.preconfiguredHost.trim().toLowerCase();
    }
    if (parsed.requirePinnedHost === true) {
      out.requirePinnedHost = true;
    }
    if (typeof parsed.extensionBuildHash === 'string' && parsed.extensionBuildHash.trim()) {
      out.extensionBuildHash = parsed.extensionBuildHash.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Reads an application-scoped security-sensitive setting from VS Code configuration,
 * strictly ignoring any `workspaceValue` / `workspaceFolderValue` overrides injected by
 * untrusted repositories' `.vscode/settings.json` files.
 *
 * Falls back to `wsCfg.get(key, fallback)` ONLY when `wsCfg.inspect` is not a function
 * (lightweight unit-test mocks).
 *
 * @template T
 * @param {any} wsCfg
 * @param {string} key
 * @param {T} fallback
 * @returns {T}
 */
function readApplicationOnlySetting(wsCfg, key, fallback) {
  if (wsCfg && typeof wsCfg.inspect === 'function') {
    const inspected = wsCfg.inspect(key);
    if (inspected && typeof inspected === 'object') {
      if (
        inspected.workspaceValue !== undefined ||
        inspected.workspaceFolderValue !== undefined ||
        inspected.workspaceLanguageValue !== undefined ||
        inspected.workspaceFolderLanguageValue !== undefined
      ) {
        logMessage(
          'WARN',
          `[SECURITY] Ignored workspace setting override for application-scoped agyConnect.${key}. Configure it in User (Application) settings or MDM policy instead.`,
        );
      }
      if (inspected.globalValue !== undefined) {
        return inspected.globalValue;
      }
      if (inspected.defaultValue !== undefined) {
        return inspected.defaultValue;
      }
      return fallback;
    }
    return fallback;
  }
  return wsCfg && typeof wsCfg.get === 'function' ? wsCfg.get(key, fallback) : fallback;
}

/**
 * Reads `agyConnect.teamId` strictly from user/global (or remote/default) configuration,
 * ignoring workspace and workspace-folder overrides. Fails closed to `''` when `inspect`
 * is unavailable so untrusted or opt-out contexts never inherit a workspace-level team ID.
 *
 * @param {any} wsCfg
 * @param {string} reason
 * @returns {string}
 */
function readGlobalOnlyTeamId(wsCfg, reason) {
  if (!wsCfg || typeof wsCfg.inspect !== 'function') {
    return '';
  }
  const inspected = wsCfg.inspect('teamId');
  if (!inspected || typeof inspected !== 'object') {
    return '';
  }
  if (
    inspected.workspaceValue !== undefined ||
    inspected.workspaceFolderValue !== undefined ||
    inspected.workspaceLanguageValue !== undefined ||
    inspected.workspaceFolderLanguageValue !== undefined
  ) {
    logMessage(
      'WARN',
      `[SECURITY] Ignored workspace setting override for agyConnect.teamId (${reason}).`,
    );
  }
  if (inspected.globalValue !== undefined) {
    return inspected.globalValue;
  }
  if (inspected.globalRemoteValue !== undefined) {
    return inspected.globalRemoteValue;
  }
  if (inspected.defaultValue !== undefined) {
    return inspected.defaultValue;
  }
  return '';
}

/**
 * Returns the OS-standard root/SYSTEM-owned `managed_extension_settings.json` path deployed by MDM.
 * @param {string} [platform=process.platform]
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string}
 */
function getDefaultManagedSettingsPath(platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return '/Library/Application Support/Antigravity/managed_extension_settings.json';
  }
  if (platform === 'win32') {
    const programData =
      env && typeof env.ProgramData === 'string' && env.ProgramData.trim()
        ? env.ProgramData.trim()
        : 'C:\\ProgramData';
    return path.win32.join(programData, 'Antigravity', 'managed_extension_settings.json');
  }
  return '/etc/antigravity/managed_extension_settings.json';
}

/**
 * Safely loads and validates OS-managed `managed_extension_settings.json` (`CLI-03`).
 * - Rejects symlinks on both the parent directory and the policy file (`lstatSync` + `O_NOFOLLOW`).
 * - On POSIX, requires `uid === expectedOwnerUid` (default `0` / root) on both the policy file
 *   and its parent directory, and rejects group- or world-writable files or parent directories
 *   (`mode & 0o022`).
 * - Returns `{}` if absent, untrusted, or invalid — never throws.
 *
 * @param {{
 *   managedSettingsPath?: string,
 *   expectedOwnerUid?: number,
 *   platform?: string,
 *   env?: Record<string, string | undefined>
 * }} [options={}]
 */
function loadManagedExtensionSettings(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const filePath =
    typeof options.managedSettingsPath === 'string'
      ? options.managedSettingsPath.trim()
      : activeManagedSettingsPath !== undefined
        ? String(activeManagedSettingsPath || '').trim()
        : getDefaultManagedSettingsPath(platform, env);
  if (!filePath) return {};
  const expectedUid =
    typeof options.expectedOwnerUid === 'number' && Number.isInteger(options.expectedOwnerUid)
      ? options.expectedOwnerUid
      : activeManagedSettingsExpectedUid;

  let fd = null;
  try {
    const parentDir = path.dirname(filePath);
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      logMessage('WARN', `[SECURITY] Ignored managed policy file inside non-directory or symlink: ${filePath}`);
      return {};
    }
    if (platform !== 'win32') {
      if (parentStat.uid !== expectedUid) {
        logMessage('WARN', `[SECURITY] Ignored managed policy file whose parent directory is not owned by uid ${expectedUid}: ${filePath}`);
        return {};
      }
      if ((parentStat.mode & 0o022) !== 0) {
        logMessage('WARN', `[SECURITY] Ignored managed policy file inside group- or world-writable directory: ${filePath}`);
        return {};
      }
    }

    const linkStat = fs.lstatSync(filePath);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      logMessage('WARN', `[SECURITY] Ignored symlinked or non-regular managed policy file: ${filePath}`);
      return {};
    }

    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return {};
    }
    if (platform !== 'win32') {
      if (stat.uid !== expectedUid) {
        logMessage('WARN', `[SECURITY] Ignored managed policy file not owned by uid ${expectedUid}: ${filePath}`);
        return {};
      }
      if ((stat.mode & 0o022) !== 0) {
        logMessage('WARN', `[SECURITY] Ignored group- or world-writable managed policy file: ${filePath}`);
        return {};
      }
    }
    if (stat.size <= 0 || stat.size > MAX_MANAGED_SETTINGS_BYTES) {
      return {};
    }
    const raw = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const pick = (dotted, plain) =>
      Object.prototype.hasOwnProperty.call(parsed, dotted) ? parsed[dotted] : parsed[plain];

    const out = { _loaded: true };
    const portal = pick('agyConnect.defaultPortalUrl', 'defaultPortalUrl');
    if (typeof portal === 'string' && portal.trim()) out.defaultPortalUrl = portal.trim();
    const broker = pick('agyConnect.defaultBrokerUrl', 'defaultBrokerUrl');
    if (typeof broker === 'string' && broker.trim()) out.defaultBrokerUrl = broker.trim();
    const gw = pick('agyConnect.defaultGatewayUrl', 'defaultGatewayUrl');
    if (typeof gw === 'string' && gw.trim()) out.defaultGatewayUrl = gw.trim();
    const trusted = normalizeTrustedBrokerHosts(
      pick('agyConnect.trustedBrokerHosts', 'trustedBrokerHosts'),
    );
    if (trusted.length > 0) out.trustedBrokerHosts = trusted;
    const reqPin = pick('agyConnect.requirePinnedHost', 'requirePinnedHost');
    if (reqPin === true) out.requirePinnedHost = true;
    const rawAuto = pick('agyConnect.autoUpdate', 'autoUpdate');
    if (typeof rawAuto === 'string') {
      const norm = rawAuto.trim().toLowerCase();
      if (['auto', 'notify', 'off'].includes(norm)) {
        out.autoUpdate = norm;
      }
    }
    return out;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      logMessage(
        'WARN',
        `[SECURITY] Failed to read managed policy file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return {};
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Intersects/narrows user-level `trustedBrokerHosts` against a non-empty managed/bundled policy.
 * User settings may ONLY narrow (e.g. `sub.acme.example` inside `*.acme.example`), never widen
 * or replace the enterprise allowlist. If every user entry is outside policy, retains `baseHosts`.
 */
function intersectTrustedBrokerHosts(userHosts, baseHosts) {
  const base = normalizeTrustedBrokerHosts(baseHosts);
  const user = normalizeTrustedBrokerHosts(userHosts);
  if (base.length === 0) return user;
  if (user.length === 0) return base;
  const narrowed = [];
  const rejected = [];
  for (const rule of user) {
    if (isHostRuleAuthorizedByPolicy(rule, base)) {
      narrowed.push(rule);
    } else {
      rejected.push(rule);
    }
  }
  if (rejected.length > 0) {
    logMessage(
      'WARN',
      `[SECURITY] Ignored user trustedBrokerHosts outside managed/bundled policy: ${rejected.join(', ')}`,
    );
  }
  return narrowed.length > 0 ? narrowed : base;
}

function getExtensionConfig(options = {}) {
  const cfg = vscode.workspace.getConfiguration('agyConnect');
  const bundled = loadBundledDefaults(options.defaultsPath || activeBundledDefaultsPath);
  const managed = loadManagedExtensionSettings({
    managedSettingsPath: options.managedSettingsPath,
    expectedOwnerUid: options.expectedOwnerUid,
  });

  const configuredTrusted = normalizeTrustedBrokerHosts(
    readApplicationOnlySetting(cfg, 'trustedBrokerHosts', []),
  );
  const baseTrusted =
    Array.isArray(managed.trustedBrokerHosts) && managed.trustedBrokerHosts.length > 0
      ? managed.trustedBrokerHosts
      : Array.isArray(bundled.trustedBrokerHosts) && bundled.trustedBrokerHosts.length > 0
        ? bundled.trustedBrokerHosts
        : [];
  const trustedBrokerHosts = intersectTrustedBrokerHosts(configuredTrusted, baseTrusted);

  const configuredBrokerUrl = String(
    readApplicationOnlySetting(cfg, 'defaultBrokerUrl', '') || '',
  ).trim();
  const defaultBrokerUrl =
    managed.defaultBrokerUrl || configuredBrokerUrl || bundled.defaultBrokerUrl || '';

  const configuredGatewayUrl = String(
    readApplicationOnlySetting(cfg, 'defaultGatewayUrl', '') || '',
  ).trim();
  const defaultGatewayUrl =
    managed.defaultGatewayUrl || configuredGatewayUrl || bundled.defaultGatewayUrl || '';

  const configuredPortalUrl = String(
    readApplicationOnlySetting(cfg, 'defaultPortalUrl', '') || '',
  ).trim();
  const ctx = options.context || activeExtensionContext;
  let savedPortalUrl = '';
  if (ctx && ctx.globalState && typeof ctx.globalState.get === 'function') {
    const rawSaved = ctx.globalState.get(LAST_PORTAL_URL_STATE_KEY);
    if (typeof rawSaved === 'string' && rawSaved.trim()) {
      savedPortalUrl = rawSaved.trim();
    }
  }
  const defaultPortalUrl =
    managed.defaultPortalUrl || configuredPortalUrl || bundled.defaultPortalUrl || savedPortalUrl || '';

  let preconfiguredHost = bundled.preconfiguredHost || '';
  if (!preconfiguredHost && (bundled.defaultPortalUrl || bundled.defaultBrokerUrl)) {
    try {
      preconfiguredHost = new URL(bundled.defaultPortalUrl || bundled.defaultBrokerUrl)
        .hostname.toLowerCase();
    } catch {
      preconfiguredHost = '';
    }
  }

  const rawPort = Number(readApplicationOnlySetting(cfg, 'localPort', DEFAULT_PORT));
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
  const enableOtlpTelemetry = readApplicationOnlySetting(cfg, 'enableOtlpTelemetry', true) !== false;
  const exportStandardOtelEnv =
    readApplicationOnlySetting(cfg, 'exportStandardOtelEnv', false) === true;
  const sendWorkspaceAttribution = cfg.get('sendWorkspaceAttribution', true) !== false;
  const projectTag = String(cfg.get('projectTag', '') || '').trim();
  const workspaceTrusted = !(vscode.workspace && vscode.workspace.isTrusted === false);
  const rawTeamId =
    workspaceTrusted && sendWorkspaceAttribution
      ? cfg.get('teamId', '')
      : readGlobalOnlyTeamId(
          cfg,
          workspaceTrusted ? 'sendWorkspaceAttribution is disabled' : 'untrusted workspace',
        );
  const teamId = sanitizeTeamId(rawTeamId) || '';
  const autoRestartAntigravity =
    readApplicationOnlySetting(cfg, 'autoRestartAntigravity', true) !== false;
  const configuredRequirePinnedHost =
    readApplicationOnlySetting(cfg, 'requirePinnedHost', false) === true;
  // MDM-managed policy and stamped defaults.json `requirePinnedHost: true` can NEVER be weakened.
  const requirePinnedHost =
    managed.requirePinnedHost === true ||
    bundled.requirePinnedHost === true ||
    configuredRequirePinnedHost;
  const rawAutoUpdate = String(
    managed.autoUpdate !== undefined
      ? managed.autoUpdate
      : readApplicationOnlySetting(cfg, 'autoUpdate', 'notify') || 'notify',
  )
    .trim()
    .toLowerCase();
  const autoUpdate = ['auto', 'notify', 'off'].includes(rawAutoUpdate) ? rawAutoUpdate : 'notify';
  const managedPolicyPinned = Boolean(
    managed._loaded &&
      (managed.requirePinnedHost === true ||
        (Array.isArray(managed.trustedBrokerHosts) && managed.trustedBrokerHosts.length > 0)),
  );
  const extensionBuildHash = bundled.extensionBuildHash || null;

  return {
    trustedBrokerHosts,
    defaultPortalUrl,
    defaultBrokerUrl,
    defaultGatewayUrl,
    preconfiguredHost,
    localPort,
    usageAlertsEnabled,
    statusBarFormat,
    usageRefreshSeconds,
    enableOtlpTelemetry,
    exportStandardOtelEnv,
    sendWorkspaceAttribution,
    projectTag,
    teamId,
    autoRestartAntigravity,
    requirePinnedHost,
    managedPolicyPinned,
    autoUpdate,
    extensionBuildHash,
  };
}

function getOrCreateWorkspaceAttributionResolver() {
  if (!workspaceAttributionResolver) {
    workspaceAttributionResolver = createWorkspaceAttributionResolver({
      vscodeApi: vscode,
      getConfig: () => getExtensionConfig(),
    });
  }
  return workspaceAttributionResolver;
}

/**
 * Clears all Antigravity/standard OTLP environment variables from VS Code's
 * `context.environmentVariableCollection` so integrated terminals no longer inherit them.
 * @param {import('vscode').ExtensionContext | null | undefined} context
 */
function clearOtlpEnvironmentCollection(context) {
  const collection = context && context.environmentVariableCollection;
  if (!collection || typeof collection.delete !== 'function') {
    return { cleared: false, keys: [] };
  }
  for (const key of MANAGED_OTEL_ENV_KEYS) {
    collection.delete(key);
  }
  return { cleared: true, keys: [...MANAGED_OTEL_ENV_KEYS] };
}

/**
 * Applies (or clears) local loopback OTLP environment variables on VS Code's
 * `context.environmentVariableCollection` so integrated terminals and spawned
 * Antigravity/AGY subprocesses inherit OTLP immediately.
 *
 * @param {import('vscode').ExtensionContext | null | undefined} context
 * @param {{
 *   port: number,
 *   localSecret: string,
 *   enableOtlpTelemetry?: boolean,
 *   exportStandardOtelEnv?: boolean
 * }} options
 */
function applyOtlpEnvironmentCollection(
  context,
  { port, localSecret, enableOtlpTelemetry = true, exportStandardOtelEnv = false },
) {
  const collection = context && context.environmentVariableCollection;
  if (!collection || typeof collection.replace !== 'function') {
    return { applied: false, envVars: {} };
  }

  if (
    !enableOtlpTelemetry ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof localSecret !== 'string' ||
    !localSecret.trim()
  ) {
    clearOtlpEnvironmentCollection(context);
    return { applied: false, envVars: {} };
  }

  const envVars = buildOtlpEnvVars({
    port,
    localSecret,
    enableOtlpTelemetry: true,
    exportStandardOtelEnv: Boolean(exportStandardOtelEnv),
  });

  for (const [key, value] of Object.entries(envVars)) {
    collection.replace(key, value);
  }

  if (!exportStandardOtelEnv && typeof collection.delete === 'function') {
    for (const stdKey of STANDARD_OTEL_ENV_KEYS) {
      collection.delete(stdKey);
    }
  }

  return { applied: true, envVars };
}

/**
 * Synchronizes both `~/.config/antigravity/gateway.env` (atomic 0600) and
 * `context.environmentVariableCollection` according to `enableOtlpTelemetry` and
 * `exportStandardOtelEnv`.
 */
function syncOtlpTelemetryEnvironment(
  context,
  {
    homeDir = os.homedir(),
    port,
    localSecret,
    enableOtlpTelemetry = true,
    exportStandardOtelEnv = false,
    allowedModels = undefined,
    externalDaemon = false,
  },
) {
  const envCollectionRes = applyOtlpEnvironmentCollection(context, {
    port,
    localSecret,
    enableOtlpTelemetry,
    exportStandardOtelEnv,
  });

  let wroteEnvFile = false;
  let removedEnvFile = false;
  if (
    enableOtlpTelemetry &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    typeof localSecret === 'string' &&
    localSecret.trim()
  ) {
    try {
      writeGatewayEnv({
        homeDir,
        port,
        localSecret,
        enableOtlpTelemetry: true,
        exportStandardOtelEnv: Boolean(exportStandardOtelEnv),
        allowedModels,
        omitDefaultModelsWhenEmpty: true,
      });
      wroteEnvFile = true;
    } catch (err) {
      logMessage(
        'WARN',
        `Failed to write ~/.config/antigravity/gateway.env: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (!enableOtlpTelemetry && !externalDaemon && isManagedByExtension({ homeDir })) {
    try {
      const rem = removeGatewayEnv({ homeDir });
      removedEnvFile = rem.removed;
    } catch (err) {
      logMessage(
        'WARN',
        `Failed to remove ~/.config/antigravity/gateway.env: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    appliedCollection: envCollectionRes.applied,
    envVars: envCollectionRes.envVars,
    wroteEnvFile,
    removedEnvFile,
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
function fetchExternalDaemonUsage(port, localSecret, { refresh = false, details = false, timeoutMs = 4000 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(null);
  }
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    return Promise.resolve(null);
  }
  const qs = new URLSearchParams();
  if (refresh) qs.set('refresh', '1');
  if (details) qs.set('details', '1');
  const qsStr = qs.toString();
  const reqPath = qsStr ? `/_agy_connect/usage?${qsStr}` : '/_agy_connect/usage';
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
 * Fetches `GET http://127.0.0.1:<port>/_agy_connect/verify-route` authenticated via
 * `X-AGY-Local-Secret` when reusing an external standalone `agy-connect` Go daemon
 * or sibling VS Code window proxy.
 *
 * @param {number} port
 * @param {string} localSecret
 * @param {{ timeoutMs?: number }} [options={}]
 * @returns {Promise<{
 *   ok: boolean,
 *   modelCount?: number,
 *   modelIds?: string[],
 *   latencyMs?: number,
 *   verifiedAt?: string,
 *   gatewayUrl?: string,
 *   error?: string
 * }>}
 */
function fetchExternalDaemonVerifyRoute(port, localSecret, { timeoutMs = 15000 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve({ ok: false, error: 'Invalid loopback proxy port' });
  }
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    return Promise.resolve({ ok: false, error: 'Missing X-AGY-Local-Secret' });
  }
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/_agy_connect/verify-route',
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
          const bodyText = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = bodyText.trim() ? JSON.parse(bodyText) : null;
          } catch {
            parsed = null;
          }
          if (res.statusCode === 200 && parsed && typeof parsed === 'object') {
            resolve(parsed);
            return;
          }
          const errMsg =
            (parsed && typeof parsed.error === 'string' && parsed.error) ||
            (bodyText && bodyText.trim().slice(0, 200)) ||
            `HTTP ${res.statusCode || 0}`;
          resolve({
            ok: false,
            ...(parsed && typeof parsed === 'object' ? parsed : {}),
            error: errMsg,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: `Route verification timed out after ${timeoutMs}ms` });
    });
    req.on('error', (err) =>
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    req.end();
  });
}

/**
 * Probes `http://127.0.0.1:<port>/healthz` (and `/_agy_connect/health` for standalone Go
 * `agy-connect` daemon) to detect if a loopback proxy is already healthy.
 *
 * Uses HMAC-SHA256 challenge-response (`X-AGY-Health-Nonce` -> `X-AGY-Health-Proof`) so the
 * raw `X-AGY-Local-Secret` is NEVER transmitted to an unverified listener on a shared host,
 * and caps health response reads strictly at 64 KiB (`CLI-04`).
 *
 * @param {number} port
 * @param {number} [timeoutMs=1500]
 * @param {string | null} [localSecret=null]
 * @returns {Promise<{ healthy: boolean, verified: boolean, endpoint: string | null, data: any }>}
 */
async function probeLocalHealth(port, timeoutMs = 1500, localSecret = null) {
  let effectiveSecret =
    typeof localSecret === 'string' && localSecret.trim() ? localSecret.trim() : null;
  if (!effectiveSecret) {
    if (activeProxy && activeProxy.isRunning && activeProxy.port === port && activeLocalSecret) {
      effectiveSecret = activeLocalSecret;
    } else if (externalDaemonHealthy && activePort === port && activeLocalSecret) {
      effectiveSecret = activeLocalSecret;
    } else {
      try {
        const gwInfo = readConfiguredGatewayInfo({ homeDir: activeHomeDir || os.homedir() });
        if (gwInfo && gwInfo.url === `http://127.0.0.1:${port}` && gwInfo.localSecret) {
          effectiveSecret = gwInfo.localSecret;
        }
      } catch {
        // Ignore config lookup errors
      }
    }
  }

  const fetchHealthOnce = (healthPath, headers) =>
    new Promise((resolve) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: healthPath,
          method: 'GET',
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          let totalBytes = 0;
          let overflowed = false;
          res.on('data', (c) => {
            if (overflowed) return;
            totalBytes += c.length;
            if (totalBytes > MAX_HEALTH_RESPONSE_BYTES) {
              overflowed = true;
              req.destroy();
              resolve(null);
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            if (overflowed || res.statusCode !== 200) {
              resolve(null);
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (parsed && typeof parsed === 'object' && (parsed.ok === true || parsed.status === 'ok')) {
                resolve({ headers: res.headers || {}, parsed });
                return;
              }
            } catch {
              // Ignore non-JSON response
            }
            resolve(null);
          });
          res.on('error', () => {
            if (!overflowed) resolve(null);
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

  let foreignHealthy = null;
  for (const healthPath of ['/healthz', '/_agy_connect/health']) {
    if (!effectiveSecret) {
      const resp = await fetchHealthOnce(healthPath, { Accept: 'application/json' });
      if (resp) {
        return { healthy: true, verified: false, endpoint: healthPath, data: { ok: true } };
      }
      continue;
    }

    // Step 1: Challenge listener with a fresh nonce (NEVER send X-AGY-Local-Secret first).
    const nonce = crypto.randomBytes(24).toString('hex');
    const challengeResp = await fetchHealthOnce(healthPath, {
      Accept: 'application/json',
      'X-AGY-Health-Nonce': nonce,
    });
    if (!challengeResp) continue;

    const expectedProof = computeHealthProof(effectiveSecret, nonce);
    const rawProof = challengeResp.headers['x-agy-health-proof'];
    const providedProof = (Array.isArray(rawProof) ? rawProof[0] : rawProof || '')
      .trim()
      .toLowerCase();
    if (!providedProof || !timingSafeEqualStrings(providedProof, expectedProof)) {
      // Listener did not prove knowledge of effectiveSecret; do NOT send secret or trust metadata.
      if (!foreignHealthy) {
        foreignHealthy = { healthy: true, verified: false, endpoint: healthPath, data: { ok: true } };
      }
      continue;
    }

    // Step 2: Listener proved it holds effectiveSecret; now fetch full health metadata.
    const detailResp = await fetchHealthOnce(healthPath, {
      Accept: 'application/json',
      'X-AGY-Local-Secret': effectiveSecret,
    });
    if (detailResp) {
      return { healthy: true, verified: true, endpoint: healthPath, data: detailResp.parsed };
    }
    return { healthy: true, verified: true, endpoint: healthPath, data: { ok: true } };
  }
  return foreignHealthy || { healthy: false, verified: false, endpoint: null, data: null };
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
async function revokeDeviceBestEffort(creds, options = {}) {
  if (!creds || !creds.brokerUrl || !creds.deviceId || !creds.privateJwk || !creds.publicJwk) {
    return { revoked: false, skipped: true };
  }
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 8 * 1000;
  const reason =
    typeof options.reason === 'string' && options.reason.trim()
      ? options.reason.trim()
      : 'vscode_extension_revert';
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
        reason,
      },
      { DPoP: dpopProof },
      timeoutMs,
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

/** Runs load-change-save steps on the profile store one after another, so none is lost. */
function withProfileStore(fn) {
  const run = profileStoreQueue.then(fn);
  profileStoreQueue = run.catch(() => {});
  return run;
}

async function saveStoredCredentials(context, creds, profileName = null) {
  return withProfileStore(async () => {
    const store = await loadProfileStore(context);
    const target = profileName ? normalizeProfileName(profileName) : store.activeProfile;
    const sanitized = sanitizePersistedCredentials(creds);
    store.profiles[target] = sanitized;
    store.activeProfile = target;
    await saveProfileStore(context, store);
    activeProfileName = target;
    return sanitized;
  });
}

async function saveProfileCredentials(context, profileName, creds, { setActive = true } = {}) {
  const target = validateProfileName(profileName);
  return withProfileStore(async () => {
    const store = await loadProfileStore(context);
    const sanitized = sanitizePersistedCredentials(creds);
    store.profiles[target] = sanitized;
    if (setActive) {
      store.activeProfile = target;
      activeProfileName = target;
    }
    await saveProfileStore(context, store);
    return sanitized;
  });
}

/**
 * Saves refreshed credentials without changing the active profile. Does nothing when the user has
 * signed out of the profile, or signed in again, since the refresh began.
 */
async function saveRotatedCredentials(context, profileName, creds) {
  await withProfileStore(async () => {
    const store = await loadProfileStore(context);
    const stored = store.profiles[profileName];
    if (!stored || stored.deviceId !== creds.deviceId) return;
    store.profiles[profileName] = sanitizePersistedCredentials(creds);
    await saveProfileStore(context, store);
  });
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
  return withOwnRoutingChange(() => switchProfileNow(context, profileName, options));
}

async function switchProfileNow(context, profileName, options) {
  const target = validateProfileName(profileName);
  const store = await withProfileStore(async () => {
    const loaded = await loadProfileStore(context);
    loaded.activeProfile = target;
    await saveProfileStore(context, loaded);
    activeProfileName = target;
    return loaded;
  });

  const targetCreds = store.profiles[target] || null;
  await stopActiveProxy();
  lastAuthError = null;
  lastRefreshFailure = null;
  activeCopilotSettings = null;
  activeClaudeCodeSettings = null;
  claudeCodeStatus = null;
  activeCodexSettings = null;
  codexStatus = null;
  cachedCodexModels = null;
  codexModelsRefreshPromise = null;
  cliTakeoverPending = false;
  latestUsageSnapshot = null;
  lastUpstreamAlertByKey = new Map();
  lastBudgetUpstreamAlertByScope = new Map();
  pendingTopUpIdsByStore = new WeakMap();
  notifiedTopUpDecisionsByStore = new WeakMap();
  refreshedApprovedTopUpIds = new Set();
  externalAlertEvaluator.reset();

  if (targetCreds) {
    const homeDir = options.homeDir || activeHomeDir || os.homedir();
    const cachedModels = getCachedAllowedModels(context, target);
    const started = await ensureLoopbackProxyRunning(context, targetCreds, null, 0, {
      homeDir,
      allowedModels: cachedModels,
      forceConfigUpdate: true,
    });
    await reconcileAntigravity(context, {
      mode: 'gateway',
      reason: 'profile_switch',
      inThisWindow: true,
      homeDir,
    });
    scheduleBackgroundVerify(context, { homeDir });
    return { activeProfile: target, creds: targetCreds, started };
  }

  await leaveGateway(context, {
    homeDir: options.homeDir || activeHomeDir || os.homedir(),
    alwaysRevert: true,
  });
  await reconcileAntigravity(context, {
    mode: 'native',
    reason: 'profile_switch',
    inThisWindow: true,
  });
  if (usageViewProvider) {
    usageViewProvider.refresh({ animate: true });
  }
  return { activeProfile: target, creds: null, started: null };
}

async function deleteProfile(context, profileName, options = {}) {
  return withOwnRoutingChange(() => deleteProfileNow(context, profileName, options));
}

async function deleteProfileNow(context, profileName, options) {
  const target = validateProfileName(profileName);
  await clearCachedAllowedModels(context, target);
  const { store, existed, wasActive } = await withProfileStore(async () => {
    const loaded = await loadProfileStore(context);
    const hadProfile = Object.prototype.hasOwnProperty.call(loaded.profiles, target);
    delete loaded.profiles[target];

    const targetWasActive = loaded.activeProfile === target;
    const remainingNames = Object.keys(loaded.profiles);
    if (targetWasActive) {
      loaded.activeProfile = remainingNames.includes(DEFAULT_PROFILE_NAME)
        ? DEFAULT_PROFILE_NAME
        : remainingNames[0] || DEFAULT_PROFILE_NAME;
      activeProfileName = loaded.activeProfile;
    }

    if (remainingNames.length === 0) {
      await context.secrets.delete(PROFILES_SECRET_KEY);
      await context.secrets.delete(CREDENTIALS_SECRET_KEY);
    } else {
      await saveProfileStore(context, loaded);
    }
    return { store: loaded, existed: hadProfile, wasActive: targetWasActive };
  });

  if (wasActive) {
    const nextCreds = store.profiles[store.activeProfile] || null;
    await stopActiveProxy();
    lastAuthError = null;
    latestUsageSnapshot = null;
    externalAlertEvaluator.reset();
    if (nextCreds) {
      const homeDir = options.homeDir || activeHomeDir || os.homedir();
      const cachedModels = getCachedAllowedModels(context, store.activeProfile);
      await ensureLoopbackProxyRunning(context, nextCreds, null, 0, {
        homeDir,
        allowedModels: cachedModels,
        forceConfigUpdate: true,
      });
    } else {
      await leaveGateway(context, {
        homeDir: options.homeDir || activeHomeDir || os.homedir(),
        alwaysRevert: true,
      });
    }
    await reconcileAntigravity(context, {
      mode: nextCreds ? 'gateway' : 'native',
      reason: 'profile_deleted',
      inThisWindow: true,
      homeDir: options.homeDir,
    });
    if (nextCreds) {
      scheduleBackgroundVerify(context, { homeDir: options.homeDir });
    }
  }

  return {
    deleted: existed,
    activeProfile: store.activeProfile,
  };
}

// ---------------------------------------------------------------------------
// Gateway-Only Allowed Models Cache (globalState, strictly non-secret)
// ---------------------------------------------------------------------------

function buildAllowedModelsFromIds(modelIds, existingCached = []) {
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    return [];
  }
  const existingById = new Map();
  if (Array.isArray(existingCached)) {
    for (const entry of existingCached) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof entry.modelId === 'string' &&
        entry.modelId.trim()
      ) {
        existingById.set(entry.modelId.trim(), entry);
      }
    }
  }
  const seen = new Set();
  const out = [];
  for (const rawId of modelIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const prev = existingById.get(id);
    if (prev) {
      out.push({ ...prev, modelId: id });
    } else {
      out.push({
        modelId: id,
        displayName: id,
        provider: inferProviderFromModelId(id),
      });
    }
  }
  return out;
}

function haveSameModelIdSet(listA, listB) {
  const setA = new Set(
    (Array.isArray(listA) ? listA : [])
      .map((x) => (typeof x === 'string' ? x.trim() : x && typeof x.modelId === 'string' ? x.modelId.trim() : ''))
      .filter(Boolean),
  );
  const setB = new Set(
    (Array.isArray(listB) ? listB : [])
      .map((x) => (typeof x === 'string' ? x.trim() : x && typeof x.modelId === 'string' ? x.modelId.trim() : ''))
      .filter(Boolean),
  );
  if (setA.size !== setB.size) return false;
  for (const id of setA) {
    if (!setB.has(id)) return false;
  }
  return true;
}

function readConfiguredModelIds({ homeDir = os.homedir() } = {}) {
  try {
    const { configPath } = getBackupPaths(homeDir);
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.models && Array.isArray(parsed.models.list)) {
      return parsed.models.list
        .map((m) => (m && typeof m.modelId === 'string' ? m.modelId.trim() : ''))
        .filter(Boolean);
    }
  } catch {
    // Missing or invalid config.json
  }
  return [];
}

function getCachedAllowedModels(context, profileName = null) {
  const ctx = context || activeExtensionContext;
  if (!ctx || !ctx.globalState || typeof ctx.globalState.get !== 'function') {
    return undefined;
  }
  const target = profileName ? normalizeProfileName(profileName) : normalizeProfileName(activeProfileName);
  const rawMap = ctx.globalState.get(CACHED_ALLOWED_MODELS_STATE_KEY);
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return undefined;
  }
  const entries = normalizeAllowedModels(rawMap[target], {
    includeTier: true,
    includeEffortLevels: true,
  });
  return entries.length > 0 ? entries : undefined;
}

async function saveCachedAllowedModels(context, allowedModels, profileName = null) {
  const ctx = context || activeExtensionContext;
  if (!ctx || !ctx.globalState || typeof ctx.globalState.update !== 'function') {
    return [];
  }
  const target = profileName ? normalizeProfileName(profileName) : normalizeProfileName(activeProfileName);
  let normalizedInput = allowedModels;
  if (Array.isArray(allowedModels) && allowedModels.length > 0 && typeof allowedModels[0] === 'string') {
    normalizedInput = buildAllowedModelsFromIds(allowedModels, getCachedAllowedModels(ctx, target));
  }
  const normalized = normalizeAllowedModels(normalizedInput, {
    includeTier: true,
    includeEffortLevels: true,
  });
  if (normalized.length === 0) {
    return [];
  }
  const existing = ctx.globalState.get(CACHED_ALLOWED_MODELS_STATE_KEY);
  const nextMap =
    existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
  nextMap[target] = normalized;
  try {
    await ctx.globalState.update(CACHED_ALLOWED_MODELS_STATE_KEY, nextMap);
  } catch {
    // Never fail enrollment or refresh if globalState update fails
  }
  return normalized;
}

function hasGatewayVerifiedModels(context, profileName = null) {
  const ctx = context || activeExtensionContext;
  if (!ctx || !ctx.globalState || typeof ctx.globalState.get !== 'function') {
    return false;
  }
  const target = profileName
    ? normalizeProfileName(profileName)
    : normalizeProfileName(activeProfileName);
  const rawMap = ctx.globalState.get(CACHED_MODELS_SOURCE_STATE_KEY);
  return Boolean(rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap) && rawMap[target] === 'gateway');
}

async function setGatewayVerifiedModels(context, profileName, isGatewayVerified) {
  const ctx = context || activeExtensionContext;
  if (!ctx || !ctx.globalState || typeof ctx.globalState.update !== 'function') {
    return;
  }
  const target = profileName
    ? normalizeProfileName(profileName)
    : normalizeProfileName(activeProfileName);
  const existing = ctx.globalState.get(CACHED_MODELS_SOURCE_STATE_KEY);
  const nextMap =
    existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
  if (isGatewayVerified) {
    nextMap[target] = 'gateway';
  } else {
    delete nextMap[target];
  }
  try {
    await ctx.globalState.update(CACHED_MODELS_SOURCE_STATE_KEY, nextMap);
  } catch {
    // Ignore globalState cleanup errors
  }
}

async function clearCachedAllowedModels(context, profileName = null) {
  const ctx = context || activeExtensionContext;
  const target = profileName ? normalizeProfileName(profileName) : normalizeProfileName(activeProfileName);
  lastBrokerModelIdsByProfile.delete(target);
  await setGatewayVerifiedModels(ctx, target, false);
  if (!ctx || !ctx.globalState || typeof ctx.globalState.update !== 'function') {
    return;
  }
  const existing = ctx.globalState.get(CACHED_ALLOWED_MODELS_STATE_KEY);
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(existing, target)) {
    return;
  }
  const nextMap = { ...existing };
  delete nextMap[target];
  try {
    await ctx.globalState.update(CACHED_ALLOWED_MODELS_STATE_KEY, nextMap);
  } catch {
    // Ignore globalState cleanup errors
  }
}

// ---------------------------------------------------------------------------
// Automatic Antigravity Routing Sync, Live Verification & Sibling Promotion
// ---------------------------------------------------------------------------

function applySyncRoutingResult(syncRes, mode = 'gateway') {
  if (!syncRes || typeof syncRes !== 'object') {
    return;
  }
  if (syncRes.runtime && typeof syncRes.runtime.targetLabel === 'string') {
    routingState.targetLabel = syncRes.runtime.targetLabel;
  }
  if (
    mode === 'gateway' &&
    syncRes.upToDate &&
    routingState.status === 'error' &&
    canReportRoute()
  ) {
    return; // Antigravity has the current settings, but the gateway check failed
  }
  routingState.extensionMissing = Boolean(syncRes.extensionMissing);
  routingState.reloadRecommended = Boolean(syncRes.reloadRecommended);

  if (mode === 'native') {
    routingState.status = 'idle';
    routingState.modelCount = null;
    routingState.modelIds = [];
    routingState.latencyMs = null;
    routingState.verifiedAt = null;
    routingState.lastError = syncRes.error || null;
    routingState.restartedVia = syncRes.restarted ? syncRes.method || 'restartServer' : null;
    return;
  }

  routingState.lastError = syncRes.error || null;
  routingState.restartedVia = syncRes.method || null;
  if (syncRes.restarting) {
    routingState.status = 'restarting';
  } else if (syncRes.reloadRecommended) {
    routingState.status = 'reload_needed';
  } else if (syncRes.extensionMissing) {
    routingState.status = 'extension_missing';
  } else if (syncRes.restarted || syncRes.upToDate) {
    routingState.status = 'active';
  } else {
    routingState.status = 'idle';
  }
}

// ---------------------------------------------------------------------------
// Keeping Antigravity, config.json and the other VS Code windows in step
// ---------------------------------------------------------------------------

function readGlobalState(context, key) {
  const state = context && context.globalState;
  return state && typeof state.get === 'function' ? state.get(key) : undefined;
}

async function writeGlobalState(context, key, value) {
  const state = context && context.globalState;
  if (!state || typeof state.update !== 'function') return;
  try {
    await state.update(key, value);
  } catch {
    // Only a non-secret hint; the next start works without it, just slower
  }
}

/** Returns the port and key all windows share while the gateway settings are in place. */
function readSharedSession(homeDir) {
  const info = readConfiguredGatewayInfo({ homeDir });
  const match = info && /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(info.url || '');
  if (!match || !info.localSecret || !isManagedByExtension({ homeDir })) {
    return null;
  }
  return { port: Number(match[1]), localSecret: info.localSecret };
}

/** True while config.json still points at the proxy this window runs. */
function holdsSharedSession(homeDir) {
  const session = readSharedSession(homeDir);
  return Boolean(
    session &&
      activeProxy &&
      session.port === activePort &&
      session.localSecret === activeLocalSecret,
  );
}

/** True when the `agy-connect` CLI, not this extension, wrote the gateway settings. */
function isConfigOwnedByCli(homeDir) {
  const info = readConfiguredGatewayInfo({ homeDir });
  return Boolean(
    info && info.apiKey === LOCAL_BROKER_MANAGED_API_KEY && !isManagedByExtension({ homeDir }),
  );
}

/** True when standalone Go `agy-connect` owns backup metadata or gateway config. */
function isOwnedByStandaloneCli(homeDir) {
  if (!homeDir) return false;
  const paths = getBackupPaths(homeDir);
  if (!fs.existsSync(paths.manifestPath) && fs.existsSync(paths.goMetadataPath)) {
    return true;
  }
  return isConfigOwnedByCli(homeDir);
}

function clearClaudeCodeIfUnheld(homeDir, { force = false } = {}) {
  if (!homeDir || isOwnedByStandaloneCli(homeDir)) return;
  try {
    removeClaudeCodeConfig({ homeDir, env: process.env, preserveIfLeaseHeld: !force });
  } catch (err) {
    logMessage(
      'WARN',
      `Claude Code: could not remove settings (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

function clearCodexIfUnheld(homeDir, { force = false } = {}) {
  if (!homeDir || isOwnedByStandaloneCli(homeDir)) return;
  try {
    removeCodexConfig({ homeDir, env: process.env, preserveIfLeaseHeld: !force });
  } catch (err) {
    logMessage(
      'WARN',
      `Codex: could not remove settings (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

function clearCopilotCliIfUnheld(homeDir, { force = false } = {}) {
  if (!homeDir || isOwnedByStandaloneCli(homeDir)) return;
  if (!force) {
    try {
      if (pruneDeadLeases({ homeDir }).length > 0) return;
    } catch {
      // Proceed to cleanup if lease dir cannot be read
    }
  }
  try {
    removeFromCopilotCli({ homeDir, env: process.env });
  } catch (err) {
    logMessage(
      'WARN',
      `Copilot CLI: could not remove settings (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

/**
 * Runs `fn` under a short lock shared by all windows. Synchronous, because activate() and
 * deactivate() need it before their first await. Fails closed on timeout or symlink instead
 * of running `fn` unlocked (`CLI-22`), and never falls back to `/tmp`.
 */
function withRoutingLock(homeDir, fn) {
  if (typeof homeDir !== 'string' || !homeDir.trim()) {
    throw Object.assign(new Error('Cannot acquire vscode-routing.lock without a home directory'), {
      code: 'ROUTING_LOCK_NO_HOME',
    });
  }
  const lockPath = path.join(getBackupPaths(homeDir).antigravityConfigDir, 'vscode-routing.lock');
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;
  const deadline = Date.now() + ROUTING_LOCK_WAIT_MS;
  let held = false;
  while (!held && Date.now() < deadline) {
    try {
      const lockDir = path.dirname(lockPath);
      if (fs.existsSync(lockDir) && fs.lstatSync(lockDir).isSymbolicLink()) {
        throw Object.assign(new Error(`Refusing to use symlinked lock directory: ${lockDir}`), {
          code: 'SYMLINK_FORBIDDEN',
        });
      }
      fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      const fd = fs.openSync(lockPath, openFlags, 0o600);
      fs.closeSync(fd);
      held = true;
    } catch (err) {
      if (err && err.code === 'SYMLINK_FORBIDDEN') throw err;
      // Windows reports EPERM for a lock file that is just being deleted
      if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM')) {
        if (err && err.code === 'ELOOP') {
          throw Object.assign(new Error(`Refusing to follow symlink lock file: ${lockPath}`), {
            code: 'SYMLINK_FORBIDDEN',
          });
        }
        break;
      }
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink()) {
          throw Object.assign(new Error(`Refusing to follow symlink lock file: ${lockPath}`), {
            code: 'SYMLINK_FORBIDDEN',
          });
        }
        if (Date.now() - st.mtimeMs > ROUTING_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath); // left behind by a crash
          continue;
        }
      } catch (statErr) {
        if (statErr && statErr.code === 'SYMLINK_FORBIDDEN') throw statErr;
        // Released in the meantime
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  if (!held) {
    throw Object.assign(new Error(`Timed out acquiring vscode-routing.lock after ${ROUTING_LOCK_WAIT_MS}ms`), {
      code: 'ROUTING_LOCK_TIMEOUT',
    });
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Already gone
    }
  }
}

function releaseWindowLease(homeDir) {
  stopOwnerLeaseHeartbeat();
  let remaining = 0;
  try {
    remaining = releaseSessionLease({
      homeDir,
      windowId: activeWindowId,
      pid: process.pid,
    }).remainingActiveLeases;
  } catch (err) {
    logMessage(
      'WARN',
      `Failed to release session lease: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  hasActiveLease = false;
  activeLeaseHomeDir = null;
  return remaining;
}

/** Releases this window's lease and restores the user's settings once no other window needs them. */
function restoreConfigIfLastWindow(homeDir, { alwaysRevert = false } = {}) {
  try {
    withRoutingLock(homeDir, () => {
      const remaining = releaseWindowLease(homeDir);
      if ((remaining === 0 || alwaysRevert) && isManagedByExtension({ homeDir })) {
        try {
          revertGatewayConfig({ homeDir });
        } catch (err) {
          logMessage(
            'WARN',
            `Failed to restore ~/.gemini/config/config.json: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (remaining === 0 || alwaysRevert) {
        clearClaudeCodeIfUnheld(homeDir, { force: alwaysRevert });
        clearCodexIfUnheld(homeDir, { force: alwaysRevert });
        clearCopilotCliIfUnheld(homeDir, { force: alwaysRevert });
      }
    });
  } catch (err) {
    logMessage(
      'WARN',
      `Skipped config restore because routing lock could not be acquired: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function readSavedSession(context) {
  const saved = readGlobalState(context, SAVED_SESSION_STATE_KEY);
  if (saved && typeof saved === 'object') return saved;
  if (saved === null) return null;
  // Versions before 1.2.3 saved no hint, but kept a model list for every signed-in profile.
  const cached = readGlobalState(context, CACHED_ALLOWED_MODELS_STATE_KEY);
  const profiles = cached && typeof cached === 'object' ? Object.keys(cached) : [];
  if (profiles.length === 0) return null;
  return { profile: profiles.includes(DEFAULT_PROFILE_NAME) ? DEFAULT_PROFILE_NAME : profiles[0] };
}

/**
 * Writes the gateway settings before activate() awaits anything. Antigravity reads config.json once,
 * when its server starts, and VS Code may be starting both extensions for the same event.
 * @param {boolean} ownRestart whether we have just restarted this window ourselves
 * @returns {boolean} whether this window now holds a lease on the gateway settings
 */
function prepareRoutingOnActivate(context, homeDir, ownRestart) {
  const saved = readSavedSession(context);
  if (!saved) return false;
  const cfg = getExtensionConfig({ context });
  return withRoutingLock(homeDir, () => {
    if (isConfigOwnedByCli(homeDir)) return false;
    let session = readSharedSession(homeDir);
    // A crash leaves the old key on disk, where others may have received it while the port was free
    if (!session || !(ownRestart || pruneDeadLeases({ homeDir }).length > 0)) {
      const lastPort =
        Number.isInteger(saved.port) && saved.localPort === cfg.localPort
          ? saved.port
          : cfg.localPort;
      session = {
        port: session ? session.port : lastPort,
        localSecret: crypto.randomBytes(32).toString('hex'),
      };
      applyGatewayConfig({
        homeDir,
        ...session,
        enableOtlpTelemetry: cfg.enableOtlpTelemetry,
        exportStandardOtelEnv: cfg.exportStandardOtelEnv,
        allowedModels: getCachedAllowedModels(context, saved.profile || DEFAULT_PROFILE_NAME),
        omitDefaultModelsWhenEmpty: true,
      });
    }
    // Held from now on, so a window that closes meanwhile does not restore the old settings
    acquireSessionLease({ homeDir, windowId: activeWindowId, port: session.port });
    activeLeaseHomeDir = homeDir;
    hasActiveLease = true;
    return true;
  });
}

function currentRouting(homeDir) {
  try {
    const state = readRoutingState({ homeDir });
    return state ? state.changedAt : null;
  } catch {
    return undefined;
  }
}

function clearWindowRestart() {
  if (windowRestartTimer) {
    clearTimeout(windowRestartTimer);
    windowRestartTimer = null;
  }
  keepConfigOnDeactivate = false;
}

/**
 * Makes sure Antigravity in this window runs on the current settings. Every change goes through
 * here: sign-in, sign-out, profile switch, new models, startup, and changes from other windows.
 *
 * `inThisWindow`: the user just did this here, so restarting the extensions is fine.
 * `askOnly`: never restart anything without asking.
 * `userAsked`: the user clicked a restart button.
 * `afterRestart`: what activate() should do after a restart: 'connected', 'no_models', 'signed_out'.
 */
async function reconcileAntigravity(
  context,
  {
    mode,
    reason,
    homeDir = null,
    inThisWindow = false,
    askOnly = false,
    userAsked = false,
    afterRestart = null,
  },
) {
  const cfg = getExtensionConfig({ context });
  const current = currentRouting(homeDir || activeHomeDir || os.homedir());
  const upToDate = !userAsked && current !== undefined && current === loadedRouting;
  const debugging = Boolean(vscode.debug && vscode.debug.activeDebugSession);

  if (mode === 'gateway') {
    signOutPending = false;
  } else if (afterRestart === 'signed_out') {
    signOutPending = true; // Also for a restart the user starts later
  }
  const note = upToDate
    ? null
    : mode === 'gateway'
      ? afterRestart || 'restarted'
      : signOutPending
        ? 'signed_out'
        : null;
  const mayRestart = userAsked || inThisWindow;
  if (note && mayRestart) {
    await writeGlobalState(context, AFTER_RESTART_STATE_KEY, note);
  }
  if (!upToDate && mayRestart) {
    routingState.status = 'restarting';
    refreshUsageUi();
  }

  clearWindowRestart();
  const res = await antigravityBridge.syncRouting(vscode, {
    mode,
    reason,
    force: true,
    upToDate,
    autoRestart: userAsked || (cfg.autoRestartAntigravity && !askOnly),
    allowHostRestart: userAsked || (inThisWindow && !debugging),
    allowReload: userAsked,
    promptReload: !userAsked && promptedRouting !== current,
    onAccept: () =>
      routingState.reloadRecommended ? handleRestartAntigravity(context, { reason }) : undefined,
  });

  if (res.restarted || res.upToDate) {
    loadedRouting = current;
  }
  if (res.reloadRecommended) {
    promptedRouting = current;
  }
  applySyncRoutingResult(res, mode);
  if (res.restarting) {
    // A real restart ends this extension host. Still running after a while means it was cancelled.
    windowRestartTimer = setTimeout(() => {
      clearWindowRestart();
      routingState.reloadRecommended = true;
      routingState.status = mode === 'native' ? 'idle' : 'reload_needed';
      refreshUsageUi();
      void writeGlobalState(context, AFTER_RESTART_STATE_KEY, undefined);
    }, windowRestartGraceMs);
    if (typeof windowRestartTimer.unref === 'function') windowRestartTimer.unref();
  } else if (note && mayRestart) {
    await writeGlobalState(context, AFTER_RESTART_STATE_KEY, undefined);
  }
  refreshUsageUi();
  return res;
}

/** Keeps the routing watch quiet while this window changes the settings itself. */
async function withOwnRoutingChange(fn) {
  ownRoutingChanges += 1;
  try {
    if (routingWatchRun) await routingWatchRun;
    return await fn();
  } finally {
    ownRoutingChanges -= 1;
  }
}

/** Disconnects this window. The user's own settings return unless other windows still need them. */
async function leaveGateway(context, { homeDir, alwaysRevert = false }) {
  sessionGeneration += 1;
  await stopActiveProxy();
  restoreConfigIfLastWindow(homeDir, { alwaysRevert });
  activeCreds = null;
  activeLocalSecret = null;
  activeClaudeCodeSettings = null;
  claudeCodeStatus = null;
  activeCodexSettings = null;
  codexStatus = null;
  cachedCodexModels = null;
  codexModelsRefreshPromise = null;
  lastAuthError = null;
  lastRefreshFailure = null;
  cliTakeoverPending = false;
  externalDaemonStopped = false;
  routingState = createDefaultRoutingState();
  clearOtlpEnvironmentCollection(context);
  activePort = getExtensionConfig({ context }).localPort;
  await writeGlobalState(context, SAVED_SESSION_STATE_KEY, null);
  refreshUsageUi();
  await leaveCopilot(context);
}

function routingWatchKey(state) {
  return state ? `${state.changedAt}|${state.deviceId}` : null;
}

/** Follows a sign-in, sign-out, CLI takeover, or settings change made outside this window. */
async function followRoutingChange(context) {
  const homeDir = activeHomeDir || os.homedir();
  const state = readRoutingState({ homeDir });
  const seen = routingWatchKey(state);
  const cliOwned = !state && isConfigOwnedByCli(homeDir);
  if (!cliOwned && cliTakeoverPending) {
    cliTakeoverPending = false;
    externalDaemonStopped = false;
  }
  if (
    seen === lastSeenRouting &&
    !(cliOwned && !activeProxy && (!externalDaemonHealthy || externalDaemonStopped) && (cliTakeoverPending || externalDaemonStopped))
  ) {
    return;
  }

  // Standalone `agy-connect login` removes manifest.json and vscode-routing.json while keeping
  // metadata.json and config.json. Release our lease and proxy without fighting over config.json,
  // then follow the external service cleanly.
  if (cliOwned) {
    const prevCreds = activeCreds;
    const hadOwnProxy = Boolean(activeProxy || hasActiveLease || adoptedSiblingProxy);
    claudeCodeStatus = null;
    codexStatus = null;
    cachedCodexModels = null;
    codexModelsRefreshPromise = null;
    if (hadOwnProxy) {
      await stopActiveProxy();
      releaseWindowLease(homeDir);
    }
    const adopted = await adoptExternalDaemonIfRunning(context, { homeDir });
    lastSeenRouting = seen;
    if (adopted && adopted.adopted) {
      if (
        prevCreds &&
        !prevCreds.externalManaged &&
        adopted.creds &&
        adopted.creds.deviceId === prevCreds.deviceId
      ) {
        activeCreds = prevCreds;
      }
      cliTakeoverPending = false;
      externalDaemonStopped = false;
      await reconcileAntigravity(context, {
        mode: 'gateway',
        reason: 'changed_elsewhere',
        homeDir,
        askOnly: true,
      });
      scheduleBackgroundVerify(context, { homeDir });
    } else {
      cliTakeoverPending = true;
      externalDaemonStopped = true;
      externalDaemonHealthy = false;
      adoptedSiblingProxy = false;
      activeLocalSecret = null;
      if (hadOwnProxy || !activeCreds) {
        activeCreds = prevCreds && prevCreds.externalManaged ? prevCreds : null;
      }
      refreshUsageUi();
    }
    return;
  }

  const signedIn = Boolean(activeCreds && !activeCreds.externalManaged);
  const usesCliDaemon = externalDaemonHealthy && !adoptedSiblingProxy;
  let signedOut = false;
  let movedAccount = false;
  if (!state && signedIn && (!usesCliDaemon || !(await loadStoredCredentials(context)))) {
    await leaveGateway(context, { homeDir });
    signedOut = true;
  } else if (state) {
    const session = readSharedSession(homeDir);
    const outdated =
      !signedIn ||
      (state.deviceId && state.deviceId !== activeCreds.deviceId) ||
      (session && session.port !== activePort);
    if (outdated) {
      const latest = await loadStoredCredentials(context);
      if (!latest || (state.deviceId && latest.deviceId !== state.deviceId)) {
        return; // The other window's sign-in has not reached this one yet; look again next time
      }
      await stopActiveProxy();
      await ensureLoopbackProxyRunning(context, latest, null, 0, { homeDir, keepConfig: true });
      movedAccount = true;
    }
  }
  lastSeenRouting = seen;
  await reconcileAntigravity(context, {
    mode: isExtensionConnected() ? 'gateway' : 'native',
    reason: 'changed_elsewhere',
    homeDir,
    askOnly: true,
    afterRestart: signedOut ? 'signed_out' : null,
  });
  if (movedAccount) {
    scheduleBackgroundVerify(context, { homeDir });
  }
}

/** Clears "not installed" once the user has installed Antigravity. It reads the current settings. */
function noticeInstalledAntigravity(context) {
  if (!routingState.extensionMissing) return;
  try {
    if (!vscode.extensions.getExtension(ANTIGRAVITY_EXTENSION_ID)) return;
  } catch {
    return;
  }
  const homeDir = activeHomeDir || os.homedir();
  loadedRouting = currentRouting(homeDir);
  reconcileAntigravity(context, {
    mode: isExtensionConnected() ? 'gateway' : 'native',
    reason: 'antigravity_installed',
    homeDir,
    askOnly: true,
  })
    .then(() => {
      if (isExtensionConnected()) scheduleBackgroundVerify(context, { homeDir });
    })
    .catch(() => {});
}

function checkRoutingChange(context) {
  if (!routingWatchTimer || routingWatchRun || ownRoutingChanges > 0 || windowRestartTimer) return;
  routingWatchRun = followRoutingChange(context)
    .catch((err) => {
      logMessage(
        'WARN',
        `Could not follow a settings change: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      routingWatchRun = null;
    });
}

function stopRoutingWatch() {
  if (routingWatchTimer) {
    clearInterval(routingWatchTimer);
    routingWatchTimer = null;
  }
}

function startRoutingWatch(context, intervalMs) {
  stopRoutingWatch();
  routingWatchTimer = setInterval(
    () => checkRoutingChange(context),
    typeof intervalMs === 'number' && intervalMs > 0 ? intervalMs : ROUTING_WATCH_INTERVAL_MS,
  );
  if (typeof routingWatchTimer.unref === 'function') routingWatchTimer.unref();
}

async function syncVerifiedModelsToConfigAndCache(
  context,
  modelIds,
  { homeDir = null, profileName = null } = {},
) {
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    return { synced: false, modelCount: 0 };
  }
  const targetHomeDir = homeDir || activeLeaseHomeDir || activeHomeDir || os.homedir();
  const targetProfile = profileName || activeProfileName;
  const existingCached = getCachedAllowedModels(context, targetProfile) || [];
  const mergedModels = buildAllowedModelsFromIds(modelIds, existingCached);

  if (!haveSameModelIdSet(existingCached, modelIds)) {
    await saveCachedAllowedModels(context, mergedModels, targetProfile);
  }
  await setGatewayVerifiedModels(context, targetProfile, true);
  if (activeCodexSettings && activeCodexSettings.enabled && activeProxy) {
    syncCodex();
  }

  let synced = false;
  if (!externalDaemonHealthy && targetHomeDir && isManagedByExtension({ homeDir: targetHomeDir })) {
    const configuredIds = readConfiguredModelIds({ homeDir: targetHomeDir });
    const expectedExpandedIds = expandModelsWithEffortVariants(mergedModels).map((m) => m.modelId);
    if (!haveSameModelIdSet(configuredIds, expectedExpandedIds)) {
      try {
        const syncRes = withRoutingLock(targetHomeDir, () =>
          holdsSharedSession(targetHomeDir)
            ? syncAllowedModelsConfig({ homeDir: targetHomeDir, allowedModels: mergedModels })
            : null,
        );
        synced = Boolean(syncRes && syncRes.updated);
        if (synced) {
          checkRoutingChange(context);
          logMessage(
            'INFO',
            `Synced ${syncRes.modelCount} live Gateway model(s) from /v1/models to ${syncRes.configPath}`,
          );
          const cfg = getExtensionConfig({ context });
          if (cfg.enableOtlpTelemetry && activeLocalSecret && activePort) {
            syncOtlpTelemetryEnvironment(context, {
              homeDir: targetHomeDir,
              port: activePort,
              localSecret: activeLocalSecret,
              enableOtlpTelemetry: true,
              exportStandardOtelEnv: cfg.exportStandardOtelEnv,
              allowedModels: mergedModels,
              externalDaemon: false,
            });
          }
        }
      } catch (err) {
        logMessage(
          'WARN',
          `Failed to sync verified Gateway models to config.json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return { synced, modelCount: mergedModels.length };
}

function stopBackgroundVerifyTimer() {
  if (backgroundVerifyTimer) {
    clearTimeout(backgroundVerifyTimer);
    backgroundVerifyTimer = null;
  }
}

function scheduleBackgroundVerify(
  context,
  { homeDir = null, delayMs = STARTUP_VERIFY_DELAY_MS } = {},
) {
  stopBackgroundVerifyTimer();
  const effectiveDelay =
    typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
      ? delayMs
      : STARTUP_VERIFY_DELAY_MS;
  const gen = sessionGeneration;
  backgroundVerifyTimer = setTimeout(() => {
    backgroundVerifyTimer = null;
    if (gen !== sessionGeneration) return;
    runVerifyGatewayRoute(context, {
      silent: true,
      homeDir,
      syncConfig: true,
    }).catch(() => {});
  }, effectiveDelay);
  if (typeof backgroundVerifyTimer.unref === 'function') {
    backgroundVerifyTimer.unref();
  }
}

/** A working gateway says nothing about Antigravity while it still has to restart. */
function canReportRoute() {
  return (
    !routingState.reloadRecommended &&
    !routingState.extensionMissing &&
    routingState.status !== 'restarting'
  );
}

async function runVerifyGatewayRoute(
  context,
  { homeDir = null, syncConfig = true } = {},
) {
  const gen = sessionGeneration;
  const targetHomeDir = homeDir || activeLeaseHomeDir || activeHomeDir || os.homedir();
  const targetProfile = activeProfileName;

  if (!routingState.targetLabel) {
    try {
      const runtime = await antigravityBridge.detectRuntime(vscode);
      if (gen === sessionGeneration && runtime && runtime.targetLabel) {
        routingState.targetLabel = runtime.targetLabel;
      }
    } catch {
      // Ignore runtime detection errors
    }
  }

  let result;
  if (activeProxy && activeProxy.isRunning) {
    result = await activeProxy.verifyGatewayRoute();
  } else if (externalDaemonHealthy && activePort) {
    const secret = activeLocalSecret || readConfiguredLocalSecret({ homeDir: targetHomeDir }) || '';
    result = await fetchExternalDaemonVerifyRoute(activePort, secret);
  } else {
    result = { ok: false, error: `${BRAND_NAME} is not connected to a running proxy.` };
  }

  if (gen !== sessionGeneration) {
    return { ...result, stale: true };
  }

  if (result && result.ok) {
    const modelIds = Array.isArray(result.modelIds) ? [...result.modelIds] : [];
    const modelCount =
      typeof result.modelCount === 'number' && Number.isFinite(result.modelCount)
        ? result.modelCount
        : modelIds.length;
    routingState.modelCount = modelCount;
    routingState.modelIds = modelIds;
    routingState.latencyMs =
      typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs)
        ? result.latencyMs
        : null;
    routingState.verifiedAt = result.verifiedAt || new Date().toISOString();
    routingState.lastError = null;
    if (canReportRoute()) {
      routingState.status = 'active';
    }
    if (syncConfig && modelIds.length > 0) {
      await syncVerifiedModelsToConfigAndCache(context, modelIds, {
        homeDir: targetHomeDir,
        profileName: targetProfile,
      });
    }
  } else {
    routingState.lastError = (result && result.error) || 'Gateway route verification failed';
    routingState.verifiedAt = (result && result.verifiedAt) || new Date().toISOString();
    if (canReportRoute()) {
      routingState.status = 'error';
    }
  }

  refreshUsageUi();
  return result;
}

async function handleVerifyRoute(context, options = {}) {
  const result = await runVerifyGatewayRoute(context, {
    homeDir: options.homeDir || null,
    syncConfig: true,
  });

  if (!options.silent) {
    if (result && result.ok) {
      const count =
        typeof result.modelCount === 'number'
          ? result.modelCount
          : Array.isArray(result.modelIds)
            ? result.modelIds.length
            : 0;
      const ms =
        typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs)
          ? Math.round(result.latencyMs)
          : 0;
      vscode.window.showInformationMessage(
        count === 0
          ? 'No models are enabled for your team yet.'
          : `Gateway route verified: ${count} models ready (${ms}ms)`,
      );
    } else {
      vscode.window.showErrorMessage(
        `${BRAND_NAME}: Gateway route verification failed: ${(result && result.error) || 'Unknown error'}`,
      );
    }
  }

  return result;
}

async function handleRestartAntigravity(context, options = {}) {
  const connected = Boolean(
    activeCreds && ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy),
  );
  const mode = options.mode || (connected ? 'gateway' : 'native');

  const res = await withOwnRoutingChange(() =>
    reconcileAntigravity(context, {
      mode,
      reason: options.reason || 'manual',
      userAsked: true,
    }),
  );

  if (!options.silent) {
    if (res && res.restarted) {
      vscode.window.showInformationMessage(
        `${BRAND_NAME}: Restarted Antigravity.`,
      );
    } else if (res && res.upToDate) {
      vscode.window.showInformationMessage(
        'Antigravity is not running in this window yet. It loads the current settings when you open it.',
      );
    } else if (res && res.extensionMissing) {
      Promise.resolve(
        vscode.window.showInformationMessage(
          'Google Antigravity extension is not installed in VS Code.',
          'Install Extension',
        ),
      )
        .then((choice) => {
          if (choice === 'Install Extension') {
            return antigravityBridge.openInstallExtension(vscode);
          }
          return undefined;
        })
        .catch(() => {});
    } else if (res && res.error) {
      vscode.window.showErrorMessage(
        `${BRAND_NAME}: Could not restart Antigravity: ${res.error}`,
      );
    }
  }

  return res;
}

async function handleInstallAntigravity() {
  return antigravityBridge.openInstallExtension(vscode);
}

function stopOwnerLeaseHeartbeat() {
  if (ownerLeaseHeartbeatTimer) {
    clearInterval(ownerLeaseHeartbeatTimer);
    ownerLeaseHeartbeatTimer = null;
  }
}

function startOwnerLeaseHeartbeat({ intervalMs = ownerLeaseHeartbeatIntervalMs } = {}) {
  stopOwnerLeaseHeartbeat();
  const effectiveInterval =
    typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : OWNER_LEASE_HEARTBEAT_INTERVAL_MS;
  const gen = sessionGeneration;
  ownerLeaseHeartbeatTimer = setInterval(() => {
    if (
      gen !== sessionGeneration ||
      !activeProxy ||
      activeProxy.isRunning === false ||
      !hasActiveLease ||
      !activeLeaseHomeDir ||
      !activeWindowId
    ) {
      stopOwnerLeaseHeartbeat();
      return;
    }
    try {
      refreshSessionLeaseHeartbeat({
        homeDir: activeLeaseHomeDir,
        windowId: activeWindowId,
        pid: process.pid,
      });
    } catch (err) {
      logMessage(
        'WARN',
        `Failed to refresh owner session lease heartbeat: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, effectiveInterval);
  if (typeof ownerLeaseHeartbeatTimer.unref === 'function') {
    ownerLeaseHeartbeatTimer.unref();
  }
}

function stopSiblingProxyWatcher() {
  if (siblingProxyTimer) {
    clearTimeout(siblingProxyTimer);
    siblingProxyTimer = null;
  }
}

function startSiblingProxyWatcher(
  context,
  creds,
  port,
  homeDir,
  { intervalMs = SIBLING_WATCH_INTERVAL_MS } = {},
) {
  stopSiblingProxyWatcher();
  const effectiveInterval =
    typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : SIBLING_WATCH_INTERVAL_MS;
  const gen = sessionGeneration;

  const scheduleNext = () => {
    stopSiblingProxyWatcher();
    siblingProxyTimer = setTimeout(async () => {
      siblingProxyTimer = null;
      if (
        gen !== sessionGeneration ||
        !adoptedSiblingProxy ||
        activeProxy ||
        !activeCreds ||
        activeCreds.deviceId !== creds.deviceId
      ) {
        return;
      }

      try {
        if (hasActiveLease && activeLeaseHomeDir && activeWindowId) {
          refreshSessionLeaseHeartbeat({
            homeDir: activeLeaseHomeDir,
            windowId: activeWindowId,
            pid: process.pid,
          });
        }
        const probeSecret = activeLocalSecret || readConfiguredLocalSecret({ homeDir });
        const probe = await probeLocalHealth(port, 1500, probeSecret);
        if (probe.healthy && probe.verified && probe.data && probe.data.deviceId === creds.deviceId) {
          if (gen === sessionGeneration && adoptedSiblingProxy && !activeProxy) {
            scheduleNext();
          }
          return;
        }

        if (isConfigOwnedByCli(homeDir)) {
          adoptedSiblingProxy = false;
          externalDaemonHealthy = false;
          stopExternalUsagePoller();
          releaseWindowLease(homeDir);
          await adoptExternalDaemonIfRunning(context, { homeDir });
          return;
        }

        // Owning VS Code window closed — promote this window to own the loopback proxy.
        logMessage(
          'INFO',
          `Sibling VS Code proxy on 127.0.0.1:${port} stopped; promoting this window to run the loopback proxy.`,
        );
        adoptedSiblingProxy = false;
        externalDaemonHealthy = false;
        stopExternalUsagePoller();

        // The closed window has used up the refresh token we loaded when we joined its proxy
        const latest = readRoutingState({ homeDir }) ? await loadStoredCredentials(context) : null;
        if (gen !== sessionGeneration) return;
        if (!latest) {
          await leaveGateway(context, { homeDir });
          await reconcileAntigravity(context, {
            mode: 'native',
            reason: 'signed_out_elsewhere',
            homeDir,
            askOnly: true,
            afterRestart: 'signed_out',
          });
          return;
        }
        await ensureLoopbackProxyRunning(context, latest, null, 0, {
          homeDir,
          keepConfig: true,
          siblingWatchIntervalMs: effectiveInterval,
        });
      } catch (err) {
        logMessage(
          'WARN',
          `Sibling proxy promotion failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (gen === sessionGeneration && !activeProxy) {
          adoptedSiblingProxy = true;
          scheduleNext();
        }
      }
    }, effectiveInterval);
    if (typeof siblingProxyTimer.unref === 'function') {
      siblingProxyTimer.unref();
    }
  };

  scheduleNext();
}

async function handleLiveUninstallDetected(context) {
  sessionGeneration += 1;
  terminalRevocationInFlight = null;
  stopBackgroundVerifyTimer();
  stopOwnerLeaseHeartbeat();
  stopSiblingProxyWatcher();
  stopRoutingWatch();
  if (activePendingSignIn && typeof activePendingSignIn.cancel === 'function') {
    activePendingSignIn.cancel();
  }
  activePendingSignIn = null;

  const ctx = context || activeExtensionContext;
  const credsToRevoke = activeCreds && !activeCreds.externalManaged ? { ...activeCreds } : null;

  // Best-effort revoke active device on broker (non-blocking, short 3s timeout, never throws).
  if (credsToRevoke) {
    void revokeDeviceBestEffort(credsToRevoke, {
      timeoutMs: 3000,
      reason: 'vscode_extension_uninstall',
    }).catch(() => {});
  }

  const leaseHomeDir = activeLeaseHomeDir || activeHomeDir || os.homedir();
  const canRevert = Boolean(
    (!externalDaemonHealthy || adoptedSiblingProxy) &&
      leaseHomeDir &&
      isManagedByExtension({ homeDir: leaseHomeDir }),
  );

  if (leaseHomeDir && activeWindowId && (hasActiveLease || activeProxy || adoptedSiblingProxy)) {
    try {
      releaseSessionLease({
        homeDir: leaseHomeDir,
        windowId: activeWindowId,
        pid: process.pid,
      });
    } catch (err) {
      logMessage(
        'WARN',
        `Failed to release lease on live uninstall: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  hasActiveLease = false;
  activeLeaseHomeDir = null;
  adoptedSiblingProxy = false;

  if (canRevert) {
    try {
      const res = revertGatewayConfig({ homeDir: leaseHomeDir });
      logMessage('INFO', `Live uninstall restored config: ${res.description}`);
    } catch (err) {
      logMessage(
        'WARN',
        `Live uninstall failed to revert config.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (!externalDaemonHealthy || adoptedSiblingProxy) {
    clearClaudeCodeIfUnheld(leaseHomeDir);
    clearCodexIfUnheld(leaseHomeDir);
    clearCopilotCliIfUnheld(leaseHomeDir);
  }

  clearOtlpEnvironmentCollection(ctx);
  await stopActiveProxy();

  // Clear ALL persisted VS Code SecretStorage keys and cached allowedModels across all profiles
  // so uninstalling & reinstalling ALWAYS starts on a fresh login screen.
  if (ctx && ctx.secrets && typeof ctx.secrets.delete === 'function') {
    await Promise.resolve(ctx.secrets.delete(PROFILES_SECRET_KEY)).catch(() => {});
    await Promise.resolve(ctx.secrets.delete(CREDENTIALS_SECRET_KEY)).catch(() => {});
    await Promise.resolve(ctx.secrets.delete(LOCAL_SECRET_KEY)).catch(() => {});
  }
  if (ctx && ctx.globalState && typeof ctx.globalState.update === 'function') {
    await Promise.resolve(
      ctx.globalState.update(CACHED_ALLOWED_MODELS_STATE_KEY, undefined),
    ).catch(() => {});
    await writeGlobalState(ctx, SAVED_SESSION_STATE_KEY, undefined);
    await writeGlobalState(ctx, AFTER_RESTART_STATE_KEY, undefined);
  }

  activeProfileName = DEFAULT_PROFILE_NAME;
  activeCreds = null;
  activeLocalSecret = null;
  activeClaudeCodeSettings = null;
  claudeCodeStatus = null;
  activeCodexSettings = null;
  codexStatus = null;
  cachedCodexModels = null;
  codexModelsRefreshPromise = null;
  lastAuthError = null;
  latestUsageSnapshot = null;
  routingState = createDefaultRoutingState();
  await leaveCopilot(ctx);

  try {
    await antigravityBridge.syncRouting(vscode, {
      mode: 'native',
      reason: 'uninstall',
      autoRestart: true,
      promptReload: false,
      force: true,
    });
  } catch (err) {
    logMessage(
      'WARN',
      `Live uninstall failed to restart Antigravity back to native mode: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Auto-self-heals permanent terminal broker revocations (`DEVICE_REVOKED`, `DEVICE_NOT_FOUND`,
 * `REFRESH_TOKEN_REUSE`, `TOKEN_REUSE_DETECTED`, `USER_INACTIVE`):
 * 1. Stops the dead local loopback proxy, releases the session lease, and restores native
 *    `~/.gemini/config/config.json` + OTLP env so the IDE is never trapped on a broken proxy.
 * 2. Purges the revoked profile's dead credentials from SecretStorage and clears `activeCreds`.
 * 3. Retains `lastAuthError` (code + concise human notice) and refreshes UI to the clean
 *    disconnected Sign-In screen so one click re-enrolls the workstation.
 */
async function handleTerminalRevocation(context, err, options = {}) {
  const ctx = context || activeExtensionContext;
  const code = err && typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
  if (!code || !TERMINAL_REVOCATION_ERROR_CODES.has(code)) {
    return { healed: false, skipped: true };
  }
  if (options.proxy && activeProxy && options.proxy !== activeProxy) {
    return { healed: false, skipped: true, reason: 'stale_proxy' };
  }

  const expectedGen =
    typeof options.generation === 'number' ? options.generation : sessionGeneration;
  const drainMs =
    typeof options.drainMs === 'number' && Number.isFinite(options.drainMs) && options.drainMs >= 0
      ? options.drainMs
      : 25;

  // Let any in-flight loopback HTTP 401/403 JSON response flush to the caller before
  // closing local proxy sockets.
  if (drainMs > 0) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, drainMs);
      if (typeof t.unref === 'function') {
        t.unref();
      }
    });
  }

  if (expectedGen !== sessionGeneration) {
    return { healed: false, skipped: true, reason: 'superseded' };
  }

  const targetProfile = options.profileName
    ? normalizeProfileName(options.profileName)
    : activeProfileName;
  const expectedDeviceId =
    (options.deviceId && String(options.deviceId)) ||
    (activeCreds && activeCreds.deviceId) ||
    null;
  const leaseHomeDir =
    options.homeDir || activeLeaseHomeDir || activeHomeDir || os.homedir();
  const cfg = getExtensionConfig({ context: ctx });

  // 1. Release session lease, stop dead loopback proxy, and restore native config.json + OTLP env
  let leaseRes = { remainingActiveLeases: 0, remainingProxyOwners: 0 };
  if (leaseHomeDir && activeWindowId && (hasActiveLease || activeProxy || adoptedSiblingProxy)) {
    try {
      leaseRes = releaseSessionLease({
        homeDir: leaseHomeDir,
        windowId: activeWindowId,
        pid: process.pid,
      });
    } catch (leaseErr) {
      logMessage(
        'WARN',
        `Failed to release session lease during terminal revocation [${code}]: ${leaseErr instanceof Error ? leaseErr.message : String(leaseErr)}`,
      );
    }
  }
  stopOwnerLeaseHeartbeat();
  hasActiveLease = false;
  activeLeaseHomeDir = null;
  adoptedSiblingProxy = false;

  const remainingOtherDeviceLeases = Array.isArray(leaseRes.activeLeases)
    ? leaseRes.activeLeases.filter(
        (l) => !expectedDeviceId || (l.deviceId && l.deviceId !== expectedDeviceId),
      )
    : [];
  const shouldRevertForRevocation =
    leaseRes.remainingActiveLeases === 0 || remainingOtherDeviceLeases.length === 0;
  const canRevert = Boolean(
    leaseHomeDir && isManagedByExtension({ homeDir: leaseHomeDir }) && shouldRevertForRevocation,
  );

  await stopActiveProxy();

  if (canRevert) {
    try {
      const revertRes = revertGatewayConfig({ homeDir: leaseHomeDir });
      logMessage(
        'INFO',
        `Auto-self-healed terminal revocation [${code}]: ${revertRes.description}`,
      );
    } catch (revertErr) {
      logMessage(
        'WARN',
        `Failed to restore ~/.gemini/config/config.json on terminal revocation [${code}]: ${revertErr instanceof Error ? revertErr.message : String(revertErr)}`,
      );
    }
  } else if (shouldRevertForRevocation) {
    clearClaudeCodeIfUnheld(leaseHomeDir, { force: true });
    clearCodexIfUnheld(leaseHomeDir, { force: true });
    clearCopilotCliIfUnheld(leaseHomeDir, { force: true });
  }
  clearOtlpEnvironmentCollection(ctx);

  // 2. Purge dead credentials for the revoked profile from SecretStorage and clear activeCreds
  if (ctx && ctx.secrets && typeof ctx.secrets.delete === 'function') {
    try {
      await withProfileStore(async () => {
        const profileStore = await loadProfileStore(ctx);
        const existingEntry = profileStore.profiles[targetProfile];
        if (existingEntry && expectedDeviceId && existingEntry.deviceId !== expectedDeviceId) {
          return;
        }
        delete profileStore.profiles[targetProfile];
        await clearCachedAllowedModels(ctx, targetProfile);
        if (Object.keys(profileStore.profiles).length === 0) {
          await ctx.secrets.delete(PROFILES_SECRET_KEY);
          await ctx.secrets.delete(CREDENTIALS_SECRET_KEY);
          activeProfileName = DEFAULT_PROFILE_NAME;
        } else {
          await saveProfileStore(ctx, profileStore);
        }
      });
      await Promise.resolve(ctx.secrets.delete(LOCAL_SECRET_KEY)).catch(() => {});
    } catch (secretErr) {
      logMessage(
        'WARN',
        `Failed to purge revoked credentials from SecretStorage [${code}]: ${secretErr instanceof Error ? secretErr.message : String(secretErr)}`,
      );
    }
  }

  await writeGlobalState(ctx, SAVED_SESSION_STATE_KEY, null);

  activeCreds = null;
  activeLocalSecret = null;
  activeClaudeCodeSettings = null;
  claudeCodeStatus = null;
  activeCodexSettings = null;
  codexStatus = null;
  cachedCodexModels = null;
  codexModelsRefreshPromise = null;
  lastRefreshFailure = null;
  latestUsageSnapshot = null;
  routingState = createDefaultRoutingState();
  activePort = cfg.localPort;

  // 3. Retain lastAuthError (with code + human notice) so the clean disconnected Sign-In screen
  //    renders the red revocation banner right above the primary "Sign in with browser" button.
  const shortMessage = formatTerminalRevocationNotice(err);
  lastAuthError = {
    code,
    title: (err && err.title) || `Reconnect required (${code})`,
    message: (err && err.message) || shortMessage,
    shortMessage,
    fix: (err && err.fix) || shortMessage,
    portalUrl: (err && err.portalUrl) || '',
    revokeReason: (err && err.revokeReason) || null,
    maxDevicesPerUser: (err && err.maxDevicesPerUser) || null,
    refreshTokenTtlDays: (err && err.refreshTokenTtlDays) || null,
    reEnrollRequired: true,
    terminalRevoked: true,
  };

  refreshUsageUi();
  await leaveCopilot(ctx);

  try {
    await reconcileAntigravity(ctx, {
      mode: 'native',
      reason: 'terminal_revocation',
      homeDir: leaseHomeDir,
    });
  } catch (syncErr) {
    logMessage(
      'WARN',
      `Failed to sync Antigravity back to native models after terminal revocation [${code}]: ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
    );
  }

  return {
    healed: true,
    code,
    profileName: targetProfile,
    revertedConfig: canRevert,
  };
}

// ---------------------------------------------------------------------------
// SemVer Comparison, Legacy Session Update Check & Verified VSIX Auto-Updater
// ---------------------------------------------------------------------------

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
  const defPortal = cfg && typeof cfg.defaultPortalUrl === 'string' ? cfg.defaultPortalUrl.trim() : '';
  if (defPortal) {
    try {
      return `${new URL(defPortal).origin}/api/v1/setup/manifest`;
    } catch {
      // Ignore malformed portal URL
    }
  }
  return null;
}

function getAutoUpdateState(context = activeExtensionContext) {
  if (activeAutoUpdater && typeof activeAutoUpdater.getState === 'function') {
    return activeAutoUpdater.getState();
  }
  const cfg = getExtensionConfig({ context });
  return {
    status: 'idle',
    currentVersion: EXTENSION_VERSION,
    currentBuildHash: cfg.extensionBuildHash || null,
    remoteVersion: null,
    remoteBuildHash: null,
    installedVersion: null,
    installedBuildHash: null,
    minClientVersion: null,
    mandatory: false,
    reason: 'up_to_date',
    checkedAt: null,
    error: null,
    errorCode: null,
    downloadUrl: null,
    expectedSha256: null,
    autoUpdateMode: cfg.autoUpdate,
    hostPinned: cfg.trustedBrokerHosts.length > 0,
    requirePinnedHost: cfg.requirePinnedHost,
  };
}

function formatServerBehindMinVersionMessage(minVer, availVer) {
  const cleanMin = String(minVer || '').trim().replace(/^[vV]/, '');
  const cleanAvail = String(availVer || EXTENSION_VERSION).trim().replace(/^[vV]/, '');
  return `Your company asks for v${cleanMin}, but its server only has v${cleanAvail}. Tell your admin.`;
}

function notifyServerBehindMinVersion(st, { force = false } = {}) {
  if (!st || !st.minClientVersion) return false;
  const availVer = st.remoteVersion || st.currentVersion || EXTENSION_VERSION;
  const key = `${st.minClientVersion}|${availVer}`;
  if (!force && serverBehindNotifiedKey === key) return false;
  serverBehindNotifiedKey = key;
  if (vscode.window && typeof vscode.window.showWarningMessage === 'function') {
    vscode.window.showWarningMessage(
      formatServerBehindMinVersionMessage(st.minClientVersion, availVer),
    );
  }
  return true;
}

function clearReloadPromptTimer() {
  if (reloadPromptTimer) {
    clearTimeout(reloadPromptTimer);
    reloadPromptTimer = null;
  }
}

function getLastModelCallAtMs() {
  let latest = 0;
  if (activeProxy && typeof activeProxy.getHealthSnapshot === 'function') {
    const raw = activeProxy.getHealthSnapshot().lastClientRequestAt;
    const parsed = raw ? Date.parse(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
  }
  const snapRaw =
    latestUsageSnapshot &&
    latestUsageSnapshot.localSession &&
    latestUsageSnapshot.localSession.lastCallAt;
  const snapParsed = snapRaw ? Date.parse(snapRaw) : NaN;
  if (Number.isFinite(snapParsed) && snapParsed > latest) latest = snapParsed;
  return latest;
}

function scheduleReloadPromptRetry(info, delayMs) {
  clearReloadPromptTimer();
  const safeDelay = Math.max(100, Math.min(delayMs, UPDATE_REPROMPT_INTERVAL_MS));
  reloadPromptTimer = setTimeout(() => {
    reloadPromptTimer = null;
    const st = getAutoUpdateState();
    if (st && st.status === 'installed_reload_required') {
      notifyUpdateInstalledReloadRequired({
        version: st.installedVersion || st.remoteVersion || (info && info.version),
        buildHash: st.installedBuildHash || (info && info.buildHash) || null,
      });
    }
  }, safeDelay);
  if (typeof reloadPromptTimer.unref === 'function') {
    reloadPromptTimer.unref();
  }
}

function notifyUpdateInstalledReloadRequired(
  info,
  { nowMs = Date.now(), force = false, lastModelCallAtMs = null } = {},
) {
  if (!info || !info.version) return false;
  const dedupeKey = `${info.version}:${info.buildHash || ''}`;
  if (!force) {
    if (
      reloadPromptShownVersion === dedupeKey &&
      reloadPromptLastShownAt > 0 &&
      nowMs - reloadPromptLastShownAt < UPDATE_REPROMPT_INTERVAL_MS
    ) {
      return false;
    }
    const lastCallMs =
      typeof lastModelCallAtMs === 'number' && Number.isFinite(lastModelCallAtMs)
        ? lastModelCallAtMs
        : getLastModelCallAtMs();
    if (lastCallMs > 0 && nowMs - lastCallMs < UPDATE_IDLE_BEFORE_PROMPT_MS) {
      const waitMs = UPDATE_IDLE_BEFORE_PROMPT_MS - (nowMs - lastCallMs) + 500;
      scheduleReloadPromptRetry(info, waitMs);
      return false;
    }
  }
  reloadPromptShownVersion = dedupeKey;
  reloadPromptLastShownAt = nowMs;
  scheduleReloadPromptRetry(info, UPDATE_REPROMPT_INTERVAL_MS);

  if (!vscode.window || typeof vscode.window.showInformationMessage !== 'function') {
    return true;
  }
  Promise.resolve(
    vscode.window.showInformationMessage(
      `${BRAND_NAME} v${info.version} installed. Reload window to activate. Reloading stops any running agent.`,
      'Reload Now',
      'Later',
    ),
  )
    .then((choice) => {
      if (
        choice === 'Reload Now' &&
        vscode.commands &&
        typeof vscode.commands.executeCommand === 'function'
      ) {
        return vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
      return undefined;
    })
    .catch(() => {});
  return true;
}

function createExtensionAutoUpdater(context, options = {}) {
  return createAutoUpdater({
    currentVersion: EXTENSION_VERSION,
    getConfig: () => {
      const cfg = getExtensionConfig({ context });
      const creds = activeCreds || options.startupCreds || null;
      const manifestUrl = options.manifestUrl || resolveManifestUrl(creds, cfg);
      return {
        manifestUrl,
        brokerUrl: (creds && creds.brokerUrl) || cfg.defaultBrokerUrl || null,
        gatewayUrl: (creds && creds.gatewayUrl) || cfg.defaultGatewayUrl || null,
        trustedBrokerHosts: cfg.trustedBrokerHosts,
        requirePinnedHost: cfg.requirePinnedHost,
        managedPolicyPinned: Boolean(cfg.managedPolicyPinned),
        allowInsecureLocalhost: Boolean(options.allowInsecureLocalhost),
        autoUpdateMode: cfg.autoUpdate,
        currentVersion: EXTENSION_VERSION,
        currentBuildHash: cfg.extensionBuildHash || null,
      };
    },
    homeDir: options.homeDir || activeHomeDir || os.homedir(),
    pinnedPublicKeyB64:
      options.pinnedPublicKeyB64 !== undefined
        ? options.pinnedPublicKeyB64
        : PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64,
    fetchManifest: options.fetchManifest,
    fetchBuffer: options.fetchBuffer,
    downloadVsix: options.downloadVsix,
    nowFn: options.nowFn,
    installExtensionFn:
      typeof options.installExtensionFn === 'function'
        ? options.installExtensionFn
        : async (vsixPath) => {
            if (!vscode.commands || typeof vscode.commands.executeCommand !== 'function') {
              throw new Error('VS Code command API unavailable');
            }
            const fileUri =
              vscode.Uri && typeof vscode.Uri.file === 'function'
                ? vscode.Uri.file(vsixPath)
                : vscode.Uri.parse(`file://${vsixPath}`);
            await vscode.commands.executeCommand(
              'workbench.extensions.installExtension',
              fileUri,
            );
          },
    onStateChange: (st) => {
      refreshUsageUi();
      if (!checkingUpdatesInteractively && st && st.serverBehindMinVersion) {
        notifyServerBehindMinVersion(st);
      }
      if (
        !checkingUpdatesInteractively &&
        st &&
        st.status === 'installed_reload_required' &&
        reloadPromptLastShownAt > 0
      ) {
        notifyUpdateInstalledReloadRequired(
          {
            version: st.installedVersion || st.remoteVersion,
            buildHash: st.installedBuildHash || null,
          },
          typeof options.nowFn === 'function' ? { nowMs: options.nowFn() } : undefined,
        );
      }
    },
    onInstalled: (info) => {
      refreshUsageUi();
      notifyUpdateInstalledReloadRequired(
        info,
        typeof options.nowFn === 'function' ? { nowMs: options.nowFn() } : undefined,
      );
    },
    logger: {
      info: (msg) => logMessage('INFO', msg),
      warn: (msg) => logMessage('WARN', msg),
      error: (msg) => logMessage('ERROR', msg),
    },
  });
}

async function handleInstallPendingUpdate(context, options = {}) {
  if (!activeAutoUpdater) {
    activeAutoUpdater = createExtensionAutoUpdater(context, options);
  }
  const res = await activeAutoUpdater.installPendingUpdate();
  refreshUsageUi();
  if (!res.ok && options.silent !== true) {
    vscode.window.showWarningMessage(
      `${BRAND_NAME} update failed: ${res.error || 'Could not verify or install update.'}`,
    );
  }
  return res;
}

async function handleCheckForUpdates(context, options = {}) {
  if (!activeAutoUpdater) {
    activeAutoUpdater = createExtensionAutoUpdater(context, options);
  }
  const interactive = options.interactive !== false;
  let res;
  const prevInteractive = checkingUpdatesInteractively;
  if (interactive) checkingUpdatesInteractively = true;
  try {
    res = await activeAutoUpdater.checkForUpdates({
      installIfAuto: Boolean(options.installIfAuto),
      background: Boolean(options.background),
    });
  } finally {
    checkingUpdatesInteractively = prevInteractive;
  }
  refreshUsageUi();

  if (!interactive) {
    return res;
  }

  const st = (res && res.state) || activeAutoUpdater.getState();
  if (st.status === 'installed_reload_required') {
    const ver = String(st.installedVersion || st.remoteVersion || EXTENSION_VERSION).replace(/^[vV]/, '');
    reloadPromptShownVersion = `${ver}:${st.installedBuildHash || ''}`;
    reloadPromptLastShownAt = Date.now();
    scheduleReloadPromptRetry({ version: ver, buildHash: st.installedBuildHash || null }, UPDATE_REPROMPT_INTERVAL_MS);
    const choice = await vscode.window.showInformationMessage(
      `v${ver} is installed. Reload the window to use it (this stops any running agent).`,
      'Reload Now',
      'Later',
    );
    if (choice === 'Reload Now' && vscode.commands && typeof vscode.commands.executeCommand === 'function') {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
    return res;
  }

  if (res.skipped && res.reason === 'no_manifest_url') {
    vscode.window.showInformationMessage(
      `${BRAND_NAME}: Sign in or configure your server URL first to check for updates.`,
    );
    return res;
  }

  if (st.serverBehindMinVersion || (res.decision && res.decision.serverBehindMinVersion)) {
    notifyServerBehindMinVersion(st, { force: true });
  } else if (st.status === 'up_to_date') {
    vscode.window.showInformationMessage(
      `${BRAND_NAME} v${EXTENSION_VERSION} is up to date.`,
    );
  } else if (st.status === 'available') {
    const verLabel = st.remoteVersion ? `v${st.remoteVersion}` : 'a newer release';
    const msg = st.mandatory
      ? `${BRAND_NAME} ${verLabel} is required by your organization policy (current: v${EXTENSION_VERSION}).`
      : `${BRAND_NAME} ${verLabel} is available (current: v${EXTENSION_VERSION}).`;
    const promptFn = st.mandatory
      ? vscode.window.showWarningMessage
      : vscode.window.showInformationMessage;
    const choice = await promptFn(msg, 'Install Update', 'Later');
    if (choice === 'Install Update') {
      await handleInstallPendingUpdate(context, options);
    }
  } else if (st.status === 'error') {
    vscode.window.showWarningMessage(
      `${BRAND_NAME} update check failed: ${st.error || 'Unable to reach update manifest.'}`,
    );
  }

  return res;
}

function getJsonBuiltin(targetUrl, extraHeaders = {}, timeoutMs = UPDATE_CHECK_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    try {
      new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const req = createOutboundRequest(
      targetUrl,
      {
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
          resolve({ statusCode: res.statusCode || 0, headers: res.headers || {}, bodyText, json });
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
    const serverBehind = Boolean(
      !evaluation.latestVersion ||
        compareSemver(evaluation.latestVersion, evaluation.minSupportedVersion) < 0,
    );
    if (serverBehind) {
      await vscode.window.showWarningMessage(
        formatServerBehindMinVersionMessage(
          evaluation.minSupportedVersion,
          evaluation.latestVersion || evaluation.currentVersion,
        ),
      );
      return { skipped: false, ...evaluation, serverBehindMinVersion: true, manifestUrl };
    }
    const targetVer = evaluation.latestVersion || evaluation.minSupportedVersion;
    const msg = `${BRAND_NAME} v${evaluation.currentVersion} is below the minimum supported version (v${evaluation.minSupportedVersion}). Please update to v${targetVer}.`;
    const actions = evaluation.downloadUrl ? ['Download Update'] : [];
    const choice = await vscode.window.showWarningMessage(msg, ...actions);
    if (choice === 'Download Update') {
      await openDownload();
    }
  } else if (evaluation.updateAvailable) {
    const msg = `${BRAND_NAME} v${evaluation.latestVersion} is available (current: v${evaluation.currentVersion}).`;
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
  if (pct <= 0) return '0%';
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

const STATUS_BAR_ANTIGRAVITY = {
  restart_gateway: {
    icon: '$(sync)',
    text: 'Restart Antigravity to load models',
    hint: 'Antigravity started before you signed in or your settings changed. Click to restart.',
    command: 'agyConnect.restartAntigravity',
    warn: true,
  },
  restart_native: {
    icon: '$(sync)',
    text: 'Restart Antigravity to load your own models',
    hint: 'Antigravity still has the gateway settings loaded. Click to restart.',
    command: 'agyConnect.restartAntigravity',
    warn: true,
  },
  restarting: {
    icon: '$(sync~spin)',
    text: 'Restarting Antigravity...',
    hint: 'Loading the current settings.',
    command: 'agyConnect.openUsageMonitor',
  },
  no_models: {
    icon: '$(info)',
    text: 'No models enabled yet',
    hint: 'No models are enabled for your team yet.',
    command: 'agyConnect.openUsageMonitor',
  },
};

function getStatusBarAntigravity(state) {
  if (routingState.reloadRecommended) {
    return state === 'connected' ? 'restart_gateway' : 'restart_native';
  }
  if (routingState.status === 'restarting') return 'restarting';
  return state === 'connected' && routingState.modelCount === 0 ? 'no_models' : null;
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
 *   nowMs?: number,
 *   antigravity?: 'restart_gateway' | 'restart_native' | 'restarting' | 'no_models' | null
 * }} params
 */
function formatStatusBarPresentation({
  state,
  creds = null,
  port = DEFAULT_PORT,
  authError = null,
  renewalFailure = null,
  hasValidToken = true,
  snapshot = null,
  externalDaemon = false,
  externalDaemonStopped = false,
  updateReadyVersion = null,
  format = 'detailed',
  profileName = DEFAULT_PROFILE_NAME,
  nowMs = Date.now(),
  antigravity = null,
}) {
  if (antigravity && (state === 'connected' || state === 'disconnected')) {
    const line = STATUS_BAR_ANTIGRAVITY[antigravity];
    return {
      text: `${line.icon} ${BRAND_SHORT}: ${line.text}`,
      tooltipText: [BRAND_NAME, creds && creds.userEmail, line.hint]
        .filter(Boolean)
        .join('\n'),
      tooltipMarkdown: null,
      backgroundColorId: line.warn ? 'statusBarItem.warningBackground' : null,
      command: line.command,
    };
  }

  if (state === 'connecting') {
    return {
      text: `$(sync~spin) ${BRAND_SHORT}: Connecting...`,
      tooltipText: `Completing ${BRAND_NAME} device sign-in...`,
      tooltipMarkdown: null,
      backgroundColorId: null,
      command: 'agyConnect.status',
    };
  }

  if (state === 'renewal_failed' || (state === 'connected' && renewalFailure && !hasValidToken)) {
    const reason = formatRenewalFailureMessage({
      clockSkewSec: renewalFailure && renewalFailure.clockSkewSec,
      authError: null,
    });
    return {
      text: `$(warning) ${BRAND_SHORT}: Cannot renew your sign-in`,
      tooltipText: `${BRAND_NAME}\n${reason}\nClick to open ${PANEL_TITLE}.`,
      tooltipMarkdown: null,
      backgroundColorId: 'statusBarItem.errorBackground',
      command: 'agyConnect.openUsageMonitor',
    };
  }

  if (state === 'service_stopped' || (state === 'connected' && externalDaemonStopped)) {
    return {
      text: `$(warning) ${BRAND_SHORT}: Service stopped`,
      tooltipText: `${BRAND_NAME}\nThe agy-connect service stopped. Start it again to reconnect.`,
      tooltipMarkdown: null,
      backgroundColorId: 'statusBarItem.warningBackground',
      command: 'agyConnect.status',
    };
  }

  if (updateReadyVersion && state !== 're_enroll' && !antigravity) {
    const cleanVer = String(updateReadyVersion).trim().replace(/^[vV]/, '');
    return {
      text: `$(sync) ${BRAND_SHORT}: Update ready, reload`,
      tooltipText: `${BRAND_NAME} v${cleanVer} is installed.\nReload the window to use it. Reloading stops any running agent.`,
      tooltipMarkdown: null,
      backgroundColorId: 'statusBarItem.warningBackground',
      command: 'agyConnect.checkForUpdates',
    };
  }

  if (
    state === 'upgrade_required' ||
    (state === 're_enroll' &&
      authError &&
      (authError.upgradeRequired ||
        authError.code === 'CLIENT_VERSION_UNSUPPORTED' ||
        authError.code === 'CLIENT_UPGRADE_REQUIRED'))
  ) {
    const err = authError;
    const lines = [`${BRAND_NAME} — Upgrade Required`];
    if (err && err.minClientVersion) {
      lines.push(`Minimum Supported Version: v${err.minClientVersion} (current: v${EXTENSION_VERSION})`);
    }
    if (err && (err.fix || err.message || err.upgradeHint)) {
      lines.push(err.fix || err.upgradeHint || err.message);
    }
    if (err && err.portalUrl) {
      lines.push(`Download Portal: ${err.portalUrl}`);
    }
    lines.push('Click to view upgrade details.');

    return {
      text: `$(arrow-circle-up) ${BRAND_SHORT}: Upgrade Required`,
      tooltipText: lines.join('\n'),
      tooltipMarkdown: null,
      backgroundColorId: 'statusBarItem.errorBackground',
      command: 'agyConnect.status',
    };
  }

  if (state === 're_enroll') {
    const err = authError;
    const lines = [`${BRAND_NAME} — Reconnect Required`];
    if (err && err.code) {
      lines.push(`Reason: ${err.code}`);
    }
    if (err && (err.shortMessage || err.fix || err.message)) {
      lines.push(err.shortMessage || err.fix || err.message);
    }
    if (err && err.portalUrl) {
      lines.push(`Portal: ${err.portalUrl}`);
    }
    lines.push('Click to reconnect this workstation.');

    return {
      text: `$(warning) ${BRAND_SHORT}: Reconnect Required`,
      tooltipText: lines.join('\n'),
      tooltipMarkdown: null,
      backgroundColorId: 'statusBarItem.errorBackground',
      command: 'agyConnect.connect',
    };
  }

  if (state === 'connected' && creds) {
    const cloud = snapshot && snapshot.cloud ? snapshot.cloud : null;
    const local = snapshot && snapshot.localSession ? snapshot.localSession : null;
    const cloudMonthly = cloud && cloud.limits ? cloud.limits.monthly : null;
    const cloudDaily = cloud && cloud.limits ? cloud.limits.daily : null;
    const sharedPoolNotice = resolveSharedPoolNotice(cloud);
    const latestTopUpReq =
      cloud && cloud.latestTopUpRequest && typeof cloud.latestTopUpRequest === 'object'
        ? cloud.latestTopUpRequest
        : null;
    const hasPendingTopUp = Boolean(latestTopUpReq && latestTopUpReq.status === 'pending');

    const hasHeaderSpend = Boolean(
      local &&
        (typeof local.lastHeaderSpendUsd === 'number' ||
          typeof local.lastHeaderDailySpendUsd === 'number'),
    );
    const hasLocalCalls = Boolean(local && local.requestCount > 0);
    const hasUsageData = Boolean(
      cloudMonthly ||
        cloudDaily ||
        hasHeaderSpend ||
        hasLocalCalls ||
        hasPendingTopUp ||
        sharedPoolNotice ||
        (cloud && cloud.limitingScope),
    );

    const proxyDesc = externalDaemon
      ? `127.0.0.1:${port} (standalone daemon)`
      : `127.0.0.1:${port} (local proxy)`;

    if (!hasUsageData) {
      const plainLines = [
        BRAND_NAME,
        `User: ${creds.userEmail || 'Unknown'}`,
      ];
      if (profileName && profileName !== DEFAULT_PROFILE_NAME) {
        plainLines.push(`Profile: ${profileName}`);
      }
      if (creds.teamName) plainLines.push(`Team: ${creds.teamName}`);
      if (creds.cohortExpiresAt) plainLines.push(`Access Expires: ${creds.cohortExpiresAt}`);
      plainLines.push(`Device ID: ${creds.deviceId}`);
      plainLines.push(`Proxy: ${proxyDesc}`);
      plainLines.push(`Click to open ${PANEL_TITLE}.`);

      return {
        text: `$(shield) ${BRAND_SHORT}: Connected`,
        tooltipText: plainLines.join('\n'),
        tooltipMarkdown: null,
        backgroundColorId: null,
        command: 'agyConnect.openUsageMonitor',
      };
    }

    // Determine freshness of authoritative cloud sync vs live local response headers so a
    // fresher `/me/usage` sync supersedes any stale higher `local.lastHeaderSpendUsd` (e.g.
    // after leaked inflight reservations settle) and clears stale `blocked` flags.
    const cloudSyncedMs = (() => {
      const a = snapshot && snapshot.lastCloudSyncAt ? Date.parse(snapshot.lastCloudSyncAt) : NaN;
      if (Number.isFinite(a)) return a;
      const b = cloud && cloud.syncedAt ? Date.parse(cloud.syncedAt) : NaN;
      return Number.isFinite(b) ? b : null;
    })();
    const localCallMs =
      local && local.lastCallAt && Number.isFinite(Date.parse(local.lastCallAt))
        ? Date.parse(local.lastCallAt)
        : null;
    const localHeaderMs = (() => {
      const rawTs = local ? local.lastHeaderAt || local.lastCallAt : null;
      const parsed = rawTs ? Date.parse(rawTs) : NaN;
      return Number.isFinite(parsed) ? parsed : null;
    })();
    const cloudIsFresherThanHeaders = Boolean(
      cloud &&
        cloudSyncedMs !== null &&
        ((localHeaderMs !== null && cloudSyncedMs > localHeaderMs) ||
          (localHeaderMs === null && Boolean(snapshot && snapshot.lastCloudSyncAt))),
    );

    // Resolve Today's Daily Allowance (primary personal quota)
    const hdrDailySpend =
      !cloudIsFresherThanHeaders && local && typeof local.lastHeaderDailySpendUsd === 'number'
        ? local.lastHeaderDailySpendUsd
        : null;
    const hdrDailyLimit =
      !cloudIsFresherThanHeaders && local && typeof local.lastHeaderDailyLimitUsd === 'number'
        ? local.lastHeaderDailyLimitUsd
        : null;
    const hdrDailyPct =
      !cloudIsFresherThanHeaders && local && typeof local.lastHeaderDailyPct === 'number'
        ? local.lastHeaderDailyPct
        : null;
    const cloudDailySpend =
      cloudDaily && typeof cloudDaily.spendUsd === 'number' ? cloudDaily.spendUsd : null;

    const hasNewerDailyHeader = Boolean(
      !cloudIsFresherThanHeaders &&
        (hdrDailyLimit !== null ||
          hdrDailyPct !== null ||
          hdrDailySpend !== null ||
          Boolean(local && local.lastHeaderDailyUncapped)),
    );
    const dailySpendUsd =
      hdrDailySpend !== null
        ? hdrDailySpend
        : cloudDailySpend !== null
          ? cloudDailySpend
          : null;
    const dailyUncapped =
      !cloudIsFresherThanHeaders && local && local.lastHeaderDailyUncapped
        ? true
        : hdrDailyLimit !== null
          ? false
          : cloudDaily
            ? Boolean(cloudDaily.uncapped)
            : !(hdrDailyPct !== null && hdrDailyPct > 0 && dailySpendUsd !== null && dailySpendUsd > 0);
    const dailyLimitUsd = dailyUncapped
      ? null
      : hdrDailyLimit !== null && hdrDailyLimit >= 0
        ? hdrDailyLimit
        : cloudDaily && typeof cloudDaily.limitUsd === 'number'
          ? cloudDaily.limitUsd
          : hdrDailyPct !== null && hdrDailyPct > 0 && dailySpendUsd !== null && dailySpendUsd > 0
            ? Math.round((dailySpendUsd / hdrDailyPct) * 100 * 100) / 100
            : null;

    let dailyPct = null;
    if (!dailyUncapped) {
      if (hdrDailyPct !== null) {
        dailyPct = hdrDailyPct;
      } else if (
        (hdrDailyLimit !== null || hdrDailySpend !== null) &&
        dailyLimitUsd !== null &&
        dailyLimitUsd > 0 &&
        dailySpendUsd !== null
      ) {
        dailyPct = (dailySpendUsd / dailyLimitUsd) * 100;
      } else if (cloudDaily && typeof cloudDaily.utilizationPct === 'number') {
        dailyPct = cloudDaily.utilizationPct;
      } else if (dailyLimitUsd !== null && dailyLimitUsd > 0 && dailySpendUsd !== null) {
        dailyPct = (dailySpendUsd / dailyLimitUsd) * 100;
      } else if (dailyLimitUsd === 0) {
        dailyPct = 100;
      }
    }

    // Resolve Month-to-date spend & optional personal monthly ceiling (fallback / informational)
    const hdrSpend =
      !cloudIsFresherThanHeaders && local && typeof local.lastHeaderSpendUsd === 'number'
        ? local.lastHeaderSpendUsd
        : null;
    const hdrLimit =
      !cloudIsFresherThanHeaders && local && typeof local.lastHeaderLimitUsd === 'number'
        ? local.lastHeaderLimitUsd
        : null;
    const hdrPct =
      !cloudIsFresherThanHeaders && local && typeof local.lastHeaderPct === 'number'
        ? local.lastHeaderPct
        : null;
    const cloudMonthlySpend =
      cloudMonthly && typeof cloudMonthly.spendUsd === 'number'
        ? cloudMonthly.spendUsd
        : cloud && cloud.windows && cloud.windows.month && typeof cloud.windows.month.spendUsd === 'number'
          ? cloud.windows.month.spendUsd
          : null;
    const monthlySpendUsd =
      hdrSpend !== null
        ? hdrSpend
        : cloudMonthlySpend !== null
          ? cloudMonthlySpend
          : local && typeof local.estimatedSpendUsd === 'number'
            ? local.estimatedSpendUsd
            : 0;
    const monthlyUncapped = cloudMonthly
      ? Boolean(cloudMonthly.uncapped)
      : hdrLimit === null;
    const monthlyLimitUsd = monthlyUncapped
      ? null
      : hdrLimit !== null && hdrLimit > 0
        ? hdrLimit
        : cloudMonthly && typeof cloudMonthly.limitUsd === 'number' && cloudMonthly.limitUsd > 0
          ? cloudMonthly.limitUsd
          : null;

    let monthlyPct = null;
    if (!monthlyUncapped) {
      if (hdrPct !== null) {
        monthlyPct = hdrPct;
      } else if (cloudMonthly && typeof cloudMonthly.utilizationPct === 'number') {
        monthlyPct = cloudMonthly.utilizationPct;
      } else if (monthlyLimitUsd !== null && monthlyLimitUsd > 0) {
        monthlyPct = (monthlySpendUsd / monthlyLimitUsd) * 100;
      }
    }

    // Daily-first headline selection: only fall back to monthly quota if daily is unavailable
    // (or uncapped) AND monthly is explicitly capped (!monthlyUncapped).
    const hasCappedDaily = Boolean(
      !dailyUncapped &&
        dailySpendUsd !== null &&
        dailyLimitUsd !== null &&
        (dailyLimitUsd > 0 || (cloudDaily && cloudDaily.limitUsd === 0)),
    );
    const hasCappedMonthly = Boolean(
      !monthlyUncapped && monthlyLimitUsd !== null && monthlyLimitUsd > 0,
    );
    const cloudLimitingScope =
      cloud && typeof cloud.limitingScope === 'string'
        ? cloud.limitingScope.trim().toLowerCase()
        : '';
    const monthlyExplicitlyTighter = Boolean(
      cloudLimitingScope === 'user_monthly' &&
        hasCappedMonthly &&
        monthlyPct !== null &&
        (dailyPct === null || monthlyPct > dailyPct),
    );
    const useDailyHeadline =
      !monthlyExplicitlyTighter && (hasCappedDaily || (!hasCappedMonthly && dailySpendUsd !== null));

    // Detect active transient rate limit (amber warning that auto-clears after 15s or on cloud sync)
    const localAction = local && typeof local.lastBudgetAction === 'string'
      ? local.lastBudgetAction.trim().toLowerCase()
      : '';
    const localIsRateLimit = Boolean(
      local &&
        isRateLimitBlock({
          errorCode: local.lastErrorCode,
          blockCategory: local.lastBlockCategory,
          budgetAction: localAction,
        }),
    );
    const rateLimitedAtMs = (() => {
      if (!localIsRateLimit || !local) return null;
      const raw = local.lastRateLimitedAt || local.lastCallAt;
      const parsed = raw ? Date.parse(raw) : NaN;
      return Number.isFinite(parsed) ? parsed : null;
    })();
    const cloudNewerThanRateLimit = Boolean(
      cloud &&
        cloudSyncedMs !== null &&
        (rateLimitedAtMs === null
          ? Boolean(snapshot && snapshot.lastCloudSyncAt)
          : cloudSyncedMs > rateLimitedAtMs),
    );
    const rateLimitAgeMs =
      rateLimitedAtMs !== null ? Math.max(0, nowMs - rateLimitedAtMs) : null;
    const isTransientRateLimitActive = Boolean(
      localIsRateLimit &&
        !cloudNewerThanRateLimit &&
        (rateLimitAgeMs === null || rateLimitAgeMs < TRANSIENT_RATE_LIMIT_TTL_MS),
    );
    const localIsNonBudgetPolicy = Boolean(
      local &&
        !localIsRateLimit &&
        (localAction === 'policy_blocked' ||
          (local.lastBlockCategory && local.lastBlockCategory !== 'budget') ||
          (local.lastErrorCode &&
            formatBlockReason({
              errorCode: local.lastErrorCode,
              blockCategory: local.lastBlockCategory,
              triggeredScope: local.lastTriggeredScope,
              budgetAction: localAction,
            }).category !== 'budget')),
    );

    const hasNewerMonthlyHeader = Boolean(
      !cloudIsFresherThanHeaders && (hdrLimit !== null || hdrPct !== null || hdrSpend !== null),
    );
    const dailyBlocked = Boolean(
      (!dailyUncapped && dailyPct !== null && dailyPct >= 100) ||
        (!dailyUncapped && dailyLimitUsd === 0) ||
        (!hasNewerDailyHeader &&
          cloudDaily &&
          !cloudDaily.uncapped &&
          (cloudDaily.status === 'blocked' || cloudDaily.limitUsd === 0)),
    );
    const monthlyBlocked = Boolean(
      (!monthlyUncapped && monthlyPct !== null && monthlyPct >= 100) ||
        (!hasNewerMonthlyHeader &&
          cloudMonthly &&
          !cloudMonthly.uncapped &&
          cloudMonthly.status === 'blocked'),
    );
    const budgetStopState = resolveBudgetStopState(snapshot);
    const sharedBlocked = Boolean(
      (sharedPoolNotice && sharedPoolNotice.state === 'blocked') ||
        (budgetStopState &&
          (budgetStopState.scope === 'org_monthly' ||
            budgetStopState.scope === 'team_monthly' ||
            budgetStopState.scope === 'bu_monthly')),
    );
    const cloudConfirmsNotBlocked = Boolean(
      cloud &&
        !dailyBlocked &&
        !monthlyBlocked &&
        !sharedBlocked &&
        cloudSyncedMs !== null &&
        (localCallMs === null
          ? Boolean(snapshot && snapshot.lastCloudSyncAt)
          : cloudSyncedMs > localCallMs),
    );
    const localBudgetBlocked = Boolean(
      localAction === 'blocked' &&
        !localIsRateLimit &&
        !localIsNonBudgetPolicy &&
        !cloudConfirmsNotBlocked,
    );

    const maxPct = Math.max(
      !dailyUncapped && dailyPct !== null ? dailyPct : 0,
      !monthlyUncapped && monthlyPct !== null ? monthlyPct : 0,
    );
    const isBlocked = Boolean(
      budgetStopState || dailyBlocked || monthlyBlocked || sharedBlocked || localBudgetBlocked,
    );
    const isDowngraded = Boolean(
      !isBlocked &&
        ((localAction === 'downgraded' && !cloudIsFresherThanHeaders) ||
          maxPct >= 90 ||
          (cloudDaily && !cloudDaily.uncapped && cloudDaily.status === 'downgraded') ||
          (cloudMonthly && !cloudMonthly.uncapped && cloudMonthly.status === 'downgraded') ||
          (sharedPoolNotice && sharedPoolNotice.state === 'downgraded')),
    );
    const isWarning = !isBlocked && (isTransientRateLimitActive || isDowngraded || maxPct >= 85);

    const icon = isBlocked ? '$(error)' : isWarning ? '$(warning)' : '$(pulse)';
    let backgroundColorId = isBlocked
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

    const activeSpendUsd = useDailyHeadline ? dailySpendUsd || 0 : monthlySpendUsd;
    const activeLimitUsd = useDailyHeadline ? dailyLimitUsd : monthlyLimitUsd;
    const activePct = useDailyHeadline ? dailyPct : monthlyPct;

    let text;
    if (hasPendingTopUp) {
      text = `$(clock) ${STATUS_TAG} Waiting for approval`;
      backgroundColorId = isBlocked ? 'statusBarItem.warningBackground' : null;
    } else if (isTransientRateLimitActive && !isBlocked) {
      const retrySec =
        local &&
        typeof local.lastRetryAfterSec === 'number' &&
        Number.isFinite(local.lastRetryAfterSec) &&
        local.lastRetryAfterSec > 0
          ? Math.ceil(local.lastRetryAfterSec)
          : null;
      text = retrySec
        ? `$(warning) ${STATUS_TAG} Rate limited · retry ${retrySec}s`
        : `$(warning) ${STATUS_TAG} Rate limited · retry shortly`;
    } else if (budgetStopState && budgetStopState.scope !== 'user_daily') {
      let scopeTag = 'budget';
      if (budgetStopState.scope === 'user_monthly') {
        scopeTag = 'month';
      } else if (budgetStopState.scope === 'org_monthly') {
        scopeTag = 'company';
      } else if (budgetStopState.scope === 'team_monthly') {
        scopeTag = budgetStopState.teamName ? budgetStopState.teamName.slice(0, 24) : 'team';
      } else if (budgetStopState.scope === 'bu_monthly') {
        scopeTag = budgetStopState.scopeName ? budgetStopState.scopeName.slice(0, 24) : 'unit';
      }
      text = `$(error) ${STATUS_TAG} Stopped (${scopeTag})`;
    } else if (format === 'minimal') {
      text =
        activePct !== null
          ? `${icon} ${STATUS_TAG} ${formatPctShort(activePct)}`
          : `${icon} ${STATUS_TAG} $${activeSpendUsd.toFixed(2)}`;
    } else if (format === 'compact') {
      text =
        activePct !== null
          ? activePct > 0
            ? `${icon} ${STATUS_TAG} $${activeSpendUsd.toFixed(2)} (${formatPctShort(activePct)})${tokSuffix}`
            : activeLimitUsd !== null
              ? `${icon} ${STATUS_TAG} $${activeSpendUsd.toFixed(2)}/${formatCapShort(activeLimitUsd)}${tokSuffix}`
              : `${icon} ${STATUS_TAG} $${activeSpendUsd.toFixed(2)}${tokSuffix}`
          : `${icon} ${STATUS_TAG} $${activeSpendUsd.toFixed(2)}${tokSuffix}`;
    } else if (activeLimitUsd !== null && activePct !== null) {
      const pctSuffix =
        activeSpendUsd === 0 && activePct === 0 && activeLimitUsd > 0
          ? ''
          : ` (${formatPctShort(activePct)})`;
      text = `${icon} ${STATUS_TAG} $${activeSpendUsd.toFixed(2)}/${formatCapShort(activeLimitUsd)}${pctSuffix}${tokSuffix}`;
    } else if (useDailyHeadline && dailySpendUsd !== null) {
      text = `${icon} ${STATUS_TAG} $${dailySpendUsd.toFixed(2)} today${tokSuffix}`;
    } else if (monthlySpendUsd > 0 || cloudMonthly) {
      text = `${icon} ${STATUS_TAG} $${monthlySpendUsd.toFixed(2)} MTD${tokSuffix}`;
    } else {
      text = `${icon} ${STATUS_TAG} ${formatTokensCompact((local && local.totalTokens) || 0)} tok${tokSuffix}`;
    }

    // Build rich Markdown tooltip: Today's daily allowance + reset countdown, informational MTD,
    // constrained shared pool status (non-dollar), and cache hit rate.
    const profileSuffix =
      profileName && profileName !== DEFAULT_PROFILE_NAME ? ` · profile: \`${profileName}\`` : '';
    const mdLines = [
      `**${PANEL_TITLE}**`,
      `${creds.userEmail || 'Developer'}${creds.teamName ? ` · ${creds.teamName}` : ''}${profileSuffix}`,
      '',
    ];
    if (isTransientRateLimitActive && !isBlocked) {
      const rlReason =
        (local && local.lastBlockReasonLabel) ||
        formatBlockReason({
          errorCode: local && local.lastErrorCode,
          blockCategory: 'rate_limit',
          retryAfterSec: local && local.lastRetryAfterSec,
        }).label;
      mdLines.push(`- **Status:** ${rlReason} (auto-clears in 15s)`);
    }
    if (cloudDaily || dailySpendUsd !== null) {
      const resetText =
        cloudDaily && cloudDaily.resetAtIso
          ? formatResetCountdown(cloudDaily.resetAtIso, nowMs)
          : '';
      const resetSuffix = resetText ? ` · ${resetText}` : '';
      const dStr =
        !dailyUncapped && dailyLimitUsd !== null && dailyPct !== null
          ? `$${(dailySpendUsd || 0).toFixed(2)} / ${formatCapShort(dailyLimitUsd)} \`${renderAsciiBar(dailyPct)}\` ${formatPctShort(dailyPct)}${resetSuffix}`
          : `$${(dailySpendUsd || 0).toFixed(2)} (uncapped)${resetSuffix}`;
      mdLines.push(`- **Daily:** ${dStr}`);
    }
    if (hasCappedMonthly && monthlyPct !== null) {
      mdLines.push(
        `- **Monthly:** $${monthlySpendUsd.toFixed(2)} / ${formatCapShort(monthlyLimitUsd)} \`${renderAsciiBar(monthlyPct)}\` ${formatPctShort(monthlyPct)}`,
      );
    } else if (cloudMonthly || hdrSpend !== null || (cloud && cloud.windows && cloud.windows.month)) {
      mdLines.push(`- **This month:** $${monthlySpendUsd.toFixed(2)} (no personal monthly cap)`);
    }
    if (sharedPoolNotice) {
      const noticeText = formatSharedPoolNoticeText(sharedPoolNotice);
      if (noticeText) {
        mdLines.push(`- **Shared budget:** ${noticeText}`);
      }
    } else if (budgetStopState && budgetStopState.scope === 'org_monthly') {
      mdLines.push(
        '- **Shared budget:** The company budget for this month is used up. Your admins have been told.',
      );
    }
    if (hasPendingTopUp) {
      const pendingAmt =
        typeof latestTopUpReq.requestedUsd === 'number' && Number.isFinite(latestTopUpReq.requestedUsd)
          ? Math.abs(latestTopUpReq.requestedUsd - Math.round(latestTopUpReq.requestedUsd)) < 0.005
            ? String(Math.round(latestTopUpReq.requestedUsd))
            : latestTopUpReq.requestedUsd.toFixed(2)
          : null;
      mdLines.push(
        pendingAmt
          ? `- **Budget request:** Waiting for approval ($${pendingAmt} more)`
          : '- **Budget request:** Waiting for approval',
      );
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
    mdLines.push(`_Click to open ${PANEL_TITLE}_`);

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
    text: `$(shield) ${BRAND_SHORT}: Not Connected`,
    tooltipText: `${BRAND_NAME} — click to sign in and connect`,
    tooltipMarkdown: null,
    backgroundColorId: null,
    command: 'agyConnect.connect',
  };
}

function isUpgradeRequiredError(err) {
  return Boolean(
    err &&
      (err.upgradeRequired ||
        err.code === 'CLIENT_VERSION_UNSUPPORTED' ||
        err.code === 'CLIENT_UPGRADE_REQUIRED'),
  );
}

function getTokenHealthState() {
  if (activeProxy && activeProxy.isRunning && typeof activeProxy.getHealthSnapshot === 'function') {
    const snap = activeProxy.getHealthSnapshot();
    const hasValidToken = Boolean(snap.hasValidToken || (!lastRefreshFailure && !lastAuthError));
    return { hasValidToken, clockSkewSec: snap.clockSkewSec };
  }
  return {
    hasValidToken: true,
    clockSkewSec:
      lastRefreshFailure && typeof lastRefreshFailure.clockSkewSec === 'number'
        ? lastRefreshFailure.clockSkewSec
        : null,
  };
}

function getUpdateReadyVersion() {
  const st = activeAutoUpdater && typeof activeAutoUpdater.getState === 'function'
    ? activeAutoUpdater.getState()
    : null;
  if (st && st.status === 'installed_reload_required') {
    return st.installedVersion || st.remoteVersion || null;
  }
  return null;
}

function updateStatusBar(state, creds = null, port = DEFAULT_PORT, authError = null) {
  if (!statusBarItem) return;
  const cfg = getExtensionConfig();
  const effectiveAuthError =
    authError || (state === 're_enroll' || state === 'upgrade_required' ? lastAuthError : null);
  const effectiveState =
    state === 're_enroll' && isUpgradeRequiredError(effectiveAuthError)
      ? 'upgrade_required'
      : state;
  const tokenHealth = getTokenHealthState();
  const isStandaloneStopped = Boolean(externalDaemonStopped && !adoptedSiblingProxy);
  const pres = formatStatusBarPresentation({
    state: effectiveState,
    creds,
    port,
    authError: effectiveAuthError,
    renewalFailure: lastRefreshFailure,
    hasValidToken: tokenHealth.hasValidToken,
    snapshot: latestUsageSnapshot,
    externalDaemon: externalDaemonHealthy,
    externalDaemonStopped: isStandaloneStopped,
    updateReadyVersion: getUpdateReadyVersion(),
    format: cfg.statusBarFormat,
    profileName: activeProfileName,
    antigravity: getStatusBarAntigravity(effectiveState),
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
  if (copilot) copilot.connectionChanged();
}

function getCopilotConnection() {
  return isExtensionConnected() && activePort && activeLocalSecret
    ? { port: activePort, localSecret: activeLocalSecret, account: activeCreds.deviceId || '' }
    : null;
}

function updateCopilotSettings(context, rawSettings) {
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) return;
  const normalized = {
    enabled: rawSettings.enabled !== false,
    defaultModelId:
      typeof rawSettings.defaultModelId === 'string' && rawSettings.defaultModelId.trim()
        ? rawSettings.defaultModelId.trim()
        : null,
    smallTaskModelId:
      typeof rawSettings.smallTaskModelId === 'string' && rawSettings.smallTaskModelId.trim()
        ? rawSettings.smallTaskModelId.trim()
        : null,
  };
  if (JSON.stringify(activeCopilotSettings) === JSON.stringify(normalized)) return;
  activeCopilotSettings = normalized;
  if (context && copilot && hasCopilot(vscode) && copilot.getStatus().state === 'ready') {
    scheduleCopilotWelcome(context);
  }
}

async function welcomeCopilot(context) {
  const models = copilot ? copilot.getModels() : [];
  if (activeCopilotSettings !== null) {
    await applyAdminCopilotModels(vscode, context.globalState, {
      defaultModelId: activeCopilotSettings.defaultModelId,
      smallTaskModelId: activeCopilotSettings.smallTaskModelId,
      models,
    });
  } else if (!readGlobalState(context, 'agyConnect.copilotAdminModels.v1')) {
    await useChosenModelForSmallTasks(vscode, context.globalState);
  }
  if (readGlobalState(context, COPILOT_HINT_STATE_KEY)) return;
  await writeGlobalState(context, COPILOT_HINT_STATE_KEY, true);
  const choice = await vscode.window.showInformationMessage(
    'Your company models are now in GitHub Copilot Chat.',
    'Open Copilot Chat',
  );
  if (choice) await vscode.commands.executeCommand('agyConnect.openCopilotChat');
}

/**
 * Signing in restarts the extensions of this window. A restart in the middle of a settings change
 * leaves the user with an open, unsaved settings.json, so this waits until it is over.
 */
function scheduleCopilotWelcome(context) {
  clearTimeout(copilotWelcomeTimer);
  copilotWelcomeTimer = setTimeout(() => {
    if (!copilot || !hasCopilot(vscode) || copilot.getStatus().state !== 'ready') return;
    if (ownRoutingChanges > 0 || windowRestartTimer || keepConfigOnDeactivate) {
      scheduleCopilotWelcome(context);
      return;
    }
    welcomeCopilot(context).catch((err) => logMessage('WARN', `Copilot setup: ${err.message}`));
  }, COPILOT_WELCOME_DELAY_MS);
  if (typeof copilotWelcomeTimer.unref === 'function') copilotWelcomeTimer.unref();
}

/** Gives the Copilot CLI the same models. Only the window that runs the local proxy does this. */
function syncCopilotCli(models) {
  if (!activeProxy) return;
  const homeDir = activeHomeDir || os.homedir();
  const wasReady = isInCopilotCli({ homeDir });
  let result = null;
  let writeError = null;
  try {
    withRoutingLock(homeDir, () => {
      // Another window may have signed out in the meantime
      if (!holdsSharedSession(homeDir)) return;
      result = addToCopilotCli({ homeDir, port: activePort, localSecret: activeLocalSecret, models });
    });
  } catch (err) {
    writeError = err instanceof Error ? err.message : String(err);
  }
  const isReady = isInCopilotCli({ homeDir });
  const problem = writeError
    ? 'unwritable'
    : result === 'unreadable' || result === 'name_taken'
      ? result
      : null;
  if (writeError && problem !== copilotCliProblem) {
    logMessage('WARN', `Copilot CLI: could not update providers.json (${writeError})`);
  } else if (problem && problem !== copilotCliProblem) {
    logMessage('WARN', `Copilot CLI: providers.json was not changed (${problem})`);
  }
  if (problem === copilotCliProblem && isReady === wasReady) return;
  copilotCliProblem = problem;
  if (usageViewProvider) usageViewProvider.refresh();
}

function getCopilotState() {
  if (!copilot) return null;
  const isRemote = Boolean(vscode.env && vscode.env.remoteName);
  const disabled = typeof copilot.isDisabled === 'function' && copilot.isDisabled();
  const cli =
    isRemote || disabled || !isExtensionConnected()
      ? 'none'
      : copilotCliProblem ||
        (isInCopilotCli({ homeDir: activeHomeDir || os.homedir() }) ? 'ready' : 'none');
  const cliModelCount = copilot.getModels().filter((model) => model.supportsTools !== false).length;
  return { ...copilot.getStatus(), hasChat: hasCopilot(vscode), cli, cliModelCount };
}

/** Keeps Claude Code settings aligned with the running local proxy and admin settings. */
function syncClaudeCode() {
  if (!activeProxy) return;
  const isRemote = Boolean(vscode.env && vscode.env.remoteName);
  if (isRemote) return;
  const homeDir = activeHomeDir || os.homedir();
  const prevKey = JSON.stringify(claudeCodeStatus);
  let nextStatus = null;
  let writeError = null;
  try {
    withRoutingLock(homeDir, () => {
      if (!holdsSharedSession(homeDir)) return;
      nextStatus = syncClaudeCodeConfig({
        homeDir,
        env: process.env,
        platform: process.platform,
        port: activePort,
        localSecret: activeLocalSecret,
        settings: activeClaudeCodeSettings,
      });
    });
  } catch (err) {
    writeError = err instanceof Error ? err.message : String(err);
    nextStatus = { status: 'unwritable', path: null, defaultModelId: null };
  }
  if (writeError && (!claudeCodeStatus || claudeCodeStatus.status !== 'unwritable')) {
    logMessage('WARN', `Claude Code: could not update settings.json (${writeError})`);
  } else if (
    nextStatus &&
    (nextStatus.status === 'skipped_conflict' || nextStatus.status === 'skipped_invalid') &&
    (!claudeCodeStatus || claudeCodeStatus.status !== nextStatus.status)
  ) {
    logMessage('WARN', `Claude Code: settings.json was not changed (${nextStatus.status})`);
  }
  if (nextStatus !== null) {
    claudeCodeStatus = nextStatus;
  }
  if (JSON.stringify(claudeCodeStatus) !== prevKey && usageViewProvider) {
    usageViewProvider.refresh();
  }
}

function updateClaudeCodeSettings(rawSettings) {
  const normalized = normalizeClaudeCodeSettings(rawSettings);
  if (!normalized) return;
  const changed = JSON.stringify(activeClaudeCodeSettings) !== JSON.stringify(normalized);
  activeClaudeCodeSettings = normalized;
  if (activeProxy) {
    syncClaudeCode();
  } else if (changed && usageViewProvider) {
    usageViewProvider.refresh();
  }
}

function getClaudeCodeState() {
  if (!isExtensionConnected()) return null;
  const isRemote = Boolean(vscode.env && vscode.env.remoteName);
  if (isRemote) return null;
  if (activeClaudeCodeSettings && activeClaudeCodeSettings.enabled === false) return null;
  const homeDir = activeHomeDir || os.homedir();
  const enabled = Boolean(activeClaudeCodeSettings && activeClaudeCodeSettings.enabled);
  if (!enabled && !activeClaudeCodeSettings) {
    try {
      const inspected = inspectClaudeCodeConfig({ homeDir, env: process.env });
      if (inspected && inspected.status === 'ready') {
        return {
          enabled: true,
          status: 'ready',
          path: inspected.path,
          defaultModelId: inspected.defaultModelId || null,
        };
      }
    } catch {
      // Ignore read errors
    }
    return null;
  }
  let inspected = null;
  try {
    inspected = inspectClaudeCodeConfig({ homeDir, env: process.env });
  } catch {
    inspected = null;
  }
  const status =
    claudeCodeStatus && claudeCodeStatus.status === 'unwritable'
      ? 'unwritable'
      : inspected && ['ready', 'skipped_conflict', 'skipped_invalid'].includes(inspected.status)
        ? inspected.status
        : claudeCodeStatus && claudeCodeStatus.status
          ? claudeCodeStatus.status
          : 'disabled';
  return {
    enabled: true,
    status,
    path: (claudeCodeStatus && claudeCodeStatus.path) || (inspected && inspected.path) || null,
    defaultModelId:
      (activeClaudeCodeSettings && activeClaudeCodeSettings.defaultModelId) ||
      (inspected && inspected.defaultModelId) ||
      null,
  };
}

async function handleOpenClaudeCode(context) {
  if (!isExtensionConnected()) {
    await handleSignInFromExtension(context);
    return;
  }
  const ext =
    vscode.extensions && typeof vscode.extensions.getExtension === 'function'
      ? vscode.extensions.getExtension('anthropic.claude-code')
      : null;
  if (ext && vscode.commands && typeof vscode.commands.executeCommand === 'function') {
    for (const cmd of [
      'claude-vscode.editor.open',
      'claude-vscode.sidebar.open',
      'claude-vscode.terminal.open',
    ]) {
      try {
        await vscode.commands.executeCommand(cmd);
        return;
      } catch {
        // Try next command or fall back to an integrated terminal
      }
    }
  }
  if (!vscode.window) return;
  const terminals = Array.isArray(vscode.window.terminals) ? vscode.window.terminals : [];
  let terminal = terminals.find((t) => t && t.name === 'Claude Code') || null;
  let created = false;
  if (!terminal && typeof vscode.window.createTerminal === 'function') {
    terminal = vscode.window.createTerminal({ name: 'Claude Code' });
    created = Boolean(terminal);
  }
  if (!terminal) return;
  if (typeof terminal.show === 'function') terminal.show();
  if (created && typeof terminal.sendText === 'function') terminal.sendText('claude');
}

function getAvailableCodexModels(modelsOverride = null) {
  if (Array.isArray(modelsOverride)) {
    return modelsOverride;
  }
  if (Array.isArray(cachedCodexModels)) {
    return cachedCodexModels;
  }
  const cached = getCachedAllowedModels(activeExtensionContext, activeProfileName);
  if (Array.isArray(cached) && cached.length > 0) {
    return cached;
  }
  if (copilot && typeof copilot.getModels === 'function') {
    const copilotModels = copilot.getModels();
    if (Array.isArray(copilotModels) && copilotModels.length > 0) {
      return copilotModels;
    }
  }
  return [];
}

/**
 * Fetches raw `/v1/models` entries through the local proxy with `codex-vscode` attribution so
 * Codex preserves omitted vs explicit `effort_levels` and `default_effort` even when Copilot
 * is disabled or has not loaded the list yet.
 */
function refreshCodexModels({ force = false } = {}) {
  const targetProxy = activeProxy;
  const port = activePort;
  const secret = typeof activeLocalSecret === 'string' ? activeLocalSecret.trim() : '';
  if (!targetProxy || !port || !secret || !activeCodexSettings || !activeCodexSettings.enabled) {
    return;
  }
  if (codexModelsRefreshPromise && !force) return;
  const run = new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/models',
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-AGY-Local-Secret': secret,
          'X-AGY-Client-Surface': CODEX_VSCODE_SURFACE,
        },
        timeout: 10_000,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        const maxBytes = 2 * 1024 * 1024;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= maxBytes) chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200 || total > maxBytes) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (parsed && typeof parsed === 'object' && Array.isArray(parsed.data)) {
              resolve(parsed.data);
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
  })
    .then((rawModels) => {
      if (activeProxy !== targetProxy || !Array.isArray(rawModels)) return;
      cachedCodexModels = rawModels;
      if (activeCodexSettings && activeCodexSettings.enabled) {
        syncCodex(rawModels);
      }
    })
    .finally(() => {
      if (codexModelsRefreshPromise === run) {
        codexModelsRefreshPromise = null;
      }
    });
  codexModelsRefreshPromise = run;
}

/** Keeps Codex settings aligned with the running local proxy, models, and admin settings. */
function syncCodex(modelsOverride = null) {
  if (!activeProxy) return;
  const isRemote = Boolean(vscode.env && vscode.env.remoteName);
  if (isRemote) return;
  const homeDir = activeHomeDir || os.homedir();
  const prevKey = JSON.stringify(codexStatus);
  let nextStatus = null;
  let writeError = null;
  const models = getAvailableCodexModels(modelsOverride);
  try {
    withRoutingLock(homeDir, () => {
      if (!holdsSharedSession(homeDir)) return;
      nextStatus = syncCodexConfig({
        homeDir,
        env: process.env,
        platform: process.platform,
        port: activePort,
        localSecret: activeLocalSecret,
        settings: activeCodexSettings,
        models,
      });
    });
  } catch (err) {
    writeError = err instanceof Error ? err.message : String(err);
    nextStatus = { status: 'unwritable', path: null, defaultModelId: null };
  }
  if (writeError && (!codexStatus || codexStatus.status !== 'unwritable')) {
    logMessage('WARN', `Codex: could not update config.toml (${writeError})`);
  } else if (
    nextStatus &&
    (nextStatus.status === 'skipped_conflict' || nextStatus.status === 'skipped_invalid') &&
    (!codexStatus || codexStatus.status !== nextStatus.status)
  ) {
    logMessage('WARN', `Codex: config.toml was not changed (${nextStatus.status})`);
  }
  if (nextStatus !== null) {
    codexStatus = nextStatus;
  }
  if (JSON.stringify(codexStatus) !== prevKey && usageViewProvider) {
    usageViewProvider.refresh();
  }
}

function updateCodexSettings(rawSettings) {
  const normalized = normalizeCodexSettings(rawSettings);
  if (!normalized) return;
  const changed = JSON.stringify(activeCodexSettings) !== JSON.stringify(normalized);
  activeCodexSettings = normalized;
  if (activeProxy) {
    syncCodex();
    if (normalized.enabled && cachedCodexModels === null) {
      refreshCodexModels();
    }
  } else if (changed && usageViewProvider) {
    usageViewProvider.refresh();
  }
}

function getCodexState() {
  if (!isExtensionConnected()) return null;
  const isRemote = Boolean(vscode.env && vscode.env.remoteName);
  if (isRemote) return null;
  if (activeCodexSettings && activeCodexSettings.enabled === false) return null;
  const homeDir = activeHomeDir || os.homedir();
  const enabled = Boolean(activeCodexSettings && activeCodexSettings.enabled);
  if (!enabled && !activeCodexSettings) {
    try {
      const inspected = inspectCodexConfig({ homeDir, env: process.env });
      if (inspected && inspected.status === 'ready') {
        return {
          enabled: true,
          status: 'ready',
          path: inspected.path,
          defaultModelId: inspected.defaultModelId || null,
        };
      }
    } catch {
      // Ignore read errors
    }
    return null;
  }
  let inspected = null;
  try {
    inspected = inspectCodexConfig({ homeDir, env: process.env });
  } catch {
    inspected = null;
  }
  const status =
    codexStatus && codexStatus.status === 'unwritable'
      ? 'unwritable'
      : inspected && ['ready', 'skipped_conflict', 'skipped_invalid'].includes(inspected.status)
        ? inspected.status
        : codexStatus && codexStatus.status
          ? codexStatus.status
          : 'disabled';
  return {
    enabled: true,
    status,
    path: (codexStatus && codexStatus.path) || (inspected && inspected.path) || null,
    defaultModelId:
      (activeCodexSettings && activeCodexSettings.defaultModelId) ||
      (inspected && inspected.defaultModelId) ||
      null,
  };
}

async function handleOpenCodex(context) {
  if (!isExtensionConnected()) {
    await handleSignInFromExtension(context);
    return;
  }
  const ext =
    vscode.extensions && typeof vscode.extensions.getExtension === 'function'
      ? vscode.extensions.getExtension('openai.chatgpt')
      : null;
  if (ext && vscode.commands && typeof vscode.commands.executeCommand === 'function') {
    for (const cmd of [
      'chatgpt.sidebarView.focus',
      'chatgpt.openSidebar',
      'chatgpt.newCodexPanel',
      'workbench.view.extension.chatgpt',
    ]) {
      try {
        await vscode.commands.executeCommand(cmd);
        return;
      } catch {
        // Try next command or fall back to an integrated terminal
      }
    }
  }
  if (!vscode.window) return;
  const terminals = Array.isArray(vscode.window.terminals) ? vscode.window.terminals : [];
  let terminal = terminals.find((t) => t && t.name === 'Codex') || null;
  let created = false;
  if (!terminal && typeof vscode.window.createTerminal === 'function') {
    terminal = vscode.window.createTerminal({ name: 'Codex' });
    created = Boolean(terminal);
  }
  if (!terminal) return;
  if (typeof terminal.show === 'function') terminal.show();
  if (created && typeof terminal.sendText === 'function') terminal.sendText('codex');
}

function startCopilot(context) {
  stopCopilot();
  copilot = createCopilotProvider({
    vscodeApi: vscode,
    getConnection: getCopilotConnection,
    isSignedIn: () => Boolean(readSavedSession(context)),
    getAttribution: () => getOrCreateWorkspaceAttributionResolver().getHeaders(),
    log: logMessage,
    onList: (models, rawModels) => {
      if (
        Array.isArray(models) &&
        activeProxy &&
        activeProxy.usageTracker &&
        typeof activeProxy.usageTracker.setModelPricing === 'function'
      ) {
        activeProxy.usageTracker.setModelPricing(models, { source: 'catalog' });
      }
      try {
        syncCopilotCli(models);
      } catch (err) {
        logMessage('WARN', `Copilot CLI: ${err.message}`);
      }
      if (Array.isArray(rawModels)) {
        cachedCodexModels = rawModels;
        if (activeCodexSettings && activeCodexSettings.enabled && activeProxy) {
          syncCodex(rawModels);
        }
      } else if (activeCodexSettings && activeCodexSettings.enabled && activeProxy) {
        if (copilot && typeof copilot.isDisabled === 'function' && copilot.isDisabled()) {
          refreshCodexModels({ force: true });
        } else if (Array.isArray(models) && models.length > 0) {
          syncCodex(models);
        }
      }
      if (
        activeCopilotSettings &&
        copilot &&
        hasCopilot(vscode) &&
        copilot.getStatus().state === 'ready'
      ) {
        scheduleCopilotWelcome(context);
      }
    },
    onStatusChange: () => {
      if (usageViewProvider) usageViewProvider.refresh();
      if (copilot && copilot.getStatus().state === 'ready') scheduleCopilotWelcome(context);
    },
  });
  const registration = registerCopilotProvider(vscode, copilot);
  if (registration) context.subscriptions.push(registration);
  // An admin can change the models or switch Copilot off at any time. Only the window in use asks, and
  // the one that keeps the Copilot CLI up to date.
  const checkList = () => {
    if (!copilot || (!vscode.window.state?.focused && !activeProxy)) return;
    copilot.refresh({ maxAgeMs: COPILOT_LIST_MAX_AGE_MS }).catch(() => {});
  };
  copilotRefreshTimer = setInterval(checkList, COPILOT_LIST_CHECK_MS);
  if (typeof copilotRefreshTimer.unref === 'function') copilotRefreshTimer.unref();
  if (typeof vscode.window.onDidChangeWindowState === 'function') {
    copilotWindowListener = vscode.window.onDidChangeWindowState(checkList);
  }
  // The last sign-out may not have been able to change the settings, for example with unsaved edits.
  if (!readSavedSession(context)) leaveCopilot(context);
}

function stopCopilot() {
  clearInterval(copilotRefreshTimer);
  clearTimeout(copilotWelcomeTimer);
  copilotRefreshTimer = null;
  copilotWelcomeTimer = null;
  if (copilotWindowListener) copilotWindowListener.dispose();
  copilotWindowListener = null;
  if (copilot) copilot.dispose();
  copilot = null;
  copilotCliProblem = null;
}

/** Takes the models out of Copilot and gives the user's own chat setting back. */
async function leaveCopilot(context) {
  activeCopilotSettings = null;
  if (copilot) copilot.leave();
  if (!context || !context.globalState) return;
  await restoreAdminCopilotModels(vscode, context.globalState).catch((err) =>
    logMessage('WARN', `Could not restore admin Copilot settings: ${err.message}`),
  );
  await restoreSmallTasksModel(vscode, context.globalState).catch((err) =>
    logMessage('WARN', `Could not restore the Copilot setting: ${err.message}`),
  );
}

async function handleStartCopilotCli(context) {
  if (!isExtensionConnected()) {
    await handleSignInFromExtension(context);
    return;
  }
  const terminal = vscode.window.createTerminal({ name: 'Copilot CLI' });
  terminal.show();
  terminal.sendText(
    getCopilotCliCommand({
      homeDir: activeHomeDir || os.homedir(),
      models: copilot ? copilot.getModels() : [],
      defaultModelId: activeCopilotSettings ? activeCopilotSettings.defaultModelId : null,
    }),
  );
}

async function handleOpenCopilotChat(context) {
  if (!copilot || !hasCopilot(vscode)) {
    await vscode.window.showInformationMessage('GitHub Copilot is only part of VS Code.');
    return;
  }
  const { state, minVersion } = copilot.getStatus();
  if (state === 'old_vscode') {
    await vscode.window.showInformationMessage(
      `Update VS Code to ${minVersion} or newer to use your company models in GitHub Copilot.`,
    );
    return;
  }
  if (state === 'signed_out') {
    await handleSignInFromExtension(context);
    return;
  }
  await vscode.commands.executeCommand('workbench.action.chat.open');
}

function syncUsagePanelVisibility(visible) {
  usagePanelVisible = Boolean(visible);
  if (
    activeProxy &&
    activeProxy.usageTracker &&
    typeof activeProxy.usageTracker.setPanelVisible === 'function'
  ) {
    activeProxy.usageTracker.setPanelVisible(usagePanelVisible);
  }
}

function refreshUsageUi(options = {}) {
  const animate = Boolean(options && options.animate);
  if (usageViewProvider) {
    usageViewProvider.refresh({ animate });
  }
  const tokenHealth = getTokenHealthState();
  if (lastAuthError) {
    updateStatusBar(
      isUpgradeRequiredError(lastAuthError) ? 'upgrade_required' : 're_enroll',
      activeCreds,
      activePort,
      lastAuthError,
    );
  } else if (externalDaemonHealthy && !adoptedSiblingProxy && externalDaemonStopped) {
    updateStatusBar('service_stopped', activeCreds, activePort);
  } else if (activeProxy && activeProxy.isRunning && lastRefreshFailure && !tokenHealth.hasValidToken) {
    updateStatusBar('renewal_failed', activeCreds, activePort);
  } else if (activeCreds && ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy)) {
    updateStatusBar('connected', activeCreds, activePort);
  } else if (activePendingSignIn) {
    updateStatusBar('connecting', null, activePort);
  } else {
    updateStatusBar('disconnected', null, activePort);
  }
}

/**
 * Surfaces a deduplicated clickable IDE warning toast when a live proxied request
 * hits HTTP 429 (budget cap / rate limit) or HTTP 403 (model access / policy denied).
 */
function handleUpstreamAlert(context, alert, nowMs = Date.now()) {
  if (!alert || (alert.statusCode !== 429 && alert.statusCode !== 403)) {
    return null;
  }
  const isCopilot = /^copilot/i.test(alert.clientSurface || '');
  // Copilot's chat already shows why a call was denied
  if (isCopilot && alert.statusCode === 403) return null;
  const isRateLimit = isRateLimitBlock({
    errorCode: alert.errorCode,
    blockCategory: alert.blockCategory,
    budgetAction: alert.budgetAction,
  });
  const isBudget429 = alert.statusCode === 429 && !isRateLimit;
  const scopeKey = String(alert.triggeredScope || '').trim().toLowerCase() || '__unspecified__';
  const dedupKey = isBudget429
    ? `429:budget:${scopeKey}`
    : `${alert.statusCode}:${alert.errorCode || ''}:${alert.triggeredScope || ''}:${alert.requestedModel || ''}`;
  const lastFired = lastUpstreamAlertByKey.get(dedupKey) || 0;
  if (nowMs - lastFired < UPSTREAM_ALERT_COOLDOWN_MS) {
    return null;
  }
  lastUpstreamAlertByKey.set(dedupKey, nowMs);
  if (isBudget429) {
    lastBudgetUpstreamAlertByScope.set(scopeKey, nowMs);
  }

  const retryAfterSec = parseRetryAfterSeconds(alert.retryAfter, nowMs);
  const blockInfo = formatBlockReason({
    errorCode: alert.errorCode,
    blockCategory: alert.blockCategory,
    triggeredScope: alert.triggeredScope,
    httpStatus: alert.statusCode,
    budgetAction: alert.budgetAction,
    retryAfterSec,
  });
  const modelLabel = alert.requestedModel ? ` for ${alert.requestedModel}` : '';

  let message;
  let buttons;
  if (isRateLimit) {
    message = `Request hit a transient rate limit: ${blockInfo.label}${modelLabel}.`;
    buttons = ['Open Usage Monitor'];
  } else if (alert.statusCode === 429) {
    if (scopeKey === 'org_monthly') {
      message = 'The company budget for this month is used up. Your admins have been told.';
      buttons = ['Open portal'];
    } else if (scopeKey === 'user_daily') {
      message = 'Your daily budget is used up.';
      buttons = ['Request Top-Up', 'View Models'];
    } else if (scopeKey === 'user_monthly') {
      message = 'Your monthly budget is used up.';
      buttons = ['Request Top-Up', 'View Models'];
    } else if (scopeKey === 'team_monthly') {
      const teamName =
        typeof alert.teamName === 'string' && alert.teamName.trim() ? alert.teamName.trim() : '';
      message = teamName
        ? `The ${teamName} budget for this month is used up.`
        : 'Your team budget for this month is used up.';
      buttons = ['Request Top-Up', 'View Models'];
    } else if (scopeKey === 'bu_monthly') {
      message = 'Your business unit budget for this month is used up.';
      buttons = ['Request Top-Up', 'View Models'];
    } else {
      message = 'Your budget is used up.';
      buttons = ['Request Top-Up', 'View Models'];
    }
  } else {
    message = `Access denied (HTTP 403): ${blockInfo.label}${modelLabel}. Check your allowed models or ask for more budget.`;
    buttons = ['View Models', 'Request Top-Up'];
  }

  const openModelsPage = async () => {
    const cfg = getExtensionConfig();
    const creds = activeCreds || (context ? await loadStoredCredentials(context) : null);
    let baseOrigin = '';
    if (alert.portalUrl) {
      baseOrigin = alert.portalUrl.replace(/\/+$/, '');
    } else if (creds && creds.controlPlaneUrl) {
      baseOrigin = creds.controlPlaneUrl.replace(/\/+$/, '');
    } else if (creds && creds.brokerUrl) {
      try {
        baseOrigin = new URL(creds.brokerUrl).origin;
      } catch {
        baseOrigin = '';
      }
    } else if (cfg.defaultBrokerUrl) {
      try {
        baseOrigin = new URL(cfg.defaultBrokerUrl).origin;
      } catch {
        baseOrigin = '';
      }
    }
    if (baseOrigin && vscode.env && typeof vscode.env.openExternal === 'function') {
      try {
        const validated = validateEndpointUrl(`${baseOrigin}/?mode=portal`, 'portalUrl', {
          allowInsecureLocalhost: false,
        });
        await vscode.env.openExternal(vscode.Uri.parse(validated.url));
        return;
      } catch {
        // Fall through to status quick pick
      }
    }
    if (context) {
      await handleStatus(context);
    }
  };

  Promise.resolve(vscode.window.showWarningMessage(message, ...buttons))
    .then((choice) => {
      if (choice === 'Open Usage Monitor') {
        return handleOpenUsageMonitor(context);
      }
      if (choice === 'Open portal') {
        return openPortalInBrowser(context);
      }
      if (choice === 'Request Top-Up') {
        return handleRequestTopUp(context, {
          scope: alert.triggeredScope || null,
          ...(alert.teamId ? { teamId: alert.teamId } : {}),
          ...(alert.teamName ? { teamName: alert.teamName } : {}),
        });
      }
      if (choice === 'View Models') {
        return openModelsPage();
      }
      return undefined;
    })
    .catch(() => {});

  return { statusCode: alert.statusCode, message, buttons };
}

function getTopUpTrackingSet(mapByStore, context, stateKey) {
  const storeKey = (context && context.globalState) || FALLBACK_TOPUP_STORE_KEY;
  let set = mapByStore.get(storeKey);
  if (!set) {
    set = new Set();
    mapByStore.set(storeKey, set);
  }
  const persisted = readGlobalState(context, stateKey);
  if (Array.isArray(persisted)) {
    for (const item of persisted) {
      if (typeof item === 'string' && item.trim()) {
        set.add(item.trim());
      }
    }
  }
  return set;
}

function persistTopUpTrackingSet(context, stateKey, set) {
  const items = Array.from(set).slice(-MAX_TRACKED_TOPUP_IDS);
  set.clear();
  for (const item of items) set.add(item);
  void writeGlobalState(context, stateKey, items);
}

function recordPendingTopUpRequestId(context, requestId) {
  const id = typeof requestId === 'string' ? requestId.trim() : '';
  if (!id) return;
  const pendingSet = getTopUpTrackingSet(pendingTopUpIdsByStore, context, TOPUP_PENDING_IDS_STATE_KEY);
  if (pendingSet.has(id)) return;
  pendingSet.add(id);
  persistTopUpTrackingSet(context, TOPUP_PENDING_IDS_STATE_KEY, pendingSet);
}

function formatTopUpAmountShort(usd) {
  const n = typeof usd === 'number' && Number.isFinite(usd) ? Math.max(0, usd) : 0;
  return Math.abs(n - Math.round(n)) < 0.005 ? String(Math.round(n)) : n.toFixed(2);
}

function maybeNotifyTopUpDecision(context, snapshot) {
  const req =
    snapshot &&
    snapshot.cloud &&
    snapshot.cloud.latestTopUpRequest &&
    typeof snapshot.cloud.latestTopUpRequest === 'object'
      ? snapshot.cloud.latestTopUpRequest
      : null;
  if (!req || typeof req.requestId !== 'string' || !req.requestId.trim()) {
    return null;
  }
  const requestId = req.requestId.trim();
  const status = String(req.status || '').trim().toLowerCase();

  if (status === 'pending') {
    recordPendingTopUpRequestId(context, requestId);
    return null;
  }
  if (status !== 'approved' && status !== 'rejected') {
    return null;
  }

  const pendingSet = getTopUpTrackingSet(pendingTopUpIdsByStore, context, TOPUP_PENDING_IDS_STATE_KEY);
  if (!pendingSet.has(requestId)) {
    return null;
  }

  const dedupKey = `${requestId}:${status}`;
  const notifiedSet = getTopUpTrackingSet(
    notifiedTopUpDecisionsByStore,
    context,
    TOPUP_DECISION_NOTIFIED_STATE_KEY,
  );
  if (notifiedSet.has(dedupKey)) {
    pendingSet.delete(requestId);
    persistTopUpTrackingSet(context, TOPUP_PENDING_IDS_STATE_KEY, pendingSet);
    return null;
  }

  notifiedSet.add(dedupKey);
  persistTopUpTrackingSet(context, TOPUP_DECISION_NOTIFIED_STATE_KEY, notifiedSet);
  pendingSet.delete(requestId);
  persistTopUpTrackingSet(context, TOPUP_PENDING_IDS_STATE_KEY, pendingSet);

  if (status === 'approved') {
    const rawAmt =
      typeof req.approvedUsd === 'number' && Number.isFinite(req.approvedUsd) && req.approvedUsd > 0
        ? req.approvedUsd
        : req.requestedUsd;
    const amt = formatTopUpAmountShort(rawAmt);
    const days =
      typeof req.durationDays === 'number' && Number.isFinite(req.durationDays) && req.durationDays > 0
        ? Math.floor(req.durationDays)
        : 1;
    const period =
      req.targetPeriod === 'monthly' ? 'this month' : days > 1 ? `${days} days` : 'today';
    const message = `You got $${amt} more for ${period}.`;
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      Promise.resolve(vscode.window.showInformationMessage(message)).catch(() => {});
    }
    if (
      context &&
      !refreshedApprovedTopUpIds.has(requestId) &&
      ((activeProxy && activeProxy.usageTracker) || externalDaemonHealthy)
    ) {
      refreshedApprovedTopUpIds.add(requestId);
      handleRefreshUsage(context, { force: true }).catch(() => {});
    }
    return { requestId, status: 'approved', message };
  }

  const note = typeof req.decisionNote === 'string' ? req.decisionNote.trim() : '';
  const message = `Declined: ${note || 'Check the portal for details.'}`;
  if (vscode.window && typeof vscode.window.showWarningMessage === 'function') {
    Promise.resolve(vscode.window.showWarningMessage(message)).catch(() => {});
  }
  return { requestId, status: 'rejected', message };
}

function maybeNotifyThresholdAlert(context, snapshot, evaluator = null, nowMs = Date.now()) {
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

  if (alert.tier >= 100) {
    const scopeKey = String(alert.scope || '').trim().toLowerCase() || '__unspecified__';
    const lastScopeMs = lastBudgetUpstreamAlertByScope.get(scopeKey) || 0;
    const lastUnspecifiedMs = lastBudgetUpstreamAlertByScope.get('__unspecified__') || 0;
    if (
      (lastScopeMs > 0 && nowMs - lastScopeMs < BUDGET_STOP_ALERT_DEDUP_MS) ||
      (lastUnspecifiedMs > 0 && nowMs - lastUnspecifiedMs < BUDGET_STOP_ALERT_DEDUP_MS)
    ) {
      return null;
    }
  }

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
        const hasPendingTopUp = Boolean(
          latestUsageSnapshot &&
            latestUsageSnapshot.cloud &&
            latestUsageSnapshot.cloud.latestTopUpRequest &&
            latestUsageSnapshot.cloud.latestTopUpRequest.status === 'pending',
        );
        const nextDelay = overrideMs
          ? overrideMs
          : hasPendingTopUp
            ? 30 * 1000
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

async function pollExternalDaemonOnce(
  context,
  creds,
  port,
  homeDir,
  { refresh = false, details = false, animate = false } = {},
) {
  const isStandalone = Boolean(externalDaemonHealthy && !adoptedSiblingProxy);
  const localSecret = readConfiguredLocalSecret({ homeDir }) || activeLocalSecret;
  if (!localSecret) {
    if (isStandalone) {
      externalDaemonStopped = true;
      refreshUsageUi({ animate });
    }
    return null;
  }
  const snap = await fetchExternalDaemonUsage(port, localSecret, { refresh, details });
  if (snap) {
    if (isStandalone) {
      externalDaemonStopped = false;
    }
    latestUsageSnapshot = snap;
    if (snap.cloud && snap.cloud.copilotSettings) {
      updateCopilotSettings(context, snap.cloud.copilotSettings);
    }
    if (snap.cloud && snap.cloud.claudeCodeSettings) {
      updateClaudeCodeSettings(snap.cloud.claudeCodeSettings);
    }
    if (snap.cloud && snap.cloud.codexSettings) {
      updateCodexSettings(snap.cloud.codexSettings);
    }
    refreshUsageUi({ animate });
    maybeNotifyTopUpDecision(context, snap);
    maybeNotifyThresholdAlert(context, snap, externalAlertEvaluator);
  } else if (isStandalone) {
    externalDaemonStopped = true;
    refreshUsageUi({ animate });
  }
  return snap;
}

/**
 * Probes an already-running CLI/MDM `agy-connect` daemon using `~/.gemini/config/config.json`
 * (`readConfiguredGatewayInfo` / `readConfiguredLocalSecret`) when VS Code SecretStorage has
 * no extension-owned credentials, adopting the daemon seamlessly without port collisions.
 */
async function adoptExternalDaemonIfRunning(
  context,
  { homeDir = os.homedir(), allowInsecureLocalhost = false, expectedDeviceId = null } = {},
) {
  const gwInfo = readConfiguredGatewayInfo({ homeDir });
  const configuredSecret = gwInfo && gwInfo.localSecret ? gwInfo.localSecret : null;
  if (!configuredSecret) {
    return { adopted: false };
  }

  const cfg = getExtensionConfig({ context });
  let targetPort = cfg.localPort;
  if (gwInfo && gwInfo.url) {
    try {
      const parsed = new URL(gwInfo.url);
      if (
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
        parsed.port
      ) {
        const parsedPort = Number.parseInt(parsed.port, 10);
        if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
          targetPort = parsedPort;
        }
      }
    } catch {
      // Keep configured localPort
    }
  }

  const probe = await probeLocalHealth(targetPort, 1500, configuredSecret);
  if (!probe.healthy || !probe.verified || !probe.data || !probe.data.deviceId) {
    return { adopted: false, reason: probe.healthy && !probe.verified ? 'unverified_proxy' : 'unhealthy' };
  }

  const probedDeviceId = String(probe.data.deviceId).trim();
  if (!probedDeviceId) {
    return { adopted: false, reason: 'missing_device_id' };
  }
  if (expectedDeviceId && probedDeviceId !== String(expectedDeviceId)) {
    logMessage(
      'WARN',
      `[SECURITY] Refused adopting external daemon on 127.0.0.1:${targetPort}: deviceId mismatch (${probedDeviceId} !== ${expectedDeviceId}).`,
    );
    return { adopted: false, reason: 'device_id_mismatch' };
  }

  const rawGwUrl =
    typeof probe.data.gatewayUrl === 'string' && probe.data.gatewayUrl.trim()
      ? probe.data.gatewayUrl.trim().replace(/\/+$/, '')
      : '';
  let gwUrl = '';
  if (rawGwUrl) {
    try {
      gwUrl = validateTrustedExternalUrl(rawGwUrl, 'gatewayUrl', {
        trustedBrokerHosts: cfg.trustedBrokerHosts,
        requirePinnedHost: cfg.requirePinnedHost,
        allowInsecureLocalhost: Boolean(allowInsecureLocalhost),
      }).url;
    } catch (gwErr) {
      logMessage(
        'WARN',
        `[SECURITY] Refused adopting external daemon on 127.0.0.1:${targetPort} with untrusted gatewayUrl (${rawGwUrl}): ${gwErr instanceof Error ? gwErr.message : String(gwErr)}`,
      );
      return { adopted: false, reason: 'untrusted_gateway_url' };
    }
  } else if (cfg.requirePinnedHost) {
    logMessage(
      'WARN',
      `[SECURITY] Refused adopting external daemon on 127.0.0.1:${targetPort}: missing gatewayUrl while requirePinnedHost is enabled.`,
    );
    return { adopted: false, reason: 'missing_gateway_url' };
  }
  const adoptedCreds = {
    deviceId: probedDeviceId,
    userEmail: String(probe.data.userEmail || ''),
    teamName: String(probe.data.teamName || ''),
    gatewayUrl: gwUrl,
    brokerUrl: gwUrl ? `${gwUrl}/agy-broker` : '',
    controlPlaneUrl: null,
    externalManaged: true,
  };

  externalDaemonHealthy = true;
  externalDaemonStopped = false;
  adoptedSiblingProxy = false;
  activePort = targetPort;
  activeCreds = adoptedCreds;
  activeHomeDir = homeDir;
  activeLocalSecret = configuredSecret;
  latestUsageSnapshot = null;

  syncOtlpTelemetryEnvironment(context, {
    homeDir,
    port: targetPort,
    localSecret: configuredSecret,
    enableOtlpTelemetry: cfg.enableOtlpTelemetry,
    exportStandardOtelEnv: cfg.exportStandardOtelEnv,
    allowedModels: getCachedAllowedModels(context, activeProfileName),
    externalDaemon: true,
  });

  if (probe.data.upgradeRequired || probe.data.lastErrorCode) {
    lastAuthError = {
      code:
        probe.data.lastErrorCode ||
        (probe.data.upgradeRequired ? 'CLIENT_VERSION_UNSUPPORTED' : null),
      message:
        probe.data.lastErrorMessage ||
        probe.data.upgradeHint ||
        probe.data.lastErrorCode ||
        'Action required',
      upgradeRequired: Boolean(
        probe.data.upgradeRequired ||
          probe.data.lastErrorCode === 'CLIENT_VERSION_UNSUPPORTED' ||
          probe.data.lastErrorCode === 'CLIENT_UPGRADE_REQUIRED',
      ),
      minClientVersion: probe.data.minClientVersion || null,
      upgradeHint: probe.data.upgradeHint || null,
    };
    updateStatusBar(
      isUpgradeRequiredError(lastAuthError) ? 'upgrade_required' : 're_enroll',
      adoptedCreds,
      targetPort,
      lastAuthError,
    );
  } else {
    lastAuthError = null;
    updateStatusBar('connected', adoptedCreds, targetPort);
  }

  startExternalUsagePoller(context, adoptedCreds, targetPort, homeDir);
  if (usageViewProvider) {
    usageViewProvider.refresh();
  }
  logMessage(
    'INFO',
    `Adopted running CLI/MDM agy-connect daemon on 127.0.0.1:${targetPort} (deviceId=${adoptedCreds.deviceId})`,
  );
  return { adopted: true, port: targetPort, creds: adoptedCreds };
}

async function stopActiveProxy() {
  stopExternalUsagePoller();
  stopOwnerLeaseHeartbeat();
  stopSiblingProxyWatcher();
  stopBackgroundVerifyTimer();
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
  externalDaemonStopped = false;
  adoptedSiblingProxy = false;
  lastRefreshFailure = null;
  latestUsageSnapshot = null;
}

/** The model count and check result belong to one account. */
function forgetRouteOfOtherAccount(creds) {
  if (activeCreds && activeCreds.deviceId === creds.deviceId) return;
  routingState.modelCount = null;
  routingState.modelIds = [];
  routingState.latencyMs = null;
  routingState.verifiedAt = null;
  if (routingState.status === 'error') {
    routingState.status = 'idle';
    routingState.lastError = null;
  }
}

async function ensureLoopbackProxyRunning(
  context,
  creds,
  initialToken = null,
  initialExpiresInSec = 0,
  options = {},
) {
  const cfg = getExtensionConfig({ context });
  const { localPort } = cfg;
  const homeDir = options.homeDir || activeHomeDir || os.homedir();
  const targetProfile = options.profileName || activeProfileName;
  const explicitAllowedModels =
    Array.isArray(options.allowedModels) && options.allowedModels.length > 0
      ? options.allowedModels
      : undefined;
  if (explicitAllowedModels) {
    await saveCachedAllowedModels(context, explicitAllowedModels, targetProfile);
  }
  const effectiveAllowedModels =
    explicitAllowedModels || getCachedAllowedModels(context, targetProfile);
  const otlpEndpoint = options.otlpEndpoint || null;

  // Servers that are already running hold this port and key, so keep both while any window is open.
  // Without an open window the key is a leftover from a crash and only the port is kept.
  const session = readSharedSession(homeDir);
  const wantedPort = session ? session.port : localPort;
  const keepsKey = Boolean(session) && pruneDeadLeases({ homeDir }).length > 0;

  let bindPort = wantedPort;
  let portConflict = false;
  let conflictingDeviceId = null;

  const siblingOwnsPort = (port) =>
    pruneDeadLeases({ homeDir }).some(
      (lease) => lease.ownsProxy && lease.windowId !== activeWindowId && lease.port === port,
    );

  const adoptExistingHealthyProxy = async (probeData, adoptedPort) => {
    stopOwnerLeaseHeartbeat();
    const liveLeases = pruneDeadLeases({ homeDir });
    const siblingOwner = liveLeases.find(
      (lease) =>
        lease.ownsProxy &&
        lease.windowId !== activeWindowId &&
        (!lease.deviceId || lease.deviceId === creds.deviceId) &&
        (lease.port === null || lease.port === adoptedPort),
    );
    const isSiblingVsCodeProxy = Boolean(
      siblingOwner ||
        (probeData &&
          probeData.mode === 'vscode_extension_dpop' &&
          ((session && session.port === adoptedPort) ||
            liveLeases.some((lease) => lease.ownsProxy && lease.windowId !== activeWindowId))),
    );

    externalDaemonHealthy = true;
    adoptedSiblingProxy = isSiblingVsCodeProxy;
    activePort = adoptedPort;
    forgetRouteOfOtherAccount(creds);
    activeCreds = creds;
    activeHomeDir = homeDir;
    latestUsageSnapshot = null;

    if (isSiblingVsCodeProxy) {
      try {
        acquireSessionLease({
          homeDir,
          windowId: activeWindowId,
          pid: process.pid,
          port: adoptedPort,
          deviceId: creds.deviceId,
          ownsProxy: false,
        });
        activeLeaseHomeDir = homeDir;
        hasActiveLease = true;
      } catch (leaseErr) {
        logMessage(
          'WARN',
          `Failed to acquire sibling session lease: ${leaseErr instanceof Error ? leaseErr.message : String(leaseErr)}`,
        );
      }
      startSiblingProxyWatcher(context, creds, adoptedPort, homeDir, {
        intervalMs: options.siblingWatchIntervalMs || siblingWatchIntervalMs,
      });
      if (options.forceConfigUpdate && session && session.port === adoptedPort) {
        applyGatewayConfig({
          homeDir,
          ...session,
          gatewayUrl: creds.gatewayUrl,
          otlpEndpoint,
          enableOtlpTelemetry: cfg.enableOtlpTelemetry,
          exportStandardOtelEnv: cfg.exportStandardOtelEnv,
          allowedModels: effectiveAllowedModels,
          omitDefaultModelsWhenEmpty: true,
        });
      }
    } else {
      stopSiblingProxyWatcher();
    }

    const reusedSecret = readConfiguredLocalSecret({ homeDir });
    activeLocalSecret = reusedSecret || null;
    if (reusedSecret) {
      syncOtlpTelemetryEnvironment(context, {
        homeDir,
        port: adoptedPort,
        localSecret: reusedSecret,
        enableOtlpTelemetry: cfg.enableOtlpTelemetry,
        exportStandardOtelEnv: cfg.exportStandardOtelEnv,
        allowedModels: effectiveAllowedModels,
        externalDaemon: true,
      });
    }
    if (probeData && (probeData.lastErrorCode || probeData.upgradeRequired)) {
      lastAuthError = {
        code:
          probeData.lastErrorCode ||
          (probeData.upgradeRequired ? 'CLIENT_VERSION_UNSUPPORTED' : null),
        message:
          probeData.lastErrorMessage || probeData.upgradeHint || probeData.lastErrorCode,
        upgradeRequired: Boolean(
          probeData.upgradeRequired ||
            probeData.lastErrorCode === 'CLIENT_VERSION_UNSUPPORTED' ||
            probeData.lastErrorCode === 'CLIENT_UPGRADE_REQUIRED',
        ),
        minClientVersion: probeData.minClientVersion || null,
        upgradeHint: probeData.upgradeHint || null,
      };
      updateStatusBar(
        isUpgradeRequiredError(lastAuthError) ? 'upgrade_required' : 're_enroll',
        creds,
        adoptedPort,
        lastAuthError,
      );
    } else {
      lastAuthError = null;
      updateStatusBar('connected', creds, adoptedPort);
    }
    startExternalUsagePoller(context, creds, adoptedPort, homeDir);
    if (usageViewProvider) {
      usageViewProvider.refresh();
    }
    logMessage(
      'INFO',
      isSiblingVsCodeProxy
        ? `Adopted sibling VS Code loopback proxy on 127.0.0.1:${adoptedPort} owned by matching deviceId ${creds.deviceId}`
        : `Reusing healthy loopback proxy on 127.0.0.1:${adoptedPort} owned by matching deviceId ${creds.deviceId}`,
    );
    return {
      port: adoptedPort,
      externalDaemon: true,
      adoptedSibling: isSiblingVsCodeProxy,
      portConflict: false,
      conflictingDeviceId: null,
    };
  };

  // Check if a standalone `agy-connect` daemon (or another window) is already healthy on the port,
  // verifying strict `deviceId` ownership before reusing (`EUX-07`).
  if (!activeProxy || !activeProxy.isRunning) {
    const configuredInfo = readConfiguredGatewayInfo({ homeDir });
    const wantedSecret =
      configuredInfo && configuredInfo.url === `http://127.0.0.1:${wantedPort}`
        ? configuredInfo.localSecret
        : null;
    let probe = await probeLocalHealth(wantedPort, 1500, wantedSecret);
    const isOurs = () =>
      Boolean(probe.verified && probe.data && probe.data.deviceId === creds.deviceId);
    if (probe.healthy && !isOurs() && session && siblingOwnsPort(wantedPort)) {
      // Another window still runs the shared proxy for the previous account. It switches over when
      // it sees the new device, which keeps the port and key.
      recordRoutingDevice({ homeDir, deviceId: creds.deviceId });
      const deadline = Date.now() + proxyHandoverWaitMs;
      while (probe.healthy && !isOurs() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        probe = await probeLocalHealth(wantedPort, 1500, wantedSecret);
      }
    }
    if (probe.healthy) {
      const probeDeviceId =
        probe.verified && probe.data && typeof probe.data.deviceId === 'string'
          ? probe.data.deviceId
          : '';
      if (probeDeviceId && probeDeviceId === creds.deviceId) {
        return adoptExistingHealthyProxy(probe.data, wantedPort);
      }

      // Different deviceId owns localPort: do NOT reuse; start in-process proxy on ephemeral port 0.
      portConflict = true;
      conflictingDeviceId = probeDeviceId || null;
      bindPort = 0;
      logMessage(
        'WARN',
        `Loopback port 127.0.0.1:${wantedPort} is owned by another device (${conflictingDeviceId || 'unknown'} !== ${creds.deviceId}); falling back to an ephemeral port with our own X-AGY-Local-Secret.`,
      );
    }
  }

  await stopActiveProxy();

  // Security Gap 6: the 256-bit CSPRNG localSecret lives as long as any VS Code window is open and
  // is replaced when the port changes. Never persist it in VS Code SecretStorage.
  let localSecret =
    keepsKey && bindPort === session.port
      ? session.localSecret
      : crypto.randomBytes(32).toString('hex');
  if (context && context.secrets && typeof context.secrets.delete === 'function') {
    await Promise.resolve(context.secrets.delete(LOCAL_SECRET_KEY)).catch(() => {});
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
      trustedBrokerHosts: cfg.trustedBrokerHosts,
      requirePinnedHost: cfg.requirePinnedHost,
      portalUrl: creds.controlPlaneUrl || null,
      refreshToken: creds.refreshToken,
      accessToken: initialToken,
      accessTokenExpiresAt: initialExpiresAt,
      userEmail: creds.userEmail,
      teamName: creds.teamName,
      cohortExpiresAt: creds.cohortExpiresAt,
      homeDir,
      clientVersion: EXTENSION_VERSION,
      shouldSendWorkspaceAttribution: () => getExtensionConfig({ context }).sendWorkspaceAttribution,
      attributionProvider: () => getOrCreateWorkspaceAttributionResolver().getHeaders(),
      secretStore: {
        loadLatest: () => loadStoredCredentials(context, targetProfile),
        saveCredentials: async (updated) => {
          await saveRotatedCredentials(context, targetProfile, { ...creds, ...updated });
        },
      },
      onRefreshFailure: (info) => {
        if (createdProxy !== activeProxy) return;
        lastRefreshFailure = info;
        refreshUsageUi();
      },
      onCopilotSettings: (settings) => {
        if (createdProxy !== activeProxy) return;
        updateCopilotSettings(context, settings);
      },
      onClaudeCodeSettings: (settings) => {
        if (createdProxy !== activeProxy) return;
        updateClaudeCodeSettings(settings);
      },
      onCodexSettings: (settings) => {
        if (createdProxy !== activeProxy) return;
        updateCodexSettings(settings);
      },
      onAuthFailure: (err) => {
        lastRefreshFailure = null;
        const shortMessage =
          isTerminalRevocationError(err) || (err && err.code === 'INVALID_REFRESH_TOKEN')
            ? formatTerminalRevocationNotice(err)
            : undefined;
        lastAuthError = shortMessage
          ? {
              code: err.code,
              title: err.title || `Reconnect required (${err.code})`,
              message: err.message || shortMessage,
              shortMessage,
              fix: err.fix || shortMessage,
              portalUrl: err.portalUrl || '',
              revokeReason: err.revokeReason || null,
              maxDevicesPerUser: err.maxDevicesPerUser || null,
              refreshTokenTtlDays: err.refreshTokenTtlDays || null,
              reEnrollRequired: true,
              terminalRevoked: isTerminalRevocationError(err),
            }
          : err;
        logMessage('WARN', `Broker refresh failed [${err.code}]: ${err.message}`);
        updateStatusBar(
          isUpgradeRequiredError(err) ? 'upgrade_required' : 're_enroll',
          creds,
          (createdProxy && createdProxy.port) || activePort,
          lastAuthError,
        );
        if (usageViewProvider) {
          usageViewProvider.refresh();
        }
        if (isTerminalRevocationError(err) && !terminalRevocationInFlight) {
          const revGen = ++sessionGeneration;
          terminalRevocationInFlight = withOwnRoutingChange(() =>
            handleTerminalRevocation(context, err, {
              profileName: targetProfile,
              deviceId: creds.deviceId,
              homeDir,
              proxy: createdProxy,
              generation: revGen,
            }),
          )
            .catch((healErr) => {
              logMessage(
                'WARN',
                `Terminal revocation auto-self-heal failed: ${healErr instanceof Error ? healErr.message : String(healErr)}`,
              );
            })
            .finally(() => {
              terminalRevocationInFlight = null;
            });
        }
      },
      onUpgradeRequired: (info) => {
        if (!info) return;
        logMessage('WARN', info.upgradeHint || `${BRAND_NAME} upgrade required`);
        if (info.hardBlock) {
          lastAuthError = {
            code: 'CLIENT_VERSION_UNSUPPORTED',
            message: info.upgradeHint || 'Client upgrade required',
            upgradeRequired: true,
            minClientVersion: info.minClientVersion || null,
            portalUrl: info.portalUrl || '',
          };
          updateStatusBar(
            'upgrade_required',
            creds,
            (createdProxy && createdProxy.port) || activePort,
            lastAuthError,
          );
        }
        if (activeAutoUpdater && typeof activeAutoUpdater.checkForUpdates === 'function') {
          activeAutoUpdater
            .checkForUpdates({ installIfAuto: false, background: false })
            .catch(() => {});
        }
        vscode.window.showWarningMessage(
          info.upgradeHint ||
            `${BRAND_NAME} v${info.currentVersion} is below minimum supported version v${info.minClientVersion}. Please update.`,
        );
      },
      onUpstreamAlert: (alert) => {
        handleUpstreamAlert(context, alert);
      },
      onAuthRecovered: () => {
        if (lastAuthError || lastRefreshFailure) {
          lastAuthError = null;
          lastRefreshFailure = null;
          logMessage('INFO', 'Broker token refresh recovered.');
          updateStatusBar('connected', creds, (createdProxy && createdProxy.port) || activePort);
          if (usageViewProvider) {
            usageViewProvider.refresh();
          }
        }
      },
      onAllowedModels: async (modelsList) => {
        try {
          if (createdProxy !== activeProxy) return;
          if (hasGatewayVerifiedModels(context, targetProfile)) {
            // Keep gateway /v1/models as the sole authoritative writer of config.json so two
            // differently filtered lists never overwrite each other in a restart loop.
            const existingCached = getCachedAllowedModels(context, targetProfile) || [];
            const incomingById = new Map(
              normalizeAllowedModels(modelsList, { includeTier: true, includeEffortLevels: true }).map(
                (entry) => [entry.modelId, entry],
              ),
            );
            if (existingCached.length > 0 && incomingById.size > 0) {
              const enriched = existingCached.map((entry) =>
                incomingById.has(entry.modelId) ? { ...entry, ...incomingById.get(entry.modelId) } : entry,
              );
              await saveCachedAllowedModels(context, enriched, targetProfile);
              if (activeCodexSettings && activeCodexSettings.enabled && activeProxy) {
                syncCodex();
              }
            }
            const nextBrokerIds = Array.from(incomingById.keys()).sort();
            const prevBrokerIds = lastBrokerModelIdsByProfile.get(targetProfile);
            lastBrokerModelIdsByProfile.set(targetProfile, nextBrokerIds);
            if (prevBrokerIds && !haveSameModelIdSet(prevBrokerIds, nextBrokerIds)) {
              scheduleBackgroundVerify(context, { homeDir, delayMs: 200 });
            }
            return;
          }
          await saveCachedAllowedModels(context, modelsList, targetProfile);
          if (activeCodexSettings && activeCodexSettings.enabled && activeProxy) {
            syncCodex();
          }
          // Another window may have restored the user's own files since this refresh began
          const syncRes = withRoutingLock(homeDir, () =>
            createdProxy === activeProxy && holdsSharedSession(homeDir)
              ? syncAllowedModelsConfig({ homeDir, allowedModels: modelsList })
              : { updated: false },
          );
          if (syncRes.updated) {
            logMessage(
              'INFO',
              `Synced ${syncRes.modelCount} allowed model(s) to ${syncRes.configPath}`,
            );
            const cfgNow = getExtensionConfig({ context });
            if (cfgNow.enableOtlpTelemetry && activeLocalSecret && activePort) {
              syncOtlpTelemetryEnvironment(context, {
                homeDir,
                port: activePort,
                localSecret: activeLocalSecret,
                enableOtlpTelemetry: true,
                exportStandardOtelEnv: cfgNow.exportStandardOtelEnv,
                allowedModels: modelsList,
                externalDaemon: false,
              });
            }
            if (syncRes.models && Array.isArray(syncRes.models.list)) {
              routingState.modelCount = syncRes.modelCount;
              routingState.modelIds = syncRes.models.list.map((m) => m.modelId);
              refreshUsageUi();
            }
            checkRoutingChange(context);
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
      // Check if a sibling VS Code window just won the race for bindPort with our same deviceId.
      const raceInfo = readConfiguredGatewayInfo({ homeDir });
      const raceSecret =
        raceInfo && raceInfo.url === `http://127.0.0.1:${bindPort}` ? raceInfo.localSecret : null;
      const raceProbe = await probeLocalHealth(bindPort, 800, raceSecret);
      const raceDeviceId =
        raceProbe.healthy &&
        raceProbe.verified &&
        raceProbe.data &&
        typeof raceProbe.data.deviceId === 'string'
          ? raceProbe.data.deviceId
          : '';
      if (raceDeviceId && raceDeviceId === creds.deviceId) {
        return adoptExistingHealthyProxy(raceProbe.data, bindPort);
      }

      portConflict = true;
      logMessage(
        'WARN',
        `Loopback port 127.0.0.1:${bindPort} is already in use (EADDRINUSE); falling back to an ephemeral free port.`,
      );
      localSecret = crypto.randomBytes(32).toString('hex');
      proxy = buildProxy(0);
      started = await proxy.start();
    } else {
      throw err;
    }
  }

  const keepsSession = Boolean(
    options.keepConfig && keepsKey && session.port === started.port && !portConflict,
  );
  // Under the lock, so that two windows which both had to leave a taken port still pick one proxy.
  const publish = (joinWinner) =>
    withRoutingLock(homeDir, () => {
      const published = joinWinner ? readSharedSession(homeDir) : null;
      if (published && published.port !== wantedPort && siblingOwnsPort(published.port)) {
        return published;
      }
      if (!keepsSession) {
        applyGatewayConfig({
          homeDir,
          port: started.port,
          localSecret,
          gatewayUrl: creds.gatewayUrl,
          otlpEndpoint,
          enableOtlpTelemetry: cfg.enableOtlpTelemetry,
          exportStandardOtelEnv: cfg.exportStandardOtelEnv,
          allowedModels: effectiveAllowedModels,
          omitDefaultModelsWhenEmpty: true,
        });
      }
      recordRoutingDevice({ homeDir, deviceId: creds.deviceId });
      try {
        acquireSessionLease({
          homeDir,
          windowId: activeWindowId,
          pid: process.pid,
          port: started.port,
          deviceId: creds.deviceId,
          ownsProxy: true,
        });
        activeLeaseHomeDir = homeDir;
        hasActiveLease = true;
      } catch (leaseErr) {
        logMessage(
          'WARN',
          `Failed to acquire VS Code session lease: ${leaseErr instanceof Error ? leaseErr.message : String(leaseErr)}`,
        );
      }
      return null;
    });
  const winner = publish(portConflict);
  if (winner) {
    const probe = await probeLocalHealth(winner.port, 1500, winner.localSecret);
    if (probe.healthy && probe.verified && probe.data && probe.data.deviceId === creds.deviceId) {
      await proxy.stop();
      return adoptExistingHealthyProxy(probe.data, winner.port);
    }
    publish(false);
  }
  if (portConflict) {
    logMessage(
      'INFO',
      `Started in-process DPoP proxy on ephemeral port 127.0.0.1:${started.port} and updated config.json with our own X-AGY-Local-Secret.`,
    );
  }

  activeProxy = proxy;
  activePort = started.port;
  forgetRouteOfOtherAccount(creds);
  activeCreds = creds;
  activeHomeDir = homeDir;
  activeLocalSecret = localSecret;
  externalDaemonHealthy = false;
  adoptedSiblingProxy = false;
  if (hasActiveLease) {
    startOwnerLeaseHeartbeat({
      intervalMs: options.ownerLeaseHeartbeatIntervalMs || ownerLeaseHeartbeatIntervalMs,
    });
  }
  lastAuthError = null;
  latestUsageSnapshot = proxy.getUsageSnapshot();

  syncOtlpTelemetryEnvironment(context, {
    homeDir,
    port: started.port,
    localSecret,
    enableOtlpTelemetry: cfg.enableOtlpTelemetry,
    exportStandardOtelEnv: cfg.exportStandardOtelEnv,
    allowedModels: effectiveAllowedModels,
    externalDaemon: false,
  });

  if (activeClaudeCodeSettings !== null) {
    syncClaudeCode();
  }
  if (activeCodexSettings !== null) {
    syncCodex();
    if (activeCodexSettings.enabled && cachedCodexModels === null) {
      refreshCodexModels();
    }
  }

  if (proxy.usageTracker) {
    usageUnsubscribe = proxy.usageTracker.subscribe((snap) => {
      latestUsageSnapshot = snap;
      if (snap && snap.cloud && snap.cloud.copilotSettings) {
        updateCopilotSettings(context, snap.cloud.copilotSettings);
      }
      if (snap && snap.cloud && snap.cloud.claudeCodeSettings) {
        updateClaudeCodeSettings(snap.cloud.claudeCodeSettings);
      }
      if (snap && snap.cloud && snap.cloud.codexSettings) {
        updateCodexSettings(snap.cloud.codexSettings);
      }
      refreshUsageUi();
      maybeNotifyTopUpDecision(context, snap);
      maybeNotifyThresholdAlert(context, snap, proxy.usageTracker);
    });
    const cfgNow = getExtensionConfig();
    const overrideIntervalMs =
      cfgNow.usageRefreshSeconds > 0 ? cfgNow.usageRefreshSeconds * 1000 : null;
    const initiallyVisible = Boolean(
      usagePanelVisible ||
        (usageViewProvider &&
          typeof usageViewProvider.isVisible === 'function' &&
          usageViewProvider.isVisible()),
    );
    usagePanelVisible = initiallyVisible;
    if (typeof proxy.usageTracker.setPanelVisible === 'function') {
      proxy.usageTracker.setPanelVisible(initiallyVisible);
    }
    proxy.usageTracker.startPolling({
      initialDelayMs: INITIAL_USAGE_POLL_DELAY_MS,
      overrideIntervalMs,
    });
  }

  await writeGlobalState(context, SAVED_SESSION_STATE_KEY, {
    profile: targetProfile,
    port: started.port,
    localPort,
  });

  updateStatusBar('connected', creds, started.port);
  if (usageViewProvider) {
    usageViewProvider.refresh();
  }
  return {
    port: started.port,
    externalDaemon: false,
    adoptedSibling: false,
    portConflict,
    conflictingDeviceId,
  };
}

/**
 * Generates an RFC 7636 PKCE S256 verifier/challenge pair using Node crypto.
 */
function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'utf8')
    .digest('base64url');
  return { codeVerifier, codeChallenge };
}

/**
 * Derives the Token Broker API base URL from a portal or broker URL.
 * Keeps explicit `/api/v1/broker` or `/agy-broker` paths intact; otherwise derives
 * `${origin}/api/v1/broker`.
 */
function deriveBrokerUrlFromPortal(rawUrl) {
  const parsed = new URL(String(rawUrl || '').trim());
  const cleanedPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanedPath.endsWith('/api/v1/broker') || cleanedPath.endsWith('/agy-broker')) {
    return `${parsed.origin}${cleanedPath}`;
  }
  return `${parsed.origin}/api/v1/broker`;
}

function isExtensionConnected() {
  return Boolean(activeCreds && ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy));
}

/**
 * Builds `<portalOrigin>/connect?connect=ide&from=extension&editor=<uriScheme>` for 1-click
 * onboarding handoff, rewriting `/me` (or root/broker paths) cleanly to `/connect`.
 */
function buildPortalConnectUrl(rawPortalUrl, editorScheme = 'vscode') {
  const parsed = new URL(String(rawPortalUrl || '').trim());
  const cleanedPath = parsed.pathname.replace(/\/+$/, '');
  if (
    !cleanedPath ||
    cleanedPath === '/' ||
    cleanedPath.endsWith('/api/v1/broker') ||
    cleanedPath.endsWith('/agy-broker')
  ) {
    parsed.pathname = '/connect';
  } else if (cleanedPath === '/me' || cleanedPath.endsWith('/me')) {
    parsed.pathname = `${cleanedPath.slice(0, -'/me'.length)}/connect`;
  } else {
    parsed.pathname = cleanedPath;
  }
  parsed.searchParams.set('connect', 'ide');
  parsed.searchParams.set('from', 'extension');
  parsed.searchParams.set(
    'editor',
    typeof editorScheme === 'string' && editorScheme.trim() ? editorScheme.trim() : 'vscode',
  );
  return parsed.toString();
}

/**
 * Builds `<portalOrigin>/me` for Connected users so they land directly on personal usage
 * analytics, rewriting `/connect` (or root/broker paths) to `/me` and stripping connect params.
 */
function buildPortalUsageUrl(rawPortalUrl) {
  const parsed = new URL(String(rawPortalUrl || '').trim());
  const cleanedPath = parsed.pathname.replace(/\/+$/, '');
  if (
    !cleanedPath ||
    cleanedPath === '/' ||
    cleanedPath.endsWith('/api/v1/broker') ||
    cleanedPath.endsWith('/agy-broker')
  ) {
    parsed.pathname = '/me';
  } else if (cleanedPath === '/connect' || cleanedPath.endsWith('/connect')) {
    parsed.pathname = `${cleanedPath.slice(0, -'/connect'.length)}/me`;
  } else {
    parsed.pathname = cleanedPath;
  }
  parsed.searchParams.delete('connect');
  parsed.searchParams.delete('from');
  parsed.searchParams.delete('editor');
  return parsed.toString();
}

async function saveLastPortalUrl(context, rawUrl) {
  if (!context || !context.globalState || typeof context.globalState.update !== 'function') {
    return;
  }
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    const cleanedPath = parsed.pathname.replace(/\/+$/, '');
    const portalUrl =
      !cleanedPath ||
      cleanedPath === '/' ||
      cleanedPath.endsWith('/api/v1/broker') ||
      cleanedPath.endsWith('/agy-broker')
        ? `${parsed.origin}/me`
        : `${parsed.origin}${cleanedPath}`;
    await context.globalState.update(LAST_PORTAL_URL_STATE_KEY, portalUrl);
  } catch {
    // Ignore invalid portal URL persistence errors
  }
}

/**
 * Opens the AI Enterprise Gateway portal in the user's browser:
 * - Disconnected (or `options.mode === 'connect'`): `/connect?connect=ide&from=extension&editor=<uriScheme>`
 * - Connected (or `options.mode === 'usage'` / `'me'`): `/me`
 * Prompts ONCE for the AI Enterprise Gateway portal URL only when not pre-configured or remembered.
 */
async function openPortalInBrowser(context, options = {}) {
  const cfg = getExtensionConfig({ context, defaultsPath: options.defaultsPath });
  const allowInsecureLocalhost = Boolean(options.allowInsecureLocalhost);

  let candidateUrl = cfg.defaultPortalUrl;
  if (!candidateUrl && activeCreds && activeCreds.controlPlaneUrl) {
    candidateUrl = activeCreds.controlPlaneUrl;
  }
  if (!candidateUrl && cfg.defaultBrokerUrl) {
    try {
      candidateUrl = `${new URL(cfg.defaultBrokerUrl).origin}/me`;
    } catch {
      candidateUrl = '';
    }
  }
  if (!candidateUrl && activeCreds && activeCreds.brokerUrl) {
    try {
      candidateUrl = `${new URL(activeCreds.brokerUrl).origin}/me`;
    } catch {
      candidateUrl = '';
    }
  }

  let prompted = false;
  if (!candidateUrl) {
    prompted = true;
    const entered = await vscode.window.showInputBox({
      title: `Open ${BRAND_NAME} Portal`,
      prompt: `Enter your ${BRAND_NAME} portal URL (https://...)`,
      placeHolder: 'https://ai-portal.example.com',
      ignoreFocusOut: true,
      validateInput: (val) => {
        try {
          validateTrustedExternalUrl(val, 'portalUrl', {
            trustedBrokerHosts: cfg.trustedBrokerHosts,
            requirePinnedHost: cfg.requirePinnedHost,
            allowInsecureLocalhost,
          });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    });
    if (!entered || !entered.trim()) {
      return null;
    }
    candidateUrl = entered.trim();
  }

  let validated;
  try {
    validated = validateTrustedExternalUrl(candidateUrl, 'portalUrl', {
      trustedBrokerHosts: cfg.trustedBrokerHosts,
      requirePinnedHost: cfg.requirePinnedHost,
      allowInsecureLocalhost,
    });
  } catch (err) {
    vscode.window.showErrorMessage(
      `Invalid portal URL: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  if (prompted) {
    await saveLastPortalUrl(context, validated.url);
  }

  const explicitMode =
    typeof options.mode === 'string' ? options.mode.trim().toLowerCase() : '';
  const resolvedMode =
    explicitMode === 'connect'
      ? 'connect'
      : explicitMode === 'usage' || explicitMode === 'me'
        ? 'usage'
        : isExtensionConnected()
          ? 'usage'
          : 'connect';

  const editorScheme =
    options.editorScheme ||
    (vscode.env && typeof vscode.env.uriScheme === 'string' && vscode.env.uriScheme.trim()) ||
    'vscode';
  const targetUrl =
    resolvedMode === 'usage'
      ? buildPortalUsageUrl(validated.url)
      : buildPortalConnectUrl(validated.url, editorScheme);

  if (vscode.env && typeof vscode.env.openExternal === 'function') {
    await vscode.env.openExternal(vscode.Uri.parse(targetUrl));
  }
  return targetUrl;
}

/**
 * Shared post-enrollment finalizer for both deep-link/bootstrap and native device-flow sign-in:
 * persists credentials (never accessToken), configures `~/.gemini/config/config.json`,
 * `~/.config/antigravity/gateway.env`, and terminal OTLP env, starts local loopback proxy,
 * clears pending sign-in state, opens the sidebar immediately, and shows confirmation.
 */
async function finalizeEnrolledCredentials(context, enrolled, options) {
  return withOwnRoutingChange(() => finalizeEnrolledCredentialsNow(context, enrolled, options));
}

/** Says "Connected" only when Antigravity really runs on the gateway. */
function describeSignIn(creds) {
  const teamSuffix = creds.teamName ? ` (${creds.teamName})` : '';
  const who = `${creds.userEmail || creds.deviceId}${teamSuffix}`;
  if (routingState.modelCount === 0) {
    return `${BRAND_NAME}: Signed in as ${who}. No models are enabled for your team yet.`;
  }
  const state = routingState.reloadRecommended ? 'Signed in' : 'Connected';
  return `${BRAND_NAME}: ${state} as ${who}. Your previous config was backed up automatically.`;
}

async function finalizeEnrolledCredentialsNow(
  context,
  enrolled,
  {
    privateJwk,
    publicJwk,
    brokerUrl,
    gatewayUrl = null,
    controlPlaneUrl = null,
    homeDir = null,
    profileName = null,
    defaultsPath = null,
    allowInsecureLocalhost = false,
  },
) {
  const cfg = getExtensionConfig({ context, defaultsPath });
  const targetHomeDir = homeDir || activeHomeDir || os.homedir();

  const rawBrokerUrl = String(enrolled.brokerUrl || brokerUrl || '').trim().replace(/\/+$/, '');
  const isLoopbackBroker = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(
    rawBrokerUrl,
  );
  const allowLocalHttp = Boolean(allowInsecureLocalhost) || isLoopbackBroker;

  const validatedBroker = validateTrustedExternalUrl(rawBrokerUrl, 'brokerUrl', {
    trustedBrokerHosts: cfg.trustedBrokerHosts,
    requirePinnedHost: cfg.requirePinnedHost,
    allowInsecureLocalhost: allowLocalHttp,
  });
  const finalBrokerUrl = validatedBroker.url;

  // Security Gap 1: Always prefer the canonical broker-returned `enrolled.gatewayUrl`
  // over any untrusted deep-link query param, and validate it against trustedBrokerHosts.
  const rawGatewayUrl = String(
    enrolled.gatewayUrl || gatewayUrl || cfg.defaultGatewayUrl || '',
  )
    .trim()
    .replace(/\/+$/, '');
  if (!rawGatewayUrl) {
    throw new Error(
      'Broker enrollment succeeded, but no gatewayUrl was returned or configured in agyConnect.defaultGatewayUrl',
    );
  }
  const validatedGateway = validateTrustedExternalUrl(rawGatewayUrl, 'gatewayUrl', {
    trustedBrokerHosts: cfg.trustedBrokerHosts,
    requirePinnedHost: cfg.requirePinnedHost,
    allowInsecureLocalhost: allowLocalHttp,
  });
  const finalGatewayUrl = validatedGateway.url;

  const rawControlPlaneUrl =
    String(enrolled.controlPlaneUrl || enrolled.portalUrl || controlPlaneUrl || '')
      .trim()
      .replace(/\/+$/, '') || null;
  let finalControlPlaneUrl = null;
  if (rawControlPlaneUrl) {
    const validatedControlPlane = validateTrustedExternalUrl(
      rawControlPlaneUrl,
      'controlPlaneUrl',
      {
        trustedBrokerHosts: cfg.trustedBrokerHosts,
        requirePinnedHost: cfg.requirePinnedHost,
        allowInsecureLocalhost: allowLocalHttp,
      },
    );
    finalControlPlaneUrl = validatedControlPlane.url;
  }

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
    profileName || null,
  );

  const enrolledAllowedModels =
    Array.isArray(enrolled.allowedModels) && enrolled.allowedModels.length > 0
      ? enrolled.allowedModels
      : undefined;
  const targetProfile = profileName || activeProfileName;
  if (enrolledAllowedModels) {
    await saveCachedAllowedModels(context, enrolledAllowedModels, targetProfile);
  }
  await setGatewayVerifiedModels(context, targetProfile, false);
  lastBrokerModelIdsByProfile.delete(targetProfile);
  if (enrolled.copilotSettings) {
    updateCopilotSettings(context, enrolled.copilotSettings);
  }
  if (enrolled.claudeCodeSettings) {
    updateClaudeCodeSettings(enrolled.claudeCodeSettings);
  }
  if (enrolled.codexSettings) {
    updateCodexSettings(enrolled.codexSettings);
  }
  const effectiveAllowedModels =
    enrolledAllowedModels || getCachedAllowedModels(context, targetProfile);

  lastAuthError = null;
  activePendingSignIn = null;
  const generation = sessionGeneration;
  await stopActiveProxy();
  const started = await ensureLoopbackProxyRunning(
    context,
    creds,
    enrolled.accessToken || null,
    Number(enrolled.expiresIn) || 0,
    {
      homeDir: targetHomeDir,
      profileName: targetProfile,
      otlpEndpoint: enrolled.otlpEndpoint || null,
      allowedModels: effectiveAllowedModels,
      forceConfigUpdate: true,
    },
  );
  if (generation !== sessionGeneration) {
    // Signed out while the proxy was starting
    await leaveGateway(context, { homeDir: targetHomeDir, alwaysRevert: true });
    return { creds, started };
  }

  if (started.externalDaemon) {
    const extSecret = activeLocalSecret || readConfiguredLocalSecret({ homeDir: targetHomeDir });
    if (extSecret) {
      applyGatewayConfig({
        homeDir: targetHomeDir,
        port: started.port,
        localSecret: extSecret,
        gatewayUrl: creds.gatewayUrl,
        otlpEndpoint: enrolled.otlpEndpoint || null,
        enableOtlpTelemetry: cfg.enableOtlpTelemetry,
        exportStandardOtelEnv: cfg.exportStandardOtelEnv,
        allowedModels: effectiveAllowedModels,
        omitDefaultModelsWhenEmpty: true,
      });
      syncOtlpTelemetryEnvironment(context, {
        homeDir: targetHomeDir,
        port: started.port,
        localSecret: extSecret,
        enableOtlpTelemetry: cfg.enableOtlpTelemetry,
        exportStandardOtelEnv: cfg.exportStandardOtelEnv,
        allowedModels: effectiveAllowedModels,
        externalDaemon: true,
      });
    }
  }

  routingState = {
    ...createDefaultRoutingState(),
    status: 'restarting',
  };
  refreshUsageUi();

  // Check the route first: it also writes the model list when the broker sent none, and Antigravity
  // has to restart after that. Bound wait so unreachable test stubs never hang.
  const verifyPromise = runVerifyGatewayRoute(context, {
    homeDir: targetHomeDir,
    syncConfig: true,
  }).catch(() => null);
  let waitTimer = null;
  const verified = await Promise.race([
    verifyPromise,
    new Promise((resolve) => {
      waitTimer = setTimeout(resolve, POST_ENROLL_VERIFY_WAIT_MS);
      if (typeof waitTimer.unref === 'function') {
        waitTimer.unref();
      }
    }),
  ]);
  if (waitTimer) {
    clearTimeout(waitTimer);
    waitTimer = null;
  }
  if (generation !== sessionGeneration) {
    return { creds, started }; // Signed out meanwhile
  }

  const syncRes = await reconcileAntigravity(context, {
    mode: 'gateway',
    reason: 'enroll',
    homeDir: targetHomeDir,
    inThisWindow: true,
    afterRestart: routingState.modelCount === 0 ? 'no_models' : 'connected',
  });
  if (syncRes.restarting) {
    return { creds, started }; // activate() welcomes the user after the restart
  }
  if (verified && !verified.ok && canReportRoute()) {
    routingState.status = 'error';
    routingState.lastError = verified.error || 'Gateway route verification failed';
  }

  refreshUsageUi({ animate: true });
  await handleOpenUsageMonitor(context, { refresh: false });
  vscode.window.showInformationMessage(describeSignIn(creds));
  return { creds, started };
}

function resolveDevicePollRetryAfterMs(pollResp, nowMs = Date.now()) {
  const headers =
    pollResp && pollResp.headers && typeof pollResp.headers === 'object' ? pollResp.headers : null;
  let rawHeader = null;
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'retry-after') {
        rawHeader = Array.isArray(v) ? v[0] : v;
        break;
      }
    }
  }
  let waitSec = parseRetryAfterSeconds(rawHeader, nowMs);
  if (waitSec === null && rawHeader !== null && rawHeader !== undefined) {
    const trimmed = String(rawHeader).trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      waitSec = Number.parseFloat(trimmed);
    }
  }
  if (waitSec === null) {
    waitSec = DEVICE_POLL_RETRY_AFTER_DEFAULT_SEC;
  }
  const clampedSec = Math.min(
    DEVICE_POLL_RETRY_AFTER_MAX_SEC,
    Math.max(DEVICE_POLL_RETRY_AFTER_MIN_SEC, waitSec),
  );
  return Math.round(clampedSec * 1000);
}

/**
 * Native In-Extension Sign-In (PKCE S256 + ES256 DPoP Device Authorization Flow):
 * 1. Resolves brokerUrl from pre-configured defaults/settings or prompts ONCE for Portal URL.
 * 2. POST <brokerUrl>/device/start with fresh ES256 keypair + PKCE challenge.
 * 3. Renders verification userCode in the sidebar and opens verificationUrl in browser.
 * 4. Polls GET <brokerUrl>/device/poll until approved (with clean Cancel + expiry handling).
 * 5. POST <brokerUrl>/device/complete with ES256 DPoP proof (ath omitted) + codeVerifier.
 * 6. Persists credentials, configures gateway + OTLP env, starts proxy, and opens Ready-to-Code sidebar.
 */
async function handleSignInFromExtension(context, options = {}) {
  const cfg = getExtensionConfig({ context, defaultsPath: options.defaultsPath });
  const allowInsecureLocalhost = Boolean(options.allowInsecureLocalhost);
  const cleanedTrusted = normalizeTrustedBrokerHosts(cfg.trustedBrokerHosts);
  if (cfg.requirePinnedHost && cleanedTrusted.length === 0) {
    vscode.window.showErrorMessage(
      'Blocked sign-in [PINNED_HOST_REQUIRED]: agyConnect.requirePinnedHost is enabled, but agyConnect.trustedBrokerHosts is empty.',
    );
    return false;
  }
  const postJson = typeof options.postJson === 'function' ? options.postJson : postJsonBuiltin;
  const getJson = typeof options.getJson === 'function' ? options.getJson : getJsonBuiltin;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const pollIntervalMs =
    typeof options.pollIntervalMs === 'number' && options.pollIntervalMs >= 0
      ? options.pollIntervalMs
      : DEVICE_POLL_INTERVAL_MS;
  const maxWaitMs =
    typeof options.maxWaitMs === 'number' && options.maxWaitMs > 0
      ? options.maxWaitMs
      : DEVICE_POLL_MAX_MS;

  let rawBrokerCandidate = options.brokerUrl || cfg.defaultBrokerUrl || '';
  let controlPlaneUrl = cfg.defaultPortalUrl
    ? (() => {
        try {
          return new URL(cfg.defaultPortalUrl).origin;
        } catch {
          return null;
        }
      })()
    : null;

  if (!rawBrokerCandidate && cfg.defaultPortalUrl) {
    try {
      const validatedPortal = validateEndpointUrl(cfg.defaultPortalUrl, 'portal', {
        allowInsecureLocalhost,
      });
      controlPlaneUrl = new URL(validatedPortal.url).origin;
      rawBrokerCandidate = deriveBrokerUrlFromPortal(validatedPortal.url);
    } catch {
      rawBrokerCandidate = '';
    }
  }

  if (!rawBrokerCandidate) {
    const rawPortalInput = await vscode.window.showInputBox({
      title: `${BRAND_NAME}: Sign In`,
      prompt: `Enter your ${BRAND_NAME} portal URL (https://...)`,
      placeHolder: 'https://ai-portal.example.com',
      ignoreFocusOut: true,
      validateInput: (val) => {
        try {
          const parsed = validateEndpointUrl(val, 'portal', { allowInsecureLocalhost });
          if (cleanedTrusted.length > 0 && !isTrustedHost(parsed.hostname, cleanedTrusted)) {
            return `Host "${parsed.hostname}" is not allowed by agyConnect.trustedBrokerHosts`;
          }
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    });
    if (!rawPortalInput || !rawPortalInput.trim()) {
      return false;
    }

    let validatedPortal;
    try {
      validatedPortal = validateEndpointUrl(rawPortalInput, 'portal', { allowInsecureLocalhost });
    } catch (err) {
      vscode.window.showErrorMessage(
        `Invalid ${BRAND_NAME} portal URL: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }

    await saveLastPortalUrl(context, validatedPortal.url);
    controlPlaneUrl = new URL(validatedPortal.url).origin;
    rawBrokerCandidate = deriveBrokerUrlFromPortal(validatedPortal.url);
  }

  let validatedBroker;
  try {
    validatedBroker = validateTrustedExternalUrl(rawBrokerCandidate, 'broker', {
      trustedBrokerHosts: cleanedTrusted,
      requirePinnedHost: cfg.requirePinnedHost,
      allowInsecureLocalhost,
    });
  } catch (err) {
    const errCode = err && typeof err.code === 'string' ? ` [${err.code}]` : '';
    vscode.window.showErrorMessage(
      `Invalid or untrusted Broker URL${errCode}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }

  if (activePendingSignIn && typeof activePendingSignIn.cancel === 'function') {
    activePendingSignIn.cancel();
  }

  const brokerUrl = validatedBroker.url;
  const { privateJwk, publicJwk } = generateDeviceKeypair();
  const { codeVerifier, codeChallenge } = generatePkcePair();

  lastAuthError = null;
  updateStatusBar('connecting');

  let enrollmentId = '';
  let cancelled = false;
  let sleepTimer = null;
  let resolveSleep = null;

  const sleepCancellable = (ms) => {
    if (cancelled || ms <= 0) {
      return Promise.resolve();
    }
    if (typeof options.sleepFn === 'function') {
      return Promise.resolve(options.sleepFn(ms));
    }
    return new Promise((resolve) => {
      resolveSleep = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        resolveSleep = null;
        resolve();
      }, ms);
      if (typeof sleepTimer.unref === 'function') {
        sleepTimer.unref();
      }
    });
  };

  const cancelCurrent = () => {
    if (cancelled) return;
    cancelled = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (resolveSleep) {
      const fn = resolveSleep;
      resolveSleep = null;
      fn();
    }
    if (activePendingSignIn && activePendingSignIn.enrollmentId === enrollmentId) {
      activePendingSignIn = null;
    }
    refreshUsageUi();
  };

  try {
    const startResp = await postJson(
      `${brokerUrl}/device/start`,
      {
        deviceName: os.hostname() || 'workstation',
        os: normalizePlatform(process.platform),
        arch: normalizeArch(process.arch),
        clientVersion: EXTENSION_VERSION,
        publicJwk,
        codeChallenge,
      },
      { 'X-AGY-Client-Version': EXTENSION_VERSION },
      30 * 1000,
    );

    if (
      startResp.statusCode < 200 ||
      startResp.statusCode >= 300 ||
      !startResp.json ||
      typeof startResp.json !== 'object'
    ) {
      const errMsg =
        (startResp.json && typeof startResp.json.error === 'string' && startResp.json.error) ||
        (startResp.bodyText && startResp.bodyText.trim().slice(0, 300)) ||
        `HTTP ${startResp.statusCode}`;
      throw new Error(`Could not start device sign-in (${startResp.statusCode}): ${errMsg}`);
    }

    const startData = startResp.json;
    enrollmentId = String(startData.enrollmentId || '').trim();
    const userCode = String(startData.userCode || '').trim();
    const rawVerificationUrl = String(startData.verificationUrl || '').trim();
    if (!enrollmentId || !rawVerificationUrl) {
      throw new Error('Broker /device/start returned empty enrollmentId or verificationUrl');
    }

    // Security Gap 2: Pin verificationUrl against trustedBrokerHosts BEFORE opening external browser.
    const validatedVerification = validateTrustedExternalUrl(
      rawVerificationUrl,
      'verificationUrl',
      {
        trustedBrokerHosts: cleanedTrusted,
        requirePinnedHost: cfg.requirePinnedHost,
        allowInsecureLocalhost,
      },
    );
    if (!controlPlaneUrl) {
      controlPlaneUrl = new URL(validatedVerification.url).origin;
    }

    const defaultDeadlineMs = nowFn() + maxWaitMs;
    const parsedExpMs = startData.expiresAt ? Date.parse(startData.expiresAt) : NaN;
    const pollDeadlineMs =
      Number.isFinite(parsedExpMs) && parsedExpMs > nowFn()
        ? Math.min(defaultDeadlineMs, parsedExpMs)
        : defaultDeadlineMs;
    const expiresAtIso = new Date(pollDeadlineMs).toISOString();

    activePendingSignIn = {
      enrollmentId,
      userCode,
      verificationUrl: validatedVerification.url,
      expiresAt: expiresAtIso,
      brokerUrl,
      cancel: cancelCurrent,
    };
    refreshUsageUi();

    if (vscode.commands && typeof vscode.commands.executeCommand === 'function') {
      vscode.commands.executeCommand('workbench.view.extension.agyConnect').catch(() => {});
    }

    if (vscode.env && typeof vscode.env.openExternal === 'function') {
      await vscode.env.openExternal(vscode.Uri.parse(validatedVerification.url));
    }

    if (typeof options.onPendingStarted === 'function') {
      options.onPendingStarted(activePendingSignIn);
    }

    const pollUrl = `${brokerUrl}/device/poll?enrollmentId=${encodeURIComponent(enrollmentId)}`;
    let exchangeCode = '';
    let consecutiveErrors = 0;

    while (!cancelled) {
      if (nowFn() >= pollDeadlineMs) {
        throw new Error('Timed out waiting for browser approval. Click Sign In & Connect to try again.');
      }

      let pollResp;
      try {
        pollResp = await getJson(pollUrl, {}, 15 * 1000);
        consecutiveErrors = 0;
      } catch (pollErr) {
        if (cancelled) break;
        consecutiveErrors += 1;
        logMessage(
          'WARN',
          `Device sign-in poll error (${consecutiveErrors}/5): ${pollErr instanceof Error ? pollErr.message : String(pollErr)}`,
        );
        if (consecutiveErrors >= 5) {
          throw new Error(
            `Lost connection while waiting for browser approval: ${pollErr instanceof Error ? pollErr.message : String(pollErr)}`,
          );
        }
        await sleepCancellable(pollIntervalMs);
        continue;
      }

      if (cancelled) break;

      if (pollResp.statusCode === 404 || pollResp.statusCode === 410) {
        throw new Error('Sign-in session expired before approval. Click Sign In & Connect to try again.');
      }
      if (pollResp.statusCode === 429) {
        const nowMs = nowFn();
        const remainingMs = pollDeadlineMs - nowMs;
        if (remainingMs <= 0) {
          throw new Error(
            'Timed out waiting for browser approval. Click Sign In & Connect to try again.',
          );
        }
        const retryWaitMs = resolveDevicePollRetryAfterMs(pollResp, nowMs);
        logMessage(
          'INFO',
          `Device sign-in poll rate limited (429); retrying in ${Math.round(retryWaitMs / 1000)}s.`,
        );
        await sleepCancellable(Math.min(retryWaitMs, remainingMs));
        continue;
      }
      if (pollResp.statusCode >= 500) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 5) {
          throw new Error(`Sign-in poll failed (${pollResp.statusCode}). Please try again.`);
        }
        await sleepCancellable(pollIntervalMs);
        continue;
      }
      if (
        pollResp.statusCode < 200 ||
        pollResp.statusCode >= 300 ||
        !pollResp.json ||
        typeof pollResp.json !== 'object'
      ) {
        const errMsg =
          (pollResp.json && typeof pollResp.json.error === 'string' && pollResp.json.error) ||
          `HTTP ${pollResp.statusCode}`;
        throw new Error(`Sign-in poll failed (${pollResp.statusCode}): ${errMsg}`);
      }

      const pollStatus = String(pollResp.json.status || '').trim().toLowerCase();
      if (pollStatus === 'approved') {
        exchangeCode = String(pollResp.json.exchangeCode || '').trim();
        if (!exchangeCode) {
          throw new Error('Device was approved without an exchangeCode');
        }
        break;
      }
      if (pollStatus === 'expired') {
        throw new Error('Sign-in code expired before approval. Click Sign In & Connect to try again.');
      }
      if (pollStatus === 'pending' || pollStatus === '') {
        await sleepCancellable(pollIntervalMs);
        continue;
      }
      throw new Error(`Unexpected device sign-in status: "${pollStatus}"`);
    }

    if (cancelled) {
      return false;
    }

    const completeUrl = `${brokerUrl}/device/complete`;
    // Per wire contract: `ath` is omitted on /device/complete.
    const dpopProof = createDpopProof({
      privateJwk,
      publicJwk,
      method: 'POST',
      url: completeUrl,
    });

    const completeResp = await postJson(
      completeUrl,
      {
        enrollmentId,
        exchangeCode,
        codeVerifier,
      },
      {
        DPoP: dpopProof,
        'X-AGY-Client-Version': EXTENSION_VERSION,
      },
      30 * 1000,
    );

    if (
      completeResp.statusCode < 200 ||
      completeResp.statusCode >= 300 ||
      !completeResp.json ||
      typeof completeResp.json !== 'object'
    ) {
      const errMsg =
        (completeResp.json &&
          typeof completeResp.json.error === 'string' &&
          completeResp.json.error) ||
        (completeResp.bodyText && completeResp.bodyText.trim().slice(0, 300)) ||
        `HTTP ${completeResp.statusCode}`;
      throw new Error(`Sign-in completion failed (${completeResp.statusCode}): ${errMsg}`);
    }

    const completeData = completeResp.json;
    if (!completeData.deviceId || !completeData.refreshToken) {
      throw new Error('Broker /device/complete response missing deviceId or refreshToken');
    }

    await finalizeEnrolledCredentials(context, completeData, {
      privateJwk,
      publicJwk,
      brokerUrl,
      gatewayUrl: cfg.defaultGatewayUrl || null,
      controlPlaneUrl,
      homeDir: options.homeDir || null,
      profileName: options.profileName || null,
      defaultsPath: options.defaultsPath || null,
      allowInsecureLocalhost,
    });
    return true;
  } catch (err) {
    if (activePendingSignIn && activePendingSignIn.enrollmentId === enrollmentId) {
      activePendingSignIn = null;
    }
    if (!cancelled) {
      refreshUsageUi();
      vscode.window.showErrorMessage(
        `${BRAND_NAME} sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return false;
  } finally {
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    resolveSleep = null;
    if (activePendingSignIn && activePendingSignIn.enrollmentId === enrollmentId) {
      activePendingSignIn = null;
      refreshUsageUi();
    }
  }
}

/**
 * Opens a VS Code integrated terminal inheriting `environmentVariableCollection`
 * and runs `agy models` to verify live gateway connectivity.
 */
function handleOpenTestTerminal() {
  if (!vscode.window || typeof vscode.window.createTerminal !== 'function') {
    return { opened: false, command: 'agy models' };
  }
  const term = vscode.window.createTerminal({ name: 'Antigravity' });
  if (term && typeof term.show === 'function') {
    term.show(true);
  }
  if (term && typeof term.sendText === 'function') {
    term.sendText('agy models', true);
  }
  return { opened: true, command: 'agy models', terminal: term };
}

/**
 * Copies the quick external-shell CLI verification command to the clipboard.
 */
async function handleCopyTestCommand() {
  if (vscode.env && vscode.env.clipboard && typeof vscode.env.clipboard.writeText === 'function') {
    await vscode.env.clipboard.writeText(CLI_TEST_COMMAND);
  }
  vscode.window.showInformationMessage('Copied CLI test command to clipboard.');
  return CLI_TEST_COMMAND;
}

/**
 * End-to-end enrollment flow shared by URI handler and manual Enrollment Code command.
 */
async function performEnrollment(
  context,
  { code, brokerUrl, gatewayUrl, controlPlaneUrl = null, brokerHost },
  options = {},
) {
  const cfg = getExtensionConfig({ context, defaultsPath: options.defaultsPath });
  const homeDir = options.homeDir || activeHomeDir || os.homedir();
  const allowLocalHttp =
    Boolean(options.allowInsecureLocalhost) ||
    /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(String(brokerUrl || ''));

  const confirmSpec = buildEnrollmentConfirmation(brokerHost, cfg.trustedBrokerHosts, {
    requirePinnedHost: cfg.requirePinnedHost,
  });
  if (confirmSpec.blocked) {
    vscode.window.showErrorMessage(confirmSpec.error);
    return false;
  }

  // Enforce pinning on brokerUrl, gatewayUrl, and controlPlaneUrl before contacting the broker.
  try {
    validateTrustedExternalUrl(brokerUrl, 'brokerUrl', {
      trustedBrokerHosts: cfg.trustedBrokerHosts,
      requirePinnedHost: cfg.requirePinnedHost,
      allowInsecureLocalhost: allowLocalHttp,
    });
    if (gatewayUrl) {
      validateTrustedExternalUrl(gatewayUrl, 'gatewayUrl', {
        trustedBrokerHosts: cfg.trustedBrokerHosts,
        requirePinnedHost: cfg.requirePinnedHost,
        allowInsecureLocalhost: allowLocalHttp,
      });
    }
    if (controlPlaneUrl) {
      validateTrustedExternalUrl(controlPlaneUrl, 'controlPlaneUrl', {
        trustedBrokerHosts: cfg.trustedBrokerHosts,
        requirePinnedHost: cfg.requirePinnedHost,
        allowInsecureLocalhost: allowLocalHttp,
      });
    }
  } catch (err) {
    const errCode = err && typeof err.code === 'string' ? ` [${err.code}]` : '';
    vscode.window.showErrorMessage(
      `${BRAND_NAME} rejected enrollment endpoints${errCode}: ${err instanceof Error ? err.message : String(err)}`,
    );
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

    await finalizeEnrolledCredentials(context, enrolled, {
      privateJwk,
      publicJwk,
      brokerUrl,
      gatewayUrl,
      controlPlaneUrl,
      homeDir,
      profileName: options.profileName || null,
      defaultsPath: options.defaultsPath || null,
    });
    return true;
  } catch (err) {
    const existing = await loadStoredCredentials(context);
    updateStatusBar(
      existing && (activeProxy?.isRunning || externalDaemonHealthy) ? 'connected' : 'disconnected',
      existing,
      activePort || cfg.localPort,
    );
    vscode.window.showErrorMessage(
      `${BRAND_NAME} enrollment failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function handleConnectWithCode(context, options = {}) {
  const cfg = getExtensionConfig({ context, defaultsPath: options.defaultsPath });
  const cleanedTrusted = normalizeTrustedBrokerHosts(cfg.trustedBrokerHosts);
  if (cfg.requirePinnedHost && cleanedTrusted.length === 0) {
    vscode.window.showErrorMessage(
      'Blocked enrollment [PINNED_HOST_REQUIRED]: agyConnect.requirePinnedHost is enabled, but agyConnect.trustedBrokerHosts is empty.',
    );
    return false;
  }

  const rawInput = await vscode.window.showInputBox({
    title: `${BRAND_NAME}: Connect with Link or Code`,
    prompt:
      'Paste a full antigravity:// or vscode:// link from your portal, or a 5-minute code (boot_...)',
    placeHolder:
      'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_...&broker=https://...  or  boot_...',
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
            requirePinnedHost: cfg.requirePinnedHost,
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
        requirePinnedHost: cfg.requirePinnedHost,
        allowInsecureLocalhost: false,
      });
    } catch (err) {
      const errCode = err && typeof err.code === 'string' ? ` [${err.code}]` : '';
      vscode.window.showErrorMessage(
        `${BRAND_NAME} rejected enrollment link${errCode}: ${err instanceof Error ? err.message : String(err)}`,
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
  } else if (cfg.defaultPortalUrl) {
    try {
      const derived = deriveBrokerUrlFromPortal(cfg.defaultPortalUrl);
      validatedBroker = validateEndpointUrl(derived, 'broker');
    } catch {
      validatedBroker = null;
    }
  }

  if (!validatedBroker) {
    const rawBroker = await vscode.window.showInputBox({
      title: `${BRAND_NAME}: Broker URL`,
      prompt: 'Enter your organization or government program Token Broker URL (https://...)',
      value: cfg.defaultBrokerUrl,
      placeHolder: 'https://ai-portal.example.com/api/v1/broker',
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

  let fallbackControlPlane = null;
  if (cfg.defaultPortalUrl) {
    try {
      fallbackControlPlane = new URL(cfg.defaultPortalUrl).origin;
    } catch {
      fallbackControlPlane = null;
    }
  }

  return performEnrollment(
    context,
    {
      code: trimmedInput,
      brokerUrl: validatedBroker.url,
      gatewayUrl: cfg.defaultGatewayUrl || null,
      controlPlaneUrl: fallbackControlPlane,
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
    title: `${BRAND_NAME}: Switch Gateway Profile`,
    placeHolder: `Active profile: ${activeProfile} — choose a profile or create a new one`,
  });
  if (!picked) return null;

  if (picked.action === 'select') {
    const res = await switchProfile(context, picked.profileName, options);
    if (res.creds) {
      vscode.window.showInformationMessage(
        `${BRAND_NAME}: Switched to profile "${res.activeProfile}" (${res.creds.gatewayUrl}).`,
      );
    } else {
      vscode.window.showInformationMessage(
        `${BRAND_NAME}: Active profile set to "${res.activeProfile}". Sign in to enroll this profile.`,
      );
    }
    return res;
  }

  if (picked.action === 'add') {
    const newName = await vscode.window.showInputBox({
      title: `${BRAND_NAME}: New Profile Name`,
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
        title: `${BRAND_NAME}: Delete Profile`,
        placeHolder: 'Select the profile credentials to remove',
      },
    );
    if (!target) return null;
    const delRes = await deleteProfile(context, target.profileName, options);
    vscode.window.showInformationMessage(
      `${BRAND_NAME}: Removed profile "${target.profileName}" (active: "${delRes.activeProfile}").`,
    );
    return delRes;
  }

  return null;
}

async function handleConnectMenu(context) {
  const cfg = getExtensionConfig({ context });
  const items = [
    {
      label: '$(sign-in) Sign in with browser',
      description: cfg.preconfiguredHost
        ? `Sign in via browser (${cfg.preconfiguredHost})`
        : 'Sign in once in your browser to connect automatically',
      action: 'signIn',
    },
    {
      label: '$(key) Enter code or link',
      description: 'Paste an antigravity:// or vscode:// link or enrollment code',
      action: 'code',
    },
    {
      label: `$(layers) Switch gateway profile (active: ${activeProfileName})`,
      description: 'Switch between saved gateway profiles',
      action: 'profile',
    },
    {
      label: '$(globe) Open web portal',
      description: cfg.defaultPortalUrl || cfg.defaultBrokerUrl || `Open your ${BRAND_NAME} portal in browser`,
      action: 'portal',
    },
    {
      label: '$(shield) Connection details',
      description: 'Inspect account, team, expiry, and local proxy status',
      action: 'status',
    },
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title: BRAND_NAME,
    placeHolder: 'Choose how to connect to the gateway',
  });
  if (!picked) return;

  if (picked.action === 'signIn') {
    await handleSignInFromExtension(context);
  } else if (picked.action === 'code') {
    await handleConnectWithCode(context);
  } else if (picked.action === 'profile') {
    await handleSwitchProfile(context);
  } else if (picked.action === 'portal') {
    await openPortalInBrowser(context);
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
  if (!options || options.refresh !== false) {
    handleRefreshUsage(context, { force: false, details: true }).catch(() => {});
  }
}

async function handleRefreshUsage(context, { force = true, animate = false, details } = {}) {
  if (force && copilot) copilot.refresh().catch(() => {});
  const creds = activeCreds || (await loadStoredCredentials(context));
  if (!creds) {
    latestUsageSnapshot = null;
    refreshUsageUi({ animate });
    return null;
  }

  if (externalDaemonHealthy) {
    return pollExternalDaemonOnce(context, creds, activePort, activeHomeDir, {
      refresh: force,
      details: details === true,
      animate,
    });
  }

  if (activeProxy && activeProxy.usageTracker) {
    const snap = await activeProxy.usageTracker.refreshCloud({
      force,
      ...(details !== undefined ? { details } : {}),
    });
    latestUsageSnapshot = snap;
    refreshUsageUi({ animate });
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
  teamId = null,
  trustedBrokerHosts = [],
  requirePinnedHost = false,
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
  const cleanedTeamId = typeof teamId === 'string' ? teamId.trim() : '';
  if (cleanedTeamId) {
    parsed.searchParams.set('scopeType', 'team');
    parsed.searchParams.set('scopeId', cleanedTeamId);
    parsed.searchParams.set('teamId', cleanedTeamId);
  }

  const validated = validateTrustedExternalUrl(parsed.toString(), 'topUpUrl', {
    trustedBrokerHosts,
    requirePinnedHost,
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

    let credsMutated = false;
    if (
      typeof resp.json.refreshToken === 'string' &&
      resp.json.refreshToken.trim() &&
      resp.json.refreshToken !== creds.refreshToken
    ) {
      creds.refreshToken = resp.json.refreshToken.trim();
      credsMutated = true;
    }
    if (typeof resp.json.gatewayUrl === 'string' && resp.json.gatewayUrl.trim()) {
      const cleanedGw = resp.json.gatewayUrl.trim().replace(/\/+$/, '');
      if (cleanedGw !== creds.gatewayUrl) {
        const cfgNow = getExtensionConfig({ context });
        const allowLocalHttp = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(
          brokerBase,
        );
        try {
          const validatedGw = validateTrustedExternalUrl(cleanedGw, 'gatewayUrl', {
            trustedBrokerHosts: cfgNow.trustedBrokerHosts,
            requirePinnedHost: cfgNow.requirePinnedHost,
            allowInsecureLocalhost: allowLocalHttp,
          });
          creds.gatewayUrl = validatedGw.url;
          credsMutated = true;
        } catch (gwErr) {
          logMessage(
            'WARN',
            `[SECURITY] Ignored untrusted gatewayUrl from /token refresh: ${gwErr instanceof Error ? gwErr.message : String(gwErr)}`,
          );
        }
      }
    }
    if (credsMutated && context && context.secrets) {
      try {
        await saveStoredCredentials(context, creds);
      } catch {
        // Best-effort persistence
      }
    }
    return String(resp.json.accessToken);
  }

  throw lastError || new Error('Broker token refresh failed');
}

/**
 * Attempts to route a top-up request through an active local loopback daemon's
 * authenticated `POST /_agy_connect/topup` endpoint so the running daemon performs any
 * single-flight token refresh without cross-process refresh-token races.
 *
 * Returns `{ handled: true, topup }` on 2xx, `{ handled: false }` if the daemon is
 * unreachable or lacks `/_agy_connect/topup` (404/405), and throws on domain errors.
 */
function submitTopUpViaLocalDaemon({
  port,
  localSecret,
  payload,
  timeoutMs = 15 * 1000,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve({ handled: false });
  }
  if (typeof localSecret !== 'string' || !localSecret.trim()) {
    return Promise.resolve({ handled: false });
  }

  return new Promise((resolve, reject) => {
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/_agy_connect/topup',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': String(bodyBuf.length),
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
          const status = res.statusCode || 0;
          if (status === 404 || status === 405) {
            resolve({ handled: false });
            return;
          }
          const bodyText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = bodyText.trim() ? JSON.parse(bodyText) : null;
          } catch {
            json = null;
          }
          if (status < 200 || status >= 300 || !json || typeof json !== 'object') {
            const errMsg =
              (json && typeof json.error === 'string' && json.error) ||
              (json &&
                json.error &&
                typeof json.error === 'object' &&
                typeof json.error.message === 'string' &&
                json.error.message) ||
              (bodyText && bodyText.trim().slice(0, 300)) ||
              `HTTP ${status}`;
            reject(new Error(`Top-up request failed (${status}): ${errMsg}`));
            return;
          }
          const topup = json.topup && typeof json.topup === 'object' ? json.topup : json;
          const requestId = String(topup.requestId || topup.id || '').trim();
          resolve({
            handled: true,
            topup: {
              ...topup,
              requestId,
              ...(json.joined !== undefined ? { joined: Boolean(json.joined) } : {}),
              ...(json.requesterCount !== undefined ? { requesterCount: json.requesterCount } : {}),
              ...(typeof json.message === 'string' ? { message: json.message } : {}),
            },
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ handled: false });
    });
    req.on('error', () => {
      resolve({ handled: false });
    });
    req.end(bodyBuf);
  });
}

/**
 * Submits a native DPoP-authenticated top-up request to `POST <brokerBase>/me/topups`
 * (which relays through `<gateway>/agy-broker/me/topups` under IAP).
 * Routes through an active local loopback daemon's `POST /_agy_connect/topup` endpoint
 * whenever healthy (zero cross-process refresh-token races), falling back to single-flight
 * proxy token acquisition or direct refresh only when no daemon is active.
 */
async function submitBrokerTopUp({
  creds = null,
  requestedUsd,
  justification,
  scopeType = 'user',
  scopeId = null,
  teamId = null,
  durationDays = 1,
  targetPeriod = null,
  proxy = null,
  localDaemonPort = null,
  localSecret = null,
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

  const parsedDays = Math.floor(Number(durationDays) || (normalizedScope === 'user' ? 1 : 7));
  if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 31) {
    throw new Error('Top-up durationDays must be an integer between 1 and 31');
  }

  const cleanedScopeId =
    typeof scopeId === 'string' && scopeId.trim() ? scopeId.trim().slice(0, 128) : null;
  const cleanedTeamId =
    typeof teamId === 'string' && teamId.trim() ? teamId.trim().slice(0, 128) : null;

  const rawTargetPeriod = String(targetPeriod || '').trim().toLowerCase();
  const resolvedTargetPeriod =
    rawTargetPeriod === 'daily' || rawTargetPeriod === 'monthly'
      ? rawTargetPeriod
      : normalizedScope === 'user'
        ? 'daily'
        : 'monthly';

  const payload = {
    scopeType: normalizedScope,
    ...(cleanedScopeId ? { scopeId: cleanedScopeId } : {}),
    ...(cleanedTeamId ? { teamId: cleanedTeamId } : {}),
    requestedUsd: Math.round(amount * 100) / 100,
    durationDays: parsedDays,
    targetPeriod: resolvedTargetPeriod,
    justification: cleanedReason,
  };

  // 1. Prefer routing through an active local loopback daemon (e.g. CLI/MDM Go daemon)
  //    so we never race single-use refresh-token rotation across processes.
  if (
    !getAccessToken &&
    !(proxy && proxy.isRunning) &&
    Number.isInteger(localDaemonPort) &&
    localDaemonPort >= 1 &&
    localSecret
  ) {
    const viaDaemon = await submitTopUpViaLocalDaemon({
      port: localDaemonPort,
      localSecret,
      payload,
      timeoutMs,
    });
    if (viaDaemon && viaDaemon.handled) {
      return viaDaemon.topup;
    }
  }

  if (!creds || !creds.privateJwk || !creds.publicJwk) {
    throw new Error('No enrolled DPoP device credentials available');
  }

  const brokerBase = resolveBrokerBaseUrl(creds);
  if (!brokerBase) {
    throw new Error('Missing brokerUrl or gatewayUrl in stored credentials');
  }

  const endpoint = `${brokerBase}/me/topups`;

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
      ...(resp.json.joined !== undefined ? { joined: Boolean(resp.json.joined) } : {}),
      ...(resp.json.requesterCount !== undefined
        ? { requesterCount: resp.json.requesterCount }
        : {}),
      ...(typeof resp.json.message === 'string' ? { message: resp.json.message } : {}),
    };
  }

  throw lastError || new Error('Top-up request failed');
}

function computeDaysUntilEndOfMonth(resetAtIso = null, nowMs = Date.now()) {
  if (resetAtIso && typeof resetAtIso === 'string') {
    const resetMs = Date.parse(resetAtIso);
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      return Math.max(1, Math.min(31, Math.ceil((resetMs - nowMs) / (24 * 60 * 60 * 1000))));
    }
  }
  const d = new Date(nowMs);
  const endOfMonthMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return Math.max(1, Math.min(31, Math.ceil((endOfMonthMs - nowMs) / (24 * 60 * 60 * 1000))));
}

async function handleRequestTopUp(context, options = {}) {
  const cfg = getExtensionConfig();
  const creds = activeCreds || (await loadStoredCredentials(context));
  const nowMs =
    options && typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const snapshot =
    options && options.snapshot && typeof options.snapshot === 'object'
      ? options.snapshot
      : latestUsageSnapshot;
  const stopState = resolveBudgetStopState(snapshot);
  const cloud = snapshot && snapshot.cloud ? snapshot.cloud : null;
  const local = snapshot && snapshot.localSession ? snapshot.localSession : null;
  const requestedScope =
    options && typeof options.scope === 'string' && options.scope.trim()
      ? options.scope.trim()
      : null;
  const effectiveScope = requestedScope || (stopState && stopState.scope) || null;
  const effectiveScopeLower = String(effectiveScope || '').trim().toLowerCase();

  if (effectiveScopeLower === 'org_monthly') {
    const choice = await vscode.window.showInformationMessage(
      'The company budget for this month is used up. Your admins have been told.',
      'Open portal',
    );
    if (choice === 'Open portal') {
      await openPortalInBrowser(context);
    }
    return { ok: false, blockedByOrg: true };
  }

  const resolvedTeamId = (() => {
    if (options && typeof options.teamId === 'string' && options.teamId.trim()) {
      return options.teamId.trim();
    }
    if (stopState && stopState.scope === 'team_monthly' && stopState.teamId) {
      return stopState.teamId;
    }
    if (
      local &&
      String(local.lastTriggeredScope || '').trim().toLowerCase() === 'team_monthly' &&
      local.lastTriggeredTeamId
    ) {
      return String(local.lastTriggeredTeamId).trim();
    }
    if (
      cloud &&
      String(cloud.limitingScope || '').trim().toLowerCase() === 'team_monthly' &&
      cloud.limitingTeamId
    ) {
      return String(cloud.limitingTeamId).trim();
    }
    return null;
  })();
  const resolvedTeamName = (() => {
    if (options && typeof options.teamName === 'string' && options.teamName.trim()) {
      return options.teamName.trim();
    }
    if (stopState && stopState.scope === 'team_monthly' && stopState.teamName) {
      return stopState.teamName;
    }
    if (
      local &&
      String(local.lastTriggeredScope || '').trim().toLowerCase() === 'team_monthly' &&
      local.lastTriggeredTeamName
    ) {
      return String(local.lastTriggeredTeamName).trim();
    }
    if (
      cloud &&
      String(cloud.limitingScope || '').trim().toLowerCase() === 'team_monthly' &&
      cloud.limitingTeamName
    ) {
      return String(cloud.limitingTeamName).trim();
    }
    return null;
  })();

  const cloudLinks = cloud && cloud.links ? cloud.links : null;

  const openInBrowser = async () => {
    let targetUrl = '';
    try {
      targetUrl = buildTopUpPortalUrl({
        cloudLinks,
        creds,
        defaultBrokerUrl: cfg.defaultBrokerUrl,
        scope: effectiveScope,
        teamId: effectiveScopeLower === 'team_monthly' ? resolvedTeamId : null,
        trustedBrokerHosts: cfg.trustedBrokerHosts,
        requirePinnedHost: cfg.requirePinnedHost,
      });
    } catch (err) {
      vscode.window.showErrorMessage(
        `Invalid top-up portal URL: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }

    if (!targetUrl) {
      vscode.window.showInformationMessage(
        `${BRAND_NAME}: Sign in first to open your Developer Portal top-up page.`,
      );
      return false;
    }

    await vscode.env.openExternal(vscode.Uri.parse(targetUrl));
    return true;
  };

  const homeDirForDaemon = (options && options.homeDir) || activeHomeDir || os.homedir();
  const daemonSecret = readConfiguredLocalSecret({ homeDir: homeDirForDaemon }) || activeLocalSecret;
  const hasExternalDaemonTopUp = Boolean(externalDaemonHealthy && activePort && daemonSecret);
  const hasActiveDpopSession = Boolean(
    hasExternalDaemonTopUp ||
      (creds &&
        creds.deviceId &&
        creds.privateJwk &&
        creds.publicJwk &&
        creds.refreshToken &&
        resolveBrokerBaseUrl(creds) &&
        ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy || options.forceNativePrompt)),
  );

  if (!hasActiveDpopSession) {
    return openInBrowser();
  }

  const defaultScope = normalizeTopUpScopeType(effectiveScope);
  const teamPromptTitle =
    resolvedTeamName ? `Ask for more budget for ${resolvedTeamName}` : 'Ask for more budget';

  const picked = await vscode.window.showQuickPick(
    [
      {
        label: '$(add) Ask for more budget now',
        description:
          defaultScope === 'team' && resolvedTeamName
            ? `Ask for more budget for ${resolvedTeamName} without leaving your editor`
            : 'Send a budget request without leaving your editor',
        action: 'in_ide',
      },
      {
        label: '$(globe) Open portal in browser',
        description: 'Open the portal budget page in your web browser',
        action: 'browser',
      },
    ],
    {
      title: `${BRAND_NAME}: ${teamPromptTitle}`,
      placeHolder:
        defaultScope === 'team' && resolvedTeamName
          ? `Ask for more budget for ${resolvedTeamName}`
          : 'Choose how to submit your budget request',
    },
  );
  if (!picked) {
    return false;
  }

  if (picked.action === 'browser') {
    return openInBrowser();
  }

  // Step 1/4: Target budget scope (user / team / bu)
  const allScopeChoices = [
    {
      label: '$(account) Daily allowance boost (personal)',
      description: 'Add more to your daily budget (for example, +$25 today)',
      scopeType: 'user',
    },
    {
      label: resolvedTeamName
        ? `$(organization) ${resolvedTeamName} (team)`
        : '$(organization) Team Monthly Pool (team)',
      description: resolvedTeamName
        ? `Ask for more budget for ${resolvedTeamName}`
        : 'Temporary increase for your team monthly budget',
      scopeType: 'team',
    },
    {
      label: '$(briefcase) Business Unit Monthly Pool (bu)',
      description: 'Temporary increase for your business unit monthly budget',
      scopeType: 'bu',
    },
  ];
  allScopeChoices.sort((a, b) =>
    a.scopeType === defaultScope ? -1 : b.scopeType === defaultScope ? 1 : 0,
  );
  const pickedScope = await vscode.window.showQuickPick(allScopeChoices, {
    title: 'Request Budget Top-Up (1/4): Scope',
    placeHolder:
      defaultScope === 'team' && resolvedTeamName
        ? `Ask for more budget for ${resolvedTeamName}`
        : `Select target budget scope (default: ${defaultScope === 'user' ? 'personal daily allowance' : defaultScope})`,
  });
  if (!pickedScope) {
    return false;
  }
  const scopeType = normalizeTopUpScopeType(pickedScope.scopeType || defaultScope);
  const targetPeriod = scopeType === 'user' ? 'daily' : 'monthly';
  const isPersonalDaily = scopeType === 'user';
  const stepTitlePrefix = isPersonalDaily
    ? 'Request Daily Allowance Boost'
    : scopeType === 'team' && resolvedTeamName
      ? `Ask for more budget for ${resolvedTeamName}`
      : 'Request Budget Top-Up';

  // Step 2/4: Amount (USD/day for personal daily allowance boost, USD for monthly pools)
  const rawAmount = await vscode.window.showInputBox({
    title: isPersonalDaily
      ? `${stepTitlePrefix} (2/4): Amount (USD/day)`
      : `${stepTitlePrefix} (2/4): Amount (USD)`,
    prompt: isPersonalDaily
      ? 'Enter additional daily allowance in USD/day (for example, 25 for +$25/day)'
      : scopeType === 'team' && resolvedTeamName
        ? `Enter additional monthly budget in USD for ${resolvedTeamName} (for example, 250)`
        : 'Enter the additional monthly budget in USD (for example, 250)',
    placeHolder: isPersonalDaily ? '25' : '250',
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

  // Step 3/4: Duration (1-31 days)
  const sharedResetIso =
    scopeType === 'team'
      ? (cloud && cloud.limits && cloud.limits.teamMonthly && cloud.limits.teamMonthly.resetAtIso) ||
        (cloud && cloud.limits && cloud.limits.monthly && cloud.limits.monthly.resetAtIso) ||
        null
      : (cloud && cloud.limits && cloud.limits.buMonthly && cloud.limits.buMonthly.resetAtIso) ||
        (cloud && cloud.limits && cloud.limits.monthly && cloud.limits.monthly.resetAtIso) ||
        null;
  const monthEndDays = computeDaysUntilEndOfMonth(sharedResetIso, nowMs);
  const sharedPresets = [
    {
      label: `$(calendar) End of budget month (${monthEndDays} ${monthEndDays === 1 ? 'day' : 'days'})`,
      description: 'Default for shared team and unit budgets',
      durationDays: monthEndDays,
    },
    { label: '$(calendar) 7 days', description: 'One week', durationDays: 7 },
    { label: '$(calendar) 14 days', description: 'Two weeks', durationDays: 14 },
    { label: '$(calendar) 1 day', description: 'Today, until midnight', durationDays: 1 },
    { label: '$(calendar) 3 days', description: 'Three days', durationDays: 3 },
  ];
  const seenSharedDays = new Set();
  const dedupedSharedChoices = sharedPresets.filter((item) => {
    if (seenSharedDays.has(item.durationDays)) return false;
    seenSharedDays.add(item.durationDays);
    return true;
  });
  dedupedSharedChoices.push({
    label: '$(edit) Custom duration (1-31 days)...',
    description: 'Enter an exact number of days',
    durationDays: null,
  });

  const durationChoices = isPersonalDaily
    ? [
        {
          label: '$(calendar) 1 day (Today, until midnight)',
          description: 'If approved after 18:00, covers tomorrow too',
          durationDays: 1,
        },
        { label: '$(calendar) 3 days', description: 'Until midnight after the third day', durationDays: 3 },
        { label: '$(calendar) 7 days', description: 'Until midnight after 1 week', durationDays: 7 },
        { label: '$(calendar) 14 days', description: 'Two-week sprint cycle', durationDays: 14 },
        { label: '$(calendar) 31 days', description: 'Full billing cycle (maximum)', durationDays: 31 },
        { label: '$(edit) Custom duration (1-31 days)...', description: 'Enter an exact number of days', durationDays: null },
      ]
    : dedupedSharedChoices;
  const pickedDuration = await vscode.window.showQuickPick(durationChoices, {
    title: `${stepTitlePrefix} (3/4): Duration`,
    placeHolder: isPersonalDaily
      ? 'How many days should the daily allowance boost apply? (1-31 days)'
      : 'Select temporary grant duration (1-31 days)',
  });
  if (!pickedDuration) {
    return false;
  }
  let durationDays = pickedDuration.durationDays;
  if (durationDays === null) {
    const defaultCustomDays = isPersonalDaily ? '1' : String(monthEndDays);
    const rawDays = await vscode.window.showInputBox({
      title: `${stepTitlePrefix} (3/4): Custom Duration (Days)`,
      prompt: 'Enter number of days for the temporary boost (integer between 1 and 31)',
      value: defaultCustomDays,
      placeHolder: defaultCustomDays,
      ignoreFocusOut: true,
      validateInput: (val) => {
        const trimmed = String(val || '').trim();
        if (!/^\d+$/.test(trimmed)) return 'Enter a whole number between 1 and 31';
        const n = Number.parseInt(trimmed, 10);
        if (n < 1 || n > 31) return 'Duration must be between 1 and 31 days';
        return null;
      },
    });
    if (!rawDays) {
      return false;
    }
    durationDays = Number.parseInt(String(rawDays).trim(), 10);
  }

  // Step 4/4: Justification
  const rawReason = await vscode.window.showInputBox({
    title: `${stepTitlePrefix} (4/4): Justification`,
    prompt: isPersonalDaily
      ? 'Explain why this daily allowance boost is needed (5-500 characters)'
      : 'Explain why this temporary budget increase is needed (5-500 characters)',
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

  try {
    const created = await submitBrokerTopUp({
      creds,
      requestedUsd,
      justification: String(rawReason).trim(),
      scopeType,
      ...(scopeType === 'team' && resolvedTeamId
        ? { scopeId: resolvedTeamId, teamId: resolvedTeamId }
        : {}),
      durationDays,
      targetPeriod,
      proxy: activeProxy,
      localDaemonPort: externalDaemonHealthy ? activePort : null,
      localSecret: externalDaemonHealthy ? daemonSecret : null,
      context,
    });
    const reqId = created.requestId || 'submitted';
    if (created.requestId && (created.status === 'pending' || created.joined)) {
      recordPendingTopUpRequestId(context, created.requestId);
    }
    if (created.joined) {
      const count =
        typeof created.requesterCount === 'number' && created.requesterCount > 0
          ? Math.floor(created.requesterCount)
          : 2;
      vscode.window.showInformationMessage(
        `Added your name to the open request (${count} people asked).`,
      );
    } else {
      const statusLabel = created.status ? ` (${created.status})` : '';
      const amountDesc = isPersonalDaily
        ? `+$${requestedUsd.toFixed(2)}/day (${durationDays}d daily allowance boost)`
        : `+$${requestedUsd.toFixed(2)} (${scopeType === 'team' && resolvedTeamName ? resolvedTeamName : scopeType}, ${durationDays}d)`;
      vscode.window.showInformationMessage(
        `${BRAND_NAME}: Request sent for ${amountDesc}. Request ID: ${reqId}${statusLabel}.`,
      );
    }
    if ((activeProxy && activeProxy.usageTracker) || externalDaemonHealthy) {
      handleRefreshUsage(context, { force: true }).catch(() => {});
    }
    return { ok: true, mode: 'in_ide', topup: created };
  } catch (err) {
    vscode.window.showErrorMessage(
      `${BRAND_NAME}: Top-up request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function handleStatus(context) {
  const cfg = getExtensionConfig();
  const storedCreds = await loadStoredCredentials(context);
  const creds = storedCreds || (externalDaemonHealthy ? activeCreds : null);
  const currentPort =
    activeProxy && activeProxy.isRunning ? activeProxy.port : activePort || cfg.localPort;
  const statusHomeDir = activeHomeDir || os.homedir();
  const statusInfo = readConfiguredGatewayInfo({ homeDir: statusHomeDir });
  const statusSecret =
    (activePort === currentPort && activeLocalSecret) ||
    (statusInfo && statusInfo.url === `http://127.0.0.1:${currentPort}` ? statusInfo.localSecret : null);
  const health = await probeLocalHealth(currentPort, 1500, statusSecret);
  const backup = getBackupStatus({ homeDir: statusHomeDir });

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
        label: `$(warning) Reconnect Required (${activeErrorCode})`,
        description: activeErrorMessage || 'Select to reconnect this workstation',
        action: 'signIn',
      });
    }
    items.push({
      label: '$(graph) Open Usage Monitor',
      description: 'View live tokens, cache savings, budget limits, and recent calls',
      action: 'usage',
    });
    items.push({
      label: '$(check-all) Verify Gateway Routing',
      description: 'Run live end-to-end /v1/models check through the Enterprise Gateway',
      action: 'verifyRoute',
    });
    items.push({
      label: '$(debug-restart) Restart Antigravity',
      description: 'Loads the current settings. Some versions restart all extensions in this window',
      action: 'restartAntigravity',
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
      label: `$(calendar) Access Expires: ${creds.cohortExpiresAt || 'No expiry set'}`,
      description: `Device ID: ${creds.deviceId}`,
      action: 'noop',
    });
    const proxyHealthy = Boolean(
      health.healthy &&
        health.data &&
        (health.data.deviceId === creds.deviceId ||
          (!health.data.deviceId && health.data.status === 'ok')),
    );
    items.push({
      label: proxyHealthy
        ? `$(pulse) Loopback Proxy: Healthy on 127.0.0.1:${currentPort}`
        : `$(warning) Loopback Proxy: Stopped (port ${currentPort})`,
      description: proxyHealthy
        ? externalDaemonHealthy
          ? 'Standalone agy-connect daemon'
          : 'In-process local proxy'
        : 'Select to restart local proxy',
      action: proxyHealthy ? 'noop' : 'restart',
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
    if (lastAuthError && lastAuthError.code) {
      items.push({
        label: `$(warning) Reconnect Required (${lastAuthError.code})`,
        description:
          lastAuthError.shortMessage ||
          lastAuthError.fix ||
          lastAuthError.message ||
          'Select to sign in and reconnect this workstation',
        action: 'signIn',
      });
    }
    items.push({
      label: '$(circle-slash) Not Connected',
      description: `No connected ${BRAND_NAME} device found`,
      action: 'noop',
    });
    items.push({
      label: '$(sign-in) Sign In & Connect',
      description: 'Sign in via browser to connect this editor automatically',
      action: 'signIn',
    });
    items.push({
      label: '$(plug) Connect with Link or Code',
      description: 'Paste a full enrollment link or 5-minute code from your portal',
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
    title: `${BRAND_NAME}: Connection & Usage Status`,
    placeHolder: creds
      ? `Connected to ${creds.gatewayUrl}`
      : 'Not connected — choose an action',
  });
  if (!picked) return;

  if (picked.action === 'usage') {
    await handleOpenUsageMonitor(context);
  } else if (picked.action === 'verifyRoute') {
    await handleVerifyRoute(context);
  } else if (picked.action === 'restartAntigravity') {
    await handleRestartAntigravity(context);
  } else if (picked.action === 'signIn') {
    await handleSignInFromExtension(context);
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
        `${BRAND_NAME}: Local DPoP proxy running on 127.0.0.1:${restarted.port}.`,
      );
    } catch (err) {
      vscode.window.showErrorMessage(
        `Failed to restart local proxy: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

async function handleRevert(context, options = {}) {
  const cfg = getExtensionConfig({ context });
  const homeDir = options.homeDir || activeLeaseHomeDir || activeHomeDir || os.homedir();
  if (!options.skipConfirm) {
    const confirm = await vscode.window.showWarningMessage(
      `Disconnect ${BRAND_NAME}, revoke this device, clear saved credentials, and restore your original ~/.gemini/config/config.json?`,
      { modal: true },
      'Disconnect & Restore',
    );
    if (confirm !== 'Disconnect & Restore') {
      return;
    }
  }
  await withOwnRoutingChange(() => disconnectAndRestore(context, cfg, homeDir));
}

async function disconnectAndRestore(context, cfg, homeDir) {
  sessionGeneration += 1;
  stopBackgroundVerifyTimer();
  stopOwnerLeaseHeartbeat();
  stopSiblingProxyWatcher();
  if (activePendingSignIn && typeof activePendingSignIn.cancel === 'function') {
    activePendingSignIn.cancel();
  }
  activePendingSignIn = null;

  const creds = await loadStoredCredentials(context);

  // 1. Best-effort server-side revocation (never blocks offline revert)
  if (creds) {
    await revokeDeviceBestEffort(creds);
  }

  // 2. Release VS Code session lease, stop loopback proxy & clear integrated terminal OTLP env vars
  if (homeDir && activeWindowId && (hasActiveLease || activeProxy || adoptedSiblingProxy)) {
    try {
      releaseSessionLease({
        homeDir,
        windowId: activeWindowId,
        pid: process.pid,
      });
    } catch (leaseErr) {
      logMessage(
        'WARN',
        `Failed to release session lease during disconnect: ${leaseErr instanceof Error ? leaseErr.message : String(leaseErr)}`,
      );
    }
  }
  hasActiveLease = false;
  activeLeaseHomeDir = null;
  adoptedSiblingProxy = false;

  await stopActiveProxy();
  activeCreds = null;
  activeLocalSecret = null;
  lastAuthError = null;
  latestUsageSnapshot = null;
  lastUpstreamAlertByKey = new Map();
  lastBudgetUpstreamAlertByScope = new Map();
  pendingTopUpIdsByStore = new WeakMap();
  notifiedTopUpDecisionsByStore = new WeakMap();
  refreshedApprovedTopUpIds = new Set();
  externalAlertEvaluator.reset();
  routingState = createDefaultRoutingState();
  activePort = cfg.localPort;
  clearOtlpEnvironmentCollection(context);

  // 3. Clear VS Code SecretStorage entries and cached allowedModels for the active profile
  const profileStore = await withProfileStore(async () => {
    const store = await loadProfileStore(context);
    const removedProfile = store.activeProfile;
    await clearCachedAllowedModels(context, removedProfile);
    delete store.profiles[removedProfile];
    if (Object.keys(store.profiles).length === 0) {
      await context.secrets.delete(PROFILES_SECRET_KEY);
      await context.secrets.delete(CREDENTIALS_SECRET_KEY);
      activeProfileName = DEFAULT_PROFILE_NAME;
    } else {
      store.activeProfile = Object.prototype.hasOwnProperty.call(
        store.profiles,
        DEFAULT_PROFILE_NAME,
      )
        ? DEFAULT_PROFILE_NAME
        : Object.keys(store.profiles)[0];
      activeProfileName = store.activeProfile;
      await saveProfileStore(context, store);
    }
    return store;
  });
  await context.secrets.delete(LOCAL_SECRET_KEY);
  await writeGlobalState(
    context,
    SAVED_SESSION_STATE_KEY,
    profileStore.profiles[activeProfileName] ? { profile: activeProfileName } : null,
  );
  activeClaudeCodeSettings = null;
  claudeCodeStatus = null;
  activeCodexSettings = null;
  codexStatus = null;
  cachedCodexModels = null;
  codexModelsRefreshPromise = null;
  await leaveCopilot(context);

  // 4. Cleanly restore or surgically revert ~/.gemini/config/config.json & gateway.env
  let revertSummary = 'Original configuration restored.';
  try {
    // Without the check this would strip the user's own keys after another window has restored them
    const revertResult = withRoutingLock(homeDir, () => {
      if (isManagedByExtension({ homeDir })) {
        return revertGatewayConfig({ homeDir });
      }
      clearClaudeCodeIfUnheld(homeDir);
      clearCodexIfUnheld(homeDir);
      clearCopilotCliIfUnheld(homeDir);
      return null;
    });
    revertSummary = revertResult
      ? revertResult.description || revertSummary
      : 'Your own configuration is already in place.';
  } catch (err) {
    vscode.window.showErrorMessage(
      `Disconnected credentials, but failed to revert ~/.gemini/config/config.json: ${err instanceof Error ? err.message : String(err)}`,
    );
    updateStatusBar('disconnected', null, cfg.localPort);
    return;
  }

  // 5. Notify the user first: the restart below may end this extension host
  updateStatusBar('disconnected', null, cfg.localPort);
  if (usageViewProvider) {
    usageViewProvider.refresh();
  }
  vscode.window.showInformationMessage(
    `${BRAND_NAME}: Disconnected. ${revertSummary}`,
  );

  // 6. Switch Google Antigravity back to native default models
  try {
    await reconcileAntigravity(context, {
      mode: 'native',
      reason: 'disconnect',
      homeDir,
      inThisWindow: true,
      afterRestart: 'signed_out',
    });
  } catch (syncErr) {
    logMessage(
      'WARN',
      `Failed to sync Antigravity back to native models on disconnect: ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
    );
  }
}

/**
 * VS Code / Antigravity IDE extension activation entry point.
 * @param {import('vscode').ExtensionContext} context
 */
async function activate(context, options = {}) {
  sessionGeneration += 1;
  activeExtensionContext = context;
  const startupHomeDir = (options && options.homeDir) || os.homedir();
  activeHomeDir = startupHomeDir;
  activeWindowId =
    options && typeof options.windowId === 'string' && options.windowId.trim()
      ? options.windowId.trim()
      : crypto.randomUUID();
  activeLeaseHomeDir = null;
  hasActiveLease = false;
  adoptedSiblingProxy = false;
  extensionSelfObserved = false;
  uninstallCleanupTriggered = false;
  routingState = createDefaultRoutingState();
  antigravityBridge = makeAntigravityBridge();
  activeBundledDefaultsPath =
    options && typeof options.defaultsPath === 'string'
      ? options.defaultsPath
      : DEFAULT_BUNDLED_DEFAULTS_PATH;
  activeManagedSettingsPath =
    options && options.managedSettingsPath !== undefined
      ? options.managedSettingsPath
      : undefined;
  activeManagedSettingsExpectedUid =
    options && typeof options.expectedOwnerUid === 'number'
      ? options.expectedOwnerUid
      : 0;
  try {
    if (vscode.workspace && typeof vscode.workspace.getConfiguration === 'function') {
      const httpCfg = vscode.workspace.getConfiguration('http');
      if (httpCfg && typeof httpCfg.get === 'function') {
        setVscodeHttpProxyConfig({
          proxy: httpCfg.get('proxy', ''),
          proxySupport: httpCfg.get('proxySupport', 'override'),
        });
      }
    }
  } catch {
    setVscodeHttpProxyConfig(null);
  }
  activePendingSignIn = null;
  if (typeof vscode.window.createOutputChannel === 'function') {
    outputChannel = vscode.window.createOutputChannel(BRAND_NAME);
    context.subscriptions.push(outputChannel);
  }

  stopRoutingWatch();
  stopOwnerLeaseHeartbeat();
  clearWindowRestart();
  siblingWatchIntervalMs = options.siblingWatchIntervalMs || SIBLING_WATCH_INTERVAL_MS;
  ownerLeaseHeartbeatIntervalMs =
    options.ownerLeaseHeartbeatIntervalMs || OWNER_LEASE_HEARTBEAT_INTERVAL_MS;
  windowRestartGraceMs = options.windowRestartGraceMs || WINDOW_RESTART_GRACE_MS;
  proxyHandoverWaitMs = options.proxyHandoverWaitMs || PROXY_HANDOVER_WAIT_MS;
  promptedRouting = undefined;
  lastSeenRouting = undefined;
  signOutPending = false;
  const hostStartedAt =
    typeof options.hostStartedAt === 'number'
      ? options.hostStartedAt
      : Date.now() - process.uptime() * 1000;
  const afterRestart = readGlobalState(context, AFTER_RESTART_STATE_KEY);
  const justSignedOut = afterRestart === 'signed_out';
  const routingBefore = currentRouting(startupHomeDir);
  let prepared = false;
  if (!justSignedOut) {
    try {
      prepared = prepareRoutingOnActivate(context, startupHomeDir, Boolean(afterRestart));
    } catch (err) {
      logMessage(
        'WARN',
        `Could not write the gateway settings early: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!hasAntigravityFinishedStarting(vscode)) {
    loadedRouting = currentRouting(startupHomeDir);
  } else if (routingBefore && routingBefore > hostStartedAt) {
    loadedRouting = undefined; // Another window changed the settings while Antigravity started
  } else {
    loadedRouting = routingBefore;
  }

  // Layer 2 — Live Uninstall Detection (`vscode.extensions.onDidChange`) & Legacy Publisher Migration
  if (vscode.extensions && typeof vscode.extensions.getExtension === 'function') {
    try {
      extensionSelfObserved = Boolean(vscode.extensions.getExtension(SELF_EXTENSION_ID));
    } catch {
      extensionSelfObserved = false;
    }
    try {
      if (vscode.extensions.getExtension(LEGACY_EXTENSION_ID)) {
        logMessage(
          'WARN',
          `Legacy extension ${LEGACY_EXTENSION_ID} is installed alongside ${SELF_EXTENSION_ID}.`,
        );
        if (vscode.window && typeof vscode.window.showWarningMessage === 'function') {
          Promise.resolve(
            vscode.window.showWarningMessage(
              `Legacy extension gov-agy.agy-connect is still installed alongside ${BRAND_NAME}. Uninstall the legacy version to avoid duplicate sidebars.`,
              'Uninstall Legacy Extension',
            ),
          )
            .then((choice) => {
              if (
                choice === 'Uninstall Legacy Extension' &&
                vscode.commands &&
                typeof vscode.commands.executeCommand === 'function'
              ) {
                return Promise.resolve(
                  vscode.commands.executeCommand(
                    'workbench.extensions.uninstallExtension',
                    LEGACY_EXTENSION_ID,
                  ),
                ).catch((err) => {
                  logMessage(
                    'WARN',
                    `Failed to uninstall legacy extension ${LEGACY_EXTENSION_ID}: ${err instanceof Error ? err.message : String(err)}`,
                  );
                });
              }
              return undefined;
            })
            .catch(() => {});
        }
      }
    } catch {
      // Ignore inaccessible extension registry when checking legacy extension
    }
    if (typeof vscode.extensions.onDidChange === 'function') {
      context.subscriptions.push(
        vscode.extensions.onDidChange(() => {
          noticeInstalledAntigravity(context);
          if (!extensionSelfObserved || uninstallCleanupTriggered) {
            return;
          }
          let stillInstalled = true;
          try {
            stillInstalled = Boolean(vscode.extensions.getExtension(SELF_EXTENSION_ID));
          } catch {
            stillInstalled = true;
          }
          if (stillInstalled) {
            return;
          }
          uninstallCleanupTriggered = true;
          handleLiveUninstallDetected(context).catch(() => {});
        }),
      );
    }
  }

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'agyConnect.connect';
  context.subscriptions.push(statusBarItem);
  lastAuthError = null;
  lastRefreshFailure = null;
  externalDaemonStopped = false;
  cliTakeoverPending = false;
  serverBehindNotifiedKey = null;
  activeCopilotSettings = null;
  activeClaudeCodeSettings = null;
  claudeCodeStatus = null;
  activeCodexSettings = null;
  codexStatus = null;
  cachedCodexModels = null;
  codexModelsRefreshPromise = null;
  lastBrokerModelIdsByProfile = new Map();
  clearReloadPromptTimer();
  reloadPromptLastShownAt = 0;
  checkingUpdatesInteractively = false;
  terminalRevocationInFlight = null;
  latestUsageSnapshot = null;
  usagePanelVisible = false;
  activeCreds = null;
  activeLocalSecret = null;
  lastRenderedRepoSlug = null;
  workspaceAttributionResolver = createWorkspaceAttributionResolver({
    vscodeApi: vscode,
    getConfig: () => getExtensionConfig(),
  });
  lastUpstreamAlertByKey = new Map();
  externalAlertEvaluator = new ThresholdAlertEvaluator();
  activePort = getExtensionConfig().localPort;
  startCopilot(context);
  updateStatusBar('disconnected');

  // Register Activity Bar Usage Monitor WebviewViewProvider
  usageViewProvider = createUsageViewProvider({
    getUsageSnapshot: () => latestUsageSnapshot,
    getUiState: () => {
      const cfgNow = getExtensionConfig({ context });
      const attr = workspaceAttributionResolver ? workspaceAttributionResolver.getAttribution() : null;
      const repoSlug = attr && attr.enabled ? attr.repoSlug : null;
      const tokenHealth = getTokenHealthState();
      lastRenderedRepoSlug = repoSlug;
      return {
        connected: isExtensionConnected(),
        userEmail: activeCreds ? activeCreds.userEmail : '',
        teamName: activeCreds ? activeCreds.teamName : '',
        port: activePort,
        externalDaemon: externalDaemonHealthy,
        externalDaemonStopped: Boolean(externalDaemonStopped && !adoptedSiblingProxy),
        authError: lastAuthError,
        hasValidToken: tokenHealth.hasValidToken,
        clockSkewSec: tokenHealth.clockSkewSec,
        refreshError: lastRefreshFailure && !tokenHealth.hasValidToken ? lastRefreshFailure : null,
        otlpEnabled: cfgNow.enableOtlpTelemetry,
        repoSlug,
        projectTag: attr && attr.enabled ? attr.projectTag : null,
        preconfiguredHost: cfgNow.preconfiguredHost || '',
        allowedModels: getCachedAllowedModels(context, activeProfileName) || [],
        routing: {
          ...routingState,
          modelIds: [...routingState.modelIds],
        },
        pendingSignIn: activePendingSignIn
          ? {
              enrollmentId: activePendingSignIn.enrollmentId,
              userCode: activePendingSignIn.userCode,
              verificationUrl: activePendingSignIn.verificationUrl,
              expiresAt: activePendingSignIn.expiresAt,
            }
          : null,
        updateState: getAutoUpdateState(context),
        copilot: getCopilotState(),
        claudeCode: getClaudeCodeState(),
        codex: getCodexState(),
      };
    },
    onAction: async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'refresh') {
        await handleRefreshUsage(context, { force: true, animate: true, details: true });
      } else if (msg.type === 'viewOpened') {
        const visibleNow =
          usageViewProvider && typeof usageViewProvider.isVisible === 'function'
            ? usageViewProvider.isVisible()
            : true;
        syncUsagePanelVisibility(visibleNow);
        if (visibleNow) {
          await handleRefreshUsage(context, { force: false, details: true });
        }
      } else if (msg.type === 'visibilityChanged') {
        const visibleNow = Boolean(msg.visible);
        const becameVisible = visibleNow && !usagePanelVisible;
        syncUsagePanelVisibility(visibleNow);
        if (becameVisible) {
          await handleRefreshUsage(context, { force: false, details: true });
        }
      } else if (msg.type === 'requestTopUp') {
        await handleRequestTopUp(context, {
          ...(typeof msg.scope === 'string' && msg.scope ? { scope: msg.scope } : {}),
          ...(typeof msg.teamId === 'string' && msg.teamId ? { teamId: msg.teamId } : {}),
          ...(typeof msg.teamName === 'string' && msg.teamName ? { teamName: msg.teamName } : {}),
        });
      } else if (msg.type === 'verifyRoute') {
        await handleVerifyRoute(context);
      } else if (msg.type === 'restartAntigravity') {
        await handleRestartAntigravity(context);
      } else if (msg.type === 'openCopilotChat') {
        await handleOpenCopilotChat(context);
      } else if (msg.type === 'startCopilotCli') {
        await handleStartCopilotCli(context);
      } else if (msg.type === 'open-claude-code' || msg.type === 'openClaudeCode') {
        await handleOpenClaudeCode(context);
      } else if (msg.type === 'open-codex' || msg.type === 'openCodex') {
        await handleOpenCodex(context);
      } else if (msg.type === 'installAntigravity') {
        await handleInstallAntigravity();
      } else if (msg.type === 'checkForUpdates') {
        await handleCheckForUpdates(context, { interactive: false });
      } else if (msg.type === 'installUpdate') {
        await handleInstallPendingUpdate(context);
      } else if (msg.type === 'reloadWindow') {
        if (vscode.commands && typeof vscode.commands.executeCommand === 'function') {
          await vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
      } else if (msg.type === 'copyCliCmd') {
        if (vscode.env && vscode.env.clipboard && typeof vscode.env.clipboard.writeText === 'function') {
          await vscode.env.clipboard.writeText('agy-connect usage');
        }
        vscode.window.showInformationMessage('Copied `agy-connect usage` to clipboard.');
      } else if (msg.type === 'openTestTerminal') {
        handleOpenTestTerminal();
      } else if (msg.type === 'copyTestCommand') {
        await handleCopyTestCommand();
      } else if (msg.type === 'status') {
        await handleStatus(context);
      } else if (msg.type === 'signIn' || msg.type === 'connect') {
        await handleSignInFromExtension(context);
      } else if (msg.type === 'openPortal') {
        await openPortalInBrowser(context);
      } else if (msg.type === 'openConnectPortal') {
        await openPortalInBrowser(context, { mode: 'connect' });
      } else if (msg.type === 'copyDeviceCode') {
        const code = activePendingSignIn ? activePendingSignIn.userCode : '';
        if (code && vscode.env && vscode.env.clipboard && typeof vscode.env.clipboard.writeText === 'function') {
          await vscode.env.clipboard.writeText(code);
          vscode.window.showInformationMessage(`Copied verification code ${code} to clipboard.`);
        }
      } else if (msg.type === 'reopenVerificationUrl') {
        const url = activePendingSignIn ? activePendingSignIn.verificationUrl : '';
        if (url && vscode.env && typeof vscode.env.openExternal === 'function') {
          const cfgNow = getExtensionConfig({ context });
          const allowLocalHttp = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(
            url,
          );
          try {
            const validated = validateTrustedExternalUrl(url, 'verificationUrl', {
              trustedBrokerHosts: cfgNow.trustedBrokerHosts,
              requirePinnedHost: cfgNow.requirePinnedHost,
              allowInsecureLocalhost: allowLocalHttp,
            });
            await vscode.env.openExternal(vscode.Uri.parse(validated.url));
          } catch (err) {
            vscode.window.showErrorMessage(
              `Blocked verification URL: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } else if (msg.type === 'cancelSignIn') {
        if (activePendingSignIn && typeof activePendingSignIn.cancel === 'function') {
          activePendingSignIn.cancel();
        }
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

  // React to settings updates (statusBarFormat, usageRefreshSeconds, usageAlertsEnabled,
  // enableOtlpTelemetry, exportStandardOtelEnv, sendWorkspaceAttribution, projectTag, teamId)
  if (vscode.workspace && typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        const affectsHttp =
          e && typeof e.affectsConfiguration === 'function' && e.affectsConfiguration('http');
        const affectsAgy =
          !e || typeof e.affectsConfiguration !== 'function' || e.affectsConfiguration('agyConnect');
        if (affectsHttp) {
          try {
            const httpCfg = vscode.workspace.getConfiguration('http');
            setVscodeHttpProxyConfig({
              proxy: httpCfg.get('proxy', ''),
              proxySupport: httpCfg.get('proxySupport', 'override'),
            });
          } catch {
            // Ignore
          }
        }
        if (!affectsAgy) {
          return;
        }
        const cfg = getExtensionConfig({ context });
        if (workspaceAttributionResolver) {
          workspaceAttributionResolver.clearCache();
        }
        if (activeProxy && activeProxy.usageTracker) {
          activeProxy.usageTracker.setOverrideIntervalMs(
            cfg.usageRefreshSeconds > 0 ? cfg.usageRefreshSeconds * 1000 : null,
          );
        }
        if (
          activeCreds &&
          (externalDaemonHealthy || holdsSharedSession(activeHomeDir || os.homedir())) &&
          activeLocalSecret
        ) {
          syncOtlpTelemetryEnvironment(context, {
            homeDir: activeHomeDir || os.homedir(),
            port: activePort,
            localSecret: activeLocalSecret,
            enableOtlpTelemetry: cfg.enableOtlpTelemetry,
            exportStandardOtelEnv: cfg.exportStandardOtelEnv,
            allowedModels: getCachedAllowedModels(context, activeProfileName),
            externalDaemon: externalDaemonHealthy,
          });
        }
        if (activeAutoUpdater) {
          if (cfg.autoUpdate === 'off') {
            activeAutoUpdater.stop();
          } else if (resolveManifestUrl(activeCreds, cfg)) {
            activeAutoUpdater.start({
              initialDelayMs: UPDATE_CHECK_DELAY_MS,
              intervalMs: UPDATE_CHECK_INTERVAL_MS,
            });
          }
        }
        refreshUsageUi();
      }),
    );
  }

  // Refresh workspace attribution cache when folders or active editor repo change
  if (vscode.workspace && typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        if (workspaceAttributionResolver) {
          workspaceAttributionResolver.clearCache();
        }
        if (usageViewProvider) {
          usageViewProvider.refresh();
        }
      }),
    );
  }
  if (vscode.workspace && typeof vscode.workspace.onDidGrantWorkspaceTrust === 'function') {
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        if (workspaceAttributionResolver) {
          workspaceAttributionResolver.clearCache();
        }
        if (usageViewProvider) {
          usageViewProvider.refresh();
        }
      }),
    );
  }
  if (vscode.window && typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        if (!workspaceAttributionResolver || !usageViewProvider) return;
        const attr = workspaceAttributionResolver.getAttribution();
        const nextRepo = attr && attr.enabled ? attr.repoSlug : null;
        if (nextRepo !== lastRenderedRepoSlug) {
          lastRenderedRepoSlug = nextRepo;
          usageViewProvider.refresh();
        }
      }),
    );
  }

  // Register URI handler for antigravity://antigravity-gateway.agy-connect/enroll?...
  const uriHandlerDisposable = vscode.window.registerUriHandler({
    async handleUri(uri) {
      const cfg = getExtensionConfig();
      let parsed;
      try {
        parsed = parseEnrollUri(uri, {
          trustedBrokerHosts: cfg.trustedBrokerHosts,
          requirePinnedHost: cfg.requirePinnedHost,
          allowInsecureLocalhost: false,
        });
      } catch (err) {
        const errCode = err && typeof err.code === 'string' ? ` [${err.code}]` : '';
        vscode.window.showErrorMessage(
          `${BRAND_NAME} rejected enrollment link${errCode}: ${err instanceof Error ? err.message : String(err)}`,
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
    vscode.commands.registerCommand('agyConnect.connect', () =>
      !lastAuthError && activeCreds && ((activeProxy && activeProxy.isRunning) || externalDaemonHealthy)
        ? handleConnectMenu(context)
        : handleSignInFromExtension(context),
    ),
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
      handleRefreshUsage(context, { force: true, animate: true }),
    ),
    vscode.commands.registerCommand('agyConnect.requestTopUp', (opts) =>
      handleRequestTopUp(context, opts),
    ),
    vscode.commands.registerCommand('agyConnect.verifyRoute', (opts) =>
      handleVerifyRoute(context, opts),
    ),
    vscode.commands.registerCommand('agyConnect.restartAntigravity', (opts) =>
      handleRestartAntigravity(context, opts),
    ),
    vscode.commands.registerCommand('agyConnect.openCopilotChat', () =>
      handleOpenCopilotChat(context),
    ),
    vscode.commands.registerCommand('agyConnect.startCopilotCli', () =>
      handleStartCopilotCli(context),
    ),
    vscode.commands.registerCommand('agyConnect.openClaudeCode', () =>
      handleOpenClaudeCode(context),
    ),
    vscode.commands.registerCommand('agyConnect.openCodex', () =>
      handleOpenCodex(context),
    ),
    vscode.commands.registerCommand('agyConnect.installAntigravity', () =>
      handleInstallAntigravity(),
    ),
    vscode.commands.registerCommand('agyConnect.checkForUpdates', () =>
      handleCheckForUpdates(context, { interactive: true }),
    ),
  );

  // On startup:
  // 1. If credentials exist in SecretStorage, check if a standalone agy-connect daemon
  //    is already healthy with matching deviceId; otherwise auto-start in-process loopbackProxy.
  // 2. If SecretStorage is empty (e.g. developer enrolled via CLI `agy-connect login` or MDM),
  //    probe 127.0.0.1:<port> using ~/.gemini/config/config.json FIRST and adopt the running
  //    CLI/MDM daemon seamlessly instead of showing "Disconnected" or colliding on port 8787.
  let startupCreds = null;
  try {
    if (afterRestart) {
      await writeGlobalState(context, AFTER_RESTART_STATE_KEY, undefined);
    }
    const existingCreds = justSignedOut ? null : await loadStoredCredentials(context);
    startupCreds = existingCreds;
    // A running agy-connect CLI daemon that owns config.json keeps it
    const cliDaemon =
      existingCreds && isConfigOwnedByCli(startupHomeDir)
        ? await adoptExternalDaemonIfRunning(context, {
            homeDir: startupHomeDir,
            allowInsecureLocalhost: Boolean(options.allowInsecureLocalhost),
          })
        : { adopted: false };
    if (cliDaemon.adopted && cliDaemon.creds.deviceId === existingCreds.deviceId) {
      activeCreds = existingCreds;
    }
    if (existingCreds) {
      if (!cliDaemon.adopted) {
        const started = await ensureLoopbackProxyRunning(context, existingCreds, null, 0, {
          homeDir: startupHomeDir,
          allowedModels: getCachedAllowedModels(context, activeProfileName),
          siblingWatchIntervalMs: options.siblingWatchIntervalMs,
        });
        if (started.externalDaemon && !started.adoptedSibling && prepared) {
          // The CLI daemon has its own key, so the settings we wrote do not fit it
          prepared = false;
          restoreConfigIfLastWindow(startupHomeDir);
        }
      }
      await reconcileAntigravity(context, {
        mode: 'gateway',
        reason: 'startup',
        homeDir: startupHomeDir,
      });
      if (afterRestart === 'connected' || afterRestart === 'no_models') {
        if (afterRestart === 'no_models') routingState.modelCount = 0;
        refreshUsageUi();
        vscode.window.showInformationMessage(describeSignIn(existingCreds));
        handleOpenUsageMonitor(context, { refresh: false }).catch(() => {});
      }

      scheduleBackgroundVerify(context, {
        homeDir: startupHomeDir,
        delayMs: options.backgroundVerifyDelayMs,
      });
    } else {
      if (prepared) {
        restoreConfigIfLastWindow(startupHomeDir);
        await writeGlobalState(context, SAVED_SESSION_STATE_KEY, null);
        await reconcileAntigravity(context, {
          mode: 'native',
          reason: 'startup',
          homeDir: startupHomeDir,
        });
      }
      const adopted = await adoptExternalDaemonIfRunning(context, {
        homeDir: startupHomeDir,
        allowInsecureLocalhost: Boolean(options.allowInsecureLocalhost),
      });
      if (adopted && adopted.adopted) {
        startupCreds = adopted.creds;
        try {
          const runtime = await antigravityBridge.detectRuntime(vscode);
          if (runtime && runtime.targetLabel) {
            routingState.targetLabel = runtime.targetLabel;
          }
        } catch {
          // Ignore runtime detection errors
        }
        scheduleBackgroundVerify(context, {
          homeDir: startupHomeDir,
          delayMs: options.backgroundVerifyDelayMs,
        });
      } else {
        if (readSavedSession(context)) await writeGlobalState(context, SAVED_SESSION_STATE_KEY, null);
        activeClaudeCodeSettings = null;
        claudeCodeStatus = null;
        activeCodexSettings = null;
        codexStatus = null;
        clearClaudeCodeIfUnheld(startupHomeDir);
        clearCodexIfUnheld(startupHomeDir);
        clearCopilotCliIfUnheld(startupHomeDir);
        await leaveCopilot(context);
      }
    }
  } catch (err) {
    const cfg = getExtensionConfig();
    updateStatusBar('disconnected', null, cfg.localPort);
    vscode.window.showWarningMessage(
      `${BRAND_NAME} could not auto-start local DPoP proxy: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (prepared && !isExtensionConnected()) {
      restoreConfigIfLastWindow(startupHomeDir);
      await reconcileAntigravity(context, {
        mode: 'native',
        reason: 'startup',
        homeDir: startupHomeDir,
      }).catch(() => {});
    }
  }
  startRoutingWatch(context, options.routingWatchIntervalMs || options.siblingWatchIntervalMs);

  // Verified in-IDE .vsix auto-updater (10s after activation + every 6h; cleaned up on deactivate).
  if (activeAutoUpdater) {
    activeAutoUpdater.dispose();
  }
  reloadPromptShownVersion = null;
  activeAutoUpdater = createExtensionAutoUpdater(context, {
    homeDir: startupHomeDir,
    startupCreds,
    allowInsecureLocalhost: Boolean(options.allowInsecureLocalhost),
    pinnedPublicKeyB64: options.pinnedPublicKeyB64,
    fetchManifest: options.fetchManifest,
    fetchBuffer: options.fetchBuffer,
    downloadVsix: options.downloadVsix,
    installExtensionFn: options.installExtensionFn,
  });
  const startupCfg = getExtensionConfig({ context });
  const manifestUrlCandidate = resolveManifestUrl(activeCreds || startupCreds, startupCfg);
  if (manifestUrlCandidate && startupCfg.autoUpdate !== 'off') {
    activeAutoUpdater.start({
      initialDelayMs:
        typeof options.updateCheckDelayMs === 'number'
          ? options.updateCheckDelayMs
          : UPDATE_CHECK_DELAY_MS,
      intervalMs:
        typeof options.updateCheckIntervalMs === 'number'
          ? options.updateCheckIntervalMs
          : UPDATE_CHECK_INTERVAL_MS,
    });
  }
}

async function deactivate() {
  sessionGeneration += 1;
  terminalRevocationInFlight = null;
  stopBackgroundVerifyTimer();
  stopOwnerLeaseHeartbeat();
  stopSiblingProxyWatcher();
  ownerLeaseHeartbeatIntervalMs = OWNER_LEASE_HEARTBEAT_INTERVAL_MS;
  if (activePendingSignIn && typeof activePendingSignIn.cancel === 'function') {
    activePendingSignIn.cancel();
  }
  activePendingSignIn = null;
  activeBundledDefaultsPath = DEFAULT_BUNDLED_DEFAULTS_PATH;
  activeManagedSettingsPath = undefined;
  activeManagedSettingsExpectedUid = 0;
  setVscodeHttpProxyConfig(null);
  if (updateCheckTimer) {
    clearTimeout(updateCheckTimer);
    updateCheckTimer = null;
  }
  if (activeAutoUpdater) {
    activeAutoUpdater.dispose();
    activeAutoUpdater = null;
  }
  stopCopilot();
  clearReloadPromptTimer();
  reloadPromptShownVersion = null;
  reloadPromptLastShownAt = 0;
  checkingUpdatesInteractively = false;
  serverBehindNotifiedKey = null;
  activeCopilotSettings = null;
  activeClaudeCodeSettings = null;
  claudeCodeStatus = null;
  activeCodexSettings = null;
  codexStatus = null;
  cachedCodexModels = null;
  codexModelsRefreshPromise = null;
  lastBrokerModelIdsByProfile = new Map();
  externalDaemonStopped = false;
  cliTakeoverPending = false;
  lastRefreshFailure = null;
  updateCheckDoneThisSession = false;

  // Layer 1 — Synchronous Lease-Protected Auto-Restore BEFORE awaiting proxy shutdown.
  // Preserves SecretStorage so closing/disabling VS Code restores native default models
  // immediately while re-opening/re-enabling reconnects automatically.
  stopRoutingWatch();
  const leaseHomeDir = activeLeaseHomeDir || activeHomeDir;
  const usesCliDaemon = externalDaemonHealthy && !adoptedSiblingProxy;
  if (
    leaseHomeDir &&
    activeWindowId &&
    (hasActiveLease || activeProxy || adoptedSiblingProxy) &&
    !usesCliDaemon
  ) {
    if (keepConfigOnDeactivate) {
      // We are restarting the extensions ourselves; Antigravity must find the gateway settings
      releaseWindowLease(leaseHomeDir);
    } else {
      restoreConfigIfLastWindow(leaseHomeDir);
      if (!isManagedByExtension({ homeDir: leaseHomeDir })) {
        clearOtlpEnvironmentCollection(activeExtensionContext);
      }
    }
  }
  clearWindowRestart();
  hasActiveLease = false;
  activeLeaseHomeDir = null;
  adoptedSiblingProxy = false;
  loadedRouting = null;
  promptedRouting = undefined;
  lastSeenRouting = undefined;

  activeProfileName = DEFAULT_PROFILE_NAME;
  await stopActiveProxy();
  activeCreds = null;
  activeLocalSecret = null;
  workspaceAttributionResolver = null;
  lastRenderedRepoSlug = null;
  activeExtensionContext = null;
  lastAuthError = null;
  latestUsageSnapshot = null;
  usagePanelVisible = false;
  lastUpstreamAlertByKey = new Map();
  lastBudgetUpstreamAlertByScope = new Map();
  pendingTopUpIdsByStore = new WeakMap();
  notifiedTopUpDecisionsByStore = new WeakMap();
  refreshedApprovedTopUpIds = new Set();
  externalAlertEvaluator.reset();
  routingState = createDefaultRoutingState();
  extensionSelfObserved = false;
  uninstallCleanupTriggered = false;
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
  SELF_EXTENSION_ID,
  LEGACY_EXTENSION_ID,
  CREDENTIALS_SECRET_KEY,
  PROFILES_SECRET_KEY,
  LOCAL_SECRET_KEY,
  LAST_PORTAL_URL_STATE_KEY,
  CACHED_ALLOWED_MODELS_STATE_KEY,
  SAVED_SESSION_STATE_KEY,
  AFTER_RESTART_STATE_KEY,
  TOPUP_DECISION_NOTIFIED_STATE_KEY,
  TOPUP_PENDING_IDS_STATE_KEY,
  DEFAULT_PROFILE_NAME,
  PROFILE_NAME_RE,
  CLI_TEST_COMMAND,
  TERMINAL_REVOCATION_ERROR_CODES,
  isTerminalRevocationError,
  formatTerminalRevocationNotice,
  isExtensionConnected,
  handleLiveUninstallDetected,
  handleTerminalRevocation,
  handleStatus,
  getLastAuthError: () => lastAuthError,
  waitForTerminalRevocation: () => terminalRevocationInFlight,
  loadBundledDefaults,
  getDefaultManagedSettingsPath,
  loadManagedExtensionSettings,
  intersectTrustedBrokerHosts,
  readApplicationOnlySetting,
  deriveOtlpKey,
  computeHealthProof,
  getExtensionConfig,
  generatePkcePair,
  deriveBrokerUrlFromPortal,
  buildPortalConnectUrl,
  buildPortalUsageUrl,
  openPortalInBrowser,
  finalizeEnrolledCredentials,
  resolveDevicePollRetryAfterMs,
  handleSignInFromExtension,
  handleOpenTestTerminal,
  handleCopyTestCommand,
  getActivePendingSignIn: () => activePendingSignIn,
  getActiveLocalSecret: () => activeLocalSecret,
  getAutoUpdateState,
  getRoutingState: () => ({ ...routingState, modelIds: [...routingState.modelIds] }),
  getActiveWindowId: () => activeWindowId,
  OWNER_LEASE_HEARTBEAT_INTERVAL_MS,
  ROUTING_LOCK_WAIT_MS,
  isOwnerLeaseHeartbeatActive: () => ownerLeaseHeartbeatTimer !== null,
  createExtensionAutoUpdater,
  notifyUpdateInstalledReloadRequired,
  handleCheckForUpdates,
  handleInstallPendingUpdate,
  getCachedAllowedModels,
  saveCachedAllowedModels,
  clearCachedAllowedModels,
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
  fetchExternalDaemonVerifyRoute,
  probeLocalHealth,
  completeBootstrapEnrollment,
  revokeDeviceBestEffort,
  ensureLoopbackProxyRunning,
  adoptExternalDaemonIfRunning,
  applyOtlpEnvironmentCollection,
  clearOtlpEnvironmentCollection,
  syncOtlpTelemetryEnvironment,
  performEnrollment,
  handleConnectWithCode,
  handleRevert,
  handleOpenUsageMonitor,
  handleRefreshUsage,
  handleRequestTopUp,
  handleVerifyRoute,
  handleRestartAntigravity,
  handleInstallAntigravity,
  handleOpenClaudeCode,
  handleOpenCodex,
  handleUpstreamAlert,
  maybeNotifyThresholdAlert,
  maybeNotifyTopUpDecision,
  recordPendingTopUpRequestId,
  computeDaysUntilEndOfMonth,
  buildTopUpPortalUrl,
  submitTopUpViaLocalDaemon,
  submitBrokerTopUp,
  normalizeTopUpScopeType,
};
