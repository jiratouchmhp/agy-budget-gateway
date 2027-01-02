'use strict';

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_LEASE_HEARTBEAT_TTL_MS = 5 * 60 * 1000;
let cachedBootId = undefined;

/**
 * Reads an OS boot identifier stable across NTP clock jumps:
 * - Linux: `/proc/sys/kernel/random/boot_id`
 * - macOS: `sysctl -n kern.bootsessionuuid` (falls back to `kern.boottime`)
 * - Other platforms (e.g. Windows): `null` (caller falls back to heartbeat TTL + hostname)
 *
 * @param {{ platform?: string, readFileSyncFn?: typeof fs.readFileSync, execFileSyncFn?: typeof childProcess.execFileSync }} [options]
 * @returns {string | null}
 */
function getHostBootId(options = null) {
  const isDefault = !options || Object.keys(options).length === 0;
  if (isDefault && cachedBootId !== undefined) {
    return cachedBootId;
  }
  const platform = (options && options.platform) || process.platform;
  const readFileSyncFn = (options && options.readFileSyncFn) || fs.readFileSync;
  const execFileSyncFn = (options && options.execFileSyncFn) || childProcess.execFileSync;
  let bootId = null;
  try {
    if (platform === 'linux') {
      const raw = String(readFileSyncFn('/proc/sys/kernel/random/boot_id', 'utf8') || '').trim();
      if (raw) bootId = raw.toLowerCase();
    } else if (platform === 'darwin') {
      try {
        const uuid = String(
          execFileSyncFn('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
            encoding: 'utf8',
            timeout: 2000,
          }) || '',
        ).trim();
        if (uuid) bootId = uuid.toLowerCase();
      } catch {
        const bt = String(
          execFileSyncFn('/usr/sbin/sysctl', ['-n', 'kern.boottime'], {
            encoding: 'utf8',
            timeout: 2000,
          }) || '',
        ).trim();
        const match = bt.match(/sec\s*=\s*(\d+)/);
        if (match) bootId = `boottime:${match[1]}`;
      }
    }
  } catch {
    bootId = null;
  }
  if (isDefault) {
    cachedBootId = bootId;
  }
  return bootId;
}

function resetHostBootIdCacheForTests() {
  cachedBootId = undefined;
}

/**
 * Returns the directory storing per-window VS Code session lease files:
 * `~/.config/antigravity/vscode-leases`.
 *
 * @param {string} [homeDir=os.homedir()]
 * @returns {string}
 */
function getLeaseDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.config', 'antigravity', 'vscode-leases');
}

/**
 * Sanitizes a VS Code window/session identifier into a path-safe filename segment.
 *
 * @param {unknown} windowId
 * @returns {string}
 */
function sanitizeWindowId(windowId) {
  const cleaned = String(windowId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/^_+/, '')
    .slice(0, 80);
  return cleaned || 'default';
}

/**
 * Validates that a PID is a positive integer.
 *
 * @param {unknown} pid
 * @returns {number}
 */
function assertValidPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID for session lease: ${String(pid)}`);
  }
  return pid;
}

/**
 * Builds the deterministic lease file path `<pid>-<safeWindowId>.json`.
 *
 * @param {string} homeDir
 * @param {number} pid
 * @param {unknown} windowId
 * @returns {string}
 */
function getLeaseFilePath(homeDir, pid, windowId) {
  const validPid = assertValidPid(pid);
  const safeWindowId = sanitizeWindowId(windowId);
  return path.join(getLeaseDir(homeDir), `${validPid}-${safeWindowId}.json`);
}

/**
 * Synchronously checks whether a process PID is alive via signal 0.
 * Returns `true` on success or `EPERM`, and `false` on `ESRCH` or invalid PIDs.
 *
 * @param {unknown} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') {
      return true;
    }
    if (err && err.code === 'ESRCH') {
      return false;
    }
    return false;
  }
}

/**
 * Atomically writes a lease file with `0o700` directory and `0o600` file permissions.
 *
 * @param {string} targetPath
 * @param {string} content
 */
function writeLeaseFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on restricted filesystems
    }
  }
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { mode: 0o600 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

function unlinkSilent(filePath) {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    return false;
  }
}

function rmdirIfEmptySilent(dirPath) {
  try {
    fs.rmdirSync(dirPath);
    return true;
  } catch {
    return false;
  }
}

function parseLeaseTimestampMs(parsed) {
  const rawTs = parsed.heartbeatAt ?? parsed.updatedAt ?? parsed.startedAt ?? parsed.createdAt ?? parsed.acquiredAt;
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const ms = Date.parse(rawTs);
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs;
  }
  return NaN;
}

/**
 * Reads all `*.json` lease files in the lease directory, deletes corrupted, prior-boot,
 * stale-heartbeat (for cross-host or boot-ID-less leases), or dead-PID lease files
 * synchronously, and returns the array of currently alive lease objects.
 *
 * Uses OS boot ID + hostname/heartbeat instead of `now - os.uptime()` so NTP forward
 * clock jumps never prune live leases and shared NFS `$HOME` PIDs are not mischecked.
 *
 * @param {{
 *   homeDir?: string,
 *   isPidAliveFn?: (pid: number) => boolean,
 *   nowFn?: () => number,
 *   bootId?: string | null,
 *   hostname?: string,
 *   heartbeatTtlMs?: number
 * }} [options={}]
 * @returns {Array<{
 *   pid: number,
 *   windowId: string,
 *   port: number | null,
 *   deviceId: string,
 *   ownsProxy: boolean,
 *   hostname: string | null,
 *   bootId: string | null,
 *   heartbeatAt: string | null,
 *   acquiredAt: string | null
 * }>}
 */
function pruneDeadLeases({
  homeDir = os.homedir(),
  isPidAliveFn = isPidAlive,
  nowFn = Date.now,
  bootId = undefined,
  hostname = undefined,
  heartbeatTtlMs = DEFAULT_LEASE_HEARTBEAT_TTL_MS,
} = {}) {
  const leaseDir = getLeaseDir(homeDir);
  const checkPid = typeof isPidAliveFn === 'function' ? isPidAliveFn : isPidAlive;
  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  const currentBootId = bootId !== undefined ? bootId : getHostBootId();
  const currentHostname =
    typeof hostname === 'string' && hostname.trim() ? hostname.trim() : os.hostname();
  const ttlMs =
    typeof heartbeatTtlMs === 'number' && Number.isFinite(heartbeatTtlMs) && heartbeatTtlMs > 0
      ? heartbeatTtlMs
      : DEFAULT_LEASE_HEARTBEAT_TTL_MS;

  let entries;
  try {
    entries = fs.readdirSync(leaseDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return [];
    }
    throw err;
  }

  const liveLeases = [];
  for (const entry of entries) {
    if (entry.startsWith('.') || !entry.endsWith('.json')) {
      continue;
    }
    const fullPath = path.join(leaseDir, entry);
    let raw;
    try {
      raw = fs.readFileSync(fullPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        continue;
      }
      unlinkSilent(fullPath);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      unlinkSilent(fullPath);
      continue;
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      unlinkSilent(fullPath);
      continue;
    }

    const leaseHostname =
      typeof parsed.hostname === 'string' && parsed.hostname.trim() ? parsed.hostname.trim() : null;
    const leaseBootId =
      typeof parsed.bootId === 'string' && parsed.bootId.trim()
        ? parsed.bootId.trim().toLowerCase()
        : null;
    const sameHost = !leaseHostname || !currentHostname || leaseHostname === currentHostname;

    if (!sameHost) {
      // Different host (e.g. shared NFS $HOME): local PID is meaningless; rely on heartbeat TTL.
      const leaseTsMs = parseLeaseTimestampMs(parsed);
      if (!Number.isFinite(leaseTsMs) || !Number.isFinite(nowMs) || nowMs - leaseTsMs > ttlMs) {
        unlinkSilent(fullPath);
        continue;
      }
    } else {
      // Same host: prune leases from a previous OS boot using immutable boot ID (immune to NTP jumps).
      if (leaseBootId && currentBootId && leaseBootId !== String(currentBootId).toLowerCase()) {
        unlinkSilent(fullPath);
        continue;
      }
      // Without a host boot ID (e.g. Windows), fall back to heartbeat TTL when recorded.
      if (!currentBootId && (parsed.heartbeatAt !== undefined || parsed.updatedAt !== undefined)) {
        const leaseTsMs = parseLeaseTimestampMs(parsed);
        if (Number.isFinite(leaseTsMs) && Number.isFinite(nowMs) && nowMs - leaseTsMs > ttlMs) {
          unlinkSilent(fullPath);
          continue;
        }
      }

      let alive = false;
      try {
        alive = Boolean(checkPid(parsed.pid));
      } catch {
        alive = false;
      }

      if (!alive) {
        unlinkSilent(fullPath);
        continue;
      }
    }

    liveLeases.push({
      pid: parsed.pid,
      windowId: typeof parsed.windowId === 'string' ? parsed.windowId : '',
      port:
        Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
          ? parsed.port
          : null,
      deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
      ownsProxy: Boolean(parsed.ownsProxy),
      hostname: leaseHostname,
      bootId: leaseBootId,
      heartbeatAt: typeof parsed.heartbeatAt === 'string' ? parsed.heartbeatAt : null,
      acquiredAt: typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt : null,
    });
  }

  return liveLeases;
}

/**
 * Synchronously writes an atomic lease file for this VS Code window and prunes dead leases.
 *
 * @param {{
 *   homeDir?: string,
 *   windowId: string,
 *   pid?: number,
 *   port?: number | null,
 *   deviceId?: string,
 *   ownsProxy?: boolean,
 *   isPidAliveFn?: (pid: number) => boolean
 * }} options
 * @returns {{
 *   leasePath: string,
 *   activeLeases: Array<object>,
 *   activeProxyOwners: Array<object>
 * }}
 */
function acquireSessionLease({
  homeDir = os.homedir(),
  windowId,
  pid = process.pid,
  port = null,
  deviceId = '',
  ownsProxy = false,
  hostname = undefined,
  bootId = undefined,
  nowFn = Date.now,
  isPidAliveFn = isPidAlive,
} = {}) {
  const validPid = assertValidPid(pid);
  const normalizedWindowId = String(windowId ?? '').trim() || sanitizeWindowId(windowId);
  const leasePath = getLeaseFilePath(homeDir, validPid, normalizedWindowId);
  const normalizedPort =
    Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  const nowIso = new Date(typeof nowFn === 'function' ? nowFn() : Date.now()).toISOString();
  const resolvedHost =
    typeof hostname === 'string' && hostname.trim() ? hostname.trim() : os.hostname();
  const resolvedBootId = bootId !== undefined ? bootId : getHostBootId();

  const leaseRecord = {
    pid: validPid,
    windowId: normalizedWindowId,
    port: normalizedPort,
    deviceId: typeof deviceId === 'string' ? deviceId : String(deviceId || ''),
    ownsProxy: Boolean(ownsProxy),
    hostname: resolvedHost,
    ...(resolvedBootId ? { bootId: resolvedBootId } : {}),
    heartbeatAt: nowIso,
    updatedAt: nowIso,
    acquiredAt: nowIso,
  };

  writeLeaseFileAtomic(leasePath, `${JSON.stringify(leaseRecord, null, 2)}\n`);

  const activeLeases = pruneDeadLeases({
    homeDir,
    isPidAliveFn,
    nowFn,
    bootId: resolvedBootId,
    hostname: resolvedHost,
  });
  const activeProxyOwners = activeLeases.filter((lease) => lease.ownsProxy);

  return {
    leasePath,
    activeLeases,
    activeProxyOwners,
  };
}

/**
 * Updates `heartbeatAt` / `updatedAt` on an existing session lease file.
 */
function refreshSessionLeaseHeartbeat({
  homeDir = os.homedir(),
  windowId,
  pid = process.pid,
  nowFn = Date.now,
} = {}) {
  const validPid = assertValidPid(pid);
  const normalizedWindowId = String(windowId ?? '').trim() || sanitizeWindowId(windowId);
  const leasePath = getLeaseFilePath(homeDir, validPid, normalizedWindowId);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const nowIso = new Date(typeof nowFn === 'function' ? nowFn() : Date.now()).toISOString();
  parsed.heartbeatAt = nowIso;
  parsed.updatedAt = nowIso;
  writeLeaseFileAtomic(leasePath, `${JSON.stringify(parsed, null, 2)}\n`);
  return true;
}

/**
 * Synchronously releases this VS Code window's lease file, prunes dead leases, and removes
 * the lease directory silently if empty. Designed to finish in <5ms during `deactivate()`.
 *
 * @param {{
 *   homeDir?: string,
 *   windowId: string,
 *   pid?: number,
 *   isPidAliveFn?: (pid: number) => boolean
 * }} options
 * @returns {{
 *   released: boolean,
 *   remainingActiveLeases: number,
 *   remainingProxyOwners: number,
 *   activeLeases: Array<object>
 * }}
 */
function releaseSessionLease({
  homeDir = os.homedir(),
  windowId,
  pid = process.pid,
  isPidAliveFn = isPidAlive,
} = {}) {
  const validPid = assertValidPid(pid);
  const normalizedWindowId = String(windowId ?? '').trim() || sanitizeWindowId(windowId);
  const leasePath = getLeaseFilePath(homeDir, validPid, normalizedWindowId);

  try {
    fs.unlinkSync(leasePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  const live = pruneDeadLeases({ homeDir, isPidAliveFn });
  if (live.length === 0) {
    rmdirIfEmptySilent(getLeaseDir(homeDir));
  }

  return {
    released: true,
    remainingActiveLeases: live.length,
    remainingProxyOwners: live.filter((lease) => lease.ownsProxy).length,
    activeLeases: live,
  };
}

/**
 * Synchronously clears all `.json` lease files in the lease directory and removes
 * the directory if empty (never throws on ENOENT).
 *
 * @param {{ homeDir?: string }} [options={}]
 * @returns {{ clearedCount: number }}
 */
function clearAllSessionLeases({ homeDir = os.homedir() } = {}) {
  const leaseDir = getLeaseDir(homeDir);
  let entries;
  try {
    entries = fs.readdirSync(leaseDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { clearedCount: 0 };
    }
    throw err;
  }

  let clearedCount = 0;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) {
      continue;
    }
    const fullPath = path.join(leaseDir, entry);
    if (unlinkSilent(fullPath)) {
      clearedCount += 1;
    }
  }

  rmdirIfEmptySilent(leaseDir);
  return { clearedCount };
}

module.exports = {
  DEFAULT_LEASE_HEARTBEAT_TTL_MS,
  getHostBootId,
  resetHostBootIdCacheForTests,
  getLeaseDir,
  sanitizeWindowId,
  getLeaseFilePath,
  isPidAlive,
  pruneDeadLeases,
  acquireSessionLease,
  refreshSessionLeaseHeartbeat,
  releaseSessionLease,
  clearAllSessionLeases,
};
