'use strict';

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WINDOWS_SID_RE = /^S-1-\d+(?:-\d+)+$/;
const WINDOWS_SYSTEM_SID = '*S-1-5-18';
const WINDOWS_ADMINS_SID = '*S-1-5-32-544';
const NODE_PRINT_KEY_SCRIPT =
  "const f=require('node:fs');console.log(f.readFileSync(process.argv[1],'utf8').trim()+'.'+Buffer.from(process.cwd()).toString('base64url'))";
// Reject control chars, cmd.exe `%` expansion, `"`, and PowerShell Unicode single-quote delimiters.
const UNSAFE_WINDOWS_KEY_PATH_RE = /[\0\r\n"%\u2018\u2019\u201A\u201B]/;
const UNSAFE_WINDOWS_ARG_RE = /[\0\r\n%\u2018\u2019\u201A\u201B]/;
// Characters that break `cmd.exe /c "<path>"` quote preservation when unescaped.
const UNSAFE_WINDOWS_CMD_WRAPPER_PATH_RE = /[&<>()@^|;]/;
let cachedWindowsCurrentUserSid = null;

/**
 * Resolves the current Windows user's SID via `whoami.exe /user /fo csv /nh`.
 * Uses full System32 path to avoid CWD hijacking and works on all Windows locales.
 * Caches the resolved SID in memory for default `execFileSync` + `process.env` calls
 * so repeated `writeFileAtomic` calls do not spawn `whoami.exe` every time.
 * @param {{ execFileSyncFn?: typeof childProcess.execFileSync, env?: Record<string, string | undefined>, bypassCache?: boolean }} [options={}]
 * @returns {string}
 */
function resolveWindowsCurrentUserSid(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const hasCustomExec =
    typeof opts.execFileSyncFn === 'function' && opts.execFileSyncFn !== childProcess.execFileSync;
  const hasCustomEnv = opts.env !== undefined && opts.env !== process.env;
  const useCache = !hasCustomExec && !hasCustomEnv && opts.bypassCache !== true;
  if (useCache && cachedWindowsCurrentUserSid) {
    return cachedWindowsCurrentUserSid;
  }
  const execFileSyncFn = opts.execFileSyncFn || childProcess.execFileSync;
  const env = opts.env || process.env;
  const systemRoot =
    env && typeof env.SystemRoot === 'string' && env.SystemRoot.trim()
      ? env.SystemRoot.trim()
      : 'C:\\Windows';
  const whoamiExe = path.win32.join(systemRoot, 'System32', 'whoami.exe');
  const raw = execFileSyncFn(whoamiExe, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  const line = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) {
    throw new Error('whoami.exe returned empty output while resolving Windows user SID');
  }
  const match = line.match(/"([^"]*)"\s*,\s*"([^"]*)"/);
  const sid = match ? match[2].trim() : line.split(',').pop().replace(/^"|"$/g, '').trim();
  if (!WINDOWS_SID_RE.test(sid)) {
    throw new Error(`whoami.exe returned unexpected SID format: "${sid}"`);
  }
  if (useCache) {
    cachedWindowsCurrentUserSid = sid;
  }
  return sid;
}

function resetWindowsCurrentUserSidCacheForTests() {
  cachedWindowsCurrentUserSid = null;
}

/**
 * Locks a Windows file or directory to SYSTEM, Built-in Administrators, and the current user
 * using language-neutral well-known SIDs (`*S-1-5-18`, `*S-1-5-32-544`, `*<userSid>`) via full-path
 * `icacls.exe`, failing closed (throwing) if `icacls.exe` exits non-zero.
 *
 * @param {string} targetPath
 * @param {{
 *   isDirectory?: boolean,
 *   userSid?: string,
 *   execFileSyncFn?: typeof childProcess.execFileSync,
 *   env?: Record<string, string | undefined>
 * }} [options={}]
 */
function lockWindowsFileOwnerAcl(targetPath, options = {}) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('lockWindowsFileOwnerAcl requires a targetPath');
  }
  const execFileSyncFn = options.execFileSyncFn || childProcess.execFileSync;
  const env = options.env || process.env;
  const systemRoot =
    env && typeof env.SystemRoot === 'string' && env.SystemRoot.trim()
      ? env.SystemRoot.trim()
      : 'C:\\Windows';
  const icaclsExe = path.win32.join(systemRoot, 'System32', 'icacls.exe');
  const userSid =
    typeof options.userSid === 'string' && WINDOWS_SID_RE.test(options.userSid.trim())
      ? options.userSid.trim()
      : resolveWindowsCurrentUserSid({ execFileSyncFn, env });
  const grant = options.isDirectory ? '(OI)(CI)(F)' : '(F)';
  const args = [
    targetPath,
    '/inheritance:r',
    '/grant:r',
    `${WINDOWS_SYSTEM_SID}:${grant}`,
    `${WINDOWS_ADMINS_SID}:${grant}`,
    `*${userSid}:${grant}`,
  ];
  try {
    execFileSyncFn(icaclsExe, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
  } catch (err) {
    const code = err && typeof err.status === 'number' ? err.status : 'unknown';
    const msg = err instanceof Error ? err.message : String(err);
    throw Object.assign(
      new Error(`icacls.exe failed to restrict ACL on ${targetPath} (exit ${code}): ${msg}`),
      { code: 'WINDOWS_ACL_FAILED', exitCode: code },
    );
  }
}

/**
 * Atomically writes a file with restrictive permissions (`0600` file, `0700` parent dir).
 * - Never follows symlinks when creating the temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`).
 * - When `options.noFollow === true`, refuses to overwrite/follow a symlink at `targetPath`.
 * - On POSIX, tightens an existing directory to `0o700` when `dirMode === 0o700` (never chmods `$HOME`).
 * - On Windows, enforces language-neutral SID ACLs via `icacls.exe` before rename when group/other bits are 0.
 *
 * @param {string} targetPath
 * @param {Buffer | string} content
 * @param {number} [fileMode=0o600]
 * @param {number} [dirMode=0o700]
 * @param {{ noFollow?: boolean, platform?: string, lockWindowsAclFn?: typeof lockWindowsFileOwnerAcl }} [options={}]
 */
function writeFileAtomic(targetPath, content, fileMode = 0o600, dirMode = 0o700, options = {}) {
  const platform = options.platform || process.platform;
  const dir = path.dirname(targetPath);
  const dirExisted = fs.existsSync(dir);
  if (options.noFollow === true && dirExisted) {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink()) {
      throw Object.assign(new Error(`Refusing to write inside symlinked directory: ${dir}`), {
        code: 'SYMLINK_FORBIDDEN',
      });
    }
  }
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  if (platform !== 'win32') {
    if (dirMode === 0o700) {
      let homeResolved = '';
      try {
        homeResolved = path.resolve(os.homedir());
      } catch {
        homeResolved = '';
      }
      if (!homeResolved || path.resolve(dir) !== homeResolved) {
        try {
          const curMode = fs.lstatSync(dir).mode & 0o777;
          // Only tighten group/other bits; never add owner write bits to an intentionally read-only dir.
          if ((curMode & 0o077) !== 0) {
            fs.chmodSync(dir, curMode & 0o700);
          }
        } catch {
          // Ignore chmod failures on restricted filesystems
        }
      }
    }
  } else if (!dirExisted && (dirMode & 0o077) === 0) {
    const lockFn = options.lockWindowsAclFn || lockWindowsFileOwnerAcl;
    lockFn(dir, { isDirectory: true });
  }

  if (options.noFollow === true) {
    try {
      const targetStat = fs.lstatSync(targetPath);
      if (targetStat.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Refusing to follow symlink when writing file: ${targetPath}`),
          { code: 'SYMLINK_FORBIDDEN' },
        );
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, openFlags, fileMode);
    fs.writeFileSync(fd, content);
    if (platform !== 'win32') {
      fs.fchmodSync(fd, fileMode);
    }
    fs.closeSync(fd);
    fd = null;
    if (platform === 'win32' && (fileMode & 0o077) === 0) {
      const lockFn = options.lockWindowsAclFn || lockWindowsFileOwnerAcl;
      lockFn(tmpPath, { isDirectory: false });
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Builds a Windows `cmd.exe`-safe command string that prints `<key>.<base64url(cwd)>`
 * using `process.execPath` (with `ELECTRON_RUN_AS_NODE=1` for Electron hosts) instead of
 * inline PowerShell, so PowerShell Constrained Language Mode (CLM) never breaks derived keys.
 *
 * @param {string} keyPath
 * @param {{ nodeExecPath?: string, agyConnectPath?: string, surface?: string }} [options={}]
 * @returns {string}
 */
function buildWindowsDerivedKeyShellCommand(keyPath, options = {}) {
  const key = String(keyPath ?? '');
  if (!key || UNSAFE_WINDOWS_KEY_PATH_RE.test(key) || key.endsWith('\\')) {
    throw new Error('Windows key path contains characters unsafe for command quoting');
  }
  if (typeof options.agyConnectPath === 'string' && options.agyConnectPath.trim()) {
    const bin = options.agyConnectPath.trim();
    if (UNSAFE_WINDOWS_KEY_PATH_RE.test(bin) || bin.endsWith('\\')) {
      throw new Error('Windows agy-connect path contains characters unsafe for command quoting');
    }
    const surface =
      typeof options.surface === 'string' && /^[a-z0-9-]+$/.test(options.surface)
        ? ` --surface ${options.surface}`
        : '';
    return `"${bin}" print-key${surface} --key-file "${key}"`;
  }
  const execPath = String(options.nodeExecPath || process.execPath || '');
  if (!execPath || UNSAFE_WINDOWS_KEY_PATH_RE.test(execPath) || execPath.endsWith('\\')) {
    throw new Error('Windows node executable path contains characters unsafe for command quoting');
  }
  return `set "ELECTRON_RUN_AS_NODE=1" && "${execPath}" -e "${NODE_PRINT_KEY_SCRIPT}" "${key}"`;
}

/**
 * Builds a Windows `{ command, args }` exec specification (no PowerShell, CLM-safe)
 * that prints `<key>.<base64url(cwd)>` using `agy-connect print-key`, `node.exe`, or — when
 * hosted inside Electron (`Code.exe`) — either an installed `agy-connect.exe` or a `0600`
 * (user-SID ACL'd) `.cmd` wrapper script invoked via `cmd.exe /d /c <wrapper>` with zero
 * inner double quotes (avoiding `CreateProcess` `\"` escaping inside `cmd.exe /d /s /c`).
 *
 * @param {string} keyPath
 * @param {{
 *   nodeExecPath?: string,
 *   agyConnectPath?: string | null,
 *   surface?: string,
 *   env?: Record<string, string | undefined>,
 *   runtimePlatform?: string,
 *   existsSyncFn?: (p: string) => boolean,
 *   wrapperPath?: string,
 *   writeWrapper?: boolean,
 *   lockWindowsAclFn?: typeof lockWindowsFileOwnerAcl
 * }} [options={}]
 * @returns {{ command: string, args: string[] }}
 */
function buildWindowsDerivedKeyExecArgs(keyPath, options = {}) {
  const key = String(keyPath ?? '');
  if (!key || UNSAFE_WINDOWS_ARG_RE.test(key)) {
    throw new Error('Windows key path contains characters unsafe for command execution');
  }
  const buildAgyConnectExec = (bin) => {
    if (UNSAFE_WINDOWS_ARG_RE.test(bin)) {
      throw new Error('Windows agy-connect path contains characters unsafe for command execution');
    }
    const args = ['print-key'];
    if (typeof options.surface === 'string' && /^[a-z0-9-]+$/.test(options.surface)) {
      args.push('--surface', options.surface);
    }
    args.push('--key-file', key);
    return { command: bin, args };
  };
  if (typeof options.agyConnectPath === 'string' && options.agyConnectPath.trim()) {
    return buildAgyConnectExec(options.agyConnectPath.trim());
  }
  const execPath = String(options.nodeExecPath || process.execPath || '');
  if (!execPath || UNSAFE_WINDOWS_ARG_RE.test(execPath)) {
    throw new Error('Windows node executable path contains characters unsafe for command execution');
  }
  if (/(?:^|[\\/])node(?:\.exe)?$/i.test(execPath)) {
    return {
      command: execPath,
      args: ['-e', NODE_PRINT_KEY_SCRIPT, key],
    };
  }
  const env = options.env || process.env;
  const runtimePlatform = options.runtimePlatform || process.platform;
  const existsSyncFn =
    typeof options.existsSyncFn === 'function'
      ? options.existsSyncFn
      : runtimePlatform === 'win32'
        ? fs.existsSync
        : null;
  if (existsSyncFn && options.agyConnectPath !== null) {
    const programFiles =
      env && typeof env.ProgramFiles === 'string' && env.ProgramFiles.trim()
        ? env.ProgramFiles.trim()
        : 'C:\\Program Files';
    const installedAgy = path.win32.join(programFiles, 'Antigravity', 'agy-connect.exe');
    let hasInstalledAgy = false;
    try {
      hasInstalledAgy = Boolean(existsSyncFn(installedAgy));
    } catch {
      hasInstalledAgy = false;
    }
    if (hasInstalledAgy) {
      return buildAgyConnectExec(installedAgy);
    }
  }
  if (UNSAFE_WINDOWS_KEY_PATH_RE.test(key) || key.endsWith('\\')) {
    throw new Error('Windows key path contains characters unsafe for command quoting');
  }
  if (UNSAFE_WINDOWS_KEY_PATH_RE.test(execPath) || execPath.endsWith('\\')) {
    throw new Error('Windows node executable path contains characters unsafe for command quoting');
  }
  const isWinStyleKey = /^[A-Za-z]:[\\/]/.test(key) || key.includes('\\');
  const pathMod = isWinStyleKey ? path.win32 : path;
  const surfaceSlug =
    typeof options.surface === 'string' && /^[a-z0-9-]+$/.test(options.surface)
      ? options.surface
      : pathMod
          .basename(key, pathMod.extname(key))
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'derived';
  const wrapperPath =
    typeof options.wrapperPath === 'string' && options.wrapperPath.trim()
      ? options.wrapperPath.trim()
      : pathMod.join(pathMod.dirname(key), `${surfaceSlug}-print-key.cmd`);
  if (
    UNSAFE_WINDOWS_KEY_PATH_RE.test(wrapperPath) ||
    UNSAFE_WINDOWS_CMD_WRAPPER_PATH_RE.test(wrapperPath) ||
    wrapperPath.endsWith('\\')
  ) {
    throw new Error('Windows key wrapper path contains characters unsafe for cmd.exe execution');
  }
  const wrapperContent =
    '@echo off\r\n' +
    'setlocal disabledelayedexpansion\r\n' +
    'set "ELECTRON_RUN_AS_NODE=1"\r\n' +
    `"${execPath}" -e "${NODE_PRINT_KEY_SCRIPT}" "${key}"\r\n`;
  const shouldWrite =
    options.writeWrapper === true ||
    (options.writeWrapper !== false && runtimePlatform === 'win32');
  if (shouldWrite) {
    let existingMatches = false;
    try {
      const st = fs.lstatSync(wrapperPath);
      if (st.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Refusing to follow symlink when writing file: ${wrapperPath}`),
          { code: 'SYMLINK_FORBIDDEN' },
        );
      }
      if (st.isFile() && fs.readFileSync(wrapperPath, 'utf8') === wrapperContent) {
        existingMatches = true;
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
    if (!existingMatches) {
      writeFileAtomic(wrapperPath, wrapperContent, 0o600, 0o700, {
        noFollow: true,
        platform: 'win32',
        lockWindowsAclFn: options.lockWindowsAclFn,
      });
    }
  }
  const systemRoot =
    env && typeof env.SystemRoot === 'string' && env.SystemRoot.trim()
      ? env.SystemRoot.trim()
      : 'C:\\Windows';
  return {
    command: path.win32.join(systemRoot, 'System32', 'cmd.exe'),
    args: ['/d', '/c', wrapperPath],
  };
}

/**
 * Returns `~/.config/antigravity/refresh.lock` shared with Go `agy-connect`.
 * Fails closed (throws) when no valid home directory is available — NEVER falls back to `/tmp`.
 * @param {string} homeDir
 * @returns {string}
 */
function getRefreshLockPath(homeDir) {
  const dir = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (!dir) {
    throw Object.assign(new Error('Cannot resolve refresh.lock: home directory is unavailable'), {
      code: 'REFRESH_LOCK_NO_HOME',
    });
  }
  return path.join(dir, '.config', 'antigravity', 'refresh.lock');
}

function assertNotSymlinkIfExists(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`Refusing to follow symlink lock file: ${filePath}`), {
        code: 'SYMLINK_FORBIDDEN',
      });
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
}

function acquireFlockChild(lockPath, timeoutMs) {
  const flockBin = '/usr/bin/flock';
  if (process.platform !== 'linux' || !fs.existsSync(flockBin)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = childProcess.spawn(
      flockBin,
      ['-F', '-x', lockPath, '/bin/sh', '-c', 'printf OK; IFS= read -r _'],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    if (child.stdin) {
      child.stdin.on('error', () => {});
    }
    const cleanupChild = () => {
      try {
        if (child.stdin) {
          child.stdin.end('\n');
        }
      } catch {
        // Ignore stdin end error
      }
      try {
        child.stdin.destroy();
      } catch {
        // Ignore destroy error
      }
      try {
        child.stdout.destroy();
      } catch {
        // Ignore destroy error
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
      if (typeof child.unref === 'function') {
        child.unref();
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupChild();
      reject(
        Object.assign(new Error(`Timed out waiting for refresh lock ${lockPath}`), {
          code: 'REFRESH_LOCK_TIMEOUT',
        }),
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let buf = '';
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      buf += chunk.toString('utf8');
      if (buf.includes('OK')) {
        settled = true;
        clearTimeout(timer);
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          cleanupChild();
        };
        resolve(release);
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupChild();
      if (err && err.code === 'ENOENT') {
        resolve(null);
      } else {
        reject(err);
      }
    });
    child.on('exit', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupChild();
      resolve(null);
    });
  });
}

/**
 * Acquires an exclusive cross-process file lock at `lockPath` (matching Go's `refresh.lock`
 * via `/usr/bin/flock` on Linux so Go and JS share the exact OS `flock` without unlinking the
 * inode, falling back to async `O_CREAT | O_EXCL | O_NOFOLLOW` lockfiles on macOS/Windows).
 * Fails closed on timeout or symlink; never falls back to `/tmp`.
 *
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T> | T} fn
 * @param {{ timeoutMs?: number, staleMs?: number, retryIntervalMs?: number, useFlock?: boolean }} [options={}]
 * @returns {Promise<T>}
 */
async function withRefreshFileLock(lockPath, fn, options = {}) {
  const cleaned = typeof lockPath === 'string' ? lockPath.trim() : '';
  if (!cleaned) {
    throw Object.assign(new Error('lockPath is required'), { code: 'REFRESH_LOCK_INVALID' });
  }
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 10000;
  const staleMs =
    typeof options.staleMs === 'number' && Number.isFinite(options.staleMs) && options.staleMs > 0
      ? options.staleMs
      : 60000;
  const retryIntervalMs =
    typeof options.retryIntervalMs === 'number' && options.retryIntervalMs > 0
      ? options.retryIntervalMs
      : 20;

  const dir = path.dirname(cleaned);
  if (fs.existsSync(dir)) {
    assertNotSymlinkIfExists(dir);
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore
    }
  }
  assertNotSymlinkIfExists(cleaned);

  if (options.useFlock !== false) {
    const releaseFlock = await acquireFlockChild(cleaned, timeoutMs);
    if (typeof releaseFlock === 'function') {
      try {
        return await fn();
      } finally {
        releaseFlock();
      }
    }
  }

  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag;
  const deadline = Date.now() + timeoutMs;
  let held = false;
  while (!held) {
    assertNotSymlinkIfExists(cleaned);
    try {
      const fd = fs.openSync(cleaned, openFlags, 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, hostname: os.hostname(), acquiredAt: Date.now() }),
        );
      } finally {
        fs.closeSync(fd);
      }
      held = true;
      break;
    } catch (err) {
      if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM')) {
        throw err;
      }
      try {
        const st = fs.lstatSync(cleaned);
        if (st.isSymbolicLink()) {
          throw Object.assign(new Error(`Refusing to follow symlink lock file: ${cleaned}`), {
            code: 'SYMLINK_FORBIDDEN',
          });
        }
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(cleaned);
          continue;
        }
      } catch (statErr) {
        if (statErr && statErr.code === 'SYMLINK_FORBIDDEN') throw statErr;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`Timed out waiting for lock ${cleaned}`), {
          code: 'REFRESH_LOCK_TIMEOUT',
        });
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, retryIntervalMs);
        if (typeof t.unref === 'function') t.unref();
      });
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(cleaned);
    } catch {
      // Already removed
    }
  }
}

/**
 * Reads a file as Buffer or returns null if ENOENT.
 * @param {string} filePath
 * @returns {Buffer | null}
 */
function readFileOrNull(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * Parses a JSON object safely; returns null if invalid or not a plain object.
 * @param {Buffer | string | null} raw
 * @returns {Record<string, any> | null}
 */
function parseJsonObjectOrNull(raw) {
  if (!raw) return null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8').trim() : String(raw).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Deterministically serializes an object with sorted keys recursively for comparison.
 * @param {unknown} value
 * @returns {string}
 */
function stableJsonStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJsonStringify(value[k])}`)
    .join(',')}}`;
}

module.exports = {
  NODE_PRINT_KEY_SCRIPT,
  UNSAFE_WINDOWS_KEY_PATH_RE,
  UNSAFE_WINDOWS_ARG_RE,
  WINDOWS_SYSTEM_SID,
  WINDOWS_ADMINS_SID,
  resolveWindowsCurrentUserSid,
  resetWindowsCurrentUserSidCacheForTests,
  lockWindowsFileOwnerAcl,
  buildWindowsDerivedKeyShellCommand,
  buildWindowsDerivedKeyExecArgs,
  getRefreshLockPath,
  withRefreshFileLock,
  parseJsonObjectOrNull,
  readFileOrNull,
  stableJsonStringify,
  writeFileAtomic,
};
